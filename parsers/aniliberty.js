const axios = require('axios');

const ANILIBERTY_BASE = 'https://aniliberty.top/api/v1';

const EMPTY_RESULT = {
  streams: [],
  translations: [],
  currentTranslatorId: null,
  isSeries: false,
  seasons: [],
};

function buildHeaders() {
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    Accept: 'application/json',
  };
  if (process.env.ANILIBERTY_TOKEN) {
    headers.Authorization = `Bearer ${process.env.ANILIBERTY_TOKEN}`;
  }
  return headers;
}

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function scoreMatch(queryTitle, queryYear, release) {
  const qNorm = normalizeText(queryTitle);
  if (!qNorm) return 0;

  const qWords = qNorm.split(' ').filter((w) => w.length >= 2);
  const candidates = [
    release?.name?.main,
    release?.name?.english,
    release?.name?.alternative,
  ]
    .map(normalizeText)
    .filter(Boolean);

  let bestScore = 0;

  for (const cand of candidates) {
    if (cand === qNorm) {
      bestScore = Math.max(bestScore, 100);
      continue;
    }
    if (cand.startsWith(qNorm) || qNorm.startsWith(cand)) {
      bestScore = Math.max(bestScore, 80);
      continue;
    }
    if (qWords.length > 0) {
      const cWords = new Set(cand.split(' '));
      const matched = qWords.filter((w) => cWords.has(w)).length;
      const ratio = matched / qWords.length;
      if (ratio >= 0.75) {
        bestScore = Math.max(bestScore, Math.round(ratio * 75));
      }
    }
  }

  if (bestScore > 0 && queryYear && release?.year) {
    const diff = Math.abs(Number(queryYear) - Number(release.year));
    if (diff === 0) bestScore += 15;
    else if (diff === 1) bestScore += 5;
  }

  return bestScore;
}

async function getAniLibertyStreams(title, year = '', options = {}) {
  if (!title) return EMPTY_RESULT;

  const headers = buildHeaders();
  const { data: list } = await axios.get(`${ANILIBERTY_BASE}/app/search/releases`, {
    params: { query: title },
    headers,
    timeout: 8000,
  });

  if (!Array.isArray(list) || list.length === 0) {
    return EMPTY_RESULT;
  }

  // Выбираем только реально совпадающий релиз, чтобы не подставлять чужое аниме
  let best = null;
  let bestScore = 0;
  for (const item of list) {
    const sc = scoreMatch(title, year, item);
    if (sc > bestScore) {
      bestScore = sc;
      best = item;
    }
  }

  if (!best || bestScore < 60) {
    return EMPTY_RESULT;
  }

  const { data: detail } = await axios.get(`${ANILIBERTY_BASE}/anime/releases/${best.id}`, {
    headers,
    timeout: 8000,
  });

  const rawEpisodes = Array.isArray(detail?.episodes) ? detail.episodes : [];
  if (rawEpisodes.length === 0) return EMPTY_RESULT;

  const sortedEps = [...rawEpisodes].sort(
    (a, b) => Number(a.ordinal || 0) - Number(b.ordinal || 0)
  );

  const epNumbers = sortedEps
    .map((e, idx) => Math.round(Number(e.ordinal)) || idx + 1)
    .filter((n, i, arr) => n > 0 && arr.indexOf(n) === i);

  const reqEp = Number(options.episode) || epNumbers[0] || 1;
  const targetEp =
    sortedEps.find((e) => Math.round(Number(e.ordinal)) === reqEp) || sortedEps[0];

  if (!targetEp) return EMPTY_RESULT;

  const streams = [];
  if (targetEp.hls_480) {
    streams.push({ source: 'AniLiberty', quality: '480p', url: targetEp.hls_480, referer: '' });
  }
  if (targetEp.hls_720) {
    streams.push({ source: 'AniLiberty', quality: '720p', url: targetEp.hls_720, referer: '' });
  }
  if (targetEp.hls_1080) {
    streams.push({ source: 'AniLiberty', quality: '1080p', url: targetEp.hls_1080, referer: '' });
  }

  if (streams.length === 0) return EMPTY_RESULT;

  return {
    streams,
    translations: [{ id: 'aniliberty:1', name: 'AniLibria (1080p)' }],
    currentTranslatorId: 'aniliberty:1',
    isSeries: sortedEps.length > 1,
    seasons: epNumbers.length > 0 ? [{ season: 1, episodes: epNumbers }] : [],
  };
}

module.exports = { getAniLibertyStreams };
