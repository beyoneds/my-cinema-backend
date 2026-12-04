const axios = require('axios');
const crypto = require('crypto');

const VIDEO_EXT_RE = /\.(mp4|mkv|webm|m4v|mov|avi|ts)$/i;
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const INDEXERS_CACHE_TTL_MS = 30 * 60 * 1000;
const searchCache = new Map();
const torrentStore = new Map(); // id -> { link, title, quality, size, seeders, tracker }
let indexersCache = { ts: 0, ids: [] };

function getConfig() {
  return {
    jackettUrl: String(process.env.JACKETT_URL || 'https://jac.qhome.ge').replace(/\/+$/, ''),
    jackettApiKey: String(process.env.JACKETT_API_KEY || '').trim(),
    torrserverUrl: String(process.env.TORRSERVER_URL || 'http://127.0.0.1:8090').replace(/\/+$/, ''),
  };
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  const gb = n / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(gb >= 10 ? 1 : 2)} ГБ`;
  const mb = n / (1024 * 1024);
  return `${Math.round(mb)} МБ`;
}

function detectQuality(name) {
  const s = String(name || '').toLowerCase();
  if (/\b(2160p|4k|uhd)\b/i.test(s)) return '2160p 4K';
  if (/\b(1440p|2k|qhd)\b/i.test(s)) return '1440p 2K';
  if (/\b(1080p|1080i|fullhd|fhd|bdremux)\b/i.test(s)) return '1080p';
  if (/\b(720p|hdrip)\b/i.test(s)) return '720p';
  if (/\b(480p|dvdrip|webrip)\b/i.test(s)) return '480p';
  return 'Auto';
}

function shortIdForLink(link) {
  return crypto.createHash('sha1').update(String(link)).digest('hex').slice(0, 12);
}

function scoreTorrent(item, { isSeries = false, season = null } = {}) {
  const name = String(item.title || '').toLowerCase();
  const seeders = Number(item.seeders) || 0;
  let score = Math.min(seeders, 120) * 2;

  if (seeders === 0) score -= 500;
  if (/\b(1080p|fullhd|fhd)\b/.test(name)) score += 60;
  else if (/\b(2160p|4k|uhd)\b/.test(name)) score += 45;
  else if (/\b720p\b/.test(name)) score += 35;

  // Отдаём небольшой приоритет форматам, которые гарантированно играют со звуком в браузере
  if (/\b(mp4|aac)\b/.test(name)) score += 35;
  if (/\bweb-?dl\b/.test(name)) score += 18;
  // Слишком огромные BDRemux (40+ ГБ) сдвигаем чуть ниже для быстрого авто-старта, но оставляем в списке
  const gb = (Number(item.sizeBytes) || 0) / (1024 * 1024 * 1024);
  if (!isSeries && gb > 25) score -= 40;
  if (/\b(camrip|ts|telesync|hdcam)\b/.test(name)) score -= 80;

  if (isSeries && season) {
    const sPad = String(season).padStart(2, '0');
    const seasonMatch =
      new RegExp(`\\bs0?${season}\\b`, 'i').test(name) ||
      new RegExp(`сезон\\s*${season}\\b|\\b${season}\\s*сезон`, 'i').test(name) ||
      new RegExp(`s${sPad}`, 'i').test(name);
    if (seasonMatch) score += 90;
  }

  return score;
}

async function getConfiguredIndexers() {
  const envList = String(process.env.JACKETT_INDEXERS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (envList.length > 0) return envList;

  if (indexersCache.ids.length > 0 && Date.now() - indexersCache.ts < INDEXERS_CACHE_TTL_MS) {
    return indexersCache.ids;
  }

  const { jackettUrl, jackettApiKey } = getConfig();
  try {
    const { data: xml } = await axios.get(
      `${jackettUrl}/api/v2.0/indexers/all/results/torznab/api?t=indexers&configured=true&apikey=${encodeURIComponent(
        jackettApiKey
      )}`,
      { timeout: 8000 }
    );
    const ids = [];
    const re = /<indexer\s+id="([^"]+)"/g;
    let m;
    while ((m = re.exec(String(xml || ''))) !== null) {
      if (m[1] && m[1] !== 'anilibria') ids.push(m[1]);
    }
    if (ids.length > 0) {
      indexersCache = { ts: Date.now(), ids };
      return ids;
    }
  } catch (err) {
    console.warn('[Jackett] Не удалось получить список индексаторов:', err.message);
  }

  return ['all'];
}

async function querySingleIndexer(indexerId, query, categoryIds = '') {
  const { jackettUrl, jackettApiKey } = getConfig();
  const params = new URLSearchParams({
    apikey: jackettApiKey,
    Query: query,
  });
  if (categoryIds) {
    params.set('Category[]', categoryIds);
  }

  const { data } = await axios.get(
    `${jackettUrl}/api/v2.0/indexers/${encodeURIComponent(indexerId)}/results?${params.toString()}`,
    {
      timeout: indexerId === 'all' ? 18000 : 8500,
      headers: { Accept: 'application/json' },
    }
  );
  return Array.isArray(data?.Results) ? data.Results : [];
}

async function queryJackettOnce(query, categoryIds = '') {
  const { jackettApiKey } = getConfig();
  if (!jackettApiKey) {
    throw new Error('Не задан JACKETT_API_KEY в .env на сервере');
  }

  const cacheKey = `${query}|${categoryIds}`;
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < SEARCH_CACHE_TTL_MS) {
    return cached.items;
  }

  const indexers = await getConfiguredIndexers();
  const settled = await Promise.allSettled(
    indexers.map((id) => querySingleIndexer(id, query, categoryIds))
  );

  const items = [];
  const seen = new Set();

  for (const res of settled) {
    if (res.status !== 'fulfilled' || !Array.isArray(res.value)) continue;
    for (const r of res.value) {
      const link = r.MagnetUri || r.Link || '';
      if (!link) continue;
      const id = shortIdForLink(link);
      if (seen.has(id)) continue;
      seen.add(id);

      const entry = {
        id,
        title: String(r.Title || '').trim(),
        quality: detectQuality(r.Title),
        sizeBytes: Number(r.Size) || 0,
        size: formatSize(r.Size),
        seeders: Number(r.Seeders) || 0,
        peers: Number(r.Peers) || 0,
        tracker: String(r.Tracker || '').trim(),
        link,
      };
      items.push(entry);
      torrentStore.set(id, entry);
    }
  }

  if (searchCache.size > 150) {
    const oldest = searchCache.keys().next().value;
    if (oldest) searchCache.delete(oldest);
  }
  searchCache.set(cacheKey, { ts: Date.now(), items });
  return items;
}

async function searchJackettTorrents({ title, originalTitle, year, isSeries = false, season = null }) {
  const queries = [];
  const cleanTitle = String(title || '').trim();
  const cleanOrig = String(originalTitle || '').trim();
  const cleanYear = String(year || '').trim();

  if (cleanTitle) {
    queries.push(!isSeries && cleanYear ? `${cleanTitle} ${cleanYear}` : cleanTitle);
  }
  if (cleanOrig && cleanOrig.toLowerCase() !== cleanTitle.toLowerCase()) {
    queries.push(!isSeries && cleanYear ? `${cleanOrig} ${cleanYear}` : cleanOrig);
  }

  const all = [];
  const seen = new Set();

  for (const q of queries) {
    try {
      const list = await queryJackettOnce(q);
      for (const item of list) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          all.push(item);
        }
      }
      if (all.length >= 12) break;
    } catch (err) {
      console.error(`[Jackett] Ошибка поиска "${q}":`, err.message);
    }
  }

  return all
    .sort((a, b) => scoreTorrent(b, { isSeries, season }) - scoreTorrent(a, { isSeries, season }))
    .slice(0, 25);
}

function parseEpisodeFromFilePath(filePath) {
  const base = String(filePath || '').split(/[\\/]/).pop() || '';
  const m1 = base.match(/S(\d{1,2})\s*E(\d{1,3})/i);
  if (m1) return { season: Number(m1[1]), episode: Number(m1[2]) };
  const m2 = base.match(/\b(\d{1,2})x(\d{1,3})\b/i);
  if (m2) return { season: Number(m2[1]), episode: Number(m2[2]) };
  const m3 = base.match(/(?:ep|episode|серия|e)[\s._-]*(\d{1,3})\b/i);
  if (m3) return { season: null, episode: Number(m3[1]) };
  return { season: null, episode: null };
}

function pickVideoFile(fileStats, { isSeries = false, season = null, episode = null } = {}) {
  const videos = (Array.isArray(fileStats) ? fileStats : [])
    .filter((f) => VIDEO_EXT_RE.test(String(f.path || '')))
    .filter((f) => !/\bsample\b/i.test(String(f.path || '')))
    .sort((a, b) => String(a.path || '').localeCompare(String(b.path || ''), undefined, { numeric: true }));

  if (videos.length === 0) return { file: null, seasons: [] };

  // Собираем карту сезонов/серий из файлов торрента (если это сериал)
  const seasonsMap = new Map();
  for (const f of videos) {
    const parsed = parseEpisodeFromFilePath(f.path);
    if (parsed.episode) {
      const sNum = parsed.season || Number(season) || 1;
      if (!seasonsMap.has(sNum)) seasonsMap.set(sNum, new Set());
      seasonsMap.get(sNum).add(parsed.episode);
    }
  }
  const seasons = [...seasonsMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([sNum, epSet]) => ({
      season: sNum,
      episodes: [...epSet].sort((a, b) => a - b),
    }));

  if (!isSeries || videos.length === 1) {
    // Для фильма берём самый большой видеофайл
    const largest = [...videos].sort((a, b) => (Number(b.length) || 0) - (Number(a.length) || 0))[0];
    return { file: largest, seasons };
  }

  const targetS = Number(season) || 1;
  const targetE = Number(episode) || 1;

  // 1. Точное совпадение S + E
  const exact = videos.find((f) => {
    const p = parseEpisodeFromFilePath(f.path);
    return p.episode === targetE && (p.season === null || p.season === targetS);
  });
  if (exact) return { file: exact, seasons };

  // 2. Совпадение по номеру серии
  const byEp = videos.find((f) => parseEpisodeFromFilePath(f.path).episode === targetE);
  if (byEp) return { file: byEp, seasons };

  // 3. Фолбэк по индексу отсортированного списка файлов
  const idx = Math.max(0, Math.min(videos.length - 1, targetE - 1));
  return { file: videos[idx], seasons };
}

async function addToTorrServer(torrentEntry, { isSeries = false, season = null, episode = null } = {}) {
  const { torrserverUrl } = getConfig();

  const addRes = await axios.post(
    `${torrserverUrl}/torrents`,
    {
      action: 'add',
      link: torrentEntry.link,
      title: torrentEntry.title || 'MyCinema',
      save_to_db: false,
    },
    { timeout: 15000 }
  );

  const hash = addRes.data?.hash;
  if (!hash) {
    throw new Error('TorrServer не вернул hash торрента');
  }

  let fileStats = Array.isArray(addRes.data?.file_stats) ? addRes.data.file_stats : [];

  // Ждём метаданные (обычно 1–4 сек на magnet-ссылках)
  for (let attempt = 0; attempt < 10 && fileStats.length === 0; attempt += 1) {
    await new Promise((r) => setTimeout(r, 800));
    try {
      const infoRes = await axios.post(
        `${torrserverUrl}/torrents`,
        { action: 'get', hash },
        { timeout: 6000 }
      );
      if (Array.isArray(infoRes.data?.file_stats) && infoRes.data.file_stats.length > 0) {
        fileStats = infoRes.data.file_stats;
        break;
      }
    } catch {
      // пробуем ещё раз
    }
  }

  const { file, seasons } = pickVideoFile(fileStats, { isSeries, season, episode });
  const fileIndex = file?.id ?? 1;
  const rawName = String(file?.path || 'video.mp4').split(/[\\/]/).pop() || 'video.mp4';
  const streamUrl = `${torrserverUrl}/stream/${encodeURIComponent(rawName)}?link=${encodeURIComponent(
    hash
  )}&index=${fileIndex}&play`;

  return { streamUrl, hash, fileName: rawName, seasons };
}

function formatTranslationLabel(t) {
  const parts = [t.quality];
  if (t.size) parts.push(t.size);
  if (t.seeders > 0) parts.push(`${t.seeders}▲`);
  const shortTitle = t.title.length > 56 ? `${t.title.slice(0, 56)}…` : t.title;
  return `[${parts.join(' · ')}] ${shortTitle}${t.tracker ? ` (${t.tracker})` : ''}`;
}

async function getJackettStreams(
  { title, originalTitle, year } = {},
  { translatorId = null, season = null, episode = null, isSeries = false } = {}
) {
  const empty = {
    streams: [],
    translations: [],
    currentTranslatorId: null,
    isSeries: Boolean(isSeries),
    seasons: [],
  };

  const { jackettApiKey } = getConfig();
  if (!jackettApiKey) return empty;

  const torrents = await searchJackettTorrents({
    title,
    originalTitle,
    year,
    isSeries,
    season,
  });

  if (torrents.length === 0) return empty;

  const translations = torrents.map((t) => ({
    id: `jackett:${t.id}`,
    name: formatTranslationLabel(t),
  }));

  let chosen = null;
  if (translatorId && String(translatorId).startsWith('jackett:')) {
    const reqId = String(translatorId).slice('jackett:'.length);
    chosen = torrents.find((t) => t.id === reqId) || torrentStore.get(reqId) || null;
  }
  if (!chosen) {
    chosen = torrents[0];
  }

  const tsData = await addToTorrServer(chosen, { isSeries, season, episode });

  return {
    streams: [
      {
        source: chosen.tracker || 'Jackett',
        quality: chosen.quality || '1080p',
        url: tsData.streamUrl,
        referer: '',
      },
    ],
    translations,
    currentTranslatorId: `jackett:${chosen.id}`,
    isSeries: Boolean(isSeries || tsData.seasons.length > 0),
    seasons: tsData.seasons,
  };
}

module.exports = {
  searchJackettTorrents,
  getJackettStreams,
};
