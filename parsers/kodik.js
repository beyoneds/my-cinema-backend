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
  const shikimoriId = options.shikimoriId ? String(options.shikimoriId).trim() : '';
  const kodikId = options.kodikId ? String(options.kodikId).trim() : '';
  if (!kpId && !shikimoriId && !kodikId && !title) return EMPTY_RESULT;

  const token = await getWorkingToken();

  // 1. Поиск в базе Kodik по shikimori_id, kinopoisk_id, kodik id или по названию
  const searchParams = {
    token,
    with_episodes: true,
  };
  if (shikimoriId) {
    searchParams.shikimori_id = shikimoriId;
  } else if (kpId) {
    searchParams.kinopoisk_id = kpId;
  } else if (kodikId) {
    searchParams.id = kodikId;
  } else {
    searchParams.title = title;
  }

  let { data } = await axios.post('https://kodik-api.com/search', null, {
    params: searchParams,
    timeout: 10000,
  });

  let results = Array.isArray(data?.results) ? data.results.filter((r) => r?.link) : [];

  // Если искали по id, но ничего не нашли — пробуем по названию как fallback
  if (results.length === 0 && title && (shikimoriId || kpId || kodikId)) {
    const fallbackRes = await axios.post('https://kodik-api.com/search', null, {
      params: { token, with_episodes: true, title, types: 'anime-serial,anime' },
      timeout: 10000,
    });
    results = Array.isArray(fallbackRes.data?.results)
      ? fallbackRes.data.results.filter((r) => r?.link)
      : [];
  }

  if (results.length === 0) return EMPTY_RESULT;

  // При поиске по названию фильтруем по году (если передан и есть совпадения)
  if (!kpId && !shikimoriId && !kodikId && options.year) {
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

// Маппинг ID жанров AniLiberty -> названия жанров Kodik (anime_genres)
const AL_GENRE_TO_KODIK = {
  '14': 'Экшен',
  '29': 'Фэнтези',
  '34': 'Исекай',
  '1': 'Комедия',
  '8': 'Драма',
  '11': 'Романтика',
  '27': 'Приключения',
  '28': 'Сверхъестественное',
  '22': 'Фантастика',
  '4': 'Сёнен',
  '5': 'Сейнен',
  '20': 'Сёдзе',
  '33': 'Дзёсей',
  '31': 'Сёдзе-ай',
  '7': 'Школа',
  '10': 'Повседневность',
  '25': 'Детектив',
  '23': 'Этти',
  '32': 'Гарем',
  '18': 'Магия',
  '26': 'Исторический',
  '13': 'Ужасы',
  '3': 'Психологическое',
  '6': 'Триллер',
  '19': 'Музыка',
  '2': 'Меха',
  '12': 'Спорт',
  '21': 'Супер сила',
  '16': 'Демоны',
  '9': 'Мистика',
  '24': 'Вампиры',
  '17': 'Игры',
  '15': 'Боевые искусства',
  '36': 'Пародия',
  '30': 'Киберпанк',
};

const AGE_TO_MIN_AGE = {
  '0+': 0,
  '6+': 6,
  '12+': 12,
  '16+': 16,
  '18+': 18,
};

function getDedupeKey(r) {
  if (r.shikimori_id) return `shiki:${r.shikimori_id}`;
  if (r.kinopoisk_id) return `kp:${r.kinopoisk_id}`;
  const t = String(r.title_orig || r.title || '').trim().toLowerCase();
  return `t:${t}:${r.year || ''}`;
}

function normalizeKodikCatalogItem(r) {
  const md = r.material_data || {};
  const title = md.title || r.title || r.title_orig || 'Без названия';
  const origTitle = r.title_orig || md.title_en || '';
  const year = r.year || md.year || '';
  const isMovie = String(r.type || '') === 'anime';
  const poster =
    md.poster_url ||
    md.anime_poster_url ||
    (Array.isArray(r.screenshots) && r.screenshots[0]) ||
    '';
  const backdrop =
    (Array.isArray(md.screenshots) && md.screenshots[0]) ||
    (Array.isArray(r.screenshots) && r.screenshots[0]) ||
    poster;
  const rating =
    Number(md.shikimori_rating) ||
    Number(md.kinopoisk_rating) ||
    Number(md.imdb_rating) ||
    0;

  const shikiId = r.shikimori_id ? String(r.shikimori_id) : '';
  const kpId = r.kinopoisk_id ? String(r.kinopoisk_id) : '';
  const kodikId = String(r.id || '');
  const stableId = shikiId
    ? `kodik-s${shikiId}`
    : kpId
      ? `kodik-kp${kpId}`
      : `kodik-${kodikId}`;

  return {
    id: stableId,
    kodik_id: kodikId,
    shikimori_id: shikiId || null,
    kp_id: kpId || null,
    source: 'kodik',
    title,
    name: title,
    original_title: origTitle,
    poster_path: poster,
    backdrop_path: backdrop,
    vote_average: rating,
    release_date: year ? `${year}-01-01` : '',
    first_air_date: !isMovie && year ? `${year}-01-01` : '',
    media_type: isMovie ? 'movie' : 'tv',
    overview: md.description || md.anime_description || '',
    episodes_total: r.episodes_count || md.episodes_total || null,
  };
}

function deduplicateKodikResults(results) {
  const map = new Map();
  for (const r of results || []) {
    if (!r?.link) continue;
    const key = getDedupeKey(r);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, r);
      continue;
    }
    // Предпочитаем запись с постером и большим количеством серий
    const curHasPoster = Boolean(r.material_data?.poster_url || r.material_data?.anime_poster_url);
    const prevHasPoster = Boolean(
      existing.material_data?.poster_url || existing.material_data?.anime_poster_url
    );
    const curEps = Number(r.episodes_count || 0);
    const prevEps = Number(existing.episodes_count || 0);
    if ((curHasPoster && !prevHasPoster) || (curHasPoster === prevHasPoster && curEps > prevEps)) {
      map.set(key, r);
    }
  }
  return Array.from(map.values()).map(normalizeKodikCatalogItem);
}

