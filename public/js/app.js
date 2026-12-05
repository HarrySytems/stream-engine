/**
 * FilmTV TikTok Clone - Main Application Logic v2.6.0
 * Correcciones definitivas:
 * 1. Cero audio fantasma: Al cambiar de video o scroll, todos los demás reproductores
 *    se silencian y destruyen de inmediato (iframe.src = 'about:blank') evitando reproducción en segundo plano.
 * 2. Persistencia real de sonido: Al activar sonido, TODAS las secciones y videos posteriores
 *    suenan automáticamente sin tener que presionar el botón de nuevo (reintentos inteligentes y detección de playerState).
 * 3. Cambio de sección instantáneo y fluido sin congelamientos.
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

  // Cola de timers para desmutear de forma fiable y segura
  let activeUnmuteTimers = [];

  // Configuración HLS de alto rendimiento y ultra-baja latencia para arranque instantáneo de canales en vivo
  const HLS_FAST_CONFIG = {
    enableWorker: true,
    lowLatencyMode: true,
    backBufferLength: 10,
    maxBufferLength: 6,
    maxMaxBufferLength: 10,
    liveSyncDurationCount: 2,
    liveMaxLatencyDurationCount: 4,
    maxBufferSize: 12 * 1024 * 1024,
    maxBufferHole: 0.5,
    highBufferWatchdogPeriod: 1,
    startFragPrefetch: true,
    progressive: true,
    capLevelToPlayerSize: true,
    fragLoadingTimeOut: 12000,
    manifestLoadingTimeOut: 10000,
    levelLoadingTimeOut: 10000
  };

  function clearAllUnmuteTimers() {
    activeUnmuteTimers.forEach(t => clearTimeout(t));
    activeUnmuteTimers = [];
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

  const userLikes = new Set(JSON.parse(localStorage.getItem('filmtv_likes') || '[]'));

  // Memoria de sesión para evitar repetir videos en el feed
  const watchedSessionKey = 'filmtv_watched_session';
  let watchedIds = new Set(JSON.parse(sessionStorage.getItem(watchedSessionKey) || '[]'));

  function markAsWatched(id) {
    if (!id) return;
    watchedIds.add(id);
    if (watchedIds.size > 100) {
      const firstVal = watchedIds.values().next().value;
      watchedIds.delete(firstVal);
    }
    try { sessionStorage.setItem(watchedSessionKey, JSON.stringify([...watchedIds])); } catch (e) {}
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
  // GENERADOR INTELIGENTE DE FEED POR SECCIÓN
  // ============================================================
  function buildSmartFeed(sectionKey) {
    const items = (window.CATALOG && window.CATALOG[sectionKey]) ? window.CATALOG[sectionKey] : [];
    if (!items.length) return [];

    function separateUnseenAndSeen(list) {
      const unseen = [], seen = [];
      list.forEach(item => (watchedIds.has(item.id) ? seen : unseen).push(item));
      return [...fisherYatesShuffle(unseen), ...fisherYatesShuffle(seen)];
    }

    if (sectionKey === 'para_ti') {
      const recordedOnly = items.filter(
        item => item.tipo !== 'canal' && !item.streamUrl &&
                item.seccion !== 'tdt' && item.seccion !== 'free' && item.seccion !== 'tvcable'
      );
      return separateUnseenAndSeen(recordedOnly);
    }
    if (sectionKey === 'peliculas') {
      const estrenos = items.filter(item => item.año === '2026' || item.año === '2025');
      const resto    = items.filter(item => !estrenos.includes(item));
      return [...separateUnseenAndSeen(estrenos), ...separateUnseenAndSeen(resto)];
    }
    return separateUnseenAndSeen(items);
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

    switchSection('para_ti');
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
        if (currentActiveIndex >= currentFeed.length - 4) appendMoreReels();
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
    if (index >= currentFeed.length - 4) appendMoreReels();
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
      if (nextIndex >= currentFeed.length - 4) appendMoreReels();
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
      const tag = document.activeElement && document.activeElement.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (e.key === 'ArrowDown' || e.key === 'j' || e.key === 'PageDown') {
        e.preventDefault();
        if (currentActiveIndex >= currentFeed.length - 4) appendMoreReels();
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

  function switchSection(sectionKey) {
    currentSection = sectionKey;

    // 1. Detener y destruir de raíz todos los reproductores activos (cero audio residual)
    _stopAllMedia();
    currentMountedId = null;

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

    // 3. Generar feed con barajado dinámico
    currentFeed = buildSmartFeed(sectionKey);
    feedContainer.scrollTop = 0;
    currentActiveIndex = 0;

    // 4. Renderizar feed y reiniciar observador
    renderFeed(currentFeed);
    setupScrollObserver();
    updateFloatingArrowsState();

    // 5. Montar de inmediato el primer elemento
    if (currentFeed.length > 0) {
      mountActiveMedia(0);
      loadCommentsForMovie(currentFeed[0].id);
    }
  }

  // ============================================================
  // RENDERIZADO DEL FEED DE REELS
  // ============================================================
  function createReelElement(item, index) {
    const isLiked      = userLikes.has(item.id);
    const likesDisplay = isLiked ? 1 : 0;
    const isLive       = item.tipo === 'canal';
    const hasTrailer   = Boolean(item.trailerKey);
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

          ${(!hasTrailer && !isLive) ? `
          <div class="no-trailer-badge">
            <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="#ffcc00" stroke-width="2">
              <circle cx="12" cy="12" r="10"></circle>
              <line x1="4.93" y1="4.93" x2="19.07" y2="19.07"></line>
            </svg>
            <span>Tráiler no disponible</span>
            <small>Presiona el botón de abajo para ver la película completa</small>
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
              <span class="badge-tag">${item.categoria}</span>
              <span class="badge-tag">${item.año}</span>
              <span class="badge-tag rating">★ ${item.valoracion}</span>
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

        <!-- Barra lateral de acciones: Solo Likes y Comentarios (Sin botón de compartir) -->
        <div class="action-bar">
          <div class="action-btn-item">
            <button class="action-circle-btn btn-like ${isLiked ? 'liked' : ''}" data-id="${item.id}" aria-label="Me gusta">
              <svg viewBox="0 0 24 24"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
            </button>
            <span class="action-count count-likes">${likesDisplay}</span>
          </div>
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

    // Like
    const likeBtn = reel.querySelector('.btn-like');
    if (likeBtn) {
      likeBtn.addEventListener('click', () => {
        const movieId   = likeBtn.dataset.id;
        const countSpan = likeBtn.closest('.action-btn-item').querySelector('.count-likes');
        if (userLikes.has(movieId)) {
          userLikes.delete(movieId);
          likeBtn.classList.remove('liked');
          countSpan.textContent = '0';
        } else {
          userLikes.add(movieId);
          likeBtn.classList.add('liked');
          countSpan.textContent = '1';
        }
        localStorage.setItem('filmtv_likes', JSON.stringify([...userLikes]));
      });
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

  // Carga infinita
  function appendMoreReels() {
    if (isAppending) return;
    if (searchInput && searchInput.value.trim()) return;
    isAppending = true;

    let baseItems = [];
    if (currentSection === 'para_ti') {
      baseItems = (window.CATALOG['para_ti'] || []).filter(
        item => item.tipo !== 'canal' && !item.streamUrl &&
                item.seccion !== 'tdt' && item.seccion !== 'free' && item.seccion !== 'tvcable'
      );
    } else if (window.CATALOG && window.CATALOG[currentSection]) {
      baseItems = window.CATALOG[currentSection];
    }

    if (!baseItems.length) { isAppending = false; return; }

    const freshBatch = fisherYatesShuffle(baseItems);
    const startIndex = currentFeed.length;

    freshBatch.forEach((item, offset) => {
      const newIndex = startIndex + offset;
      currentFeed.push(item);
      const reelEl = createReelElement(item, newIndex);
      feedContainer.appendChild(reelEl);
      if (feedObserver) feedObserver.observe(reelEl);
    });

    updateFloatingArrowsState();
    setTimeout(() => { isAppending = false; }, 120);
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
          _muteOtherContainers(index);

          if (currentActiveIndex >= currentFeed.length - 4) appendMoreReels();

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

    // 2. Si ya está montado exactamente este item, solo verificar reproducción y audio
    if (currentMountedId === item.id) {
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
    markAsWatched(item.id);

    const reel = document.getElementById(`reel-${index}`);
    if (reel) reel.dataset.paused = 'false';
    const playIndicator = document.getElementById(`play-indicator-${index}`);
    if (playIndicator) playIndicator.classList.remove('show');

    // Destruir HLS previo
    if (currentHlsInstance) {
      try { currentHlsInstance.destroy(); } catch (e) {}
      currentHlsInstance = null;
    }

    // ── CANAL EN VIVO (HLS / HTML5) ──
    if (item.streamUrl) {
      // Mantener el póster limpio debajo mientras el canal en vivo conecta (evita pantalla negra abrupta)
      if (!container.querySelector('.video-poster-fallback')) {
        container.appendChild(createPosterImgElement(item, true));
      }
      container.querySelectorAll('iframe, video, .live-connecting-pill').forEach(el => el.remove());

      const connectingPill = document.createElement('div');
      connectingPill.className = 'live-connecting-pill';
      connectingPill.innerHTML = '<span class="live-connecting-dot"></span><span>Conectando señal...</span>';
      container.appendChild(connectingPill);

      const video = document.createElement('video');
      video.playsInline = true;
      video.autoplay    = true;
      video.muted       = isGlobalMuted;
      video.volume      = 1.0;
      video.loop        = true;
      video.className   = 'video-stream-el';
      container.appendChild(video);

      const markVideoReady = () => {
        video.classList.add('is-ready');
        if (connectingPill.parentNode) connectingPill.remove();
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

      if (window.Hls && Hls.isSupported() && item.streamUrl.includes('.m3u8')) {
        currentHlsInstance = new Hls(HLS_FAST_CONFIG);
        currentHlsInstance.loadSource(item.streamUrl);
        currentHlsInstance.attachMedia(video);
        currentHlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
          const playPromise = video.play();
          if (playPromise !== undefined) {
            playPromise.catch(() => {
              video.muted = true;
              video.play().catch(() => {});
            });
          }
        });
        currentHlsInstance.on(Hls.Events.ERROR, (_, data) => {
          if (data.fatal) {
            switch (data.type) {
              case Hls.ErrorTypes.NETWORK_ERROR:
                console.warn('[HLS Feed] Network error, reloading...', data.details);
                currentHlsInstance.startLoad();
                break;
              case Hls.ErrorTypes.MEDIA_ERROR:
                console.warn('[HLS Feed] Media error, recovering...', data.details);
                currentHlsInstance.recoverMediaError();
                break;
              default:
                console.error('[HLS Feed] Fatal error, destroying instance:', data.details);
                if (connectingPill.parentNode) connectingPill.remove();
                try { currentHlsInstance.destroy(); } catch (e) {}
                break;
            }
          }
        });
      } else {
        video.src = item.streamUrl;
        const playPromise = video.play();
        if (playPromise !== undefined) {
          playPromise.catch(() => {
            video.muted = true;
            video.play().catch(() => {});
          });
        }
      }
      return;
    }

    // ── TRÁILER DE YOUTUBE ──
    if (item.trailerKey) {
      const existingIframe = container.querySelector('iframe');
      if (existingIframe) {
        _sendIframeAudioCommand(existingIframe, isGlobalMuted);
        if (reel) { reel.dataset.paused = 'false'; reel.dataset.playing = 'true'; }
        return;
      }

      const originParam = (window.location.origin && window.location.origin !== 'null')
        ? window.location.origin
        : 'https://filtv.bytelog.lat';

      const iframe = document.createElement('iframe');
      // mute=1 en el src garantiza autoplay sin bloqueos de Chrome
      iframe.src = `https://www.youtube.com/embed/${item.trailerKey}?autoplay=1&mute=1&controls=0&playsinline=1&rel=0&modestbranding=1&disablekb=1&iv_load_policy=3&enablejsapi=1&fs=0&loop=1&playlist=${item.trailerKey}&origin=${encodeURIComponent(originParam)}`;
      iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
      iframe.setAttribute('allow', 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share');
      iframe.setAttribute('allowfullscreen', 'true');
      iframe.id = `iframe-player-${index}`;

      // Mantener póster debajo mientras carga
      if (!container.querySelector('.video-poster-fallback') && item.poster) {
        container.appendChild(createPosterImgElement(item, true));
      }

      container.querySelectorAll('video').forEach(v => v.remove());
      container.appendChild(iframe);

      if (reel) {
        reel.dataset.paused   = 'false';
        reel.dataset.playing  = 'true';
        reel.dataset.unmuted  = isGlobalMuted ? 'false' : 'true';
      }

      // Si el audio está activado globalmente, ejecutar desmuteo persistente en cascada
      if (!isGlobalMuted) {
        const capturedItemId = item.id;
        const triggerUnmute = () => {
          if (currentMountedId !== capturedItemId) return;
          _sendIframeAudioCommand(iframe, false);
        };

        iframe.onload = triggerUnmute;

        // Reintentos automáticos a diferentes tiempos para garantizar que YouTube reciba el comando
        const delays = [200, 500, 900, 1400, 2000];
        delays.forEach(delay => {
          const t = setTimeout(triggerUnmute, delay);
          activeUnmuteTimers.push(t);
        });
      }
      return;
    }
  }

  function unmountMedia(index) {
    if (index === currentActiveIndex) return;

    const container = document.getElementById(`player-container-${index}`);
    if (!container) return;

    const item = currentFeed[index];
    if (item && currentMountedId === item.id) currentMountedId = null;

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

    // Restaurar póster limpio
    if (item && !container.querySelector('.video-poster-fallback')) {
      container.appendChild(createPosterImgElement(item, true));
    }
  }

  // Listener global de mensajes de YouTube (sincronización de estado y desmuteo reactivo)
  window.addEventListener('message', e => {
    try {
      const data = typeof e.data === 'string' ? JSON.parse(e.data) : e.data;
      if (!data) return;

      if (data.event === 'onError') {
        const targetContainer = document.getElementById(`player-container-${currentActiveIndex}`);
        const currentItem     = currentFeed[currentActiveIndex];
        if (targetContainer && currentItem) {
          targetContainer.innerHTML = '';
          const wrap = document.createElement('div');
          wrap.className = 'video-error-fallback';
          wrap.appendChild(createPosterImgElement(currentItem, true));
          const badge = document.createElement('div');
          badge.className = 'video-error-badge';
          badge.innerHTML = '<span>Tráiler en proceso de actualización</span>';
          wrap.appendChild(badge);
          targetContainer.appendChild(wrap);
        }
      }

      // Cuando YouTube notifica que está listo o reproduciendo, aplicar desmuteo si corresponde
      if (data.event === 'onReady' || data.event === 'initialDelivery') {
        if (!isGlobalMuted) {
          const activeContainer = document.getElementById(`player-container-${currentActiveIndex}`);
          if (activeContainer) {
            const activeIframe = activeContainer.querySelector('iframe');
            if (activeIframe) _sendIframeAudioCommand(activeIframe, false);
          }
        }
      }

      if (data.info && typeof data.info.playerState !== 'undefined') {
        const state = data.info.playerState;
        const currentReel = document.getElementById(`reel-${currentActiveIndex}`);
        const playIndicator = document.getElementById(`play-indicator-${currentActiveIndex}`);
        if (currentReel) {
          if (state === 1) { // Reproduciendo
            currentReel.dataset.paused = 'false';
            if (playIndicator) playIndicator.classList.remove('show');
            // Si debe sonar y aún no tiene volumen, asegurar desmuteo
            if (!isGlobalMuted) {
              const activeContainer = document.getElementById(`player-container-${currentActiveIndex}`);
              if (activeContainer) {
                const activeIframe = activeContainer.querySelector('iframe');
                if (activeIframe) _sendIframeAudioCommand(activeIframe, false);
              }
            }
          } else if (state === 2) { // Pausado
            currentReel.dataset.paused = 'true';
          }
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
    if (item.streamUrl) {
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
      const iframe = container.querySelector('iframe');
      if (!iframe) { mountActiveMedia(index); return; }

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
    const names = { peliculas:'Películas', series:'Series', anime:'Anime', tdt:'TDT', free:'FREE', tvcable:'TV Cable' };
    return names[sec] || 'Para ti';
  }

  function setupCinemaPlayerEvents() {
    if (btnBackToFeed) btnBackToFeed.addEventListener('click', closeFullPlayer);
    window.addEventListener('keydown', e => {
      if (e.key === 'Escape' && document.body.classList.contains('full-player-active')) closeFullPlayer();
    });
  }

  function openFullPlayer(item) {
    if (!item) return;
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

    const isLive   = item.tipo === 'canal' || Boolean(item.streamUrl);
    const catPill  = isLive ? 'Canal en Vivo' : (item.tipo === 'serie' ? 'Serie' : (item.tipo === 'anime' ? 'Anime' : 'Película'));

    if (fullPlayerCategoryPill) fullPlayerCategoryPill.textContent = catPill;
    if (fullPlayerHeaderTitle)  fullPlayerHeaderTitle.textContent  = item.titulo;
    if (fullPlayerTitle)        fullPlayerTitle.textContent        = item.titulo;
    if (fullPlayerYear)         fullPlayerYear.textContent         = item.año || '2026';
    if (fullPlayerGenre)        fullPlayerGenre.textContent        = item.categoria || 'Streaming';
    if (fullPlayerRating)       fullPlayerRating.textContent       = `★ ${item.valoracion || '8.5'}`;
    if (fullPlayerQuality)      fullPlayerQuality.textContent      = isLive ? 'Señal en Vivo HD' : '1080p Full HD';
    if (fullPlayerSynopsis)     fullPlayerSynopsis.textContent     = item.descripcion || 'Sinopsis no disponible.';

    if (btnShareFullMovie) {
      btnShareFullMovie.onclick = () => {
        const shareUrl = item.urlDestino || window.location.href;
        navigator.clipboard.writeText(shareUrl)
          .then(() => showToast('¡Enlace copiado!'))
          .catch(() => showToast(shareUrl));
      };
    }

    if (isLive) {
      if (fullPlayerServersContainer) fullPlayerServersContainer.style.display = 'none';
      mountCinemaLiveStream(item);
    } else {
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

    // Reanudar video del feed
    if (currentFeed && currentFeed[currentActiveIndex]) {
      mountActiveMedia(currentActiveIndex);
      loadCommentsForMovie(currentFeed[currentActiveIndex].id);
    }
  }

  // Exponer a nivel de ventana para depuración y accesibilidad
  window.openFullPlayer = openFullPlayer;
  window.closeFullPlayer = closeFullPlayer;

  function mountCinemaLiveStream(item) {
    if (!fullPlayerMediaHost) return;
    fullPlayerMediaHost.innerHTML = '';
    const streamUrl = item.streamUrl || item.urlDestino || '';

    if (streamUrl.includes('youtube.com') || streamUrl.includes('youtu.be')) {
      let ytId = '';
      const match = streamUrl.match(/^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|&v=|\/live\/)([^#&?]*).*/);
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

    video.addEventListener('playing', hideCinemaLoader);
    video.addEventListener('loadeddata', hideCinemaLoader);
    video.addEventListener('canplay', hideCinemaLoader);
    video.addEventListener('timeupdate', () => {
      if (video.currentTime > 0) hideCinemaLoader();
    });

    if (window.Hls && Hls.isSupported() && streamUrl.includes('.m3u8')) {
      currentCinemaHls = new Hls(HLS_FAST_CONFIG);
      currentCinemaHls.loadSource(streamUrl);
      currentCinemaHls.attachMedia(video);
      currentCinemaHls.on(Hls.Events.MANIFEST_PARSED, () => {
        const p = video.play();
        if (p !== undefined) {
          p.catch(() => {
            video.muted = true;
            video.play().catch(() => {});
          });
        }
      });
      currentCinemaHls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) {
          switch (data.type) {
            case Hls.ErrorTypes.NETWORK_ERROR:
              console.warn('[Cinema HLS] Network error, reloading...', data.details);
              currentCinemaHls.startLoad();
              break;
            case Hls.ErrorTypes.MEDIA_ERROR:
              console.warn('[Cinema HLS] Media error, recovering...', data.details);
              currentCinemaHls.recoverMediaError();
              break;
            default:
              console.error('[Cinema HLS] Fatal error, stopping:', data.details);
              hideCinemaLoader();
              try { currentCinemaHls.destroy(); } catch (e) {}
              break;
          }
        }
      });
    } else {
      video.src = streamUrl;
      const p = video.play();
      if (p !== undefined) {
        p.catch(() => {
          video.muted = true;
          video.play().catch(() => {});
        });
      }
    }
  }

  function mountCinemaMultiServer(item) {
    if (!fullPlayerServersList || !fullPlayerMediaHost) return;
    fullPlayerServersList.innerHTML = '';

    const tmdbId = item.tmdbId || (item.id ? item.id.replace(/^(movie-|serie-|anime-)/, '') : '');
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
  // BÚSQUEDA UNIVERSAL (CATÁLOGO COMPLETO + TMDB API)
  // ============================================================
  let searchDebounceTimer  = null;
  let activeSearchQueryId  = 0;

  function setupSearch() {
    function handleSearchInput(q) {
      if (btnClearSearch) btnClearSearch.style.display = q.trim() ? 'flex' : 'none';
      if (btnMobileSearchClear) btnMobileSearchClear.style.display = q.trim() ? 'flex' : 'none';
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => performGlobalSearch(q), 260);
    }

    if (searchInput) {
      searchInput.addEventListener('input', () => {
        const q = searchInput.value;
        if (mobileSearchInput && mobileSearchInput.value !== q) mobileSearchInput.value = q;
        handleSearchInput(q);
      });
    }

    if (mobileSearchInput) {
      mobileSearchInput.addEventListener('input', () => {
        const q = mobileSearchInput.value;
        if (searchInput && searchInput.value !== q) searchInput.value = q;
        handleSearchInput(q);
      });
    }

    function clearAllSearch() {
      clearTimeout(searchDebounceTimer);
      if (searchInput) searchInput.value = '';
      if (mobileSearchInput) mobileSearchInput.value = '';
      if (btnClearSearch) btnClearSearch.style.display = 'none';
      if (btnMobileSearchClear) btnMobileSearchClear.style.display = 'none';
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
    const currentQueryId = ++activeSearchQueryId;
    const cleanQ = query.trim();

    if (!cleanQ) { switchSection(currentSection); return; }

    const qLower = cleanQ.toLowerCase();
    const localMatches = [];
    const seenIds = new Set();

    // Búsqueda en todas las categorías locales
    if (window.CATALOG) {
      Object.keys(window.CATALOG).forEach(sec => {
        (window.CATALOG[sec] || []).forEach(item => {
          if (!seenIds.has(item.id)) {
            const titleMatch = item.titulo      && item.titulo.toLowerCase().includes(qLower);
            const catMatch   = item.categoria   && item.categoria.toLowerCase().includes(qLower);
            const descMatch  = item.descripcion && item.descripcion.toLowerCase().includes(qLower);
            if (titleMatch || catMatch || descMatch) {
              seenIds.add(item.id);
              localMatches.push(item);
            }
          }
        });
      });
    }

    if (localMatches.length > 0) {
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

          const combined = [...localMatches];
          mappedTmdbItems.forEach(tmdbItem => {
            if (!seenIds.has(tmdbItem.id)) {
              seenIds.add(tmdbItem.id);
              combined.push(tmdbItem);
            }
          });

          currentFeed = combined;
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
