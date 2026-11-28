const axios = require('axios');
const cheerio = require('cheerio');

const MIRRORS = [
  process.env.REZKA_MIRROR || 'https://hdrezka.film',
  'https://hdrezka.ag',
  'https://rezka.ag',
  'https://hdrezka.me',
];

const BASE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
};

function buildTrashList() {
  const chars = ['@', '#', '!', '^', '$'];
  const list = [];
  for (const a of chars) {
    for (const b of chars) {
      list.push(Buffer.from(a + b).toString('base64'));
      for (const c of chars) {
        list.push(Buffer.from(a + b + c).toString('base64'));
      }
    }
  }
  return list;
}

const TRASH_B64 = buildTrashList();

function decodeRezkaStreams(raw) {
  if (!raw || typeof raw !== 'string') return [];

  let decoded = raw;
  if (raw.startsWith('#h')) {
    let cleaned = raw.slice(2);
    for (let i = 0; i < 2; i++) {
      for (const trash of TRASH_B64) {
        if (cleaned.includes(`//_//${trash}`)) {
          cleaned = cleaned.split(`//_//${trash}`).join('');
        }
      }
    }
    cleaned = cleaned.split('//_//').join('');

    try {
      decoded = Buffer.from(cleaned, 'base64').toString('utf8');
    } catch {
      return [];
    }
  }

  const qualities = [];
  const parts = decoded.split(',');
  for (const part of parts) {
    const match = part.match(/^\[([^\]]+)\](.+)$/);
    if (!match) continue;
    const quality = match[1].replace(/<[^>]*>/g, '').trim();
    const urls = match[2].split(' or ').map((u) => u.trim());
    const hls = urls.find((u) => u.includes('.m3u8')) || urls[0];
    if (hls && hls.startsWith('http')) {
      qualities.push({ quality, url: hls });
    }
  }
  return qualities;
}

async function tryMirror(mirror, title, year, options = {}) {
  const headers = { ...BASE_HEADERS, Referer: `${mirror}/` };

  // 1. Поиск фильма
  const searchUrl = `${mirror}/search/?do=search&subaction=search&q=${encodeURIComponent(
    title
  )}`;
  const { data: searchHtml } = await axios.get(searchUrl, {
    headers,
    timeout: 8000,
  });

  const $ = cheerio.load(searchHtml);
  let targetHref = '';

  $('.b-content__inline_item').each((_, el) => {
    if (targetHref) return;
    const link = $(el).find('.b-content__inline_item-link a').attr('href');
    const info = $(el).find('.b-content__inline_item-link div').text();
    if (link && (!year || info.includes(String(year)))) {
      targetHref = link;
    }
  });

  if (!targetHref) {
    targetHref = $('.b-content__inline_item .b-content__inline_item-link a')
      .first()
      .attr('href');
  }

  if (!targetHref) {
    console.log(`[Rezka] ${mirror}: ничего не найдено в поиске`);
    return null;
  }

  const fullUrl = new URL(targetHref, mirror).toString();
  console.log(`[Rezka] ${mirror}: найдена страница ${fullUrl}`);

  // 2. Загрузка страницы фильма и парсинг озвучек
  const { data: pageHtml } = await axios.get(fullUrl, {
    headers,
    timeout: 8000,
  });

  const $page = cheerio.load(pageHtml);
  const translations = [];
  const seenIds = new Set();

  $page('[data-translator_id]').each((_, el) => {
    const id = $page(el).attr('data-translator_id');
    const name = ($page(el).attr('title') || $page(el).text() || '').trim();
    if (id && name && !seenIds.has(String(id))) {
      seenIds.add(String(id));
      translations.push({ id: String(id), name });
    }
  });

  const movieMatch = pageHtml.match(/initCDNMoviesEvents\(\s*(\d+)\s*,\s*(\d+)/);
  const seriesMatch = pageHtml.match(/initCDNSeriesEvents\(\s*(\d+)\s*,\s*(\d+)/);
  const idFromUrl = fullUrl.match(/\/(\d+)-/)?.[1];

  const isSeries = Boolean(seriesMatch && !movieMatch);
  const movieId = movieMatch?.[1] || seriesMatch?.[1] || idFromUrl;

  // Если озвучки нашлись — берём первую русскую (не 238), иначе запасной 56 (Дубляж)
  const firstRu = translations.find((t) => t.id !== '238');
  const defaultTranslatorId =
    firstRu?.id || movieMatch?.[2] || seriesMatch?.[2] || '56';
  const activeTranslatorId = options.translatorId
    ? String(options.translatorId)
    : String(defaultTranslatorId);

  if (!movieId) {
    console.log(`[Rezka] ${mirror}: не удалось вытащить movieId`);
    return null;
  }

  // 3. Запрос потоков для выбранной озвучки
  const form = new URLSearchParams({
    id: movieId,
    translator_id: activeTranslatorId,
    action: isSeries ? 'get_stream' : 'get_movie',
  });
  if (isSeries) {
    form.set('season', String(options.season || 1));
    form.set('episode', String(options.episode || 1));
  }

  const { data: cdnData } = await axios.post(
    `${mirror}/ajax/get_cdn_series/?t=${Date.now()}`,
    form.toString(),
    {
      headers: {
        ...headers,
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: fullUrl,
        Origin: mirror,
      },
      timeout: 8000,
    }
  );

  if (!cdnData?.success || !cdnData?.url) {
    console.log(`[Rezka] ${mirror}: CDN не вернул url (success=${cdnData?.success})`);
    return null;
  }

  const streams = decodeRezkaStreams(cdnData.url);
  console.log(
    `[Rezka] ${mirror}: качеств — ${streams.length}, озвучек — ${translations.length}`
  );

  return {
    streams: streams.map((s) => ({
      source: 'HDRezka',
      quality: s.quality,
      url: s.url,
      referer: `${mirror}/`,
    })),
    translations,
    currentTranslatorId: activeTranslatorId,
    isSeries,
  };
}

async function getRezkaStreams(title, year = '', options = {}) {
  if (!title) {
    return { streams: [], translations: [], currentTranslatorId: null, isSeries: false };
  }

  for (const mirror of MIRRORS) {
    try {
      const result = await tryMirror(mirror, title, year, options);
      if (result && result.streams.length > 0) return result;
    } catch (err) {
      console.log(`[Rezka] ${mirror} ошибка: ${err.message}`);
    }
  }

  return { streams: [], translations: [], currentTranslatorId: null, isSeries: false };
}

module.exports = { getRezkaStreams };