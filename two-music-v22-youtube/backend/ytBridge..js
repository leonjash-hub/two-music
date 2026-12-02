const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const router = express.Router();

// Carpeta de caché en disco dentro de /app/data/audio_cache
const CACHE_DIR = path.join(process.cwd(), 'data', 'audio_cache');
if (!fs.existsSync(CACHE_DIR)) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
}

const activeDownloads = new Map();

// CORS abierto para que el index.html de Two Music consuma el audio sin bloqueos
router.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Range, Content-Type, Authorization');
  res.header('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

function getCachePath(videoId) {
  const safeId = videoId.replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(CACHE_DIR, `${safeId}.m4a`);
}

function downloadYoutubeAudio(videoId) {
  const safeId = videoId.replace(/[^a-zA-Z0-9_-]/g, '');
  const cachePath = getCachePath(safeId);

  if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
    return Promise.resolve(fs.readFileSync(cachePath));
  }

  if (activeDownloads.has(safeId)) {
    return activeDownloads.get(safeId);
  }

  const promise = new Promise((resolve) => {
    console.log(`[TwoMusic-Bridge] Descargando audio: ${safeId}`);

    const args = [
      '-f', 'bestaudio[ext=m4a]/bestaudio',
      '--no-playlist',
      '--no-warnings',
      '--geo-bypass',
      '-o', '-',
      `https://www.youtube.com/watch?v=${safeId}`
    ];

    const ytdlp = spawn('yt-dlp', args);
    const chunks = [];
    let stderr = '';

    ytdlp.stdout.on('data', (chunk) => chunks.push(chunk));
    ytdlp.stderr.on('data', (data) => (stderr += data.toString()));

    ytdlp.on('close', (code) => {
      if (code === 0 && chunks.length > 0) {
        const buffer = Buffer.concat(chunks);
        fs.writeFile(cachePath, buffer, (err) => {
          if (err) console.error(`[Cache] Error guardando ${safeId}:`, err);
        });
        console.log(`[TwoMusic-Bridge] Listo ${safeId} (${(buffer.length / 1024 / 1024).toFixed(2)} MB)`);
        resolve(buffer);
      } else {
        console.error(`[TwoMusic-Bridge] Falló ${safeId} (code ${code}):`, stderr);
        resolve(null);
      }
    });

    ytdlp.on('error', (err) => {
      console.error('[TwoMusic-Bridge] Spawn error:', err);
      resolve(null);
    });
  }).finally(() => {
    activeDownloads.delete(safeId);
  });

  activeDownloads.set(safeId, promise);
  return promise;
}

// Endpoint principal con soporte HTTP 206 Range para segundo plano sin cortes
router.get('/yt-stream/:videoId', async (req, res) => {
  const safeId = (req.params.videoId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) return res.status(400).json({ error: 'videoId inválido' });

  const cachePath = getCachePath(safeId);
  const range = req.headers.range;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', 'audio/mp4');
  res.setHeader('Cache-Control', 'public, max-age=86400');

  // 1. Servir desde disco con Range nativo si ya está cacheado
  if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
    const fileSize = fs.statSync(cachePath).size;
    if (range) {
      const [startStr, endStr] = range.replace(/bytes=/, '').split('-');
      const start = parseInt(startStr, 10);
      const end = endStr ? parseInt(endStr, 10) : fileSize - 1;
      if (start >= fileSize || end >= fileSize) {
        return res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', end - start + 1);
      return fs.createReadStream(cachePath, { start, end }).pipe(res);
    }
    res.status(200);
    res.setHeader('Content-Length', fileSize);
    return fs.createReadStream(cachePath).pipe(res);
  }

  // 2. Primera reproducción: descargar y servir con Range desde memoria
  const buffer = await downloadYoutubeAudio(safeId);
  if (!buffer) return res.status(502).json({ error: 'No se pudo extraer el audio' });

  const totalSize = buffer.length;
  if (range) {
    const [startStr, endStr] = range.replace(/bytes=/, '').split('-');
    const start = parseInt(startStr, 10);
    const end = endStr ? parseInt(endStr, 10) : totalSize - 1;
    if (start >= totalSize || end >= totalSize) {
      return res.status(416).setHeader('Content-Range', `bytes */${totalSize}`).end();
    }
    const slice = buffer.subarray(start, end + 1);
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
    res.setHeader('Content-Length', slice.length);
    return res.end(slice);
  }

  res.status(200);
  res.setHeader('Content-Length', totalSize);
  return res.end(buffer);
});

// Precarga de la siguiente canción en cola
router.post('/yt-preload/:videoId', (req, res) => {
  const { videoId } = req.params;
  if (videoId) downloadYoutubeAudio(videoId).catch(() => {});
  res.json({ ok: true });
});

module.exports = router;