const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const https = require('https');

// Подгружаем локальный .env без лишних зависимостей
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      const key = m[1];
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
  }
} catch {
  // ignore .env read errors
}

const { getRezkaStreams } = require('./parsers/rezka');
const {
  getKodikStreams,
  getKodikAnimeCatalog,
  searchKodikAnime,
  getKodikAnimeDetail,
} = require('./parsers/kodik');
const { getAniLibertyStreams } = require('./parsers/aniliberty');
const { getJackettStreams, searchJackettTorrents } = require('./parsers/jackett');

const insecureHttpsAgent = new https.Agent({ rejectUnauthorized: false });

const app = express();
app.set('trust proxy', 1);
app.use(cors());

const PORT = process.env.PORT || 4000;

app.get('/health', (req, res) => {
  res.json({ status: 'ok', message: 'Backend работает' });
});

app.get('/api/stream', async (req, res) => {
  const {
    kpId,
    imdbId,
    shikimoriId,
    kodikId,
    title,
    originalTitle,
    year,
    translatorId,
    season,
    episode,
    isAnime,
    category,
  } = req.query;

  if (!kpId && !title && !imdbId && !shikimoriId && !kodikId) {
    return res.status(400).json({ error: 'Нужен kpId, imdbId, shikimoriId, kodikId или title' });
  }

  const trStr = translatorId ? String(translatorId) : '';
  const wantKodikOnly = trStr.startsWith('kodik:');
  const wantAniLibertyOnly = trStr.startsWith('aniliberty:');
  const wantJackettOnly = trStr.startsWith('jackett:');
  const wantRezkaOnly = Boolean(
    trStr && !wantKodikOnly && !wantAniLibertyOnly && !wantJackettOnly
  );

  const animeMode =
    !wantJackettOnly &&
    !wantRezkaOnly &&
    (isAnime === 'true' ||
      isAnime === '1' ||
      category === 'anime' ||
      wantKodikOnly ||
      wantAniLibertyOnly);

  const isSeriesHint = category === 'series' || Boolean(season || episode);

  const emptyResult = {
    streams: [],
    translations: [],
    currentTranslatorId: null,
    isSeries: false,
    seasons: [],
  };

  const [aniRes, kodikRes, jackettRes, rezkaRes] = await Promise.allSettled([
    // Для аниме — вызываем AniLiberty
    animeMode && title && !wantKodikOnly
      ? getAniLibertyStreams(title, year, { episode })
      : Promise.resolve(emptyResult),
    // Для аниме (или как резерв, если не запрошен только Jackett/Rezka) — вызываем Kodik
    (animeMode || (!wantJackettOnly && !wantRezkaOnly)) &&
    (kpId || shikimoriId || kodikId || title) &&
    !wantAniLibertyOnly
      ? getKodikStreams(kpId || null, {
          shikimoriId,
          kodikId,
          title,
          year,
          translatorId: wantKodikOnly ? trStr : null,
          season,
          episode,
        })
      : Promise.resolve(emptyResult),
    // Для фильмов и сериалов — вызываем Jackett (jac.qhome.ge) + локальный TorrServer на VPS
    !animeMode && !wantRezkaOnly
      ? getJackettStreams(
          { title, originalTitle, year },
          {
            translatorId: wantJackettOnly ? trStr : null,
            season,
            episode,
            isSeries: isSeriesHint,
          }
        )
      : Promise.resolve(emptyResult),
    // Резерв HDRezka для фильмов/сериалов, если не запрошен строго Jackett
    !animeMode && title && !wantJackettOnly
      ? getRezkaStreams(title, year, {
          translatorId: wantRezkaOnly ? trStr : null,
          season,
          episode,
        })
      : Promise.resolve(emptyResult),
  ]);

  const aniData =
    aniRes.status === 'fulfilled' && aniRes.value ? aniRes.value : emptyResult;
  const kodikData =
    kodikRes.status === 'fulfilled' && kodikRes.value ? kodikRes.value : emptyResult;
  const jackettData =
    jackettRes.status === 'fulfilled' && jackettRes.value ? jackettRes.value : emptyResult;
  const rezkaData =
    rezkaRes.status === 'fulfilled' && rezkaRes.value ? rezkaRes.value : emptyResult;

  const aniStreams = Array.isArray(aniData.streams) ? aniData.streams : [];
  const kodikStreams = Array.isArray(kodikData.streams) ? kodikData.streams : [];
  const jackettStreams = Array.isArray(jackettData.streams) ? jackettData.streams : [];
  const rezkaStreams = Array.isArray(rezkaData.streams) ? rezkaData.streams : [];

  let primary = emptyResult;
  if (wantAniLibertyOnly) primary = aniData;
  else if (wantKodikOnly) primary = kodikData;
  else if (wantJackettOnly) primary = jackettData;
  else if (wantRezkaOnly) primary = rezkaData;
  else if (animeMode) {
    if (aniStreams.length > 0) primary = aniData;
    else if (kodikStreams.length > 0) primary = kodikData;
  } else {
    if (jackettStreams.length > 0) primary = jackettData;
    else if (rezkaStreams.length > 0) primary = rezkaData;
    else if (kodikStreams.length > 0) primary = kodikData;
  }

  const rawStreams = Array.isArray(primary.streams) ? primary.streams : [];

  const baseHost = `${req.protocol}://${req.get('host')}`;
  const streams = rawStreams.map((item) => ({
    source: item.source,
    quality: item.quality,
    proxyUrl:
      item.source === 'AniLiberty'
        ? item.url
        : `${baseHost}/api/proxy?url=${encodeURIComponent(
            item.url
          )}&referer=${encodeURIComponent(item.referer || '')}`,
    rawUrl: item.url,
  }));

  // Объединяем доступные озвучки/раздачи в соответствии с режимом (аниме vs фильмы/сериалы)
  const mergedTranslations = [];
  const seenTr = new Set();
  const translationSources = animeMode
    ? [aniData.translations, kodikData.translations]
    : [jackettData.translations, rezkaData.translations, kodikData.translations];

  for (const list of translationSources) {
    for (const t of list || []) {
      if (t?.id && !seenTr.has(String(t.id))) {
        seenTr.add(String(t.id));
        mergedTranslations.push(t);
      }
    }
  }

  const seasons =
    primary.seasons?.length > 0
      ? primary.seasons
      : jackettData.seasons?.length > 0
        ? jackettData.seasons
        : kodikData.seasons?.length > 0
          ? kodikData.seasons
          : aniData.seasons || [];

  res.json({
    count: streams.length,
    streams,
    translations: mergedTranslations,
    currentTranslatorId: primary.currentTranslatorId || null,
    isSeries: Boolean(
      primary.isSeries ||
        jackettData.isSeries ||
        aniData.isSeries ||
        kodikData.isSeries ||
        rezkaData.isSeries
    ),
    seasons,
    errors: {
      aniliberty: aniRes.status === 'rejected' ? aniRes.reason?.message : null,
      kodik: kodikRes.status === 'rejected' ? kodikRes.reason?.message : null,
      jackett: jackettRes.status === 'rejected' ? jackettRes.reason?.message : null,
      rezka: rezkaRes.status === 'rejected' ? rezkaRes.reason?.message : null,
    },
  });
});

