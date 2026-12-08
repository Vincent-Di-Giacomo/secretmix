import http from 'node:http';
import { chromium } from 'playwright';

const PORT = Number(process.env.PORT || 8787);
const HOST = String(process.env.HOST || '127.0.0.1');
const API_KEY = String(process.env.SECRET_MIX_API_KEY || '').trim();
const MAX_BODY = 24 * 1024;
const REQUEST_TIMEOUT_MS = 240_000;
const MAX_SCROLL_STEPS = 700;
const MAX_CONCURRENT = 2;
const VERSION = '1.0.0';

let browserPromise = null;
let activeJobs = 0;
const waitingJobs = [];
const rateBuckets = new Map();

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-SecretMix-Key',
    'Access-Control-Allow-Private-Network': 'true',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function getClientKey(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown')
    .split(',')[0].trim();
}

function rateLimit(req) {
  const key = getClientKey(req);
  const now = Date.now();
  const item = rateBuckets.get(key) || { start: now, count: 0 };
  if (now - item.start > 60_000) {
    item.start = now;
    item.count = 0;
  }
  item.count++;
  rateBuckets.set(key, item);
  return item.count <= 12;
}

async function withSlot(job, signal) {
  if (activeJobs >= MAX_CONCURRENT) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Il server è occupato. Riprova tra poco.')), 30_000);
      waitingJobs.push(() => { clearTimeout(timer); resolve(); });
    });
  }
  if (signal && signal.aborted) throw new Error('Richiesta interrotta per timeout.');
  activeJobs++;
  try { return await job(); }
  finally {
    activeJobs--;
    const next = waitingJobs.shift();
    if (next) next();
  }
}

async function getBrowser() {
  if (!browserPromise) {
    browserPromise = chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    }).catch(err => {
      browserPromise = null;
      throw err;
    });
  }
  return browserPromise;
}

function parseSpotifyUrl(input, expectedType) {
  const raw = String(input || '').trim();
  const uri = raw.match(/^spotify:(track|playlist):([A-Za-z0-9]{22})$/i);
  if (uri) {
    if (expectedType && uri[1].toLowerCase() !== expectedType) throw new Error('Il link Spotify non è del tipo richiesto.');
    return { type: uri[1].toLowerCase(), id: uri[2] };
  }
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error('Incolla un link Spotify valido.'); }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 'open.spotify.com') throw new Error('Sono accettati soltanto link open.spotify.com.');
  const parts = parsed.pathname.split('/').filter(Boolean);
  const idx = parts.findIndex(part => ['track', 'playlist'].includes(part.toLowerCase()));
  const type = idx >= 0 ? parts[idx].toLowerCase() : '';
  const id = idx >= 0 ? parts[idx + 1] : '';
  if (!['track', 'playlist'].includes(type) || !/^[A-Za-z0-9]{22}$/.test(id || '')) {
    throw new Error('Il link deve indicare un singolo brano o una playlist Spotify.');
  }
  if (expectedType && type !== expectedType) throw new Error('Il link Spotify non è del tipo richiesto.');
  return { type, id };
}

function parseDuration(text) {
  const matches = String(text || '').match(/\b\d{1,3}:\d{2}(?::\d{2})?\b/g);
  if (!matches || !matches.length) return 0;
  const value = matches[matches.length - 1].split(':').map(Number);
  if (value.some(n => !Number.isFinite(n))) return 0;
  if (value.length === 2) return value[0] * 60 + value[1];
  return value[0] * 3600 + value[1] * 60 + value[2];
}

function parseCount(text) {
  const source = String(text || '');
  const re = /\b([\d.,\s]+)\s+(?:songs?|tracks?|brani|tracce|canzoni)\b/gi;
  let match;
  const counts = [];
  while ((match = re.exec(source)) !== null) {
    const digits = match[1].replace(/\D/g, '');
    const n = Number(digits);
    if (Number.isSafeInteger(n) && n > 0 && n < 100_001) counts.push(n);
  }
  return counts.length ? Math.max(...counts) : null;
}

