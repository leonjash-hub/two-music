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
const MAX_DURATION_SECONDS = Number(process.env.MAX_DURATION_SECONDS) || 7200;
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT) || 3;
let activeDownloads = 0;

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

function getBinaryVersion(cmd) {
  try {
    return execFileSync(cmd, ['--version'], { encoding: 'utf8', timeout: 4000 }).trim();
  } catch {
    return null;
  }
}

function extractVideoId(raw) {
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
    return id && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
  }
  if (host === 'youtube.com') {
    if (u.pathname === '/watch') {
      const id = u.searchParams.get('v');
      return id && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
    }
    const m = u.pathname.match(/^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{6,20})/);
    if (m) return m[1];
  }
  return null;
}

function validateYouTubeUrl(raw) {
  const id = extractVideoId(raw);
  return id ? `https://www.youtube.com/watch?v=${id}` : null;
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
        const cleanErr = stderr
          .split('\n')
          .filter((l) => l.includes('ERROR:'))
          .slice(-1)[0] || stderr.split('\n').filter(Boolean).slice(-2).join(' ');
        return reject(new Error(cleanErr.trim() || `yt-dlp finalizó con código ${code}`));
      }
      resolve({ stdout, stderr });
    });
  });
}

function runFfmpegConvert(inputUrlOrPath, outPath, { isM4a, bitrate }) {
  return new Promise((resolve, reject) => {
    const args = [
      '-y',
      '-i', inputUrlOrPath,
      '-vn',
      ...(isM4a ? ['-c:a', 'aac', '-b:a', '192k'] : ['-c:a', 'libmp3lame', '-b:a', bitrate.toLowerCase()]),
      outPath
    ];
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => proc.kill('SIGKILL'), 180000);
    proc.stderr.on('data', (c) => { stderr += c.toString(); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error('Error al convertir audio con ffmpeg.'));
      resolve();
    });
  });
}

function findCookiesSource() {
  return [process.env.YT_COOKIES_PATH, '/etc/secrets/cookies.txt'].find(
    (p) => p && fs.existsSync(p)
  ) || null;
}

function getBaseYtDlpArgs({ useCookies = false, cookieDir = os.tmpdir(), playerClient = '' } = {}) {
  const args = [
    '--no-playlist',
    '--no-check-certificates',
    '--js-runtimes', `node:${process.execPath}`,
    '--remote-components', 'ejs:github'
  ];

  if (process.env.YT_PROXY) {
    args.push('--proxy', process.env.YT_PROXY.trim());
  }

  if (playerClient) {
    args.push('--extractor-args', `youtube:player_client=${playerClient}`);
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

// Respaldo 1: Instancias Piped / Invidious cuando la IP de Render está bloqueada por YouTube
async function fetchFromPipedOrInvidious(videoId) {
  const pipedInstances = [
    'https://pipedapi.kavin.rocks',
    'https://pipedapi.adminforge.de',
    'https://api.piped.private.coffee',
    'https://pipedapi.nosebs.ru'
  ];

  for (const base of pipedInstances) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 9000);
      const r = await fetch(`${base}/streams/${videoId}`, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      clearTimeout(t);
      if (!r.ok) continue;
      const data = await r.json();
      if (data && Array.isArray(data.audioStreams) && data.audioStreams.length > 0) {
        const sorted = [...data.audioStreams].sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
        return {
          title: data.title || 'Audio de YouTube',
          author: data.uploader || 'YouTube',
          duration: Number(data.duration || 0),
          audioUrl: sorted[0].url
        };
      }
    } catch {
      // Probar siguiente instancia
    }
  }

  const invidiousInstances = [
    'https://inv.nadeko.net',
    'https://invidious.nerdvpn.de',
    'https://yewtu.be'
  ];

  for (const base of invidiousInstances) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 9000);
      const r = await fetch(`${base}/api/v1/videos/${videoId}`, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      clearTimeout(t);
      if (!r.ok) continue;
      const data = await r.json();
      const audios = (data.adaptiveFormats || []).filter((f) => String(f.type || '').startsWith('audio/'));
      if (audios.length > 0) {
        audios.sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
        return {
          title: data.title || 'Audio de YouTube',
          author: data.author || 'YouTube',
          duration: Number(data.lengthSeconds || 0),
          audioUrl: audios[0].url
        };
      }
    } catch {
      // Probar siguiente instancia
    }
  }

  return null;
}

// Respaldo 2: API Cobalt compatible
async function fetchFromCobalt(cleanUrl, { isM4a, bitrate }) {
  const cobaltInstances = [
    process.env.COBALT_API_URL,
    'https://api.cobalt.tools'
  ].filter(Boolean);

  for (const base of cobaltInstances) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 12000);
      const r = await fetch(base.endsWith('/') ? base : `${base}/`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          url: cleanUrl,
          downloadMode: 'audio',
          audioFormat: isM4a ? 'm4a' : 'mp3',
          audioBitrate: isM4a ? '128' : (bitrate === '320K' ? '320' : '192')
        })
      });
      clearTimeout(t);
      if (!r.ok) continue;
      const data = await r.json();
      if (data && data.url) return data.url;
    } catch {
      // Probar siguiente
    }
  }
  return null;
}

