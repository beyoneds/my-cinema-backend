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

// Генерация всех мусорных вставок HDRezka (2- и 3-символьные комбинации @#!^$ в base64)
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

// Универсальный декодер строки потоков HDRezka
function decodeRezkaStreams(raw) {
  if (!raw || typeof raw !== 'string') return [];

  // Если поток не зашифрован (сразу начинается с [360p] или http)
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

  // Разбираем формат: [720p]https://...mp4 or https://...m3u8,[1080p]...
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

async function tryMirror(mirror, title, year) {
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
    return [];
  }

  const fullUrl = new URL(targetHref, mirror).toString();
  console.log(`[Rezka] ${mirror}: найдена страница ${fullUrl}`);

  // 2. Загрузка страницы фильма
  const { data: pageHtml } = await axios.get(fullUrl, {
    headers,
    timeout: 8000,
  });

  const movieMatch = pageHtml.match(/initCDNMoviesEvents\(\s*(\d+)\s*,\s*(\d+)/);
  const seriesMatch = pageHtml.match(/initCDNSeriesEvents\(\s*(\d+)\s*,\s*(\d+)/);
  const idFromUrl = fullUrl.match(/\/(\d+)-/)?.[1];

  const isSeries = Boolean(seriesMatch && !movieMatch);
  const movieId = movieMatch?.[1] || seriesMatch?.[1] || idFromUrl;
  const translatorId = movieMatch?.[2] || seriesMatch?.[2] || '238';

  if (!movieId) {
    console.log(`[Rezka] ${mirror}: не удалось вытащить movieId`);
    return [];
  }

  // 3. Запрос потоков
  const form = new URLSearchParams({
    id: movieId,
    translator_id: translatorId,
    action: isSeries ? 'get_stream' : 'get_movie',
  });
  if (isSeries) {
    form.set('season', '1');
    form.set('episode', '1');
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
    return [];
  }

  const streams = decodeRezkaStreams(cdnData.url);
  console.log(`[Rezka] ${mirror}: расшифровано качеств — ${streams.length}`);

  return streams.map((s) => ({
    source: 'HDRezka',
    quality: s.quality,
    url: s.url,
    referer: `${mirror}/`,
  }));
}

async function getRezkaStreams(title, year = '') {
  if (!title) return [];

  for (const mirror of MIRRORS) {
    try {
      const streams = await tryMirror(mirror, title, year);
      if (streams.length > 0) return streams;
    } catch (err) {
      console.log(`[Rezka] ${mirror} ошибка: ${err.message}`);
    }
  }

  return [];
}

module.exports = { getRezkaStreams };