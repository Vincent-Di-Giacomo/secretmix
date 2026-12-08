import http from 'node:http';
import { chromium } from 'playwright';

const PORT = Number(process.env.PORT || 8787);
const HOST = String(process.env.HOST || '127.0.0.1');
const API_KEY = String(process.env.SECRET_MIX_API_KEY || '').trim();
const MAX_BODY = 24 * 1024;
const REQUEST_TIMEOUT_MS = 240_000;
const MAX_SCROLL_STEPS = 700;
const MAX_CONCURRENT = 1;
const VERSION = '1.2.0';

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
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--disable-default-apps', '--no-zygote', '--renderer-process-limit=2']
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

function parseDuration(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value > 10_000 ? value / 1000 : value);
  }
  const text = String(value || '').trim();
  if (!text) return 0;
  // ISO-8601, ad esempio PT3M42S.
  const iso = text.match(/^PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
  if (iso) {
    const seconds = Number(iso[1] || 0) * 3600 + Number(iso[2] || 0) * 60 + Number(iso[3] || 0);
    return seconds > 0 ? Math.round(seconds) : 0;
  }
  // Spotify può esporre la durata come millisecondi o secondi numerici.
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const numeric = Number(text);
    return numeric > 0 ? Math.round(numeric > 10_000 ? numeric / 1000 : numeric) : 0;
  }
  const matches = text.match(/\b\d{1,3}:\d{2}(?::\d{2})?\b/g);
  if (!matches || !matches.length) return 0;
  const parts = matches[matches.length - 1].split(':').map(Number);
  if (parts.some(n => !Number.isFinite(n))) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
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

function cleanTrackTitle(raw) {
  return String(raw || '')
    .replace(/\s*\|\s*Spotify\s*$/i, '')
    .replace(/\s*[-–—]\s*(?:song|track)\b.*$/i, '')
    .replace(/\s*,?\s*(?:a|an)\s+(?:song|track)\s+by\s+.*?(?:\s+on\s+Spotify)?$/i, '')
    .trim();
}

function artistFromText(raw) {
  const value = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!value) return '';
  const patterns = [
    /\b(?:song|track|brano)\b.*?\bby\s+(.+?)(?:\s*[|·•]|$)/i,
    /,\s*(?:a|an)\s+(?:song|track)\s+by\s+(.+?)\s+on\s+Spotify\.?$/i,
    /\s[-–—]\s*(?:song|track)(?:,.*)?\s+by\s+(.+?)(?:\s*\|\s*Spotify)?$/i
  ];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match?.[1]) return match[1].replace(/\s*\|\s*Spotify$/i, '').trim();
  }
  return '';
}

function artistFromDescription(raw, title) {
  const value = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!value) return '';
  const direct = artistFromText(value);
  if (direct) return direct.replace(/\s*\|\s*Spotify$/i, '').trim();
  const clean = value.replace(/\s*[|·•]\s*Spotify\s*$/i, '').trim();
  const parts = clean.split(/\s*[·•|]\s*/).map(part => part.trim()).filter(Boolean);
  if (parts.length >= 2 && title) {
    const target = title.toLowerCase();
    const first = parts[0].toLowerCase();
    const second = parts[1].toLowerCase();
    if (first === target || first.includes(target)) return parts[1];
    if (second === target || second.includes(target)) return parts[0];
  }
  const by = value.match(/(?:listen to\s+)?(.+?)\s+by\s+(.+?)(?:\s+on\s+Spotify)?(?:\s*[|·•]|$)/i);
  return by?.[2]?.trim() || '';
}