// Прямой поиск раздач в Jackett (jac.qhome.ge)
app.get('/api/torrents', async (req, res) => {
  try {
    const { title = '', originalTitle = '', year = '', isSeries = '', season = '' } = req.query;
    if (!title && !originalTitle) {
      return res.status(400).json({ error: 'Нужен параметр title или originalTitle' });
    }
    const items = await searchJackettTorrents({
      title,
      originalTitle,
      year,
      isSeries: isSeries === 'true' || isSeries === '1',
      season: season ? Number(season) : null,
    });
    return res.json({ count: items.length, items });
  } catch (err) {
    console.error('Jackett torrents error:', err.message);
    return res.status(502).json({ error: 'Jackett search failed', details: err.message });
  }
});

app.get('/api/proxy', async (req, res) => {
  const targetUrl = req.query.url;
  const referer = req.query.referer || '';

  if (!targetUrl) {
    return res.status(400).send('Missing url');
  }

  try {
    const headers = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    };

    if (referer) {
      headers['Referer'] = referer;
      try {
        headers['Origin'] = new URL(referer).origin;
      } catch {
        // ignore invalid referer origin
      }
    }

    if (req.headers.range) {
      headers['Range'] = req.headers.range;
    }

    const lowerTarget = targetUrl.toLowerCase();
    const isDirectMediaFile =
      /\.(mp4|mkv|webm|ts|m4s|aac|mp3)(\?|$|#)/i.test(targetUrl) &&
      !lowerTarget.includes('.m3u8');

    const isLikelyPlaylist =
      !isDirectMediaFile &&
      (/\.m3u8(\?|$|#)/i.test(targetUrl) ||
        lowerTarget.includes('.m3u8') ||
        lowerTarget.includes('manifest'));

    const response = await axios.get(targetUrl, {
      headers,
      httpsAgent: insecureHttpsAgent,
      responseType: isLikelyPlaylist ? 'text' : 'stream',
      maxRedirects: 5,
      timeout: isLikelyPlaylist ? 15000 : 30000,
      validateStatus: (status) => status >= 200 && status < 400,
    });

    const contentType = String(response.headers['content-type'] || '').toLowerCase();
    const isPlaylist =
      isLikelyPlaylist ||
      contentType.includes('mpegurl') ||
      (typeof response.data === 'string' && response.data.trim().startsWith('#EXTM3U'));

    if (isPlaylist && typeof response.data === 'string') {
      const baseUrl = new URL(targetUrl);
      const proxyBase = `${req.protocol}://${req.get('host')}/api/proxy`;

      const rewritten = response.data
        .split('\n')
        .map((line) => {
          const trimmed = line.trim();
          if (!trimmed) return line;
          if (trimmed.startsWith('#')) {
            return line.replace(/URI="([^"]+)"/g, (_m, uriVal) => {
              try {
                const abs = new URL(uriVal, baseUrl).toString();
                return `URI="${proxyBase}?url=${encodeURIComponent(
                  abs
                )}&referer=${encodeURIComponent(referer)}"`;
              } catch {
                return _m;
              }
            });
          }
          const absoluteUrl = new URL(trimmed, baseUrl).toString();
          return `${proxyBase}?url=${encodeURIComponent(
            absoluteUrl
          )}&referer=${encodeURIComponent(referer)}`;
        })
        .join('\n');

      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      return res.send(rewritten);
    }

    // Потоковая отдача видео (.mp4 / сегментов) с поддержкой 206 Partial Content и Range
    res.status(response.status);

    const passthroughHeaders = [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
      'cache-control',
      'etag',
      'last-modified',
    ];
    for (const h of passthroughHeaders) {
      if (response.headers[h]) {
        res.setHeader(h, response.headers[h]);
      }
    }
    if (!response.headers['accept-ranges']) {
      res.setHeader('Accept-Ranges', 'bytes');
    }

    req.on('close', () => {
      if (!res.writableEnded && response.data && typeof response.data.destroy === 'function') {
        response.data.destroy();
      }
    });

    response.data.on('error', () => {
      if (!res.writableEnded) res.end();
    });

    response.data.pipe(res);
  } catch (err) {
    console.error('Proxy error:', err.message);
    if (!res.headersSent) {
      res.status(502).send('Proxy error');
    }
  }
});

