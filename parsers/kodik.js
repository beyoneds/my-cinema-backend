const axios = require('axios');

const TOKENS_JSON_URL =
  'https://raw.githubusercontent.com/YaNesyTortiK/AnimeParsers/refs/heads/main/kdk_tokns/tokens.json';

let cachedToken = process.env.KODIK_TOKEN || '';

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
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

async function getKodikStreams(kpId) {
  if (!kpId) return [];

  const token = await getWorkingToken();

  // 1. Поиск в базе Kodik по kinopoisk_id (POST-запрос)
  const { data } = await axios.post('https://kodik-api.com/search', null, {
    params: {
      token,
      kinopoisk_id: kpId,
    },
    timeout: 10000,
  });

  const first = data?.results?.[0];
  if (!first?.link) return [];

  const iframeUrl = first.link.startsWith('//') ? 'https:' + first.link : first.link;

  // 2. Загружаем HTML плеера Kodik и вытаскиваем параметры для получения .m3u8
  const { data: html } = await axios.get(iframeUrl, {
    headers: HEADERS,
    timeout: 10000,
  });

  const urlParamsMatch = html.match(/var\s+urlParams\s*=\s*'([^']+)'/);
  const typeMatch = html.match(/videoInfo\.type\s*=\s*'([^']+)'/);
  const hashMatch = html.match(/videoInfo\.hash\s*=\s*'([^']+)'/);
  const idMatch = html.match(/videoInfo\.id\s*=\s*'([^']+)'/);

  if (!urlParamsMatch || !typeMatch || !hashMatch || !idMatch) return [];

  const urlParams = JSON.parse(urlParamsMatch[1]);
  const origin = new URL(iframeUrl).origin;

  // 3. Запрашиваем прямые ссылки у плеера
  const form = new URLSearchParams({
    d: urlParams.d || '',
    d_sign: urlParams.d_sign || '',
    pd: urlParams.pd || '',
    pd_sign: urlParams.pd_sign || '',
    ref: urlParams.ref || '',
    ref_sign: urlParams.ref_sign || '',
    type: typeMatch[1],
    hash: hashMatch[1],
    id: idMatch[1],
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
        source: `Kodik (${first.translation?.title || 'Озвучка'})`,
        quality: `${quality}p`,
        url,
        referer: origin + '/',
      });
    }
  }

  return streams;
}

module.exports = { getKodikStreams };