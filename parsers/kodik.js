const axios = require('axios');

const TOKENS_JSON_URL =
  'https://raw.githubusercontent.com/YaNesyTortiK/AnimeParsers/refs/heads/main/kdk_tokns/tokens.json';

let cachedToken = process.env.KODIK_TOKEN || '';

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
};

const EMPTY_RESULT = {
  streams: [],
  translations: [],
  currentTranslatorId: null,
  isSeries: false,
  seasons: [],
};

// Расшифровка токена по алгоритму из TOKENS.md
function decryptKodikToken(tkn) {
  const half = Math.floor(tkn.length / 2);
  const p1Rev = tkn.slice(0, half).split('').reverse().join('');
  const p2Rev = tkn.slice(half).split('').reverse().join('');
  const p1 = Buffer.from(p1Rev, 'base64').toString('utf8');
  const p2 = Buffer.from(p2Rev, 'base64').toString('utf8');
  return p2 + p1;
}

// Загружаем список токенов с GitHub и подбираем первый рабочий
async function getWorkingToken() {
  if (cachedToken) return cachedToken;

  const { data } = await axios.get(TOKENS_JSON_URL, { timeout: 8000 });
  const candidates = [
    ...(Array.isArray(data?.stable) ? data.stable : []),
    ...(Array.isArray(data?.unstable) ? data.unstable : []),
  ]
    .map((item) => item?.tokn || item?.token)
    .filter(Boolean);

  for (const enc of candidates) {
    try {
      const token = decryptKodikToken(enc);
      const res = await axios.post('https://kodik-api.com/list', null, {
        params: { token, limit: 1 },
        timeout: 5000,
      });
      if (Array.isArray(res.data?.results)) {
        cachedToken = token;
        console.log('[Kodik] Найден рабочий токен');
        return token;
      }
    } catch {
      // пробуем следующий токен
    }
  }

  throw new Error('Не удалось подобрать рабочий токен Kodik');
}

// Декодер шифра Цезаря (ROT18) + Base64 для ссылок плеера
function decodeKodikUrl(encoded) {
  const shifted = encoded.replace(/[a-zA-Z]/g, (ch) => {
    const base = ch <= 'Z' ? 65 : 97;
    return String.fromCharCode(((ch.charCodeAt(0) - base + 18) % 26) + base);
  });
  try {
    let decoded = Buffer.from(shifted, 'base64').toString('utf8');
    if (decoded.startsWith('//')) decoded = 'https:' + decoded;
    return decoded;
  } catch {
    return '';
  }
}

function normalizeUrl(link) {
  if (!link || typeof link !== 'string') return '';
  return link.startsWith('//') ? 'https:' + link : link;
}

function parseKodikSeasons(rawSeasons) {
  if (!rawSeasons || typeof rawSeasons !== 'object') return [];
  const seasons = [];

  const seasonNums = Object.keys(rawSeasons)
    .map((k) => Number(k))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);

  for (const sNum of seasonNums) {
    const entry = rawSeasons[String(sNum)];
    const epObj = entry?.episodes;
    if (!epObj || typeof epObj !== 'object') continue;
    const episodes = Object.keys(epObj)
      .map((k) => Number(k))
      .filter((n) => Number.isFinite(n) && n > 0)
      .sort((a, b) => a - b);
    if (episodes.length > 0) {
      seasons.push({ season: sNum, episodes });
    }
  }

  return seasons;
}

