const axios = require('axios');

const DEFAULT_LAMPAC_URL = 'http://127.0.0.1:9118';

const EMPTY_RESULT = {
  streams: [],
  translations: [],
  currentTranslatorId: null,
  isSeries: false,
  seasons: [],
};

function getLampacBase() {
  return (process.env.LAMPAC_URL || DEFAULT_LAMPAC_URL).replace(/\/+$/, '');
}

function buildHeaders() {
  return {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    Accept: 'application/json, text/plain, */*',
  };
}

function normalizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  let u = rawUrl.trim().replace(/&amp;/g, '&');
  if (!u) return '';
  const base = getLampacBase();
  if (u.startsWith('//')) return 'http:' + u;
  if (u.startsWith('/')) return `${base}${u}`;
  // Если Lampac вернул внутренний host вида http://localhost:9118 или http://127.0.0.1:9118, приводим к LAMPAC_URL
  u = u.replace(/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i, base);
  return u;
}

function withLampacParams(rawUrl, extraParams = {}) {
  const full = normalizeUrl(rawUrl);
  if (!full) return '';
  let urlObj;
  try {
    urlObj = new URL(full);
  } catch {
    return full;
  }
  urlObj.searchParams.set('rjson', 'true');
  if (process.env.LAMPAC_TOKEN && !urlObj.searchParams.has('token')) {
    urlObj.searchParams.set('token', process.env.LAMPAC_TOKEN);
  }
  for (const [k, v] of Object.entries(extraParams)) {
    if (v !== undefined && v !== null && v !== '') {
      urlObj.searchParams.set(k, String(v));
    }
  }
  return urlObj.toString();
}

// Универсальный парсер ответа Lampac: JSON или HTML с data-json='...'
function parseLampacResponse(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;

  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // переходим к разбору data-json из HTML
    }
  }

  const items = [];
  const regex = /data-json='([^']+)'/g;
  let match;
  while ((match = regex.exec(trimmed)) !== null) {
    try {
      const parsed = JSON.parse(match[1].replace(/&quot;/g, '"'));
      items.push(parsed);
    } catch {
      // пропускаем битый элемент
    }
  }
  if (items.length > 0) {
    return { type: 'html-items', data: items };
  }
  return null;
}

async function lampacGet(url, extraParams = {}) {
  const target = withLampacParams(url, extraParams);
  if (!target) return null;
  const { data } = await axios.get(target, {
    headers: buildHeaders(),
    timeout: 10000,
  });
  return parseLampacResponse(data);
}

function extractNumber(val, fallback = 0) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  const m = String(val || '').match(/(\d+)/);
  return m ? Number(m[1]) : fallback;
}

function isValidStreamUrl(u) {
  if (!u || typeof u !== 'string') return false;
  const s = u.trim();
  return (
    (s.startsWith('http://') || s.startsWith('https://')) &&
    !s.includes(' or ') &&
    (s.includes('.m3u8') ||
      s.includes('.mp4') ||
      s.includes('/stream/') ||
      s.includes('/ts/') ||
      s.includes('/hls/'))
  );
}

function qualityScore(label) {
  const s = String(label || '').toLowerCase();
  if (s.includes('2160') || s.includes('4k') || s.includes('uhd')) return 2160;
  if (s.includes('1440') || s.includes('2k') || s.includes('qhd')) return 1440;
  if (s.includes('1080') && (s.includes('ultra') || s.includes('+') || s.includes('hd+'))) return 1090;
  if (s.includes('1080') || s.includes('full')) return 1080;
  const m = s.match(/(\d{3,4})/);
  return m ? Number(m[1]) : 0;
}

function maxStreamQuality(streams) {
  let max = 0;
  for (const s of streams || []) {
    const sc = qualityScore(s.quality);
    if (sc > max) max = sc;
  }
  return max;
}

function cleanStreamUrl(u) {
  if (!u || typeof u !== 'string') return '';
  // Если в строке несколько зеркал через " or ", берём первое HLS/HTTP
  const parts = u
    .split(' or ')
    .map((p) => p.trim())
    .filter(Boolean);
  const hls = parts.find((p) => p.includes('.m3u8')) || parts[0] || '';
  return normalizeUrl(hls);
}

function extractRefererFromObj(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (typeof obj.referer === 'string' && obj.referer.trim()) return obj.referer.trim();
  if (typeof obj.Referer === 'string' && obj.Referer.trim()) return obj.Referer.trim();
  const hdrs = obj.headers;
  if (hdrs && typeof hdrs === 'object') {
    for (const [k, v] of Object.entries(hdrs)) {
      const low = k.toLowerCase();
      if (low === 'referer' && typeof v === 'string' && v.trim()) {
        return v.trim();
      }
    }
    for (const [k, v] of Object.entries(hdrs)) {
      const low = k.toLowerCase();
      if (low === 'origin' && typeof v === 'string' && v.trim()) {
        return v.trim();
      }
    }
  }
  return '';
}

