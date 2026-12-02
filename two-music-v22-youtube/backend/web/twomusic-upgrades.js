(function () {
  'use strict';

  let platformSyncedFor = '';
  let lastSyncedAt = 0;
  let allUsersBackup = [];

  // 1) Oculta los botones de planes SOLO en las pantallas iniciales (se mantienen dentro de la app)
  function injectInitialPlansStyle() {
    if (document.getElementById('tm-upgrades-style')) return;
    const style = document.createElement('style');
    style.id = 'tm-upgrades-style';
    style.textContent = `
      #screen-auth [onclick*="plansModal"],
      #screen-onboarding [onclick*="plansModal"] {
        display: none !important;
      }
    `;
    document.head.appendChild(style);
  }

  function isNativeApk() {
    try {
      const cap = window.Capacitor;
      if (!cap) return false;
      if (typeof cap.isNativePlatform === 'function' && cap.isNativePlatform()) return true;
      if (typeof cap.getPlatform === 'function' && cap.getPlatform() !== 'web') return true;
    } catch (_) {}
    return false;
  }

  function esc(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatRelativeTime(iso) {
    if (!iso) return 'Sin registro';
    const ts = new Date(iso).getTime();
    if (!Number.isFinite(ts)) return 'Sin registro';
    const diffMin = Math.floor((Date.now() - ts) / 60000);
    if (diffMin < 2) return 'Ahora mismo';
    if (diffMin < 60) return `Hace ${diffMin} min`;
    const diffH = Math.floor(diffMin / 60);
    if (diffH < 24) return `Hace ${diffH} h`;
    const diffD = Math.floor(diffH / 24);
    if (diffD < 7) return `Hace ${diffD} d`;
    return new Date(ts).toLocaleDateString('es-PE', { day: '2-digit', month: 'short', year: '2-digit' });
  }

  // 2) Registra en Supabase si el usuario entró desde el APK o Web + última actividad
  async function syncPlatformForSession(session) {
    const userId = session?.user?.id;
    if (!userId || typeof sb === 'undefined' || !sb) return;
    if (platformSyncedFor === userId && Date.now() - lastSyncedAt < 120000) return;

    platformSyncedFor = userId;
    lastSyncedAt = Date.now();

    const apk = isNativeApk();
    const payload = {
      last_platform: apk ? 'apk' : 'web',
      last_seen_at: new Date().toISOString()
    };
    if (apk) payload.used_apk = true;

    try {
      await sb.from('profiles').update(payload).eq('id', userId);
    } catch (err) {
      console.warn('[tm-upgrades] No se pudo registrar plataforma:', err);
    }
  }

  function hookSupabaseTracking() {
    if (typeof sb === 'undefined' || !sb?.auth) return false;
    if (sb.__tmPlatformHooked) return true;
    sb.__tmPlatformHooked = true;

    sb.auth.getSession().then(({ data }) => {
      if (data?.session) syncPlatformForSession(data.session);
    }).catch(() => {});

    sb.auth.onAuthStateChange((_event, session) => {
      if (session) syncPlatformForSession(session);
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        sb.auth.getSession().then(({ data }) => {
          if (data?.session) syncPlatformForSession(data.session);
        }).catch(() => {});
      }
    });

    return true;
  }

  // 3) Amplía el Panel Admin con métricas de APK, activos 24h y filtro por origen
  function enhanceAdminLayout() {
    const statPending = document.getElementById('statPending');
    if (statPending && !document.getElementById('statApk')) {
      const grid = statPending.closest('.grid');
      if (grid) {
        grid.classList.remove('grid-cols-3');
        grid.classList.add('grid-cols-2', 'sm:grid-cols-5');

        const apkCard = document.createElement('div');
        apkCard.className = 'tm-card rounded-2xl p-4';
        apkCard.innerHTML = `
          <p class="text-xs text-[#00F5D4]">Usuarios APK</p>
          <p id="statApk" class="text-2xl font-extrabold text-[#00F5D4] mt-1">0</p>
        `;

        const active24Card = document.createElement('div');
        active24Card.className = 'tm-card rounded-2xl p-4';
        active24Card.innerHTML = `
          <p class="text-xs text-[#F3E5AB]">Activos (24h)</p>
          <p id="statActive24h" class="text-2xl font-extrabold text-[#F3E5AB] mt-1">0</p>
        `;

        grid.appendChild(apkCard);
        grid.appendChild(active24Card);
      }
    }

    const searchInput = document.getElementById('adminSearch');
    if (searchInput && !document.getElementById('adminPlatformFilter')) {
      const wrapper = document.createElement('div');
      wrapper.className = 'flex flex-wrap items-center gap-3';
      searchInput.parentNode.insertBefore(wrapper, searchInput);
      wrapper.appendChild(searchInput);

      const select = document.createElement('select');
      select.id = 'adminPlatformFilter';
      select.className = 'bg-[#111118] border border-white/10 rounded-xl px-3.5 py-2.5 text-sm text-white focus:outline-none focus:border-[#00F5D4]';
      select.innerHTML = `
        <option value="all">Todos los orígenes</option>
        <option value="apk">Solo App APK</option>
        <option value="web">Solo Web PWA</option>
        <option value="paid">Solo Pro / Plus</option>
      `;
      select.addEventListener('change', () => {
        if (typeof window.filterAdminTable === 'function') window.filterAdminTable();
      });
      wrapper.appendChild(select);
    }
  }

  function updateExtraAdminStats(users) {
    enhanceAdminLayout();
    const list = Array.isArray(users) ? users : [];
    const now = Date.now();
    const apkCount = list.filter((u) => u.used_apk || u.last_platform === 'apk').length;
    const active24h = list.filter((u) => {
      if (!u.last_seen_at) return false;
      const t = new Date(u.last_seen_at).getTime();
      return Number.isFinite(t) && now - t <= 24 * 60 * 60 * 1000;
    }).length;

    const elApk = document.getElementById('statApk');
    const el24h = document.getElementById('statActive24h');
    if (elApk) elApk.textContent = String(apkCount);
    if (el24h) el24h.textContent = String(active24h);
  }

  function hookAdminPanel() {
    if (typeof window.loadAdminUsers === 'function' && !window.loadAdminUsers.__tmEnhanced) {
      const origLoad = window.loadAdminUsers;
      const wrappedLoad = async function () {
        enhanceAdminLayout();
        const res = await origLoad.apply(this, arguments);
        const list = (typeof adminUsersCache !== 'undefined' && Array.isArray(adminUsersCache))
          ? adminUsersCache
          : allUsersBackup;
        allUsersBackup = list;
        updateExtraAdminStats(list);
        if (typeof window.filterAdminTable === 'function') window.filterAdminTable();
        return res;
      };
      wrappedLoad.__tmEnhanced = true;
      window.loadAdminUsers = wrappedLoad;
    }

    window.filterAdminTable = function () {
      const q = (document.getElementById('adminSearch')?.value || '').toLowerCase().trim();
      const pf = document.getElementById('adminPlatformFilter')?.value || 'all';
      const source = (typeof adminUsersCache !== 'undefined' && Array.isArray(adminUsersCache))
        ? adminUsersCache
        : allUsersBackup;

      const filtered = source.filter((u) => {
        const matchText =
          !q ||
          (u.email || '').toLowerCase().includes(q) ||
          (u.username || '').toLowerCase().includes(q);
        if (!matchText) return false;
        if (pf === 'apk') return !!(u.used_apk || u.last_platform === 'apk');
        if (pf === 'web') return !u.used_apk && u.last_platform !== 'apk';
        if (pf === 'paid') return u.plan === 'pro' || u.plan === 'plus';
        return true;
      });

      window.renderAdminRows(filtered);
    };

    window.renderAdminRows = function (users) {
      const tbody = document.getElementById('adminTableBody');
      if (!tbody) return;
      const fallbackAvatar = (typeof AVATARS !== 'undefined' && AVATARS[0]?.url) ? AVATARS[0].url : '';

      tbody.innerHTML = (users || []).map((u) => {
        const isApkUser = !!(u.used_apk || u.last_platform === 'apk');
        const platformBadge = isApkUser
          ? '<span class="px-1.5 py-0.5 rounded bg-[#00F5D4]/15 text-[#00F5D4] text-[10px] font-bold">APK</span>'
          : '<span class="px-1.5 py-0.5 rounded bg-white/10 text-zinc-300 text-[10px] font-bold">WEB</span>';
        const lastSeen = formatRelativeTime(u.last_seen_at || u.created_at);

        return `
          <tr class="hover:bg-white/5 transition">
            <td class="p-4 flex items-center gap-3">
              <img src="${esc(u.avatar_url || fallbackAvatar)}" class="w-9 h-9 rounded-lg object-cover border border-white/10" />
              <div>
                <div class="flex items-center gap-1.5">
                  <p class="font-bold text-white">${esc(u.username || 'Sin configurar')}</p>
                  ${platformBadge}
                </div>
                <span class="text-[10px] text-zinc-400">${esc(u.role || 'user')} · Última vez: ${esc(lastSeen)}</span>
              </div>
            </td>
            <td class="p-4 text-zinc-400 text-xs">${esc(u.email)}</td>
            <td class="p-4">
              <select onchange="adminUpdatePlan('${esc(u.id)}', this.value)" class="bg-[#09090D] border border-white/15 rounded-lg px-2.5 py-1.5 text-xs text-white">
                <option value="free" ${u.plan === 'free' ? 'selected' : ''}>Free (500 MB)</option>
                <option value="pro" ${u.plan === 'pro' ? 'selected' : ''}>Pro (15 GB)</option>
                <option value="plus" ${u.plan === 'plus' ? 'selected' : ''}>Plus (50 GB)</option>
              </select>
            </td>
            <td class="p-4">
              <span class="px-2.5 py-1 rounded-full text-xs font-bold ${u.is_active ? 'bg-emerald-500/20 text-emerald-400' : 'bg-red-500/20 text-red-400'}">
                ${u.is_active ? '● Activo' : '● Inactivo'}
              </span>
            </td>
            <td class="p-4 text-right">
              <button onclick="adminToggleActive('${esc(u.id)}', ${Boolean(u.is_active)})" class="px-3.5 py-1.5 rounded-lg text-xs font-bold transition ${u.is_active ? 'bg-white/10 hover:bg-red-500/20 text-zinc-300 hover:text-red-300' : 'bg-emerald-500 hover:bg-emerald-400 text-zinc-950'}">
                ${u.is_active ? 'Desactivar' : 'Activar cuenta'}
              </button>
            </td>
          </tr>
        `;
      }).join('');
    };
  }

  function init() {
    injectInitialPlansStyle();
    enhanceAdminLayout();
    hookAdminPanel();

    if (!hookSupabaseTracking()) {
      let tries = 0;
      const timer = setInterval(() => {
        tries += 1;
        if (hookSupabaseTracking() || tries > 20) clearInterval(timer);
      }, 300);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();