async function extractStreamsFromLink(iframeUrl, translationTitle) {
  const { data: html } = await axios.get(iframeUrl, {
    headers: HEADERS,
    timeout: 10000,
  });

  const urlParamsMatch = html.match(/var\s+urlParams\s*=\s*'([^']+)'/);
  const urlPathMatch = iframeUrl.match(/\/(seria|video|serial)\/(\d+)\/([a-f0-9]+)/i);

  const videoType =
    html.match(/videoInfo\.type\s*=\s*['"]([^'"]+)['"]/)?.[1] ||
    html.match(/var\s+type\s*=\s*['"]([^'"]+)['"]/)?.[1] ||
    urlPathMatch?.[1];
  const videoId =
    html.match(/videoInfo\.id\s*=\s*['"]([^'"]+)['"]/)?.[1] ||
    html.match(/var\s+id\s*=\s*['"]([^'"]+)['"]/)?.[1] ||
    urlPathMatch?.[2];
  const videoHash =
    html.match(/videoInfo\.hash\s*=\s*['"]([^'"]+)['"]/)?.[1] ||
    html.match(/var\s+hash\s*=\s*['"]([^'"]+)['"]/)?.[1] ||
    urlPathMatch?.[3];

  if (!urlParamsMatch || !videoType || !videoHash || !videoId) return [];

  const urlParams = JSON.parse(urlParamsMatch[1]);
  const origin = new URL(iframeUrl).origin;

  const form = new URLSearchParams({
    d: urlParams.d || '',
    d_sign: urlParams.d_sign || '',
    pd: urlParams.pd || '',
    pd_sign: urlParams.pd_sign || '',
    ref: urlParams.ref || '',
    ref_sign: urlParams.ref_sign || '',
    type: videoType,
    hash: videoHash,
    id: videoId,
  });

  const { data: linksData } = await axios.post(`${origin}/ftor`, form.toString(), {
    headers: {
      ...HEADERS,
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: iframeUrl,
      Origin: origin,
    },
    timeout: 10000,
  });

  if (!linksData?.links) return [];

  const streams = [];
  for (const [quality, arr] of Object.entries(linksData.links)) {
    const src = arr?.[0]?.src;
    if (!src) continue;
    const url = src.startsWith('http') ? src : decodeKodikUrl(src);
    if (url.startsWith('http')) {
      streams.push({
        source: `Kodik (${translationTitle || 'Озвучка'})`,
        quality: `${quality}p`,
        url,
        referer: origin + '/',
      });
    }
  }

  return streams;
}

async function getKodikStreams(kpId, options = {}) {
  const title = options.title ? String(options.title).trim() : '';
  if (!kpId && !title) return EMPTY_RESULT;

  const token = await getWorkingToken();

  // 1. Поиск в базе Kodik по kinopoisk_id или по названию (для аниме из AniLiberty)
  const searchParams = {
    token,
    with_episodes: true,
  };
  if (kpId) {
    searchParams.kinopoisk_id = kpId;
  } else {
    searchParams.title = title;
  }

  const { data } = await axios.post('https://kodik-api.com/search', null, {
    params: searchParams,
    timeout: 10000,
  });

  let results = Array.isArray(data?.results) ? data.results.filter((r) => r?.link) : [];
  if (results.length === 0) return EMPTY_RESULT;

  // При поиске по названию фильтруем по году (если передан и есть совпадения)
  if (!kpId && options.year) {
    const y = Number(options.year);
    const byYear = results.filter((r) => Math.abs(Number(r.year) - y) <= 1);
    if (byYear.length > 0) {
      results = byYear;
    }
  }

  // 2. Собираем все доступные озвучки (с префиксом kodik: для точного переключения)
  const translations = [];
  const seenTr = new Set();
  for (const r of results) {
    const rawId = r.translation?.id;
    const name = r.translation?.title || 'Озвучка';
    const id = `kodik:${rawId ?? name}`;
    if (!seenTr.has(id)) {
      seenTr.add(id);
      translations.push({ id, name });
    }
  }

  // 3. Выбираем запрошенную озвучку или первую доступную
  const reqTr = options.translatorId ? String(options.translatorId) : '';
  let selected = null;
  if (reqTr.startsWith('kodik:')) {
    const rawReqId = reqTr.slice('kodik:'.length);
    selected = results.find(
      (r) => String(r.translation?.id ?? r.translation?.title) === rawReqId
    );
  }
  if (!selected) {
    selected = results[0];
  }

  const seasons = parseKodikSeasons(selected.seasons);
  const isSeries =
    seasons.length > 0 ||
    String(selected.type || '').includes('serial');

  // 4. Выбираем ссылку на конкретный сезон и серию (для сериалов/аниме)
  let targetLink = selected.link;
  if (seasons.length > 0) {
    const reqSeason = Number(options.season) || seasons[0].season;
    const seasonObj =
      seasons.find((s) => s.season === reqSeason) || seasons[0];
    const reqEp = Number(options.episode) || seasonObj.episodes[0];
    const epNum = seasonObj.episodes.includes(reqEp)
      ? reqEp
      : seasonObj.episodes[0];

    const epLink =
      selected.seasons?.[String(seasonObj.season)]?.episodes?.[String(epNum)];
    if (epLink) {
      targetLink = epLink;
    }
  }

  const iframeUrl = normalizeUrl(targetLink);
  if (!iframeUrl) return EMPTY_RESULT;

  const streams = await extractStreamsFromLink(
    iframeUrl,
    selected.translation?.title || 'Озвучка'
  );

  return {
    streams,
    translations,
    currentTranslatorId: `kodik:${selected.translation?.id ?? selected.translation?.title ?? '0'}`,
    isSeries,
    seasons,
  };
}

module.exports = { getKodikStreams };
