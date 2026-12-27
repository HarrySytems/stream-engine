/**
 * FilmTV TikTok Clone - Main Application Logic v2.7.0
 * Correcciones definitivas:
 * 1. Cero audio fantasma: Al cambiar de video o scroll, todos los demás reproductores
 *    se silencian y destruyen de inmediato (iframe.src = 'about:blank') evitando reproducción en segundo plano.
 * 2. Persistencia real de sonido: Al activar sonido, TODAS las secciones y videos posteriores
 *    suenan automáticamente sin tener que presionar el botón de nuevo (reintentos inteligentes y detección de playerState).
 * 3. Catálogo completo día a día (16,300+ títulos, estrenos diarios automáticos y paginación TMDB en vivo):
 *    cero repeticiones a los 10 reels, historial persistente en localStorage y badges reales de ESTRENO.
 * 4. Bloqueo de zoom táctil y snap 100% estilo TikTok.
 * 5. Sin botón de compartir, sin badge TRAILER HD.
 */

(function () {
  'use strict';

  // ============================================================
  // ESTADO GLOBAL DE LA APLICACIÓN
  // ============================================================
  let currentSection     = 'para_ti';
  let currentFeed        = [];
  let currentActiveIndex  = 0;
  let isGlobalMuted      = true;   // Empieza en mute para permitir autoplay seguro sin bloqueo de Chrome
  let hasUserInteracted  = false;  // Se vuelve true con el primer toque o click
  let currentMountedId   = null;   // ID del contenido montado actualmente
  let currentHlsInstance = null;
  let scrollDebounceTimer = null;
  let isWheelScrolling   = false;
  let wheelTimeout       = null;
  let lastWheelTime      = 0;
  let targetWheelIndex   = 0;
  let feedObserver       = null;
  let isAppending        = false;
  let activeSectionRequestId = 0;
  let reelsApiSupported  = true;
  let dailyEstrenosCache = { date: '', updatedAt: '', loaded: false, items: [] };
  let dailyEstrenosPromise = null;
  let activeFeedIds      = new Set();

  const TMDB_API_KEY = window.TMDB_API_KEY || '04c35731a5ee918f014970082a0088b1';

  // Fallback visual SVG limpio si alguna imagen externa falla al cargar (nunca muestra iconos rotos)
  const SAFE_POSTER_FALLBACK_SVG = 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 540 960" width="540" height="960">' +
    '<defs><radialGradient id="g" cx="50%" cy="45%" r="65%"><stop offset="0%" stop-color="#1b1c26"/><stop offset="100%" stop-color="#060609"/></radialGradient></defs>' +
    '<rect width="540" height="960" fill="url(#g)"/>' +
    '<circle cx="270" cy="430" r="64" fill="none" stroke="#ffcc00" stroke-opacity="0.35" stroke-width="3"/>' +
    '<polygon points="254,402 302,430 254,458" fill="#ffcc00" fill-opacity="0.55"/>' +
    '</svg>'
  );

  function createPosterImgElement(item, eager) {
    const img = document.createElement('img');
    img.src = (item && item.poster) ? item.poster : SAFE_POSTER_FALLBACK_SVG;
    img.alt = '';
    img.className = 'video-poster-fallback';
    img.loading = eager ? 'eager' : 'lazy';
    img.decoding = 'async';
    img.onerror = () => {
      if (img.src !== SAFE_POSTER_FALLBACK_SVG) {
        img.onerror = null;
        img.src = SAFE_POSTER_FALLBACK_SVG;
      }
    };
    return img;
  }

  function preloadAdjacentPosters(centerIdx) {
    for (let i = centerIdx; i <= Math.min(currentFeed.length - 1, centerIdx + 4); i++) {
      const it = currentFeed[i];
      if (!it || !it.poster) continue;
      const container = document.getElementById(`player-container-${i}`);
      const img = container ? container.querySelector('.video-poster-fallback') : null;
      if (img && img.loading !== 'eager') img.loading = 'eager';
    }
  }

  // Cola de timers para desmuteo, handshake de YouTube y watchdog de tráilers
  let activeUnmuteTimers = [];
  let activeTrailerWatchdog = null;
  const failedTrailerKeys = new Set();

  // Configuración HLS tolerante para Full HD (mayor búfer y margen en vivo para evitar cortes y saltos constantes)
  const HLS_FAST_CONFIG = {
    enableWorker: true,
    lowLatencyMode: false,
    backBufferLength: 30,
    maxBufferLength: 30,
    maxMaxBufferLength: 60,
    liveSyncDurationCount: 3,
    liveMaxLatencyDurationCount: 15,
    maxBufferSize: 60 * 1024 * 1024,
    maxBufferHole: 1.0,
    highBufferWatchdogPeriod: 2,
    nudgeMaxRetry: 5,
    startFragPrefetch: true,
    progressive: true,
    capLevelToPlayerSize: false,
    abrEwmaDefaultEstimate: 8000000,
    abrBandWidthFactor: 0.9,
    abrBandWidthUpFactor: 0.85,
    fragLoadingTimeOut: 25000,
    fragLoadingMaxRetry: 4,
    manifestLoadingTimeOut: 10000,
    manifestLoadingMaxRetry: 1,
    levelLoadingTimeOut: 12000,
    levelLoadingMaxRetry: 2,
    manifestLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: 10000,
        maxLoadTimeMs: 10000,
        timeoutRetry: { maxNumRetry: 1, retryDelayMs: 500, maxRetryDelayMs: 1200 },
        errorRetry: { maxNumRetry: 1, retryDelayMs: 600, maxRetryDelayMs: 1500 }
      }
    }
  };

  let proxyApiSupported = !(
    window.location.protocol === 'file:' ||
    window.location.hostname.endsWith('github.io')
  );

  function resolveLiveCandidateUrls(item) {
    const out = [];
    if (!item) return out;
    if (item.embedUrl) {
      out.push({
        label: 'Señal Oficial (Rápida)',
        url: item.embedUrl,
        isProxy: false,
        isEmbed: true
      });
    }
    if (item.hdProxyUrl && proxyApiSupported) {
      out.push({
        label: 'Señal 1080p Full HD',
        url: `/api/proxy?url=${encodeURIComponent(item.hdProxyUrl)}`,
        isProxy: true
      });
    }
    if (item.streamUrl) {
      if (item.streamUrl.startsWith('http://')) {
        if (proxyApiSupported) {
          out.push({
            label: 'Señal TDT HD',
            url: `/api/proxy?url=${encodeURIComponent(item.streamUrl)}`,
            isProxy: true
          });
        }
      } else {
        out.push({
          label: 'Señal Directa CDN',
          url: item.streamUrl,
          isProxy: false
        });
      }
    }
    return out;
  }

  function pickHighestHlsLevelIndex(levels) {
    if (!Array.isArray(levels) || !levels.length) return -1;
    let bestIdx = 0;
    let bestHeight = -1;
    let bestBitrate = -1;
    levels.forEach((lvl, idx) => {
      const h = Number(lvl && lvl.height) || 0;
      const b = Number(lvl && lvl.bitrate) || 0;
      if (h > bestHeight || (h === bestHeight && b > bestBitrate)) {
        bestHeight = h;
        bestBitrate = b;
        bestIdx = idx;
      }
    });
    return bestIdx;
  }

  function formatHlsQualityLabel(height, fallbackTitle) {
    const h = Number(height) || 0;
    if (h >= 1080) return `${h}p Full HD`;
    if (h >= 720)  return `${h}p HD`;
    if (h > 0)     return `${h}p`;
    return (fallbackTitle && fallbackTitle.includes('1080p')) ? '1080p Full HD' : 'Señal en Vivo HD';
  }

  function clearAllUnmuteTimers() {
    activeUnmuteTimers.forEach(t => clearTimeout(t));
    activeUnmuteTimers = [];
    if (activeTrailerWatchdog) {
      clearTimeout(activeTrailerWatchdog);
      activeTrailerWatchdog = null;
    }
  }

  // Ajuste dinámico de viewport en móviles (previene saltos por la barra del navegador)
  function updateViewportHeight() {
    const vh = window.innerHeight * 0.01;
    document.documentElement.style.setProperty('--vh', `${vh}px`);
    document.documentElement.style.setProperty('--app-height', `${window.innerHeight}px`);
  }
  updateViewportHeight();
  window.addEventListener('resize', updateViewportHeight);
  window.addEventListener('orientationchange', () => setTimeout(updateViewportHeight, 200));

  // Historial persistente multi-día para mostrar todo el catálogo sin repetir videos
  const WATCHED_STORAGE_KEY = 'filmtv_watched_v2';
  const WATCHED_SESSION_KEY = 'filmtv_watched_session';
  const DAILY_SYNC_KEY      = 'filmtv_daily_sync_v1';
  const TMDB_CURSOR_KEY     = 'filmtv_tmdb_cursors_v1';
  const MAX_WATCHED_HISTORY = 4000;

  function getTodayKey() {
    return new Date().toISOString().slice(0, 10);
  }

  function loadWatchedVodHistory() {
    const out = new Set();
    try {
      const saved = JSON.parse(localStorage.getItem(WATCHED_STORAGE_KEY) || 'null');
      if (saved && Array.isArray(saved.ids)) {
        saved.ids.forEach(id => { if (id) out.add(String(id)); });
      }
      // Migrar memoria de sesión heredada si existe
      const legacy = JSON.parse(sessionStorage.getItem(WATCHED_SESSION_KEY) || '[]');
      if (Array.isArray(legacy)) {
        legacy.forEach(id => {
          if (id && !String(id).startsWith('tdt-') && !String(id).startsWith('free-') && !String(id).startsWith('tvc-') && !String(id).startsWith('cable-')) {
            out.add(String(id));
          }
        });
      }
    } catch (e) {}
    return out;
  }

  let watchedIds = loadWatchedVodHistory();
  let liveSessionIds = new Set();

  function isLiveItem(itemOrId) {
    if (!itemOrId) return false;
    if (typeof itemOrId === 'string') {
      return /^(tdt-|free-|tvc-|cable-|live-)/.test(itemOrId);
    }
    return Boolean(
      itemOrId.tipo === 'canal' ||
      itemOrId.streamUrl ||
      itemOrId.seccion === 'tdt' ||
      itemOrId.seccion === 'free' ||
      itemOrId.seccion === 'tvcable'
    );
  }

  function persistWatchedHistory() {
    try {
      localStorage.setItem(WATCHED_STORAGE_KEY, JSON.stringify({
        ids: [...watchedIds],
        lastDate: getTodayKey()
      }));
    } catch (e) {}
  }

  function markAsWatched(id, item) {
    if (!id) return;
    const strId = String(id);
    if (isLiveItem(item || strId)) {
      liveSessionIds.add(strId);
      if (liveSessionIds.size > 150) {
        liveSessionIds.delete(liveSessionIds.values().next().value);
      }
      return;
    }
    if (watchedIds.has(strId)) {
      watchedIds.delete(strId); // mover al final (más reciente)
    }
    watchedIds.add(strId);
    while (watchedIds.size > MAX_WATCHED_HISTORY) {
      watchedIds.delete(watchedIds.values().next().value);
    }
    persistWatchedHistory();
  }

  function fisherYatesShuffle(array) {
    const arr = [...array];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  // ============================================================
  // NORMALIZACIÓN, ESTRENOS POR FECHA Y MOTOR INFINITO DE CATÁLOGO
  // ============================================================
  function normalizeFeedItem(raw, forcedEstreno) {
    if (!raw || !raw.id) return null;
    const poster = (raw.poster || '').replace('https://media.themoviedb.org/', 'https://image.tmdb.org/');
    const isLive = isLiveItem(raw);
    const isAnime = !isLive && (raw.categoria === 'Anime' || raw.tipo === 'anime' || raw.seccion === 'anime');
    const tipo = isLive ? 'canal' : (isAnime ? 'anime' : (raw.tipo === 'serie' ? 'serie' : 'pelicula'));
    const seccion = isLive ? (raw.seccion || 'tdt') : (isAnime ? 'anime' : (tipo === 'serie' ? 'series' : 'peliculas'));
    const tmdbId = raw.tmdbId
      ? String(raw.tmdbId)
      : (String(raw.id).match(/(\d+)$/)?.[1] || '');

    const todayUtc = getTodayKey();
    const releaseDate = String(raw.fechaEstreno || '');
    const cutoffRecent = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
    const esEstreno = !isLive && Boolean(
      (forcedEstreno && (!releaseDate || releaseDate <= todayUtc)) ||
      (raw.esEstreno === true && (!releaseDate || releaseDate <= todayUtc)) ||
      (releaseDate && releaseDate >= cutoffRecent && releaseDate <= todayUtc)
    );

    const btnTexto = raw.btnTexto || (
      isLive ? 'Ver Canal en Vivo' :
      tipo === 'serie' ? 'Ver Serie Completa' :
      tipo === 'anime' ? 'Ver Anime Completo' :
      'Ver Película Completa'
    );

    return {
      ...raw,
      id: String(raw.id),
      tmdbId,
      tipo,
      seccion,
      titulo: raw.titulo || raw.tituloOriginal || 'Sin título',
      descripcion: raw.descripcion || raw.sinopsis || (isLive ? '' : `Ver ${raw.titulo || 'contenido'} en FilmTV.`),
      categoria: raw.categoria || (tipo === 'serie' ? 'Serie' : (tipo === 'anime' ? 'Anime' : 'Película')),
      año: String(raw['año'] || (releaseDate ? releaseDate.slice(0, 4) : '2026')),
      valoracion: raw.valoracion || '7.5',
      poster: poster || '',
      trailerKey: raw.trailerKey || raw.youtubeId || '',
      fechaEstreno: releaseDate,
      actualizadoEl: raw.actualizadoEl || '',
      esEstreno,
      btnTexto
    };
  }

  function getEstrenoTagInfo(item) {
    if (!item || isLiveItem(item)) return null;
    const todayUtc = getTodayKey();
    const rel = String(item.fechaEstreno || '');
    if (rel && /^\d{4}-\d{2}-\d{2}$/.test(rel)) {
      if (rel > todayUtc) {
        return { label: 'PRÓXIMAMENTE', cls: 'estreno upcoming' };
      }
      const daysAgo = Math.floor((Date.parse(todayUtc) - Date.parse(rel)) / 86400000);
      if (daysAgo >= 0 && daysAgo <= 14) {
        return { label: 'ESTRENO HOY', cls: 'estreno fresh' };
      }
      if (daysAgo > 14 && daysAgo <= 60) {
        return { label: 'ESTRENO', cls: 'estreno' };
      }
    }
    if (item.actualizadoEl === todayUtc && Number(item.año || 0) >= Number(todayUtc.slice(0, 4)) - 1) {
      return { label: 'NUEVO HOY', cls: 'estreno fresh' };
    }
    if (item.esEstreno === true) {
      return { label: 'ESTRENO', cls: 'estreno' };
    }
    return null;
  }

  // Caché de tráilers TMDB resueltos al vuelo para no mostrar "Tráiler no disponible" innecesariamente
  const resolvedTrailerCache = new Map();
  const inFlightTrailerPromises = new Map();
  try {
    const cachedMap = JSON.parse(sessionStorage.getItem('filmtv_trailer_cache_v1') || '{}');
    Object.keys(cachedMap).forEach(k => resolvedTrailerCache.set(k, cachedMap[k]));
  } catch (e) {}

  function saveTrailerToSessionCache(id, key) {
    resolvedTrailerCache.set(id, key || '');
    if (resolvedTrailerCache.size > 600) {
      const oldest = resolvedTrailerCache.keys().next().value;
      resolvedTrailerCache.delete(oldest);
    }
    try {
      const obj = {};
      resolvedTrailerCache.forEach((v, k) => { obj[k] = v; });
      sessionStorage.setItem('filmtv_trailer_cache_v1', JSON.stringify(obj));
    } catch (e) {}
  }

  function pickBestTmdbYouTubeVideo(results) {
    if (!Array.isArray(results) || !results.length) return '';
    const yt = results.filter(v => v && v.site === 'YouTube' && v.key);
    if (!yt.length) return '';
    const scoreVideo = (v) => {
      let score = 0;
      if (v.type === 'Trailer') score += 40;
      else if (v.type === 'Teaser') score += 25;
      else if (v.type === 'Opening' || v.type === 'Clip') score += 10;
      if (v.iso_639_1 === 'es') score += 18;
      else if (v.iso_639_1 === 'en') score += 12;
      else if (v.iso_639_1 === 'ja') score += 8;
      if (v.official) score += 6;
      return score;
    };
    yt.sort((a, b) => scoreVideo(b) - scoreVideo(a));
    return yt[0].key || '';
  }

  function resolveTrailerForItem(item) {
    if (!item || isLiveItem(item)) return Promise.resolve('');
    if (item.trailerKey) {
      item._trailerChecked = true;
      return Promise.resolve(item.trailerKey);
    }
    if (item.youtubeId) {
      item.trailerKey = item.youtubeId;
      item._trailerChecked = true;
      return Promise.resolve(item.trailerKey);
    }
    if (resolvedTrailerCache.has(item.id)) {
      const cached = resolvedTrailerCache.get(item.id) || '';
      item.trailerKey = cached;
      item._trailerChecked = true;
      return Promise.resolve(cached);
    }
    if (inFlightTrailerPromises.has(item.id)) {
      return inFlightTrailerPromises.get(item.id);
    }

    const tmdbId = item.tmdbId || (String(item.id).match(/(\d+)$/)?.[1] || '');
    if (!tmdbId || !/^\d+$/.test(String(tmdbId))) {
      item._trailerChecked = true;
      saveTrailerToSessionCache(item.id, '');
      return Promise.resolve('');
    }

    const mediaType = (item.tipo === 'serie' || item.tipo === 'anime') ? 'tv' : 'movie';
    const promise = fetch(`https://api.themoviedb.org/3/${mediaType}/${tmdbId}/videos?api_key=${TMDB_API_KEY}`)
      .then(res => (res.ok ? res.json() : { results: [] }))
      .then(data => {
        const key = pickBestTmdbYouTubeVideo(data.results);
        item.trailerKey = key;
        item._trailerChecked = true;
        saveTrailerToSessionCache(item.id, key);
        return key;
      })
      .catch(() => {
        item._trailerChecked = true;
        return '';
      })
      .finally(() => {
        inFlightTrailerPromises.delete(item.id);
      });

    inFlightTrailerPromises.set(item.id, promise);
    return promise;
  }

  function prefetchTrailersAhead(centerIndex) {
    const start = Math.max(0, centerIndex + 1);
    const end = Math.min(currentFeed.length - 1, centerIndex + 5);
    for (let i = start; i <= end; i++) {
      const it = currentFeed[i];
      if (!it || isLiveItem(it) || it.trailerKey || it._trailerChecked) continue;
      resolveTrailerForItem(it).then(key => {
        if (!key) return;
        const reel = document.getElementById(`reel-${i}`);
        if (reel && currentFeed[i] && currentFeed[i].id === it.id) {
          reel.dataset.trailerKey = key;
          const card = reel.querySelector('.video-card');
          const bad = card ? card.querySelector('.no-trailer-badge') : null;
          if (bad) bad.remove();
        }
      });
    }
  }

  function ensureDailyEstrenosLoaded() {
    if (dailyEstrenosPromise) return dailyEstrenosPromise;
    const cacheBucket = Math.floor(Date.now() / (15 * 60 * 1000));
    dailyEstrenosPromise = fetch(`data/daily-estrenos.json?t=${cacheBucket}`)
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (!data || !Array.isArray(data.items)) return dailyEstrenosCache;
        const normalized = data.items
          .map(raw => normalizeFeedItem(raw, true))
          .filter(it => it && it.poster);
        dailyEstrenosCache = {
          date: data.date || getTodayKey(),
          updatedAt: data.updatedAt || '',
          loaded: true,
          items: normalized
        };

        // Notificar una única vez por cada actualización diaria nueva con estrenos sin ver
        try {
          const prevSync = JSON.parse(localStorage.getItem(DAILY_SYNC_KEY) || '{}');
          const updateToken = data.updatedAt || data.date || '';
          const unseenNew = normalized.filter(it => !watchedIds.has(it.id)).length;
          if (updateToken && prevSync.lastAlerted !== updateToken && unseenNew > 0) {
            localStorage.setItem(DAILY_SYNC_KEY, JSON.stringify({
              date: dailyEstrenosCache.date,
              lastAlerted: updateToken
            }));
            setTimeout(() => {
              showToast(`✨ ${unseenNew} estrenos y novedades listos hoy`);
            }, 900);
          }
        } catch (e) {}

        return dailyEstrenosCache;
      })
      .catch(() => dailyEstrenosCache);

    return dailyEstrenosPromise;
  }

  function itemMatchesVodSection(item, sectionKey) {
    if (!item || isLiveItem(item)) return false;
    if (sectionKey === 'para_ti') return true;
    if (sectionKey === 'peliculas') return item.tipo === 'pelicula';
    if (sectionKey === 'series') return item.tipo === 'serie';
    if (sectionKey === 'anime') return item.tipo === 'anime' || item.categoria === 'Anime';
    return item.seccion === sectionKey;
  }

  function loadTmdbCursors() {
    const todayKey = getTodayKey();
    const defaults = { day: todayKey, pages: { para_ti: 1, peliculas: 1, series: 1, anime: 1 } };
    try {
      const saved = JSON.parse(localStorage.getItem(TMDB_CURSOR_KEY) || 'null');
      if (saved && saved.day === todayKey && saved.pages) {
        return { day: todayKey, pages: { ...defaults.pages, ...saved.pages } };
      }
    } catch (e) {}
    return defaults;
  }

  function getAndAdvanceTmdbPage(sectionKey) {
    const cursors = loadTmdbCursors();
    const current = cursors.pages[sectionKey] || 1;
    cursors.pages[sectionKey] = current >= 450 ? 1 : current + 1;
    try { localStorage.setItem(TMDB_CURSOR_KEY, JSON.stringify(cursors)); } catch (e) {}
    return current;
  }

  async function fetchServerReelsBatch(sectionKey, excludeSet, limit) {
    if (!reelsApiSupported || isLiveItem({ seccion: sectionKey })) return [];
    if (sectionKey === 'tdt' || sectionKey === 'free' || sectionKey === 'tvcable') return [];
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      const res = await fetch('/api/reels-feed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          section: sectionKey,
          exclude: [...excludeSet].slice(-2500),
          limit: limit || 28,
          daySeed: getTodayKey()
        }),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (res.status === 404 || res.status === 405) {
        reelsApiSupported = false;
        proxyApiSupported = false;
        return [];
      }
      if (!res.ok) return [];
      const data = await res.json();
      if (!data || !Array.isArray(data.items) || data.recycled) return [];
      return data.items
        .map(it => normalizeFeedItem(it))
        .filter(Boolean);
    } catch (e) {
      return [];
    }
  }

  async function fetchTmdbDiscoverBatch(sectionKey, excludeSet, limit) {
    const page = getAndAdvanceTmdbPage(sectionKey);
    const todayUtc = getTodayKey();
    const endpoints = [];

    if (sectionKey === 'peliculas') {
      if (page <= 3) endpoints.push({ url: `https://api.themoviedb.org/3/movie/now_playing?api_key=${TMDB_API_KEY}&language=es-MX&page=${page}`, mediaType: 'movie', forcedEstreno: true });
      endpoints.push({ url: `https://api.themoviedb.org/3/discover/movie?api_key=${TMDB_API_KEY}&language=es-MX&sort_by=popularity.desc&include_adult=false&release_date.lte=${todayUtc}&vote_count.gte=15&page=${page}`, mediaType: 'movie', forcedEstreno: false });
    } else if (sectionKey === 'series') {
      if (page <= 3) endpoints.push({ url: `https://api.themoviedb.org/3/tv/on_the_air?api_key=${TMDB_API_KEY}&language=es-MX&page=${page}`, mediaType: 'tv', forcedEstreno: true });
      endpoints.push({ url: `https://api.themoviedb.org/3/discover/tv?api_key=${TMDB_API_KEY}&language=es-MX&sort_by=popularity.desc&include_adult=false&without_genres=16&first_air_date.lte=${todayUtc}&vote_count.gte=10&page=${page}`, mediaType: 'tv', forcedEstreno: false });
    } else if (sectionKey === 'anime') {
      endpoints.push({ url: `https://api.themoviedb.org/3/discover/tv?api_key=${TMDB_API_KEY}&language=es-MX&with_genres=16&with_original_language=ja&sort_by=popularity.desc&first_air_date.lte=${todayUtc}&page=${page}`, mediaType: 'anime', forcedEstreno: false });
      if (page <= 4) endpoints.push({ url: `https://api.themoviedb.org/3/discover/tv?api_key=${TMDB_API_KEY}&language=es-MX&with_genres=16&with_original_language=ja&sort_by=first_air_date.desc&first_air_date.lte=${todayUtc}&vote_count.gte=3&page=${page}`, mediaType: 'anime', forcedEstreno: true });
    } else {
      if (page <= 2) endpoints.push({ url: `https://api.themoviedb.org/3/trending/all/day?api_key=${TMDB_API_KEY}&language=es-MX&page=${page}`, mediaType: 'multi', forcedEstreno: false });
      endpoints.push({ url: `https://api.themoviedb.org/3/discover/movie?api_key=${TMDB_API_KEY}&language=es-MX&sort_by=popularity.desc&release_date.lte=${todayUtc}&vote_count.gte=25&page=${page}`, mediaType: 'movie', forcedEstreno: false });
      endpoints.push({ url: `https://api.themoviedb.org/3/discover/tv?api_key=${TMDB_API_KEY}&language=es-MX&sort_by=popularity.desc&first_air_date.lte=${todayUtc}&vote_count.gte=15&page=${page}`, mediaType: 'tv', forcedEstreno: false });
    }

    const rawCandidates = [];
    await Promise.all(endpoints.map(async ep => {
      try {
        const res = await fetch(ep.url);
        if (!res.ok) return;
        const data = await res.json();
        (data.results || []).forEach(r => {
          if (!r || !r.poster_path) return;
          const mType = ep.mediaType === 'multi' ? (r.media_type === 'tv' ? 'tv' : (r.media_type === 'movie' ? 'movie' : '')) : ep.mediaType;
          if (!mType) return;
          const isAnimeItem = mType === 'anime' || (mType === 'tv' && Array.isArray(r.genre_ids) && r.genre_ids.includes(16) && r.original_language === 'ja');
          const prefix = isAnimeItem ? 'anime' : (mType === 'tv' ? 'serie' : 'movie');
          const id = `${prefix}-${r.id}`;
          if (excludeSet.has(id) || activeFeedIds.has(id)) return;
          const rel = r.release_date || r.first_air_date || '';
          const norm = normalizeFeedItem({
            id,
            tmdbId: String(r.id),
            tipo: isAnimeItem ? 'anime' : (mType === 'tv' ? 'serie' : 'pelicula'),
            seccion: isAnimeItem ? 'anime' : (mType === 'tv' ? 'series' : 'peliculas'),
            titulo: r.title || r.name || 'Sin título',
            descripcion: r.overview || '',
            categoria: isAnimeItem ? 'Anime' : (mType === 'tv' ? 'Serie' : 'Película'),
            año: (rel || '2026').slice(0, 4),
            fechaEstreno: rel,
            valoracion: r.vote_average ? r.vote_average.toFixed(1) : '7.5',
            poster: `https://image.tmdb.org/t/p/w500${r.poster_path}`,
            trailerKey: ''
          }, ep.forcedEstreno);
          if (norm) rawCandidates.push(norm);
        });
      } catch (e) {}
    }));

    // Resolver tráilers en paralelo solo para el lote seleccionado
    const chosen = fisherYatesShuffle(rawCandidates).slice(0, Math.max(limit || 18, 12));
    await Promise.all(chosen.slice(0, 12).map(it => resolveTrailerForItem(it)));
    return chosen.filter(it => !excludeSet.has(it.id) && !activeFeedIds.has(it.id));
  }

  async function fetchMoreItemsForSection(sectionKey, limit, extraExclude) {
    const excludeSet = new Set([...watchedIds, ...activeFeedIds]);
    if (extraExclude) extraExclude.forEach(id => excludeSet.add(id));

    await ensureDailyEstrenosLoaded();
    const collected = [];
    const pushedIds = new Set();

    const pushUnique = (list) => {
      for (const item of list) {
        if (!item || !item.id) continue;
        if (pushedIds.has(item.id) || activeFeedIds.has(item.id) || watchedIds.has(item.id)) continue;
        pushedIds.add(item.id);
        excludeSet.add(item.id);
        collected.push(item);
      }
    };

    // 1. Estrenos diarios frescos que coincidan con la sección y aún no hayan sido vistos (priorizar los que ya tienen tráiler)
    if (dailyEstrenosCache.items.length > 0) {
      const freshDaily = dailyEstrenosCache.items
        .filter(it => itemMatchesVodSection(it, sectionKey) && !excludeSet.has(it.id))
        .sort((a, b) => (b.trailerKey ? 1 : 0) - (a.trailerKey ? 1 : 0));
      pushUnique(freshDaily.slice(0, Math.min(10, Math.ceil((limit || 25) * 0.4))));
    }

    // 2. API Next.js sobre peliculas.json (16,308+ títulos) + estrenos.json
    const neededFromServer = Math.max(12, (limit || 28) - collected.length);
    const serverItems = await fetchServerReelsBatch(sectionKey, excludeSet, neededFromServer);
    pushUnique(serverItems);

    // 3. Fallback o continuación infinita desde TMDB vivo (clave para clon-tiktok estático o agotamiento)
    if (collected.length < Math.min(10, limit || 20)) {
      const tmdbItems = await fetchTmdbDiscoverBatch(sectionKey, excludeSet, (limit || 24) - collected.length + 6);
      pushUnique(tmdbItems);
    }

    // Resolver tráiler de los primeros 4 ítems antes de devolver si faltara
    await Promise.all(collected.slice(0, 4).filter(it => !it.trailerKey).map(it => resolveTrailerForItem(it)));
    return collected;
  }

  function buildLocalSectionFallback(sectionKey, extraExclude, allowRecycle, maxCount) {
    const isLiveSec = (sectionKey === 'tdt' || sectionKey === 'free' || sectionKey === 'tvcable');
    if (isLiveSec) {
      const rawLive = (window.CATALOG && window.CATALOG[sectionKey]) ? window.CATALOG[sectionKey] : [];
      const items = rawLive
        .map(it => normalizeFeedItem(it))
        .filter(it => it && resolveLiveCandidateUrls(it).length > 0);
      const unseen = items.filter(it => !liveSessionIds.has(it.id) && !(extraExclude && extraExclude.has(it.id)));
      const seen = items.filter(it => liveSessionIds.has(it.id) && !(extraExclude && extraExclude.has(it.id)));
      if (unseen.length > 0 || seen.length > 0) {
        return [...fisherYatesShuffle(unseen), ...fisherYatesShuffle(seen)];
      }
      return allowRecycle ? fisherYatesShuffle(items) : [];
    }

    const baseRaw = (window.CATALOG && window.CATALOG[sectionKey]) ? window.CATALOG[sectionKey] : [];
    const filteredBase = (sectionKey === 'para_ti')
      ? baseRaw.filter(it => !isLiveItem(it))
      : baseRaw;

    const mergedMap = new Map();
    dailyEstrenosCache.items.forEach(it => {
      if (itemMatchesVodSection(it, sectionKey)) mergedMap.set(it.id, it);
    });
    filteredBase.forEach(raw => {
      const norm = normalizeFeedItem(raw);
      if (norm && !mergedMap.has(norm.id)) mergedMap.set(norm.id, norm);
    });

    const allItems = [...mergedMap.values()];
    const unseen = [];
    const seen = [];
    allItems.forEach(item => {
      if (extraExclude && extraExclude.has(item.id)) return;
      if (watchedIds.has(item.id)) seen.push(item);
      else unseen.push(item);
    });

    const unseenEstrenos = unseen
      .filter(it => it.esEstreno)
      .sort((a, b) => (b.trailerKey ? 1 : 0) - (a.trailerKey ? 1 : 0));
    const unseenRest = unseen.filter(it => !it.esEstreno);
    const result = [...unseenEstrenos.slice(0, 8), ...fisherYatesShuffle(unseenEstrenos.slice(8)), ...fisherYatesShuffle(unseenRest)];
    const finalSlice = result.length > 0 ? result : (allowRecycle ? fisherYatesShuffle(seen) : []);
    return maxCount ? finalSlice.slice(0, maxCount) : finalSlice;
  }

  function buildSmartFeed(sectionKey) {
    return buildLocalSectionFallback(sectionKey, null, true);
  }

  // ============================================================
  // ELEMENTOS DEL DOM
  // ============================================================
  const feedContainer          = document.getElementById('feedContainer');
  const sidebarNav             = document.getElementById('sidebarNav');
  const mobileTabs             = document.getElementById('mobileTabs');
  const brandLogoHome          = document.getElementById('brandLogoHome');
  const btnFloatUp             = document.getElementById('btnFloatUp');
  const btnFloatDown           = document.getElementById('btnFloatDown');
  const commentsPanel          = document.getElementById('commentsPanel');
  const commentsList           = document.getElementById('commentsList');
  const commentsHeaderCount    = document.getElementById('commentsHeaderCount');
  const btnCloseComments       = document.getElementById('btnCloseComments');
  const commentForm            = document.getElementById('commentForm');
  const commentTextInput       = document.getElementById('commentTextInput');
  const commentUserHandle      = document.getElementById('commentUserHandle');
  const btnSendComment         = document.getElementById('btnSendComment');
  const commentsBackdrop       = document.getElementById('commentsBackdrop');
  const searchInput            = document.getElementById('searchInput');
  const searchSuggestions      = document.getElementById('searchSuggestions');
  const btnClearSearch         = document.getElementById('btnClearSearch');
  const btnMobileSearch        = document.getElementById('btnMobileSearch');
  const mobileNavDefault       = document.getElementById('mobileNavDefault');
  const mobileNavSearch        = document.getElementById('mobileNavSearch');
  const mobileSearchInput      = document.getElementById('mobileSearchInput');
  const btnMobileSearchClear   = document.getElementById('btnMobileSearchClear');
  const btnMobileSearchBack    = document.getElementById('btnMobileSearchBack');
  const btnMobileSearchCancel  = document.getElementById('btnMobileSearchCancel');
  const toastNotice            = document.getElementById('toastNotice');
  const toastMsg               = document.getElementById('toastMsg');
  const fileProtocolWarning    = document.getElementById('fileProtocolWarning');
  const btnDismissWarning      = document.getElementById('btnDismissWarning');

  // Reproductor de cine completo
  const fullPlayerOverlay      = document.getElementById('fullPlayerOverlay');
  const btnBackToFeed          = document.getElementById('btnBackToFeed');
  const btnBackToFeedText      = document.getElementById('btnBackToFeedText');
  const fullPlayerCategoryPill = document.getElementById('fullPlayerCategoryPill');
  const fullPlayerHeaderTitle  = document.getElementById('fullPlayerHeaderTitle');
  const btnShareFullMovie      = document.getElementById('btnShareFullMovie');
  const fullPlayerServersContainer = document.getElementById('fullPlayerServersContainer');
  const fullPlayerServersList  = document.getElementById('fullPlayerServersList');
  const fullPlayerMediaHost    = document.getElementById('fullPlayerMediaHost');
  const fullPlayerLoader       = document.getElementById('fullPlayerLoader');
  const fullPlayerYear         = document.getElementById('fullPlayerYear');
  const fullPlayerGenre        = document.getElementById('fullPlayerGenre');
  const fullPlayerRating       = document.getElementById('fullPlayerRating');
  const fullPlayerQuality      = document.getElementById('fullPlayerQuality');
  const fullPlayerTitle        = document.getElementById('fullPlayerTitle');
  const fullPlayerSynopsis     = document.getElementById('fullPlayerSynopsis');

  // Vista Catálogo Completo
  const catalogView            = document.getElementById('catalogView');
  const catalogSubtitle        = document.getElementById('catalogSubtitle');
  const catalogSortSelect      = document.getElementById('catalogSortSelect');
  const catalogSearchInput     = document.getElementById('catalogSearchInput');
  const btnCatalogSearchClear  = document.getElementById('btnCatalogSearchClear');
  const catalogFilters         = document.getElementById('catalogFilters');
  const catalogContent         = document.getElementById('catalogContent');

  const catalogState = {
    apiSupported: !(window.location.protocol === 'file:' || window.location.hostname.endsWith('github.io')),
    overview: null,
    tipo: 'all',
    categoria: '',
    sort: 'recent',
    q: '',
    page: 1,
    limit: 40,
    total: 0,
    hasMore: false,
    items: [],
    loading: false,
    reqId: 0,
    scrollTop: 0,
    searchTimer: null,
    eventsBound: false
  };

  // Comprobar protocolo file:///
  if (window.location.protocol === 'file:') {
    fetch('http://localhost:3000/index.html', { mode: 'no-cors' })
      .then(() => { window.location.href = 'http://localhost:3000/'; })
      .catch(() => { if (fileProtocolWarning) fileProtocolWarning.classList.add('show'); });
  }
  if (btnDismissWarning) {
    btnDismissWarning.addEventListener('click', () => fileProtocolWarning.classList.remove('show'));
  }

  // Nombre de usuario en Supabase
  if (localStorage.getItem('filmtv_username') && commentUserHandle) {
    commentUserHandle.value = localStorage.getItem('filmtv_username');
  }
  if (commentUserHandle) {
    commentUserHandle.addEventListener('change', () => {
      localStorage.setItem('filmtv_username', commentUserHandle.value.trim() || 'Usuario_FilmTV');
    });
  }
  if (commentTextInput) {
    commentTextInput.addEventListener('input', () => {
      if (btnSendComment) btnSendComment.disabled = !commentTextInput.value.trim();
    });
  }

  // ============================================================
  // INICIALIZACIÓN
  // ============================================================
  function initApp() {
    setupNavigationEvents();
    setupFloatingArrows();
    setupWheelNavigation();
    setupKeyNavigation();
    setupCinemaPlayerEvents();
    setupSearch();

    // Desbloqueo de AudioContext en el primer gesto del usuario
    const handleFirstGesture = () => {
      hasUserInteracted = true;
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) new AudioCtx().resume().catch(() => {});
      } catch (e) {}
    };
    window.addEventListener('click',      handleFirstGesture, { once: true, passive: true });
    window.addEventListener('touchstart', handleFirstGesture, { once: true, passive: true });
    window.addEventListener('keydown',    handleFirstGesture, { once: true, passive: true });

    ensureDailyEstrenosLoaded();
    setupCatalogEvents();
    switchSection('para_ti');
  }

  function maybeAppendMoreReels(nearIndex) {
    if (!currentFeed.length) return;
    const idx = typeof nearIndex === 'number' ? nearIndex : currentActiveIndex;
    if (idx >= currentFeed.length - 7) {
      appendMoreReels();
    }
  }

  // ============================================================
  // FLECHAS FLOTANTES PC
  // ============================================================
  function setupFloatingArrows() {
    if (btnFloatUp) {
      btnFloatUp.addEventListener('click', e => {
        e.preventDefault();
        scrollToIndex(currentActiveIndex - 1);
      });
    }
    if (btnFloatDown) {
      btnFloatDown.addEventListener('click', e => {
        e.preventDefault();
        maybeAppendMoreReels(currentActiveIndex);
        scrollToIndex(currentActiveIndex + 1);
      });
    }
  }

  function updateFloatingArrowsState() {
    if (btnFloatUp)   btnFloatUp.disabled   = (currentActiveIndex <= 0);
    if (btnFloatDown) btnFloatDown.disabled  = false;
  }

  function scrollToIndex(index) {
    if (index < 0) return;
    maybeAppendMoreReels(index);
    const safeIndex = Math.min(currentFeed.length - 1, index);
    const targetReel = document.getElementById(`reel-${safeIndex}`);
    if (targetReel && feedContainer) {
      feedContainer.scrollTo({ top: targetReel.offsetTop, behavior: 'smooth' });
    }
  }

  // ============================================================
  // NAVEGACIÓN RUEDA DEL RATÓN / TECLADO EN PC
  // ============================================================
  function setupWheelNavigation() {
    feedContainer.addEventListener('wheel', e => {
      if (e.target.closest('#commentsPanel')) return;
      if (Math.abs(e.deltaY) < 12) return;
      e.preventDefault();

      const now = Date.now();
      if (isWheelScrolling || (now - lastWheelTime) < 360) return;

      const direction = e.deltaY > 0 ? 1 : -1;
      const nextIndex = Math.max(0, currentActiveIndex + direction);
      maybeAppendMoreReels(nextIndex);
      const clamped = Math.min(currentFeed.length - 1, nextIndex);
      if (clamped === currentActiveIndex) return;

      isWheelScrolling = true;
      lastWheelTime = now;
      targetWheelIndex = clamped;
      scrollToIndex(clamped);

      if (wheelTimeout) clearTimeout(wheelTimeout);
      wheelTimeout = setTimeout(() => { isWheelScrolling = false; }, 360);
    }, { passive: false });
  }

  function setupKeyNavigation() {
    window.addEventListener('keydown', e => {
      if (currentSection === 'catalogo' || document.body.classList.contains('full-player-active')) return;
      const tag = document.activeElement && document.activeElement.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (e.key === 'ArrowDown' || e.key === 'j' || e.key === 'PageDown') {
        e.preventDefault();
        maybeAppendMoreReels(currentActiveIndex);
        scrollToIndex(currentActiveIndex + 1);
      } else if (e.key === 'ArrowUp' || e.key === 'k' || e.key === 'PageUp') {
        e.preventDefault();
        scrollToIndex(currentActiveIndex - 1);
      }
    });
  }

  // ============================================================
  // CAMBIO DE CATEGORÍAS (SIN RECARGAR LA PÁGINA)
  // ============================================================
  function setupNavigationEvents() {
    if (brandLogoHome) {
      brandLogoHome.addEventListener('click', e => {
        e.preventDefault();
        switchSection('para_ti');
      });
    }

    if (sidebarNav) {
      sidebarNav.querySelectorAll('.nav-item').forEach(btn => {
        btn.addEventListener('click', () => {
          const seccion = btn.dataset.seccion;
          if (seccion) switchSection(seccion);
        });
      });
    }

    if (mobileTabs) {
      mobileTabs.querySelectorAll('.mobile-tab-btn').forEach(btn => {
        const handleTabClick = (e) => {
          if (e) e.preventDefault();
          const seccion = btn.dataset.seccion;
          if (seccion) switchSection(seccion);
        };
        btn.addEventListener('click', handleTabClick);
      });
    }
  }

  function appendItemsToDom(items) {
    if (!items || !items.length || !feedContainer) return 0;
    const startIndex = currentFeed.length;
    let added = 0;

    items.forEach(raw => {
      const item = normalizeFeedItem(raw);
      if (!item || !item.id) return;
      if (!isLiveItem(item) && activeFeedIds.has(item.id)) return;
      activeFeedIds.add(item.id);

      const newIndex = startIndex + added;
      currentFeed.push(item);
      const reelEl = createReelElement(item, newIndex);
      feedContainer.appendChild(reelEl);
      if (feedObserver) feedObserver.observe(reelEl);
      added++;
    });

    if (added > 0) {
      updateFloatingArrowsState();
      prefetchTrailersAhead(currentActiveIndex);
    }
    return added;
  }

  async function switchSection(sectionKey) {
    currentSection = sectionKey;
    const reqId = ++activeSectionRequestId;
    isAppending = false;

    // 1. Detener y destruir de raíz todos los reproductores activos (cero audio residual)
    _stopAllMedia();

    // Limpiar búsqueda y cerrar sugerencias previas al cambiar de pestaña para evitar texto residual
    hideSearchSuggestions();
    if (sectionKey !== 'catalogo') {
      clearTimeout(searchDebounceTimer);
      if (searchInput) searchInput.value = '';
      if (mobileSearchInput) mobileSearchInput.value = '';
      if (btnClearSearch) btnClearSearch.style.display = 'none';
      if (btnMobileSearchClear) btnMobileSearchClear.style.display = 'none';
      if (mobileNavSearch) mobileNavSearch.style.display = 'none';
      if (mobileNavDefault) mobileNavDefault.style.display = 'flex';
    } else {
      clearTimeout(searchDebounceTimer);
      if (searchInput) searchInput.value = catalogState.q || '';
      if (mobileSearchInput) mobileSearchInput.value = catalogState.q || '';
      if (btnClearSearch) btnClearSearch.style.display = (catalogState.q || '').trim() ? 'flex' : 'none';
      if (btnMobileSearchClear) btnMobileSearchClear.style.display = (catalogState.q || '').trim() ? 'flex' : 'none';
    }

    // 2. Actualizar estado visual de pestañas en desktop y móvil
    if (sidebarNav) {
      sidebarNav.querySelectorAll('.nav-item').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.seccion === sectionKey);
      });
    }
    if (mobileTabs) {
      mobileTabs.querySelectorAll('.mobile-tab-btn').forEach(btn => {
        if (btn.dataset.seccion === sectionKey) {
          btn.classList.add('active');
          btn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
        } else {
          btn.classList.remove('active');
        }
      });
    }

    if (sectionKey === 'catalogo') {
      document.body.classList.add('catalog-active');
      if (catalogView) catalogView.style.display = 'block';
      await openCatalogView();
      return;
    }

    document.body.classList.remove('catalog-active');
    if (catalogView) catalogView.style.display = 'none';

    const applyInitialFeed = (items) => {
      activeFeedIds = new Set();
      const deduped = [];
      (items || []).forEach(raw => {
        const item = normalizeFeedItem(raw);
        if (!item || !item.id || activeFeedIds.has(item.id)) return;
        activeFeedIds.add(item.id);
        deduped.push(item);
      });

      currentFeed = deduped;
      feedContainer.scrollTop = 0;
      currentActiveIndex = 0;

      renderFeed(currentFeed);
      setupScrollObserver();
      updateFloatingArrowsState();

      if (currentFeed.length > 0) {
        mountActiveMedia(0);
        loadCommentsForMovie(currentFeed[0].id);
      }
    };

    const isLiveSec = (sectionKey === 'tdt' || sectionKey === 'free' || sectionKey === 'tvcable');
    if (isLiveSec) {
      applyInitialFeed(buildLocalSectionFallback(sectionKey, null, true));
      return;
    }

    // 3. Render instantáneo (0 ms) con semillas locales y carga en paralelo de estrenos + /api/reels-feed (16,309+ catálogo)
    const remotePromise = fetchMoreItemsForSection(sectionKey, 28).catch(() => []);
    const localUnseen = buildLocalSectionFallback(sectionKey, null, false, 24);
    const localItems = localUnseen.length > 0 ? localUnseen : buildLocalSectionFallback(sectionKey, null, true, 24);

    if (localItems.length > 0) {
      applyInitialFeed(localItems);
      remotePromise.then(remoteItems => {
        if (reqId !== activeSectionRequestId || currentSection !== sectionKey) return;
        if (remoteItems && remoteItems.length > 0) {
          appendItemsToDom(remoteItems);
        }
      });
      return;
    }

    const remoteItems = await remotePromise;
    if (reqId !== activeSectionRequestId) return;
    if (remoteItems && remoteItems.length > 0) {
      applyInitialFeed(remoteItems);
    }
  }

  // ============================================================
  // RENDERIZADO DEL FEED DE REELS
  // ============================================================
  function ensureNoTrailerBadge(index, reelEl) {
    const reel = reelEl || document.getElementById(`reel-${index}`);
    if (!reel) return;
    const card = reel.querySelector('.video-card');
    if (!card || card.querySelector('.no-trailer-badge')) return;
    const badge = document.createElement('div');
    badge.className = 'no-trailer-badge';
    badge.innerHTML = `
      <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="#ffcc00" stroke-width="2">
        <circle cx="12" cy="12" r="10"></circle>
        <line x1="4.93" y1="4.93" x2="19.07" y2="19.07"></line>
      </svg>
      <span>Tráiler no disponible</span>
      <small>Presiona el botón de abajo para ver el título completo</small>
    `;
    const playerHost = card.querySelector('.video-player-container');
    if (playerHost) card.insertBefore(badge, playerHost);
    else card.appendChild(badge);
  }

  function createReelElement(item, index) {
    const isLive       = isLiveItem(item);
    const hasTrailer   = Boolean(item.trailerKey);
    const estrenoInfo  = getEstrenoTagInfo(item);
    const ctaText      = item.btnTexto || (
      isLive ? 'Ver Canal en Vivo' :
      item.tipo === 'serie'  ? 'Ver Serie Completa' :
      item.tipo === 'anime'  ? 'Ver Anime Completo'  :
      'Ver Película Completa'
    );

    const reel = document.createElement('section');
    reel.className          = 'reel-item';
    reel.id                 = `reel-${index}`;
    reel.dataset.index      = index;
    reel.dataset.id         = item.id;
    reel.dataset.tipo       = item.tipo;
    reel.dataset.trailerKey = item.trailerKey || '';
    reel.dataset.streamUrl  = item.streamUrl  || '';
    reel.dataset.title      = item.titulo;

    reel.innerHTML = `
      <div class="video-card-wrapper">
        <div class="video-card">
          <!-- Escudo transparente: captura toques para alternar sonido/pausa sin saltar a YouTube -->
          <div class="video-shield-overlay" data-index="${index}"></div>

          <!-- Indicador central de pausa estilo TikTok -->
          <div class="video-play-indicator" id="play-indicator-${index}">
            <svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
          </div>

          ${(!hasTrailer && !isLive && item._trailerChecked === true) ? `
          <div class="no-trailer-badge">
            <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="#ffcc00" stroke-width="2">
              <circle cx="12" cy="12" r="10"></circle>
              <line x1="4.93" y1="4.93" x2="19.07" y2="19.07"></line>
            </svg>
            <span>Tráiler no disponible</span>
            <small>Presiona el botón de abajo para ver el título completo</small>
          </div>
          ` : ''}

          <!-- Contenedor del reproductor de video / iframe -->
          <div class="video-player-container" id="player-container-${index}"></div>

          <!-- Controles superiores: Solo badge EN VIVO (canales) y botón de sonido -->
          <div class="video-top-overlay">
            ${isLive ? '<span class="live-indicator live">EN VIVO</span>' : '<span></span>'}
            <button class="btn-sound-toggle" data-index="${index}" aria-label="Sonido" title="Sonido">
              <svg class="icon-sound-on" viewBox="0 0 24 24" width="20" height="20" style="display:${isGlobalMuted ? 'none' : 'block'}; fill:#fff;">
                <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/>
              </svg>
              <svg class="icon-sound-off" viewBox="0 0 24 24" width="20" height="20" style="display:${isGlobalMuted ? 'block' : 'none'}; fill:#fff;">
                <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/>
              </svg>
            </button>
          </div>

          <!-- Metadata inferior -->
          <div class="video-info-overlay">
            <div class="video-tags-row">
              ${estrenoInfo ? `<span class="badge-tag ${estrenoInfo.cls}">${estrenoInfo.label}</span>` : ''}
              <span class="badge-tag">${escapeHTML(item.categoria)}</span>
              <span class="badge-tag">${escapeHTML(item.año)}</span>
              <span class="badge-tag rating">★ ${escapeHTML(String(item.valoracion || '7.5'))}</span>
            </div>
            <h2 class="video-title">${item.titulo}</h2>
            <p class="video-desc" id="desc-${index}">${item.descripcion}</p>
            ${item.descripcion.length > 80 ? `<button class="btn-more-desc" data-target="desc-${index}">más</button>` : ''}
            
            <!-- Botón de ver película / serie / canal -->
            <button class="btn-watch-movie" title="Ver ${item.titulo}">
              <svg viewBox="0 0 24 24" width="18" height="18"><path d="M8 5v14l11-7z"/></svg>
              <span>${ctaText}</span>
            </button>
          </div>
        </div>

        <!-- Barra lateral de acciones: Solo Comentarios -->
        <div class="action-bar">
          <div class="action-btn-item">
            <button class="action-circle-btn btn-comments ${isLive ? 'comments-disabled-btn' : ''}" data-id="${item.id}" data-islive="${isLive}" aria-label="Comentarios">
              <svg viewBox="0 0 24 24"><path d="M21.99 4c0-1.1-.89-2-1.99-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h14l4 4-.01-18zM18 14H6v-2h12v2zm0-3H6V9h12v2zm0-3H6V6h12v2z"/></svg>
            </button>
            <span class="action-count count-comments" id="comment-count-badge-${item.id}">${isLive ? 'Off' : '0'}</span>
          </div>
        </div>
      </div>
    `;

    const playerHost = reel.querySelector(`#player-container-${index}`);
    if (playerHost) {
      playerHost.appendChild(createPosterImgElement(item, index < 10));
    }

    bindReelEvents(reel, index);
    return reel;
  }

  function bindReelEvents(reel, index) {
    // Botón "Ver Completo"
    const watchBtn = reel.querySelector('.btn-watch-movie');
    if (watchBtn) {
      let isTriggered = false;
      const handleOpen = e => {
        if (e) { e.preventDefault(); e.stopPropagation(); }
        if (isTriggered) return;
        isTriggered = true;
        setTimeout(() => { isTriggered = false; }, 500);
        const item = currentFeed[index];
        if (item) openFullPlayer(item);
      };
      watchBtn.addEventListener('click',    handleOpen);
      watchBtn.addEventListener('touchend', handleOpen, { passive: false });
    }

    // Botón de sonido
    const soundBtn = reel.querySelector('.btn-sound-toggle');
    if (soundBtn) {
      soundBtn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        toggleSound(index);
      });
    }

    // Comentarios
    const commentsBtn = reel.querySelector('.btn-comments');
    if (commentsBtn) {
      commentsBtn.addEventListener('click', () => {
        if (commentsBtn.dataset.islive === 'true') return;
        const movieId = commentsBtn.dataset.id;
        toggleCommentsPanel(true);
        loadCommentsForMovie(movieId);
      });
    }

    // "más" descripción
    const moreBtn = reel.querySelector('.btn-more-desc');
    if (moreBtn) {
      moreBtn.addEventListener('click', () => {
        const descEl = document.getElementById(moreBtn.dataset.target);
        if (descEl) {
          descEl.classList.toggle('expanded');
          moreBtn.textContent = descEl.classList.contains('expanded') ? 'menos' : 'más';
        }
      });
    }

    // Escudo transparente: Al tocar la pantalla, si está silenciado activa el sonido, si ya suena hace play/pause
    const shield = reel.querySelector('.video-shield-overlay');
    if (shield) {
      shield.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        if (isGlobalMuted) {
          toggleSound(index);
        } else {
          togglePlayPause(index);
        }
      });
    }
  }

  function renderFeed(items) {
    _stopAllMedia();
    feedContainer.innerHTML = '';

    if (!items || items.length === 0) {
      feedContainer.innerHTML = `
        <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;color:#888;">
          <p style="font-size:18px;margin-bottom:12px;">No hay contenido disponible en esta sección.</p>
          <button onclick="location.reload()" style="background:#ffcc00;color:#000;border:none;padding:10px 20px;border-radius:6px;font-weight:700;cursor:pointer;">Volver a Para ti</button>
        </div>`;
      return;
    }

    items.forEach((item, index) => {
      feedContainer.appendChild(createReelElement(item, index));
    });
  }

  // Carga infinita real (16,308+ catálogo + estrenos del día + TMDB continuo sin repetir)
  async function appendMoreReels() {
    if (isAppending) return;
    if ((searchInput && searchInput.value.trim()) || (mobileSearchInput && mobileSearchInput.value.trim())) return;

    isAppending = true;
    const capturedSection = currentSection;
    const capturedFeedRef = currentFeed;

    try {
      const isLiveSec = (capturedSection === 'tdt' || capturedSection === 'free' || capturedSection === 'tvcable');
      if (isLiveSec) {
        const tailIds = new Set(currentFeed.slice(-8).map(it => it.id));
        const liveBatch = buildLocalSectionFallback(capturedSection, tailIds, true);
        if (currentSection === capturedSection && currentFeed === capturedFeedRef && liveBatch.length > 0) {
          liveBatch.forEach(item => {
            const newIndex = currentFeed.length;
            currentFeed.push(item);
            const reelEl = createReelElement(item, newIndex);
            feedContainer.appendChild(reelEl);
            if (feedObserver) feedObserver.observe(reelEl);
          });
          updateFloatingArrowsState();
        }
        return;
      }

      let freshBatch = await fetchMoreItemsForSection(capturedSection, 28);
      if (currentSection !== capturedSection || currentFeed !== capturedFeedRef) return;

      if (!freshBatch.length) {
        freshBatch = buildLocalSectionFallback(capturedSection, activeFeedIds, false);
      }

      // Únicamente si el usuario agotó literalmente TODO el catálogo y TMDB está sin conexión, reciclar antiguos vistos
      if (!freshBatch.length) {
        const tmdbMore = await fetchTmdbDiscoverBatch(capturedSection, activeFeedIds, 24);
        if (currentSection !== capturedSection || currentFeed !== capturedFeedRef) return;
        freshBatch = tmdbMore.length ? tmdbMore : buildLocalSectionFallback(capturedSection, null, true);
      }

      appendItemsToDom(freshBatch);
    } finally {
      setTimeout(() => { isAppending = false; }, 120);
    }
  }

  // ============================================================
  // OBSERVER DE SCROLL (AUTOPLAY FLUIDO)
  // ============================================================
  function _muteOtherContainers(activeIdx) {
    document.querySelectorAll('[id^="player-container-"]').forEach(c => {
      if (c.id !== `player-container-${activeIdx}`) {
        _applyAudioToContainer(c, true);
        const v = c.querySelector('video');
        if (v && !v.paused) v.pause();
      }
    });
  }

  function setupScrollObserver() {
    if (feedObserver) feedObserver.disconnect();

    feedObserver = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        const reel  = entry.target;
        const index = parseInt(reel.dataset.index, 10);

        if (entry.isIntersecting && entry.intersectionRatio >= 0.55) {
          currentActiveIndex = index;
          updateFloatingArrowsState();
          preloadAdjacentPosters(index);
          prefetchTrailersAhead(index);
          _muteOtherContainers(index);

          maybeAppendMoreReels(currentActiveIndex);

          if (scrollDebounceTimer) clearTimeout(scrollDebounceTimer);
          scrollDebounceTimer = setTimeout(() => {
            mountActiveMedia(index);
            const movieId = reel.dataset.id;
            if (movieId) loadCommentsForMovie(movieId);
          }, 120);
        } else if (!entry.isIntersecting || entry.intersectionRatio < 0.05) {
          if (index !== currentActiveIndex) {
            unmountMedia(index);
          }
        }
      });
    }, { root: feedContainer, threshold: [0.05, 0.55] });

    document.querySelectorAll('.reel-item').forEach(reel => feedObserver.observe(reel));
  }

  // ============================================================
  // GESTIÓN DE AUDIO ROBUSTA Y CONTROL DE REPRODUCTORES
  // ============================================================

  /**
   * Envia comando de mute/unmute a un iframe de YouTube mediante postMessage
   */
  function _sendIframeAudioCommand(iframe, muted) {
    if (!iframe || !iframe.contentWindow) return;
    try {
      if (muted) {
        iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'mute', args: [] }), '*');
        iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'setVolume', args: [0] }), '*');
      } else {
        iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'unMute', args: [] }), '*');
        iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'setVolume', args: [100] }), '*');
        iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'playVideo', args: [] }), '*');
      }
    } catch (e) {}
  }

  /**
   * Aplica estado de audio al reproductor de un contenedor
   */
  function _applyAudioToContainer(container, muted) {
    if (!container) return;

    // Video HTML5
    const video = container.querySelector('video');
    if (video) {
      video.muted = muted;
      if (!muted) {
        video.volume = 1.0;
        video.play().catch(() => {});
      }
    }

    // Iframe YouTube
    const iframe = container.querySelector('iframe');
    if (iframe) {
      _sendIframeAudioCommand(iframe, muted);
    }
  }

  /**
   * Destruye y silencia de inmediato TODOS los reproductores del feed
   */
  function _stopAllMedia() {
    clearAllUnmuteTimers();
    if (scrollDebounceTimer) {
      clearTimeout(scrollDebounceTimer);
      scrollDebounceTimer = null;
    }
    currentMountedId = null;

    if (currentHlsInstance) {
      try { currentHlsInstance.destroy(); } catch (e) {}
      currentHlsInstance = null;
    }

    document.querySelectorAll('[id^="player-container-"]').forEach(container => {
      // Silenciar y destruir video
      const video = container.querySelector('video');
      if (video) {
        video.muted = true;
        video.pause();
        video.removeAttribute('src');
        video.load();
        video.remove();
      }
      // Silenciar y destruir iframe (iframe.src = 'about:blank' mata el hilo de audio en Chrome)
      const iframe = container.querySelector('iframe');
      if (iframe) {
        _sendIframeAudioCommand(iframe, true);
        try { iframe.src = 'about:blank'; } catch (e) {}
        iframe.remove();
      }
    });
  }

  /**
   * Actualiza todos los iconos de sonido de la pantalla
   */
  function _updateSoundIcons() {
    document.querySelectorAll('.btn-sound-toggle').forEach(btn => {
      const iconOn  = btn.querySelector('.icon-sound-on');
      const iconOff = btn.querySelector('.icon-sound-off');
      if (iconOn)  iconOn.style.display  = isGlobalMuted ? 'none'  : 'block';
      if (iconOff) iconOff.style.display = isGlobalMuted ? 'block' : 'none';
    });
  }

  // ============================================================
  // MONTAJE / DESMONTAJE DE REPRODUCTORES
  // ============================================================

  function showTrailerFallbackOnPoster(container, item, labelText) {
    if (!container) return;
    const oldIframe = container.querySelector('iframe');
    if (oldIframe) {
      try { oldIframe.src = 'about:blank'; } catch (e) {}
      oldIframe.remove();
    }
    if (item && !container.querySelector('.video-poster-fallback')) {
      container.appendChild(createPosterImgElement(item, true));
    }
    let badge = container.querySelector('.video-error-badge');
    if (!badge) {
      badge = document.createElement('div');
      badge.className = 'video-error-badge';
      container.appendChild(badge);
    }
    badge.innerHTML = `<span>${escapeHTML(labelText || 'Tráiler no disponible')}</span>`;
  }

  function _sendYouTubeListeningHandshake(iframe) {
    if (!iframe || !iframe.contentWindow) return;
    try {
      iframe.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: iframe.id, channel: 'widget' }), '*');
      iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'addEventListener', args: ['onError'] }), '*');
      iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'addEventListener', args: ['onStateChange'] }), '*');
    } catch (e) {}
  }

  function mountYouTubeIframe(container, reel, item, index) {
    if (!container || !item || !item.trailerKey) return;
    const existingBadge = reel ? reel.querySelector('.no-trailer-badge') : null;
    if (existingBadge) existingBadge.remove();

    // Si este tráiler ya falló/bloqueó embed en esta sesión, dejar el póster HD limpio de inmediato
    if (failedTrailerKeys.has(item.trailerKey)) {
      showTrailerFallbackOnPoster(container, item, 'Tráiler no disponible');
      return;
    }

    const oldErr = container.querySelector('.video-error-badge');
    if (oldErr) oldErr.remove();

    const existingIframe = container.querySelector('iframe');
    if (existingIframe) {
      _sendYouTubeListeningHandshake(existingIframe);
      _sendIframeAudioCommand(existingIframe, isGlobalMuted);
      if (reel) { reel.dataset.paused = 'false'; reel.dataset.playing = 'true'; }
      return;
    }

    const originParam = (window.location.origin && window.location.origin !== 'null')
      ? window.location.origin
      : 'https://filtv.bytelog.lat';

    const iframe = document.createElement('iframe');
    // mute=1 garantiza autoplay sin bloqueos; opacity:0 hasta playerState===1 para mostrar siempre el póster HD primero
    iframe.src = `https://www.youtube.com/embed/${item.trailerKey}?autoplay=1&mute=1&controls=0&playsinline=1&rel=0&modestbranding=1&disablekb=1&iv_load_policy=3&enablejsapi=1&fs=0&loop=1&playlist=${item.trailerKey}&origin=${encodeURIComponent(originParam)}&widgetid=${index + 1}`;
    iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    iframe.setAttribute('allow', 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share');
    iframe.setAttribute('allowfullscreen', 'true');
    iframe.id = `iframe-player-${index}`;

    // Mantener póster HD nítido debajo mientras YouTube carga (o si falla el embed)
    if (!container.querySelector('.video-poster-fallback')) {
      container.appendChild(createPosterImgElement(item, true));
    }

    container.querySelectorAll('video, .live-connecting-pill, .live-retry-btn').forEach(v => v.remove());
    container.appendChild(iframe);

    if (reel) {
      reel.dataset.trailerKey = item.trailerKey;
      reel.dataset.paused   = 'false';
      reel.dataset.playing  = 'true';
      reel.dataset.unmuted  = isGlobalMuted ? 'false' : 'true';
    }

    const capturedItemId = item.id;
    const handshakeAndAudio = () => {
      if (currentMountedId !== capturedItemId) return;
      _sendYouTubeListeningHandshake(iframe);
      if (!isGlobalMuted) {
        _sendIframeAudioCommand(iframe, false);
      }
    };

    iframe.onload = handshakeAndAudio;

    // Reintentos de suscripción y desmuteo para asegurar comunicación real con la IFrame API
    [250, 700, 1400, 2200].forEach(delay => {
      const t = setTimeout(handshakeAndAudio, delay);
      activeUnmuteTimers.push(t);
    });

    // Watchdog: si el embed está bloqueado o no responde tras 9.5 s, mantiene el póster HD limpio con aviso discreto
    if (activeTrailerWatchdog) clearTimeout(activeTrailerWatchdog);
    activeTrailerWatchdog = setTimeout(() => {
      if (currentMountedId !== capturedItemId) return;
      if (!iframe.classList.contains('is-ready') && iframe.dataset.ytAlive !== 'true') {
        let badge = container.querySelector('.video-error-badge');
        if (!badge) {
          badge = document.createElement('div');
          badge.className = 'video-error-badge';
          badge.innerHTML = '<span>Tráiler no disponible</span>';
          container.appendChild(badge);
        }
      }
    }, 9500);
  }

  /**
   * Monta el reproductor activo y LIMPIA SIN EXCEPCIÓN todos los demás contenedores
   */
  function mountActiveMedia(index) {
    const container = document.getElementById(`player-container-${index}`);
    if (!container) return;
    const item = currentFeed[index];
    if (!item) return;

    clearAllUnmuteTimers();

    // 1. REGLA DE ORO: Limpiar y silenciar inmediatamente cualquier otro reproductor en el DOM
    // Esto garantiza 0% de audio fantasma en segundo plano
    document.querySelectorAll('[id^="player-container-"]').forEach(otherContainer => {
      if (otherContainer.id !== `player-container-${index}`) {
        const otherVideo = otherContainer.querySelector('video');
        if (otherVideo) {
          otherVideo.muted = true;
          otherVideo.pause();
          otherVideo.removeAttribute('src');
          otherVideo.load();
          otherVideo.remove();
        }
        const otherIframe = otherContainer.querySelector('iframe');
        if (otherIframe) {
          _sendIframeAudioCommand(otherIframe, true);
          try { otherIframe.src = 'about:blank'; } catch (e) {}
          otherIframe.remove();
        }
        const otherConnecting = otherContainer.querySelector('.live-connecting-pill');
        if (otherConnecting) otherConnecting.remove();
        otherContainer.querySelectorAll('.live-retry-btn, .video-error-badge').forEach(el => el.remove());

        // Restaurar póster de respaldo seguro
        const parentReel = otherContainer.closest('.reel-item');
        if (parentReel) {
          const parentIdx = parseInt(parentReel.dataset.index, 10);
          const parentItem = currentFeed[parentIdx];
          if (parentItem && !otherContainer.querySelector('.video-poster-fallback')) {
            otherContainer.appendChild(createPosterImgElement(parentItem, true));
          }
        }
      }
    });

    // 2. Si ya está montado exactamente este item y su reproductor existe en el DOM, solo verificar reproducción y audio
    const hasActivePlayer = Boolean(container.querySelector('video, iframe'));
    if (currentMountedId === item.id && hasActivePlayer) {
      _applyAudioToContainer(container, isGlobalMuted);
      const existingVideo = container.querySelector('video');
      if (existingVideo && existingVideo.paused) existingVideo.play().catch(() => {});
      const existingIframe = container.querySelector('iframe');
      if (existingIframe) {
        _sendIframeAudioCommand(existingIframe, isGlobalMuted);
      }
      return;
    }

    currentMountedId = item.id;
    markAsWatched(item.id, item);
    prefetchTrailersAhead(index);
    maybeAppendMoreReels(index);

    const reel = document.getElementById(`reel-${index}`);
    if (reel) reel.dataset.paused = 'false';
    const playIndicator = document.getElementById(`play-indicator-${index}`);
    if (playIndicator) playIndicator.classList.remove('show');

    // Destruir HLS previo
    if (currentHlsInstance) {
      try { currentHlsInstance.destroy(); } catch (e) {}
      currentHlsInstance = null;
    }

    // ── CANAL EN VIVO (Embed Oficial / HLS / HTML5) ──
    const liveCandidates = resolveLiveCandidateUrls(item);
    if (liveCandidates.length > 0 && liveCandidates[0].isEmbed) {
      if (!container.querySelector('.video-poster-fallback')) {
        container.appendChild(createPosterImgElement(item, true));
      }
      container.querySelectorAll('iframe, video, .live-connecting-pill, .live-retry-btn, .video-error-badge').forEach(el => el.remove());
      const sep = liveCandidates[0].url.includes('?') ? '&' : '?';
      const iframe = document.createElement('iframe');
      iframe.src = `${liveCandidates[0].url}${sep}autoplay=1&mute=1`;
      iframe.setAttribute('allow', 'autoplay; fullscreen; picture-in-picture; encrypted-media');
      iframe.setAttribute('allowfullscreen', 'true');
      iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
      iframe.className = 'is-ready';
      container.appendChild(iframe);
      return;
    }
    if (liveCandidates.length > 0) {
      // Mantener el póster limpio debajo mientras el canal en vivo conecta (evita pantalla negra abrupta)
      if (!container.querySelector('.video-poster-fallback')) {
        container.appendChild(createPosterImgElement(item, true));
      }
      container.querySelectorAll('iframe, video, .live-connecting-pill, .live-retry-btn, .video-error-badge').forEach(el => el.remove());

      const connectingPill = document.createElement('div');
      connectingPill.className = 'live-connecting-pill';
      connectingPill.innerHTML = '<span class="live-connecting-dot"></span><span>Conectando señal HD...</span>';
      container.appendChild(connectingPill);

      const video = document.createElement('video');
      video.playsInline = true;
      video.autoplay    = true;
      video.muted       = isGlobalMuted;
      video.volume      = 1.0;
      video.className   = 'video-stream-el';
      container.appendChild(video);

      const showFeedLiveRetry = () => {
        if (connectingPill.parentNode) connectingPill.remove();
        if (container.querySelector('.live-retry-btn')) return;
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'live-retry-btn';
        retryBtn.textContent = '↻ Reintentar señal';
        retryBtn.addEventListener('click', e => {
          e.preventDefault();
          e.stopPropagation();
          retryBtn.remove();
          currentMountedId = null;
          mountActiveMedia(index);
        });
        container.appendChild(retryBtn);
      };

      const markVideoReady = () => {
        video.classList.add('is-ready');
        if (connectingPill.parentNode) connectingPill.remove();
        const oldRetry = container.querySelector('.live-retry-btn');
        if (oldRetry) oldRetry.remove();
        if (playIndicator) playIndicator.classList.remove('show');
        if (reel) reel.dataset.paused = 'false';
      };

      video.addEventListener('play',    () => { if (playIndicator) playIndicator.classList.remove('show'); if (reel) reel.dataset.paused = 'false'; });
      video.addEventListener('playing', markVideoReady);
      video.addEventListener('canplay', markVideoReady);
      video.addEventListener('timeupdate', () => {
        if (video.currentTime > 0 && !video.classList.contains('is-ready')) markVideoReady();
      });
      video.addEventListener('pause',   () => { if (playIndicator) playIndicator.classList.add('show');    if (reel) reel.dataset.paused = 'true';  });

      let candidateIdx = 0;
      let feedNetworkRetries = 0;
      let feedStallCount = 0;

      const safePlayLive = () => {
        const playPromise = video.play();
        if (playPromise !== undefined) {
          playPromise.catch(() => {
            video.muted = true;
            if (!isGlobalMuted) {
              isGlobalMuted = true;
              _updateSoundIcons();
            }
            video.play().catch(() => {});
          });
        }
      };

      video.addEventListener('canplay', () => {
        if (video.paused && currentMountedId === item.id && (!reel || reel.dataset.paused !== 'true')) {
          safePlayLive();
        }
      }, { once: true });

      const startFeedHlsSource = (cand) => {
        if (currentHlsInstance) {
          try { currentHlsInstance.destroy(); } catch (e) {}
          currentHlsInstance = null;
        }
        feedStallCount = 0;
        if (window.Hls && Hls.isSupported() && (cand.url.includes('.m3u8') || cand.isProxy)) {
          const hls = new Hls(HLS_FAST_CONFIG);
          currentHlsInstance = hls;
          hls.loadSource(cand.url);
          hls.attachMedia(video);
          hls.on(Hls.Events.MANIFEST_PARSED, (_, data) => {
            if (currentHlsInstance !== hls) return;
            const bestIdx = pickHighestHlsLevelIndex(data.levels);
            if (bestIdx >= 0) {
              hls.startLevel = bestIdx;
              hls.currentLevel = bestIdx;
              hls.nextLevel = bestIdx;
            }
            safePlayLive();
          });
          hls.on(Hls.Events.ERROR, (_, data) => {
            if (currentHlsInstance !== hls) return;
            if (!data.fatal) {
              // Solo si la señal realmente se congela repetidamente, activar ABR automático o pasar al respaldo
              if (data.details === 'bufferStalledError') {
                feedStallCount++;
                if (feedStallCount === 2 && hls.levels && hls.levels.length > 1) {
                  hls.currentLevel = -1;
                  hls.nextLevel = -1;
                } else if (feedStallCount >= 4 && candidateIdx + 1 < liveCandidates.length) {
                  candidateIdx++;
                  feedNetworkRetries = 0;
                  startFeedHlsSource(liveCandidates[candidateIdx]);
                }
              }
              return;
            }
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              if (cand.isProxy && data.response && (data.response.code === 404 || data.response.code === 405)) {
                proxyApiSupported = false;
              }
              const isManifestFatal = data.details === 'manifestLoadError' || data.details === 'manifestLoadTimeOut' || data.details === 'manifestParsingError';
              // manifestLoadPolicy ya reintentó el manifiesto; evitar hls.startLoad() (se queda colgado en hls.js 1.6.x)
              if (isManifestFatal) {
                if (candidateIdx + 1 < liveCandidates.length) {
                  candidateIdx++;
                  feedNetworkRetries = 0;
                  startFeedHlsSource(liveCandidates[candidateIdx]);
                  return;
                }
                try { hls.destroy(); } catch (e) {}
                if (currentHlsInstance === hls) currentHlsInstance = null;
                showFeedLiveRetry();
                return;
              }
              if (candidateIdx + 1 < liveCandidates.length && (data.response?.code >= 400 || feedNetworkRetries >= 1)) {
                candidateIdx++;
                feedNetworkRetries = 0;
                startFeedHlsSource(liveCandidates[candidateIdx]);
                return;
              }
              if (feedNetworkRetries < 3) {
                feedNetworkRetries++;
                hls.startLoad();
                return;
              }
            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && feedNetworkRetries < 3) {
              feedNetworkRetries++;
              hls.recoverMediaError();
              return;
            }
            try { hls.destroy(); } catch (e) {}
            if (currentHlsInstance === hls) currentHlsInstance = null;
            showFeedLiveRetry();
          });
        } else {
          video.addEventListener('error', () => {
            if (candidateIdx + 1 < liveCandidates.length) {
              candidateIdx++;
              startFeedHlsSource(liveCandidates[candidateIdx]);
              return;
            }
            showFeedLiveRetry();
          }, { once: true });
          video.src = cand.url;
          safePlayLive();
        }
      };

      startFeedHlsSource(liveCandidates[0]);
      return;
    }

    // ── TRÁILER DE YOUTUBE ──
    if (item.trailerKey) {
      mountYouTubeIframe(container, reel, item, index);
      return;
    }

    // Resolver al vuelo vía TMDB API si el ítem del catálogo general no traía trailerKey guardado
    if (!item._trailerChecked) {
      const capturedItemId = item.id;
      resolveTrailerForItem(item).then(key => {
        if (currentMountedId !== capturedItemId) return;
        const freshContainer = document.getElementById(`player-container-${index}`);
        const freshReel = document.getElementById(`reel-${index}`);
        if (key && freshContainer) {
          mountYouTubeIframe(freshContainer, freshReel, item, index);
        } else if (freshReel) {
          ensureNoTrailerBadge(index, freshReel);
        }
      });
    } else {
      ensureNoTrailerBadge(index, reel);
    }
  }

  function unmountMedia(index) {
    if (index === currentActiveIndex) return;

    const container = document.getElementById(`player-container-${index}`);
    if (!container) return;

    const item = currentFeed[index];
    if (item && currentMountedId === item.id) {
      clearAllUnmuteTimers();
      if (currentHlsInstance) {
        try { currentHlsInstance.destroy(); } catch (e) {}
        currentHlsInstance = null;
      }
      currentMountedId = null;
    }

    const reel = document.getElementById(`reel-${index}`);
    if (reel) reel.dataset.paused = 'false';
    const playIndicator = document.getElementById(`play-indicator-${index}`);
    if (playIndicator) playIndicator.classList.remove('show');

    // Destruir video
    const video = container.querySelector('video');
    if (video) {
      video.muted = true;
      video.pause();
      video.removeAttribute('src');
      video.load();
      video.remove();
    }

    // Destruir iframe matando el src
    const iframe = container.querySelector('iframe');
    if (iframe) {
      _sendIframeAudioCommand(iframe, true);
      try { iframe.src = 'about:blank'; } catch (e) {}
      iframe.remove();
    }

    const connectingPill = container.querySelector('.live-connecting-pill');
    if (connectingPill) connectingPill.remove();
    container.querySelectorAll('.live-retry-btn, .video-error-badge').forEach(el => el.remove());

    // Restaurar póster limpio
    if (item && !container.querySelector('.video-poster-fallback')) {
      container.appendChild(createPosterImgElement(item, true));
    }
  }

  // Listener global de mensajes de YouTube (verificación de origen, fade-in solo al reproducir y fallback real al póster HD)
  window.addEventListener('message', e => {
    try {
      if (!e.origin || (!e.origin.includes('youtube.com') && !e.origin.includes('youtube-nocookie.com'))) return;
      const data = typeof e.data === 'string' ? JSON.parse(e.data) : e.data;
      if (!data) return;

      const activeContainer = document.getElementById(`player-container-${currentActiveIndex}`);
      const activeIframe    = activeContainer ? activeContainer.querySelector('iframe') : null;
      const currentItem     = currentFeed[currentActiveIndex];
      if (!activeIframe || e.source !== activeIframe.contentWindow) return;

      const errorCode = data.event === 'onError'
        ? data.info
        : (data.info && data.info.videoData && data.info.videoData.errorCode ? data.info.videoData.errorCode : null);

      if (errorCode !== null && errorCode !== undefined) {
        if (currentItem && currentItem.trailerKey) {
          failedTrailerKeys.add(currentItem.trailerKey);
        }
        if (activeTrailerWatchdog) {
          clearTimeout(activeTrailerWatchdog);
          activeTrailerWatchdog = null;
        }
        showTrailerFallbackOnPoster(activeContainer, currentItem, 'Tráiler no disponible');
        return;
      }

      // Cuando YouTube notifica que está listo, marcar vivo y aplicar desmuteo si corresponde
      if (data.event === 'onReady' || data.event === 'initialDelivery') {
        activeIframe.dataset.ytAlive = 'true';
        if (!isGlobalMuted) {
          _sendIframeAudioCommand(activeIframe, false);
        }
      }

      let state = undefined;
      if (data.event === 'onStateChange' && typeof data.info === 'number') {
        state = data.info;
      } else if (data.info && typeof data.info.playerState === 'number') {
        state = data.info.playerState;
      }

      if (state !== undefined) {
        const currentReel = document.getElementById(`reel-${currentActiveIndex}`);
        const playIndicator = document.getElementById(`play-indicator-${currentActiveIndex}`);
        if (state === 1 || state === 3) {
          activeIframe.dataset.ytAlive = 'true';
        }
        if (state === 1) { // Reproduciendo realmente: fade-in limpio encima del póster
          activeIframe.classList.add('is-ready');
          const oldErr = activeContainer.querySelector('.video-error-badge');
          if (oldErr) oldErr.remove();
          if (activeTrailerWatchdog) {
            clearTimeout(activeTrailerWatchdog);
            activeTrailerWatchdog = null;
          }
          if (currentReel) currentReel.dataset.paused = 'false';
          if (playIndicator) playIndicator.classList.remove('show');
          if (!isGlobalMuted) _sendIframeAudioCommand(activeIframe, false);
        } else if (state === 2) { // Pausado
          if (currentReel) currentReel.dataset.paused = 'true';
        }
      }
    } catch (err) {}
  });

  // ============================================================
  // PLAY / PAUSE (AL TOCAR LA PANTALLA)
  // ============================================================
  function togglePlayPause(index) {
    const container = document.getElementById(`player-container-${index}`);
    if (!container) return;
    const playIndicator = document.getElementById(`play-indicator-${index}`);
    const reel = document.getElementById(`reel-${index}`);
    const item = currentFeed[index];
    if (!item) return;

    markAsWatched(item.id);

    // Canal en vivo
    if (isLiveItem(item)) {
      const video = container.querySelector('video');
      if (video) {
        if (video.paused) {
          video.play()
            .then(() => {
              if (playIndicator) playIndicator.classList.remove('show');
              if (reel) reel.dataset.paused = 'false';
            })
            .catch(() => {
              video.muted = true;
              video.play().catch(() => {});
              if (playIndicator) playIndicator.classList.remove('show');
              if (reel) reel.dataset.paused = 'false';
            });
        } else {
          video.pause();
          if (playIndicator) playIndicator.classList.add('show');
          if (reel) reel.dataset.paused = 'true';
        }
      } else {
        mountActiveMedia(index);
      }
      return;
    }

    // Trailer de YouTube
    if (item.trailerKey) {
      if (failedTrailerKeys.has(item.trailerKey)) return;
      const iframe = container.querySelector('iframe');
      if (!iframe) { mountActiveMedia(index); return; }
      if (!iframe.classList.contains('is-ready')) return;

      if (iframe.contentWindow && reel) {
        const isCurrentlyPaused = (reel.dataset.paused === 'true');
        if (isCurrentlyPaused) {
          try { iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'playVideo',  args: [] }), '*'); } catch (e) {}
          reel.dataset.paused = 'false';
          if (playIndicator) playIndicator.classList.remove('show');
        } else {
          try { iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'pauseVideo', args: [] }), '*'); } catch (e) {}
          reel.dataset.paused = 'true';
          if (playIndicator) playIndicator.classList.add('show');
        }
      }
    }
  }

  // ============================================================
  // CONTROL DE SONIDO GLOBAL
  // ============================================================
  function toggleSound(index) {
    hasUserInteracted = true;
    isGlobalMuted = !isGlobalMuted;

    // Desbloquear AudioContext
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) new AudioCtx().resume().catch(() => {});
    } catch (e) {}

    _updateSoundIcons();

    const activeIndex = (typeof index === 'number') ? index : currentActiveIndex;
    const container = document.getElementById(`player-container-${activeIndex}`);
    _applyAudioToContainer(container, isGlobalMuted);

    showToast(isGlobalMuted ? '🔇 Silenciado' : '🔊 Sonido activado');
  }

  function ensureAudioUnlocked() {
    if (!isGlobalMuted) return;
    toggleSound(currentActiveIndex);
  }

  // ============================================================
  // PANEL DE COMENTARIOS
  // ============================================================
  let activeMovieIdForComments = null;
  let commentFetchCounter      = 0;

  function loadCommentsForMovie(movieId) {
    activeMovieIdForComments = movieId;

    const currentItem = currentFeed.find(item => item.id === movieId);
    const isLiveChannel = currentItem && (
      currentItem.tipo === 'canal' || currentItem.streamUrl ||
      currentItem.seccion === 'tdt' || currentItem.seccion === 'free' || currentItem.seccion === 'tvcable'
    );

    const commentUserBadge         = document.getElementById('commentUserBadge');
    const commentLiveDisabledNotice = document.getElementById('commentLiveDisabledNotice');

    if (isLiveChannel) {
      const sectionName = currentItem.seccion ? currentItem.seccion.toUpperCase() : 'EN VIVO';
      commentsHeaderCount.textContent = 'Comentarios (Desactivados)';
      commentsList.innerHTML = `
        <div class="comments-empty-state comments-live-disabled">
          <div style="width:58px;height:58px;border-radius:50%;background:rgba(254,44,85,0.12);display:flex;align-items:center;justify-content:center;margin-bottom:14px;">
            <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="#fe2c55" stroke-width="2">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
              <line x1="2" y1="2" x2="22" y2="22" stroke="#fe2c55" stroke-width="2.5"></line>
            </svg>
          </div>
          <p style="font-weight:800;color:#fff;font-size:14px;letter-spacing:0.5px;text-transform:uppercase;">COMENTARIOS DESACTIVADOS PARA ${escapeHTML(sectionName)}</p>
          <p style="font-size:12px;color:#888;margin-top:8px;line-height:1.5;max-width:270px;text-align:center;">Las transmisiones en vivo no admiten comentarios.</p>
        </div>`;
      if (commentUserBadge) commentUserBadge.style.display = 'none';
      if (commentForm)      commentForm.style.display      = 'none';
      if (commentLiveDisabledNotice) {
        commentLiveDisabledNotice.style.display = 'block';
        commentLiveDisabledNotice.innerHTML = `<span>COMENTARIOS DESACTIVADOS PARA ${escapeHTML(sectionName)}</span>`;
      }
      return;
    }

    if (commentUserBadge)          commentUserBadge.style.display          = 'flex';
    if (commentForm)               commentForm.style.display               = 'flex';
    if (commentLiveDisabledNotice) commentLiveDisabledNotice.style.display = 'none';

    const cached = window.CommentsDB.getCachedComments(movieId);
    renderCommentsList(cached);
    const count = cached ? cached.length : 0;
    commentsHeaderCount.textContent = `Comentarios (${count})`;
    const badge = document.getElementById(`comment-count-badge-${movieId}`);
    if (badge) badge.textContent = String(count);

    const currentReq = ++commentFetchCounter;
    window.CommentsDB.getComments(movieId).then(freshComments => {
      if (currentReq !== commentFetchCounter || activeMovieIdForComments !== movieId) return;
      if (freshComments) {
        renderCommentsList(freshComments);
        const freshCount = freshComments.length;
        commentsHeaderCount.textContent = `Comentarios (${freshCount})`;
        if (badge) badge.textContent = String(freshCount);
      }
    }).catch(() => {});
  }

  function renderCommentsList(comments) {
    commentsList.innerHTML = '';
    if (!comments || comments.length === 0) {
      commentsList.innerHTML = `
        <div class="comments-empty-state">
          <p style="font-weight:600;color:#fff;">Aún no hay comentarios</p>
          <p style="font-size:12px;color:#888;">¡Sé el primero en comentar!</p>
        </div>`;
      return;
    }
    comments.forEach(c => {
      const itemEl = document.createElement('div');
      itemEl.className = 'comment-item';
      itemEl.id = `comment-${c.id}`;
      const timeAgo   = formatTimeAgo(c.created_at);
      const avatarUrl = c.avatar || `https://api.dicebear.com/7.x/bottts/svg?seed=${encodeURIComponent(c.usuario)}`;
      itemEl.innerHTML = `
        <img src="${avatarUrl}" alt="${c.usuario}" class="comment-avatar">
        <div class="comment-content">
          <span class="comment-author">${escapeHTML(c.usuario)}</span>
          <p class="comment-text">${escapeHTML(c.comentario)}</p>
          <div class="comment-meta-row">
            <span>${timeAgo}</span>
            <button class="comment-btn-reply" data-author="${escapeHTML(c.usuario)}">Responder</button>
          </div>
        </div>
        <button class="comment-like-btn" data-id="${c.id}" data-likes="${c.likes || 0}">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/>
          </svg>
          <span class="comment-likes-num">${c.likes || 0}</span>
        </button>`;
      const likeBtn = itemEl.querySelector('.comment-like-btn');
      likeBtn.addEventListener('click', async () => {
        const cur      = parseInt(likeBtn.dataset.likes, 10) || 0;
        const newLikes = cur + 1;
        likeBtn.dataset.likes = newLikes;
        likeBtn.querySelector('.comment-likes-num').textContent = newLikes;
        likeBtn.classList.add('liked');
        likeBtn.querySelector('svg').setAttribute('fill', 'var(--accent-red)');
        await window.CommentsDB.likeComment(c.id, cur);
      });
      const replyBtn = itemEl.querySelector('.comment-btn-reply');
      replyBtn.addEventListener('click', () => {
        commentTextInput.value = `@${replyBtn.dataset.author} `;
        commentTextInput.focus();
        btnSendComment.disabled = false;
      });
      commentsList.appendChild(itemEl);
    });
  }

  commentForm.addEventListener('submit', async e => {
    e.preventDefault();
    const text = commentTextInput.value.trim();
    const user = commentUserHandle.value.trim() || 'Usuario_FilmTV';
    if (!text || !activeMovieIdForComments) return;
    btnSendComment.disabled = true;
    try {
      const added = await window.CommentsDB.addComment(activeMovieIdForComments, user, text);
      if (added) {
        commentTextInput.value = '';
        const emptyState = commentsList.querySelector('.comments-empty-state');
        if (emptyState) emptyState.remove();
        const itemEl = document.createElement('div');
        itemEl.className = 'comment-item';
        itemEl.innerHTML = `
          <img src="${added.avatar}" alt="${added.usuario}" class="comment-avatar">
          <div class="comment-content">
            <span class="comment-author">${escapeHTML(added.usuario)}</span>
            <p class="comment-text">${escapeHTML(added.comentario)}</p>
            <div class="comment-meta-row"><span>Hace unos segundos</span></div>
          </div>
          <button class="comment-like-btn" data-likes="0">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/>
            </svg>
            <span class="comment-likes-num">0</span>
          </button>`;
        commentsList.prepend(itemEl);
        const currentCount = commentsList.querySelectorAll('.comment-item').length;
        commentsHeaderCount.textContent = `Comentarios (${currentCount})`;
        const badge = document.getElementById(`comment-count-badge-${activeMovieIdForComments}`);
        if (badge) badge.textContent = String(currentCount);
        showToast('Comentario publicado');
      }
    } catch (err) {
      showToast('Error al publicar comentario');
    } finally {
      btnSendComment.disabled = false;
    }
  });

  function toggleCommentsPanel(open) {
    const isMobile = window.innerWidth <= 768;
    if (isMobile) {
      if (open) {
        commentsPanel.classList.add('open-mobile');
        commentsBackdrop.classList.add('show');
      } else {
        commentsPanel.classList.remove('open-mobile');
        commentsBackdrop.classList.remove('show');

        // Al cerrar panel de comentarios, reanudar de inmediato el video activo
        const currentContainer = document.getElementById(`player-container-${currentActiveIndex}`);
        const currentReel      = document.getElementById(`reel-${currentActiveIndex}`);
        if (currentContainer) {
          const iframe = currentContainer.querySelector('iframe');
          const video  = currentContainer.querySelector('video');
          if (iframe && iframe.contentWindow) {
            try {
              iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'playVideo', args: [] }), '*');
            } catch (e) {}
            if (currentReel) currentReel.dataset.paused = 'false';
            _sendIframeAudioCommand(iframe, isGlobalMuted);
          } else if (video) {
            video.play().catch(() => {});
            if (currentReel) currentReel.dataset.paused = 'false';
          } else {
            mountActiveMedia(currentActiveIndex);
          }
        }
      }
    } else {
      commentsPanel.classList.toggle('collapsed', !open);
    }
  }

  btnCloseComments.addEventListener('click',   () => toggleCommentsPanel(false));
  commentsBackdrop.addEventListener('click',   () => toggleCommentsPanel(false));

  // ============================================================
  // REPRODUCTOR DE CINE INTEGRADO (IN-APP CINEMA FULL PLAYER)
  // ============================================================
  let currentCinemaHls = null;
  let activeCinemaItem = null;

  function getSectionDisplayName(sec) {
    const names = { peliculas:'Películas', series:'Series', anime:'Anime', tdt:'TDT', free:'FREE', tvcable:'TV Cable', catalogo:'Catálogo' };
    return names[sec] || 'Para ti';
  }

  function setupCinemaPlayerEvents() {
    if (btnBackToFeed) btnBackToFeed.addEventListener('click', closeFullPlayer);
    window.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (searchSuggestions && searchSuggestions.style.display !== 'none') {
          hideSearchSuggestions();
          return;
        }
        if (document.body.classList.contains('full-player-active')) closeFullPlayer();
      }
    });
  }

  function openFullPlayer(item) {
    if (!item) return;
    hideSearchSuggestions();
    if (currentCinemaHls) {
      try { currentCinemaHls.destroy(); } catch (e) {}
      currentCinemaHls = null;
    }
    activeCinemaItem = item;

    // Pausar y silenciar el reproductor del feed
    const feedContainer2 = document.getElementById(`player-container-${currentActiveIndex}`);
    if (feedContainer2) {
      _applyAudioToContainer(feedContainer2, true);
      const iframe = feedContainer2.querySelector('iframe');
      if (iframe && iframe.contentWindow) {
        try { iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'pauseVideo', args: [] }), '*'); } catch (e) {}
      }
      const video = feedContainer2.querySelector('video');
      if (video) video.pause();
    }

    document.body.classList.add('full-player-active');
    if (fullPlayerOverlay) { fullPlayerOverlay.style.display = 'flex'; fullPlayerOverlay.scrollTop = 0; }

    if (btnBackToFeedText) btnBackToFeedText.textContent = `Volver a ${getSectionDisplayName(currentSection)}`;

    const isLive   = isLiveItem(item);
    const catPill  = isLive ? 'Canal en Vivo' : (item.tipo === 'serie' ? 'Serie' : (item.tipo === 'anime' ? 'Anime' : 'Película'));

    if (fullPlayerCategoryPill) fullPlayerCategoryPill.textContent = catPill;
    if (fullPlayerHeaderTitle)  fullPlayerHeaderTitle.textContent  = item.titulo;
    if (fullPlayerTitle)        fullPlayerTitle.textContent        = item.titulo;
    if (fullPlayerYear)         fullPlayerYear.textContent         = item.año || '2026';
    if (fullPlayerGenre)        fullPlayerGenre.textContent        = item.categoria || 'Streaming';
    if (fullPlayerRating)       fullPlayerRating.textContent       = `★ ${item.valoracion || '8.5'}`;
    if (fullPlayerQuality)      fullPlayerQuality.textContent      = isLive ? formatHlsQualityLabel(0, item.titulo) : '1080p Full HD';
    if (fullPlayerSynopsis)     fullPlayerSynopsis.textContent     = item.descripcion || 'Sinopsis no disponible.';

    if (btnShareFullMovie) {
      btnShareFullMovie.onclick = () => {
        const shareUrl = item.urlDestino || window.location.href;
        navigator.clipboard.writeText(shareUrl)
          .then(() => showToast('¡Enlace copiado!'))
          .catch(() => showToast(shareUrl));
      };
    }

    const srvLabel = fullPlayerServersContainer ? fullPlayerServersContainer.querySelector('.servers-label span') : null;
    if (isLive) {
      if (srvLabel) srvLabel.textContent = 'Calidad / Señal en Vivo:';
      if (fullPlayerServersContainer) fullPlayerServersContainer.style.display = 'none';
      if (fullPlayerServersList) fullPlayerServersList.innerHTML = '';
      mountCinemaLiveStream(item);
    } else {
      if (srvLabel) srvLabel.textContent = 'Servidores de Reproducción:';
      if (fullPlayerServersContainer) fullPlayerServersContainer.style.display = 'flex';
      mountCinemaMultiServer(item);
    }
  }

  function closeFullPlayer() {
    if (currentCinemaHls) {
      try { currentCinemaHls.destroy(); } catch (e) {}
      currentCinemaHls = null;
    }
    if (fullPlayerMediaHost) fullPlayerMediaHost.innerHTML = '';
    if (fullPlayerLoader)    fullPlayerLoader.style.display = 'none';

    document.body.classList.remove('full-player-active');
    if (fullPlayerOverlay) fullPlayerOverlay.style.display = 'none';

    if (currentSection === 'catalogo') {
      if (catalogView) catalogView.scrollTop = catalogState.scrollTop || 0;
      return;
    }

    // Reanudar video del feed
    if (currentFeed && currentFeed[currentActiveIndex]) {
      mountActiveMedia(currentActiveIndex);
      loadCommentsForMovie(currentFeed[currentActiveIndex].id);
    }
  }

  // Exponer a nivel de ventana para depuración y accesibilidad
  window.openFullPlayer = openFullPlayer;
  window.closeFullPlayer = closeFullPlayer;

  function renderCinemaQualityPills(hlsInstance, levels, bestIdx, candidates, activeCandIdx, onSwitchCandidate) {
    if (!fullPlayerServersContainer || !fullPlayerServersList) return;
    fullPlayerServersList.innerHTML = '';

    // Construir niveles únicos por resolución (ordenados de mayor a menor)
    const uniqueByHeight = new Map();
    (levels || []).forEach((lvl, idx) => {
      const h = Number(lvl && lvl.height) || 0;
      const b = Number(lvl && lvl.bitrate) || 0;
      if (!h) return;
      const prev = uniqueByHeight.get(h);
      if (!prev || b > prev.bitrate) {
        uniqueByHeight.set(h, { height: h, bitrate: b, idx });
      }
    });
    const sortedLevels = [...uniqueByHeight.values()].sort((a, b) => b.height - a.height);

    const hasQualityChoices = sortedLevels.length > 1;
    const hasServerChoices = Array.isArray(candidates) && candidates.length > 1;
    if (!hasQualityChoices && !hasServerChoices) {
      fullPlayerServersContainer.style.display = 'none';
      return;
    }

    fullPlayerServersContainer.style.display = 'flex';
    const setActivePill = (groupAttr, clickedBtn) => {
      fullPlayerServersList.querySelectorAll(`.server-pill[data-group="${groupAttr}"]`).forEach(b => b.classList.remove('active'));
      clickedBtn.classList.add('active');
    };

    if (hasQualityChoices) {
      sortedLevels.forEach(entry => {
        const isBest = entry.idx === bestIdx;
        const btn = document.createElement('button');
        btn.className = `server-pill ${isBest ? 'active' : ''}`;
        btn.dataset.group = 'quality';
        btn.textContent = entry.height >= 1080 ? `${entry.height}p Full HD` : `${entry.height}p HD`;
        btn.addEventListener('click', () => {
          setActivePill('quality', btn);
          hlsInstance.currentLevel = entry.idx;
          hlsInstance.nextLevel = entry.idx;
          if (fullPlayerQuality) fullPlayerQuality.textContent = formatHlsQualityLabel(entry.height, '');
        });
        fullPlayerServersList.appendChild(btn);
      });

      const autoBtn = document.createElement('button');
      autoBtn.className = 'server-pill';
      autoBtn.dataset.group = 'quality';
      autoBtn.textContent = 'Auto';
      autoBtn.addEventListener('click', () => {
        setActivePill('quality', autoBtn);
        hlsInstance.currentLevel = -1;
        hlsInstance.nextLevel = -1;
      });
      fullPlayerServersList.appendChild(autoBtn);
    }

    if (hasServerChoices) {
      candidates.forEach((cand, idx) => {
        const btn = document.createElement('button');
        btn.className = `server-pill ${idx === activeCandIdx ? 'active' : ''}`;
        btn.dataset.group = 'source';
        btn.textContent = cand.label;
        btn.addEventListener('click', () => {
          if (idx === activeCandIdx) return;
          setActivePill('source', btn);
          onSwitchCandidate(idx);
        });
        fullPlayerServersList.appendChild(btn);
      });
    }
  }

  function mountCinemaLiveStream(item) {
    if (!fullPlayerMediaHost) return;
    fullPlayerMediaHost.innerHTML = '';
    const candidates = resolveLiveCandidateUrls(item);
    const fallbackUrl = item.streamUrl || item.urlDestino || '';
    const initialUrl = candidates[0] ? candidates[0].url : fallbackUrl;

    if (initialUrl.includes('youtube.com') || initialUrl.includes('youtu.be')) {
      let ytId = '';
      const match = initialUrl.match(/^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|&v=|\/live\/)([^#&?]*).*/);
      if (match && match[2].length === 11) ytId = match[2];
      const iframe = document.createElement('iframe');
      iframe.className = 'cinema-iframe';
      iframe.src = `https://www.youtube.com/embed/${ytId}?autoplay=1&controls=1&rel=0`;
      iframe.setAttribute('allow', 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share');
      iframe.setAttribute('allowfullscreen', 'true');
      fullPlayerMediaHost.appendChild(iframe);
      return;
    }

    // Mostrar loader elegante mientras conecta la señal en vivo
    if (fullPlayerLoader) {
      fullPlayerLoader.style.display = 'flex';
      const loaderSpan = fullPlayerLoader.querySelector('span');
      if (loaderSpan) loaderSpan.textContent = 'Conectando con la señal en vivo...';
    }

    const video = document.createElement('video');
    video.className   = 'cinema-hls-video';
    video.controls    = true;
    video.autoplay    = true;
    video.playsInline = true;
    video.poster      = item.poster || '';
    fullPlayerMediaHost.appendChild(video);

    const hideCinemaLoader = () => {
      if (fullPlayerLoader) fullPlayerLoader.style.display = 'none';
    };

    const syncRealVideoBadge = () => {
      if (fullPlayerQuality && video.videoHeight > 0) {
        fullPlayerQuality.textContent = formatHlsQualityLabel(video.videoHeight, item.titulo);
      }
    };

    video.addEventListener('playing', () => { hideCinemaLoader(); syncRealVideoBadge(); });
    video.addEventListener('loadeddata', hideCinemaLoader);
    video.addEventListener('loadedmetadata', syncRealVideoBadge);
    video.addEventListener('resize', syncRealVideoBadge);
    video.addEventListener('canplay', hideCinemaLoader);
    video.addEventListener('timeupdate', () => {
      if (video.currentTime > 0) hideCinemaLoader();
    });

    const sourceList = candidates.length ? candidates : [{ label: 'Señal en Vivo', url: fallbackUrl, isProxy: false }];
    let activeCandIdx = 0;
    let retries = 0;
    let stallCount = 0;

    const showCinemaRetry = () => {
      hideCinemaLoader();
      const existing = fullPlayerMediaHost.querySelector('.live-retry-btn');
      if (existing) existing.remove();
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'live-retry-btn';
      retryBtn.textContent = '↻ Reintentar señal';
      retryBtn.addEventListener('click', () => {
        retryBtn.remove();
        if (fullPlayerLoader) fullPlayerLoader.style.display = 'flex';
        loadCinemaLiveCandidate(0);
      });
      fullPlayerMediaHost.appendChild(retryBtn);
    };

    const loadCinemaLiveCandidate = (idx) => {
      activeCandIdx = idx;
      retries = 0;
      stallCount = 0;
      const oldRetry = fullPlayerMediaHost.querySelector('.live-retry-btn');
      if (oldRetry) oldRetry.remove();
      const cand = sourceList[idx];
      if (!cand) return;

      if (currentCinemaHls) {
        try { currentCinemaHls.destroy(); } catch (e) {}
        currentCinemaHls = null;
      }

      // Señal oficial en iframe HTTPS (ej. Dailymotion oficial de panamericana.pe): carga directa sin proxy
      if (cand.isEmbed) {
        hideCinemaLoader();
        fullPlayerMediaHost.innerHTML = '';
        const sep = cand.url.includes('?') ? '&' : '?';
        const iframe = document.createElement('iframe');
        iframe.className = 'cinema-iframe';
        iframe.src = `${cand.url}${sep}autoplay=1`;
        iframe.setAttribute('allow', 'autoplay; fullscreen; picture-in-picture; encrypted-media');
        iframe.setAttribute('allowfullscreen', 'true');
        iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
        fullPlayerMediaHost.appendChild(iframe);
        renderCinemaQualityPills(null, [], -1, sourceList, activeCandIdx, loadCinemaLiveCandidate);
        return;
      }

      // Si veníamos de un iframe oficial, restaurar el elemento <video> para HLS
      if (!fullPlayerMediaHost.contains(video)) {
        fullPlayerMediaHost.innerHTML = '';
        fullPlayerMediaHost.appendChild(video);
        if (fullPlayerLoader) {
          fullPlayerLoader.style.display = 'flex';
          const loaderSpan = fullPlayerLoader.querySelector('span');
          if (loaderSpan) loaderSpan.textContent = 'Conectando con la señal en vivo...';
        }
      }
      renderCinemaQualityPills(null, [], -1, sourceList, activeCandIdx, loadCinemaLiveCandidate);

      if (window.Hls && Hls.isSupported() && (cand.url.includes('.m3u8') || cand.isProxy)) {
        const hls = new Hls(HLS_FAST_CONFIG);
        currentCinemaHls = hls;
        hls.loadSource(cand.url);
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, (_, data) => {
          if (currentCinemaHls !== hls) return;
          const bestIdx = pickHighestHlsLevelIndex(data.levels);
          if (bestIdx >= 0) {
            hls.startLevel = bestIdx;
            hls.currentLevel = bestIdx;
            hls.nextLevel = bestIdx;
            if (fullPlayerQuality && data.levels[bestIdx] && data.levels[bestIdx].height) {
              fullPlayerQuality.textContent = formatHlsQualityLabel(data.levels[bestIdx].height, item.titulo);
            }
          }
          renderCinemaQualityPills(hls, data.levels, bestIdx, sourceList, activeCandIdx, loadCinemaLiveCandidate);
          const p = video.play();
          if (p !== undefined) {
            p.catch(() => {
              video.muted = true;
              video.play().catch(() => {});
            });
          }
        });
        hls.on(Hls.Events.LEVEL_SWITCHED, (_, data) => {
          if (currentCinemaHls !== hls) return;
          const lvl = hls.levels ? hls.levels[data.level] : null;
          if (lvl && lvl.height && fullPlayerQuality) {
            fullPlayerQuality.textContent = formatHlsQualityLabel(lvl.height, item.titulo);
          }
        });
        hls.on(Hls.Events.ERROR, (_, data) => {
          if (currentCinemaHls !== hls) return;
          if (!data.fatal) {
            if (data.details === 'bufferStalledError') {
              stallCount++;
              if (stallCount === 2 && hls.levels && hls.levels.length > 1) {
                hls.currentLevel = -1;
                hls.nextLevel = -1;
                if (fullPlayerServersList) {
                  fullPlayerServersList.querySelectorAll('.server-pill[data-group="quality"]').forEach(b => {
                    b.classList.toggle('active', b.textContent.trim() === 'Auto');
                  });
                }
              } else if (stallCount >= 4 && activeCandIdx + 1 < sourceList.length) {
                loadCinemaLiveCandidate(activeCandIdx + 1);
              }
            }
            return;
          }
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            if (cand.isProxy && data.response && (data.response.code === 404 || data.response.code === 405)) {
              proxyApiSupported = false;
            }
            const isManifestFatal = data.details === 'manifestLoadError' || data.details === 'manifestLoadTimeOut' || data.details === 'manifestParsingError';
            // manifestLoadPolicy ya reintentó el manifiesto; evitar hls.startLoad() (se queda colgado en hls.js 1.6.x)
            if (isManifestFatal) {
              if (activeCandIdx + 1 < sourceList.length) {
                loadCinemaLiveCandidate(activeCandIdx + 1);
                return;
              }
              try { hls.destroy(); } catch (e) {}
              if (currentCinemaHls === hls) currentCinemaHls = null;
              showCinemaRetry();
              return;
            }
            if (activeCandIdx + 1 < sourceList.length && (data.response?.code >= 400 || retries >= 1)) {
              loadCinemaLiveCandidate(activeCandIdx + 1);
              return;
            }
            if (retries < 3) {
              retries++;
              hls.startLoad();
              return;
            }
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && retries < 3) {
            retries++;
            hls.recoverMediaError();
            return;
          }
          try { hls.destroy(); } catch (e) {}
          if (currentCinemaHls === hls) currentCinemaHls = null;
          showCinemaRetry();
        });
      } else {
        video.addEventListener('error', () => {
          if (activeCandIdx + 1 < sourceList.length) {
            loadCinemaLiveCandidate(activeCandIdx + 1);
            return;
          }
          showCinemaRetry();
        }, { once: true });
        video.src = cand.url;
        const p = video.play();
        if (p !== undefined) {
          p.catch(() => {
            video.muted = true;
            video.play().catch(() => {});
          });
        }
      }
    };

    loadCinemaLiveCandidate(0);
  }

  function mountCinemaMultiServer(item) {
    if (!fullPlayerServersList || !fullPlayerMediaHost) return;
    fullPlayerServersList.innerHTML = '';

    const tmdbId = item.tmdbId || (item.id ? (item.id.match(/(\d+)$/)?.[1] || item.id.replace(/^(movie-|serie-|anime-)/, '')) : '');
    const isSerieOrAnime = (item.tipo === 'serie' || item.tipo === 'anime');

    const servers = [
      {
        id: 'vidsrc',
        name: 'Servidor 1 (VidSrc)',
        url: isSerieOrAnime ? `https://vidsrc.to/embed/tv/${tmdbId}/1/1` : `https://vidsrc.to/embed/movie/${tmdbId}`
      },
      {
        id: 'embedsu',
        name: 'Servidor 2 (Embed.su)',
        url: isSerieOrAnime ? `https://embed.su/embed/tv/${tmdbId}/1/1` : `https://embed.su/embed/movie/${tmdbId}`
      },
      {
        id: 'vidsrcxyz',
        name: 'Servidor 3 (VidSrc.xyz)',
        url: isSerieOrAnime ? `https://vidsrc.xyz/embed/tv?tmdb=${tmdbId}&sea=1&epi=1` : `https://vidsrc.xyz/embed/movie?tmdb=${tmdbId}`
      },
      {
        id: 'smashy',
        name: 'Servidor 4 (SmashyStream)',
        url: isSerieOrAnime
          ? `https://embed.smashystream.com/playere.php?tmdb=${tmdbId}&season=1&episode=1`
          : `https://embed.smashystream.com/playere.php?tmdb=${tmdbId}`
      }
    ];

    servers.forEach((srv, idx) => {
      const btn = document.createElement('button');
      btn.className = `server-pill ${idx === 0 ? 'active' : ''}`;
      btn.innerHTML = `
        <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
        <span>${srv.name}</span>`;
      btn.addEventListener('click', () => {
        fullPlayerServersList.querySelectorAll('.server-pill').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        loadCinemaEmbed(srv.url);
      });
      fullPlayerServersList.appendChild(btn);
    });

    loadCinemaEmbed(servers[0].url);
  }

  function loadCinemaEmbed(url) {
    if (!fullPlayerMediaHost) return;
    fullPlayerMediaHost.innerHTML = '';
    if (fullPlayerLoader) fullPlayerLoader.style.display = 'flex';

    const iframe = document.createElement('iframe');
    iframe.className = 'cinema-iframe';
    iframe.src = url;
    iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    iframe.setAttribute('allow', 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen');
    iframe.setAttribute('allowfullscreen', 'true');
    iframe.onload = () => { if (fullPlayerLoader) fullPlayerLoader.style.display = 'none'; };
    setTimeout(() => { if (fullPlayerLoader) fullPlayerLoader.style.display = 'none'; }, 2800);

    fullPlayerMediaHost.appendChild(iframe);
  }

  // ============================================================
  // CATÁLOGO COMPLETO POR CATEGORÍAS
  // ============================================================
  function getCatalogLiveItems() {
    const out = [];
    const seen = new Set();
    ['tdt', 'free', 'tvcable'].forEach(sec => {
      const list = (window.CATALOG && window.CATALOG[sec]) ? window.CATALOG[sec] : [];
      list.forEach(raw => {
        if (!raw || !raw.id || seen.has(raw.id)) return;
        const norm = normalizeFeedItem(raw);
        if (!norm || resolveLiveCandidateUrls(norm).length === 0) return;
        seen.add(norm.id);
        out.push(norm);
      });
    });
    return out;
  }

  function sortCatalogItemsLocal(items, sortKey) {
    const out = items.slice();
    if (sortKey === 'rating') {
      out.sort((a, b) => (parseFloat(b.valoracion) || 0) - (parseFloat(a.valoracion) || 0));
    } else if (sortKey === 'az') {
      out.sort((a, b) => a.titulo.localeCompare(b.titulo, 'es', { sensitivity: 'base' }));
    } else {
      out.sort((a, b) => {
        if (a.esEstreno !== b.esEstreno) return a.esEstreno ? -1 : 1;
        const da = (a.fechaEstreno && /^\d{4}-\d{2}-\d{2}$/.test(a.fechaEstreno)) ? a.fechaEstreno : `${String(a.año || '0000').slice(0, 4)}-01-01`;
        const db = (b.fechaEstreno && /^\d{4}-\d{2}-\d{2}$/.test(b.fechaEstreno)) ? b.fechaEstreno : `${String(b.año || '0000').slice(0, 4)}-01-01`;
        if (da !== db) return db.localeCompare(da);
        return (parseFloat(b.valoracion) || 0) - (parseFloat(a.valoracion) || 0);
      });
    }
    return out;
  }

  function buildLocalCatalogOverview() {
    const seen = new Set();
    const fullList = [];
    const estrenosList = [];
    const catMap = new Map();
    let peliculaCount = 0;
    let serieCount = 0;
    let animeCount = 0;

    const addVod = (raw, forcedEstreno) => {
      if (!raw || !raw.id) return;
      const norm = normalizeFeedItem(raw, forcedEstreno);
      if (!norm || isLiveItem(norm) || seen.has(norm.id)) return;
      seen.add(norm.id);
      fullList.push(norm);
      if (norm.esEstreno) estrenosList.push(norm);
      if (norm.tipo === 'pelicula') peliculaCount++;
      else if (norm.tipo === 'serie') serieCount++;
      else if (norm.tipo === 'anime') animeCount++;
      const cat = norm.categoria || 'Sin categoría';
      catMap.set(cat, (catMap.get(cat) || 0) + 1);
    };

    (dailyEstrenosCache.items || []).forEach(it => addVod(it, true));
    ['para_ti', 'peliculas', 'series', 'anime'].forEach(sec => {
      ((window.CATALOG && window.CATALOG[sec]) ? window.CATALOG[sec] : []).forEach(it => addVod(it, false));
    });

    const categories = [...catMap.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'es'));

    const shelves = [];
    if (estrenosList.length) {
      shelves.push({ key: 'estrenos', label: 'Estrenos y Novedades', tipo: 'estrenos', categoria: '', count: estrenosList.length, items: sortCatalogItemsLocal(estrenosList, 'recent').slice(0, 12) });
    }
    categories.forEach(cat => {
      const list = fullList.filter(it => (it.categoria || 'Sin categoría') === cat.name);
      if (list.length) {
        shelves.push({ key: `cat:${cat.name}`, label: cat.name, tipo: 'all', categoria: cat.name, count: cat.count, items: sortCatalogItemsLocal(list, 'recent').slice(0, 12) });
      }
    });

    return {
      total: fullList.length,
      types: [
        { key: 'all', label: 'Todo', count: fullList.length },
        { key: 'estrenos', label: 'Estrenos', count: estrenosList.length },
        { key: 'pelicula', label: 'Películas', count: peliculaCount },
        { key: 'serie', label: 'Series', count: serieCount },
        { key: 'anime', label: 'Anime', count: animeCount }
      ],
      categories,
      shelves,
      _localItems: fullList
    };
  }

  function setupCatalogEvents() {
    if (catalogState.eventsBound) return;
    catalogState.eventsBound = true;

    if (catalogSortSelect) {
      catalogSortSelect.addEventListener('change', () => {
        catalogState.sort = catalogSortSelect.value || 'recent';
        catalogState.page = 1;
        catalogState.items = [];
        if (catalogState.tipo === 'all' && !catalogState.categoria && !catalogState.q.trim()) {
          renderCatalogOverview();
        } else {
          fetchAndRenderCatalogGrid(false);
        }
      });
    }

    if (catalogSearchInput) {
      catalogSearchInput.addEventListener('input', () => {
        const val = catalogSearchInput.value;
        catalogState.q = val;
        if (searchInput && searchInput.value !== val) searchInput.value = val;
        if (mobileSearchInput && mobileSearchInput.value !== val) mobileSearchInput.value = val;
        if (btnCatalogSearchClear) btnCatalogSearchClear.style.display = val.trim() ? 'block' : 'none';
        if (btnClearSearch) btnClearSearch.style.display = val.trim() ? 'flex' : 'none';
        if (btnMobileSearchClear) btnMobileSearchClear.style.display = val.trim() ? 'flex' : 'none';
        clearTimeout(catalogState.searchTimer);
        catalogState.searchTimer = setTimeout(() => {
          catalogState.page = 1;
          catalogState.items = [];
          if (catalogState.tipo === 'all' && !catalogState.categoria && !catalogState.q.trim()) {
            renderCatalogOverview();
          } else {
            fetchAndRenderCatalogGrid(false);
          }
        }, 220);
      });
    }

    if (btnCatalogSearchClear) {
      btnCatalogSearchClear.addEventListener('click', () => {
        catalogState.q = '';
        if (catalogSearchInput) catalogSearchInput.value = '';
        if (searchInput) searchInput.value = '';
        if (mobileSearchInput) mobileSearchInput.value = '';
        btnCatalogSearchClear.style.display = 'none';
        if (btnClearSearch) btnClearSearch.style.display = 'none';
        if (btnMobileSearchClear) btnMobileSearchClear.style.display = 'none';
        catalogState.page = 1;
        catalogState.items = [];
        if (catalogState.tipo === 'all' && !catalogState.categoria) renderCatalogOverview();
        else fetchAndRenderCatalogGrid(false);
      });
    }

    if (catalogView) {
      catalogView.addEventListener('scroll', () => {
        catalogState.scrollTop = catalogView.scrollTop;
        if (currentSection !== 'catalogo' || catalogState.loading || !catalogState.hasMore) return;
        if (catalogState.tipo === 'all' && !catalogState.categoria && !catalogState.q.trim()) return;
        if (catalogView.scrollTop + catalogView.clientHeight >= catalogView.scrollHeight - 420) {
          catalogState.page += 1;
          fetchAndRenderCatalogGrid(true);
        }
      });
    }
  }

  function createCatalogCardElement(item, eager) {
    const isLive = isLiveItem(item);
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'catalog-card';
    card.title = item.titulo;

    const topBadge = isLive
      ? '<span class="catalog-card-badge-top live">EN VIVO</span>'
      : (item.esEstreno ? '<span class="catalog-card-badge-top">ESTRENO</span>' : '');

    const ratingBadge = item.valoracion
      ? `<span class="catalog-card-badge-rating">★ ${escapeHTML(String(item.valoracion))}</span>`
      : '';

    const metaText = isLive
      ? (item.categoria || item.seccion.toUpperCase())
      : `${item.categoria || 'Película'} · ${item.año || '2026'}`;

    card.innerHTML = `
      <div class="catalog-card-poster-wrap">
        <img class="catalog-card-poster" src="${escapeHTML(item.poster || SAFE_POSTER_FALLBACK_SVG)}" alt="${escapeHTML(item.titulo)}" loading="${eager ? 'eager' : 'lazy'}" decoding="async">
        ${topBadge}
        ${ratingBadge}
      </div>
      <div class="catalog-card-info">
        <span class="catalog-card-title">${escapeHTML(item.titulo)}</span>
        <span class="catalog-card-meta">${escapeHTML(metaText)}</span>
      </div>
    `;

    const img = card.querySelector('img');
    if (img) {
      img.onerror = () => {
        if (img.src !== SAFE_POSTER_FALLBACK_SVG) {
          img.onerror = null;
          img.src = SAFE_POSTER_FALLBACK_SVG;
        }
      };
    }

    card.addEventListener('click', () => {
      if (catalogView) catalogState.scrollTop = catalogView.scrollTop;
      openFullPlayer(item);
    });

    return card;
  }

  function renderCatalogFilters() {
    if (!catalogFilters || !catalogState.overview) return;
    const liveItems = getCatalogLiveItems();
    const types = [
      ...(catalogState.overview.types || []),
      { key: 'live', label: 'Canales en Vivo', count: liveItems.length }
    ];
    const categories = catalogState.overview.categories || [];

    catalogFilters.innerHTML = '';

    const typeGroup = document.createElement('div');
    typeGroup.className = 'catalog-chip-group';
    typeGroup.innerHTML = '<span class="catalog-chip-group-label">Tipo</span><div class="catalog-chips-row"></div>';
    const typeRow = typeGroup.querySelector('.catalog-chips-row');

    types.forEach(t => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `catalog-chip ${catalogState.tipo === t.key && !catalogState.categoria ? 'active' : ''}`;
      btn.innerHTML = `<span>${escapeHTML(t.label)}</span><span class="catalog-chip-count">${t.count.toLocaleString('es-PE')}</span>`;
      btn.addEventListener('click', () => {
        catalogState.tipo = t.key;
        catalogState.categoria = '';
        catalogState.page = 1;
        catalogState.items = [];
        renderCatalogFilters();
        if (t.key === 'all' && !catalogState.q.trim()) renderCatalogOverview();
        else fetchAndRenderCatalogGrid(false);
      });
      typeRow.appendChild(btn);
    });

    const catGroup = document.createElement('div');
    catGroup.className = 'catalog-chip-group';
    catGroup.innerHTML = '<span class="catalog-chip-group-label">Todas las categorías</span><div class="catalog-chips-row"></div>';
    const catRow = catGroup.querySelector('.catalog-chips-row');

    const allCatBtn = document.createElement('button');
    allCatBtn.type = 'button';
    allCatBtn.className = `catalog-chip ${!catalogState.categoria && catalogState.tipo === 'all' ? 'active' : ''}`;
    allCatBtn.innerHTML = `<span>Todas</span><span class="catalog-chip-count">${(catalogState.overview.total || 0).toLocaleString('es-PE')}</span>`;
    allCatBtn.addEventListener('click', () => {
      catalogState.tipo = 'all';
      catalogState.categoria = '';
      catalogState.page = 1;
      catalogState.items = [];
      renderCatalogFilters();
      if (!catalogState.q.trim()) renderCatalogOverview();
      else fetchAndRenderCatalogGrid(false);
    });
    catRow.appendChild(allCatBtn);

    categories.forEach(cat => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `catalog-chip ${catalogState.categoria === cat.name ? 'active' : ''}`;
      btn.innerHTML = `<span>${escapeHTML(cat.name)}</span><span class="catalog-chip-count">${cat.count.toLocaleString('es-PE')}</span>`;
      btn.addEventListener('click', () => {
        catalogState.tipo = 'all';
        catalogState.categoria = cat.name;
        catalogState.page = 1;
        catalogState.items = [];
        renderCatalogFilters();
        fetchAndRenderCatalogGrid(false);
      });
      catRow.appendChild(btn);
    });

    catalogFilters.appendChild(typeGroup);
    catalogFilters.appendChild(catGroup);
  }

  function renderCatalogOverview() {
    if (!catalogContent || !catalogState.overview) return;
    catalogState.hasMore = false;
    catalogState.loading = false;
    catalogContent.innerHTML = '';

    const liveItems = getCatalogLiveItems();
    const shelves = [...(catalogState.overview.shelves || [])];
    if (liveItems.length > 0) {
      shelves.splice(1, 0, {
        key: 'live',
        label: 'Canales en Vivo',
        tipo: 'live',
        categoria: '',
        count: liveItems.length,
        items: liveItems.slice(0, 12)
      });
    }

    if (catalogSubtitle) {
      const totalAll = (catalogState.overview.total || 0) + liveItems.length;
      catalogSubtitle.textContent = `${totalAll.toLocaleString('es-PE')} títulos y canales ordenados en ${(catalogState.overview.categories || []).length} categorías`;
    }

    shelves.forEach((shelf, shelfIdx) => {
      const section = document.createElement('section');
      section.className = 'catalog-shelf';
      section.innerHTML = `
        <div class="catalog-shelf-header">
          <div class="catalog-shelf-title-wrap">
            <h2 class="catalog-shelf-title">${escapeHTML(shelf.label)}</h2>
            <span class="catalog-shelf-count">${shelf.count.toLocaleString('es-PE')}</span>
          </div>
          <button type="button" class="catalog-shelf-more">Ver todo →</button>
        </div>
        <div class="catalog-shelf-row"></div>
      `;

      section.querySelector('.catalog-shelf-more').addEventListener('click', () => {
        catalogState.tipo = shelf.tipo || 'all';
        catalogState.categoria = shelf.categoria || '';
        catalogState.page = 1;
        catalogState.items = [];
        renderCatalogFilters();
        if (catalogView) catalogView.scrollTop = 0;
        fetchAndRenderCatalogGrid(false);
      });

      const row = section.querySelector('.catalog-shelf-row');
      (shelf.items || []).forEach((raw, idx) => {
        const item = normalizeFeedItem(raw) || raw;
        row.appendChild(createCatalogCardElement(item, shelfIdx < 3 && idx < 6));
      });
      catalogContent.appendChild(section);
    });
  }

  async function fetchAndRenderCatalogGrid(append) {
    if (!catalogContent) return;
    const reqId = ++catalogState.reqId;
    catalogState.loading = true;

    if (!append) {
      catalogContent.innerHTML = '<div class="catalog-loading"><div class="spinner"></div><span>Cargando catálogo...</span></div>';
    }

    const q = (catalogState.q || '').trim();
    const tipo = catalogState.tipo;
    const categoria = catalogState.categoria;
    const sort = catalogState.sort;

    let items = [];
    let total = 0;
    let hasMore = false;

    if (tipo === 'live') {
      let liveAll = getCatalogLiveItems();
      if (q) {
        const qL = q.toLowerCase();
        liveAll = liveAll.filter(it => `${it.titulo} ${it.categoria} ${it.descripcion} ${it.seccion}`.toLowerCase().includes(qL));
      }
      liveAll = sortCatalogItemsLocal(liveAll, sort);
      total = liveAll.length;
      const start = (catalogState.page - 1) * catalogState.limit;
      items = liveAll.slice(start, start + catalogState.limit);
      hasMore = start + items.length < total;
    } else if (catalogState.apiSupported) {
      try {
        const params = new URLSearchParams({
          mode: 'list',
          tipo,
          categoria,
          q,
          sort,
          page: String(catalogState.page),
          limit: String(catalogState.limit)
        });
        const res = await fetch(`/api/catalog-browse?${params.toString()}`);
        if (res.status === 404 || res.status === 405) {
          catalogState.apiSupported = false;
        } else if (res.ok) {
          const data = await res.json();
          items = (data.items || []).map(it => normalizeFeedItem(it) || it);
          total = data.total || 0;
          hasMore = Boolean(data.hasMore);
          if (tipo === 'all' && !categoria && q && catalogState.page === 1) {
            const qL = q.toLowerCase();
            const liveMatches = getCatalogLiveItems().filter(it => `${it.titulo} ${it.categoria} ${it.descripcion}`.toLowerCase().includes(qL));
            if (liveMatches.length) {
              items = [...liveMatches, ...items];
              total += liveMatches.length;
            }
          }
        }
      } catch (e) {
        catalogState.apiSupported = false;
      }
    }

    if (!catalogState.apiSupported && tipo !== 'live') {
      if (!catalogState.overview || !catalogState.overview._localItems) {
        catalogState.overview = buildLocalCatalogOverview();
      }
      let pool = catalogState.overview._localItems || [];
      if (tipo === 'estrenos') pool = pool.filter(it => it.esEstreno);
      else if (tipo === 'pelicula' || tipo === 'serie' || tipo === 'anime') pool = pool.filter(it => it.tipo === tipo);
      if (categoria) pool = pool.filter(it => it.categoria === categoria);
      if (q) {
        const qL = q.toLowerCase();
        pool = pool.filter(it => `${it.titulo} ${it.categoria} ${it.descripcion}`.toLowerCase().includes(qL));
        if (tipo === 'all' && !categoria) {
          const liveMatches = getCatalogLiveItems().filter(it => `${it.titulo} ${it.categoria} ${it.descripcion}`.toLowerCase().includes(qL));
          pool = [...liveMatches, ...pool];
        }
      }
      pool = sortCatalogItemsLocal(pool, sort);
      total = pool.length;
      const start = (catalogState.page - 1) * catalogState.limit;
      items = pool.slice(start, start + catalogState.limit);
      hasMore = start + items.length < total;
    }

    if (reqId !== catalogState.reqId) return;

    catalogState.loading = false;
    catalogState.total = total;
    catalogState.hasMore = hasMore;
    if (append) {
      catalogState.items = catalogState.items.concat(items);
    } else {
      catalogState.items = items;
    }

    const headingLabel = categoria
      ? categoria
      : (tipo === 'live' ? 'Canales en Vivo' : (tipo === 'estrenos' ? 'Estrenos y Novedades' : (tipo === 'pelicula' ? 'Películas' : (tipo === 'serie' ? 'Series' : (tipo === 'anime' ? 'Anime' : 'Resultados')))));

    if (!append) {
      catalogContent.innerHTML = '';
      const metaBar = document.createElement('div');
      metaBar.className = 'catalog-grid-meta';
      metaBar.innerHTML = `
        <h2 class="catalog-grid-heading">${escapeHTML(headingLabel)}${q ? ` · "${escapeHTML(q)}"` : ''} (${total.toLocaleString('es-PE')})</h2>
        <button type="button" class="catalog-back-btn">← Ver todas las categorías</button>
      `;
      metaBar.querySelector('.catalog-back-btn').addEventListener('click', () => {
        catalogState.tipo = 'all';
        catalogState.categoria = '';
        catalogState.q = '';
        catalogState.page = 1;
        catalogState.items = [];
        if (catalogSearchInput) catalogSearchInput.value = '';
        if (searchInput) searchInput.value = '';
        if (mobileSearchInput) mobileSearchInput.value = '';
        if (btnCatalogSearchClear) btnCatalogSearchClear.style.display = 'none';
        if (btnClearSearch) btnClearSearch.style.display = 'none';
        if (btnMobileSearchClear) btnMobileSearchClear.style.display = 'none';
        renderCatalogFilters();
        if (catalogView) catalogView.scrollTop = 0;
        renderCatalogOverview();
      });
      catalogContent.appendChild(metaBar);

      if (items.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'catalog-empty';
        empty.innerHTML = '<p style="font-size:16px;color:#fff;font-weight:700;">Sin resultados</p><p>Prueba con otra categoría o búsqueda.</p>';
        catalogContent.appendChild(empty);
        return;
      }

      const grid = document.createElement('div');
      grid.className = 'catalog-grid';
      grid.id = 'catalogGrid';
      items.forEach((item, idx) => grid.appendChild(createCatalogCardElement(item, idx < 12)));
      catalogContent.appendChild(grid);
    } else {
      const grid = document.getElementById('catalogGrid');
      if (grid) {
        items.forEach(item => grid.appendChild(createCatalogCardElement(item)));
      }
      const oldMore = document.getElementById('catalogLoadMoreWrap');
      if (oldMore) oldMore.remove();
    }

    if (catalogSubtitle) {
      catalogSubtitle.textContent = `Mostrando ${catalogState.items.length.toLocaleString('es-PE')} de ${total.toLocaleString('es-PE')} en ${headingLabel}`;
    }

    if (hasMore) {
      const wrap = document.createElement('div');
      wrap.className = 'catalog-load-more-wrap';
      wrap.id = 'catalogLoadMoreWrap';
      wrap.innerHTML = `
        <button type="button" class="catalog-load-more-btn">Cargar más (${(total - catalogState.items.length).toLocaleString('es-PE')} restantes)</button>
      `;
      wrap.querySelector('button').addEventListener('click', e => {
        if (catalogState.loading) return;
        e.currentTarget.disabled = true;
        e.currentTarget.textContent = 'Cargando...';
        catalogState.page += 1;
        fetchAndRenderCatalogGrid(true);
      });
      catalogContent.appendChild(wrap);
    }
  }

  async function openCatalogView() {
    if (!catalogView || !catalogContent) return;
    if (!catalogState.overview) {
      catalogContent.innerHTML = '<div class="catalog-loading"><div class="spinner"></div><span>Cargando todas las categorías...</span></div>';
      if (catalogState.apiSupported) {
        try {
          const res = await fetch('/api/catalog-browse?mode=overview');
          if (res.status === 404 || res.status === 405) {
            catalogState.apiSupported = false;
          } else if (res.ok) {
            catalogState.overview = await res.json();
          }
        } catch (e) {
          catalogState.apiSupported = false;
        }
      }
      if (!catalogState.overview) {
        await ensureDailyEstrenosLoaded();
        catalogState.overview = buildLocalCatalogOverview();
      }
    }

    renderCatalogFilters();
    if (catalogState.tipo === 'all' && !catalogState.categoria && !catalogState.q.trim()) {
      renderCatalogOverview();
    } else {
      await fetchAndRenderCatalogGrid(false);
    }
  }

  // ============================================================
  // BÚSQUEDA UNIVERSAL (CATÁLOGO COMPLETO + TMDB API + SUGERENCIAS EN VIVO)
  // ============================================================
  let searchDebounceTimer     = null;
  let suggestionDebounceTimer = null;
  let activeSearchQueryId     = 0;
  let activeSuggestionSeq     = 0;
  let currentSuggestionItems  = [];
  let activeSuggestionIndex   = -1;
  let activeSearchAnchorEl    = null;
  let suggestionState         = { q: '', page: 1, hasMoreCatalog: false, hasMoreTmdb: false, loadingMore: false, seenIds: new Set(), seenKeys: new Set() };

  function setSearchAriaExpanded(expanded) {
    const val = expanded ? 'true' : 'false';
    if (searchInput) searchInput.setAttribute('aria-expanded', val);
    if (mobileSearchInput) mobileSearchInput.setAttribute('aria-expanded', val);
  }

  function positionSearchSuggestions() {
    if (!searchSuggestions || searchSuggestions.style.display === 'none') return;
    if (window.innerWidth <= 768) {
      const topNav = document.querySelector('.mobile-top-nav');
      const top = topNav ? Math.max(54, Math.round(topNav.getBoundingClientRect().bottom + 4)) : 60;
      searchSuggestions.style.top = `${top}px`;
      searchSuggestions.style.left = '8px';
      return;
    }
    const anchor = activeSearchAnchorEl || (searchInput ? searchInput.closest('.search-bar') : null);
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(344, window.innerWidth - 16);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    searchSuggestions.style.width = `${width}px`;
    searchSuggestions.style.left = `${Math.round(left)}px`;
    searchSuggestions.style.top = `${Math.round(rect.bottom + 8)}px`;
  }

  function hideSearchSuggestions() {
    clearTimeout(suggestionDebounceTimer);
    activeSuggestionSeq++;
    activeSuggestionIndex = -1;
    currentSuggestionItems = [];
    if (searchSuggestions) searchSuggestions.style.display = 'none';
    setSearchAriaExpanded(false);
  }

  function normalizeSuggestionKey(item) {
    const t = String(item.titulo || '').trim().toLowerCase();
    const kind = isLiveItem(item) ? 'live' : String(item.tipo || 'pelicula');
    return `${kind}::${t}`;
  }

  function getLocalSuggestionMatches(cleanQ) {
    const qLower = cleanQ.toLowerCase();
    const scored = [];
    const seenIds = new Set();
    const seenKeys = new Set();
    if (!window.CATALOG) return [];

    Object.keys(window.CATALOG).forEach(sec => {
      (window.CATALOG[sec] || []).forEach(raw => {
        if (!raw || !raw.id || seenIds.has(raw.id)) return;
        const item = normalizeFeedItem(raw) || raw;
        const live = isLiveItem(item);
        if (live && resolveLiveCandidateUrls(item).length === 0) return;
        const title = String(item.titulo || '').toLowerCase();
        const cat = String(item.categoria || '').toLowerCase();
        const desc = String(item.descripcion || '').toLowerCase();
        let score = 0;
        if (title === qLower) score = 100;
        else if (title.startsWith(qLower)) score = 80;
        else if (title.includes(qLower)) score = 60;
        else if (cat.includes(qLower)) score = 30;
        else if (desc.includes(qLower)) score = 20;
        if (!score) return;
        if (live) score += 12;
        const dedupKey = normalizeSuggestionKey(item);
        if (seenKeys.has(dedupKey)) return;
        seenIds.add(item.id);
        seenKeys.add(dedupKey);
        scored.push({ item, score });
      });
    });

    scored.sort((a, b) => b.score - a.score || (parseFloat(b.item.valoracion) || 0) - (parseFloat(a.item.valoracion) || 0));
    return scored.slice(0, 20).map(x => x.item);
  }

  function updateSuggestionHighlight() {
    if (!searchSuggestions) return;
    const rows = searchSuggestions.querySelectorAll('.search-suggestion-item');
    rows.forEach((row, idx) => {
      row.classList.toggle('is-active', idx === activeSuggestionIndex);
    });
    if (activeSuggestionIndex >= 0 && rows[activeSuggestionIndex]) {
      rows[activeSuggestionIndex].scrollIntoView({ block: 'nearest' });
    }
  }

  function openSuggestionItem(item) {
    if (!item) return;
    hideSearchSuggestions();
    if (searchInput) searchInput.blur();
    if (mobileSearchInput) mobileSearchInput.blur();
    openFullPlayer(item);
  }

  function toSmallPosterThumb(url) {
    if (!url) return SAFE_POSTER_FALLBACK_SVG;
    if (url.includes('image.tmdb.org/t/p/')) {
      return url.replace(/\/t\/p\/(original|w\d+)\//, '/t/p/w185/');
    }
    return url;
  }

  function buildSuggestionRowEl(item, idx) {
    const live = isLiveItem(item);
    const row = document.createElement('div');
    row.className = 'search-suggestion-item';
    row.setAttribute('role', 'option');
    row.dataset.idx = String(idx);

    const thumb = document.createElement('img');
    thumb.className = `search-suggestion-thumb${live ? ' is-live' : ''}`;
    thumb.src = toSmallPosterThumb(item.poster);
    thumb.alt = item.titulo || 'FilmTV';
    thumb.loading = 'eager';
    thumb.decoding = 'async';
    thumb.onerror = () => {
      if (item.poster && thumb.src !== item.poster) {
        thumb.src = item.poster;
        return;
      }
      thumb.onerror = null;
      thumb.src = SAFE_POSTER_FALLBACK_SVG;
    };

    const info = document.createElement('div');
    info.className = 'search-suggestion-info';

    const titleEl = document.createElement('div');
    titleEl.className = 'search-suggestion-title';
    titleEl.textContent = item.titulo || 'Sin título';

    const metaEl = document.createElement('div');
    metaEl.className = 'search-suggestion-meta';
    if (live) {
      const tag = document.createElement('span');
      tag.className = 'search-live-tag';
      tag.innerHTML = '<span class="search-live-dot"></span>EN VIVO';
      metaEl.appendChild(tag);
      const catSpan = document.createElement('span');
      catSpan.textContent = item.categoria || 'TV';
      metaEl.appendChild(catSpan);
    } else {
      const tipoLabel = item.tipo === 'serie' ? 'Serie' : (item.tipo === 'anime' ? 'Anime' : 'Película');
      const yr = item.año ? ` · ${item.año}` : '';
      const rt = item.valoracion ? ` · ★ ${item.valoracion}` : '';
      metaEl.textContent = `${tipoLabel}${yr}${rt}`;
    }

    info.appendChild(titleEl);
    info.appendChild(metaEl);

    const verBtn = document.createElement('button');
    verBtn.type = 'button';
    verBtn.className = 'search-suggestion-ver';
    verBtn.textContent = 'VER';
    verBtn.setAttribute('aria-label', `Ver ${item.titulo || ''}`);
    verBtn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      openSuggestionItem(item);
    });

    row.addEventListener('mousedown', e => {
      // Evitar perder el foco antes de ejecutar el click
      e.preventDefault();
    });
    row.addEventListener('click', () => openSuggestionItem(item));

    row.appendChild(thumb);
    row.appendChild(info);
    row.appendChild(verBtn);
    return row;
  }

  function updateSuggestionFooter(isLoadingRemote) {
    if (!searchSuggestions) return;
    const oldFooter = searchSuggestions.querySelector('.search-suggestions-footer');
    if (oldFooter) oldFooter.remove();

    const hasMore = suggestionState.hasMoreCatalog || suggestionState.hasMoreTmdb;
    if (isLoadingRemote || suggestionState.loadingMore) {
      const status = document.createElement('div');
      status.className = 'search-suggestions-footer';
      status.style.pointerEvents = 'none';
      status.style.opacity = '0.78';
      status.textContent = 'Cargando más resultados...';
      searchSuggestions.appendChild(status);
      return;
    }

    if (hasMore) {
      const footer = document.createElement('button');
      footer.type = 'button';
      footer.className = 'search-suggestions-footer';
      footer.textContent = 'Cargar más resultados';
      footer.addEventListener('mousedown', e => e.preventDefault());
      footer.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        loadMoreSearchSuggestions();
      });
      searchSuggestions.appendChild(footer);
    }
  }

  function renderSearchSuggestions(cleanQ, items, isLoadingRemote) {
    if (!searchSuggestions) return;
    if (!cleanQ) { hideSearchSuggestions(); return; }

    currentSuggestionItems = items.slice();
    activeSuggestionIndex = -1;
    searchSuggestions.innerHTML = '';
    searchSuggestions.scrollTop = 0;

    if (currentSuggestionItems.length === 0) {
      const box = document.createElement('div');
      box.className = isLoadingRemote ? 'search-suggestions-status' : 'search-suggestions-empty';
      box.textContent = isLoadingRemote
        ? `Buscando "${cleanQ}"...`
        : `No se encontraron resultados para "${cleanQ}"`;
      searchSuggestions.appendChild(box);
      searchSuggestions.style.display = 'block';
      setSearchAriaExpanded(true);
      positionSearchSuggestions();
      return;
    }

    currentSuggestionItems.forEach((item, idx) => {
      searchSuggestions.appendChild(buildSuggestionRowEl(item, idx));
    });
    updateSuggestionFooter(isLoadingRemote);

    searchSuggestions.style.display = 'block';
    setSearchAriaExpanded(true);
    positionSearchSuggestions();
  }

  function appendSearchSuggestions(newItems) {
    if (!searchSuggestions || !newItems.length) {
      updateSuggestionFooter(false);
      return;
    }
    const oldFooter = searchSuggestions.querySelector('.search-suggestions-footer');
    if (oldFooter) oldFooter.remove();

    const emptyBox = searchSuggestions.querySelector('.search-suggestions-status, .search-suggestions-empty');
    if (emptyBox) emptyBox.remove();

    newItems.forEach(item => {
      const idx = currentSuggestionItems.length;
      currentSuggestionItems.push(item);
      searchSuggestions.appendChild(buildSuggestionRowEl(item, idx));
    });
    updateSuggestionFooter(false);
  }

  async function querySuggestionRemotePage(cleanQ, pageNum) {
    const apiKey = window.TMDB_API_KEY || '04c35731a5ee918f014970082a0088b1';

    const localApiPromise = (location.protocol !== 'file:')
      ? fetch(`/api/catalog-browse?q=${encodeURIComponent(cleanQ)}&page=${pageNum}&limit=20`)
          .then(r => (r.ok ? r.json() : { items: [], hasMore: false }))
          .then(d => ({ items: Array.isArray(d.items) ? d.items : [], hasMore: Boolean(d.hasMore) }))
          .catch(() => ({ items: [], hasMore: false }))
      : Promise.resolve({ items: [], hasMore: false });

    const tmdbPromise = fetch(`https://api.themoviedb.org/3/search/multi?api_key=${apiKey}&language=es-MX&query=${encodeURIComponent(cleanQ)}&page=${pageNum}&include_adult=false`)
      .then(r => (r.ok ? r.json() : { results: [], total_pages: 0 }))
      .then(d => ({
        items: (d.results || [])
          .filter(r => (r.media_type === 'movie' || r.media_type === 'tv') && (r.title || r.name) && r.poster_path)
          .map(r => {
            const isTv = r.media_type === 'tv';
            const tmdbId = String(r.id);
            const dateStr = r.release_date || r.first_air_date || '';
            return {
              id: isTv ? `serie-${tmdbId}` : `movie-${tmdbId}`,
              tmdbId,
              tipo: isTv ? 'serie' : 'pelicula',
              seccion: isTv ? 'series' : 'peliculas',
              titulo: r.title || r.name,
              descripcion: r.overview || `Ver ${r.title || r.name} en FilmTV.`,
              categoria: isTv ? 'Serie' : 'Película',
              año: dateStr ? dateStr.slice(0, 4) : '2026',
              valoracion: r.vote_average ? Number(r.vote_average).toFixed(1) : '7.5',
              poster: `https://image.tmdb.org/t/p/w342${r.poster_path}`
            };
          }),
        hasMore: pageNum < Math.min(5, Number(d.total_pages) || 0)
      }))
      .catch(() => ({ items: [], hasMore: false }));

    return Promise.all([localApiPromise, tmdbPromise]);
  }

  function dedupFreshSuggestions(rawList) {
    const out = [];
    (rawList || []).forEach(raw => {
      const item = normalizeFeedItem(raw) || raw;
      if (!item || !item.id || suggestionState.seenIds.has(item.id)) return;
      if (isLiveItem(item) && resolveLiveCandidateUrls(item).length === 0) return;
      const key = normalizeSuggestionKey(item);
      if (suggestionState.seenKeys.has(key)) return;
      suggestionState.seenIds.add(item.id);
      suggestionState.seenKeys.add(key);
      out.push(item);
    });
    return out;
  }

  async function loadMoreSearchSuggestions() {
    if (suggestionState.loadingMore) return;
    if (!suggestionState.hasMoreCatalog && !suggestionState.hasMoreTmdb) return;
    const seq = activeSuggestionSeq;
    const cleanQ = suggestionState.q;
    if (!cleanQ) return;

    suggestionState.loadingMore = true;
    const nextPage = suggestionState.page + 1;
    updateSuggestionFooter(true);

    const [catRes, tmdbRes] = await querySuggestionRemotePage(cleanQ, nextPage);
    if (seq !== activeSuggestionSeq) return;

    suggestionState.page = nextPage;
    suggestionState.hasMoreCatalog = catRes.hasMore;
    suggestionState.hasMoreTmdb = tmdbRes.hasMore;
    suggestionState.loadingMore = false;

    const fresh = dedupFreshSuggestions([...catRes.items, ...tmdbRes.items]);
    appendSearchSuggestions(fresh);
  }

  function fetchSearchSuggestions(rawQuery) {
    const cleanQ = String(rawQuery || '').trim();
    clearTimeout(suggestionDebounceTimer);
    if (!cleanQ) {
      hideSearchSuggestions();
      return;
    }

    const seq = ++activeSuggestionSeq;
    suggestionState = {
      q: cleanQ,
      page: 1,
      hasMoreCatalog: false,
      hasMoreTmdb: false,
      loadingMore: false,
      seenIds: new Set(),
      seenKeys: new Set()
    };

    const localItems = dedupFreshSuggestions(getLocalSuggestionMatches(cleanQ));
    const shouldFetchRemote = cleanQ.length >= 2;
    renderSearchSuggestions(cleanQ, localItems, shouldFetchRemote);

    if (!shouldFetchRemote) return;

    suggestionDebounceTimer = setTimeout(async () => {
      if (seq !== activeSuggestionSeq) return;
      const [catRes, tmdbRes] = await querySuggestionRemotePage(cleanQ, 1);
      if (seq !== activeSuggestionSeq) return;

      suggestionState.hasMoreCatalog = catRes.hasMore;
      suggestionState.hasMoreTmdb = tmdbRes.hasMore;

      const fresh = dedupFreshSuggestions([...catRes.items, ...tmdbRes.items]);
      if (localItems.length === 0 && fresh.length === 0) {
        renderSearchSuggestions(cleanQ, [], false);
      } else {
        appendSearchSuggestions(fresh);
      }
    }, 200);
  }

  function setupSearch() {
    function handleSearchInput(q, anchorEl) {
      if (anchorEl) activeSearchAnchorEl = anchorEl;
      const hasText = Boolean(q.trim());
      if (btnClearSearch) btnClearSearch.style.display = hasText ? 'flex' : 'none';
      if (btnMobileSearchClear) btnMobileSearchClear.style.display = hasText ? 'flex' : 'none';

      // Mostrar siempre sugerencias con foto + botón VER (incluso mientras se reproduce en pantalla completa)
      fetchSearchSuggestions(q);

      // Si el usuario está viendo algo en el reproductor grande, NO tocar ni reproducir nada en segundo plano
      if (document.body.classList.contains('full-player-active')) return;

      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => performGlobalSearch(q), 260);
    }

    function bindSearchKeydown(inputEl) {
      inputEl.addEventListener('keydown', e => {
        const isOpen = searchSuggestions && searchSuggestions.style.display !== 'none';
        if (e.key === 'ArrowDown' && isOpen && currentSuggestionItems.length) {
          e.preventDefault();
          activeSuggestionIndex = (activeSuggestionIndex + 1) % currentSuggestionItems.length;
          updateSuggestionHighlight();
        } else if (e.key === 'ArrowUp' && isOpen && currentSuggestionItems.length) {
          e.preventDefault();
          activeSuggestionIndex = activeSuggestionIndex <= 0 ? currentSuggestionItems.length - 1 : activeSuggestionIndex - 1;
          updateSuggestionHighlight();
        } else if (e.key === 'Enter') {
          e.preventDefault();
          if (isOpen && activeSuggestionIndex >= 0 && currentSuggestionItems[activeSuggestionIndex]) {
            openSuggestionItem(currentSuggestionItems[activeSuggestionIndex]);
            return;
          }
          const q = inputEl.value.trim();
          // Mientras se reproduce algo, mantener las sugerencias ahí mismo sin sacar al usuario a "Para ti"
          if (document.body.classList.contains('full-player-active')) {
            if (q && !isOpen) fetchSearchSuggestions(q);
            else if (isOpen && (suggestionState.hasMoreCatalog || suggestionState.hasMoreTmdb)) loadMoreSearchSuggestions();
            return;
          }
          hideSearchSuggestions();
          performGlobalSearch(q);
        }
      });
    }

    if (searchInput) {
      const desktopAnchor = searchInput.closest('.search-bar');
      searchInput.addEventListener('input', () => {
        const q = searchInput.value;
        if (mobileSearchInput && mobileSearchInput.value !== q) mobileSearchInput.value = q;
        handleSearchInput(q, desktopAnchor);
      });
      searchInput.addEventListener('focus', () => {
        activeSearchAnchorEl = desktopAnchor;
        if (searchInput.value.trim()) fetchSearchSuggestions(searchInput.value);
      });
      bindSearchKeydown(searchInput);
    }

    if (mobileSearchInput) {
      mobileSearchInput.addEventListener('input', () => {
        const q = mobileSearchInput.value;
        if (searchInput && searchInput.value !== q) searchInput.value = q;
        handleSearchInput(q, mobileNavSearch);
      });
      mobileSearchInput.addEventListener('focus', () => {
        activeSearchAnchorEl = mobileNavSearch;
        if (mobileSearchInput.value.trim()) fetchSearchSuggestions(mobileSearchInput.value);
      });
      bindSearchKeydown(mobileSearchInput);
    }

    document.addEventListener('mousedown', e => {
      if (!searchSuggestions || searchSuggestions.style.display === 'none') return;
      if (e.target.closest('#searchSuggestions, .search-bar, .mobile-nav-search')) return;
      hideSearchSuggestions();
    });
    window.addEventListener('resize', positionSearchSuggestions);
    window.addEventListener('scroll', positionSearchSuggestions, { passive: true });
    if (searchSuggestions) {
      searchSuggestions.addEventListener('scroll', () => {
        if (searchSuggestions.scrollTop + searchSuggestions.clientHeight >= searchSuggestions.scrollHeight - 70) {
          loadMoreSearchSuggestions();
        }
      }, { passive: true });
    }

    function clearAllSearch() {
      clearTimeout(searchDebounceTimer);
      hideSearchSuggestions();
      if (searchInput) searchInput.value = '';
      if (mobileSearchInput) mobileSearchInput.value = '';
      if (btnClearSearch) btnClearSearch.style.display = 'none';
      if (btnMobileSearchClear) btnMobileSearchClear.style.display = 'none';
      // Mientras se reproduce algo en el reproductor grande, limpiar el input sin reiniciar el feed trasero
      if (document.body.classList.contains('full-player-active')) return;
      switchSection(currentSection);
    }

    if (btnClearSearch) {
      btnClearSearch.addEventListener('click', clearAllSearch);
    }

    if (btnMobileSearchClear) {
      btnMobileSearchClear.addEventListener('click', () => {
        clearAllSearch();
        if (mobileSearchInput) mobileSearchInput.focus();
      });
    }

    function openMobileSearch() {
      if (mobileNavDefault) mobileNavDefault.style.display = 'none';
      if (mobileNavSearch) mobileNavSearch.style.display = 'flex';
      if (mobileSearchInput) {
        if (searchInput && searchInput.value) {
          mobileSearchInput.value = searchInput.value;
          if (btnMobileSearchClear) btnMobileSearchClear.style.display = 'flex';
        }
        setTimeout(() => mobileSearchInput.focus(), 60);
      }
    }

    function closeMobileSearch() {
      if (mobileNavSearch) mobileNavSearch.style.display = 'none';
      if (mobileNavDefault) mobileNavDefault.style.display = 'flex';
      const hadQuery = (mobileSearchInput && mobileSearchInput.value.trim()) || (searchInput && searchInput.value.trim());
      if (hadQuery) {
        clearAllSearch();
      }
    }

    if (btnMobileSearch) {
      btnMobileSearch.addEventListener('click', openMobileSearch);
    }

    if (btnMobileSearchBack) {
      btnMobileSearchBack.addEventListener('click', closeMobileSearch);
    }

    if (btnMobileSearchCancel) {
      btnMobileSearchCancel.addEventListener('click', closeMobileSearch);
    }
  }

  function performGlobalSearch(query) {
    const cleanQ = query.trim();
    if (currentSection === 'catalogo') {
      catalogState.q = cleanQ;
      if (catalogSearchInput && catalogSearchInput.value !== query) catalogSearchInput.value = query;
      if (btnCatalogSearchClear) btnCatalogSearchClear.style.display = cleanQ ? 'block' : 'none';
      catalogState.page = 1;
      catalogState.items = [];
      if (catalogState.tipo === 'all' && !catalogState.categoria && !cleanQ) renderCatalogOverview();
      else fetchAndRenderCatalogGrid(false);
      return;
    }

    const currentQueryId = ++activeSearchQueryId;

    if (!cleanQ) { switchSection(currentSection); return; }

    const qLower = cleanQ.toLowerCase();
    const localMatches = [];
    const seenIds = new Set();

    // Búsqueda en todas las categorías locales
    if (window.CATALOG) {
      Object.keys(window.CATALOG).forEach(sec => {
        (window.CATALOG[sec] || []).forEach(item => {
          if (!seenIds.has(item.id)) {
            if (isLiveItem(item) && resolveLiveCandidateUrls(item).length === 0) return;
            const titleMatch = item.titulo      && item.titulo.toLowerCase().includes(qLower);
            const catMatch   = item.categoria   && item.categoria.toLowerCase().includes(qLower);
            const descMatch  = item.descripcion && item.descripcion.toLowerCase().includes(qLower);
            if (titleMatch || catMatch || descMatch) {
              seenIds.add(item.id);
              localMatches.push(normalizeFeedItem(item) || item);
            }
          }
        });
      });
    }

    if (localMatches.length > 0) {
      activeFeedIds = new Set(localMatches.map(it => it.id));
      currentFeed = [...localMatches];
      feedContainer.scrollTop = 0;
      currentActiveIndex = 0;
      renderFeed(currentFeed);
      setupScrollObserver();
      updateFloatingArrowsState();
      mountActiveMedia(0);
      loadCommentsForMovie(currentFeed[0].id);
    }

    // Consulta en TMDB API
    if (cleanQ.length >= 2) {
      const apiKey    = window.TMDB_API_KEY || '04c35731a5ee918f014970082a0088b1';
      const searchUrl = `https://api.themoviedb.org/3/search/multi?api_key=${apiKey}&language=es-MX&query=${encodeURIComponent(cleanQ)}&page=1&include_adult=false`;

      fetch(searchUrl)
        .then(res => res.json())
        .then(async data => {
          if (currentQueryId !== activeSearchQueryId) return;

          const tmdbResults = (data.results || [])
            .filter(r => (r.media_type === 'movie' || r.media_type === 'tv') && (r.title || r.name))
            .slice(0, 10);

          const mappedTmdbItems = await Promise.all(tmdbResults.map(async r => {
            const isTv       = r.media_type === 'tv';
            const tmdbId     = String(r.id);
            const internalId = isTv ? `serie-${tmdbId}` : `movie-${tmdbId}`;

            let trailerKey = null;
            try {
              const vRes = await fetch(`https://api.themoviedb.org/3/${r.media_type}/${tmdbId}/videos?api_key=${apiKey}&language=es-MX`);
              const vData = await vRes.json();
              trailerKey  = ((vData.results || []).find(v => v.site === 'YouTube' && (v.type === 'Trailer' || v.type === 'Teaser')) || {}).key;
              if (!trailerKey) {
                const vResEn  = await fetch(`https://api.themoviedb.org/3/${r.media_type}/${tmdbId}/videos?api_key=${apiKey}&language=en-US`);
                const vDataEn = await vResEn.json();
                trailerKey    = ((vDataEn.results || []).find(v => v.site === 'YouTube' && (v.type === 'Trailer' || v.type === 'Teaser')) || {}).key;
              }
            } catch (e) {}

            return {
              id:          internalId,
              tmdbId:      tmdbId,
              seccion:     isTv ? 'series' : 'peliculas',
              tipo:        isTv ? 'serie'  : 'pelicula',
              titulo:      r.title || r.name,
              descripcion: r.overview || 'Sinopsis en proceso de actualización.',
              categoria:   isTv ? 'Serie' : 'Película',
              año:         (r.release_date || r.first_air_date || '2026').slice(0, 4),
              valoracion:  r.vote_average ? r.vote_average.toFixed(1) : '7.5',
              poster:      r.poster_path
                             ? `https://image.tmdb.org/t/p/w500${r.poster_path}`
                             : 'https://image.tmdb.org/t/p/w500/3AxfnEViGaVspgifEag5au5bVJc.jpg',
              trailerKey:  trailerKey || '',
              urlDestino:  `https://filtv.bytelog.lat/${isTv ? 'serie' : 'pelicula'}/${tmdbId}`,
              btnTexto:    isTv ? 'Ver Serie Completa' : 'Ver Película Completa',
              likesCount: 0, savesCount: 0, sharesCount: 0
            };
          }));

          if (currentQueryId !== activeSearchQueryId) return;

          const newTmdbItems = mappedTmdbItems.filter(tmdbItem => !seenIds.has(tmdbItem.id));
          newTmdbItems.forEach(tmdbItem => seenIds.add(tmdbItem.id));

          if (localMatches.length > 0) {
            // Mantener montado el reproductor local activo (p. ej. canales en vivo) sin destruir ni reiniciar el video
            if (newTmdbItems.length > 0) {
              appendItemsToDom(newTmdbItems);
            }
            return;
          }

          activeFeedIds = new Set(newTmdbItems.map(it => it.id));
          currentFeed = [...newTmdbItems];
          feedContainer.scrollTop = 0;
          currentActiveIndex = 0;

          if (currentFeed.length === 0) {
            feedContainer.innerHTML = `
              <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;color:#888;text-align:center;padding:20px;">
                <svg viewBox="0 0 24 24" width="48" height="48" fill="none" stroke="#666" stroke-width="1.8" style="margin-bottom:16px;">
                  <circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line>
                </svg>
                <p style="font-size:18px;color:#fff;font-weight:700;margin-bottom:8px;">Sin resultados para "${escapeHTML(cleanQ)}"</p>
                <p style="font-size:13px;color:#888;margin-bottom:18px;">Intenta con otro título de película, serie, anime o canal.</p>
                <button id="btnEmptySearchBack" style="background:linear-gradient(135deg,#ffd700 0%,#ffa500 100%);color:#000;border:none;padding:10px 22px;border-radius:8px;font-weight:800;cursor:pointer;">Volver a Para ti</button>
              </div>`;
            const btnBack = document.getElementById('btnEmptySearchBack');
            if (btnBack) {
              btnBack.addEventListener('click', () => {
                if (searchInput) searchInput.value = '';
                if (mobileSearchInput) mobileSearchInput.value = '';
                if (btnClearSearch) btnClearSearch.style.display = 'none';
                if (btnMobileSearchClear) btnMobileSearchClear.style.display = 'none';
                if (mobileNavSearch) mobileNavSearch.style.display = 'none';
                if (mobileNavDefault) mobileNavDefault.style.display = 'flex';
                switchSection('para_ti');
              });
            }
            return;
          }

          renderFeed(currentFeed);
          setupScrollObserver();
          updateFloatingArrowsState();
          mountActiveMedia(0);
          loadCommentsForMovie(currentFeed[0].id);
        })
        .catch(err => console.error('Error TMDB:', err));
    }
  }

  // ============================================================
  // UTILIDADES
  // ============================================================
  function showToast(message) {
    toastMsg.textContent = message;
    toastNotice.classList.add('show');
    setTimeout(() => toastNotice.classList.remove('show'), 2800);
  }

  function formatTimeAgo(isoString) {
    if (!isoString) return 'Hace un momento';
    const seconds = Math.floor((new Date() - new Date(isoString)) / 1000);
    if (seconds < 60)   return 'Hace un momento';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60)   return `Hace ${minutes} min`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24)     return `Hace ${hours} h`;
    const days = Math.floor(hours / 24);
    if (days < 30)      return `Hace ${days} d`;
    return 'Hace un tiempo';
  }

  function escapeHTML(str) {
    if (!str) return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  document.addEventListener('DOMContentLoaded', initApp);
})();
