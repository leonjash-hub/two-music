'use strict';

const express = require('express');
const cors = require('cors');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = Number(process.env.PORT) || 3001;
const MAX_DURATION_SECONDS = Number(process.env.MAX_DURATION_SECONDS) || 7200; // 2 horas
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT) || 3;
let activeDownloads = 0;

// CORS compatible con Cloudflare Pages (*.pages.dev), dominio personalizado o uso directo
const configuredOrigins = (process.env.ALLOWED_ORIGIN || '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean);

function isOriginAllowed(origin) {
  if (!origin) return true;
  if (configuredOrigins.length === 0) return true;
  if (configuredOrigins.includes('*') || configuredOrigins.includes(origin)) return true;
  try {
    const u = new URL(origin);
    if (u.protocol === 'https:' && u.hostname.endsWith('.pages.dev')) return true;
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return true;
  } catch {
    return false;
  }
  return false;
}

app.use(cors({
  origin(origin, cb) {
    cb(null, isOriginAllowed(origin));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Range', 'Content-Type', 'Authorization'],
  exposedHeaders: [
    'Content-Disposition',
    'Content-Length',
    'Content-Type',
    'Content-Range',
    'Accept-Ranges',
    'X-Track-Title',
    'X-Track-Author'
  ]
}));

function hasBinary(cmd) {
  try {
    execFileSync(cmd, ['--version'], { stdio: 'ignore', timeout: 4000 });
    return true;
  } catch {
    return false;
  }
}

function validateYouTubeUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(u.protocol)) return null;
  const host = u.hostname.replace(/^(www|m|music)\./i, '').toLowerCase();
  if (host === 'youtu.be') {
    const id = u.pathname.split('/').filter(Boolean)[0];
    if (!id || !/^[A-Za-z0-9_-]{6,20}$/.test(id)) return null;
    return `https://www.youtube.com/watch?v=${id}`;
  }
  if (host === 'youtube.com') {
    if (u.pathname === '/watch') {
      const id = u.searchParams.get('v');
      if (!id || !/^[A-Za-z0-9_-]{6,20}$/.test(id)) return null;
      return `https://www.youtube.com/watch?v=${id}`;
    }
    const m = u.pathname.match(/^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{6,20})/);
    if (m) return `https://www.youtube.com/watch?v=${m[1]}`;
  }
  return null;
}

function runYtDlpRaw(args, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const proc = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGKILL');
    }, timeoutMs);

    proc.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(err.code === 'ENOENT' ? 'yt-dlp no está instalado en el servidor.' : err.message));
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error('Tiempo de espera agotado al procesar el video.'));
      if (code !== 0) {
        console.error('[yt-dlp stderr]\n' + stderr.trim());
        const cleanErr = stderr.split('\n').filter(Boolean).slice(-4).join(' ').trim();
        const err = new Error(cleanErr || `yt-dlp finalizó con código ${code}`);
        err.ytdlpStderr = stderr;
        reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}


// Evita que varias pantallas disparen yt-dlp simultáneamente contra YouTube.
// Ante 429 / verificación anti-bot, se aplica una pausa global y no se prueban
// estrategias adicionales que solo empeorarían el bloqueo.
let ytDlpQueue = Promise.resolve();
let ytDlpCooldownUntil = 0;
let ytDlpLastBlockReason = '';
const YTDLP_BLOCK_COOLDOWN_MS = Math.max(60000, Number(process.env.YTDLP_BLOCK_COOLDOWN_MS) || 10 * 60 * 1000);

function classifyYtDlpError(err) {
  const msg = `${err?.message || ''}\n${err?.ytdlpStderr || ''}`.toLowerCase();
  if (msg.includes('429') || msg.includes('too many requests')) return 'HTTP 429: YouTube limitó las solicitudes desde el servidor';
  if (msg.includes("sign in to confirm") || msg.includes("confirm you're not a bot") || msg.includes('not a bot')) {
    return 'YouTube exige verificación anti-bot/autenticación';
  }
  if (msg.includes('cookies') && (msg.includes('no longer valid') || msg.includes('rotated') || msg.includes('invalid'))) {
    return 'Las cookies configuradas ya no son válidas';
  }
  return '';
}

