/**
 * Dainik Bhaskar Superfast Speed News Player (दैनिक भास्कर स्पीड न्यूज़)
 * - Single persistent HTML5 <audio> engine (zero Web Speech female-voice hijacks!)
 * - Monotonic playbackToken prevents AbortError/race glitches during fast navigation
 * - Media Session API + synchronous ended chaining for background / screen-off playback
 * - Screen Wake Lock API keeps phone screen awake while playing or viewing clippings
 * - Dual seekable progress bar (current story + overall edition progress)
 * - Docked bottom ML Feedback bar (✕ / ✓ / ✓✓) + GitHub feedback.json Sync
 */

(function () {
  'use strict';

  // State
  let stories = [];
  let currentIndex = 0;
  let currentSpeed = 1.5;
  let isPlaying = false;
  let isSwitchingSource = false;
  let isZoomOpen = false;
  let playbackToken = 0;
  let awaitingPlayToken = 0;
  let retryTimer = null;
  let currentStoryRetried = false;
  let consecutiveErrors = 0;
  let wakeLock = null;
  let preloadedUrls = new Set();
  let lastPositionUpdateTs = 0;
  // Single continuous bulletin audio mode (zero src swaps => rock-solid screen-off playback!)
  let isBulletinMode = false;
  let bulletinUrl = '';
  let seekSuppressSyncUntil = 0;

  // DOM Elements
  const audioEl = document.getElementById('mainAudio');
  const newsCard = document.getElementById('newsCard');
  const currentDateEl = document.getElementById('currentDate');
  const categoryBadge = document.getElementById('categoryBadge');
  const depthBadge = document.getElementById('depthBadge');
  const storyCounter = document.getElementById('storyCounter');
  const newsHeadline = document.getElementById('newsHeadline');
  const clippingFrame = document.getElementById('clippingFrame');
  const clippingImg = document.getElementById('clippingImg');
  const voiceIndicator = document.getElementById('voiceIndicator');
  const voiceoverText = document.getElementById('voiceoverText');
  const keyPointsBox = document.getElementById('keyPointsBox');
  const pointsList = document.getElementById('pointsList');
  const takeawayBox = document.getElementById('takeawayBox');
  const takeawayText = document.getElementById('takeawayText');

  const storySeekTrack = document.getElementById('storySeekTrack');
  const storyProgressFill = document.getElementById('storyProgressFill');
  const editionProgressFill = document.getElementById('editionProgressFill');

  const bottomDock = document.getElementById('bottomDock');
  const playPauseBtn = document.getElementById('playPauseBtn');
  const playIcon = document.getElementById('playIcon');
  const pauseIcon = document.getElementById('pauseIcon');
  const prevBtn = document.getElementById('prevBtn');
  const nextBtn = document.getElementById('nextBtn');

  // Zoom Modal Elements
  const zoomModal = document.getElementById('zoomModal');
  const zoomHeadline = document.getElementById('zoomHeadline');
  const zoomViewport = document.getElementById('zoomViewport');
  const zoomModalImg = document.getElementById('zoomModalImg');
  const zoomInBtn = document.getElementById('zoomInBtn');
  const zoomOutBtn = document.getElementById('zoomOutBtn');
  const zoomResetBtn = document.getElementById('zoomResetBtn');
  const zoomCloseBtn = document.getElementById('zoomCloseBtn');

  // Playlist Drawer Elements
  const playlistToggleBtn = document.getElementById('playlistToggleBtn');
  const playlistDrawer = document.getElementById('playlistDrawer');
  const drawerBackdrop = document.getElementById('drawerBackdrop');
  const drawerCloseBtn = document.getElementById('drawerCloseBtn');
  const drawerList = document.getElementById('drawerList');
  const totalStoriesBadge = document.getElementById('totalStoriesBadge');

  // Speed Buttons
  const speedButtons = document.querySelectorAll('.speed-btn');

  // ML Feedback Elements
  const FB_STORAGE_KEY = 'bhaskar_ml_feedback_v1';
  const GH_PAT_KEY = 'bhaskar_gh_pat_v1';
  const feedbackSection = document.getElementById('feedbackSection');
  const syncFeedbackBtn = document.getElementById('syncFeedbackBtn');

  // Zoom Modal Pan & Pinch State
  let zoomScale = 1;
  let panX = 0;
  let panY = 0;
  let isDragging = false;
  let isPinching = false;
  let startX = 0;
  let startY = 0;
  let dragDistance = 0;
  let downX = 0;
  let downY = 0;
  let initialPinchDistance = null;
  let lastTapTime = 0;
  let lastTapX = 0;
  let lastTapY = 0;
  let lastTouchEndTs = 0;
  let autoSyncTimer = null;

  // Keep bottom padding matched exactly to the fixed bottom dock height
  function syncDockHeight() {
    if (!bottomDock) return;
    const h = bottomDock.offsetHeight;
    if (h > 0) {
      document.documentElement.style.setProperty('--dock-height', h + 'px');
    }
  }
  if (bottomDock) {
    syncDockHeight();
    if ('ResizeObserver' in window) {
      new ResizeObserver(syncDockHeight).observe(bottomDock);
    } else {
      window.addEventListener('resize', syncDockHeight);
    }
  }

  // Helper: Resolve asset URL safely for GitHub Pages and local testing
  function resolveAssetUrl(relPath) {
    if (!relPath) return '';
    if (relPath.startsWith('http://') || relPath.startsWith('https://')) return relPath;

    const loc = window.location;
    let dir = loc.pathname;
    if (!dir.endsWith('/')) {
      dir = dir.substring(0, dir.lastIndexOf('/') + 1);
    }
    if (!dir.endsWith('/')) dir += '/';
    return loc.origin + dir + relPath.replace(/^\//, '');
  }

  function guessImageMime(url) {
    const u = (url || '').toLowerCase();
    if (u.includes('.webp')) return 'image/webp';
    if (u.includes('.png')) return 'image/png';
    return 'image/jpeg';
  }

  // Unlock AudioContext on first user gesture (never blocks HTML5 audio)
  function unlockMobileAudio() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        if (!window.__audioContextInstance) {
          window.__audioContextInstance = new AC();
        }
        if (window.__audioContextInstance.state === 'suspended') {
          window.__audioContextInstance.resume().catch(() => {});
        }
      }
    } catch (_) {}
    // Ensure any stray browser speech synthesis stays silent
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch (_) {}
    }
  }

  // ========================================================================
  // Screen Wake Lock (keeps screen on while playing or reading zoomed clip)
  // ========================================================================
  async function updateWakeLock() {
    const shouldHold = (isPlaying || isZoomOpen) && document.visibilityState === 'visible';
    if (!('wakeLock' in navigator)) return;

    if (shouldHold && !wakeLock) {
      try {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => {
          wakeLock = null;
        });
      } catch (_) {
        wakeLock = null;
      }
    } else if (!shouldHold && wakeLock) {
      try {
        await wakeLock.release();
      } catch (_) {}
      wakeLock = null;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      updateWakeLock();
      // Sync play/pause UI if OS changed playback while backgrounded
      if (!audioEl.paused !== isPlaying && !isSwitchingSource) {
        isPlaying = !audioEl.paused;
        updatePlayPauseUI(isPlaying);
      }
    }
  });

  // ========================================================================
  // Media Session API (background audio + lock-screen notification controls)
  // ========================================================================
  function updateMediaSessionMetadata(story) {
    if (!('mediaSession' in navigator) || !story) return;
    try {
      const artwork = [];
      if (story.clipping_url) {
        const artUrl = resolveAssetUrl(story.clipping_url);
        artwork.push({ src: artUrl, sizes: '512x512', type: guessImageMime(artUrl) });
      }
      navigator.mediaSession.metadata = new MediaMetadata({
        title: story.headline || 'दैनिक भास्कर स्पीड न्यूज़',
        artist: story.category || 'स्पीड न्यूज़',
        album: (currentDateEl && currentDateEl.textContent) ? currentDateEl.textContent : 'उज्जैन संस्करण',
        artwork
      });
    } catch (_) {}
  }

  function updateMediaSessionState() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
    } catch (_) {}
  }

  function updateMediaSessionPosition() {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    const now = Date.now();
    if (now - lastPositionUpdateTs < 800) return;
    lastPositionUpdateTs = now;
    try {
      if (isFinite(audioEl.duration) && audioEl.duration > 0) {
        navigator.mediaSession.setPositionState({
          duration: audioEl.duration,
          playbackRate: Math.max(0.5, Math.min(4, audioEl.playbackRate || currentSpeed)),
          position: Math.min(audioEl.duration, Math.max(0, audioEl.currentTime || 0))
        });
      }
    } catch (_) {}
  }

  function initMediaSessionHandlers() {
    if (!('mediaSession' in navigator)) return;
    const safeSet = (action, handler) => {
      try { navigator.mediaSession.setActionHandler(action, handler); } catch (_) {}
    };
    safeSet('play', () => playCurrentAudio());
    safeSet('pause', () => pauseAudio());
    safeSet('stop', () => pauseAudio());
    safeSet('previoustrack', () => {
      if (currentIndex > 0) goToStory(currentIndex - 1, true, { isAutoAdvance: true });
    });
    safeSet('nexttrack', () => {
      if (currentIndex < stories.length - 1) goToStory(currentIndex + 1, true, { isAutoAdvance: true });
    });
    safeSet('seekto', (details) => {
      if (details && typeof details.seekTime === 'number' && isFinite(audioEl.duration)) {
        audioEl.currentTime = Math.max(0, Math.min(audioEl.duration, details.seekTime));
        updateMediaSessionPosition();
      }
    });
  }

  // Pre-fetch next story MP3 into browser HTTP cache for gapless screen-off advance
  function preloadNextAudio(idx) {
    if (idx < 0 || idx >= stories.length) return;
    const st = stories[idx];
    if (!st || !st.audio_url) return;
    const url = resolveAssetUrl(st.audio_url);
    if (!url || preloadedUrls.has(url)) return;
    preloadedUrls.add(url);
    fetch(url, { priority: 'low' }).catch(() => {
      preloadedUrls.delete(url);
    });
  }

  // ========================================================================
  // Data Loading
  // ========================================================================
  function initData() {
    initMediaSessionHandlers();
    fetch('data.json?t=' + Date.now(), { cache: 'no-store' })
      .then(r => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(data => applyData(data))
      .catch(err => {
        console.warn('Direct fetch failed, falling back to window.SPEED_NEWS_DATA:', err);
        if (window.SPEED_NEWS_DATA && window.SPEED_NEWS_DATA.stories) {
          applyData(window.SPEED_NEWS_DATA);
        } else {
          newsHeadline.textContent = 'समाचार लोड करने में समस्या आई। कृपया पृष्ठ रीफ्रेश करें।';
        }
      });
  }

  function applyData(data) {
    if (data.date) {
      currentDateEl.textContent = data.date;
    }
    stories = data.stories || [];
    if (stories.length === 0) {
      newsHeadline.textContent = 'आज का स्पीड न्यूज़ बुलेटिन तैयार हो रहा है...';
      updateNavButtons();
      return;
    }

    totalStoriesBadge.textContent = stories.length;
    isBulletinMode = Boolean(
      data.bulletin_audio_url &&
      stories.some(s => typeof s.start_sec === 'number' && typeof s.end_sec === 'number')
    );
    if (isBulletinMode) {
      const bust = encodeURIComponent(data.generated_at || Date.now());
      const baseBulletin = resolveAssetUrl(data.bulletin_audio_url);
      bulletinUrl = baseBulletin + (baseBulletin.includes('?') ? '&' : '?') + 'v=' + bust;
      isSwitchingSource = true;
      audioEl.src = bulletinUrl;
      audioEl.preload = 'auto';
      audioEl.defaultPlaybackRate = currentSpeed;
      isSwitchingSource = false;
    } else {
      bulletinUrl = '';
    }

    buildPlaylistDrawer();
    goToStory(0, false, { isAutoAdvance: true });
    if (!isBulletinMode) preloadNextAudio(1);
    syncDockHeight();
  }

  // ========================================================================
  // ML Feedback Helpers (✕ / ✓ / ✓✓)
  // ========================================================================
  function loadFeedbackMap() {
    try {
      return JSON.parse(localStorage.getItem(FB_STORAGE_KEY) || '{}');
    } catch (_) {
      return {};
    }
  }

  function saveFeedbackMap(map) {
    localStorage.setItem(FB_STORAGE_KEY, JSON.stringify(map));
    const countEl = document.getElementById('feedbackCount');
    if (countEl) {
      countEl.textContent = Object.keys(map).length;
    }
  }

  function ratingSymbol(rating) {
    if (rating === 'cross') return '✕';
    if (rating === 'right') return '✓';
    if (rating === 'double_right') return '✓✓';
    return '';
  }

  function updateFeedbackUI(story) {
    if (!feedbackSection || !story) return;
    const map = loadFeedbackMap();
    const key = (story.headline || '').trim();
    const currentRating = map[key] ? map[key].rating : null;
    feedbackSection.querySelectorAll('.fb-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.rating === currentRating);
    });
    const countEl = document.getElementById('feedbackCount');
    if (countEl) {
      countEl.textContent = Object.keys(map).length;
    }
  }

  function updateDrawerRatingBadge(idx) {
    const item = drawerList.children[idx];
    const story = stories[idx];
    if (!item || !story) return;
    const map = loadFeedbackMap();
    const key = (story.headline || '').trim();
    const rating = map[key] ? map[key].rating : null;
    let badge = item.querySelector('.drawer-item-rating');
    if (rating) {
      if (!badge) {
        badge = document.createElement('span');
        item.appendChild(badge);
      }
      badge.className = 'drawer-item-rating ' + rating;
      badge.textContent = ratingSymbol(rating);
    } else if (badge) {
      badge.remove();
    }
  }

  // ========================================================================
  // Playlist Drawer
  // ========================================================================
  function buildPlaylistDrawer() {
    drawerList.innerHTML = '';
    const map = loadFeedbackMap();
    stories.forEach((story, idx) => {
      const item = document.createElement('div');
      item.className = `drawer-item ${idx === currentIndex ? 'active' : ''}`;
      item.dataset.index = idx;
      const key = (story.headline || '').trim();
      const rating = map[key] ? map[key].rating : null;
      const badgeHtml = rating
        ? `<span class="drawer-item-rating ${rating}">${ratingSymbol(rating)}</span>`
        : '';

      item.innerHTML = `
        <div class="drawer-item-idx">${idx + 1}</div>
        <div class="drawer-item-body">
          <div class="drawer-item-cat">${escapeHtml(cleanCategoryLabel(story.category || 'न्यूज़'))}</div>
          <div class="drawer-item-title">${escapeHtml(story.headline || '')}</div>
        </div>
        ${badgeHtml}
      `;
      item.addEventListener('click', () => {
        unlockMobileAudio();
        closeDrawer();
        goToStory(idx, true);
      });
      drawerList.appendChild(item);
    });
  }

  function openDrawer() {
    playlistDrawer.classList.remove('hidden');
    drawerBackdrop.classList.remove('hidden');
    const active = drawerList.querySelector('.drawer-item.active');
    if (active) {
      requestAnimationFrame(() => {
        active.scrollIntoView({ block: 'center', behavior: 'instant' });
      });
    }
  }

  function closeDrawer() {
    playlistDrawer.classList.add('hidden');
    drawerBackdrop.classList.add('hidden');
  }

  // ========================================================================
  // Rendering & Navigation
  // ========================================================================
  function updateNavButtons() {
    if (prevBtn) prevBtn.disabled = stories.length === 0 || currentIndex <= 0;
    if (nextBtn) nextBtn.disabled = stories.length === 0 || currentIndex >= stories.length - 1;
  }

  function updateEditionProgress() {
    if (!editionProgressFill || stories.length === 0) return;
    const pct = ((currentIndex + 1) / stories.length) * 100;
    editionProgressFill.style.width = pct + '%';
  }

  function cleanCategoryLabel(raw) {
    return String(raw || 'उज्जैन')
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
      .replace(/•/g, '·')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function renderStoryUI(index, scrollToTop) {
    const story = stories[index];
    if (!story) return;

    currentIndex = index;
    categoryBadge.textContent = cleanCategoryLabel(story.category || 'उज्जैन');
    if (depthBadge) {
      const isDeep = story.depth === 'deep' || (typeof story.priority_score === 'number' && story.priority_score >= 115);
      depthBadge.classList.toggle('hidden', !isDeep);
    }
    storyCounter.textContent = `${index + 1} / ${stories.length}`;
    newsHeadline.textContent = story.headline || '';
    voiceoverText.textContent = story.voiceover || '';

    if (story.clipping_url) {
      clippingImg.src = resolveAssetUrl(story.clipping_url);
      clippingFrame.classList.remove('hidden');
    } else {
      clippingImg.src = '';
      clippingFrame.classList.add('hidden');
    }

    pointsList.innerHTML = '';
    if (story.key_points && story.key_points.length > 0) {
      story.key_points.forEach(pt => {
        const li = document.createElement('li');
        li.textContent = pt;
        pointsList.appendChild(li);
      });
      if (keyPointsBox) keyPointsBox.classList.remove('hidden');
    } else if (keyPointsBox) {
      keyPointsBox.classList.add('hidden');
    }

    if (takeawayBox && takeawayText) {
      const tw = (story.takeaway || '').trim();
      if (tw) {
        takeawayText.textContent = tw;
        takeawayBox.classList.remove('hidden');
      } else {
        takeawayText.textContent = '';
        takeawayBox.classList.add('hidden');
      }
    }

    if (storyProgressFill) storyProgressFill.style.width = '0%';
    updateEditionProgress();
    updateNavButtons();

    drawerList.querySelectorAll('.drawer-item').forEach((item, i) => {
      item.classList.toggle('active', i === currentIndex);
    });

    updateFeedbackUI(story);
    updateMediaSessionMetadata(story);

    if (scrollToTop && document.visibilityState === 'visible') {
      try {
        window.scrollTo({ top: 0, behavior: 'instant' });
      } catch (_) {
        window.scrollTo(0, 0);
      }
    }
  }

  function clearRetryTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function updatePlayPauseUI(playing) {
    if (playing) {
      playIcon.classList.add('hidden');
      pauseIcon.classList.remove('hidden');
      voiceIndicator.classList.add('speaking');
    } else {
      playIcon.classList.remove('hidden');
      pauseIcon.classList.add('hidden');
      voiceIndicator.classList.remove('speaking');
    }
    updateMediaSessionState();
    updateWakeLock();
  }

  function findBulletinStoryIndex(t) {
    if (!isBulletinMode || stories.length === 0) return currentIndex;
    let found = 0;
    for (let i = 0; i < stories.length; i++) {
      const s = stories[i];
      if (typeof s.start_sec !== 'number') continue;
      if (t >= s.start_sec - 0.12) {
        found = i;
      } else {
        break;
      }
    }
    return found;
  }

  function updateStoryProgressForBulletin(t) {
    const st = stories[currentIndex];
    if (!st || !storyProgressFill) return;
    if (typeof st.start_sec === 'number' && typeof st.end_sec === 'number' && st.end_sec > st.start_sec) {
      const pct = Math.min(100, Math.max(0, ((t - st.start_sec) / (st.end_sec - st.start_sec)) * 100));
      storyProgressFill.style.width = pct + '%';
    }
  }

  // Single authoritative story transition (keeps background audio session alive!)
  function goToStory(index, shouldPlay, opts) {
    if (index < 0 || index >= stories.length) return;
    const isAutoAdvance = Boolean(opts && opts.isAutoAdvance);

    playbackToken += 1;
    const myToken = playbackToken;
    clearRetryTimer();
    currentStoryRetried = false;
    if (!isAutoAdvance) consecutiveErrors = 0;

    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch (_) {}
    }

    const story = stories[index];
    renderStoryUI(index, !isAutoAdvance);

    // CONTINUOUS BULLETIN MODE: jump currentTime inside the ONE stream (zero src reload!)
    if (isBulletinMode && bulletinUrl) {
      if (!audioEl.src || !audioEl.src.includes('full_bulletin.mp3')) {
        isSwitchingSource = true;
        audioEl.src = bulletinUrl;
        isSwitchingSource = false;
      }
      const targetSec = (typeof story.start_sec === 'number') ? Math.max(0, story.start_sec) : 0;
      seekSuppressSyncUntil = Date.now() + 350;
      try {
        if (audioEl.readyState >= 1) {
          audioEl.currentTime = targetSec;
        } else {
          // Defer seek cleanly until metadata arrives
          const onMeta = () => {
            if (myToken !== playbackToken) return;
            try { audioEl.currentTime = targetSec; } catch (_) {}
          };
          audioEl.addEventListener('loadedmetadata', onMeta, { once: true });
        }
      } catch (_) {}

      if (shouldPlay) {
        isPlaying = true;
        updatePlayPauseUI(true);
        audioEl.defaultPlaybackRate = currentSpeed;
        audioEl.playbackRate = currentSpeed;
        if (audioEl.paused) {
          invokePlay(myToken, bulletinUrl);
        }
      } else {
        isPlaying = false;
        audioEl.pause();
        updatePlayPauseUI(false);
      }
      return;
    }

    const absAudioUrl = story.audio_url ? resolveAssetUrl(story.audio_url) : '';
    if (!absAudioUrl) {
      isPlaying = false;
      updatePlayPauseUI(false);
      return;
    }

    preloadNextAudio(index + 1);

    if (shouldPlay) {
      isPlaying = true;
      updatePlayPauseUI(true);
      isSwitchingSource = true;
      // Directly replace src and call play() synchronously (no intermediate pause/load!)
      audioEl.src = absAudioUrl;
      audioEl.defaultPlaybackRate = currentSpeed;
      audioEl.playbackRate = currentSpeed;
      invokePlay(myToken, absAudioUrl);
      isSwitchingSource = false;
    } else {
      isPlaying = false;
      isSwitchingSource = true;
      audioEl.pause();
      audioEl.src = absAudioUrl;
      try { audioEl.currentTime = 0; } catch (_) {}
      isSwitchingSource = false;
      updatePlayPauseUI(false);
    }
  }

  function playCurrentAudio() {
    if (stories.length === 0) return;
    unlockMobileAudio();
    const story = stories[currentIndex];
    if (!story) return;

    playbackToken += 1;
    const myToken = playbackToken;
    clearRetryTimer();
    currentStoryRetried = false;
    consecutiveErrors = 0;

    if (isBulletinMode && bulletinUrl) {
      if (!audioEl.src || !audioEl.src.includes('full_bulletin.mp3')) {
        isSwitchingSource = true;
        audioEl.src = bulletinUrl;
        isSwitchingSource = false;
      }
      const stStart = (typeof story.start_sec === 'number') ? story.start_sec : 0;
      const stEnd = (typeof story.end_sec === 'number') ? story.end_sec : Infinity;
      if (audioEl.readyState >= 1 && (audioEl.currentTime < stStart - 0.5 || audioEl.currentTime >= stEnd + 0.5)) {
        seekSuppressSyncUntil = Date.now() + 300;
        try { audioEl.currentTime = stStart; } catch (_) {}
      }
      isPlaying = true;
      updatePlayPauseUI(true);
      audioEl.defaultPlaybackRate = currentSpeed;
      audioEl.playbackRate = currentSpeed;
      invokePlay(myToken, bulletinUrl);
      return;
    }

    if (!story.audio_url) return;
    const absAudioUrl = resolveAssetUrl(story.audio_url);
    if (!audioEl.src || !audioEl.src.includes(story.audio_url)) {
      isSwitchingSource = true;
      audioEl.src = absAudioUrl;
      isSwitchingSource = false;
    }

    isPlaying = true;
    updatePlayPauseUI(true);
    audioEl.defaultPlaybackRate = currentSpeed;
    audioEl.playbackRate = currentSpeed;
    invokePlay(myToken, absAudioUrl);
    preloadNextAudio(currentIndex + 1);
  }

  function invokePlay(myToken, absAudioUrl) {
    awaitingPlayToken = myToken;
    let playPromise;
    try {
      playPromise = audioEl.play();
    } catch (err) {
      if (awaitingPlayToken === myToken) awaitingPlayToken = 0;
      handlePlayFailure(err, myToken, absAudioUrl);
      return;
    }
    if (playPromise && typeof playPromise.then === 'function') {
      playPromise.then(() => {
        if (myToken !== playbackToken) return;
        if (awaitingPlayToken === myToken) awaitingPlayToken = 0;
        consecutiveErrors = 0;
        try { audioEl.playbackRate = currentSpeed; } catch (_) {}
        updatePlayPauseUI(true);
      }).catch(err => {
        if (awaitingPlayToken === myToken) awaitingPlayToken = 0;
        handlePlayFailure(err, myToken, absAudioUrl);
      });
    }
  }

  function handlePlayFailure(err, myToken, absAudioUrl) {
    // Ignore stale promises from earlier navigations
    if (myToken !== playbackToken) return;
    // Ignore AbortError caused by rapid Next/Prev/Drawer switching
    if (err && err.name === 'AbortError') return;
    // Browser autoplay restriction: show paused state so user can tap Play
    if (err && err.name === 'NotAllowedError') {
      isPlaying = false;
      updatePlayPauseUI(false);
      return;
    }
    // Network/decode error: retry the MP3 cleanly (NEVER switch to female Web Speech!)
    scheduleAudioRetryOrSkip(myToken, absAudioUrl);
  }

  function scheduleAudioRetryOrSkip(myToken, absAudioUrl) {
    if (myToken !== playbackToken || !isPlaying) return;
    clearRetryTimer();
    if (!currentStoryRetried && absAudioUrl) {
      currentStoryRetried = true;
      retryTimer = setTimeout(() => {
        if (myToken !== playbackToken || !isPlaying) return;
        const sep = absAudioUrl.includes('?') ? '&' : '?';
        isSwitchingSource = true;
        audioEl.src = absAudioUrl + sep + 'r=' + Date.now();
        audioEl.playbackRate = currentSpeed;
        invokePlay(myToken, absAudioUrl);
        isSwitchingSource = false;
      }, 700);
      return;
    }

    if (isBulletinMode) {
      isPlaying = false;
      updatePlayPauseUI(false);
      return;
    }

    consecutiveErrors += 1;
    if (consecutiveErrors < 3 && currentIndex < stories.length - 1) {
      goToStory(currentIndex + 1, true, { isAutoAdvance: true });
    } else {
      isPlaying = false;
      updatePlayPauseUI(false);
    }
  }

  function pauseAudio() {
    playbackToken += 1;
    awaitingPlayToken = 0;
    clearRetryTimer();
    isPlaying = false;
    audioEl.pause();
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch (_) {}
    }
    updatePlayPauseUI(false);
  }

  function togglePlayPause() {
    if (stories.length === 0) return;
    unlockMobileAudio();
    if (isPlaying) {
      pauseAudio();
    } else {
      playCurrentAudio();
    }
  }

  // ========================================================================
  // Audio Element Event Listeners
  // ========================================================================
  audioEl.addEventListener('play', () => {
    if (isSwitchingSource) return;
    isPlaying = true;
    try { audioEl.playbackRate = currentSpeed; } catch (_) {}
    updatePlayPauseUI(true);
  });

  audioEl.addEventListener('pause', () => {
    // Only reflect OS/headset pause when we are NOT mid-track-switch, loading, or seeking
    if (isSwitchingSource || awaitingPlayToken === playbackToken || audioEl.seeking || audioEl.ended) return;
    if (isPlaying) {
      isPlaying = false;
      updatePlayPauseUI(false);
    }
  });

  audioEl.addEventListener('loadedmetadata', () => {
    try { audioEl.playbackRate = currentSpeed; } catch (_) {}
    updateMediaSessionPosition();
  });

  audioEl.addEventListener('timeupdate', () => {
    if (!isFinite(audioEl.duration) || audioEl.duration <= 0) return;
    if (isBulletinMode) {
      const t = audioEl.currentTime;
      if (Date.now() >= seekSuppressSyncUntil) {
        const matchedIdx = findBulletinStoryIndex(t);
        if (matchedIdx !== currentIndex) {
          renderStoryUI(matchedIdx, false);
        }
      }
      updateStoryProgressForBulletin(t);
      updateMediaSessionPosition();
      return;
    }
    const pct = Math.min(100, Math.max(0, (audioEl.currentTime / audioEl.duration) * 100));
    if (storyProgressFill) storyProgressFill.style.width = pct + '%';
    updateMediaSessionPosition();
  });

  // Synchronous auto-advance inside ended keeps background/screen-off audio alive
  audioEl.addEventListener('ended', () => {
    if (isSwitchingSource) return;
    if (isBulletinMode) {
      if (storyProgressFill) storyProgressFill.style.width = '100%';
      isPlaying = false;
      updatePlayPauseUI(false);
      return;
    }
    if (storyProgressFill) storyProgressFill.style.width = '100%';
    if (currentIndex < stories.length - 1) {
      goToStory(currentIndex + 1, true, { isAutoAdvance: true });
    } else {
      isPlaying = false;
      updatePlayPauseUI(false);
    }
  });

  audioEl.addEventListener('error', () => {
    if (isSwitchingSource || !audioEl.getAttribute('src') || !isPlaying) return;
    if (isBulletinMode && bulletinUrl) {
      scheduleAudioRetryOrSkip(playbackToken, bulletinUrl);
      return;
    }
    const story = stories[currentIndex];
    const absAudioUrl = story && story.audio_url ? resolveAssetUrl(story.audio_url) : '';
    scheduleAudioRetryOrSkip(playbackToken, absAudioUrl);
  });

  // Seek by tapping/clicking the story progress bar
  if (storySeekTrack) {
    storySeekTrack.addEventListener('click', (e) => {
      if (!isFinite(audioEl.duration) || audioEl.duration <= 0) return;
      const rect = storySeekTrack.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      if (isBulletinMode) {
        const st = stories[currentIndex];
        if (st && typeof st.start_sec === 'number' && typeof st.end_sec === 'number' && st.end_sec > st.start_sec) {
          seekSuppressSyncUntil = Date.now() + 300;
          audioEl.currentTime = st.start_sec + ratio * (st.end_sec - st.start_sec);
          if (storyProgressFill) storyProgressFill.style.width = (ratio * 100) + '%';
          updateMediaSessionPosition();
        }
        return;
      }
      audioEl.currentTime = ratio * audioEl.duration;
      if (storyProgressFill) storyProgressFill.style.width = (ratio * 100) + '%';
      updateMediaSessionPosition();
    });
  }

  // Speed Selector Buttons (1.0x, 1.5x, 2.0x)
  speedButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      speedButtons.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentSpeed = parseFloat(btn.dataset.speed) || 1.5;
      audioEl.defaultPlaybackRate = currentSpeed;
      try { audioEl.playbackRate = currentSpeed; } catch (_) {}
      updateMediaSessionPosition();
    });
  });

  // Bottom Navigation Controls
  playPauseBtn.addEventListener('click', togglePlayPause);

  prevBtn.addEventListener('click', () => {
    unlockMobileAudio();
    if (currentIndex > 0) {
      goToStory(currentIndex - 1, isPlaying);
    }
  });

  nextBtn.addEventListener('click', () => {
    unlockMobileAudio();
    if (currentIndex < stories.length - 1) {
      goToStory(currentIndex + 1, isPlaying);
    }
  });

  // Drawer Handlers
  playlistToggleBtn.addEventListener('click', openDrawer);
  drawerCloseBtn.addEventListener('click', closeDrawer);
  drawerBackdrop.addEventListener('click', closeDrawer);

  // ========================================================================
  // Seamless Fullscreen Lightbox (Double-tap Zoom at Tap Point, Pinch-Out &
  // Swipe-Down to Close, Tap-Outside to Close, Smooth GPU Animation)
  // ========================================================================
  function clampPan() {
    if (zoomScale <= 1.01) {
      panX = 0;
      panY = 0;
      return;
    }
    const vw = zoomViewport.clientWidth || window.innerWidth;
    const vh = zoomViewport.clientHeight || window.innerHeight;
    const rectW = zoomModalImg.offsetWidth || vw * 0.9;
    const rectH = zoomModalImg.offsetHeight || vh * 0.8;
    const maxPanX = Math.max(0, (rectW * zoomScale - vw) / 2 + 28);
    const maxPanY = Math.max(0, (rectH * zoomScale - vh) / 2 + 28);
    panX = Math.max(-maxPanX, Math.min(maxPanX, panX));
    panY = Math.max(-maxPanY, Math.min(maxPanY, panY));
  }

  function applyZoomTransform(animate) {
    zoomModalImg.classList.toggle('animate', Boolean(animate));
    zoomModalImg.style.transform = `translate3d(${panX}px, ${panY}px, 0) scale(${zoomScale})`;
  }

  function zoomToPoint(targetScale, clientX, clientY, animate) {
    const vpRect = zoomViewport.getBoundingClientRect();
    const cx = vpRect.left + vpRect.width / 2;
    const cy = vpRect.top + vpRect.height / 2;
    const nextScale = Math.max(1, Math.min(4.5, targetScale));

    if (nextScale <= 1.02) {
      zoomScale = 1;
      panX = 0;
      panY = 0;
    } else {
      const ratio = nextScale / zoomScale;
      panX = (clientX - cx) - ((clientX - cx) - panX) * ratio;
      panY = (clientY - cy) - ((clientY - cy) - panY) * ratio;
      zoomScale = nextScale;
      clampPan();
    }
    zoomModalImg.style.opacity = '1';
    zoomModal.style.background = 'rgba(6, 8, 11, 0.97)';
    applyZoomTransform(animate);
  }

  function openZoomModal(initialScale) {
    const story = stories[currentIndex];
    if (!story || !story.clipping_url) return;

    zoomHeadline.textContent = story.headline;
    zoomModalImg.src = resolveAssetUrl(story.clipping_url);
    zoomScale = (typeof initialScale === 'number' && initialScale > 1) ? initialScale : 1;
    panX = 0;
    panY = 0;
    zoomModalImg.style.opacity = '1';
    zoomModal.style.background = 'rgba(6, 8, 11, 0.97)';
    applyZoomTransform(false);
    zoomModal.classList.remove('hidden');
    isZoomOpen = true;
    lastTapTime = 0;
    updateWakeLock();
  }

  function closeZoomModal() {
    zoomModal.classList.add('hidden');
    zoomModalImg.style.opacity = '1';
    zoomModal.style.background = 'rgba(6, 8, 11, 0.97)';
    isZoomOpen = false;
    isDragging = false;
    isPinching = false;
    zoomScale = 1;
    panX = 0;
    panY = 0;
    updateWakeLock();
  }

  function animateAndCloseZoom() {
    zoomModalImg.classList.add('animate');
    zoomModalImg.style.opacity = '0';
    zoomModalImg.style.transform = `translate3d(${panX}px, ${panY + 120}px, 0) scale(${Math.max(0.75, zoomScale * 0.85)})`;
    setTimeout(closeZoomModal, 180);
  }

  if (zoomInBtn) {
    zoomInBtn.addEventListener('click', () => {
      zoomScale = Math.min(4.5, zoomScale + 0.5);
      clampPan();
      applyZoomTransform(true);
    });
  }
  if (zoomOutBtn) {
    zoomOutBtn.addEventListener('click', () => {
      if (zoomScale <= 1.2) {
        animateAndCloseZoom();
        return;
      }
      zoomScale = Math.max(1, zoomScale - 0.5);
      clampPan();
      applyZoomTransform(true);
    });
  }
  if (zoomResetBtn) {
    zoomResetBtn.addEventListener('click', () => {
      zoomScale = 1;
      panX = 0;
      panY = 0;
      applyZoomTransform(true);
    });
  }

  zoomCloseBtn.addEventListener('click', closeZoomModal);

  const zoomShareBtn = document.getElementById('zoomShareBtn');
  if (zoomShareBtn) {
    zoomShareBtn.addEventListener('click', () => {
      const story = stories[currentIndex];
      if (!story) return;
      const clipUrl = story.clipping_url ? resolveAssetUrl(story.clipping_url) : window.location.href;
      if (navigator.share) {
        const tw = story.takeaway ? `\n\nसीख: ${story.takeaway}` : '';
        navigator.share({
          title: story.headline,
          text: `${story.headline}\n\n${story.voiceover || ''}${tw}`,
          url: window.location.href
        }).catch(() => {});
      } else {
        window.open(clipUrl, '_blank');
      }
    });
  }

  // Mouse wheel zoom (desktop)
  zoomViewport.addEventListener('wheel', (e) => {
    e.preventDefault();
    const next = zoomScale + (e.deltaY < 0 ? 0.25 : -0.25);
    if (next < 0.85) {
      animateAndCloseZoom();
      return;
    }
    zoomToPoint(next, e.clientX, e.clientY, false);
  }, { passive: false });

  // Double-click zoom on desktop (ignore synthetic dblclick after mobile touch)
  zoomViewport.addEventListener('dblclick', (e) => {
    if (Date.now() - lastTouchEndTs < 500) return;
    if (e.target === zoomModalImg) {
      if (zoomScale > 1.15) {
        zoomToPoint(1, e.clientX, e.clientY, true);
      } else {
        zoomToPoint(2.5, e.clientX, e.clientY, true);
      }
    }
  });

  // Mouse drag pan & click outside image to close
  zoomViewport.addEventListener('mousedown', (e) => {
    if (e.target !== zoomCloseBtn) {
      isDragging = true;
      dragDistance = 0;
      downX = e.clientX;
      downY = e.clientY;
      startX = e.clientX - panX;
      startY = e.clientY - panY;
      zoomModalImg.classList.remove('animate');
    }
  });

  window.addEventListener('mousemove', (e) => {
    if (!isDragging || !isZoomOpen) return;
    dragDistance = Math.hypot(e.clientX - downX, e.clientY - downY);
    panX = e.clientX - startX;
    panY = e.clientY - startY;
    applyZoomTransform(false);
  });

  window.addEventListener('mouseup', (e) => {
    if (!isDragging) return;
    isDragging = false;
    if (dragDistance < 8 && e.target === zoomViewport) {
      closeZoomModal();
      return;
    }
    if (zoomScale <= 1.05 && panY > 95) {
      animateAndCloseZoom();
      return;
    }
    clampPan();
    applyZoomTransform(true);
  });

  // Touch: Seamless Pinch-to-Zoom, Pinch-Out-to-Close, Double-Tap Zoom,
  // Swipe-Down-to-Close & Tap-Outside-to-Close
  zoomViewport.addEventListener('touchstart', (e) => {
    zoomModalImg.classList.remove('animate');
    if (e.touches.length === 1) {
      isDragging = true;
      isPinching = false;
      dragDistance = 0;
      downX = e.touches[0].clientX;
      downY = e.touches[0].clientY;
      startX = downX - panX;
      startY = downY - panY;
    } else if (e.touches.length === 2) {
      isDragging = false;
      isPinching = true;
      dragDistance = 999;
      initialPinchDistance = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
    }
  }, { passive: true });

  zoomViewport.addEventListener('touchmove', (e) => {
    if (e.touches.length === 1 && isDragging && !isPinching) {
      const tx = e.touches[0].clientX;
      const ty = e.touches[0].clientY;
      dragDistance = Math.hypot(tx - downX, ty - downY);
      if (zoomScale <= 1.05) {
        // Vertical swipe-down preview to dismiss
        panX = (tx - downX) * 0.25;
        panY = Math.max(0, ty - downY);
        const fade = Math.max(0.25, 1 - panY / 360);
        zoomModal.style.background = `rgba(6, 8, 11, ${Math.min(0.97, fade)})`;
        zoomModalImg.style.opacity = String(Math.max(0.45, fade));
      } else {
        panX = tx - startX;
        panY = ty - startY;
      }
      applyZoomTransform(false);
    } else if (e.touches.length === 2 && initialPinchDistance) {
      const currentDist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
      const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      const factor = currentDist / initialPinchDistance;
      initialPinchDistance = currentDist;

      const nextScale = Math.max(0.55, Math.min(4.8, zoomScale * factor));
      const vpRect = zoomViewport.getBoundingClientRect();
      const cx = vpRect.left + vpRect.width / 2;
      const cy = vpRect.top + vpRect.height / 2;
      const ratio = nextScale / Math.max(0.1, zoomScale);
      panX = (midX - cx) - ((midX - cx) - panX) * ratio;
      panY = (midY - cy) - ((midY - cy) - panY) * ratio;
      zoomScale = nextScale;

      if (zoomScale < 1) {
        const fade = Math.max(0.25, zoomScale);
        zoomModal.style.background = `rgba(6, 8, 11, ${Math.min(0.97, fade)})`;
        zoomModalImg.style.opacity = String(Math.max(0.45, fade));
      } else {
        zoomModal.style.background = 'rgba(6, 8, 11, 0.97)';
        zoomModalImg.style.opacity = '1';
      }
      applyZoomTransform(false);
    }
  }, { passive: true });

  zoomViewport.addEventListener('touchend', (e) => {
    lastTouchEndTs = Date.now();
    if (isPinching && e.touches.length < 2) {
      isPinching = false;
      initialPinchDistance = null;
      if (zoomScale < 0.85) {
        animateAndCloseZoom();
        return;
      }
      if (zoomScale < 1.02) {
        zoomScale = 1;
        panX = 0;
        panY = 0;
      } else {
        clampPan();
      }
      zoomModal.style.background = 'rgba(6, 8, 11, 0.97)';
      zoomModalImg.style.opacity = '1';
      applyZoomTransform(true);
      return;
    }

    if (isDragging) {
      isDragging = false;
      // Single tap / double-tap detection
      if (dragDistance < 12) {
        if (e.target === zoomViewport) {
          closeZoomModal();
          return;
        }
        const now = Date.now();
        const touch = e.changedTouches[0];
        const tx = touch ? touch.clientX : downX;
        const ty = touch ? touch.clientY : downY;
        const tapDist = Math.hypot(tx - lastTapX, ty - lastTapY);
        if (now - lastTapTime < 300 && tapDist < 36) {
          lastTapTime = 0;
          if (zoomScale > 1.15) {
            zoomToPoint(1, tx, ty, true);
          } else {
            zoomToPoint(2.5, tx, ty, true);
          }
          return;
        }
        lastTapTime = now;
        lastTapX = tx;
        lastTapY = ty;
        return;
      }

      // Swipe-down release at 1x closes seamlessly
      if (zoomScale <= 1.05 && panY > 85) {
        animateAndCloseZoom();
        return;
      }
      zoomModal.style.background = 'rgba(6, 8, 11, 0.97)';
      zoomModalImg.style.opacity = '1';
      clampPan();
      applyZoomTransform(true);
    }
  });

  // Card thumbnail: single tap opens fit (1x), double tap opens zoomed (2.1x)
  let cardTapTimer = null;
  let cardLastTap = 0;
  clippingFrame.addEventListener('click', () => {
    const now = Date.now();
    if (now - cardLastTap < 280) {
      if (cardTapTimer) {
        clearTimeout(cardTapTimer);
        cardTapTimer = null;
      }
      cardLastTap = 0;
      openZoomModal(2.1);
      return;
    }
    cardLastTap = now;
    cardTapTimer = setTimeout(() => {
      cardTapTimer = null;
      openZoomModal(1);
    }, 180);
  });

  // ========================================================================
  // Keyboard Shortcuts
  // ========================================================================
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeZoomModal();
      closeDrawer();
      return;
    }
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

    if (e.code === 'Space') {
      e.preventDefault();
      togglePlayPause();
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault();
      unlockMobileAudio();
      if (currentIndex < stories.length - 1) goToStory(currentIndex + 1, isPlaying);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      unlockMobileAudio();
      if (currentIndex > 0) goToStory(currentIndex - 1, isPlaying);
    } else if (e.key.toLowerCase() === 'z') {
      openZoomModal();
    }
  });

  // ========================================================================
  // Touch Swipe Navigation on News Card (ignores vertical scroll & buttons)
  // ========================================================================
  let swipeStartX = 0;
  let swipeStartY = 0;
  let swipeAllowed = false;

  newsCard.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) {
      swipeAllowed = false;
      return;
    }
    const target = e.target;
    if (target.closest('button, a, input, .clipping-frame, .feedback-section')) {
      swipeAllowed = false;
      return;
    }
    swipeAllowed = true;
    swipeStartX = e.touches[0].clientX;
    swipeStartY = e.touches[0].clientY;
  }, { passive: true });

  newsCard.addEventListener('touchend', (e) => {
    if (!swipeAllowed || e.changedTouches.length !== 1) return;
    swipeAllowed = false;
    const diffX = e.changedTouches[0].clientX - swipeStartX;
    const diffY = e.changedTouches[0].clientY - swipeStartY;
    if (Math.abs(diffX) > 65 && Math.abs(diffX) > Math.abs(diffY) * 1.5) {
      unlockMobileAudio();
      if (diffX < 0 && currentIndex < stories.length - 1) {
        goToStory(currentIndex + 1, isPlaying);
      } else if (diffX > 0 && currentIndex > 0) {
        goToStory(currentIndex - 1, isPlaying);
      }
    }
  }, { passive: true });

  // ========================================================================
  // Docked ML Feedback Handlers (✕ / ✓ / ✓✓) & GitHub Sync
  // ========================================================================
  if (feedbackSection) {
    feedbackSection.querySelectorAll('.fb-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const story = stories[currentIndex];
        if (!story) return;
        const key = (story.headline || '').trim();
        if (!key) return;
        const map = loadFeedbackMap();
        const rating = btn.dataset.rating;
        if (map[key] && map[key].rating === rating) {
          delete map[key];
        } else {
          map[key] = {
            headline: key,
            category: story.category || '',
            page: story.page || '',
            rating: rating,
            date: currentDateEl ? currentDateEl.textContent : '',
            ts: new Date().toISOString()
          };
        }
        saveFeedbackMap(map);
        updateFeedbackUI(story);
        updateDrawerRatingBadge(currentIndex);
        scheduleSilentFeedbackSync();
      });
    });
  }

  async function pushFeedbackToGitHub(pat, interactive) {
    const map = loadFeedbackMap();
    const ratings = Object.values(map);
    if (ratings.length === 0) {
      if (interactive) alert('Rate at least 1 story first.');
      return;
    }
    if (syncFeedbackBtn && interactive) {
      syncFeedbackBtn.textContent = 'Syncing...';
    }
    try {
      const apiUrl = 'https://api.github.com/repos/garvetx-a11y/bhaskar-speed-news/contents/feedback.json';
      let sha = null;
      const getRes = await fetch(apiUrl, { headers: { Authorization: `Bearer ${pat}`, Accept: 'application/vnd.github+json' } });
      if (getRes.ok) {
        const existing = await getRes.json();
        sha = existing.sha;
      }
      const payloadObj = { updated_at: new Date().toISOString(), total: ratings.length, ratings };
      const contentB64 = btoa(unescape(encodeURIComponent(JSON.stringify(payloadObj, null, 2))));
      const putBody = { message: `Feedback sync (${ratings.length} ratings)`, content: contentB64 };
      if (sha) putBody.sha = sha;

      const putRes = await fetch(apiUrl, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${pat}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
        body: JSON.stringify(putBody)
      });
      if (!putRes.ok) {
        if (putRes.status === 401 || putRes.status === 403) localStorage.removeItem(GH_PAT_KEY);
        throw new Error(`GitHub HTTP ${putRes.status}`);
      }
      if (syncFeedbackBtn) {
        syncFeedbackBtn.innerHTML = `Synced (<span id="feedbackCount">${ratings.length}</span>)`;
      }
    } catch (err) {
      if (interactive) alert('Sync error: ' + err.message);
      if (syncFeedbackBtn) {
        syncFeedbackBtn.innerHTML = `Sync Ratings (<span id="feedbackCount">${ratings.length}</span>)`;
      }
    }
  }

  function scheduleSilentFeedbackSync() {
    const pat = localStorage.getItem(GH_PAT_KEY) || '';
    if (!pat) return;
    if (autoSyncTimer) clearTimeout(autoSyncTimer);
    autoSyncTimer = setTimeout(() => {
      pushFeedbackToGitHub(pat, false);
    }, 2000);
  }

  if (syncFeedbackBtn) {
    syncFeedbackBtn.addEventListener('click', () => {
      const map = loadFeedbackMap();
      if (Object.keys(map).length === 0) {
        alert('Rate at least 1 story first.');
        return;
      }
      let pat = localStorage.getItem(GH_PAT_KEY) || '';
      if (!pat) {
        pat = (prompt('Enter GitHub token (stored only on this device):') || '').trim();
        if (!pat) return;
        localStorage.setItem(GH_PAT_KEY, pat);
      }
      pushFeedbackToGitHub(pat, true);
    });
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>'"]/g, tag => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&#39;',
      '"': '&quot;'
    }[tag] || tag));
  }

  // Startup
  initData();

})();
