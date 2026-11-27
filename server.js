const express = require('express');
const cors = require('cors');
const axios = require('axios');
const { getRezkaStreams } = require('./parsers/rezka');
const { getKodikStreams } = require('./parsers/kodik');

const app = express();
app.set('trust proxy', 1);
app.use(cors());

const PORT = process.env.PORT || 4000;

app.get('/health', (req, res) => {
  res.json({ status: 'ok', message: 'Backend работает' });
});

// Единый эндпоинт: ищет одновременно в HDRezka и Kodik
// Пример: http://localhost:4000/api/stream?kpId=435&title=Зеленая миля&year=1999
app.get('/api/stream', async (req, res) => {
  const { kpId, title, year } = req.query;

  if (!kpId && !title) {
    return res.status(400).json({ error: 'Нужен kpId или title' });
  }

  const [kodikRes, rezkaRes] = await Promise.allSettled([
    kpId ? getKodikStreams(kpId) : Promise.resolve([]),
    title ? getRezkaStreams(title, year) : Promise.resolve([]),
  ]);

  const rawStreams = [
    ...(kodikRes.status === 'fulfilled' ? kodikRes.value : []),
    ...(rezkaRes.status === 'fulfilled' ? rezkaRes.value : []),
  ];

  const baseHost = `${req.protocol}://${req.get('host')}`;
  const streams = rawStreams.map((item) => ({
    source: item.source,
    quality: item.quality,
    proxyUrl: `${baseHost}/api/proxy?url=${encodeURIComponent(
      item.url
    )}&referer=${encodeURIComponent(item.referer || '')}`,
    rawUrl: item.url,
  }));

  res.json({
    count: streams.length,
    streams,
    errors: {
      kodik: kodikRes.status === 'rejected' ? kodikRes.reason?.message : null,
      rezka: rezkaRes.status === 'rejected' ? rezkaRes.reason?.message : null,
    },
  });
});

// Встроенный HLS-прокси (.m3u8 и .ts сегменты)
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
      headers['Origin'] = new URL(referer).origin;
    }

    const isPlaylist = targetUrl.includes('.m3u8');

    const response = await axios.get(targetUrl, {
      headers,
      responseType: isPlaylist ? 'text' : 'stream',
      timeout: 15000,
    });

    if (isPlaylist) {
      const baseUrl = new URL(targetUrl);
      const proxyBase = `${req.protocol}://${req.get('host')}/api/proxy`;

      const rewritten = response.data
        .split('\n')
        .map((line) => {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) return line;
          const absoluteUrl = new URL(trimmed, baseUrl).toString();
          return `${proxyBase}?url=${encodeURIComponent(
            absoluteUrl
          )}&referer=${encodeURIComponent(referer)}`;
        })
        .join('\n');

      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      return res.send(rewritten);
    }

    if (response.headers['content-type']) {
      res.setHeader('Content-Type', response.headers['content-type']);
    }
    response.data.pipe(res);
  } catch (err) {
    console.error('Proxy error:', err.message);
    res.status(502).send('Proxy error');
  }
});

app.listen(PORT, () => {
  console.log(`Сервер запущен: http://localhost:${PORT}`);
});