// Кэш курсоров и страниц каталога Kodik (TTL 5 минут)
const catalogSessionCache = new Map();
const CATALOG_TTL_MS = 5 * 60 * 1000;

async function getKodikAnimeCatalog({
  page = 1,
  limit = 36,
  sort = '',
  genre = '',
  year = '',
  age = '',
} = {}) {
  const token = await getWorkingToken();
  const targetPage = Math.max(1, Number(page) || 1);
  const pageSize = Math.min(48, Math.max(12, Number(limit) || 36));

  let kodikSort = 'shikimori_rating';
  if (sort === 'year') kodikSort = 'year';
  else if (sort === 'rating_kp') kodikSort = 'kinopoisk_rating';
  else if (sort === 'rating_imdb') kodikSort = 'shikimori_rating';
  else if (sort === 'fresh' || sort === 'updated') kodikSort = 'updated_at';
  else kodikSort = 'updated_at';

  const kodikGenre = genre ? AL_GENRE_TO_KODIK[String(genre)] || String(genre) : '';
  const minAge = age && AGE_TO_MIN_AGE[String(age)] !== undefined ? AGE_TO_MIN_AGE[String(age)] : null;

  const filterKey = JSON.stringify({ kodikSort, kodikGenre, year: String(year || ''), minAge });
  let session = catalogSessionCache.get(filterKey);
  if (!session || Date.now() - session.ts > CATALOG_TTL_MS) {
    session = {
      ts: Date.now(),
      items: [],
      seenKeys: new Set(),
      nextUrl: null,
      exhausted: false,
      started: false,
    };
    if (catalogSessionCache.size > 40) {
      const oldest = catalogSessionCache.keys().next().value;
      if (oldest) catalogSessionCache.delete(oldest);
    }
    catalogSessionCache.set(filterKey, session);
  }

  const neededCount = targetPage * pageSize;
  let guard = 0;

  while (session.items.length < neededCount && !session.exhausted && guard < 6) {
    guard += 1;
    let resData = null;

    if (!session.started) {
      const params = {
        token,
        types: 'anime-serial,anime',
        limit: 100,
        sort: kodikSort,
        order: 'desc',
        with_material_data: true,
      };
      if (kodikGenre) params.anime_genres = kodikGenre;
      if (year) params.year = Number(year);
      if (minAge !== null) params.minimal_age = minAge;

      const { data } = await axios.post('https://kodik-api.com/list', null, {
        params,
        timeout: 12000,
      });
      resData = data;
      session.started = true;
    } else if (session.nextUrl) {
      const { data } = await axios.post(session.nextUrl, null, { timeout: 12000 });
      resData = data;
    } else {
      session.exhausted = true;
      break;
    }

    const rawResults = Array.isArray(resData?.results) ? resData.results : [];
    for (const r of rawResults) {
      if (!r?.link) continue;
      const key = getDedupeKey(r);
      if (session.seenKeys.has(key)) continue;
      const item = normalizeKodikCatalogItem(r);
      if (!item.poster_path) continue; // Пропускаем записи без постера для аккуратной сетки
      session.seenKeys.add(key);
      session.items.push(item);
    }

    session.nextUrl = resData?.next_page || null;
    if (!session.nextUrl || rawResults.length === 0) {
      session.exhausted = true;
    }
  }

  const start = (targetPage - 1) * pageSize;
  const pageItems = session.items.slice(start, start + pageSize);
  const loadedPages = Math.max(1, Math.ceil(session.items.length / pageSize));
  const totalPages = session.exhausted ? loadedPages : Math.max(loadedPages + 1, targetPage + 1);

  return {
    items: pageItems,
    page: targetPage,
    totalPages,
  };
}