async function createPage(signal) {
  const browser = await getBrowser();
  const context = await browser.newContext({
    locale: 'it-IT',
    viewport: { width: 1440, height: 1100 }
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  if (signal) {
    const closeOnAbort = () => { page.close().catch(() => {}); };
    if (signal.aborted) closeOnAbort();
    else signal.addEventListener('abort', closeOnAbort, { once: true });
    page.once('close', () => signal.removeEventListener('abort', closeOnAbort));
  }
  return { context, page };
}

async function scrapeTrack(id, signal) {
  const { context, page } = await createPage(signal);
  try {
    await page.goto(`https://open.spotify.com/track/${id}`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForTimeout(3500);
    const data = await page.evaluate(() => {
      const get = selector => document.querySelector(selector)?.textContent?.trim() || '';
      const title = get('h1') || document.querySelector('meta[property="og:title"]')?.content || '';
      const description = document.querySelector('meta[property="og:description"]')?.content || document.querySelector('meta[name="description"]')?.content || '';
      const ogImage = document.querySelector('meta[property="og:image"]')?.content || '';
      const images = [...document.querySelectorAll('img')].map(img => img.currentSrc || img.src).filter(Boolean);
      const artistLinks = [...document.querySelectorAll('a[href*="/artist/"]')]
        .map(a => a.textContent.trim()).filter(Boolean);
      const time = [...document.querySelectorAll('time')].map(el => el.textContent.trim()).find(Boolean) || '';
      const heading = title.replace(/\s*\|\s*Spotify\s*$/i, '').trim();
      let artist = [...new Set(artistLinks)].join(', ');
      if (!artist) {
        const m = description.match(/(?:song|track|brano)\s+by\s+([^·•\n]+)/i);
        if (m) artist = m[1].trim();
      }
      return { title: heading, author: artist, thumb: ogImage || images[0] || '', duration: time };
    });
    const duration = parseDuration(data.duration);
    if (!data.title || /^spotify$/i.test(data.title)) {
      throw new Error('Spotify non mostra i metadati di questo brano in modalità pubblica.');
    }
    return {
      success: true,
      id,
      title: data.title,
      author: data.author || '',
      thumb: data.thumb || '',
      duration,
      source: 'spotify-public-page'
    };
  } finally {
    await context.close().catch(() => {});
  }
}

async function collectPlaylistRows(page) {
  return page.evaluate(() => {
    const rowCandidates = [...document.querySelectorAll('[data-testid="tracklist-row"], [data-testid^="tracklist-row-"], [role="row"]')];
    const rows = rowCandidates.filter(row => row.querySelector('a[href*="/track/"]'));
    const first = rows[0] || null;
    let scroller = null;
    for (let node = first?.parentElement; node && node !== document.body; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (node.scrollHeight > node.clientHeight + 80 && /(auto|scroll|hidden)/.test(style.overflowY)) {
        scroller = node;
        break;
      }
    }
    if (!scroller) {
      scroller = [...document.querySelectorAll('*')]
        .filter(node => node.scrollHeight > node.clientHeight + 80 && /(auto|scroll|hidden)/.test(getComputedStyle(node).overflowY))
        .sort((a, b) => b.scrollHeight - a.scrollHeight)[0] || document.scrollingElement;
    }
    const isDocumentScroller = !scroller || scroller === document.scrollingElement || scroller === document.documentElement || scroller === document.body;
    const viewportTop = isDocumentScroller ? 0 : (scroller.getBoundingClientRect?.().top || 0);
    const scrollTop = isDocumentScroller ? (window.scrollY || document.documentElement.scrollTop || 0) : (scroller.scrollTop || 0);
    const fallbackRowHeight = first?.getBoundingClientRect().height || 56;
    const pageTitle = document.querySelector('main h1, h1')?.textContent?.trim() || '';
    const metaTitle = document.querySelector('meta[property="og:title"]')?.content || '';
    const cover = document.querySelector('meta[property="og:image"]')?.content || document.querySelector('main img')?.src || '';
    const mainText = document.querySelector('main')?.innerText || document.body.innerText || '';
    const items = rows.map((row, domIndex) => {
      const trackLink = [...row.querySelectorAll('a[href*="/track/"]')]
        .find(a => /\/track\/[A-Za-z0-9]{22}/.test(a.href));
      if (!trackLink) return null;
      const match = trackLink.href.match(/\/track\/([A-Za-z0-9]{22})/);
      if (!match) return null;
      const artistLinks = [...row.querySelectorAll('a[href*="/artist/"]')]
        .map(a => a.textContent.trim()).filter(Boolean);
      const title = (trackLink.textContent || trackLink.getAttribute('aria-label') || '').trim()
        || row.querySelector('[data-testid*="track-name"]')?.textContent?.trim()
        || row.innerText.split('\n').map(s => s.trim()).find(Boolean) || 'Brano Spotify';
      const durationText = [...row.querySelectorAll('time')].map(el => el.textContent.trim()).filter(Boolean).join(' ')
        || row.innerText;
      const rect = row.getBoundingClientRect();
      const ariaIndex = Number(row.getAttribute('aria-rowindex'));
      const dataIndexRaw = row.getAttribute('data-row-index') || row.getAttribute('data-index');
      const dataIndex = dataIndexRaw === null ? Number.NaN : Number(dataIndexRaw);
      const position = Number.isFinite(ariaIndex) && ariaIndex > 0 ? ariaIndex - 1
        : Number.isFinite(dataIndex) && dataIndex >= 0 ? dataIndex
        : Math.max(0, Math.round((scrollTop + rect.top - viewportTop) / fallbackRowHeight));
      const image = row.querySelector('img')?.currentSrc || row.querySelector('img')?.src || '';
      return {
        position,
        id: match[1],
        title: title.slice(0, 200),
        author: [...new Set(artistLinks)].join(', ').slice(0, 160),
        thumb: image,
        duration: (durationText.match(/\b\d{1,3}:\d{2}(?::\d{2})?\b/g) || []).slice(-1)[0] || ''
      };
    }).filter(Boolean);
    return {
      items,
      title: pageTitle || metaTitle.replace(/\s*\|\s*Spotify\s*$/i, '').trim(),
      cover,
      mainText: mainText.slice(0, 20_000),
      scrollTop,
      scrollHeight: scroller?.scrollHeight || document.documentElement.scrollHeight,
      clientHeight: scroller?.clientHeight || window.innerHeight,
      atBottom: scroller ? scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 8
        : window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 8
    };
  });
}

async function advancePlaylist(page) {
  return page.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-testid="tracklist-row"], [data-testid^="tracklist-row-"], [role="row"]')]
      .filter(row => row.querySelector('a[href*="/track/"]'));
    const first = rows[0] || null;
    let scroller = null;
    for (let node = first?.parentElement; node && node !== document.body; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (node.scrollHeight > node.clientHeight + 80 && /(auto|scroll|hidden)/.test(style.overflowY)) { scroller = node; break; }
    }
    if (!scroller) {
      scroller = [...document.querySelectorAll('*')]
        .filter(node => node.scrollHeight > node.clientHeight + 80 && /(auto|scroll|hidden)/.test(getComputedStyle(node).overflowY))
        .sort((a, b) => b.scrollHeight - a.scrollHeight)[0] || document.scrollingElement || document.documentElement;
    }
    const before = scroller.scrollTop;
    const step = Math.max(450, Math.floor(scroller.clientHeight * 0.78));
    scroller.scrollTop = Math.min(before + step, scroller.scrollHeight);
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    return { before, after: scroller.scrollTop, max: scroller.scrollHeight - scroller.clientHeight };
  });
}

