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
  methods: ['GET', 'OPTIONS'],
  exposedHeaders: ['Content-Disposition', 'Content-Length', 'Content-Type', 'X-Track-Title', 'X-Track-Author']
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

function runYtDlp(args, timeoutMs = 45000) {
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
        const cleanErr = stderr.split('\n').filter(Boolean).slice(-2).join(' ').trim();
        return reject(new Error(cleanErr || `yt-dlp finalizó con código ${code}`));
      }
      resolve({ stdout, stderr });
    });
  });
}

function findCookiesSource() {
  return [process.env.YT_COOKIES_PATH, '/etc/secrets/cookies.txt'].find(
    (p) => p && fs.existsSync(p)
  ) || null;
}

// ================= ROTACIÓN DE PROXIES (YT_PROXIES) + PO TOKEN (V42) =================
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

  const potServerUrl = String(process.env.POT_SERVER_URL || '').trim();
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

// Reintenta rotando proxies y clientes alternativos (evita mezclar cookies con múltiples proxies)
async function downloadWithFallback({ cleanUrl, ext, isM4a, bitrate, jobDir }) {
  const outTemplate = path.join(jobDir, 'track.%(ext)s');
  const hasCookies = Boolean(findCookiesSource());
  const proxies = getRotatedProxies();
  const strategies = [];

  if (proxies.length > 0) {
    // 1) Rotar proxies SIN cookies + clientes compatibles con PO Token
    for (let i = 0; i < proxies.length; i++) {
      const p = proxies[i];
      strategies.push({
        label: `proxy-${i + 1}-android-vr (${maskProxy(p)})`,
        useCookies: false,
        proxyUrl: p,
        playerClient: 'android_vr,tv_embedded,web',
        formatSelector: 'ba/b/best'
      });
    }
    // 2) Segundo intento en el primer proxy con cliente iOS/mweb
    strategies.push({
      label: `proxy-1-ios-mweb (${maskProxy(proxies[0])})`,
      useCookies: false,
      proxyUrl: proxies[0],
      playerClient: 'ios,mweb,tv',
      formatSelector: 'ba/b/best'
    });
  }

  // 3) Respaldo directo (con cookies si existen, o sin cookies con PO Token)
  if (hasCookies) {
    strategies.push(
      {
        label: 'direct-default-with-cookies',
        useCookies: true,
        proxyUrl: '',
        playerClient: '',
        formatSelector: 'bestaudio/best'
      },
      {
        label: 'direct-tv-web-with-cookies',
        useCookies: true,
        proxyUrl: '',
        playerClient: 'tv_embedded,tv,web_safari,web',
        formatSelector: 'ba/b/best'
      }
    );
  }

  strategies.push(
    {
      label: 'direct-no-cookies-android-vr',
      useCookies: false,
      proxyUrl: '',
      playerClient: 'android_vr,tv_embedded',
      formatSelector: 'ba/b/best'
    },
    {
      label: 'direct-no-cookies-ios-mweb',
      useCookies: false,
      proxyUrl: '',
      playerClient: 'ios,mweb,tv',
      formatSelector: 'ba/b/best'
    }
  );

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
    version: '42',
    ytdlp: hasBinary('yt-dlp'),
    ffmpeg: hasBinary('ffmpeg'),
    cookiesConfigured: Boolean(findCookiesSource()),
    proxiesConfigured: getProxyList().length,
    potServerConfigured: Boolean(process.env.POT_SERVER_URL),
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
    const infoProxies = getRotatedProxies();
    const infoProxy = infoProxies[0] || '';
    const { stdout } = await runYtDlp([
      ...getBaseYtDlpArgs({ useCookies: !infoProxy, cookieDir: tmpDir, proxyUrl: infoProxy }),
      '--dump-single-json',
      '--skip-download',
      cleanUrl
    ], 45000);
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
  const tmpDir = path.join(os.tmpdir(), 'twomusic-search-' + crypto.randomBytes(6).toString('hex'));
  try {
    await fsp.mkdir(tmpDir, { recursive: true });
    const { stdout } = await runYtDlp([
      ...getBaseYtDlpArgs({ useCookies: false, cookieDir: tmpDir }),
      '--flat-playlist',
      '--dump-single-json',
      '--skip-download',
      `ytsearch8:${q}`
    ], 30000);
    const data = JSON.parse(stdout);
    const entries = Array.isArray(data.entries) ? data.entries : [];
    const results = entries
      .filter((e) => e && e.id)
      .slice(0, 8)
      .map((e) => ({
        id: e.id,
        title: e.title || 'Audio de YouTube',
        author: e.channel || e.uploader || 'YouTube',
        duration: Number(e.duration || 0),
        thumbnail: `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`,
        url: `https://www.youtube.com/watch?v=${e.id}`
      }));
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

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Two Music YouTube Backend escuchando en http://0.0.0.0:${PORT}`);
});
