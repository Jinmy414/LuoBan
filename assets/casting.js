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
  let revision = 0;
  let airPlayAvailable;
  function availabilityChanged(event) { airPlayAvailable = event.availability === 'available'; }
  function wirelessChanged() { showNote(''); draw(); }
  function showNote(message) { note.textContent = message; }
  function draw() {
    button.hidden = !hooks.current();
    button.disabled = busy;
    const wireless = airplay && video.webkitCurrentPlaybackTargetIsWireless;
    button.querySelector('span').textContent = media ? '结束投屏' : wireless ? 'AirPlay 已连接' : '投屏';
    panel.hidden = !media;
    if (media) {
      device.textContent = session.receiver.friendlyName || '电视';
      toggle.textContent = wasPlaying ? '暂停' : '继续播放';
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
    if (!media) return;
    const state = media.playerState;
    if (state === 'PLAYING' || state === 'PAUSED') {
      const seconds = media.getEstimatedTime();
      if (Number.isFinite(seconds)) lastTime = Math.max(0, Math.floor(seconds));
      wasPlaying = state === 'PLAYING';
    }
  }
  function forget() {
    clearInterval(timer);
    media?.removeUpdateListener(mediaUpdate);
    session?.removeUpdateListener(sessionUpdate);
    session = media = null;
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
    if (!alive && !ending) returnToPage(wasPlaying);
  }
  function mediaUpdate(alive) {
    if (!media || disposed || busy) return;
    if (!alive || media.playerState === 'IDLE') {
      const finished = media.idleReason === 'FINISHED';
      const failed = media.idleReason === 'ERROR';
      if (finished && hooks.next()) return;
      returnToPage(false);
      if (finished) showNote('本集已播完。');
      if (failed) showNote('电视未能播放此信号源，可以切换信号源后重试。');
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
    media.addUpdateListener(mediaUpdate);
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
        hooks.prepareAirPlay();
        video.webkitShowPlaybackTargetPicker();
      }
      catch { showNote('请确认 AirPlay 设备和本机连接同一 Wi-Fi，再试一次。'); }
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
    await new Promise((ok, fail) => wasPlaying ? media.pause(null, ok, fail) : media.play(null, ok, fail));
    sample();
  });
  if (airplay) {
    video.addEventListener('webkitplaybacktargetavailabilitychanged', availabilityChanged);
    video.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', wirelessChanged);
  }
  update();
  return {
    update,
    get active() { return !!media; },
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
    }
  };
}
