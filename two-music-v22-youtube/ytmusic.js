// C:\TwoMusicAPK\www\ytmusic.js
// Motor de catálogo de YouTube Music (InnerTube) usando CapacitorHttp nativo

(function () {
  const BASE_URL = 'https://music.youtube.com/youtubei/v1';

  const CLIENT_CONTEXT = {
    client: {
      clientName: 'WEB_REMIX',
      clientVersion: '1.20260101.01.00',
      hl: 'es',
      gl: 'PE'
    }
  };

  async function ytPost(endpoint, payload) {
    const body = { context: CLIENT_CONTEXT, ...payload };

    const CapHttp = window.Capacitor?.Plugins?.CapacitorHttp;
    if (CapHttp) {
      const url = `${BASE_URL}/${endpoint}?prettyPrint=false`;
      const headers = {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36',
        'Origin': 'https://music.youtube.com',
        'Referer': 'https://music.youtube.com/'
      };
      const res = await CapHttp.post({ url, headers, data: body });
      return typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
    }

    // En la PWA (navegador), envía la petición al proxy propio
    const res = await fetch('/api/ytmusic', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint, body })
    });

    if (!res.ok) throw new Error(`Error proxy ytmusic: ${res.status}`);
    return res.json();
  }

  function bestThumb(thumbs) {
    if (!Array.isArray(thumbs) || thumbs.length === 0) return '';
    return thumbs[thumbs.length - 1].url || '';
  }

  function textFromRuns(runs) {
    if (!Array.isArray(runs)) return '';
    return runs.map((r) => r.text).join('').trim();
  }

  function parseResponsiveItem(item) {
    if (!item) return null;
    const cols = item.flexColumns || [];
    const title = textFromRuns(cols[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs);
    const subtitle = textFromRuns(cols[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs);
    const cover = bestThumb(item.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails);

    const videoId =
      item.playlistItemData?.videoId ||
      item.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
        ?.playNavigationEndpoint?.watchEndpoint?.videoId ||
      null;

    const browseId = item.navigationEndpoint?.browseEndpoint?.browseId || null;

    let type = 'unknown';
    if (videoId) type = 'song';
    else if (browseId?.startsWith('UC')) type = 'artist';
    else if (browseId?.startsWith('MPREb_')) type = 'album';
    else if (browseId?.startsWith('VL')) type = 'playlist';

    if (!title || (!videoId && !browseId)) return null;
    return { type, title, artist: subtitle, cover, videoId, browseId };
  }

  function parseTwoRowItem(item) {
    if (!item) return null;
    const title = textFromRuns(item.title?.runs);
    const subtitle = textFromRuns(item.subtitle?.runs);
    const cover = bestThumb(item.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail?.thumbnails);
    const videoId = item.navigationEndpoint?.watchEndpoint?.videoId || null;
    const browseId = item.navigationEndpoint?.browseEndpoint?.browseId || null;

    let type = 'unknown';
    if (videoId) type = 'song';
    else if (browseId?.startsWith('UC')) type = 'artist';
    else if (browseId?.startsWith('MPREb_')) type = 'album';
    else if (browseId?.startsWith('VL')) type = 'playlist';

    if (!title || (!videoId && !browseId)) return null;
    return { type, title, artist: subtitle, cover, videoId, browseId };
  }

  // 1. Catálogo de Inicio (secciones con canciones, álbumes y artistas en tendencia)
  async function getHome() {
    const data = await ytPost('browse', { browseId: 'FEmusic_home' });
    const sections =
      data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
        ?.sectionListRenderer?.contents || [];

    const shelves = [];
    for (const sec of sections) {
      const carousel = sec.musicCarouselShelfRenderer;
      if (!carousel) continue;

      const sectionTitle = textFromRuns(
        carousel.header?.musicCarouselShelfBasicHeaderRenderer?.title?.runs
      );
      const items = [];

      for (const entry of carousel.contents || []) {
        const parsed = entry.musicTwoRowItemRenderer
          ? parseTwoRowItem(entry.musicTwoRowItemRenderer)
          : parseResponsiveItem(entry.musicResponsiveListItemRenderer);
        if (parsed) items.push(parsed);
      }

      if (items.length > 0) {
        shelves.push({ title: sectionTitle || 'Recomendados', items });
      }
    }
    return shelves;
  }

  // 2. Buscador global (devuelve canciones, artistas y álbumes separados)
  async function search(query) {
    if (!query || !query.trim()) return { songs: [], artists: [], albums: [] };

    const data = await ytPost('search', { query: query.trim() });
    const sections =
      data?.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer?.content
        ?.sectionListRenderer?.contents || [];

    const result = { songs: [], artists: [], albums: [] };

    for (const sec of sections) {
      // Resultado destacado superior (Top Result)
      const card = sec.musicCardShelfRenderer;
      if (card) {
        const title = textFromRuns(card.title?.runs);
        const subtitle = textFromRuns(card.subtitle?.runs);
        const cover = bestThumb(card.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails);
        const videoId = card.title?.runs?.[0]?.navigationEndpoint?.watchEndpoint?.videoId || null;
        const browseId = card.title?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId || null;

        if (videoId) result.songs.push({ type: 'song', title, artist: subtitle, cover, videoId });
        else if (browseId?.startsWith('UC')) result.artists.push({ type: 'artist', title, artist: subtitle, cover, browseId });
        else if (browseId?.startsWith('MPREb_')) result.albums.push({ type: 'album', title, artist: subtitle, cover, browseId });
      }

      // Listas de resultados por categoría
      const shelf = sec.musicShelfRenderer;
      if (!shelf) continue;

      for (const entry of shelf.contents || []) {
        const parsed = parseResponsiveItem(entry.musicResponsiveListItemRenderer);
        if (!parsed) continue;
        if (parsed.type === 'song') result.songs.push(parsed);
        else if (parsed.type === 'artist') result.artists.push(parsed);
        else if (parsed.type === 'album') result.albums.push(parsed);
      }
    }

    return result;
  }

  // 3. Perfil de artista (foto, top canciones y álbumes)
  async function getArtist(browseId) {
    const data = await ytPost('browse', { browseId });
    const header =
      data?.header?.musicImmersiveHeaderRenderer ||
      data?.header?.musicVisualHeaderRenderer;

    const name = textFromRuns(header?.title?.runs);
    const cover = bestThumb(header?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails);

    const sections =
      data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
        ?.sectionListRenderer?.contents || [];

    const topSongs = [];
    const albums = [];

    for (const sec of sections) {
      if (sec.musicShelfRenderer) {
        for (const entry of sec.musicShelfRenderer.contents || []) {
          const item = parseResponsiveItem(entry.musicResponsiveListItemRenderer);
          if (item && item.videoId) topSongs.push(item);
        }
      }
      if (sec.musicCarouselShelfRenderer) {
        for (const entry of sec.musicCarouselShelfRenderer.contents || []) {
          const item = parseTwoRowItem(entry.musicTwoRowItemRenderer);
          if (item && item.type === 'album') albums.push(item);
        }
      }
    }

    return { name, cover, topSongs, albums };
  }

  // 4. Lista de canciones de un álbum o playlist
  async function getAlbum(browseId) {
    const data = await ytPost('browse', { browseId });
    const sections =
      data?.contents?.twoColumnBrowseResultsRenderer?.secondaryContents?.sectionListRenderer?.contents ||
      data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
        ?.sectionListRenderer?.contents ||
      [];

    const tracks = [];
    for (const sec of sections) {
      const shelf = sec.musicShelfRenderer || sec.musicPlaylistShelfRenderer;
      if (!shelf) continue;
      for (const entry of shelf.contents || []) {
        const item = parseResponsiveItem(entry.musicResponsiveListItemRenderer);
        if (item && item.videoId) tracks.push(item);
      }
    }
    return tracks;
  }

  // Exponer globalmente para usar desde cualquier parte de index.html
  window.YTMusic = { getHome, search, getArtist, getAlbum };
})();