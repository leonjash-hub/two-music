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

function getBaseYtDlpArgs({ useCookies = true, cookieDir = os.tmpdir(), playerClient = '' } = {}) {
  const args = [
    '--no-playlist',
    '--js-runtimes', `node:${process.execPath}`
  ];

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

async function fetchInfoWithFallback(cleanUrl, tmpDir) {
  const hasCookies = Boolean(findCookiesSource());
  const strategies = [
    { label: 'info-tv-safari', useCookies: hasCookies, playerClient: 'tv,web_safari,android' },
    { label: 'info-vr-no-cookies', useCookies: false, playerClient: 'android_vr,tv,web_safari' },
    { label: 'info-default', useCookies: hasCookies, playerClient: '' }
  ];

  let lastErr;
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
      ], 45000);
      const data = JSON.parse(stdout);
      if (data && (data.title || data.id)) return data;
    } catch (err) {
      lastErr = err;
      console.warn(`[info strategy "${strat.label}" failed]:`, err.message);
    }
  }
  throw lastErr || new Error('No se pudo obtener la información del video.');
}

// Reintenta con clientes alternativos si YouTube responde "Requested format is not available"
async function downloadWithFallback({ cleanUrl, ext, isM4a, bitrate, jobDir }) {
  const outTemplate = path.join(jobDir, 'track.%(ext)s');
  const hasCookies = Boolean(findCookiesSource());

  const strategies = [
    {
      label: 'alt-clients-with-cookies',
      useCookies: hasCookies,
      playerClient: 'tv,web_safari,android,web',
      formatSelector: 'ba/b/best'
    },
    {
      label: 'alt-clients-vr',
      useCookies: false,
      playerClient: 'android_vr,tv,web_safari',
      formatSelector: 'ba/b/best'
    },
    {
      label: 'default',
      useCookies: hasCookies,
      playerClient: '',
      formatSelector: 'bestaudio/best'
    }
  ];

  let lastErr;
  for (const strat
