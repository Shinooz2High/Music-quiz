/**
 * Music Quiz Game — Client-Side Application
 * A multiplayer music quiz game using Socket.IO for real-time communication.
 *
 * Screens are toggled by adding/removing the `.active` class on `.screen` elements.
 * The host creates a room, uploads songs, and controls game flow.
 * Players join via room code, listen to audio clips, and submit guesses.
 */

document.addEventListener('DOMContentLoaded', () => {
  // ─── State ──────────────────────────────────────────────────────────────────
  let socket = null;
  let isHost = false;
  let isDisplay = false;
  let roomCode = '';
  let playerName = '';
  let songs = [];           // Host's song list: [{id, title, fileName, url, originalName}]
  let currentRound = 0;
  let totalRounds = 0;
  let currentRoundDuration = 30;
  let timerInterval = null;
  let timeRemaining = 0;
  let hasAnswered = false;
  let lastAutoDetectedTitle = '';
  let playerAudio = null;   // Reference to the active <audio> element
  let previewAudioEl = null; // Temporary audio for song previews
  let hostAudio = null;
  let playerAudioEl = null;
  let displayWindow = null;
  let currentRoundAnswer = '';

  // ─── Utility Functions ──────────────────────────────────────────────────────

  /**
   * Escape HTML special characters to prevent XSS when injecting user content.
   */
  function escapeHtml(str) {
    if (!str) return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  /**
   * Generate a short, unique-ish identifier for song entries.
   */
  function generateId() {
    return Date.now().toString(36) + Math.random().toString(36).substr(2, 5);
  }

  /**
   * Format a duration in milliseconds into a human-readable string.
   */
  function formatTime(ms) {
    if (ms == null) return '-';
    if (ms < 1000) return `${ms}ms`;
    return `${(ms / 1000).toFixed(2)}s`;
  }

  // ─── YouTube & Unified Audio Integration ────────────────────────────────

  let ytPlayer = null;
  let ytReady = false;
  let currentPlayingUrl = null;

  /**
   * Di chuyển phần tử Unified Music Card vào đúng vị trí của màn hình hiện tại
   */
  function mountUnifiedPlayer(mountId) {
    const playerCard = document.getElementById('unified-music-card');
    const targetMount = document.getElementById(mountId);
    if (playerCard && targetMount && playerCard.parentElement !== targetMount) {
      targetMount.appendChild(playerCard);
    }
  }

  /**
   * Trích xuất YouTube ID từ mọi định dạng link (chuẩn, rút gọn, shorts, live, id trần)
   */
  function extractYouTubeId(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return null;
    let url = urlStr.trim();
    if (/^[a-zA-Z0-9_-]{11}$/.test(url)) return url;
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;

    try {
      const u = new URL(url);
      const host = u.hostname.toLowerCase();
      if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
        const id = u.pathname.replace(/^\//, '').split('/')[0].split('?')[0];
        if (id && id.length === 11) return id;
      }
      if (host.includes('youtube.com')) {
        if (u.searchParams.has('v')) {
          const v = u.searchParams.get('v');
          if (v && v.length >= 11) return v.substring(0, 11);
        }
        const match = u.pathname.match(/\/(?:embed|shorts|live|v)\/([a-zA-Z0-9_-]{11})/);
        if (match) return match[1];
      }
    } catch (e) {}

    const fallbackMatch = url.match(/(?:youtu\.be\/|v\/|u\/\w\/|embed\/|shorts\/|live\/|watch\?v=|&v=)([a-zA-Z0-9_-]{11})/);
    return fallbackMatch ? fallbackMatch[1] : null;
  }

  function extractYouTubeStartTime(urlStr) {
    if (!urlStr) return 0;
    try {
      const u = new URL(urlStr.startsWith('http') ? urlStr : 'https://' + urlStr);
      const t = u.searchParams.get('t') || u.searchParams.get('start');
      if (t) return parseInt(t, 10) || 0;
    } catch (e) {}
    const m = urlStr.match(/[?&](?:t|start)=(\d+)/);
    return m ? parseInt(m[1], 10) : 0;
  }

  /**
   * Bật tiếng và phát âm thanh tối đa (Khắc phục chính sách Autoplay của trình duyệt)
   */
  function forceUnmuteAudio() {
    if (isDisplay) return;
    // 1. Unmute qua đối tượng YT.Player nếu có
    if (ytPlayer) {
      try {
        if (typeof ytPlayer.unMute === 'function') ytPlayer.unMute();
        if (typeof ytPlayer.setVolume === 'function') ytPlayer.setVolume(100);
        if (typeof ytPlayer.playVideo === 'function') ytPlayer.playVideo();
      } catch (e) {
        console.warn('ytPlayer unMute error:', e);
      }
    }

    // 2. Unmute và Play trực tiếp qua postMessage vào iframe phát nhạc (không đụng video nền YouTube)
    const iframes = document.querySelectorAll('#yt-player-target iframe');
    iframes.forEach(iframe => {
      if (iframe && iframe.contentWindow) {
        try {
          iframe.contentWindow.postMessage('{"event":"command","func":"unMute","args":""}', '*');
          iframe.contentWindow.postMessage('{"event":"command","func":"setVolume","args":[100]}', '*');
          iframe.contentWindow.postMessage('{"event":"command","func":"playVideo","args":""}', '*');
        } catch (e) {}
      }
    });

    // 3. Audio HTML5
    if (hostAudio && hostAudio.src) {
      try {
        hostAudio.volume = 1.0;
        const p = hostAudio.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (e) {}
    }
    if (playerAudioEl && playerAudioEl.src) {
      try {
        playerAudioEl.volume = 1.0;
        const p = playerAudioEl.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (e) {}
    }

    const btn = document.getElementById('btn-mpc-unmute');
    if (btn) {
      btn.textContent = '🔊 Đã bật âm thanh';
      btn.classList.add('playing');
    }
  }
  window.forceUnmuteAudio = forceUnmuteAudio;

  /**
   * Xử lý lỗi từ YouTube API
   */
  function handleYTError(code) {
    let msg = `Lỗi phát âm thanh YouTube (Mã lỗi ${code}).`;
    if (code === 101 || code === 150) {
      msg = '⚠️ Video này bị chủ sở hữu chặn phát nhúng trên web khác (Error 150). Hãy dùng video YouTube khác hoặc nạp bài hát mẫu!';
    } else if (code === 100 || code === 2) {
      msg = '⚠️ Không tìm thấy video YouTube hoặc link không hợp lệ!';
    }
    showToast(msg, 'error', 6000);
  }

  /**
   * Phát âm thanh YouTube ẩn bằng Iframe chuẩn kết hợp API (không hiện video trong lúc trả lời)
   */
  function playYouTubeById(ytId, startSec = 0) {
    const target = document.getElementById('yt-player-target');
    if (!target) return;

    const origin = encodeURIComponent(window.location.origin);

    // Tạo iframe 2x2 ẩn để chỉ lấy âm thanh
    target.innerHTML = `
      <iframe
        id="yt-embed-player"
        width="2"
        height="2"
        src="https://www.youtube.com/embed/${ytId}?autoplay=1&start=${startSec}&enablejsapi=1&origin=${origin}&playsinline=1&rel=0"
        title="YouTube Music Quiz Audio"
        frameborder="0"
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture">
      </iframe>
    `;

    // Nếu YouTube API đã tải, bọc đối tượng YT.Player để quản lý trạng thái
    if (window.YT && window.YT.Player) {
      try {
        ytPlayer = new YT.Player('yt-embed-player', {
          events: {
            onReady: (e) => {
              ytReady = true;
              try {
                e.target.unMute();
                e.target.setVolume(100);
                e.target.playVideo();
              } catch (err) {}
            },
            onError: (e) => {
              handleYTError(e.data);
            },
            onStateChange: (e) => {
              if (e.data === 1) { // Đang phát
                const btn = document.getElementById('btn-mpc-unmute');
                if (btn) btn.classList.add('playing');
              }
            }
          }
        });
        window.ytPlayer = ytPlayer;
      } catch (err) {
        console.warn('Lỗi bọc YT.Player:', err);
      }
    }

    // Tự động thử kích hoạt unMute sau khi iframe load
    setTimeout(() => {
      forceUnmuteAudio();
    }, 700);
  }

  /**
   * Phát nhạc thống nhất (hỗ trợ cả YouTube và file Audio, hỗ trợ tua offset cho người vào sau)
   */
  function playTrackAudio(url, mode = 'game', offsetSeconds = 0) {
    if (isDisplay) return;
    currentPlayingUrl = url;

    const playerCard = document.getElementById('unified-music-card');
    const ytWrapper = document.getElementById('mpc-yt-wrapper');
    const unmuteBtn = document.getElementById('btn-mpc-unmute');
    const statusText = document.getElementById('mpc-status-text');
    const statusSub = document.getElementById('mpc-status-sub');
    const stopPrevBtn = document.getElementById('btn-stop-preview');

    if (playerCard) playerCard.style.display = 'block';
    if (stopPrevBtn) stopPrevBtn.style.display = (mode === 'preview') ? 'inline-flex' : 'none';

    if (unmuteBtn) {
      unmuteBtn.style.display = 'inline-flex';
      unmuteBtn.textContent = '🔊 Bật tiếng / Nghe ngay';
      unmuteBtn.classList.remove('playing');
    }

    if (mode === 'preview') {
      if (statusText) statusText.textContent = '🎧 Đang nghe thử nhạc...';
      if (statusSub) statusSub.textContent = 'Bấm "Dừng nghe thử" hoặc bắt đầu chơi';
    } else {
      if (statusText) statusText.textContent = '🎵 Đang phát nhạc...';
      if (statusSub) statusSub.textContent = 'Lắng nghe kỹ để đoán tên bài hát';
    }

    if (window.syncU007 && typeof window.syncU007.setPlay === 'function') {
      window.syncU007.setPlay(true);
    }

    const ytId = extractYouTubeId(url);
    if (ytId) {
      // ── Phát âm thanh YouTube (không hiện video) ──
      if (ytWrapper) ytWrapper.style.display = 'block';

      // Dừng audio HTML5
      if (hostAudio) stopAudio(hostAudio);
      if (playerAudioEl) stopAudio(playerAudioEl);

      const startSeconds = (extractYouTubeStartTime(url) || 0) + Math.max(0, Math.floor(offsetSeconds || 0));
      playYouTubeById(ytId, startSeconds);

    } else {
      // ── Phát file Audio thông thường ──
      if (ytWrapper) ytWrapper.style.display = 'none';
      stopYouTube();

      const activeAudio = isHost ? hostAudio : playerAudioEl;
      if (activeAudio && url) {
        activeAudio.src = url;
        activeAudio.volume = 1.0;
        const safeOffset = Math.max(0, Math.floor(offsetSeconds || 0));
        if (safeOffset > 0) {
          const seekOnLoad = () => {
            try {
              if (!activeAudio.duration || safeOffset < activeAudio.duration) {
                activeAudio.currentTime = safeOffset;
              }
            } catch (e) {}
            activeAudio.removeEventListener('loadedmetadata', seekOnLoad);
          };
          activeAudio.addEventListener('loadedmetadata', seekOnLoad);
        }
        safePlay(activeAudio);
      }
    }
  }

  function stopYouTube() {
    if (ytPlayer && typeof ytPlayer.stopVideo === 'function') {
      try { ytPlayer.stopVideo(); } catch (e) {}
    }
    const target = document.getElementById('yt-player-target');
    if (target) {
      target.innerHTML = '';
    }
    ytPlayer = null;
    window.ytPlayer = null;
    ytReady = false;
  }

  function stopAllGameAudio() {
    if (hostAudio) stopAudio(hostAudio);
    if (playerAudioEl) stopAudio(playerAudioEl);
    if (previewAudioEl) previewAudioEl.pause();
    stopYouTube();
    currentPlayingUrl = null;

    if (window.syncU007 && typeof window.syncU007.setPlay === 'function') {
      window.syncU007.setPlay(false);
    }

    const playerCard = document.getElementById('unified-music-card');
    if (playerCard) playerCard.style.display = 'none';
  }

  /**
   * Nghe thử bài hát trong sảnh chờ
   */
  function previewSong(url) {
    if (currentPlayingUrl === url) {
      stopAllGameAudio();
      showToast('Đã dừng nghe thử', 'info');
      return;
    }
    stopAllGameAudio();

    // Gắn widget phát nhạc vào khu vực sảnh chờ
    mountUnifiedPlayer('mount-lobby-player');
    playTrackAudio(url, 'preview');
    showToast('Đang phát nghe thử 🎵', 'info');
  }
  window.previewSong = previewSong;

  /**
   * Xóa bài hát khỏi danh sách của host
   */
  function removeSong(id) {
    songs = songs.filter(s => s.id !== id);
    renderSongList();
    if (socket) {
      socket.emit('update-songs', { songs });
    }
  }
  window.removeSong = removeSong;

  // ─── Toast Notifications ───────────────────────────────────────────────────

  /**
   * Show a transient toast message.
   * @param {string} message  Text to display.
   * @param {'info'|'success'|'error'|'warning'} type  Visual style.
   * @param {number} duration  How long (ms) before auto-dismiss.
   */
  function showToast(message, type = 'info', duration = 3000) {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.classList.add('removing');
      setTimeout(() => toast.remove(), 300);
    }, duration);
  }

  // ─── Loading Overlay ──────────────────────────────────────────────────────

  let loadingTimeout = null;

  function showLoading(msg = 'Đang xử lý...', timeoutMs = 6000) {
    const el = document.getElementById('loading-overlay');
    if (el) {
      const p = el.querySelector('p');
      if (p) p.textContent = msg;
      el.hidden = false;
      el.style.display = 'flex';
    }
    if (loadingTimeout) {
      clearTimeout(loadingTimeout);
      loadingTimeout = null;
    }
    if (timeoutMs > 0) {
      loadingTimeout = setTimeout(() => {
        hideLoading();
      }, timeoutMs);
    }
  }

  function hideLoading() {
    if (loadingTimeout) {
      clearTimeout(loadingTimeout);
      loadingTimeout = null;
    }
    const el = document.getElementById('loading-overlay');
    if (el) {
      el.hidden = true;
      el.style.display = 'none';
    }
  }

  // ─── Screen Navigation ────────────────────────────────────────────────────

  let cornerWidgetInitDone = false;

  /**
   * Hiển thị / ẩn widget QR & mã phòng ở góc dành cho người vào sau
   */
  function updateCornerJoinWidget(screenId) {
    const widget = document.getElementById('corner-join-widget');
    if (!widget) return;

    if (isDisplay) {
      widget.style.display = 'none';
      return;
    }

    const visibleScreens = [
      'screen-game-host',
      'screen-round-results',
      'screen-player-lobby',
      'screen-game-player',
    ];

    if (roomCode && visibleScreens.includes(screenId)) {
      widget.style.display = 'flex';
      if (!cornerWidgetInitDone) {
        cornerWidgetInitDone = true;
        const isSmallScreen = window.innerWidth < 768;
        widget.classList.toggle('collapsed', isSmallScreen);
        const toggleBtn = document.getElementById('btn-cjw-toggle');
        if (toggleBtn) toggleBtn.textContent = isSmallScreen ? '📱' : '−';
      }
      const codeEl = document.getElementById('cjw-room-code');
      if (codeEl) codeEl.textContent = roomCode;
    } else {
      widget.style.display = 'none';
    }
  }

  /**
   * Switch the visible screen by id. Clears running timers when navigating
   * away from game screens.
   */
  function showScreen(screenId) {
    // Only clear running timer if navigating AWAY from active game screens
    if (screenId !== 'screen-game-host' && screenId !== 'screen-game-player' && screenId !== 'screen-display') {
      if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
      }
    }

    document.querySelectorAll('.screen').forEach(screen => {
      screen.classList.remove('active');
    });

    const target = document.getElementById(screenId);
    if (target) {
      target.classList.add('active');
    }

    updateCornerJoinWidget(screenId);
  }

  // ─── Timer ────────────────────────────────────────────────────────────────

  /**
   * Start a countdown timer that updates every second.
   * Adds warning/danger classes when time is running low.
   */
  function startTimer(duration) {
    timeRemaining = duration;
    updateTimerDisplay();
    if (timerInterval) clearInterval(timerInterval);
    timerInterval = setInterval(() => {
      timeRemaining--;
      updateTimerDisplay();
      if (timeRemaining <= 0) {
        clearInterval(timerInterval);
        timerInterval = null;
      }
    }, 1000);
  }

  function updateTimerDisplay() {
    const displays = document.querySelectorAll('.timer-display');
    displays.forEach(d => {
      d.textContent = timeRemaining;
      d.classList.toggle('warning', timeRemaining <= 10 && timeRemaining > 5);
      d.classList.toggle('danger', timeRemaining <= 5);
    });
    if (window.syncU007 && typeof window.syncU007.setTime === 'function') {
      const dur = currentRoundDuration || 30;
      const elapsed = Math.max(0, dur - timeRemaining);
      window.syncU007.setTime(elapsed, dur);
    }
  }

  // ─── Audio Visualizer ─────────────────────────────────────────────────────

  /**
   * Populate the visualizer container with animated bars.
   */
  function createVisualizerBars() {
    const visualizer = document.getElementById('audio-visualizer');
    if (!visualizer) return;
    visualizer.innerHTML = '';
    for (let i = 0; i < 20; i++) {
      const bar = document.createElement('div');
      bar.className = 'bar';
      bar.style.animationDelay = `${Math.random() * 0.5}s`;
      bar.style.animationDuration = `${0.3 + Math.random() * 0.5}s`;
      visualizer.appendChild(bar);
    }
  }

  /**
   * Sửa lỗi phông chữ tiếng Việt / mojibake (vd: "Biáº¿t" -> "Biết")
   */
  function fixMojibake(str) {
    if (!str) return '';
    for (let i = 0; i < str.length; i++) {
      if (str.charCodeAt(i) > 255) return str;
    }
    try {
      const fixed = decodeURIComponent(escape(str));
      if (fixed !== str && !fixed.includes('\uFFFD')) return fixed;
    } catch (e) {}
    return str;
  }

  /**
   * Chuẩn hoá nhẹ phục vụ so khớp tên ca sĩ/kênh ở client
   */
  function normalizeCompareStr(str) {
    return (str || '')
      .toLowerCase()
      .replace(/[đĐ]/g, 'd')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, '')
      .trim()
      .replace(/\s+/g, '');
  }

  /**
   * Tự động nhận diện và trích xuất CHỈ TÊN BÀI HÁT từ tên file hoặc tiêu đề video
   */
  function extractSongTitleOnly(rawTitle, authorName = '') {
    if (!rawTitle || typeof rawTitle !== 'string') return '';
    let title = rawTitle.trim();
    if (!title) return '';

    title = title.replace(/\.(mp3|wav|ogg|m4a|aac|webm|flac)$/i, '').trim();
    title = title.replace(/^(?:y2mate\.com|snapsave\.io|ssstik\.io|yt1s\.com|ytmp3[\w.]*|savefrom\.net)\s*[-_–—|:]+\s*/i, '').trim();
    title = title.replace(/^\d{1,2}\.\s+(?=\S)/, '').trim();
    title = title.replace(/[_\-\s]*(?:128|192|256|320)\s*kbps$/i, '').replace(/\s*\[[a-zA-Z0-9_-]{11}\]$/, '').trim();

    const metaWordRe = /(?:mv|m\/?v|official|video|audio|lyric|vietsub|engsub|karaoke|ost|nhạc\s*phim|live|cover|remix|visualizer|performance|teaser|tiktok|hot\s*trend|full|hd|4k|prod|ft|feat)/i;
    title = title.replace(/^[\(\[\{【]([^)\]}】]+)[\)\]}】]\s*/g, (m, inner) => (metaWordRe.test(inner) ? '' : m)).trim();

    title = title.replace(/[\(\[\{【]\s*(?:official\b|music\s*video|m\/?v\b|audio\b|lyric|lyrics|vietsub|engsub|sub\s*viet|thuyết\s*minh|karaoke|visualizer|visual\b|live\b|performance|special\s*clip|dance\s*practice|choreography|ost\b|nhạc\s*phim|soundtrack|album\b|track\b|ep\b|single\b|prod\.?\b|produced\s*by|ft\.?\b|feat\.?\b|featuring\b|with\b|ver\.?\b|version\b|original\b|4k\b|hd\b|uhd\b|hq\b|lossless|flac|\d{3,4}p\b|19\d\d\b|20\d\d\b|full\b|uncut|extended|radio\s*edit|beat\b|instrumental)[^)\]}】]*[\)\]}】]/gi, '').trim();
    title = title.replace(/#\S+/g, '').trim();

    const trailingSepMetaRe = /\s*(?:\||\/|[-–—])\s*(?:official\s*(?:music\s*|lyric\s*)?(?:video|mv|m\/?v|audio|visualizer)?|m\/?v|music\s*video|lyric\s*video|lyrics?|audio|visualizer|vietsub(?:\s*\+\s*lyrics?)?|karaoke|ost\b.*|nhạc\s*phim.*|live\s*(?:performance|session)?|special\s*clip|dance\s*practice|prod\.?\s*(?:by\b)?.+|4k|hd)\s*$/i;
    const trailingBareMetaRe = /\s+\b(?:official\s*(?:music\s*)?(?:video|mv|m\/?v|audio)|m\/?v|music\s*video|lyric\s*video|visualizer)\s*$/i;
    let prev;
    do {
      prev = title;
      title = title.replace(trailingSepMetaRe, '').replace(trailingBareMetaRe, '').trim();
    } while (title !== prev);

    const quotedMatch = title.match(/(?:^|[\s\-|:/])['‘“"«]([^'’”"»]{2,80})['’”"»](?=$|[\s\-|:(\[])/);
    if (quotedMatch) {
      const inside = quotedMatch[1].trim();
      const outside = title.replace(quotedMatch[0], '').trim();
      if (outside.length >= 2) {
        title = inside;
      }
    }

    const parts = title.split(/\s+(?:\||[-–—]|_)\s+/).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      const isTopic = /-\s*topic$/i.test(authorName || '');
      const cleanAuthor = (authorName || '')
        .replace(/\b(?:official|music|channel|vevo|entertainment|records|label|studio|media|vn|vietnam|band|tv|topic)\b/gi, '')
        .trim();
      const normAuthor = normalizeCompareStr(cleanAuthor);

      const matchesAuthor = (seg) => {
        if (!normAuthor || normAuthor.length < 2) return false;
        const strippedSeg = seg.replace(/\s+\b(?:ft\.?|feat\.?|featuring|with|x|×)\b.*$/i, '').trim();
        const normSeg = normalizeCompareStr(strippedSeg);
        if (!normSeg || normSeg.length < 2) return false;
        return normAuthor === normSeg || normAuthor.includes(normSeg) || normSeg.includes(normAuthor);
      };

      if (matchesAuthor(parts[0])) {
        title = parts[1];
      } else if (matchesAuthor(parts[parts.length - 1])) {
        title = parts[0];
      } else if (!isTopic) {
        const collabRe = /\s+(?:x|×|&)\s+/i;
        if (collabRe.test(parts[1]) && !collabRe.test(parts[0])) {
          title = parts[0];
        } else {
          title = parts[1];
        }
      }
    }

    title = title
      .replace(/\s+\b(?:ft\.?|feat\.?|featuring|prod\.?\s*(?:by)?)\b.*$/i, '')
      .replace(/^['"“”‘’\s\-|:]+|['"“”‘’\s\-|:]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    return title || rawTitle.trim();
  }

  // ─── Song List Rendering (Host) ───────────────────────────────────────────

  /**
   * Render the host's song list in the lobby. Each song shows its number,
   * title, an optional preview button, and a delete button.
   */
  function renderSongList() {
    const list = document.getElementById('song-list');
    if (!list) return;

    list.innerHTML = songs.map((song, i) => {
      const isYt = !!extractYouTubeId(song.url);
      const cleanTitle = fixMojibake(song.title);
      return `
        <div class="song-item" data-id="${song.id}">
          <span class="song-number">${i + 1}</span>
          <div class="song-info">
            <span class="song-title">${escapeHtml(cleanTitle)}</span>
            <span class="song-badge ${isYt ? 'badge-yt' : 'badge-file'}">
              ${isYt ? '🎥 YouTube' : '🎵 File'}
            </span>
          </div>
          <div class="song-actions">
            ${song.url ? `<button class="btn-icon" onclick="previewSong('${escapeHtml(song.url)}')" title="Nghe thử">▶️</button>` : ''}
            <button class="btn-icon" onclick="removeSong('${song.id}')" title="Xóa">🗑️</button>
          </div>
        </div>
      `;
    }).join('');

    updateStartButton();
  }

  // ─── Player List Rendering ────────────────────────────────────────────────

  /**
   * Update both host and player lobby player lists.
   */
  function renderPlayerLists(players) {
    const hostList = document.getElementById('host-player-list');
    const lobbyList = document.getElementById('lobby-player-list');
    const countEl = document.getElementById('player-count');

    const lobbyHtml = players.map(p =>
      `<span class="player-tag">${escapeHtml(p.name)}</span>`
    ).join('');

    const hostHtml = players.length === 0
      ? '<p class="text-muted">Đang chờ người chơi tham gia...</p>'
      : players.map(p =>
        `<span class="player-tag player-tag-host">
          <span>${escapeHtml(p.name)}</span>
          <button type="button" class="btn-kick-tag" data-kick-id="${escapeHtml(p.id)}" data-kick-name="${escapeHtml(p.name)}" title="Mời ra khỏi phòng">✕</button>
        </span>`
      ).join('');

    if (hostList) hostList.innerHTML = hostHtml;
    if (lobbyList) lobbyList.innerHTML = lobbyHtml;
    if (countEl) countEl.textContent = players.length;
    const fsCountEl = document.getElementById('fs-player-count');
    if (fsCountEl) fsCountEl.textContent = players.length;

    updateStartButton(players);
  }

  /**
   * Enable the start button when there is at least one song (players can also join later via QR).
   */
  function updateStartButton() {
    const btn = document.getElementById('btn-start-game');
    if (!btn) return;

    btn.disabled = !(songs.length > 0);
  }

  // ─── Safe Audio Playback ──────────────────────────────────────────────────

  /**
   * Attempt to play an audio element, catching autoplay restrictions.
   */
  function safePlay(audioEl) {
    if (!audioEl) return;
    const playPromise = audioEl.play();
    if (playPromise !== undefined) {
      playPromise.catch(() => {
        showToast('Nhấn vào màn hình để bật âm thanh 🔊', 'warning', 4000);
        // Set up a one-time click handler to resume playback
        const resumeAudio = () => {
          audioEl.play().catch(() => {});
          document.removeEventListener('click', resumeAudio);
        };
        document.addEventListener('click', resumeAudio);
      });
    }
  }

  /**
   * Stop and reset an audio element.
   */
  function stopAudio(audioEl) {
    if (!audioEl) return;
    audioEl.pause();
    audioEl.currentTime = 0;
    audioEl.removeAttribute('src');
  }

  // ─── File Upload Helper ───────────────────────────────────────────────────

  /**
   * Upload a single audio file to the server, returning the response payload.
   */
  async function uploadFile(file) {
    const formData = new FormData();
    formData.append('audio', file);

    const res = await fetch('/api/upload', { method: 'POST', body: formData });
    if (!res.ok) {
      let errMsg = `Lỗi tải lên (${res.status})`;
      try {
        const errJson = await res.json();
        if (errJson && errJson.error) errMsg = errJson.error;
      } catch (e) {}
      throw new Error(errMsg);
    }
    return res.json(); // { fileName, originalName, url, files: [...] }
  }

  /**
   * Process one or more files: upload concurrently with progress, add to song list, notify server.
   */
  async function handleFiles(files) {
    if (!files || files.length === 0) return;

    // Chuyển FileList thành mảng và lọc các định dạng âm thanh hợp lệ
    const fileList = Array.from(files).filter(f => {
      const name = (f.name || '').toLowerCase();
      return (f.type && f.type.startsWith('audio/')) ||
             /\.(mp3|wav|ogg|m4a|aac|webm|flac)$/i.test(name);
    });

    if (fileList.length === 0) {
      showToast('Vui lòng chọn các file âm thanh hợp lệ (.mp3, .wav, .m4a, .aac, .flac...)', 'warning');
      return;
    }

    const total = fileList.length;
    let completed = 0;
    let successCount = 0;
    const errors = [];

    // Tắt timeout tự đóng để overlay hiển thị liên tục trong quá trình tải nhiều file
    showLoading(`Đang chuẩn bị tải lên ${total} file nhạc...`, 0);

    // Concurrency pool (tối đa 3 file upload song song)
    const CONCURRENCY = Math.min(3, total);
    let currentIndex = 0;

    async function uploadWorker() {
      while (currentIndex < total) {
        const fileIdx = currentIndex++;
        const file = fileList[fileIdx];

        showLoading(`Đang tải lên (${completed + 1}/${total}): ${file.name}`, 0);

        try {
          const data = await uploadFile(file);
          // Ưu tiên tên file gốc từ trình duyệt (chuẩn UTF-8), sửa mojibake và trích xuất chỉ tên bài hát
          const rawName = (file && file.name) ? file.name : (data.originalName || '');
          const cleanName = fixMojibake(rawName);
          const title = extractSongTitleOnly(cleanName);

          songs.push({
            id: generateId(),
            title,
            fileName: data.fileName,
            url: data.url,
            originalName: cleanName,
          });
          successCount++;
        } catch (err) {
          console.error(`Lỗi tải lên file ${file.name}:`, err);
          errors.push(`${file.name}: ${err.message || 'Lỗi không xác định'}`);
        } finally {
          completed++;
          showLoading(`Đã xử lý ${completed}/${total} file nhạc...`, 0);
        }
      }
    }

    const workers = [];
    for (let i = 0; i < CONCURRENCY; i++) {
      workers.push(uploadWorker());
    }
    await Promise.all(workers);

    hideLoading();
    renderSongList();
    socket.emit('update-songs', { songs });

    if (successCount > 0 && errors.length === 0) {
      showToast(`🎉 Đã tải lên thành công toàn bộ ${successCount} bài hát!`, 'success', 3500);
    } else if (successCount > 0 && errors.length > 0) {
      showToast(`Tải thành công ${successCount}/${total} bài hát (${errors.length} file lỗi).`, 'warning', 4500);
    } else if (errors.length > 0) {
      showToast(`Không thể tải lên: ${errors[0]}`, 'error', 4500);
    }
  }

  // ─── QR Code Fetching ─────────────────────────────────────────────────────

  /**
   * Fetch and display the QR code for the given room code.
   */
  async function fetchQRCode(code) {
    try {
      const res = await fetch(`/api/qrcode/${encodeURIComponent(code)}`);
      if (!res.ok) throw new Error('QR fetch failed');
      const data = await res.json();
      const qrImg = document.getElementById('qr-code-img');
      if (qrImg) {
        qrImg.src = data.qrCode;
        qrImg.alt = `QR code for room ${code}`;
      }
      const qrUrl = document.getElementById('qr-join-url');
      if (qrUrl && data.url) {
        qrUrl.textContent = `🔗 Hoặc mở: ${data.url}`;
      }
      const cjwQrImg = document.getElementById('cjw-qr-img');
      if (cjwQrImg && data.qrCode) {
        cjwQrImg.src = data.qrCode;
      }
      const cjwCodeEl = document.getElementById('cjw-room-code');
      if (cjwCodeEl) {
        cjwCodeEl.textContent = code;
      }

      // Populate Display / LED screen QR targets
      const dLobbyQr = document.getElementById('display-lobby-qr-img');
      if (dLobbyQr && data.qrCode) dLobbyQr.src = data.qrCode;
      const dLobbyCode = document.getElementById('display-lobby-room-code');
      if (dLobbyCode) dLobbyCode.textContent = code;
      const dLobbyUrl = document.getElementById('display-lobby-join-url');
      if (dLobbyUrl && data.url) dLobbyUrl.textContent = data.url;

      const dCornerQr = document.getElementById('display-corner-qr-img');
      if (dCornerQr && data.qrCode) dCornerQr.src = data.qrCode;
      const dCornerCode = document.getElementById('display-corner-room-code');
      if (dCornerCode) dCornerCode.textContent = code;
    } catch (err) {
      console.error('Failed to fetch QR code:', err);
    }
  }

  // ─── LED Display Helpers ──────────────────────────────────────────────────

  function setDisplayView(viewId, showCornerQr = false) {
    document.querySelectorAll('#screen-display .display-view').forEach(v => {
      v.classList.remove('active');
    });
    const activeView = document.getElementById(viewId);
    if (activeView) activeView.classList.add('active');

    const cornerQr = document.getElementById('display-corner-qr');
    if (cornerQr) {
      cornerQr.style.display = showCornerQr ? 'flex' : 'none';
    }

    const timerWrap = document.getElementById('display-timer-wrap');
    if (timerWrap) {
      timerWrap.style.display = viewId === 'display-view-active' ? 'flex' : 'none';
    }
  }

  function renderDisplayPlayers(players) {
    const list = players || [];
    const headerCount = document.getElementById('display-player-count');
    if (headerCount) headerCount.textContent = list.length;

    const lobbyTotal = document.getElementById('display-lobby-player-total');
    if (lobbyTotal) lobbyTotal.textContent = list.length;

    const container = document.getElementById('display-lobby-players');
    if (!container) return;

    if (list.length === 0) {
      container.innerHTML = '<p class="text-muted">Đang chờ học sinh quét mã QR...</p>';
      return;
    }

    container.innerHTML = list.map(p =>
      `<span class="player-tag">${escapeHtml(p.name)}</span>`
    ).join('');
  }

  const leaderboardLimits = new Map();
  const leaderboardCache = new Map();

  function getLeaderboardLimit(targetEl) {
    if (!targetEl || !targetEl.id) return 10;
    return leaderboardLimits.get(targetEl.id) || 10;
  }

  function renderDisplayLeaderboard(targetEl, leaderboard, emptyText = 'Chưa có người chơi — Quét QR ở góc để tham gia ngay (0đ)!') {
    if (!targetEl) return;
    const list = leaderboard || [];
    if (targetEl.id) {
      leaderboardCache.set(targetEl.id, { list, emptyText, mode: 'display' });
    }
    if (list.length === 0) {
      targetEl.innerHTML = `<li class="display-empty-msg">${escapeHtml(emptyText)}</li>`;
      return;
    }

    const limit = getLeaderboardLimit(targetEl);
    const visible = list.slice(0, limit);
    const remaining = list.length - visible.length;

    const medals = ['🥇', '🥈', '🥉'];
    let html = visible.map((p, idx) => {
      const rankLabel = idx < 3 ? medals[idx] : `#${idx + 1}`;
      const topClass = idx < 3 ? `top-${idx + 1}` : '';
      const fastHtml = p.fastestTime != null
        ? `<span class="dlb-fast">⚡ ${formatTime(p.fastestTime)}</span>`
        : '';
      return `
        <li class="display-lb-item ${topClass}">
          <div class="dlb-left">
            <span class="dlb-rank">${rankLabel}</span>
            <span class="dlb-name">${escapeHtml(p.name)}</span>
          </div>
          <div class="dlb-right">
            ${fastHtml}
            <span class="dlb-score">${p.score || 0} đ</span>
          </div>
        </li>
      `;
    }).join('');

    if (targetEl.id && (remaining > 0 || limit > 10)) {
      const nextStep = Math.min(10, remaining);
      html += `<li class="lb-expand-row">
        ${remaining > 0 ? `<button type="button" class="btn-lb-more" data-lb-more="${escapeHtml(targetEl.id)}">▼ Xem thêm ${nextStep} người (còn ${remaining})</button>` : ''}
        ${limit > 10 ? `<button type="button" class="btn-lb-more" data-lb-reset="${escapeHtml(targetEl.id)}">▲ Thu gọn Top 10</button>` : ''}
      </li>`;
    }

    targetEl.innerHTML = html;
  }

  function renderDisplayFastestList(targetEl, fastestList, emptyText = '⏳ Đang chờ người đầu tiên đoán đúng...') {
    if (!targetEl) return;
    const list = fastestList || [];
    if (list.length === 0) {
      targetEl.innerHTML = `<p class="display-empty-msg">${escapeHtml(emptyText)}</p>`;
      return;
    }

    const medals = ['🥇', '🥈', '🥉'];
    targetEl.innerHTML = list.map((item, idx) => {
      const rankLabel = idx < 3 ? medals[idx] : `#${idx + 1}`;
      const rankClass = idx < 3 ? `rank-${idx + 1}` : '';
      const playerNameText = item.name || item.playerName || 'Người chơi';
      return `
        <div class="display-fastest-item ${rankClass}">
          <div class="df-left">
            <span class="df-rank">${rankLabel}</span>
            <span class="df-name">${escapeHtml(playerNameText)}</span>
          </div>
          <div class="df-meta">
            <span class="df-time">${formatTime(item.time)}</span>
            <span class="df-points">+${item.score || 0}đ</span>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderDisplayPodium(leaderboard) {
    const podium = document.getElementById('display-gameover-podium');
    if (!podium) return;
    const list = leaderboard || [];
    const medals = ['🥇', '🥈', '🥉'];
    const podiumClasses = ['second', 'first', 'third'];
    const podiumOrder = [1, 0, 2];

    let html = '';
    podiumOrder.forEach((rank, displayIndex) => {
      if (rank < list.length) {
        const p = list[rank];
        const accuracy = p.totalAnswers > 0
          ? ((p.correctAnswers / p.totalAnswers) * 100).toFixed(0)
          : 0;
        html += `
          <div class="podium-player ${podiumClasses[displayIndex]}">
            <div class="medal">${medals[rank]}</div>
            <div class="podium-name">${escapeHtml(p.name)}</div>
            <div class="podium-score">${p.score} điểm</div>
            <div class="podium-accuracy" style="font-size:0.85rem;color:var(--text-secondary,#a0a0cc)">${accuracy}% đúng</div>
          </div>
        `;
      }
    });
    podium.innerHTML = html;
  }

  function syncDisplayState(roomState, syncData) {
    const roundBadge = document.getElementById('display-round-indicator');
    const players = (syncData && syncData.players) || [];
    renderDisplayPlayers(players);

    if (roomState === 'lobby' || roomState === 'playing') {
      if (roundBadge) {
        roundBadge.textContent = roomState === 'playing' ? 'Chuẩn bị bắt đầu...' : 'Sảnh chờ';
      }
      if (roomState === 'playing') {
        renderDisplayFastestList(
          document.getElementById('display-fastest-list'),
          [],
          '⏳ Chuẩn bị sang câu hỏi đầu tiên...'
        );
        renderDisplayLeaderboard(
          document.getElementById('display-live-leaderboard'),
          (syncData && syncData.leaderboard) || []
        );
        setDisplayView('display-view-active', true);
      } else {
        setDisplayView('display-view-lobby', false);
      }
    } else if (roomState === 'round_active' && syncData) {
      currentRound = syncData.round || 1;
      totalRounds = syncData.totalRounds || 1;
      currentRoundDuration = syncData.fullDuration || syncData.duration || 30;
      if (roundBadge) roundBadge.textContent = `Câu ${currentRound} / ${totalRounds}`;

      const hintEl = document.getElementById('display-hint');
      if (hintEl && syncData.hintLength != null) {
        const wordText = syncData.wordCount ? ` (${syncData.wordCount} từ)` : '';
        hintEl.textContent = `💡 Gợi ý: ${syncData.hintLength} chữ cái${wordText}`;
      }

      const counterEl = document.getElementById('display-answered-counter');
      if (counterEl) {
        counterEl.textContent = `Đã trả lời: ${syncData.totalAnswered || 0} / ${syncData.totalPlayers || players.length}`;
      }

      renderDisplayFastestList(document.getElementById('display-fastest-list'), syncData.fastestCorrect || []);
      renderDisplayLeaderboard(document.getElementById('display-live-leaderboard'), syncData.leaderboard || []);
      setDisplayView('display-view-active', true);
      startTimer(syncData.duration || 30);
    } else if (roomState === 'round_ended' && syncData && syncData.roundEndData) {
      renderDisplayRoundEnd(syncData.roundEndData);
    } else if (roomState === 'game_over' && syncData && syncData.gameOverData) {
      renderDisplayGameOver(syncData.gameOverData);
    }
  }

  function renderDisplayRoundEnd(data) {
    const roundBadge = document.getElementById('display-round-indicator');
    if (roundBadge) roundBadge.textContent = `Kết quả câu ${data.round} / ${data.totalRounds}`;

    const answerEl = document.getElementById('display-results-answer');
    if (answerEl) answerEl.textContent = data.correctAnswer || '';

    const results = data.results || [];
    const fastestCorrect = results.filter(r => r.correct);
    const summaryEl = document.getElementById('display-results-summary');
    if (summaryEl) summaryEl.textContent = `${fastestCorrect.length}/${results.length} đúng`;

    renderDisplayFastestList(
      document.getElementById('display-results-fastest'),
      fastestCorrect,
      'Chưa có ai trả lời đúng câu này!'
    );
    renderDisplayLeaderboard(document.getElementById('display-results-leaderboard'), data.leaderboard || []);
    setDisplayView('display-view-results', true);
  }

  function renderDisplayGameOver(data) {
    const roundBadge = document.getElementById('display-round-indicator');
    if (roundBadge) roundBadge.textContent = 'Chung cuộc';

    const leaderboard = (data && data.leaderboard) || [];
    renderDisplayPodium(leaderboard);
    renderDisplayLeaderboard(
      document.getElementById('display-gameover-leaderboard'),
      leaderboard,
      'Chưa có người chơi nào tham gia trận này.'
    );
    setDisplayView('display-view-gameover', false);
  }

  // ─── Round Results Rendering ──────────────────────────────────────────────

  /**
   * Populate the round results screen with individual answers and the leaderboard.
   */
  function renderRoundResults(data) {
    // Correct answer
    const correctEl = document.getElementById('results-correct-answer');
    if (correctEl) correctEl.textContent = `🎵 Đáp án: ${data.correctAnswer || ''}`;

    // Round indicator
    const roundInfo = document.getElementById('results-round-title') || document.getElementById('results-round-info');
    if (roundInfo) roundInfo.textContent = `Kết quả câu ${data.round} / ${data.totalRounds}`;

    // Results table body
    const tbody = document.getElementById('results-body') || document.getElementById('results-table-body');
    if (tbody) {
      tbody.innerHTML = data.results.map((r, i) => {
        let badgeHtml = '';
        let rowClass = '';

        if (!r.answered) {
          badgeHtml = '<span class="badge badge-no-answer">Không trả lời</span>';
        } else if (r.isFirst && r.correct) {
          badgeHtml = '<span class="badge badge-first">🥇 Nhanh nhất!</span>';
          rowClass = 'correct';
        } else if (r.correct) {
          badgeHtml = '<span class="badge badge-correct">Đúng</span>';
          rowClass = 'correct';
        } else {
          badgeHtml = '<span class="badge badge-wrong">Sai</span>';
          rowClass = 'wrong';
        }

        const answerText = r.answered ? escapeHtml(r.answer) : 'Không trả lời';
        const timeText = r.answered ? formatTime(r.time) : '-';
        const playerIdVal = r.id || r.playerId || '';
        const playerDisplayName = r.name || r.playerName || 'Người chơi';
        const kickBtnHtml = (isHost && playerIdVal)
          ? ` <button type="button" class="btn-kick-inline" data-kick-id="${escapeHtml(playerIdVal)}" data-kick-name="${escapeHtml(playerDisplayName)}" title="Kick khỏi phòng">🚫</button>`
          : '';

        return `
          <tr class="${rowClass}">
            <td>${i + 1}</td>
            <td>${escapeHtml(playerDisplayName)}${kickBtnHtml}</td>
            <td>${answerText}</td>
            <td>${badgeHtml}</td>
            <td>${timeText}</td>
            <td>${r.score || 0}</td>
          </tr>
        `;
      }).join('');
    }

    // Leaderboard sidebar (Top 10 mặc định, mở rộng +10 người mỗi lần bấm)
    const lbList = document.getElementById('leaderboard-list') || document.getElementById('results-leaderboard');
    if (lbList) {
      const fullLb = data.leaderboard || [];
      if (lbList.id) {
        leaderboardCache.set(lbList.id, { list: fullLb, mode: 'mini' });
      }
      const limit = getLeaderboardLimit(lbList);
      const visibleLb = fullLb.slice(0, limit);
      const remaining = fullLb.length - visibleLb.length;
      let lbHtml = visibleLb.map(p =>
        `<li><span class="lb-name">${escapeHtml(p.name)}</span><span class="lb-score">${p.score} điểm</span></li>`
      ).join('');
      if (lbList.id && (remaining > 0 || limit > 10)) {
        const nextStep = Math.min(10, remaining);
        lbHtml += `<li class="lb-expand-row">
          ${remaining > 0 ? `<button type="button" class="btn-lb-more" data-lb-more="${escapeHtml(lbList.id)}">▼ Xem thêm ${nextStep} người (còn ${remaining})</button>` : ''}
          ${limit > 10 ? `<button type="button" class="btn-lb-more" data-lb-reset="${escapeHtml(lbList.id)}">▲ Thu gọn Top 10</button>` : ''}
        </li>`;
      }
      lbList.innerHTML = lbHtml;
    }

    // Show continue & end-game buttons only for host
    const btnContinue = document.getElementById('btn-continue');
    if (btnContinue) {
      btnContinue.style.display = isHost ? '' : 'none';
    }
    const btnEndGameResults = document.getElementById('btn-end-game-results');
    if (btnEndGameResults) {
      btnEndGameResults.style.display = isHost ? '' : 'none';
    }
    const waitingText = document.querySelector('.waiting-text');
    if (waitingText) {
      waitingText.style.display = isHost ? 'none' : '';
    }
  }

  // ─── Game Over Rendering ──────────────────────────────────────────────────

  /**
   * Build the podium (top 3) and full leaderboard for the game-over screen.
   */
  function renderGameOver(data) {
    const { leaderboard, totalRounds: rounds } = data;

    // ── Podium ──
    const podium = document.getElementById('podium-container') || document.getElementById('podium');
    if (podium) {
      const medals = ['🥇', '🥈', '🥉'];
      const podiumClasses = ['second', 'first', 'third'];
      const podiumOrder = [1, 0, 2]; // display order: 2nd, 1st, 3rd

      let html = '';
      podiumOrder.forEach((rank, displayIndex) => {
        if (rank < leaderboard.length) {
          const p = leaderboard[rank];
          const accuracy = p.totalAnswers > 0
            ? ((p.correctAnswers / p.totalAnswers) * 100).toFixed(0)
            : 0;
          const posClass = podiumClasses[displayIndex];
          html += `
            <div class="podium-player ${posClass}">
              <div class="medal">${medals[rank]}</div>
              <div class="podium-name">${escapeHtml(p.name)}</div>
              <div class="podium-score">${p.score} điểm</div>
              <div class="podium-accuracy" style="font-size:0.85rem;color:var(--text-secondary,#a0a0cc)">${accuracy}% đúng</div>
            </div>
          `;
        }
      });
      podium.innerHTML = html;
    }

    // ── Full Leaderboard Table ──
    const tableTbody = document.getElementById('final-leaderboard-body');
    if (tableTbody) {
      tableTbody.innerHTML = leaderboard.map((p, i) => {
        const accuracy = p.totalAnswers > 0
          ? ((p.correctAnswers / p.totalAnswers) * 100).toFixed(0)
          : 0;
        return `
          <tr>
            <td>${i + 1}</td>
            <td>${escapeHtml(p.name)}</td>
            <td>${p.score}</td>
            <td>${p.correctAnswers} / ${p.totalAnswers}</td>
            <td>${accuracy}%</td>
            <td>${formatTime(p.fastestTime)}</td>
          </tr>
        `;
      }).join('');
    }

    // Round count display
    const roundsEl = document.getElementById('total-rounds-played');
    if (roundsEl) roundsEl.textContent = rounds || totalRounds;
  }

  // ─── Host Answer Tracker ──────────────────────────────────────────────────

  /**
   * Render the list of players and their answer status during a round (host view).
   */
  function renderAnswerStatus(players, answeredSet) {
    const list = document.getElementById('answer-status-list');
    if (!list) return;

    list.innerHTML = players.map(p => {
      const answered = answeredSet && answeredSet.has(p.id);
      return `
        <div class="answer-status-item ${answered ? 'answered' : 'waiting'}">
          <span>${escapeHtml(p.name)}</span>
          <span class="answer-status-actions">
            <span>${answered ? '✅' : '⏳'}</span>
            <button type="button" class="btn-kick-inline" data-kick-id="${escapeHtml(p.id)}" data-kick-name="${escapeHtml(p.name)}" title="Kick khỏi phòng">🚫</button>
          </span>
        </div>
      `;
    }).join('');
  }

  // ─── Application Initialisation ───────────────────────────────────────────

  function initApp() {
    hideLoading();

    // ── Theme Manager (Christmas default + Cosmic / Sunset / Ocean + Snowfall) ──
    const THEME_META = {
      christmas: { icon: '🎄', label: 'Giáng Sinh' },
      cosmic: { icon: '🌌', label: 'Vũ trụ Neon' },
      sunset: { icon: '🌅', label: 'Hoàng hôn' },
      ocean: { icon: '🌊', label: 'Đại dương' },
    };

    let currentTheme = 'christmas';
    let currentBgBlur = 17;
    let liteBgMode = false;
    let snowRaf = 0;
    let snowFlakes = [];
    let snowLastFrame = 0;

    function stopSnow() {
      if (snowRaf) {
        cancelAnimationFrame(snowRaf);
        snowRaf = 0;
      }
      const cv = document.getElementById('christmas-snow');
      if (cv) {
        const ctx = cv.getContext('2d');
        if (ctx) ctx.clearRect(0, 0, cv.width, cv.height);
      }
    }

    function startSnow() {
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      const cv = document.getElementById('christmas-snow');
      if (!cv) return;
      const ctx = cv.getContext('2d');
      if (!ctx) return;

      function sizeSnow() {
        cv.width = window.innerWidth || 1280;
        cv.height = window.innerHeight || 720;
        const count = cv.width < 640 ? 22 : 36;
        if (snowFlakes.length !== count) {
          snowFlakes = Array.from({ length: count }, () => ({
            x: Math.random() * cv.width,
            y: Math.random() * cv.height,
            r: 1.2 + Math.random() * 2.4,
            vy: 0.9 + Math.random() * 1.8,
            vx: (Math.random() - 0.5) * 0.8,
            alpha: 0.35 + Math.random() * 0.5,
            phase: Math.random() * Math.PI * 2,
          }));
        }
      }

      sizeSnow();
      if (!cv._resizeBound) {
        cv._resizeBound = true;
        window.addEventListener('resize', () => {
          if (currentTheme === 'christmas') sizeSnow();
        });
      }

      if (snowRaf) cancelAnimationFrame(snowRaf);
      snowLastFrame = 0;
      function tickSnow(now) {
        if (currentTheme !== 'christmas') {
          snowRaf = 0;
          return;
        }
        // Throttle snowfall to ~30 FPS for crisp 60 FPS UI headroom
        if (!document.hidden && (!snowLastFrame || now - snowLastFrame >= 33)) {
          snowLastFrame = now;
          ctx.clearRect(0, 0, cv.width, cv.height);
          ctx.fillStyle = 'rgba(255, 250, 240, 0.72)';
          ctx.beginPath();
          for (let i = 0; i < snowFlakes.length; i++) {
            const f = snowFlakes[i];
            f.phase += 0.03;
            f.y += f.vy;
            f.x += f.vx + Math.sin(f.phase) * 0.5;
            if (f.y > cv.height + 6) {
              f.y = -6;
              f.x = Math.random() * cv.width;
            }
            if (f.x < -6) f.x = cv.width + 6;
            if (f.x > cv.width + 6) f.x = -6;
            ctx.moveTo(f.x + f.r, f.y);
            ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
          }
          ctx.fill();
        }
        snowRaf = requestAnimationFrame(tickSnow);
      }
      snowRaf = requestAnimationFrame(tickSnow);
    }

    function applyTheme(themeName, broadcast = false) {
      const valid = THEME_META[themeName] ? themeName : 'christmas';
      currentTheme = valid;
      document.documentElement.dataset.theme = valid;

      try {
        localStorage.setItem('mq_theme', valid);
      } catch (e) {}

      const iconEl = document.getElementById('theme-toggle-icon');
      if (iconEl) iconEl.textContent = THEME_META[valid].icon;

      document.querySelectorAll('.theme-option').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.themeChoice === valid);
      });

      const bgYtHost = document.getElementById('christmas-bg-yt');
      const useFullVideo = !liteBgMode && (isDisplay || isHost || window.innerWidth >= 768);
      if (valid === 'christmas') {
        startSnow();
        if (bgYtHost && useFullVideo) {
          if (!bgYtHost.querySelector('iframe')) {
            const ytBgId = '5DKUqya8IRw';
            bgYtHost.innerHTML = `<iframe id="christmas-bg-yt-iframe" src="https://www.youtube.com/embed/${ytBgId}?autoplay=1&mute=1&loop=1&playlist=${ytBgId}&controls=0&rel=0&modestbranding=1&iv_load_policy=3&disablekb=1&fs=0&playsinline=1&vq=medium" title="Christmas Background" allow="autoplay; encrypted-media" referrerpolicy="strict-origin-when-cross-origin" tabindex="-1"></iframe>`;
          }
        } else if (bgYtHost) {
          bgYtHost.innerHTML = '';
        }
      } else {
        stopSnow();
        if (bgYtHost) {
          bgYtHost.innerHTML = '';
        }
      }

      if (typeof window.syncContourTheme === 'function') {
        window.syncContourTheme();
      }

      if (broadcast && socket && isHost && roomCode) {
        socket.emit('set-theme', { theme: valid });
      }
    }

    function applyBgBlur(blurVal, broadcast = false) {
      const clamped = Math.max(0, Math.min(24, Math.round(Number(blurVal) || 0)));
      currentBgBlur = clamped;
      document.documentElement.style.setProperty('--bg-video-blur', `${clamped}px`);

      try {
        localStorage.setItem('mq_bg_blur', String(clamped));
      } catch (e) {}

      const blurInput = document.getElementById('input-bg-blur');
      if (blurInput) blurInput.value = String(clamped);
      const blurValEl = document.getElementById('bg-blur-value');
      if (blurValEl) blurValEl.textContent = `${clamped}px`;

      if (broadcast && socket && isHost && roomCode) {
        socket.emit('set-bg-blur', { blur: clamped });
      }
    }

    // Khởi tạo theme, độ mờ video & chế độ siêu mượt đã lưu
    let savedTheme = 'christmas';
    let savedBlur = 17;
    try {
      savedTheme = localStorage.getItem('mq_theme') || 'christmas';
      const storedBlur = localStorage.getItem('mq_bg_blur');
      if (storedBlur !== null && storedBlur !== '') savedBlur = Number(storedBlur);
      liteBgMode = localStorage.getItem('mq_lite_bg') === '1';
    } catch (e) {}
    const toggleLiteBg = document.getElementById('toggle-lite-bg');
    if (toggleLiteBg) {
      toggleLiteBg.checked = liteBgMode;
      toggleLiteBg.addEventListener('change', () => {
        liteBgMode = !!toggleLiteBg.checked;
        try { localStorage.setItem('mq_lite_bg', liteBgMode ? '1' : '0'); } catch (e) {}
        applyTheme(currentTheme, false);
        showToast(liteBgMode ? '⚡ Đã bật chế độ siêu mượt (ảnh nền tĩnh)!' : '🎬 Đã bật lại video nền động!', 'info', 2200);
      });
    }
    applyTheme(savedTheme, false);
    applyBgBlur(savedBlur, false);

    // Thanh kéo độ mờ video nền
    const inputBgBlur = document.getElementById('input-bg-blur');
    if (inputBgBlur) {
      let blurEmitTimer = null;
      inputBgBlur.addEventListener('input', () => {
        const val = Number(inputBgBlur.value);
        applyBgBlur(val, false);
        clearTimeout(blurEmitTimer);
        blurEmitTimer = setTimeout(() => {
          if (socket && isHost && roomCode) {
            socket.emit('set-bg-blur', { blur: currentBgBlur });
          }
        }, 100);
      });
    }

    // Nút mở menu chọn chủ đề
    const btnThemeToggle = document.getElementById('btn-theme-toggle');
    const themeMenu = document.getElementById('theme-menu');
    if (btnThemeToggle && themeMenu) {
      btnThemeToggle.addEventListener('click', (e) => {
        e.stopPropagation();
        themeMenu.hidden = !themeMenu.hidden;
      });
      themeMenu.querySelectorAll('.theme-option').forEach((btn) => {
        btn.addEventListener('click', () => {
          const chosen = btn.dataset.themeChoice;
          applyTheme(chosen, true);
          themeMenu.hidden = true;
          showToast(`${THEME_META[chosen].icon} Đã chuyển sang chủ đề ${THEME_META[chosen].label}!`, 'info', 2200);
        });
      });
      document.addEventListener('click', (e) => {
        if (!themeMenu.hidden && !e.target.closest('#theme-switcher')) {
          themeMenu.hidden = true;
        }
      });
    }

    // Đồng bộ theme & độ mờ video giữa các tab trên cùng máy (vd: Laptop Host <-> LED Display)
    window.addEventListener('storage', (e) => {
      if (e.key === 'mq_theme' && e.newValue && THEME_META[e.newValue]) {
        applyTheme(e.newValue, false);
      } else if (e.key === 'mq_bg_blur' && e.newValue !== null) {
        applyBgBlur(Number(e.newValue), false);
      }
    });

    // Connect to the Socket.IO server (ưu tiên WebSocket trực tiếp để tối ưu 150+ học sinh)
    socket = io({ transports: ['websocket', 'polling'] });

    // Cache audio element references
    hostAudio = document.getElementById('host-audio');
    playerAudioEl = document.getElementById('player-audio');

    // Track players and answered set for host answer status rendering
    let currentPlayers = [];
    let answeredPlayers = new Set();

    // ── URL Parameter: display mode or auto-join ──
    const urlParams = new URLSearchParams(window.location.search);
    const displayCode = urlParams.get('display');
    const joinCode = urlParams.get('join') || urlParams.get('room');

    let displayQrFetchedFor = '';

    function emitJoinDisplay() {
      if (!isDisplay || !roomCode) return;
      showLoading('Đang đồng bộ màn hình LED...');
      socket.emit('join-display', { roomCode }, (response) => {
        hideLoading();
        if (response && response.success) {
          if (response.theme) applyTheme(response.theme, false);
          if (typeof response.bgBlur === 'number') applyBgBlur(response.bgBlur, false);
          if (displayQrFetchedFor !== roomCode) {
            displayQrFetchedFor = roomCode;
            fetchQRCode(roomCode);
          }
          currentPlayers = (response.syncData && response.syncData.players) || [];
          syncDisplayState(response.roomState, response.syncData);
        } else {
          const errEl = document.getElementById('display-error-message');
          if (errEl) errEl.textContent = response?.error || 'Phòng không tồn tại hoặc đã kết thúc.';
          setDisplayView('display-view-error', false);
        }
      });
    }

    function connectDisplayMode(code) {
      isDisplay = true;
      isHost = false;
      roomCode = (code || '').trim().toUpperCase();
      document.body.classList.add('display-mode');
      stopAllGameAudio();
      showScreen('screen-display');

      if (socket.connected) {
        emitJoinDisplay();
      } else {
        showLoading('Đang kết nối tới server...');
      }
    }

    if (displayCode) {
      connectDisplayMode(displayCode);
    } else if (joinCode) {
      const codeInput = document.getElementById('input-room-code');
      if (codeInput) codeInput.value = joinCode.toUpperCase();
      showScreen('screen-player-join');
    }

    // ── Open Display / LED Screen (HDMI Extend) ──
    function openDisplayScreen() {
      if (!roomCode) {
        showToast('Chưa có mã phòng để mở màn hình LED.', 'warning');
        return;
      }
      if (displayWindow && !displayWindow.closed) {
        try { displayWindow.focus(); } catch (e) {}
        showToast('📺 Đã chuyển tiêu điểm sang tab Màn hình LED!', 'info', 2500);
        return;
      }
      const displayUrl = `${window.location.origin}/?display=${encodeURIComponent(roomCode)}`;
      displayWindow = window.open(displayUrl, `music_quiz_led_${roomCode}`);
      if (!displayWindow) {
        if (navigator.clipboard) {
          navigator.clipboard.writeText(displayUrl).catch(() => {});
        }
        showToast('Trình duyệt chặn mở tab mới! Đã copy link màn hình LED để bạn mở thủ công.', 'warning', 5000);
      } else {
        try { displayWindow.focus(); } catch (e) {}
        showToast('📺 Đã mở Màn hình LED! Kéo tab mới sang màn hình LED rồi bấm Toàn màn hình.', 'success', 4500);
      }
    }

    const btnOpenDisplay = document.getElementById('btn-open-display');
    if (btnOpenDisplay) {
      btnOpenDisplay.addEventListener('click', openDisplayScreen);
    }

    const btnOpenDisplayGame = document.getElementById('btn-open-display-game');
    if (btnOpenDisplayGame) {
      btnOpenDisplayGame.addEventListener('click', openDisplayScreen);
    }

    const btnDisplayFullscreen = document.getElementById('btn-display-fullscreen');
    if (btnDisplayFullscreen) {
      btnDisplayFullscreen.addEventListener('click', () => {
        try {
          if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
            document.documentElement.requestFullscreen().catch(() => {});
          } else if (document.fullscreenElement && document.exitFullscreen) {
            document.exitFullscreen().catch(() => {});
          }
        } catch (e) {}
      });
      document.addEventListener('fullscreenchange', () => {
        btnDisplayFullscreen.textContent = document.fullscreenElement ? '🗗 Thoát toàn màn hình' : '⛶ Toàn màn hình';
      });
    }

    // ════════════════════════════════════════════════════════════════════════
    //  BUTTON EVENT LISTENERS
    // ════════════════════════════════════════════════════════════════════════

    // ── Preset Christmas Playlist (15 bài hát có sẵn khi tạo phòng) ──
    const PRESET_CHRISTMAS_SONGS = [
      { title: 'Jingle Bell rock', url: 'https://youtu.be/nIhs1T7OcZg' },
      { title: 'Feliz Navidad', url: 'https://youtu.be/cRbLtqbPYjU' },
      { title: 'All I want for Christmas is you', url: 'https://youtu.be/RmUWWVZw28E' },
      { title: 'Santa tell me', url: 'https://youtu.be/_2p2pFUoS5c' },
      { title: 'Let it snow', url: 'https://youtu.be/Km-Nlo5bgCQ' },
      { title: "It's Beginning To Look A Lot Like Christmas", url: 'https://youtu.be/DiDlmn2tHWM' },
      { title: 'Jingle bells', url: 'https://youtu.be/ZAsUZ7ASVrI' },
      { title: 'We wish you a Merry Christmas', url: 'https://youtu.be/g-OF7KGyDis' },
      { title: "It's the most wonderful time of the year", url: 'https://youtu.be/wcddNN9gwiw' },
      { title: 'Underneath the tree', url: 'https://youtu.be/YZeyfZRDGFs' },
      { title: 'White Christmas', url: 'https://youtu.be/l47VL-0fu5E' },
      { title: 'Mistletoe', url: 'https://youtu.be/LUjn3RpkcKY' },
      { title: 'Hallelujah', url: 'https://youtu.be/Gwcb70P6aMk' },
      { title: 'Last Christmas', url: 'https://youtu.be/KhqNTjbQ71A' },
      { title: "Rockin' around the Christmas Tree", url: 'https://youtu.be/1qYz7rfgLWE' },
    ];

    function loadPresetSongs(notify = false) {
      let added = 0;
      PRESET_CHRISTMAS_SONGS.forEach((item) => {
        if (!songs.some(s => s.title.toLowerCase() === item.title.toLowerCase())) {
          songs.push({
            id: generateId(),
            title: item.title,
            fileName: '',
            url: item.url,
            originalName: item.title,
          });
          added++;
        }
      });
      renderSongList();
      if (socket && isHost) {
        socket.emit('update-songs', { songs });
      }
      if (notify) {
        showToast(
          added > 0 ? `🎄 Đã nạp sẵn ${added} bài hát Giáng Sinh!` : '🎄 Đã có đủ 15 bài hát Giáng Sinh trong danh sách!',
          'success'
        );
      }
    }

    // ── Home Screen ──

    const btnCreateRoom = document.getElementById('btn-create-room');
    if (btnCreateRoom) {
      btnCreateRoom.addEventListener('click', () => {
        showLoading();
        socket.emit('create-room', (response) => {
          hideLoading();
          if (response && response.success) {
            isHost = true;
            roomCode = response.roomCode;

            // Display room code in the lobby
            const codeDisplay = document.getElementById('room-code-display');
            if (codeDisplay) codeDisplay.textContent = roomCode;

            // Tự động nạp sẵn 15 bài hát Giáng Sinh
            songs = [];
            loadPresetSongs(true);

            // Đồng bộ theme & độ mờ video hiện tại của chủ phòng lên server
            socket.emit('set-theme', { theme: currentTheme });
            socket.emit('set-bg-blur', { blur: currentBgBlur });

            // Fetch and prepare QR code
            fetchQRCode(roomCode);

            showScreen('screen-host-lobby');
          } else {
            showToast('Không thể tạo phòng. Thử lại!', 'error');
          }
        });
      });
    }

    const btnJoinRoom = document.getElementById('btn-join-room');
    if (btnJoinRoom) {
      btnJoinRoom.addEventListener('click', () => {
        showScreen('screen-player-join');
      });
    }

    // ── Host Lobby ──

    const btnCopyCode = document.getElementById('btn-copy-code');
    if (btnCopyCode) {
      btnCopyCode.addEventListener('click', () => {
        if (navigator.clipboard && roomCode) {
          navigator.clipboard.writeText(roomCode).then(() => {
            showToast('Đã copy mã phòng!', 'success');
          }).catch(() => {
            showToast('Không thể copy. Hãy copy thủ công.', 'error');
          });
        }
      });
    }

    const btnToggleQr = document.getElementById('btn-toggle-qr');
    if (btnToggleQr) {
      btnToggleQr.addEventListener('click', () => {
        const qrImg = document.getElementById('qr-code-img');
        const qrUrl = document.getElementById('qr-join-url');
        if (qrImg) {
          const isVisible = qrImg.classList.toggle('visible');
          btnToggleQr.textContent = isVisible ? '📱 Ẩn QR' : '📱 Hiện QR';
          if (qrUrl) qrUrl.style.display = isVisible ? 'block' : 'none';
        }
      });
    }

    // ── Fullscreen QR & Room Code Modal ──
    const btnFullscreenQr = document.getElementById('btn-fullscreen-qr');
    const modalFsQr = document.getElementById('modal-fullscreen-qr');
    const btnCloseFsQr = document.getElementById('btn-close-fs-qr');
    const btnCopyFsCode = document.getElementById('btn-copy-fs-code');

    function openFullscreenQr(useBrowserFullscreen = true) {
      if (!modalFsQr) return;
      const fsRoomCode = document.getElementById('fs-room-code');
      const fsQrImg = document.getElementById('fs-qr-img');
      const fsJoinUrl = document.getElementById('fs-join-url');
      const fsPlayerCount = document.getElementById('fs-player-count');
      const mainQrImg = document.getElementById('qr-code-img');
      const cjwQrImg = document.getElementById('cjw-qr-img');
      const mainJoinUrl = document.getElementById('qr-join-url');
      const hostList = document.getElementById('host-player-list');

      if (fsRoomCode) fsRoomCode.textContent = roomCode || '------';
      const qrSrc = (mainQrImg && mainQrImg.src) ? mainQrImg.src : (cjwQrImg && cjwQrImg.src ? cjwQrImg.src : '');
      if (fsQrImg && qrSrc) fsQrImg.src = qrSrc;
      if (fsJoinUrl) {
        fsJoinUrl.textContent = (mainJoinUrl && mainJoinUrl.textContent)
          ? mainJoinUrl.textContent
          : (window.location.origin + '/?room=' + roomCode);
      }
      if (fsPlayerCount) {
        const pCount = currentPlayers.length || (hostList ? hostList.children.length : 0);
        fsPlayerCount.textContent = pCount;
      }

      modalFsQr.style.display = 'flex';

      // Trải nghiệm toàn màn hình mượt mà nếu trình duyệt cho phép (chỉ khi mở từ lobby)
      if (useBrowserFullscreen) {
        try {
          if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
            document.documentElement.requestFullscreen().catch(() => {});
          }
        } catch (e) {}
      }
    }

    // ── Corner Join Widget Controls ──
    const btnCjwToggle = document.getElementById('btn-cjw-toggle');
    if (btnCjwToggle) {
      btnCjwToggle.addEventListener('click', () => {
        const widget = document.getElementById('corner-join-widget');
        if (!widget) return;
        const isCollapsed = widget.classList.toggle('collapsed');
        btnCjwToggle.textContent = isCollapsed ? '📱' : '−';
      });
    }

    const btnCjwCopy = document.getElementById('btn-cjw-copy');
    if (btnCjwCopy) {
      btnCjwCopy.addEventListener('click', () => {
        if (navigator.clipboard && roomCode) {
          navigator.clipboard.writeText(roomCode).then(() => {
            showToast('Đã copy mã phòng!', 'success');
          }).catch(() => {
            showToast('Không thể copy. Hãy copy thủ công.', 'error');
          });
        }
      });
    }

    const cjwQrBox = document.getElementById('cjw-qr-box');
    if (cjwQrBox) {
      cjwQrBox.addEventListener('click', () => {
        openFullscreenQr(false);
      });
    }

    function closeFullscreenQr() {
      if (!modalFsQr) return;
      modalFsQr.style.display = 'none';
      try {
        if (document.fullscreenElement && document.exitFullscreen) {
          document.exitFullscreen().catch(() => {});
        }
      } catch (e) {}
    }

    if (btnFullscreenQr) {
      btnFullscreenQr.addEventListener('click', openFullscreenQr);
    }
    if (btnCloseFsQr) {
      btnCloseFsQr.addEventListener('click', closeFullscreenQr);
    }
    if (modalFsQr) {
      modalFsQr.addEventListener('click', (e) => {
        if (e.target === modalFsQr) {
          closeFullscreenQr();
        }
      });
    }
    if (btnCopyFsCode) {
      btnCopyFsCode.addEventListener('click', () => {
        if (navigator.clipboard && roomCode) {
          navigator.clipboard.writeText(roomCode).then(() => {
            showToast('Đã copy mã phòng!', 'success');
          }).catch(() => {
            showToast('Không thể copy.', 'error');
          });
        }
      });
    }

    // Nhấn phím Escape để đóng nhanh màn hình QR phóng to
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modalFsQr && modalFsQr.style.display !== 'none') {
        closeFullscreenQr();
      }
    });

    // ── Ẩn / Hiện danh sách bài hát (Bảo mật khi trình chiếu) ──
    const btnToggleSongList = document.getElementById('btn-toggle-song-list');
    const songListEl = document.getElementById('song-list');
    const songListNotice = document.getElementById('song-list-hidden-notice');
    let isSongListHidden = false;

    if (btnToggleSongList) {
      btnToggleSongList.addEventListener('click', () => {
        isSongListHidden = !isSongListHidden;
        if (songListEl) {
          songListEl.style.display = isSongListHidden ? 'none' : 'flex';
        }
        if (songListNotice) {
          songListNotice.style.display = isSongListHidden ? 'block' : 'none';
        }
        btnToggleSongList.textContent = isSongListHidden ? '👁️ Hiện danh sách' : '👁️ Ẩn danh sách';
        btnToggleSongList.classList.toggle('btn-secondary', isSongListHidden);
        btnToggleSongList.classList.toggle('btn-ghost', !isSongListHidden);
        showToast(isSongListHidden ? 'Đã ẩn danh sách bài hát (Bảo mật)' : 'Đã hiện danh sách bài hát', 'info', 2000);
      });
    }

    // ── File Upload (drag & drop + click) ──

    const uploadArea = document.getElementById('upload-area');
    const fileInput = document.getElementById('file-input');

    if (uploadArea && fileInput) {
      // Click to open file picker
      uploadArea.addEventListener('click', () => fileInput.click());

      // Drag events
      uploadArea.addEventListener('dragenter', (e) => {
        e.preventDefault();
        uploadArea.classList.add('dragover');
      });
      uploadArea.addEventListener('dragover', (e) => {
        e.preventDefault();
        uploadArea.classList.add('dragover');
      });
      uploadArea.addEventListener('dragleave', () => {
        uploadArea.classList.remove('dragover');
      });
      uploadArea.addEventListener('drop', (e) => {
        e.preventDefault();
        uploadArea.classList.remove('dragover');
        const files = e.dataTransfer.files;
        handleFiles(files);
      });

      // File input change
      fileInput.addEventListener('change', () => {
        handleFiles(fileInput.files);
        fileInput.value = ''; // Reset so the same file can be re-selected
      });
    }

    // ── Manual Song Entry & YouTube Auto-fetch ──

    const btnAddManual = document.getElementById('btn-add-manual');
    if (btnAddManual) {
      btnAddManual.addEventListener('click', async () => {
        const titleInput = document.getElementById('manual-song-title') || document.getElementById('input-song-title');
        const urlInput = document.getElementById('manual-song-url') || document.getElementById('input-song-url');
        let title = titleInput ? titleInput.value.trim() : '';
        let url = urlInput ? urlInput.value.trim() : '';

        // Tự động hoán đổi nếu người dùng dán nhầm link vào ô Tên bài hát
        if (!url && extractYouTubeId(title)) {
          url = title;
          title = '';
          if (urlInput) urlInput.value = url;
          if (titleInput) titleInput.value = '';
        }

        if (!title && !url) {
          showToast('Vui lòng nhập tên bài hát hoặc dán link YouTube.', 'warning');
          return;
        }

        // Nếu có link YouTube mà chưa có tên bài hát, tự động lấy tiêu đề từ YouTube
        if (!title && extractYouTubeId(url)) {
          showLoading('Đang nhận diện bài hát từ YouTube...');
          try {
            const res = await fetch(`/api/youtube-info?url=${encodeURIComponent(url)}`);
            const ytData = await res.json();
            if (ytData.success && ytData.title) {
              title = ytData.title;
              showToast(`Đã nhận diện: ${title}`, 'success');
            }
          } catch (e) {
            console.warn('Lỗi lấy tên từ YouTube:', e);
          } finally {
            hideLoading();
          }
        }

        if (!title) {
          showToast('Vui lòng nhập tên bài hát (đáp án đúng).', 'warning');
          return;
        }

        songs.push({
          id: generateId(),
          title,
          fileName: '',
          url: url || '',
          originalName: title,
        });

        if (titleInput) titleInput.value = '';
        if (urlInput) urlInput.value = '';
        lastAutoDetectedTitle = '';

        renderSongList();
        socket.emit('update-songs', { songs });
        showToast(`Đã thêm bài hát: "${title}"`, 'success');
      });

      // Tự động nhận diện CHỈ TÊN BÀI HÁT khi dán link YouTube vào ô URL hoặc ô Tên bài
      const urlInputEl = document.getElementById('manual-song-url') || document.getElementById('input-song-url');
      const titleInputEl = document.getElementById('manual-song-title') || document.getElementById('input-song-title');
      let ytDetectTimer = null;
      let ytDetectSeq = 0;

      async function autoDetectYouTubeTitle(rawUrl) {
        const uVal = (rawUrl || '').trim();
        if (!uVal || !extractYouTubeId(uVal)) return;
        const currentTitle = titleInputEl ? titleInputEl.value.trim() : '';
        if (currentTitle && currentTitle !== lastAutoDetectedTitle) return;

        const seq = ++ytDetectSeq;
        const origPlaceholder = titleInputEl ? titleInputEl.placeholder : '';
        if (titleInputEl) titleInputEl.placeholder = '⏳ Đang nhận diện tên bài hát...';
        try {
          const res = await fetch(`/api/youtube-info?url=${encodeURIComponent(uVal)}`);
          const ytData = await res.json();
          if (seq !== ytDetectSeq) return;
          if (ytData.success && ytData.title && titleInputEl) {
            const latestTitle = titleInputEl.value.trim();
            if (!latestTitle || latestTitle === lastAutoDetectedTitle) {
              titleInputEl.value = ytData.title;
              lastAutoDetectedTitle = ytData.title;
              showToast(`🎵 Đã nhận diện tên bài: ${ytData.title}`, 'success', 2500);
            }
          }
        } catch (e) {
        } finally {
          if (titleInputEl) titleInputEl.placeholder = origPlaceholder || 'Tên bài hát (để trống sẽ tự lấy từ YouTube)';
        }
      }

      if (urlInputEl) {
        urlInputEl.addEventListener('input', () => {
          clearTimeout(ytDetectTimer);
          ytDetectTimer = setTimeout(() => autoDetectYouTubeTitle(urlInputEl.value), 350);
        });
        urlInputEl.addEventListener('change', () => {
          clearTimeout(ytDetectTimer);
          autoDetectYouTubeTitle(urlInputEl.value);
        });
      }

      if (titleInputEl && urlInputEl) {
        titleInputEl.addEventListener('input', () => {
          const tVal = titleInputEl.value.trim();
          if (!urlInputEl.value.trim() && extractYouTubeId(tVal)) {
            urlInputEl.value = tVal;
            titleInputEl.value = '';
            lastAutoDetectedTitle = '';
            autoDetectYouTubeTitle(tVal);
          }
        });
      }
    }

    // ── Add Demo / Preset Songs ──

    const btnAddDemo = document.getElementById('btn-add-demo-songs');
    if (btnAddDemo) {
      btnAddDemo.addEventListener('click', () => {
        loadPresetSongs(true);
      });
    }

    // ── Start Game Button ──

    const btnStartGame = document.getElementById('btn-start-game');
    if (btnStartGame) {
      btnStartGame.addEventListener('click', () => {
        // Kích hoạt quyền phát âm thanh trực tiếp từ click người dùng
        forceUnmuteAudio();

        const durationSelect = document.getElementById('round-duration');
        const duration = durationSelect ? parseInt(durationSelect.value, 10) : 30;

        showLoading();
        socket.emit('start-game', { duration }, (response) => {
          hideLoading();
          if (response && response.success) {
            showScreen('screen-game-host');
            // Auto-trigger first round
            socket.emit('next-round', (roundResp) => {
              if (roundResp && roundResp.gameOver) {
                showScreen('screen-game-over');
              }
            });
          } else {
            showToast(response?.error || 'Không thể bắt đầu trò chơi.', 'error');
          }
        });
      });
    }

    // ── Back from Host Lobby ──

    const btnBackHost = document.getElementById('btn-back-host');
    if (btnBackHost) {
      btnBackHost.addEventListener('click', () => {
        if (confirm('Rời phòng?')) {
          socket.disconnect();
          window.location.reload();
        }
      });
    }

    // ── Player Join Screen ──

    const btnJoinSubmit = document.getElementById('btn-join-submit');
    if (btnJoinSubmit) {
      btnJoinSubmit.addEventListener('click', submitJoin);
    }

    // Auto-uppercase room code as the user types
    const inputRoomCode = document.getElementById('input-room-code');
    if (inputRoomCode) {
      inputRoomCode.addEventListener('input', () => {
        inputRoomCode.value = inputRoomCode.value.toUpperCase();
      });
    }

    // Allow Enter key on the name field to submit join
    const inputPlayerName = document.getElementById('input-player-name');
    if (inputPlayerName) {
      inputPlayerName.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') submitJoin();
      });
    }

    function submitJoin() {
      const code = (document.getElementById('input-room-code')?.value || '').trim().toUpperCase();
      const name = (document.getElementById('input-player-name')?.value || '').trim();

      if (!code) {
        showToast('Vui lòng nhập mã phòng.', 'warning');
        return;
      }
      if (!name) {
        showToast('Vui lòng nhập tên của bạn.', 'warning');
        return;
      }

      // Kích hoạt quyền phát âm thanh ngay trong click handler cho người vào sau
      forceUnmuteAudio();

      showLoading();
      socket.emit('join-room', { roomCode: code, playerName: name }, (response) => {
        hideLoading();
        if (response && response.success) {
          if (response.theme) applyTheme(response.theme, false);
          if (typeof response.bgBlur === 'number') applyBgBlur(response.bgBlur, false);
          playerName = response.playerName;
          roomCode = response.roomCode;
          isHost = false;

          // Tải mã QR để hiển thị ở widget góc cho người khác vào sau
          fetchQRCode(roomCode);

          const lobbyCodeEl = document.getElementById('player-room-code') || document.getElementById('lobby-room-code');
          if (lobbyCodeEl) lobbyCodeEl.textContent = roomCode;
          const playerNameEl = document.getElementById('player-name-display');
          if (playerNameEl) playerNameEl.textContent = playerName;

          const state = response.roomState;
          const sync = response.syncData;

          if (state === 'round_active' && sync) {
            currentRound = sync.round;
            totalRounds = sync.totalRounds;
            currentRoundDuration = sync.fullDuration || sync.duration || 30;
            hasAnswered = false;

            const roundEls = [
              document.getElementById('round-indicator'),
              document.getElementById('player-round-indicator'),
              ...document.querySelectorAll('.round-indicator')
            ].filter(Boolean);
            roundEls.forEach(el => {
              el.textContent = `Câu ${currentRound} / ${totalRounds}`;
            });

            showScreen('screen-game-player');
            mountUnifiedPlayer('mount-player-player');

            const inp = document.getElementById('input-answer');
            const btn = document.getElementById('btn-submit-answer');
            if (inp) { inp.value = ''; inp.disabled = false; }
            if (btn) btn.disabled = false;

            const feedbackEl = document.getElementById('answer-feedback');
            if (feedbackEl) feedbackEl.hidden = true;

            const hintEl = document.getElementById('hint-display') || document.getElementById('answer-hint');
            if (hintEl && sync.hintLength != null) {
              const wordText = sync.wordCount ? ` (${sync.wordCount} từ)` : '';
              hintEl.textContent = `💡 Gợi ý: ${sync.hintLength} chữ cái${wordText} (không tính dấu cách)`;
            }

            startTimer(sync.duration);
            try {
              playTrackAudio(sync.audioUrl, 'game', sync.elapsedSeconds || 0);
            } catch (audioErr) {
              console.warn('Lỗi phát âm thanh:', audioErr);
            }
            showToast('🎵 Vào giữa trận! Đoán ngay bài đang phát nhé!', 'success');
          } else if (state === 'round_ended' && sync && sync.roundEndData) {
            currentRound = sync.roundEndData.round || 0;
            totalRounds = sync.roundEndData.totalRounds || 0;
            renderRoundResults(sync.roundEndData);
            showScreen('screen-round-results');
            showToast('👋 Đã vào phòng! Chờ chủ phòng sang câu tiếp theo.', 'info');
          } else if (state === 'playing') {
            totalRounds = (sync && sync.totalRounds) || 0;
            showScreen('screen-game-player');
            showToast('👋 Đã vào phòng! Chuẩn bị sang câu hỏi.', 'info');
          } else {
            showScreen('screen-player-lobby');
          }
        } else {
          showToast(response?.error || 'Không thể tham gia phòng.', 'error');
        }
      });
    }

    const btnBackJoin = document.getElementById('btn-back-join');
    if (btnBackJoin) {
      btnBackJoin.addEventListener('click', () => showScreen('screen-home'));
    }

    // ── Host Game Screen Controls ──

    const btnNextRound = document.getElementById('btn-next-round');
    if (btnNextRound) {
      btnNextRound.addEventListener('click', () => {
        forceUnmuteAudio();
        socket.emit('next-round', (response) => {
          if (response && response.gameOver) {
            // Game over will be handled by the game-over event
          }
          // Otherwise the round-start event will fire and update the UI
        });
      });
    }

    const btnEndRound = document.getElementById('btn-end-round');
    if (btnEndRound) {
      btnEndRound.addEventListener('click', () => {
        btnEndRound.disabled = true;
        btnEndRound.textContent = '⏳ Đang kết thúc...';
        socket.emit('end-round');
        setTimeout(() => {
          btnEndRound.disabled = false;
          btnEndRound.textContent = '⏭️ Kết thúc lượt';
        }, 1500);
      });
    }

    // ── Unified Music Player Button Controls ──
    const btnMpcUnmute = document.getElementById('btn-mpc-unmute');
    if (btnMpcUnmute) {
      btnMpcUnmute.addEventListener('click', () => {
        forceUnmuteAudio();
        showToast('🔊 Đã bật âm thanh tối đa!', 'success', 2000);
      });
    }

    const btnStopPreview = document.getElementById('btn-stop-preview');
    if (btnStopPreview) {
      btnStopPreview.addEventListener('click', () => {
        stopAllGameAudio();
        showToast('Đã dừng nghe thử', 'info');
      });
    }

    // Nút bật tiếng YouTube cũ (hỗ trợ tương thích ngược)
    const btnYtUnmute = document.getElementById('btn-yt-unmute');
    if (btnYtUnmute) {
      btnYtUnmute.addEventListener('click', () => {
        forceUnmuteAudio();
      });
    }

    function triggerEndGame() {
      if (!isHost) return;
      if (confirm('Kết thúc trò chơi ngay và hiển thị bảng xếp hạng chung cuộc?')) {
        socket.emit('end-game', (res) => {
          if (!res || !res.success) {
            showToast('Không thể kết thúc trò chơi.', 'error');
          }
        });
      }
    }

    const btnEndGame = document.getElementById('btn-end-game');
    if (btnEndGame) {
      btnEndGame.addEventListener('click', triggerEndGame);
    }

    const btnEndGameResults = document.getElementById('btn-end-game-results');
    if (btnEndGameResults) {
      btnEndGameResults.addEventListener('click', triggerEndGame);
    }

    // ── Player Game Screen Controls ──

    const btnSubmitAnswer = document.getElementById('btn-submit-answer');
    const inputAnswer = document.getElementById('input-answer');

    if (btnSubmitAnswer) {
      btnSubmitAnswer.addEventListener('click', submitAnswer);
    }

    if (inputAnswer) {
      inputAnswer.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') submitAnswer();
      });
    }

    function submitAnswer() {
      if (hasAnswered) return;

      const answer = (document.getElementById('input-answer')?.value || '').trim();
      if (!answer) {
        showToast('Nhập câu trả lời!', 'warning');
        return;
      }

      socket.emit('submit-answer', { answer }, (response) => {
        if (!response || !response.success) {
          showToast(response?.error || 'Lỗi gửi câu trả lời.', 'error');
          return;
        }

        hasAnswered = true;

        // Disable input and button
        const inp = document.getElementById('input-answer');
        const btn = document.getElementById('btn-submit-answer');
        if (inp) inp.disabled = true;
        if (btn) btn.disabled = true;

        // Show feedback
        const feedbackEl = document.getElementById('answer-feedback');
        if (feedbackEl) {
          if (response.isFirst && response.correct) {
            feedbackEl.textContent = '🥇 Nhanh nhất! Đúng rồi!';
            feedbackEl.className = 'answer-feedback first';
          } else if (response.correct) {
            feedbackEl.textContent = '✅ Đúng rồi!';
            feedbackEl.className = 'answer-feedback correct';
          } else {
            feedbackEl.textContent = '❌ Sai rồi!';
            feedbackEl.className = 'answer-feedback wrong';
          }
          feedbackEl.hidden = false;
        }
      });
    }

    // ── Round Results Screen ──

    const btnContinue = document.getElementById('btn-continue');
    if (btnContinue) {
      btnContinue.addEventListener('click', () => {
        forceUnmuteAudio();
        socket.emit('next-round', (response) => {
          if (response && response.gameOver) {
            // game-over event will handle showing the final screen
          } else if (response && response.success) {
            showScreen(isHost ? 'screen-game-host' : 'screen-game-player');
          } else {
            showToast('Không thể chuyển sang câu tiếp theo.', 'error');
          }
        });
      });
    }

    // ── Game Over Screen ──

    const btnGoHome = document.getElementById('btn-go-home');
    if (btnGoHome) {
      btnGoHome.addEventListener('click', () => {
        window.location.reload();
      });
    }

    // ════════════════════════════════════════════════════════════════════════
    //  SOCKET.IO EVENT HANDLERS
    // ════════════════════════════════════════════════════════════════════════

    // ── Player Joined / Left ──

    socket.on('player-joined', (data) => {
      currentPlayers = data.players || [];
      renderPlayerLists(currentPlayers);

      if (isDisplay) {
        renderDisplayPlayers(currentPlayers);
        if (data.leaderboard) {
          renderDisplayLeaderboard(document.getElementById('display-live-leaderboard'), data.leaderboard);
          renderDisplayLeaderboard(document.getElementById('display-results-leaderboard'), data.leaderboard);
        }
        if (data.joinedPlayerName) {
          showToast(`👋 ${data.joinedPlayerName} vừa vào phòng!`, 'info', 2500);
        }
        return;
      }

      if (isHost && currentRound > 0) {
        renderAnswerStatus(currentPlayers, answeredPlayers);
        const trackerText = document.getElementById('answer-tracker') || document.getElementById('answer-tracker-text');
        if (trackerText) {
          trackerText.textContent = `Đã trả lời: ${answeredPlayers.size} / ${currentPlayers.length}`;
        }
        if (data.joinedPlayerName) {
          showToast(`👋 ${data.joinedPlayerName} vừa tham gia phòng!`, 'info', 2500);
        }
      }
    });

    socket.on('player-left', (data) => {
      currentPlayers = data.players || [];
      renderPlayerLists(currentPlayers);

      // Prune disconnected players from answeredPlayers so Host tracker stays accurate
      const activeIds = new Set(currentPlayers.map(p => p.id));
      answeredPlayers.forEach((id) => {
        if (!activeIds.has(id)) {
          answeredPlayers.delete(id);
        }
      });

      if (isDisplay) {
        renderDisplayPlayers(currentPlayers);
        if (data.leaderboard) {
          renderDisplayLeaderboard(document.getElementById('display-live-leaderboard'), data.leaderboard);
          renderDisplayLeaderboard(document.getElementById('display-results-leaderboard'), data.leaderboard);
        }
        return;
      }

      if (isHost && currentRound > 0) {
        renderAnswerStatus(currentPlayers, answeredPlayers);
        const trackerText = document.getElementById('answer-tracker') || document.getElementById('answer-tracker-text');
        if (trackerText) {
          trackerText.textContent = `Đã trả lời: ${answeredPlayers.size} / ${currentPlayers.length}`;
        }
      }
    });

    // ── Game Started ──

    socket.on('game-started', (data) => {
      totalRounds = data.totalRounds || 0;
      currentRound = 0;
      hasAnswered = false;

      currentPlayers = data.players || [];

      if (isDisplay) {
        const roundBadge = document.getElementById('display-round-indicator');
        if (roundBadge) roundBadge.textContent = 'Chuẩn bị bắt đầu...';
        renderDisplayPlayers(currentPlayers);
        renderDisplayFastestList(
          document.getElementById('display-fastest-list'),
          [],
          '⏳ Chuẩn bị sang câu hỏi đầu tiên...'
        );
        renderDisplayLeaderboard(document.getElementById('display-live-leaderboard'), currentPlayers);
        setDisplayView('display-view-active', true);
        return;
      }

      if (!isHost) {
        showScreen('screen-game-player');
      }
    });

    // ── Host-Only Round Answer (so Host/MC always sees the answer on Laptop) ──

    socket.on('host-round-answer', (data) => {
      if (!isHost || isDisplay) return;
      currentRoundAnswer = fixMojibake((data && data.correctAnswer) || '');
      const hostAnsEl = document.getElementById('current-song-title');
      if (hostAnsEl) {
        hostAnsEl.textContent = currentRoundAnswer || '---';
      }
    });

    // ── Live Round Update (LED Display & Host: fastest + live leaderboard) ──

    socket.on('live-round-update', (data) => {
      if (!data) return;
      if (isDisplay) {
        const counterEl = document.getElementById('display-answered-counter');
        if (counterEl) {
          counterEl.textContent = `Đã trả lời: ${data.totalAnswered || 0} / ${data.totalPlayers || 0}`;
        }
        const playerCountEl = document.getElementById('display-player-count');
        if (playerCountEl && data.totalPlayers != null) {
          playerCountEl.textContent = data.totalPlayers;
        }
        renderDisplayFastestList(document.getElementById('display-fastest-list'), data.fastestCorrect || []);
        renderDisplayLeaderboard(document.getElementById('display-live-leaderboard'), data.leaderboard || []);
      } else if (isHost && currentRound > 0) {
        const trackerText = document.getElementById('answer-tracker') || document.getElementById('answer-tracker-text');
        if (trackerText && data.totalAnswered != null && data.totalPlayers != null) {
          trackerText.textContent = `Đã trả lời: ${data.totalAnswered} / ${data.totalPlayers}`;
        }
      }
    });

    // ── Round Start ──

    socket.on('round-start', (data) => {
      currentRound = data.round;
      totalRounds = data.totalRounds;
      currentRoundDuration = data.duration || 30;
      hasAnswered = false;

      if (isDisplay) {
        const roundBadge = document.getElementById('display-round-indicator');
        if (roundBadge) roundBadge.textContent = `Câu ${currentRound} / ${totalRounds}`;

        const hintEl = document.getElementById('display-hint');
        if (hintEl && data.hintLength != null) {
          const wordText = data.wordCount ? ` (${data.wordCount} từ)` : '';
          hintEl.textContent = `💡 Gợi ý: ${data.hintLength} chữ cái${wordText}`;
        }

        const counterEl = document.getElementById('display-answered-counter');
        if (counterEl) {
          counterEl.textContent = `Đã trả lời: 0 / ${currentPlayers.length}`;
        }

        renderDisplayFastestList(document.getElementById('display-fastest-list'), []);
        setDisplayView('display-view-active', true);
        startTimer(data.duration);
        return; // LED Display MUST remain completely muted!
      }

      // Update round indicators everywhere
      const roundEls = [
        document.getElementById('round-indicator'),
        document.getElementById('player-round-indicator'),
        ...document.querySelectorAll('.round-indicator')
      ].filter(Boolean);
      roundEls.forEach(el => {
        el.textContent = `Câu ${currentRound} / ${totalRounds}`;
      });

      if (isHost) {
        // ── Host view ──
        showScreen('screen-game-host');
        mountUnifiedPlayer('mount-host-player');

        // Immediately display current song title on Host Laptop (fallback before host-round-answer arrives)
        const songObj = songs[currentRound - 1];
        currentRoundAnswer = songObj ? fixMojibake(songObj.title) : '';
        const hostAnsEl = document.getElementById('current-song-title');
        if (hostAnsEl) {
          hostAnsEl.textContent = currentRoundAnswer || '---';
        }

        // Toggle round-control buttons
        const nextBtn = document.getElementById('btn-next-round');
        const endBtn = document.getElementById('btn-end-round');
        if (nextBtn) nextBtn.style.display = 'none';
        if (endBtn) {
          endBtn.style.display = '';
          endBtn.disabled = false;
          endBtn.textContent = '⏭️ Kết thúc lượt';
        }

        // Reset answer tracker
        answeredPlayers = new Set();
        renderAnswerStatus(currentPlayers, answeredPlayers);

        const trackerText = document.getElementById('answer-tracker') || document.getElementById('answer-tracker-text');
        if (trackerText) trackerText.textContent = `Đã trả lời: 0 / ${currentPlayers.length}`;

      } else {
        // ── Player view ──
        showScreen('screen-game-player');
        mountUnifiedPlayer('mount-player-player');

        // Reset answer input
        const inp = document.getElementById('input-answer');
        const btn = document.getElementById('btn-submit-answer');
        if (inp) { inp.value = ''; inp.disabled = false; }
        if (btn) btn.disabled = false;

        // Hide previous feedback
        const feedbackEl = document.getElementById('answer-feedback');
        if (feedbackEl) feedbackEl.hidden = true;

        // Show hint (character count without spaces)
        const hintEl = document.getElementById('hint-display') || document.getElementById('answer-hint');
        if (hintEl && data.hintLength != null) {
          const wordText = data.wordCount ? ` (${data.wordCount} từ)` : '';
          hintEl.textContent = `💡 Gợi ý: ${data.hintLength} chữ cái${wordText} (không tính dấu cách)`;
        }
      }

      // Khởi động đồng hồ đếm ngược SAU KHI đã hiển thị màn hình game
      startTimer(data.duration);

      // Phát nhạc (hỗ trợ cả link YouTube và file audio)
      try {
        playTrackAudio(data.audioUrl, 'game');
      } catch (audioErr) {
        console.warn('Lỗi phát âm thanh:', audioErr);
      }
    });

    // ── Player Answered (host only) ──

    socket.on('player-answered', (data) => {
      if (!isHost || isDisplay) return;

      answeredPlayers.add(data.playerId);
      renderAnswerStatus(currentPlayers, answeredPlayers);

      const trackerText = document.getElementById('answer-tracker') || document.getElementById('answer-tracker-text');
      if (trackerText) {
        trackerText.textContent = `Đã trả lời: ${data.totalAnswered} / ${data.totalPlayers}`;
      }
    });

    // ── Round End ──

    socket.on('round-end', (data) => {
      // Stop timer and audio
      if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
      }
      stopAllGameAudio();

      if (isDisplay) {
        try {
          renderDisplayRoundEnd(data);
        } catch (err) {
          console.error('Lỗi hiển thị kết quả LED:', err);
        }
        return;
      }

      // Render results and show the results screen
      try {
        renderRoundResults(data);
      } catch (err) {
        console.error('Lỗi hiển thị kết quả vòng:', err);
      }

      showScreen('screen-round-results');
    });

    // ── Game Over ──

    socket.on('game-over', (data) => {
      if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
      }
      stopAllGameAudio();

      if (isDisplay) {
        try {
          renderDisplayGameOver(data);
        } catch (err) {
          console.error('Lỗi hiển thị chung cuộc LED:', err);
        }
        return;
      }

      try {
        renderGameOver(data);
      } catch (err) {
        console.error('Lỗi hiển thị kết thúc game:', err);
      }

      showScreen('screen-game-over');
    });

    // ── Delegated Leaderboard Expand (+10) & Kick Player Handler ──

    document.addEventListener('click', (e) => {
      const moreBtn = e.target.closest('[data-lb-more]');
      if (moreBtn) {
        const id = moreBtn.getAttribute('data-lb-more');
        const target = id ? document.getElementById(id) : null;
        const cached = id ? leaderboardCache.get(id) : null;
        if (target && cached) {
          leaderboardLimits.set(id, (leaderboardLimits.get(id) || 10) + 10);
          if (cached.mode === 'display') {
            renderDisplayLeaderboard(target, cached.list, cached.emptyText);
          } else {
            const fullLb = cached.list || [];
            const newLimit = leaderboardLimits.get(id) || 10;
            const visibleLb = fullLb.slice(0, newLimit);
            const remaining = fullLb.length - visibleLb.length;
            let lbHtml = visibleLb.map(p =>
              `<li><span class="lb-name">${escapeHtml(p.name)}</span><span class="lb-score">${p.score} điểm</span></li>`
            ).join('');
            if (remaining > 0 || newLimit > 10) {
              lbHtml += `<li class="lb-expand-row">
                ${remaining > 0 ? `<button type="button" class="btn-lb-more" data-lb-more="${escapeHtml(id)}">▼ Xem thêm ${Math.min(10, remaining)} người (còn ${remaining})</button>` : ''}
                ${newLimit > 10 ? `<button type="button" class="btn-lb-more" data-lb-reset="${escapeHtml(id)}">▲ Thu gọn Top 10</button>` : ''}
              </li>`;
            }
            target.innerHTML = lbHtml;
          }
        }
        return;
      }

      const resetBtn = e.target.closest('[data-lb-reset]');
      if (resetBtn) {
        const id = resetBtn.getAttribute('data-lb-reset');
        const target = id ? document.getElementById(id) : null;
        const cached = id ? leaderboardCache.get(id) : null;
        if (target && cached) {
          leaderboardLimits.set(id, 10);
          if (cached.mode === 'display') {
            renderDisplayLeaderboard(target, cached.list, cached.emptyText);
          } else {
            const fullLb = cached.list || [];
            const visibleLb = fullLb.slice(0, 10);
            const remaining = fullLb.length - visibleLb.length;
            let lbHtml = visibleLb.map(p =>
              `<li><span class="lb-name">${escapeHtml(p.name)}</span><span class="lb-score">${p.score} điểm</span></li>`
            ).join('');
            if (remaining > 0) {
              lbHtml += `<li class="lb-expand-row"><button type="button" class="btn-lb-more" data-lb-more="${escapeHtml(id)}">▼ Xem thêm ${Math.min(10, remaining)} người (còn ${remaining})</button></li>`;
            }
            target.innerHTML = lbHtml;
          }
        }
        return;
      }

      const kickBtn = e.target.closest('[data-kick-id]');
      if (!kickBtn || !isHost || isDisplay) return;
      const targetId = kickBtn.getAttribute('data-kick-id');
      const targetName = kickBtn.getAttribute('data-kick-name') || 'người chơi này';
      if (!targetId) return;
      if (confirm(`Mời "${targetName}" ra khỏi phòng?`)) {
        socket.emit('kick-player', { playerId: targetId }, (res) => {
          if (res && res.success) {
            showToast(`🚫 Đã mời "${res.kickedPlayerName || targetName}" ra khỏi phòng.`, 'info', 2500);
          } else {
            showToast((res && res.error) || 'Không thể kick người chơi.', 'error');
          }
        });
      }
    });

    // ── Theme Changed (Host synced theme to LED Display & Players) ──

    socket.on('theme-changed', (data) => {
      if (data && data.theme && THEME_META[data.theme]) {
        applyTheme(data.theme, false);
      }
    });

    socket.on('bg-blur-changed', (data) => {
      if (data && typeof data.blur === 'number') {
        applyBgBlur(data.blur, false);
      }
    });

    // ── Kicked by Host ──

    socket.on('kicked', (data) => {
      if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
      }
      stopAllGameAudio();
      roomCode = '';
      hasAnswered = false;
      showToast((data && data.reason) || '🚫 Bạn đã bị chủ phòng mời ra khỏi phòng.', 'error', 5000);
      showScreen('screen-home');
    });

    // ── Room Closed ──

    socket.on('room-closed', (data) => {
      if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
      }
      stopAllGameAudio();

      if (isDisplay) {
        const errEl = document.getElementById('display-error-message');
        if (errEl) errEl.textContent = (data && data.reason) || 'Chủ phòng đã kết thúc hoặc đóng phòng chơi.';
        setDisplayView('display-view-error', false);
        showToast('Phòng đã được đóng bởi chủ phòng.', 'warning', 3000);
        return;
      }

      showToast((data && data.reason) || 'Phòng đã bị đóng.', 'warning', 2000);
      setTimeout(() => {
        window.location.reload();
      }, 2000);
    });

    // ── Connection error handling ──

    socket.on('connect', () => {
      if (isDisplay && roomCode) {
        emitJoinDisplay();
      }
    });

    socket.on('connect_error', () => {
      showToast('Mất kết nối tới server. Đang thử lại...', 'error');
    });

    if (socket.io && typeof socket.io.on === 'function') {
      socket.io.on('reconnect', () => {
        showToast('Đã kết nối lại!', 'success');
      });
    }
  }

  // ─── Bootstrap ────────────────────────────────────────────────────────────
  initApp();
});
