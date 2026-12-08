import http from 'node:http';

const PORT = Number(process.env.PORT || 8787);
const HOST = String(process.env.HOST || '0.0.0.0');
const API_KEY = String(process.env.SECRET_MIX_API_KEY || '').trim();
const VERSION = '1.3.0';
const rateBuckets = new Map();

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-SecretMix-Key',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
}

function allowRequest(req) {
  const key = clientIp(req);
  const now = Date.now();
  const bucket = rateBuckets.get(key) || { start: now, count: 0 };
  if (now - bucket.start >= 60_000) {
    bucket.start = now;
    bucket.count = 0;
  }
  bucket.count++;
  rateBuckets.set(key, bucket);
  return bucket.count <= 30;
}

function requireKey(req, res) {
  if (!API_KEY || req.headers['x-secretmix-key'] === API_KEY) return true;
  send(res, 401, { ok: false, error: 'UNAUTHORIZED', message: 'Chiave del server non valida.' });
  return false;
}

function parseTrackUrl(raw) {
  let parsed;
  try { parsed = new URL(String(raw || '')); }
  catch { throw new Error('URL Spotify non valido.'); }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 'open.spotify.com') throw new Error('Sono accettati soltanto link open.spotify.com/track/...');
  const match = parsed.pathname.match(/(?:^|\/)track\/([A-Za-z0-9]{22})(?:$|\/)/);
  if (!match) throw new Error('Il link deve indicare un singolo brano Spotify.');
  return match[1];
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-SecretMix-Key',
      'Access-Control-Max-Age': '600'
    });
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    send(res, 200, { ok: true, service: 'Secret Mix Spotify Metadata Bridge', version: VERSION, ready: true, mode: 'official-oembed-only' });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/status') {
    if (!requireKey(req, res)) return;
    send(res, 200, { ok: true, authenticated: true, service: 'Secret Mix Spotify Metadata Bridge', version: VERSION });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/spotify/oembed') {
    if (!requireKey(req, res)) return;
    if (!allowRequest(req)) {
      send(res, 429, { ok: false, error: 'RATE_LIMIT', message: 'Troppe richieste. Riprova tra un minuto.' });
      return;
    }

    try {
      const trackId = parseTrackUrl(url.searchParams.get('url'));
      const canonicalUrl = `https://open.spotify.com/track/${trackId}`;
      const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(canonicalUrl)}`;
      const response = await fetch(oembedUrl, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(15_000)
      });
      if (!response.ok) {
        send(res, response.status === 404 ? 404 : 502, {
          ok: false,
          error: 'SPOTIFY_OEMBED_FAILED',
          message: response.status === 404 ? 'Spotify non trova questo brano o non lo rende incorporabile.' : `Spotify oEmbed ha risposto con HTTP ${response.status}.`
        });
        return;
      }
      const data = await response.json();
      send(res, 200, {
        ok: true,
        id: trackId,
        title: typeof data.title === 'string' ? data.title : '',
        thumb: typeof data.thumbnail_url === 'string' ? data.thumbnail_url : '',
        embedUrl: `https://open.spotify.com/embed/track/${trackId}?utm_source=generator&theme=0`,
        source: 'spotify-official-oembed'
      });
    } catch (error) {
      const message = error?.name === 'TimeoutError' ? 'Spotify non ha risposto entro 15 secondi.' : (error?.message || 'Errore durante il recupero dei metadati Spotify.');
      send(res, 400, { ok: false, error: 'SPOTIFY_OEMBED_FAILED', message });
    }
    return;
  }

  send(res, 404, { ok: false, error: 'NOT_FOUND', message: 'Endpoint non trovato.' });
});

if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) && !API_KEY) {
  console.error('Per esporre il server pubblicamente imposta SECRET_MIX_API_KEY.');
  process.exit(1);
}

server.listen(PORT, HOST, () => {
  console.log(`Secret Mix Spotify Metadata Bridge v${VERSION} in ascolto su ${HOST}:${PORT}`);
  console.log(API_KEY ? 'Protezione API key: attiva' : 'Protezione API key: disattivata');
});

function shutdown() {
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