async function extractQualitiesFromItem(item, sourceName) {
  if (!item || typeof item !== 'object') return [];

  let resolved = item;
  // Если Lampac требует доп. вызов method: 'call' для получения ссылки на поток
  if (
    (item.method === 'call' || (!item.quality && !item.stream && item.url)) &&
    item.url &&
    !isValidStreamUrl(item.url)
  ) {
    try {
      const callData = await lampacGet(item.url);
      if (callData && typeof callData === 'object') {
        resolved = {
          ...item,
          ...callData,
          headers: {
            ...(item.headers && typeof item.headers === 'object' ? item.headers : {}),
            ...(callData.headers && typeof callData.headers === 'object' ? callData.headers : {}),
          },
        };
      }
    } catch {
      // используем исходный объект
    }
  }

  const itemReferer = extractRefererFromObj(resolved) || extractRefererFromObj(item);

  const streams = [];
  const seenUrls = new Set();
  const pushStream = (qualityLabel, rawStreamUrl, streamObj = null) => {
    const url = cleanStreamUrl(rawStreamUrl);
    if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) return;
    if (seenUrls.has(url)) return;
    seenUrls.add(url);
    streams.push({
      source: sourceName || 'Lampac',
      quality: String(qualityLabel || 'Auto').replace(/<[^>]*>/g, '').trim(),
      url,
      referer: extractRefererFromObj(streamObj) || itemReferer,
    });
  };

  if (resolved.quality && typeof resolved.quality === 'object') {
    for (const [q, u] of Object.entries(resolved.quality)) {
      pushStream(q, u);
    }
  }

  if (Array.isArray(resolved.streams)) {
    for (const s of resolved.streams) {
      pushStream(s.quality || s.label || 'Auto', s.url || s.stream, s);
    }
  }

  if (streams.length === 0) {
    const singleUrl = resolved.stream || resolved.url;
    if (singleUrl && typeof singleUrl === 'string') {
      pushStream(
        typeof resolved.quality === 'string' ? resolved.quality : 'Auto',
        singleUrl
      );
    }
  }

  // Сортируем от максимального качества (4K / 2K / 1080p Ultra / 1080p) к минимальному
  streams.sort((a, b) => qualityScore(b.quality) - qualityScore(a.quality));

  return streams;
}