async function scrapePlaylist(id, signal) {
  const { context, page } = await createPage(signal);
  try {
    await page.goto(`https://open.spotify.com/playlist/${id}`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForTimeout(3000);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid=\"tracklist-row\"], [data-testid^=\"tracklist-row-\"], [role=\"row\"]').length > 0 || document.querySelector('main h1, h1'), null, { timeout: 25_000 }).catch(() => {});

    const collected = new Map();
    let title = 'Playlist Spotify';
    let cover = '';
    let totalTracks = null;
    let noProgress = 0;
    let lastSize = 0;
    let bottomPasses = 0;
    let firstPosition = null;

    for (let step = 0; step < MAX_SCROLL_STEPS; step++) {
      if (signal && signal.aborted) throw new Error('Estrazione interrotta per timeout.');
      const batch = await collectPlaylistRows(page);
      if (batch.title && batch.title !== 'Spotify') title = batch.title.slice(0, 120);
      if (batch.cover) cover = batch.cover;
      const reportedCount = parseCount(batch.mainText);
      if (reportedCount !== null) totalTracks = reportedCount;

      for (const item of batch.items) {
        // Normalizza l'indice iniziale: evita di perdere brani duplicati nella playlist.
        if (firstPosition === null && Number.isFinite(item.position)) firstPosition = item.position;
        const key = Number.isFinite(item.position) ? item.position - (firstPosition || 0) : collected.size;
        const current = collected.get(key);
        if (!current || (current.title === 'Brano Spotify' && item.title !== 'Brano Spotify')) collected.set(key, item);
      }

      if (collected.size === lastSize) noProgress++;
      else noProgress = 0;
      lastSize = collected.size;

      if (totalTracks !== null && collected.size >= totalTracks) break;
      const moved = await advancePlaylist(page);
      if (moved.after >= moved.max - 8) bottomPasses++;
      else bottomPasses = 0;
      if (bottomPasses >= 2 && noProgress >= 3) break;
      if (noProgress >= 8 && moved.after === moved.before) break;
      await page.waitForTimeout(220);
    }

    const rows = [...collected.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item);
    const tracks = rows.map(item => ({
      id: item.id,
      title: item.title,
      author: item.author,
      thumb: item.thumb || cover,
      duration: parseDuration(item.duration),
      url: `https://open.spotify.com/track/${item.id}`
    }));

    if (!tracks.length) {
      const body = await page.locator('body').innerText().catch(() => '');
      if (/private playlist|playlist privata|log in to view|accedi per visualizzare/i.test(body)) {
        throw new Error('Questa playlist non è leggibile pubblicamente. Le playlist private richiedono un accesso che questo sistema senza OAuth non utilizza.');
      }
      throw new Error('Spotify non ha mostrato i brani della playlist. Potrebbe essere privata, bloccata o non disponibile nel tuo Paese.');
    }

    const complete = totalTracks !== null && tracks.length === totalTracks;
    return {
      success: complete,
      complete,
      playlistId: id,
      name: title,
      cover,
      totalTracks,
      foundTracks: tracks.length,
      tracks,
      source: 'spotify-public-web-player',
      message: complete
        ? `Importazione verificata: ${tracks.length} brani su ${totalTracks}.`
        : totalTracks === null
          ? `Sono stati letti ${tracks.length} brani, ma Spotify non ha esposto il totale. Completezza non verificabile.`
          : `Sono stati letti ${tracks.length} brani su ${totalTracks}. Importazione incompleta.`
    };
  } finally {
    await context.close().catch(() => {});
  }
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('Richiesta troppo grande.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('Corpo JSON non valido.'); }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-SecretMix-Key',
      'Access-Control-Allow-Private-Network': 'true',
      'Access-Control-Max-Age': '600'
    });
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  if (req.method === 'GET' && url.pathname === '/health') {
    try {
      const browser = await getBrowser();
      send(res, 200, { ok: true, service: 'Secret Mix Spotify Extractor', version: VERSION, ready: true, chromium: browser.version() });
    } catch (err) {
      send(res, 503, { ok: false, service: 'Secret Mix Spotify Extractor', version: VERSION, ready: false, message: 'Chromium non è installato o non si avvia. Esegui npx playwright install chromium.', detail: err.message });
    }
    return;
  }

  if (req.method !== 'POST' || !['/api/spotify/playlist', '/api/spotify/track'].includes(url.pathname)) {
    send(res, 404, { error: 'NOT_FOUND', message: 'Endpoint non trovato.' });
    return;
  }

  if (API_KEY && req.headers['x-secretmix-key'] !== API_KEY) {
    send(res, 401, { error: 'UNAUTHORIZED', message: 'Chiave del server non valida.' });
    return;
  }
  if (!rateLimit(req)) {
    send(res, 429, { error: 'RATE_LIMIT', message: 'Troppe richieste. Riprova tra un minuto.' });
    return;
  }

  let payload;
  try { payload = await readJson(req); }
  catch (err) { send(res, 400, { error: 'BAD_REQUEST', message: err.message }); return; }

  let spotify;
  try { spotify = parseSpotifyUrl(payload.url, url.pathname.endsWith('/playlist') ? 'playlist' : 'track'); }
  catch (err) { send(res, 400, { error: 'INVALID_SPOTIFY_URL', message: err.message }); return; }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const result = await withSlot(async () => {
      if (url.pathname.endsWith('/playlist')) return await scrapePlaylist(spotify.id, controller.signal);
      return await scrapeTrack(spotify.id, controller.signal);
    }, controller.signal);
    if (url.pathname.endsWith('/playlist') && !result.complete) {
      send(res, 422, { error: 'INCOMPLETE_PLAYLIST', message: result.message, partial: result });
    } else {
      send(res, 200, result);
    }
  } catch (err) {
    send(res, 502, {
      error: 'SPOTIFY_EXTRACTION_FAILED',
      message: controller.signal.aborted
        ? 'L’estrazione ha superato il tempo massimo. Riprova.'
        : (err && err.message ? err.message : 'Errore durante la lettura della pagina Spotify.')
    });
  } finally {
    clearTimeout(timer);
  }
});

if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) && !API_KEY) {
  console.error('Per esporre il server su una rete pubblica imposta SECRET_MIX_API_KEY con una chiave lunga e casuale.');
  process.exit(1);
}

server.listen(PORT, HOST, () => {
  console.log(`Secret Mix Spotify Extractor in ascolto su http://${HOST}:${PORT}`);
  console.log(API_KEY ? 'Protezione API key: attiva' : 'Protezione API key: disattivata (server limitato al PC locale)');
});

async function shutdown() {
  server.close();
  if (browserPromise) {
    try { const browser = await browserPromise; await browser.close(); } catch { /* ignore */ }
  }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
