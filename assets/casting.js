// Only a direct episode in a Cast-capable browser needs the external sender.
let episodeCastReady;
function prepareGoogleCast() {
  if (episodeCastReady) return episodeCastReady;
  episodeCastReady = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timer = setTimeout(fail, 10000);
    let settled = false;
    function done(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) resolve();
      else {
        script.remove();
        reject(Error('Google Cast 服务未能连接。'));
      }
    }
    function fail() { done(false); }
    function initialize(available) {
      if (!available || settled) return fail();
      const api = window.chrome.cast;
      const request = new api.SessionRequest(api.media.DEFAULT_MEDIA_RECEIVER_APP_ID);
      try {
        api.initialize(new api.ApiConfig(request, () => {}, () => {}, api.AutoJoinPolicy.PAGE_SCOPED),
          () => done(true), fail);
      } catch { fail(); }
    }
    if (window.chrome?.cast?.isAvailable) return initialize(true);
    window.__onGCastApiAvailable = initialize;
    script.src = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js';
    script.onerror = fail;
    document.head.append(script);
  }).catch(error => { episodeCastReady = null; throw error; });
  return episodeCastReady;
}

function bindEpisodeCasting(room, video, hooks) {
  const button = room.querySelector('[data-cast]');
  const panel = room.querySelector('[data-cast-panel]');
  const toggle = panel.querySelector('button');
  const device = panel.querySelector('strong');
  const note = room.querySelector('[data-cast-note]');
  const airplay = typeof video.webkitShowPlaybackTargetPicker === 'function';
  const google = !airplay && window.isSecureContext && !!(window.chrome && navigator.presentation);
  let ready = false, warming = false, busy = false, ending = false, disposed = false;
  let session = null, media = null, timer, lastTime = 0, wasPlaying = false;
  let revision = 0, protectedUntil = 0;
  let idleReason, mediaListener;
  let airPlayAvailable;
  function wireless() {
    return video.webkitCurrentPlaybackTargetIsWireless || video.remote?.state === 'connected';
  }
  function availabilityChanged(event) { airPlayAvailable = event.availability === 'available'; }
  function wirelessChanged() {
    // The old playback target can still send errors or ended during a handoff.
    protectedUntil = Date.now() + 8000;
    showNote('');
    draw();
  }
  function showNote(message) { note.textContent = message; }
  function draw() {
    button.hidden = !hooks.current();
    button.disabled = busy;
    button.querySelector('span').textContent = media ? '结束投屏' : airplay && wireless() ? 'AirPlay 已连接' : '投屏';
    panel.hidden = !media;
    if (media) {
      device.textContent = session.receiver.friendlyName || '电视';
      toggle.textContent = idleReason === 'FINISHED' ? '重新播放' : idleReason ? '重试本集' : wasPlaying ? '暂停' : '继续播放';
      toggle.disabled = busy;
    }
  }
  function warm() {
    if (!google || warming || ready) return;
    warming = true;
    prepareGoogleCast().then(() => {
      ready = true;
      if (!disposed && note.textContent === '正在准备 Google Cast…') showNote('已准备好，再点一次「投屏」选择电视。');
    }).catch(() => {
      if (!disposed && note.textContent) showNote('未能连接 Google Cast 服务。请检查网络后重试。');
    }).finally(() => { warming = false; });
  }
  function update() {
    revision++;
    showNote('');
    if (hooks.current()) warm();
    draw();
  }
  function sample() {
    if (!media || idleReason) return;
    const state = media.playerState;
    if (state === 'PLAYING' || state === 'PAUSED') {
      const seconds = media.getEstimatedTime();
      if (Number.isFinite(seconds)) lastTime = Math.max(0, Math.floor(seconds));
      wasPlaying = state === 'PLAYING';
    }
  }
  function forget() {
    clearInterval(timer);
    media?.removeUpdateListener(mediaListener);
    session?.removeUpdateListener(sessionUpdate);
    session = media = null;
    idleReason = mediaListener = null;
  }
  function returnToPage(play) {
    if (!media || disposed) return;
    sample();
    hooks.persist();
    forget();
    draw();
    hooks.returnToPage(lastTime, play);
  }
  function sessionUpdate(alive) {
    if (!alive && !ending && media && !disposed) {
      returnToPage(false);
      showNote('投屏连接已断开，可在本机续看或重新投屏。');
    }
  }
  function mediaUpdate(alive) {
    if (!media || disposed || busy || idleReason) return;
    if (!alive || media.playerState === 'IDLE') {
      if (!['FINISHED', 'ERROR'].includes(media.idleReason)) return returnToPage(false);
      // A truncated stream can look like a normal finish. Keep the receiver
      // selected and wait for an explicit replay, source change or next episode.
      idleReason = media.idleReason;
      wasPlaying = false;
      clearInterval(timer);
      hooks.persist();
      showNote(idleReason === 'FINISHED' ? '电视已停止播放，可重播或手动选集。' : '电视播放中断，可重试本集或手动切换信号源。');
      draw();
      return;
    }
    sample();
    draw();
  }
  async function load(receiver, item, seconds, play, commit) {
    const token = revision;
    const api = window.chrome.cast.media;
    const info = new api.MediaInfo(item.url, 'application/vnd.apple.mpegurl');
    info.metadata = new api.GenericMediaMetadata();
    info.metadata.title = item.title;
    const request = new api.LoadRequest(info);
    request.currentTime = seconds;
    request.autoplay = play;
    const loaded = await new Promise((ok, fail) => receiver.loadMedia(request, ok, fail));
    if (disposed || token !== revision) {
      loaded.stop(null, () => {}, () => {});
      return;
    }
    hooks.persist();
    forget();
    commit();
    session = receiver;
    media = loaded;
    lastTime = seconds;
    wasPlaying = play;
    session.addUpdateListener(sessionUpdate);
    mediaListener = alive => { if (media === loaded) mediaUpdate(alive); };
    media.addUpdateListener(mediaListener);
    timer = setInterval(() => { sample(); hooks.persist(); }, 5000);
    showNote('');
    draw();
  }
  async function operation(task) {
    if (busy) return;
    busy = true;
    draw();
    try { await task(); }
    catch (error) {
      if (!disposed && error?.code !== 'cancel' && error?.name !== 'NotAllowedError')
        showNote(error?.code === 'receiver_unavailable' ? '未找到电视。请确认电视支持 Google Cast，并与本机连接同一 Wi-Fi。'
          : '投屏未成功。请确认设备连接同一 Wi-Fi，也可以更换信号源再试。');
    } finally {
      busy = false;
      if (!disposed) draw();
    }
  }
  function end(after) {
    return operation(async () => {
      const owned = session;
      ending = true;
      try { await new Promise((ok, fail) => owned.stop(ok, fail)); }
      finally { ending = false; }
      if (disposed) return;
      if (media) returnToPage(!after && wasPlaying);
      after?.();
    });
  }
  button.onclick = () => {
    showNote('');
    if (airplay) {
      if (airPlayAvailable === false && !video.webkitCurrentPlaybackTargetIsWireless)
        showNote('尚未发现 AirPlay 设备。请确认电视已开启隔空播放，并与本机连接同一 Wi-Fi。');
      try {
        // Safari has no picker-cancel event. Cover the initial load timeout
        // while the user selects a TV, then fall back to the live target state.
        protectedUntil = Date.now() + 45000;
        hooks.prepareAirPlay();
        video.webkitShowPlaybackTargetPicker();
      }
      catch {
        protectedUntil = 0;
        showNote('请确认 AirPlay 设备和本机连接同一 Wi-Fi，再试一次。');
      }
      return;
    }
    if (media) return end();
    if (!google) return showNote('请用 iPhone 上的 Safari 连接 AirPlay，或用支持 Google Cast 的 Chrome 连接电视。');
    if (!ready) { showNote('正在准备 Google Cast…'); warm(); return; }
    const token = revision;
    return operation(async () => {
      const receiver = await new Promise((ok, fail) => window.chrome.cast.requestSession(ok, fail));
      const item = hooks.current();
      if (disposed || !item || token !== revision) return;
      await load(receiver, item, hooks.position(), hooks.shouldPlay(), hooks.handoff);
    });
  };
  toggle.onclick = () => operation(async () => {
    if (idleReason) {
      return load(session, hooks.current(), idleReason === 'FINISHED' ? 0 : lastTime, true, () => {});
    }
    await new Promise((ok, fail) => wasPlaying ? media.pause(null, ok, fail) : media.play(null, ok, fail));
    sample();
  });
  if (airplay) {
    video.addEventListener('webkitplaybacktargetavailabilitychanged', availabilityChanged);
    video.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', wirelessChanged);
  }
  video.remote?.addEventListener('disconnect', wirelessChanged);
  update();
  return {
    update,
    get active() { return !!media; },
    get manualOnly() {
      return busy || !!media || wireless() || video.remote?.state === 'connecting' || Date.now() < protectedUntil;
    },
    get position() { if (!media) return null; sample(); return lastTime; },
    switchTo(item, seconds, commit) {
      return operation(() => load(session, item, seconds, true, commit));
    },
    end,
    dispose() {
      disposed = true;
      revision++;
      forget();
      video.removeEventListener('webkitplaybacktargetavailabilitychanged', availabilityChanged);
      video.removeEventListener('webkitcurrentplaybacktargetiswirelesschanged', wirelessChanged);
      video.remote?.removeEventListener('disconnect', wirelessChanged);
    }
  };
}