async function scrapeTrack(id, signal) {
  const { context, page } = await createPage(signal);
  try {
    await page.goto(`https://open.spotify.com/track/${id}`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForTimeout(6500);
    await page.waitForSelector('a[href*="/artist/"], meta[property="og:title"], h1', { timeout: 12_000 }).catch(() => {});
    const data = await page.evaluate(() => {
      const meta = selector => document.querySelector(selector)?.getAttribute('content')?.trim() || '';
      const h1 = document.querySelector('h1')?.textContent?.trim() || '';
      const ogTitle = meta('meta[property="og:title"]');
      const docTitle = document.title || '';
      const description = meta('meta[property="og:description"]') || meta('meta[name="description"]');
      const ogImage = meta('meta[property="og:image"]');
      const artistLinks = [...document.querySelectorAll('a[href*="/artist/"]')]
        .map(a => (a.textContent || a.getAttribute('aria-label') || a.getAttribute('title') || '').trim())
        .filter(name => name && !/^(?:view artist|artist|more)$/i.test(name));
      const metaMusicians = [...document.querySelectorAll('meta[property="music:musician"]')]
        .map(m => m.content || '').filter(Boolean);
      const durationMeta = meta('meta[property="music:duration"]') || meta('meta[property="og:audio:duration"]');
      const durationTime = [...document.querySelectorAll('time')]
        .map(el => el.getAttribute('datetime') || el.textContent.trim()).filter(Boolean);
      const image = ogImage || [...document.querySelectorAll('img')].map(img => img.currentSrc || img.src).find(Boolean) || '';

      const readArtist = value => {
        if (Array.isArray(value)) return value.map(item => typeof item === 'string' ? item : item?.name || '').filter(Boolean).join(', ');
        if (value && typeof value === 'object') return value.name || '';
        return typeof value === 'string' ? value : '';
      };
      let structuredTitle = '', structuredArtist = '', structuredDuration = 0;
      const visit = (node, depth = 0) => {
        if (!node || typeof node !== 'object' || depth > 24) return;
        if (Array.isArray(node)) { for (const child of node) visit(child, depth + 1); return; }
        const type = Array.isArray(node['@type']) ? node['@type'].join(' ') : String(node['@type'] || node.type || '');
        const artists = node.artists || node.byArtist || node.artist || node.credits?.artists;
        const name = typeof node.name === 'string' ? node.name.trim() : '';
        if (!structuredTitle && name && (artists || /MusicRecording|Track|Song/i.test(type))) structuredTitle = name;
        if (!structuredArtist && artists) structuredArtist = readArtist(artists);
        if (!structuredDuration) {
          const candidate = node.duration_ms ?? node.durationMs ?? node.duration ?? node.durationSeconds;
          if (candidate !== undefined && candidate !== null) {
            const raw = typeof candidate === 'object' ? candidate.value : candidate;
            const parsed = typeof raw === 'number' && /duration_ms|durationMs/.test(Object.keys(node).join(' ')) ? Math.round(raw / 1000) : raw;
            structuredDuration = parsed;
          }
        }
        for (const [key, child] of Object.entries(node)) {
          if (key === 'parent' || key === 'children') continue;
          visit(child, depth + 1);
        }
      };
      for (const script of document.querySelectorAll('script[type="application/ld+json"], script#__NEXT_DATA__, script[data-testid]')) {
        const text = script.textContent || '';
        if (!text.trim() || text.length > 8_000_000) continue;
        try { visit(JSON.parse(text)); } catch { /* alcuni script non contengono JSON valido */ }
      }
      // Alcune pagine Spotify includono duration_ms nell'oggetto track incorporato negli script.
      if (!structuredDuration) {
        for (const script of document.querySelectorAll('script')) {
          const text = script.textContent || '';
          if (!text.includes('duration_ms')) continue;
          const match = text.match(/"duration_ms"\s*:\s*(\d{4,7})/);
          if (match) { structuredDuration = Number(match[1]); break; }
        }
      }
      return { h1, ogTitle, docTitle, description, artistLinks, metaMusicians, durationMeta,
        durationTime, image, structuredTitle, structuredArtist, structuredDuration };
    });

    const rawTitle = data.structuredTitle || data.h1 || data.ogTitle || data.docTitle;
    let title = cleanTrackTitle(rawTitle);
    if (!title && data.ogTitle) title = cleanTrackTitle(data.ogTitle);
    let author = [...new Set(data.artistLinks)].join(', ');
    if (!author) author = String(data.structuredArtist || '').trim();
    if (!author) author = artistFromText(data.ogTitle) || artistFromText(data.description) || artistFromText(data.docTitle);
    if (!author) author = artistFromDescription(data.description, title) || artistFromDescription(data.ogTitle, title);

    // Usiamo soltanto la durata strutturata del brano o i meta tag musicali.
    // Un generico <time> della pagina può appartenere a un altro elemento/tracklist.
    const duration = parseDuration(data.structuredDuration) || parseDuration(data.durationMeta);

    if (!title || /^spotify$/i.test(title)) {
      throw new Error('Spotify non mostra il titolo del brano nella pagina pubblica. Il sito potrebbe aver richiesto l’accesso o limitato la richiesta dal server.');
    }

    return {
      success: true,
      id,
      title,
      author: author || '',
      thumb: data.image || '',
      duration,
      source: 'spotify-public-page',
      warning: !author ? 'Spotify non ha esposto il nome dell’artista nella pagina pubblica.' : (!duration ? 'Spotify non ha esposto la durata: la ricerca audio automatica verrà bloccata per evitare versioni sbagliate.' : '')
    };
  } finally {
    await context.close().catch(() => {});
  }
}
function parseYouTubeDuration(text) {
  const parts = String(text || '').trim().split(':').map(Number);
  if (parts.length < 2 || parts.length > 3 || parts.some(n => !Number.isInteger(n) || n < 0)) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
}

async function scrapeYouTubeSearch(query, maxResults = 20, signal) {
  const q = String(query || '').trim().slice(0, 200);
  if (!q) throw new Error('Inserisci il titolo e l’artista da cercare su YouTube.');
  const { context, page } = await createPage(signal);
  try {
    const searchUrl = 'https://www.youtube.com/results?hl=en&persist_hl=1&search_query=' + encodeURIComponent(q);
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForTimeout(1800);
    const items = await page.evaluate((limit) => {
      const textOf = value => value?.simpleText || value?.runs?.map(run => run.text || '').join('') || '';
      const found = new Map();
      const walk = node => {
        if (!node || typeof node !== 'object') return;
        const renderer = node.videoRenderer;
        if (renderer && renderer.videoId && /^[\w-]{11}$/.test(renderer.videoId)) {
          const title = textOf(renderer.title).trim();
          const author = textOf(renderer.ownerText || renderer.shortBylineText || renderer.longBylineText).trim();
          const durationText = textOf(renderer.lengthText).trim();
          const id = renderer.videoId;
          if (title && !found.has(id)) found.set(id, {
            videoId: id,
            title: title.slice(0, 200),
            author: author.slice(0, 160),
            duration: durationText,
            durationSeconds: 0
          });
        }
        if (Array.isArray(node)) {
          for (const value of node) walk(value);
        } else {
          for (const [key, value] of Object.entries(node)) {
            if (key !== 'videoRenderer') walk(value);
          }
        }
      };
      try { walk(window.ytInitialData || {}); } catch { /* DOM fallback below */ }
      if (!found.size) {
        for (const renderer of document.querySelectorAll('ytd-video-renderer')) {
          const anchor = renderer.querySelector('a#video-title');
          const href = anchor?.getAttribute('href') || '';
          const id = href.match(/[?&]v=([\w-]{11})/)?.[1];
          if (!id) continue;
          const title = anchor.getAttribute('title') || anchor.textContent.trim();
          const author = renderer.querySelector('#channel-name a, ytd-channel-name a')?.textContent?.trim() || '';
          const duration = renderer.querySelector('ytd-thumbnail-overlay-time-status-renderer')?.innerText?.trim() || '';
          if (title && !found.has(id)) found.set(id, { videoId: id, title: title.slice(0, 200), author: author.slice(0, 160), duration, durationSeconds: 0 });
        }
      }
      return [...found.values()].slice(0, limit);
    }, Math.max(5, Math.min(30, Number(maxResults) || 20)));

    const normalised = items.map(item => ({
      ...item,
      durationSeconds: parseYouTubeDuration(item.duration)
    }));
    return { success: true, query: q, count: normalised.length, items: normalised, source: 'youtube-public-search' };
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
      send(res, 503, { ok: false, service: 'Secret Mix Spotify Extractor', version: VERSION, ready: false, message: 'Chromium non è installato o non si avvia.', detail: err.message });
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/status') {
    if (API_KEY && req.headers['x-secretmix-key'] !== API_KEY) {
      send(res, 401, { ok: false, error: 'UNAUTHORIZED', message: 'Chiave del server non valida.' });
      return;
    }
    send(res, 200, { ok: true, authenticated: true, service: 'Secret Mix Spotify Extractor', version: VERSION });
    return;
  }

  const allowedPosts = ['/api/spotify/playlist', '/api/spotify/track', '/api/youtube/search'];
  if (req.method !== 'POST' || !allowedPosts.includes(url.pathname)) {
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

  console.log(`[request] ${req.method} ${url.pathname}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const result = await withSlot(async () => {
      if (url.pathname === '/api/youtube/search') {
        return await scrapeYouTubeSearch(payload.query, payload.maxResults, controller.signal);
      }
      let spotify;
      try { spotify = parseSpotifyUrl(payload.url, url.pathname.endsWith('/playlist') ? 'playlist' : 'track'); }
      catch (err) { const error = new Error(err.message); error.statusCode = 400; throw error; }
      if (url.pathname.endsWith('/playlist')) return await scrapePlaylist(spotify.id, controller.signal);
      return await scrapeTrack(spotify.id, controller.signal);
    }, controller.signal);

    if (url.pathname.endsWith('/playlist') && !result.complete) {
      console.log(`[result] playlist incomplete: ${result.tracks?.length || 0}/${result.totalTracks ?? 'unknown'}`);
      send(res, 422, { error: 'INCOMPLETE_PLAYLIST', message: result.message, partial: result });
    } else {
      if (url.pathname === '/api/spotify/track') console.log(`[result] Spotify track: title=${Boolean(result.title)} artist=${Boolean(result.author)} duration=${Number(result.duration || 0)}s image=${Boolean(result.thumb)}${result.warning ? ` warning=${result.warning}` : ''}`);
      if (url.pathname === '/api/youtube/search') console.log(`[result] YouTube search returned ${result.count || 0} candidates`);
      if (url.pathname.endsWith('/playlist')) console.log(`[result] playlist complete: ${result.tracks?.length || 0}`);
      send(res, 200, result);
    }
  } catch (err) {
    console.error(`[error] ${url.pathname}: ${err && err.message ? err.message : 'unknown error'}`);
    const statusCode = Number(err && err.statusCode) || 502;
    send(res, statusCode, {
      error: statusCode === 400 ? 'INVALID_SPOTIFY_URL' : 'SPOTIFY_EXTRACTION_FAILED',
      message: controller.signal.aborted
        ? 'L’estrazione ha superato il tempo massimo. Riprova.'
        : (err && err.message ? err.message : 'Errore durante la lettura della pagina esterna.')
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
