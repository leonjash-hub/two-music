(function () {
  'use strict';

  const CLIENT_CONTEXT = {
    client: { clientName: 'WEB_REMIX', clientVersion: '1.20260101.01.00', hl: 'es', gl: 'PE' }
  };

  async function ytPost(endpoint, payload = {}) {
    if (!['search', 'browse'].includes(endpoint)) throw new Error('Consulta de YouTube Music no permitida.');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const response = await fetch('/api/ytmusic', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ endpoint, body: { context: CLIENT_CONTEXT, ...payload } })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message = data?.error?.message || data?.error || data?.detail || `Error proxy ytmusic: ${response.status}`;
        throw new Error(String(message));
      }
      return data;
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('La búsqueda de YouTube Music tardó demasiado.');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  function bestThumb(thumbs) {
    if (!Array.isArray(thumbs) || !thumbs.length) return '';
    return thumbs[thumbs.length - 1]?.url || thumbs[0]?.url || '';
  }

  function textFromRuns(runs) {
    return Array.isArray(runs) ? runs.map(run => run?.text || '').join('').trim() : '';
  }

  function getVideoId(item) {
    const runs = (item?.flexColumns || []).flatMap(column => column?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || []);
    const fromRuns = runs.map(run => run?.navigationEndpoint?.watchEndpoint?.videoId).find(Boolean);
    return item?.playlistItemData?.videoId ||
      item?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId ||
      item?.navigationEndpoint?.watchEndpoint?.videoId || fromRuns || null;
  }

  function parseDuration(item) {
    const runs = item?.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text?.runs || [];
    const raw = textFromRuns(runs);
    if (!raw) return 0;
    const parts = raw.split(':').map(Number);
    if (parts.some(part => !Number.isFinite(part))) return 0;
    return parts.reduce((total, part) => total * 60 + part, 0);
  }

  function parseResponsiveItem(item) {
    if (!item) return null;
    const cols = item.flexColumns || [];
    const title = textFromRuns(cols[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs);
    const subtitle = textFromRuns(cols[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs);
    const cover = bestThumb(item.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails);
    const videoId = getVideoId(item);
    const browseId = item.navigationEndpoint?.browseEndpoint?.browseId || null;
    let type = 'unknown';
    if (videoId) type = 'song';
    else if (browseId?.startsWith('UC')) type = 'artist';
    else if (browseId?.startsWith('MPREb_')) type = 'album';
    else if (browseId?.startsWith('VL')) type = 'playlist';
    if (!title || (!videoId && !browseId)) return null;
    return { type, title, artist: subtitle, cover, videoId, browseId, duration: parseDuration(item) };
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
    return { type, title, artist: subtitle, cover, videoId, browseId, duration: 0 };
  }

  function getSearchSections(data) {
    const sections = [];
    const tabs = data?.contents?.tabbedSearchResultsRenderer?.tabs || [];
    for (const tab of tabs) sections.push(...(tab?.tabRenderer?.content?.sectionListRenderer?.contents || []));
    const moreSections = data?.continuationContents?.sectionListContinuation?.contents || [];
    const moreShelf = data?.continuationContents?.musicShelfContinuation?.contents || [];
    if (moreSections.length) sections.push(...moreSections);
    if (moreShelf.length) sections.push({ musicShelfRenderer: { contents: moreShelf } });
    return sections;
  }

  function findContinuation(data, sections) {
    const candidates = [];
    for (const section of sections || []) {
      candidates.push(...(section?.musicShelfRenderer?.continuations || []));
      candidates.push(...(section?.musicCarouselShelfRenderer?.continuations || []));
    }
    const tabs = data?.contents?.tabbedSearchResultsRenderer?.tabs || [];
    for (const tab of tabs) {
      candidates.push(...(tab?.tabRenderer?.content?.sectionListRenderer?.continuations || []));
    }
    candidates.push(...(data?.continuationContents?.musicShelfContinuation?.continuations || []));
    candidates.push(...(data?.continuationContents?.sectionListContinuation?.continuations || []));
    for (const item of candidates) {
      const token = item?.nextContinuationData?.continuation || item?.nextRadioContinuationData?.continuation || item?.reloadContinuationData?.continuation;
      if (token) return token;
    }
    return null;
  }

  function parseSearchData(data) {
    const sections = getSearchSections(data);
    const result = { songs: [], artists: [], albums: [], continuation: findContinuation(data, sections) };
    for (const section of sections) {
      const card = section?.musicCardShelfRenderer;
      if (card) {
        const title = textFromRuns(card.title?.runs);
        const subtitle = textFromRuns(card.subtitle?.runs);
        const cover = bestThumb(card.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails);
        const endpoint = card.title?.runs?.[0]?.navigationEndpoint || null;
        const videoId = endpoint?.watchEndpoint?.videoId || null;
        const browseId = endpoint?.browseEndpoint?.browseId || null;
        if (videoId && title) result.songs.push({ type: 'song', title, artist: subtitle, cover, videoId, duration: 0 });
        else if (browseId?.startsWith('UC')) result.artists.push({ type: 'artist', title, artist: subtitle, cover, browseId });
        else if (browseId?.startsWith('MPREb_')) result.albums.push({ type: 'album', title, artist: subtitle, cover, browseId });
      }
      const shelf = section?.musicShelfRenderer || section?.musicPlaylistShelfRenderer;
      for (const entry of shelf?.contents || []) {
        const parsed = parseResponsiveItem(entry?.musicResponsiveListItemRenderer);
        if (!parsed) continue;
        if (parsed.type === 'song') result.songs.push(parsed);
        else if (parsed.type === 'artist') result.artists.push(parsed);
        else if (parsed.type === 'album') result.albums.push(parsed);
      }
    }
    const seen = new Set();
    result.songs = result.songs.filter(song => {
      if (!song.videoId || seen.has(song.videoId)) return false;
      seen.add(song.videoId);
      return true;
    });
    return result;
  }

  async function search(query, continuation) {
    if (!continuation && (!query || !String(query).trim())) return { songs: [], artists: [], albums: [], continuation: null };
    const payload = continuation ? { continuation: String(continuation) } : { query: String(query).trim() };
    return parseSearchData(await ytPost('search', payload));
  }

  async function getHome() {
    const data = await ytPost('browse', { browseId: 'FEmusic_home' });
    const sections = data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];
    const shelves = [];
    for (const section of sections) {
      const carousel = section?.musicCarouselShelfRenderer;
      if (!carousel) continue;
      const title = textFromRuns(carousel.header?.musicCarouselShelfBasicHeaderRenderer?.title?.runs);
      const items = (carousel.contents || []).map(entry => entry?.musicTwoRowItemRenderer ? parseTwoRowItem(entry.musicTwoRowItemRenderer) : parseResponsiveItem(entry?.musicResponsiveListItemRenderer)).filter(Boolean);
      if (items.length) shelves.push({ title: title || 'Recomendados', items });
    }
    return shelves;
  }

  async function getArtist(browseId) {
    const data = await ytPost('browse', { browseId });
    const header = data?.header?.musicImmersiveHeaderRenderer || data?.header?.musicVisualHeaderRenderer;
    const sections = data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];
    const topSongs = [], albums = [];
    for (const section of sections) {
      for (const entry of section?.musicShelfRenderer?.contents || []) {
        const item = parseResponsiveItem(entry?.musicResponsiveListItemRenderer);
        if (item?.videoId) topSongs.push(item);
      }
      for (const entry of section?.musicCarouselShelfRenderer?.contents || []) {
        const item = parseTwoRowItem(entry?.musicTwoRowItemRenderer);
        if (item?.type === 'album') albums.push(item);
      }
    }
    return { name: textFromRuns(header?.title?.runs), cover: bestThumb(header?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails), topSongs, albums };
  }

  async function getAlbum(browseId) {
    const data = await ytPost('browse', { browseId });
    const sections = data?.contents?.twoColumnBrowseResultsRenderer?.secondaryContents?.sectionListRenderer?.contents || data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];
    const tracks = [];
    for (const section of sections) {
      const shelf = section?.musicShelfRenderer || section?.musicPlaylistShelfRenderer;
      for (const entry of shelf?.contents || []) {
        const item = parseResponsiveItem(entry?.musicResponsiveListItemRenderer);
        if (item?.videoId) tracks.push(item);
      }
    }
    return tracks;
  }

  window.YTMusic = { getHome, search, getArtist, getAlbum };
})();