const TMDB_API_KEY = process.env.TMDB_API_KEY || 'ed92c2b01d3a451ed7a021d9512da545';
const TMDB_BASE = 'https://api.themoviedb.org/3';
const tmdbCache = new Map();
const TMDB_CACHE_TTL_MS = 5 * 60 * 1000;

app.get('/api/tmdb', async (req, res) => {
  const endpoint = String(req.query.path || '').trim();
  if (!endpoint.startsWith('/') || endpoint.includes('..') || endpoint.includes('://')) {
    return res.status(400).json({ error: 'Invalid TMDB path' });
  }

  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(req.query)) {
    if (k === 'path' || k === 'api_key') continue;
    if (v !== undefined && v !== '') params.set(k, String(v));
  }
  params.set('api_key', TMDB_API_KEY);

  const cacheKey = `${endpoint}?${params.toString()}`;
  const cached = tmdbCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < TMDB_CACHE_TTL_MS) {
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.json(cached.data);
  }

  try {
    const response = await axios.get(`${TMDB_BASE}${endpoint}?${params.toString()}`, {
      timeout: 12000,
      headers: { Accept: 'application/json' },
    });
    if (tmdbCache.size > 400) {
      const oldestKey = tmdbCache.keys().next().value;
      if (oldestKey) tmdbCache.delete(oldestKey);
    }
    tmdbCache.set(cacheKey, { ts: Date.now(), data: response.data });
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.json(response.data);
  } catch (err) {
    const status = err.response?.status || 502;
    console.error('TMDB proxy error:', err.message);
    return res.status(status).json({ error: 'TMDB request failed', details: err.message });
  }
});

// Каталог, поиск и детали аниме из базы Kodik
app.get('/api/kodik/catalog', async (req, res) => {
  try {
    const { page = 1, limit = 36, sort = '', genre = '', year = '', age = '' } = req.query;
    const data = await getKodikAnimeCatalog({ page, limit, sort, genre, year, age });
    res.setHeader('Cache-Control', 'public, max-age=180');
    return res.json(data);
  } catch (err) {
    console.error('Kodik catalog error:', err.message);
    return res.status(502).json({ error: 'Kodik catalog error', details: err.message });
  }
});

app.get('/api/kodik/search', async (req, res) => {
  try {
    const q = String(req.query.q || req.query.query || '').trim();
    if (!q) return res.json({ items: [], totalPages: 1 });
    const data = await searchKodikAnime(q);
    res.setHeader('Cache-Control', 'public, max-age=180');
    return res.json(data);
  } catch (err) {
    console.error('Kodik search error:', err.message);
    return res.status(502).json({ error: 'Kodik search error', details: err.message });
  }
});

app.get('/api/kodik/detail', async (req, res) => {
  try {
    const { kodikId = '', shikimoriId = '', kpId = '', title = '' } = req.query;
    if (!kodikId && !shikimoriId && !kpId && !title) {
      return res.status(400).json({ error: 'Нужен kodikId, shikimoriId, kpId или title' });
    }
    const detail = await getKodikAnimeDetail({ kodikId, shikimoriId, kpId, title });
    if (!detail) return res.status(404).json({ error: 'Аниме не найдено в Kodik' });
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.json(detail);
  } catch (err) {
    console.error('Kodik detail error:', err.message);
    return res.status(502).json({ error: 'Kodik detail error', details: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Сервер запущен: http://localhost:${PORT}`);
});