async function fetchInfoWithFallback(cleanUrl, videoId, tmpDir) {
  // 1. Intentar metadatos ligeros vía oEmbed de YouTube (nunca bloquea IP) + Piped para duración
  const piped = await fetchFromPipedOrInvidious(videoId);
  if (piped) {
    return {
      id: videoId,
      title: piped.title,
      author: piped.author,
      duration: piped.duration
    };
  }

  // 2. Intentar yt-dlp
  const strategies = [
    { label: 'info-vr', useCookies: false, playerClient: 'android_vr,ios' },
    { label: 'info-web', useCookies: Boolean(findCookiesSource()), playerClient: 'web,mweb' }
  ];
  for (const strat of strategies) {
    try {
      const { stdout } = await runYtDlp([
        ...getBaseYtDlpArgs({
          useCookies: strat.useCookies,
          cookieDir: tmpDir,
          playerClient: strat.playerClient
        }),
        '--dump-single-json',
        '--skip-download',
        '--ignore-no-formats-error',
        cleanUrl
      ], 30000);
      const data = JSON.parse(stdout);
      if (data && (data.title || data.id)) {
        return {
          id: data.id || videoId,
          title: data.track || data.title || 'Audio de YouTube',
          author: data.artist || data.uploader || data.channel || 'YouTube',
          duration: Number(data.duration || 0)
        };
      }
    } catch {
      // Continuar
    }
  }

  // 3. Fallback oEmbed oficial de YouTube para título y autor
  try {
    const oe = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(cleanUrl)}&format=json`);
    if (oe.ok) {
      const d = await oe.json();
      return {
        id: videoId,
        title: d.title || 'Audio de YouTube',
        author: d.author_name || 'YouTube',
        duration: 0
      };
    }
  } catch {}

  throw new Error('No se pudo leer la información del video.');
}

async function downloadWithFallback({ cleanUrl, videoId, ext, isM4a, bitrate, jobDir }) {
  const outPath = path.join(jobDir, `track.${ext}`);
  const outTemplate = path.join(jobDir, 'track.%(ext)s');
  const hasCookies = Boolean(findCookiesSource());

  // 1. Si hay proxy configurado o IP limpia, intentar yt-dlp primero
  const strategies = [
    { label: 'vr-ios', useCookies: false, playerClient: 'android_vr,ios' },
    ...(hasCookies ? [{ label: 'web-cookies', useCookies: true, playerClient: 'web,mweb' }] : [])
  ];

  const errors = [];
  for (const strat of strategies) {
    try {
      await runYtDlp([
        ...getBaseYtDlpArgs({
          useCookies: strat.useCookies,
          cookieDir: jobDir,
          playerClient: strat.playerClient
        }),
        '-f', 'bestaudio/best',
        '-x',
        '--audio-format', ext,
        '--audio-quality', isM4a ? '0' : bitrate,
        '--max-filesize', '150M',
        '-o', outTemplate,
        cleanUrl
      ], 120000);
      return;
    } catch (err) {
      errors.push(`[${strat.label}] ${err.message}`);
      const partialFiles = await fsp.readdir(jobDir).catch(() => []);
      for (const f of partialFiles) {
        if (f.startsWith('track.')) await fsp.rm(path.join(jobDir, f), { force: true }).catch(() => {});
      }
    }
  }

  // 2. Respaldo Piped / Invidious + conversión local con ffmpeg
  const piped = await fetchFromPipedOrInvidious(videoId);
  if (piped && piped.audioUrl) {
    await runFfmpegConvert(piped.audioUrl, outPath, { isM4a, bitrate });
    return;
  }

  // 3. Respaldo Cobalt
  const cobaltUrl = await fetchFromCobalt(cleanUrl, { isM4a, bitrate });
  if (cobaltUrl) {
    await runFfmpegConvert(cobaltUrl, outPath, { isM4a, bitrate });
    return;
  }

  throw new Error(
    'YouTube bloqueó la IP del servidor de Render y los espejos públicos están saturados. Configura la variable YT_PROXY en Render o intenta de nuevo en unos minutos.'
  );
}

app.get('/api/health', (_req, res) => {
  const ytdlpVersion = getBinaryVersion('yt-dlp');
  res.json({
    ok: true,
    version: '27',
    ytdlp: Boolean(ytdlpVersion),
    ytdlpVersion,
    ffmpeg: Boolean(getBinaryVersion('ffmpeg')),
    cookiesConfigured: Boolean(findCookiesSource()),
    proxyConfigured: Boolean(process.env.YT_PROXY),
    activeDownloads
  });
});

app.get('/api/info', async (req, res) => {
  const videoId = extractVideoId(req.query.url);
  const cleanUrl = videoId ? `https://www.youtube.com/watch?v=${videoId}` : null;
  if (!cleanUrl) {
    return res.status(400).json({ ok: false, error: 'Enlace de YouTube no válido.' });
  }
  const tmpDir = path.join(os.tmpdir(), 'twomusic-info-' + crypto.randomBytes(6).toString('hex'));
  try {
    await fsp.mkdir(tmpDir, { recursive: true });
    const info = await fetchInfoWithFallback(cleanUrl, videoId, tmpDir);
    if (info.duration > MAX_DURATION_SECONDS) {
      return res.status(400).json({ ok: false, error: 'El video supera la duración máxima permitida (2 horas).' });
    }
    return res.json({
      ok: true,
      id: videoId,
      title: info.title,
      author: info.author,
      duration: info.duration,
      thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    });
  } catch (err) {
    console.error('[info error]', err.message);
    return res.status(500).json({ ok: false, error: 'No se pudo leer el video: ' + err.message });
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
  const videoId = extractVideoId(req.query.url);
  const cleanUrl = videoId ? `https://www.youtube.com/watch?v=${videoId}` : null;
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
    await downloadWithFallback({ cleanUrl, videoId, ext, isM4a, bitrate, jobDir });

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