async function searchKodikAnime(query) {
  const q = String(query || '').trim();
  if (!q) return { items: [], totalPages: 1 };

  const token = await getWorkingToken();
  const { data } = await axios.post('https://kodik-api.com/search', null, {
    params: {
      token,
      title: q,
      types: 'anime-serial,anime',
      limit: 100,
      with_material_data: true,
    },
    timeout: 12000,
  });

  const items = deduplicateKodikResults(data?.results || []);
  return { items, totalPages: 1 };
}

async function getKodikAnimeDetail({ kodikId = '', shikimoriId = '', kpId = '', title = '' } = {}) {
  const token = await getWorkingToken();
  const params = {
    token,
    types: 'anime-serial,anime',
    with_material_data: true,
    with_episodes: true,
    limit: 50,
  };
  if (shikimoriId) params.shikimori_id = String(shikimoriId);
  else if (kpId) params.kinopoisk_id = String(kpId);
  else if (kodikId) params.id = String(kodikId);
  else if (title) params.title = String(title);
  else return null;

  const { data } = await axios.post('https://kodik-api.com/search', null, {
    params,
    timeout: 12000,
  });

  const results = Array.isArray(data?.results) ? data.results.filter((r) => r?.link) : [];
  if (results.length === 0) return null;

  // Выбираем лучшую запись (с описанием/постером и наибольшим числом серий)
  let best = results[0];
  let bestSeasons = parseKodikSeasons(best.seasons);
  let bestEpCount = bestSeasons.reduce((acc, s) => acc + s.episodes.length, 0);

  for (const r of results) {
    const sc = parseKodikSeasons(r.seasons);
    const epCount = sc.reduce((acc, s) => acc + s.episodes.length, 0);
    if (epCount > bestEpCount) {
      best = r;
      bestSeasons = sc;
      bestEpCount = epCount;
    }
  }

  const md = best.material_data || results.find((r) => r.material_data)?.material_data || {};
  const mainTitle = md.title || best.title || best.title_orig || 'Без названия';
  const englishTitle = best.title_orig || md.title_en || '';
  const year = best.year || md.year ? String(best.year || md.year) : '';
  const poster =
    md.poster_url ||
    md.anime_poster_url ||
    (Array.isArray(best.screenshots) && best.screenshots[0]) ||
    '';
  const screenshots = Array.isArray(md.screenshots) && md.screenshots.length > 0
    ? md.screenshots
    : Array.isArray(best.screenshots)
      ? best.screenshots
      : [];
  const backdrop = screenshots[0] || poster;
  const ratingVal =
    Number(md.shikimori_rating) ||
    Number(md.kinopoisk_rating) ||
    Number(md.imdb_rating) ||
    0;
  const genresArr = Array.isArray(md.anime_genres) && md.anime_genres.length > 0
    ? md.anime_genres
    : Array.isArray(md.genres)
      ? md.genres
      : [];
  const isMovie = String(best.type || '') === 'anime' && bestSeasons.length === 0;
  const totalEps = bestEpCount || best.episodes_count || md.episodes_total || 0;

  const firstSeason = bestSeasons[0];
  const episodes = firstSeason
    ? firstSeason.episodes.map((epNum, idx) => ({
        ordinal: epNum,
        name: '',
        preview: screenshots[idx % Math.max(1, screenshots.length)] || poster,
        durationMin: md.duration || null,
      }))
    : [];

  return {
    kodikId: String(best.id || ''),
    shikimoriId: best.shikimori_id ? String(best.shikimori_id) : null,
    kpId: best.kinopoisk_id ? String(best.kinopoisk_id) : null,
    title: mainTitle,
    englishTitle,
    overview: md.description || md.anime_description || 'Описание отсутствует.',
    year,
    rating: ratingVal > 0 ? ratingVal.toFixed(1) : '',
    backdrop,
    stillBackdrop: backdrop,
    coverBackdrop: poster,
    poster,
    genres: genresArr.slice(0, 5).join(', '),
    runtime: isMovie
      ? md.duration
        ? `${md.duration} мин`
        : 'Аниме-фильм'
      : totalEps
        ? `${totalEps} эп.`
        : 'Аниме',
    actors: [],
    similar: [],
    seasons: bestSeasons,
    currentSeasonNumber: firstSeason?.season || 1,
    episodes,
    isSeries: !isMovie,
  };
}

module.exports = {
  getKodikStreams,
  getKodikAnimeCatalog,
  searchKodikAnime,
  getKodikAnimeDetail,
};
