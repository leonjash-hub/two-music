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

app.get('/api/info', async (req, res) => {
  const cleanUrl = validateYouTubeUrl(req.query.url);
  if (!cleanUrl) {
    return res.status(400).json({ ok: false, error: 'Enlace de YouTube no válido.' });
  }
  const tmpDir = path.join(os.tmpdir(), 'twomusic-info-' + crypto.randomBytes(6).toString('hex'));
  try {
    await fsp.mkdir(tmpDir, { recursive: true });
    const data = await fetchInfoWithFallback(cleanUrl, tmpDir);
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
