// Two Music — tendencias musicales globales y ranking de Radar.
// Requiere YOUTUBE_API_KEY para tendencias y SUPABASE_URL +
// SUPABASE_SERVICE_ROLE_KEY para consultar radar_tracks.
'use strict';
const express = require('express');
const router = express.Router();
const YT_API = 'https://www.googleapis.com/youtube/v3';

function getSupabaseConfig() {
  return {
    url: String(process.env.SUPABASE_URL || '').replace(/\/+$/, ''),
    key: String(process.env.SUPABASE_SERVICE_ROLE_KEY || '')
  };
}

function parseJson(text) {
  try { return text ? JSON.parse(text) : null; }
  catch { return text; }
}

async function getYouTubeMusicChart(region) {
  const key = String(process.env.YOUTUBE_API_KEY || '').trim();
  if (!key) throw new Error('Falta configurar YOUTUBE_API_KEY en Render.');
  const url = new URL(YT_API + '/videos');
  url.search = new URLSearchParams({
    part: 'snippet,statistics',
    chart: 'mostPopular',
    regionCode: region,
    videoCategoryId: '10',
    maxResults: '50',
    key
  }).toString();
  const response = await fetch(url, { headers: { Accept: 'application/json' } });
  const payload = parseJson(await response.text());
  if (!response.ok) {
    const message = payload && typeof payload === 'object'
      ? (payload.error?.message || payload.message)
      : String(payload || 'YouTube Data API no disponible.');
    throw new Error(message || 'YouTube Data API no disponible.');
  }
  return (payload?.items || []).map(video => ({
    id: String(video.id || ''),
    title: video.snippet?.title || 'Sin título',
    artist: video.snippet?.channelTitle || 'Artista',
    thumbnail: video.snippet?.thumbnails?.high?.url || video.snippet?.thumbnails?.medium?.url || '',
    viewCount: Number(video.statistics?.viewCount || 0),
    publishedAt: video.snippet?.publishedAt || null,
    url: 'https://www.youtube.com/watch?v=' + encodeURIComponent(video.id || '')
  })).filter(item => item.id);
}

async function getRadarRows(period) {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) throw new Error('Faltan SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY en Render.');
  const orderColumn = period === 'month' ? 'plays_month' : 'plays_week';
  const query = new URLSearchParams({
    select: 'id,title,artist_name,genre,audio_url,cover_url,plays_week,plays_month,created_at',
    order: orderColumn + '.desc,created_at.desc',
    limit: '50'
  });
  const response = await fetch(url + '/rest/v1/radar_tracks?' + query.toString(), {
    headers: {
      apikey: key,
      Authorization: 'Bearer ' + key,
      Accept: 'application/json'
    }
  });
  const payload = parseJson(await response.text());
  if (!response.ok) {
    const message = payload && typeof payload === 'object'
      ? (payload.message || payload.details || payload.hint)
      : String(payload || 'No se pudo consultar radar_tracks.');
    throw new Error(message || 'No se pudo consultar radar_tracks.');
  }
  return Array.isArray(payload) ? payload : [];
}

// Tendencias de YouTube: combina US, MX, PE y ES; cuenta en cuántos mercados aparece.
router.get('/api/music/trending', async (req, res) => {
  try {
    const requested = String(req.query.region || 'GLOBAL').toUpperCase();
    let markets;
    if (requested === 'GLOBAL') markets = ['US', 'MX', 'PE', 'ES'];
    else if (/^[A-Z]{2}$/.test(requested)) markets = [requested];
    else return res.status(400).json({ ok: false, error: 'Código de región no válido.' });

    const lists = await Promise.all(markets.map(getYouTubeMusicChart));
    const merged = new Map();
    lists.forEach((list, index) => list.forEach(item => {
      const existing = merged.get(item.id);
      if (existing) {
        existing.marketCount += 1;
        existing.markets.push(markets[index]);
        existing.viewCount = Math.max(existing.viewCount, item.viewCount);
      } else {
        merged.set(item.id, { ...item, marketCount: 1, markets: [markets[index]] });
      }
    }));
    const items = [...merged.values()]
      .sort((a, b) => b.marketCount - a.marketCount || b.viewCount - a.viewCount)
      .slice(0, 50);
    res.set('Cache-Control', 'public, max-age=300');
    return res.json({ ok: true, source: 'YouTube Data API · mostPopular · Music', region: requested, markets, metric: 'viewCount', items });
  } catch (error) {
    console.error('[music trending]', error.message);
    return res.status(502).json({ ok: false, error: error.message || 'No se pudieron cargar las tendencias de YouTube.' });
  }
});

// Radar: utiliza exclusivamente columnas confirmadas de public.radar_tracks.
router.get('/api/music/community-rankings', async (req, res) => {
  const period = String(req.query.period || 'week').toLowerCase();
  if (!['week', 'month'].includes(period)) {
    return res.status(400).json({ ok: false, error: 'period debe ser week o month.' });
  }
  try {
    const rows = await getRadarRows(period);
    const items = rows.map(row => ({
      id: 'rad-' + row.id,
      dbId: row.id,
      title: row.title || 'Canción sin título',
      artist: row.artist_name || 'Artista independiente',
      thumbnail: row.cover_url || '',
      plays: Number(period === 'week' ? row.plays_week : row.plays_month) || 0,
      isCommunity: true,
      url: row.audio_url || '',
      genre: row.genre || 'Independiente'
    }));
    res.set('Cache-Control', 'public, max-age=60');
    return res.json({ ok: true, source: 'Two Music · radar_tracks', period, items });
  } catch (error) {
    console.error('[community rankings]', error.message);
    return res.status(502).json({ ok: false, error: error.message || 'No se pudo cargar el ranking de la comunidad.' });
  }
});

module.exports = router;