async function discoverSourceEndpoints(queryParams) {
  const base = getLampacBase();
  const configured = (process.env.LAMPAC_SOURCES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (configured.length > 0) {
    return configured.map((src) => ({
      key: src.replace(/^\/+/, '').replace(/^lite\//, ''),
      name: src.replace(/^\/+/, '').replace(/^lite\//, ''),
      url: src.startsWith('http')
        ? src
        : `${base}/${src.replace(/^\/+/, '').startsWith('lite/') ? src.replace(/^\/+/, '') : `lite/${src.replace(/^\/+/, '')}`}`,
    }));
  }

  try {
    const eventsData = await lampacGet(`${base}/lite/events`, queryParams);
    const rawList = Array.isArray(eventsData)
      ? eventsData
      : Array.isArray(eventsData?.data)
        ? eventsData.data
        : [];

    const endpoints = [];
    for (const item of rawList) {
      if (!item?.url) continue;
      const u = normalizeUrl(item.url);
      // Пропускаем торрент-шлюзы и аниме-дубли, если нужны прямые онлайн-балансеры
      const name = String(item.name || item.balanser || 'Lampac').trim();
      const key =
        u.match(/\/lite\/([a-z0-9_-]+)/i)?.[1]?.toLowerCase() ||
        name.toLowerCase().replace(/[^a-z0-9]+/gi, '');
      endpoints.push({ key, name, url: u });
    }
    if (endpoints.length > 0) return endpoints;
  } catch (err) {
    console.log(`[Lampac] /lite/events недоступен: ${err.message}`);
  }

  // Запасной список стандартных модулей Lampac
  return ['rezka', 'collaps', 'filmix', 'videocdn', 'alloha', 'hdvb', 'zetflix'].map(
    (mod) => ({
      key: mod,
      name: mod,
      url: `${base}/lite/${mod}`,
    })
  );
}

async function querySingleLampacSource(source, queryParams, options = {}) {
  const reqSeason = Number(options.season) || 1;
  const reqEpisode = Number(options.episode) || 1;
  const reqVoiceKey = options.voiceKey ? String(options.voiceKey) : '';

  let step = await lampacGet(source.url, queryParams);
  if (!step) return null;

  // 1. Если вернулся список похожих тайтлов (type === 'similar') — выбираем лучший по году/названию
  if (step.type === 'similar' && Array.isArray(step.data) && step.data.length > 0) {
    const targetYear = String(queryParams.year || '');
    const match =
      (targetYear &&
        step.data.find((d) => String(d.year || d.title || '').includes(targetYear))) ||
      step.data[0];
    if (!match?.url) return null;
    step = await lampacGet(match.url);
    if (!step) return null;
  }

  const translations = [];
  const seenTr = new Set();
  const addVoice = (idSuffix, label, url = '') => {
    const id = `lampac:${source.key}:${idSuffix}`;
    if (!seenTr.has(id)) {
      seenTr.add(id);
      translations.push({
        id,
        name: `${label} (${source.name})`,
        _url: url,
        _rawId: String(idSuffix),
      });
    }
  };

  const collectVoices = (voiceList) => {
    if (!Array.isArray(voiceList)) return;
    voiceList.forEach((v, idx) => {
      const name = (v.name || v.title || `Озвучка ${idx + 1}`).trim();
      const vKey = v.id ?? v.t ?? name;
      addVoice(vKey, name, v.url || '');
    });
  };

  collectVoices(step.voice || step.voices);

  // Если пользователь запросил конкретную озвучку этого источника и у неё есть прямой URL в списке voice
  if (reqVoiceKey) {
    const matchingVoice = translations.find((t) => t._rawId === reqVoiceKey);
    if (matchingVoice?._url) {
      const voiceStep = await lampacGet(matchingVoice._url, { s: reqSeason });
      if (voiceStep) {
        step = voiceStep;
        collectVoices(step.voice || step.voices);
      }
    }
  }

  const seasonsMap = new Map();
  let isSeries = false;

  // 2. Если вернулся список сезонов (type === 'season') — собираем сезоны и переходим к нужному сезону
  if (step.type === 'season' && Array.isArray(step.data) && step.data.length > 0) {
    isSeries = true;
    let targetSeasonObj = null;

    for (const sItem of step.data) {
      const sNum = extractNumber(sItem.id ?? sItem.season ?? sItem.name, 1);
      if (!seasonsMap.has(sNum)) {
        seasonsMap.set(sNum, []);
      }
      if (sNum === reqSeason && !targetSeasonObj) {
        targetSeasonObj = sItem;
      }
    }
    if (!targetSeasonObj) {
      targetSeasonObj = step.data[0];
    }

    if (targetSeasonObj?.url) {
      const epStep = await lampacGet(targetSeasonObj.url);
      if (epStep) {
        step = epStep;
        collectVoices(step.voice || step.voices);
      }
    }
  }

  // 3. Разбор серий сериала (type === 'episode')
  if (step.type === 'episode' || (isSeries && Array.isArray(step.data))) {
    isSeries = true;
    const epList = Array.isArray(step.data) ? step.data : [];
    if (epList.length === 0) return null;

    const currentSeasonNum =
      extractNumber(step.season, 0) ||
      extractNumber(epList[0]?.s ?? epList[0]?.season, 0) ||
      reqSeason;

    const epNumbers = [];
    for (let i = 0; i < epList.length; i += 1) {
      const epItem = epList[i];
      const epNum = extractNumber(epItem.e ?? epItem.episode ?? epItem.id ?? epItem.name, i + 1);
      if (!epNumbers.includes(epNum)) {
        epNumbers.push(epNum);
      }
    }
    epNumbers.sort((a, b) => a - b);
    seasonsMap.set(currentSeasonNum, epNumbers);

    // Если список озвучек не пришёл в step.voice, но у серий есть поле voice_name / translate
    for (const epItem of epList) {
      const trName = epItem.voice_name || epItem.translate || epItem.title;
      if (trName && translations.length === 0) {
        addVoice(trName, trName);
      }
    }

    const targetEpItem =
      epList.find(
        (ep, idx) =>
          extractNumber(ep.e ?? ep.episode ?? ep.id ?? ep.name, idx + 1) === reqEpisode
      ) || epList[0];

    const streams = await extractQualitiesFromItem(targetEpItem, source.name);
    if (streams.length === 0) return null;

    if (translations.length === 0) {
      addVoice('default', 'По умолчанию');
    }

    const activeTr =
      (reqVoiceKey && translations.find((t) => t._rawId === reqVoiceKey)) ||
      translations[0];

    const seasons = [...seasonsMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([season, episodes]) => ({
        season,
        episodes: episodes.length > 0 ? episodes : [1],
      }));

    return {
      streams,
      translations: translations.map(({ id, name }) => ({ id, name })),
      currentTranslatorId: activeTr?.id || null,
      isSeries: true,
      seasons,
    };
  }

  // 4. Разбор фильма (type === 'movie' или прямой объект/массив потоков)
  const movieItems = Array.isArray(step.data)
    ? step.data
    : Array.isArray(step)
      ? step
      : [step];

  if (movieItems.length === 0) return null;

  movieItems.forEach((m, idx) => {
    const trName = (m.translate || m.voice_name || m.title || m.name || `Озвучка ${idx + 1}`).trim();
    const trKey = m.id ?? m.t ?? trName;
    addVoice(trKey, trName, m.url || '');
  });

  let selectedMovieItem = movieItems[0];
  if (reqVoiceKey) {
    const matched = movieItems.find((m, idx) => {
      const trName = (m.translate || m.voice_name || m.title || m.name || `Озвучка ${idx + 1}`).trim();
      const trKey = String(m.id ?? m.t ?? trName);
      return trKey === reqVoiceKey || trName === reqVoiceKey;
    });
    if (matched) selectedMovieItem = matched;
  }

  const streams = await extractQualitiesFromItem(selectedMovieItem, source.name);
  if (streams.length === 0) return null;

  if (translations.length === 0) {
    addVoice('default', 'По умолчанию');
  }

  const activeTr =
    (reqVoiceKey && translations.find((t) => t._rawId === reqVoiceKey)) ||
    translations[0];

  return {
    streams,
    translations: translations.map(({ id, name }) => ({ id, name })),
    currentTranslatorId: activeTr?.id || null,
    isSeries: false,
    seasons: [],
  };
}

async function getLampacStreams(params = {}, options = {}) {
  const { kpId, imdbId, title, originalTitle, year } = params;
  if (!kpId && !title && !imdbId) return EMPTY_RESULT;

  const trStr = options.translatorId ? String(options.translatorId) : '';
  let reqSourceKey = '';
  let reqVoiceKey = '';

  if (trStr.startsWith('lampac:')) {
    const parts = trStr.split(':');
    reqSourceKey = parts[1] || '';
    reqVoiceKey = parts.slice(2).join(':') || '';
  }

  const baseQuery = {
    kinopoisk_id: kpId || '',
    imdb_id: imdbId || '',
    title: title || '',
    original_title: originalTitle || '',
    year: year || '',
    s: options.season || '',
    e: options.episode || '',
    t: reqVoiceKey || '',
  };

  const sources = await discoverSourceEndpoints(baseQuery);
  const candidates = reqSourceKey
    ? [
        ...sources.filter((s) => s.key === reqSourceKey),
        ...sources.filter((s) => s.key !== reqSourceKey),
      ]
    : sources;

  // Если запрошен конкретный источник — сначала запрашиваем только его
  if (reqSourceKey) {
    const targetSrc = sources.find((s) => s.key === reqSourceKey);
    if (targetSrc) {
      try {
        const res = await querySingleLampacSource(targetSrc, baseQuery, {
          season: options.season,
          episode: options.episode,
          voiceKey: reqVoiceKey,
        });
        if (res && res.streams.length > 0) {
          return res;
        }
      } catch (err) {
        console.log(`[Lampac] Источник ${targetSrc.name} ошибка: ${err.message}`);
      }
    }
  }

  // Опрашиваем доступные источники параллельно и выбираем тот, у которого выше качество (4K/2K/1080p Ultra)
  const settled = await Promise.allSettled(
    candidates.map((source) =>
      querySingleLampacSource(source, baseQuery, {
        season: options.season,
        episode: options.episode,
        voiceKey: source.key === reqSourceKey ? reqVoiceKey : '',
      })
    )
  );

  const allTranslations = [];
  const seenTrIds = new Set();
  let primaryResult = null;
  let bestQuality = -1;

  for (const outcome of settled) {
    if (outcome.status !== 'fulfilled') continue;
    const res = outcome.value;
    if (!res || res.streams.length === 0) continue;

    for (const t of res.translations || []) {
      if (t?.id && !seenTrIds.has(t.id)) {
        seenTrIds.add(t.id);
        allTranslations.push(t);
      }
    }

    const q = maxStreamQuality(res.streams);
    if (!primaryResult || q > bestQuality) {
      primaryResult = res;
      bestQuality = q;
    }
  }

  if (!primaryResult) return EMPTY_RESULT;

  return {
    ...primaryResult,
    translations:
      allTranslations.length > 0 ? allTranslations : primaryResult.translations,
  };
}

module.exports = { getLampacStreams };
