(function () {
  'use strict';

  const DEBOUNCE_MS = 450;
  const STREAM_TTL_MS = 25 * 60 * 1000;

  let searchTimer = null;
  let searchSeq = 0;
  let lastQuery = '';
  let ytSessionTracks = [];
  const streamCache = new Map(); // videoId -> { url, ts }

  function esc(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDuration(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n <= 0) return '';
    const m = Math.floor(n / 60);
    const s = Math.floor(n % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function extractVideoId(item) {
    if (!item) return '';
    const raw = item.videoId || item.ytVideoId || item.id || '';
    if (typeof raw === 'string' && raw.startsWith('ytm_')) return raw.slice(4);
    if (typeof window.getYouTubeVideoId === 'function' && item.url) {
      const parsed = window.getYouTubeVideoId(item.url);
      if (parsed) return parsed;
    }
    return String(raw).trim();
  }

  function normalizeItem(item) {
    const videoId = extractVideoId(item);
    if (!videoId) return null;

    const artist =
      item.artist ||
      item.author ||
      item.uploaderName ||
      item.channel ||
      (Array.isArray(item.artists)
        ? item.artists.map((a) => (typeof a === 'string' ? a : a?.name || '')).filter(Boolean).join(', ')
        : '') ||
      'YouTube Music';

    const cover =
      item.cover ||
      item.thumbnail ||
      item.thumb ||
      (Array.isArray(item.thumbnails) && item.thumbnails.length
        ? item.thumbnails[item.thumbnails.length - 1].url
        : '') ||
      `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`;

    return {
      id: `ytm_${videoId}`,
      ytVideoId: videoId,
      videoId,
      title: String(item.title || item.name || 'Sin título').trim(),
      artist: String(artist).trim(),
      album: String(item.album || 'YouTube Music').trim(),
      genre: 'YouTube',
      duration: Number(item.duration || item.durationSeconds || 0),
      cover,
      sourceUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
      url: item.streamUrl || item.audioUrl || null,
      isCloud: false,
      remoteOnly: false,
      isYTMStream: true,
      isYouTubeStream: true
    };
  }

  async function callYTMusicSearch(query) {
    const api = window.YTMusic;
    if (!api) throw new Error('window.YTMusic no está cargado.');
    const fn = api.search || api.searchSongs || api.searchMusic;
    if (typeof fn !== 'function') throw new Error('window.YTMusic no expone método search().');

    const raw = await fn.call(api, query);
    const list = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.items)
        ? raw.items
        : Array.isArray(raw?.results)
          ? raw.results
          : Array.isArray(raw?.songs)
            ? raw.songs
            : [];

    return list.map(normalizeItem).filter(Boolean);
  }

  // El catálogo de YouTube Music no entrega una URL de audio reproducible.
  // El audio se solicita al endpoint de streaming del backend de Render.
  const STREAM_BACKEND_BASE = 'https://two-music.onrender.com';

  async function resolveStreamUrl(track) {
    const videoId = String(track.ytVideoId || track.videoId || '').trim();
    if (!videoId) throw new Error('La canción no contiene un ID válido de YouTube.');

    const cached = streamCache.get(videoId);
    if (cached && Date.now() - cached.ts < STREAM_TTL_MS) {
      return cached.url;
    }

    let url = '';
    const suppliedUrl = typeof track.url === 'string' ? track.url.trim() : '';

    // Las rutas relativas deben apuntar a Render, no al dominio de Cloudflare.
    if (suppliedUrl.startsWith('https://') || suppliedUrl.startsWith('http://')) {
      url = suppliedUrl;
    } else if (suppliedUrl.startsWith('/api/yt-stream/')) {
      url = new URL(suppliedUrl, STREAM_BACKEND_BASE).href;
    } else {
      url = `${STREAM_BACKEND_BASE}/api/yt-stream/${encodeURIComponent(videoId)}`;
    }

    streamCache.set(videoId, { url, ts: Date.now() });
    return url;
  }

  function upsertSessionTrack(track) {
    const idx = ytSessionTracks.findIndex((x) => String(x.id) === String(track.id));
    if (idx >= 0) {
      ytSessionTracks[idx] = { ...ytSessionTracks[idx], ...track };
    } else {
      ytSessionTracks.push(track);
    }
  }

  // Inyecta las pistas de búsqueda en getAllTracks() sin ensuciar "Mi Biblioteca Offline"
  function hookTwoMusicPlayer() {
    if (typeof window.getAllTracks === 'function' && !window.getAllTracks.__ytmHooked) {
      const origGetAll = window.getAllTracks;
      const wrappedGetAll = function () {
        const base = origGetAll.apply(this, arguments) || [];
        const baseIds = new Set(base.map((x) => String(x.id)));
        const extras = ytSessionTracks.filter((t) => !baseIds.has(String(t.id)));
        return base.concat(extras);
      };
      wrappedGetAll.__ytmHooked = true;
      window.getAllTracks = wrappedGetAll;
    }

    // Si el usuario avanza/retrocede en la cola hacia otra canción de YouTube, resuelve su stream antes de reproducir
    if (typeof window.playTrackById === 'function' && !window.playTrackById.__ytmHooked) {
      const origPlay = window.playTrackById;
      const wrappedPlay = async function (id) {
        const sid = String(id || '');
        const ytTrack = ytSessionTracks.find((x) => String(x.id) === sid);
        if (ytTrack && !ytTrack.blob) {
          const cached = streamCache.get(ytTrack.ytVideoId);
          if (!ytTrack.url || !cached || Date.now() - cached.ts >= STREAM_TTL_MS) {
            try {
              ytTrack.url = await resolveStreamUrl(ytTrack);
            } catch (err) {
              console.error('[yt-ui] Error obteniendo stream:', err);
              alert('No se pudo cargar el audio de YouTube Music. Intenta de nuevo.');
              return;
            }
          }
        }
        return origPlay.apply(this, arguments);
      };
      wrappedPlay.__ytmHooked = true;
      window.playTrackById = wrappedPlay;
    }
  }

  function getOrCreateContainer() {
    let box = document.getElementById('ytmResultsSection');
    if (box) return box;

    box = document.createElement('section');
    box.id = 'ytmResultsSection';
    box.className = 'hidden mb-6 rounded-2xl border border-[#D4AF37]/25 bg-[#0B0B10]/90 p-4';

    const anchor =
      document.getElementById('emptyCloudBanner') ||
      document.getElementById('playlistHero') ||
      document.getElementById('viewSubtitle');

    if (anchor && anchor.parentNode) {
      anchor.parentNode.insertBefore(box, anchor.nextSibling);
    } else {
      document.body.appendChild(box);
    }
    return box;
  }

  function hideResults() {
    const box = document.getElementById('ytmResultsSection');
    if (box) {
      box.classList.add('hidden');
      box.innerHTML = '';
    }
  }

  function renderLoading(query) {
    const box = getOrCreateContainer();
    box.classList.remove('hidden');
    box.innerHTML = `
      <div class="flex items-center justify-between mb-2">
        <h3 class="text-xs font-bold uppercase tracking-wider text-[#F3E5AB]">Resultados en YouTube Music</h3>
        <span class="text-[11px] text-zinc-400">Buscando "${esc(query)}"...</span>
      </div>
      <div class="text-xs text-zinc-400 py-3">Consultando catálogo en vivo...</div>
    `;
  }

  function renderError(msg) {
    const box = getOrCreateContainer();
    box.classList.remove('hidden');
    box.innerHTML = `
      <div class="flex items-center justify-between mb-1">
        <h3 class="text-xs font-bold uppercase tracking-wider text-[#F3E5AB]">YouTube Music</h3>
      </div>
      <p class="text-xs text-red-400">${esc(msg)}</p>
    `;
  }

  function renderResults(query, items) {
    const box = getOrCreateContainer();
    box.classList.remove('hidden');

    if (!items.length) {
      box.innerHTML = `
        <div class="flex items-center justify-between mb-1">
          <h3 class="text-xs font-bold uppercase tracking-wider text-[#F3E5AB]">YouTube Music</h3>
          <span class="text-[11px] text-zinc-500">0 resultados</span>
        </div>
        <p class="text-xs text-zinc-400">No se encontraron canciones para "${esc(query)}".</p>
      `;
      return;
    }

    const rows = items
      .map((t, i) => {
        const dur = formatDuration(t.duration);
        return `
          <div class="ytm-row flex items-center gap-3 p-2 rounded-xl hover:bg-white/5 transition cursor-pointer" data-ytm-idx="${i}">
            <img src="${esc(t.cover)}" alt="" class="w-11 h-11 rounded-lg object-cover bg-zinc-900 shrink-0" loading="lazy" />
            <div class="min-w-0 flex-1">
              <div class="text-sm font-semibold text-white truncate">${esc(t.title)}</div>
              <div class="text-xs text-zinc-400 truncate">${esc(t.artist)}${dur ? ' · ' + esc(dur) : ''}</div>
            </div>
            <button type="button" class="ytm-dl-btn shrink-0 px-2.5 py-1.5 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-[11px] font-semibold text-zinc-200 transition" data-ytm-dl="${i}" title="Guardar en tu biblioteca offline">
              ↓ Offline
            </button>
            <button type="button" class="ytm-play-btn shrink-0 px-3 py-1.5 rounded-lg bg-[#D4AF37] hover:bg-[#F3E5AB] text-black text-xs font-bold transition" data-ytm-play="${i}">
              ▶
            </button>
          </div>
        `;
      })
      .join('');

    box.innerHTML = `
      <div class="flex items-center justify-between mb-3">
        <h3 class="text-xs font-bold uppercase tracking-wider text-[#F3E5AB]">Resultados en YouTube Music</h3>
        <span class="text-[11px] text-zinc-400">${items.length} canciones</span>
      </div>
      <div class="space-y-1.5 max-h-80 overflow-y-auto pr-1">${rows}</div>
    `;

    box.querySelectorAll('.ytm-row').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('.ytm-dl-btn')) return;
        const idx = Number(row.getAttribute('data-ytm-idx'));
        playResultAt(items, idx, row.querySelector('.ytm-play-btn'));
      });
    });

    box.querySelectorAll('.ytm-dl-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = Number(btn.getAttribute('data-ytm-dl'));
        downloadResultAt(items[idx], btn);
      });
    });
  }

  async function playResultAt(items, index, btnEl) {
    const track = items[index];
    if (!track) return;

    items.forEach(upsertSessionTrack);
    hookTwoMusicPlayer();

    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = '...';
    }

    try {
      // Sincroniza la cola para que Siguiente / Anterior funcionen con estos resultados
      try {
        if (typeof currentQueue !== 'undefined' && Array.isArray(currentQueue)) {
          currentQueue.length = 0;
          items.forEach((item) => currentQueue.push(item));
        }
      } catch (_) {}

      // YouTube Music debe usar el motor HTMLAudioElement de Two Music.
      // No pasar por un reproductor/iframe de video de YouTube.
      if (typeof window.playYouTubeStreamTrack === 'function') {
        await window.playYouTubeStreamTrack(track);
      } else {
        await window.playTrackById(track.id);
      }
    } finally {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = '▶';
      }
    }
  }

  async function downloadResultAt(track, btnEl) {
    if (!track) return;
    if (typeof window.importAudioFromYouTube !== 'function') {
      alert('La función de descarga offline no está disponible.');
      return;
    }

    const importInput = document.getElementById('musicImportUrl');
    if (importInput) importInput.value = track.sourceUrl;

    btnEl.disabled = true;
    const prevText = btnEl.textContent;
    btnEl.textContent = 'Guardando...';

    try {
      await window.importAudioFromYouTube(track.sourceUrl);
      btnEl.textContent = '✓ Guardada';
    } catch (err) {
      console.error('[yt-ui] Error en descarga offline:', err);
      btnEl.textContent = prevText;
      btnEl.disabled = false;
    }
  }

  async function runSearch(rawQuery) {
    const query = String(rawQuery || '').trim();
    if (query.length < 2) {
      lastQuery = '';
      hideResults();
      return;
    }
    if (query === lastQuery) return;
    lastQuery = query;

    const seq = ++searchSeq;
    renderLoading(query);

    try {
      const items = await callYTMusicSearch(query);
      if (seq !== searchSeq) return;
      renderResults(query, items);
    } catch (err) {
      if (seq !== searchSeq) return;
      console.error('[yt-ui] Error buscando en YouTube Music:', err);
      renderError(err.message || 'No se pudo consultar YouTube Music.');
    }
  }

  function scheduleSearch(rawQuery) {
    clearTimeout(searchTimer);
    const q = String(rawQuery || '').trim();
    if (q.length < 2) {
      lastQuery = '';
      hideResults();
      return;
    }
    searchTimer = setTimeout(() => runSearch(q), DEBOUNCE_MS);
  }

  function init() {
    hookTwoMusicPlayer();

    const input = document.getElementById('searchInput');
    if (input) {
      input.addEventListener('input', (e) => scheduleSearch(e.target.value));
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          clearTimeout(searchTimer);
          runSearch(input.value);
        }
      });
    }

    // Conecta también los botones de géneros (data-tm-search-term)
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-tm-search-term]');
      if (!btn) return;
      const term = btn.getAttribute('data-tm-search-term') || '';
      if (term) {
        clearTimeout(searchTimer);
        runSearch(term);
      }
    });

    // Oculta el panel si el usuario limpia la búsqueda
    if (typeof window.clearGlobalSearch === 'function' && !window.clearGlobalSearch.__ytmHooked) {
      const origClear = window.clearGlobalSearch;
      const wrappedClear = function () {
        lastQuery = '';
        hideResults();
        return origClear.apply(this, arguments);
      };
      wrappedClear.__ytmHooked = true;
      window.clearGlobalSearch = wrappedClear;
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();