function runYtDlp(args, timeoutMs = 45000) {
  const task = ytDlpQueue.then(async () => {
    const remaining = ytDlpCooldownUntil - Date.now();
    if (remaining > 0) {
      throw new Error(`YouTube temporalmente bloqueado. Reintenta en ${Math.ceil(remaining / 1000)} segundos. Motivo: ${ytDlpLastBlockReason}`);
    }
    try {
      return await runYtDlpRaw(args, timeoutMs);
    } catch (err) {
      const blockReason = classifyYtDlpError(err);
      if (blockReason) {
        ytDlpLastBlockReason = blockReason;
        ytDlpCooldownUntil = Date.now() + YTDLP_BLOCK_COOLDOWN_MS;
        console.warn(`[yt-dlp] Pausa global de ${Math.ceil(YTDLP_BLOCK_COOLDOWN_MS / 1000)}s: ${blockReason}`);
      }
      throw err;
    }
  });
  ytDlpQueue = task.catch(() => {});
  return task;
}

const searchCache = new Map();
const searchInflight = new Map();
function cachedSearch(key, ttlMs, producer) {
  const now = Date.now();
  const hit = searchCache.get(key);
  if (hit && hit.expiresAt > now) return Promise.resolve(hit.value);
  if (searchInflight.has(key)) return searchInflight.get(key);
  const pending = Promise.resolve().then(producer).then((value) => {
    searchCache.set(key, { value, expiresAt: Date.now() + ttlMs });
    return value;
  }).finally(() => searchInflight.delete(key));
  searchInflight.set(key, pending);
  return pending;
}

// ================= COOKIES (/etc/secrets/cookies.txt o YT_COOKIES_B64) + PO TOKEN SERVER (V43) =================
const ENV_COOKIES_TMP_PATH = path.join(os.tmpdir(), 'twomusic-env-cookies.txt');

function ensureEnvCookiesFile() {
  const b64 = String(process.env.YT_COOKIES_B64 || '').trim();
  if (!b64) return null;
  try {
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    if (!decoded.trim()) return null;
    if (!fs.existsSync(ENV_COOKIES_TMP_PATH)) {
      fs.writeFileSync(ENV_COOKIES_TMP_PATH, decoded, { mode: 0o600 });
    }
    return ENV_COOKIES_TMP_PATH;
  } catch (err) {
    console.warn('[cookies b64 decode error]', err.message);
    return null;
  }
}

function findCookiesSource() {
  const direct = [
    process.env.YT_COOKIES_PATH,
    '/etc/secrets/cookies.txt'
  ].find((p) => p && fs.existsSync(p));
  if (direct) return direct;
  return ensureEnvCookiesFile();
}

// Servidor local gratuito de PO Token (bgutil-ytdlp-pot-provider)
const POT_SERVER_SCRIPT = process.env.POT_SERVER_SCRIPT || '/opt/bgutil-pot/server/build/main.js';
const POT_SERVER_PORT = Number(process.env.POT_SERVER_PORT) || 4416;
let potServerProc = null;
let potServerRunning = false;

function getEffectivePotServerUrl() {
  const external = String(process.env.POT_SERVER_URL || '').trim();
  if (external) return external.replace(/\/+$/, '');
  if (potServerRunning || fs.existsSync(POT_SERVER_SCRIPT)) {
    return `http://127.0.0.1:${POT_SERVER_PORT}`;
  }
  return '';
}

function startLocalPotServer() {
  if (String(process.env.POT_SERVER_URL || '').trim()) {
    console.log('[PO Token] Usando servidor externo:', process.env.POT_SERVER_URL);
    return;
  }
  if (!fs.existsSync(POT_SERVER_SCRIPT)) {
    console.warn('[PO Token] Script local no encontrado en:', POT_SERVER_SCRIPT);
    return;
  }
  if (potServerProc) return;

  console.log(`[PO Token] Iniciando servidor local bgutil en 127.0.0.1:${POT_SERVER_PORT}...`);
  const proc = spawn(process.execPath, [POT_SERVER_SCRIPT, '--host', '127.0.0.1', '--port', String(POT_SERVER_PORT)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env
  });
  potServerProc = proc;
  potServerRunning = true;

  proc.stdout.on('data', (d) => {
    const line = d.toString().trim();
    if (line) console.log('[PO Token]', line);
  });
  proc.stderr.on('data', (d) => {
    const line = d.toString().trim();
    if (line) console.warn('[PO Token stderr]', line);
  });
  proc.on('exit', (code, signal) => {
    potServerProc = null;
    potServerRunning = false;
    console.warn(`[PO Token] Proceso detenido (code=${code}, signal=${signal}). Reiniciando en 3s...`);
    setTimeout(startLocalPotServer, 3000);
  });
  proc.on('error', (err) => {
    potServerProc = null;
    potServerRunning = false;
    console.error('[PO Token] Error al iniciar:', err.message);
  });
}

// Rotación opcional de proxies (solo si el usuario agrega proxies residenciales en YT_PROXIES)
let proxyCursor = 0;

function getProxyList() {
  const raw = String(process.env.YT_PROXIES || process.env.YT_PROXY || '').trim();
  if (!raw) return [];
  return raw
    .split(/[\n,;]+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function getRotatedProxies() {
  const list = getProxyList();
  if (!list.length) return [];
  const start = proxyCursor % list.length;
  proxyCursor = (proxyCursor + 1) % list.length;
  return [...list.slice(start), ...list.slice(0, start)];
}

function maskProxy(proxyUrl) {
  if (!proxyUrl) return 'direct';
  try {
    const u = new URL(proxyUrl);
    return `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}`;
  } catch {
    return 'proxy-configured';
  }
}

function getBaseYtDlpArgs({ useCookies = true, cookieDir = os.tmpdir(), playerClient = '', proxyUrl = '' } = {}) {
  const args = [
    '--no-playlist',
    '--force-ipv4',
    '--geo-bypass',
    '--js-runtimes', `node:${process.execPath}`,
    '--remote-components', 'ejs:github'
  ];

  if (proxyUrl) {
    args.push('--proxy', proxyUrl);
  }

  if (playerClient) {
    args.push('--extractor-args', `youtube:player_client=${playerClient}`);
  }

  const potServerUrl = getEffectivePotServerUrl();
  if (potServerUrl) {
    args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${potServerUrl}`);
  }

  if (useCookies) {
    const sourceCookies = findCookiesSource();
    if (sourceCookies) {
      const writableCookies = path.join(cookieDir, `cookies-${crypto.randomBytes(4).toString('hex')}.txt`);
      try {
        fs.copyFileSync(sourceCookies, writableCookies);
        args.push('--cookies', writableCookies);
      } catch {
        args.push('--cookies', sourceCookies);
      }
    }
  }
  return args;
}

// Prioridad gratuita (V43): 1) Cookies + PO Token local -> 2) PO Token sin cookies -> 3) Proxies opcionales
async function downloadWithFallback({ cleanUrl, ext, isM4a, bitrate, jobDir }) {
  const outTemplate = path.join(jobDir, 'track.%(ext)s');
  const hasCookies = Boolean(findCookiesSource());
  const proxies = getRotatedProxies();
  const strategies = [];

  if (hasCookies) {
    strategies.push(
      {
        label: 'direct-cookies-potoken-web',
        useCookies: true,
        proxyUrl: '',
        playerClient: 'web,mweb,tv_embedded',
        formatSelector: 'bestaudio/best'
      },
      {
        label: 'direct-cookies-potoken-default',
        useCookies: true,
        proxyUrl: '',
        playerClient: '',
        formatSelector: 'ba/b/best'
      }
    );
  }

  strategies.push(
    {
      label: 'direct-potoken-no-cookies-mweb',
      useCookies: false,
      proxyUrl: '',
      playerClient: 'mweb,web,tv_embedded,android_vr',
      formatSelector: 'ba/b/best'
    },
    {
      label: 'direct-potoken-no-cookies-ios',
      useCookies: false,
      proxyUrl: '',
      playerClient: 'ios,mweb,tv',
      formatSelector: 'ba/b/best'
    }
  );

  for (let i = 0; i < proxies.length; i++) {
    const p = proxies[i];
    strategies.push({
      label: `proxy-${i + 1}-potoken (${maskProxy(p)})`,
      useCookies: false,
      proxyUrl: p,
      playerClient: 'mweb,android_vr,tv_embedded',
      formatSelector: 'ba/b/best'
    });
  }

  let lastErr;
  for (const strat of strategies) {
    try {
      const args = [
        ...getBaseYtDlpArgs({
          useCookies: strat.useCookies,
          cookieDir: jobDir,
          playerClient: strat.playerClient,
          proxyUrl: strat.proxyUrl || ''
        }),
        '-f', strat.formatSelector,
        '-x',
        '--audio-format', ext,
        '--audio-quality', isM4a ? '0' : bitrate,
        '--max-filesize', '150M',
        '-o', outTemplate,
        cleanUrl
      ];

      await runYtDlp(args, 240000);
      console.log(`[download success via "${strat.label}"]`);
      return;
    } catch (err) {
      lastErr = err;
      console.warn(`[download strategy "${strat.label}" failed]:`, err.message);
      if (classifyYtDlpError(err)) break;
      const partialFiles = await fsp.readdir(jobDir).catch(() => []);
      for (const f of partialFiles) {
        if (f.startsWith('track.')) {
          await fsp.rm(path.join(jobDir, f), { force: true }).catch(() => {});
        }
      }
    }
  }
  throw lastErr;
}

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    version: '44',
    ytdlp: hasBinary('yt-dlp'),
    ffmpeg: hasBinary('ffmpeg'),
    cookiesConfigured: Boolean(findCookiesSource()),
    potServerRunning,
    potServerUrl: getEffectivePotServerUrl() || null,
    proxiesConfigured: getProxyList().length,
    ytDlpCooldownSeconds: Math.max(0, Math.ceil((ytDlpCooldownUntil - Date.now()) / 1000)),
    ytDlpLastBlockReason: ytDlpLastBlockReason || null,
    activeDownloads
  });
});

app.get('/api/info', async (req, res) => {
  const cleanUrl = validateYouTubeUrl(req.query.url);
  if (!cleanUrl) {
    return res.status(400).json({ ok: false, error: 'Enlace de YouTube no válido.' });
  }
  const tmpDir = path.join(os.tmpdir(), 'twomusic-info-' + crypto.randomBytes(6).toString('hex'));
  try {
    await fsp.mkdir(tmpDir, { recursive: true });
    const hasCookies = Boolean(findCookiesSource());
    const infoAttempts = [
      ...(hasCookies ? [{ useCookies: true, playerClient: 'web,mweb,tv_embedded' }] : []),
      { useCookies: false, playerClient: 'mweb,web,android_vr' }
    ];

    let stdout = '';
    let lastErr = null;
    for (const att of infoAttempts) {
      try {
        const result = await runYtDlp([
          ...getBaseYtDlpArgs({
            useCookies: att.useCookies,
            cookieDir: tmpDir,
            playerClient: att.playerClient,
            proxyUrl: ''
          }),
          '--dump-single-json',
          '--skip-download',
          cleanUrl
        ], 45000);
        stdout = result.stdout;
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) throw lastErr;

    const data = JSON.parse(stdout);
    const duration = Number(data.duration || 0);
    if (duration > MAX_DURATION_SECONDS) {
      return res.status(400).json({ ok: false, error: 'El video supera la duración máxima permitida (2 horas).' });
    }
    return res.json({
      ok: true,
      id: data.id || '',
      title: data.track || data.title || 'Audio de YouTube',
      author: data.artist || data.uploader || data.channel || 'YouTube',
      duration,
      thumbnail: data.id ? `https://i.ytimg.com/vi/${data.id}/hqdefault.jpg` : (data.thumbnail || '')
    });
  } catch (err) {
    console.error('[info error]', err.message);
    return res.status(500).json({ ok: false, error: 'No se pudo leer el video: ' + err.message });
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

app.get('/api/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 120);
  if (!q) {
    return res.status(400).json({ ok: false, error: 'Ingresa un término de búsqueda.' });
  }
  const requestedLimit = Number.parseInt(String(req.query.limit || '20'), 10);
  const searchLimit = Math.min(Math.max(Number.isFinite(requestedLimit) ? requestedLimit : 20, 1), 25);
  const tmpDir = path.join(os.tmpdir(), 'twomusic-search-' + crypto.randomBytes(6).toString('hex'));
  try {
    await fsp.mkdir(tmpDir, { recursive: true });
    const results = await cachedSearch(`search:${q.toLowerCase()}:${searchLimit}`, 10 * 60 * 1000, async () => {
      const { stdout } = await runYtDlp([
        ...getBaseYtDlpArgs({ useCookies: false, cookieDir: tmpDir }),
        '--flat-playlist',
        '--dump-single-json',
        '--skip-download',
        `ytsearch${searchLimit}:${q}`
      ], 30000);
      const data = JSON.parse(stdout);
      const entries = Array.isArray(data.entries) ? data.entries : [];
      return entries.filter((e) => e && e.id).slice(0, searchLimit).map((e) => ({
        id: e.id,
        title: e.title || 'Audio de YouTube',
        author: e.channel || e.uploader || 'YouTube',
        duration: Number(e.duration || 0),
        thumbnail: `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`,
        url: `https://www.youtube.com/watch?v=${e.id}`
      }));
    });
    return res.json({ ok: true, results });
  } catch (err) {
    console.error('[search error]', err.message);
    return res.status(500).json({ ok: false, error: 'No se pudo buscar en YouTube.' });
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

app.get('/api/thumbnail', async (req, res) => {
  const raw = String(req.query.url || '').trim();
  let u;
  try { u = new URL(raw); } catch { return res.status(400).end(); }
  const allowed = ['i.ytimg.com', 'img.youtube.com', 'i9.ytimg.com', 'lh3.googleusercontent.com'];
  if (u.protocol !== 'https:' || !allowed.includes(u.hostname.toLowerCase())) {
    return res.status(403).end();
  }
  try {
    const upstream = await fetch(u.href);
    if (!upstream.ok) return res.status(upstream.status).end();
    const ct = upstream.headers.get('content-type') || 'image/jpeg';
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(buf);
  } catch {
    res.status(502).end();
  }
});

app.get('/api/download', async (req, res) => {
  const cleanUrl = validateYouTubeUrl(req.query.url);
  if (!cleanUrl) {
    return res.status(400).json({ ok: false, error: 'Enlace de YouTube no válido.' });
  }
  if (activeDownloads >= MAX_CONCURRENT) {
    return res.status(429).json({ ok: false, error: 'El servidor está procesando otras descargas. Intenta de nuevo en unos segundos.' });
  }

  const format = String(req.query.format || 'm4a').toLowerCase();
  const isM4a = format === 'm4a';
  const bitrate = format === 'mp3-320' ? '320K' : '192K';
  const ext = isM4a ? 'm4a' : 'mp3';
  const mime = isM4a ? 'audio/mp4' : 'audio/mpeg';

  const jobDir = path.join(os.tmpdir(), 'twomusic-' + crypto.randomBytes(8).toString('hex'));
  activeDownloads++;

  const cleanup = async () => {
    try { await fsp.rm(jobDir, { recursive: true, force: true }); } catch {}
  };

  try {
    await fsp.mkdir(jobDir, { recursive: true });
    await downloadWithFallback({ cleanUrl, ext, isM4a, bitrate, jobDir });

    const files = await fsp.readdir(jobDir);
    const audioFile = files.find((f) => f.startsWith('track.') && f.endsWith('.' + ext))
      || files.find((f) => f.startsWith('track.'));
    if (!audioFile) {
      throw new Error('No se generó ningún archivo de audio.');
    }

    const fullPath = path.join(jobDir, audioFile);
    const stat = await fsp.stat(fullPath);

    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Content-Disposition', `attachment; filename="two-music-track.${ext}"`);

    const stream = fs.createReadStream(fullPath);
    res.on('close', cleanup);
    stream.on('error', (err) => {
      console.error('[stream error]', err.message);
      cleanup();
      if (!res.headersSent) res.status(500).json({ ok: false, error: 'Error al enviar el audio.' });
    });
    stream.pipe(res);
  } catch (err) {
    console.error('[download error]', err.message);
    await cleanup();
    if (!res.headersSent) {
      res.status(500).json({ ok: false, error: 'No se pudo descargar el audio: ' + err.message });
    }
  } finally {
    activeDownloads = Math.max(0, activeDownloads - 1);
  }
});

// Sirve la app web Two Music si se despliega en el mismo servidor
const frontendDir = path.resolve(__dirname, '..');
if (fs.existsSync(path.join(frontendDir, 'index.html'))) {
  app.use(express.static(frontendDir, {
    index: 'index.html',
    extensions: ['html']
  }));
}

// ================= STREAMING DIRECTO CON CACHÉ Y RANGE (TWO MUSIC BRIDGE) =================
const STREAM_CACHE_DIR = path.join(os.tmpdir(), 'twomusic-stream-cache');
if (!fs.existsSync(STREAM_CACHE_DIR)) {
  fs.mkdirSync(STREAM_CACHE_DIR, { recursive: true });
}
const activeStreamJobs = new Map();

async function ensureCachedStreamFile(videoId) {
  const safeId = String(videoId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!safeId || safeId.length < 6 || safeId.length > 20) return null;

  const finalPath = path.join(STREAM_CACHE_DIR, `${safeId}.m4a`);
  if (fs.existsSync(finalPath) && fs.statSync(finalPath).size > 0) {
    return finalPath;
  }

  if (activeStreamJobs.has(safeId)) {
    return activeStreamJobs.get(safeId);
  }

  const jobPromise = (async () => {
    const jobDir = path.join(os.tmpdir(), `twomusic-sjob-${safeId}-${crypto.randomBytes(4).toString('hex')}`);
    try {
      await fsp.mkdir(jobDir, { recursive: true });
      const cleanUrl = `https://www.youtube.com/watch?v=${safeId}`;
      await downloadWithFallback({ cleanUrl, ext: 'm4a', isM4a: true, bitrate: '0', jobDir });

      const files = await fsp.readdir(jobDir);
      const audioFile = files.find((f) => f.startsWith('track.'));
      if (!audioFile) return null;

      await fsp.copyFile(path.join(jobDir, audioFile), finalPath);
      return finalPath;
    } catch (err) {
      console.error(`[yt-stream] Error descargando ${safeId}:`, err.message);
      return null;
    } finally {
      await fsp.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    }
  })().finally(() => {
    activeStreamJobs.delete(safeId);
  });

  activeStreamJobs.set(safeId, jobPromise);
  return jobPromise;
}

app.get('/api/yt-stream/:videoId', async (req, res) => {
  try {
    const filePath = await ensureCachedStreamFile(req.params.videoId);
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(502).json({ ok: false, error: 'No se pudo obtener el stream de audio.' });
    }

    const stat = await fsp.stat(filePath);
    const fileSize = stat.size;
    const range = req.headers.range;

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'audio/mp4');
    res.setHeader('Cache-Control', 'public, max-age=86400');

    if (range) {
      const [startStr, endStr] = range.replace(/bytes=/, '').split('-');
      const start = parseInt(startStr, 10);
      const end = endStr ? parseInt(endStr, 10) : fileSize - 1;
      if (isNaN(start) || start >= fileSize || end >= fileSize) {
        return res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', end - start + 1);
      return fs.createReadStream(filePath, { start, end }).pipe(res);
    }

    res.status(200);
    res.setHeader('Content-Length', fileSize);
    return fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    console.error('[yt-stream error]', err.message);
    if (!res.headersSent) res.status(500).json({ ok: false, error: 'Error interno en streaming.' });
  }
});

app.post('/api/yt-preload/:videoId', (req, res) => {
  ensureCachedStreamFile(req.params.videoId).catch(() => {});
  res.json({ ok: true });
});

startLocalPotServer();

app.use(express.json({ limit: '1mb' }));

app.post('/api/ytmusic', async (req, res) => {
  try {
    const { query, q, limit = 10 } = req.body || {};
    const term = String(query || q || '').trim().slice(0, 120);
    if (!term) {
      return res.status(400).json({ ok: false, error: 'Falta el término de búsqueda.' });
    }

    const tmpDir = path.join(os.tmpdir(), 'twomusic-ytm-' + crypto.randomBytes(6).toString('hex'));
    try {
      await fsp.mkdir(tmpDir, { recursive: true });
      const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 20);
      const songs = await cachedSearch(`ytmusic:${term.toLowerCase()}:${safeLimit}`, 10 * 60 * 1000, async () => {
        const { stdout } = await runYtDlp([
          ...getBaseYtDlpArgs({ useCookies: false, cookieDir: tmpDir }),
          '--flat-playlist',
          '--dump-single-json',
          '--skip-download',
          `ytsearch${safeLimit}:${term}`
        ], 30000);
        const data = JSON.parse(stdout);
        const entries = Array.isArray(data.entries) ? data.entries : [];
        return entries.filter((e) => e && e.id).map((e) => ({
          id: e.id,
          videoId: e.id,
          title: e.title || 'Audio de YouTube',
          artist: e.channel || e.uploader || 'YouTube',
          duration: Number(e.duration || 0),
          cover: `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`,
          streamUrl: `/api/yt-stream/${e.id}`
        }));
      });

      return res.json({ ok: true, songs, artists: [], albums: [] });
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  } catch (err) {
    console.error('[ytmusic proxy error]', err.message);
    return res.status(500).json({ ok: false, error: 'Error consultando YouTube Music.' });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Two Music YouTube Backend v44 escuchando en http://0.0.0.0:${PORT}`);
});