const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const script = readFileSync(join(__dirname, '../assets/casting.js'), 'utf8');
const episodes = readFileSync(join(__dirname, '../assets/episodes.js'), 'utf8');
const first = { url: 'https://media.example/first.m3u8', title: '示例 · 第1集' };
const second = { url: 'https://media.example/second.m3u8', title: '示例 · 第2集' };

function fixture(platform, withPlayer = false) {
  const nodes = new Map();
  function node(selector) {
    if (!nodes.has(selector)) nodes.set(selector, Object.assign(new EventTarget(), {
      querySelector: node, textContent: '', classList: { toggle() {} }, removeAttribute() {},
      replaceChildren() {}, click() { return this.onclick(); }, append(...items) { this.children = items; }
    }));
    return nodes.get(selector);
  }
  const video = node('video');
  const events = [], requests = [];
  const session = {
    receiver: { friendlyName: '客厅电视' },
    addUpdateListener(f) { this.listener = f; },
    removeUpdateListener() { this.listener = null; },
    stop(ok) { this.listener(false); ok(); },
    loadMedia(request, ok, fail) {
      if (this.failNext) { this.failNext = false; fail({ code: 'load_media_failed' }); return; }
      requests.push(request);
      this.media = {
        playerState: 'PLAYING', time: request.currentTime,
        getEstimatedTime() { return this.time; },
        addUpdateListener(f) { this.listener = f; },
        removeUpdateListener() { this.listener = null; },
        pause(_, done) { this.playerState = 'PAUSED'; done(); },
        play(_, done) { this.playerState = 'PLAYING'; done(); }
      };
      ok(this.media);
    }
  };
  const cast = {
    isAvailable: true, SessionRequest: class {}, ApiConfig: class {}, AutoJoinPolicy: {},
    initialize(_, ok) { ok(); },
    requestSession(ok, fail) { if (this.cancel) fail({code:'cancel'}); else ok(session); },
    media: {
      MediaInfo: class { constructor(url, type) { this.url = url; this.type = type; } },
      GenericMediaMetadata: class {}, LoadRequest: class { constructor(info) { this.media = info; } }
    }
  };
  if (platform === 'airplay') video.webkitShowPlaybackTargetPicker = () => events.push('picker');
  const props = { current: first, playing: true };
  const context = vm.createContext({
    window: { isSecureContext: true, chrome: platform === 'google' ? { cast } : undefined },
    navigator: { presentation: {} }, document: { createElement: () => node('script') },
    setTimeout, clearTimeout, setInterval, clearInterval
  });
  const bind = vm.runInContext(script + '\nbindEpisodeCasting', context);
  if (withPlayer) {
    let now = 0;
    const timers = new Map();
    function tick(ms) {
      now += ms;
      for (const [fn, due] of timers) if (due <= now) { timers.delete(fn); fn(); }
    }
    Object.assign(video, {
      currentTime: 0, duration: 500, readyState: 0, paused: true, hidden: true,
      canPlayType: () => 'maybe', play() { this.paused = false; return Promise.resolve(); },
      pause() { this.paused = true; }, load() {}, focus() {},
      remote: Object.assign(new EventTarget(), { state: 'disconnected' })
    });
    context.window = Object.assign(new EventTarget(), context.window);
    Object.assign(context, {
      document: Object.assign(new EventTarget(), { createElement: () => node('retry'), getElementById: node }),
      loadRouteScript: async () => {}, activeAccount: null, safeImage: () => '', escapeHTML: String,
      episodeTime: String, Date: { now: () => now },
      setTimeout(fn, ms) { timers.set(fn, now + ms); return fn; }, clearTimeout(fn) { timers.delete(fn); }
    });
    context.navigator.onLine = true;
    const lines = ['a', 'b'].map(source => ({
      source, episodes: [first, second].map(({url}, i) => ({ label: '第' + (i+1) + '集', url: url + '?' + source }))
    }));
    vm.runInContext(episodes + '\nplayEpisodes', context)({ title: '示例' }, { lines });
    const selection = () => [node('[name=line]').value, node('[name=episode]').value];
    return { node, video, session, requests, cast, tick, selection, stop: context.stopEpisodePlayer };
  }
  const hooks = {
    current: () => props.current, position: () => 37, shouldPlay: () => props.playing,
    prepareAirPlay: () => events.push('prepare'), persist() {}, handoff: () => events.push('handoff'),
    returnToPage: (time, play) => events.push(['local', time, play])
  };
  const casting = bind(node('room'), video, hooks);
  return { casting, events, node, requests, session, cast, props, video };
}

test('Google Cast transfers the original playlist and playhead, switches episodes and returns at TV time', async t => {
  const ui = fixture('google');
  t.after(() => ui.casting.dispose());
  await new Promise(setImmediate);
  await ui.node('[data-cast]').onclick();
  const [request] = ui.requests;
  assert.equal(request.media.url, first.url);
  assert.equal(request.currentTime, 37);
  assert.equal(request.autoplay, true);
  assert.deepEqual(ui.events, ['handoff']);
  assert.equal(ui.node('strong').textContent, '客厅电视');
  assert.equal(ui.node('[data-cast-panel]').hidden, false);
  await ui.node('button').onclick();
  assert.equal(ui.session.media.playerState, 'PAUSED');
  ui.session.failNext = true;
  await ui.casting.switchTo(second, 0, () => assert.fail('failed load committed'));
  assert.equal(ui.casting.active, true);
  assert.match(ui.node('[data-cast-note]').textContent, /投屏未成功/);
  await ui.casting.switchTo(second, 0, () => { ui.props.current = second; });
  assert.equal(ui.requests[1].media.url, second.url);
  ui.session.media.time = 92;
  await ui.node('[data-cast]').onclick();
  assert.equal(ui.casting.active, false);
  assert.deepEqual(ui.events, ['handoff', ['local', 92, true]]);
});

test('cancel leaves local playback alone and an embedded source has no cast button', async t => {
  const ui = fixture('google');
  t.after(() => ui.casting.dispose());
  await new Promise(setImmediate);
  ui.cast.cancel = true;
  await ui.node('[data-cast]').onclick();
  assert.equal(ui.casting.active, false);
  assert.equal(ui.requests.length, 0);
  assert.deepEqual(ui.events, []);
  ui.props.current = null;
  ui.casting.update();
  assert.equal(ui.node('[data-cast]').hidden, true);
});

test('AirPlay opens the native picker during the click and reflects connecting and disconnecting', t => {
  const ui = fixture('airplay');
  t.after(() => ui.casting.dispose());
  ui.node('[data-cast]').onclick();
  assert.deepEqual(ui.events, ['prepare', 'picker']);
  ui.video.webkitCurrentPlaybackTargetIsWireless = true;
  ui.video.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'));
  assert.equal(ui.node('span').textContent, 'AirPlay 已连接');
  ui.video.webkitCurrentPlaybackTargetIsWireless = false;
  ui.video.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'));
  assert.equal(ui.node('span').textContent, '投屏');
});

test('unsupported browser gives device guidance without interrupting local video', t => {
  const ui = fixture('other');
  t.after(() => ui.casting.dispose());
  ui.node('[data-cast]').onclick();
  assert.match(ui.node('[data-cast-note]').textContent, /Safari/);
  assert.deepEqual(ui.events, []);
});

async function player(t, platform) {
  const ui = fixture(platform, true);
  t.after(ui.stop);
  await new Promise(setImmediate);
  return ui;
}

test('AirPlay keeps source and episode through picker timeout, wireless errors and late disconnect events', async t => {
  const {node, video, selection, tick} = await player(t, 'airplay');
  node('[data-cast]').click();
  tick(20000);
  assert.deepEqual(selection(), ['a', '0']);
  video.webkitCurrentPlaybackTargetIsWireless = true;
  video.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'));
  tick(60000);
  video.onplaying();
  video.currentTime = 72;
  video.ontimeupdate();
  video.currentTime = 0;
  video.error = {code: 2};
  video.onerror();
  assert.deepEqual(selection(), ['a', '0']);
  assert.match(node('[data-playback-note]').textContent, /重试本集/);
  node('retry').click();
  video.error = null;
  video.onloadedmetadata();
  assert.equal(video.currentTime, 72);
  assert.equal(video.src, first.url + '?a');
  video.onplaying();
  video.ended = true;
  video.currentTime = video.duration;
  video.onended();
  video.webkitCurrentPlaybackTargetIsWireless = false;
  video.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'));
  video.onended();
  assert.deepEqual(selection(), ['a', '0']);
  tick(10000);
  video.onended();
  assert.deepEqual(selection(), ['a', '0']);
  video.ended = false;
  video.onplaying();
  video.ended = true;
  video.onended();
  assert.deepEqual(selection(), ['a', '1']);
});

test('native wireless playback accepts explicit source and episode changes without blacklisting the old line', async t => {
  const {node, video, selection, tick} = await player(t, 'airplay');
  video.webkitCurrentPlaybackTargetIsWireless = true;
  node('[data-play-episodes]').click();
  tick(21000);
  video.error = {code: 3};
  video.onerror();
  assert.deepEqual(selection(), ['a', '0']);
  const source = node('[name=line]');
  source.value = 'b';
  source.onchange();
  assert.equal(video.src, first.url + '?b');
  assert.equal(source.disabled, false);
  node('[data-next]').click();
  assert.equal(video.src, second.url + '?b');
  assert.deepEqual(selection(), ['b', '1']);
});

test('native Remote Playback protects connecting, connected and disconnect transitions', async t => {
  const {node, video, selection, tick} = await player(t, 'other');
  node('[data-play-episodes]').click();
  video.remote.state = 'connecting';
  tick(21000);
  video.remote.state = 'connected';
  video.onplaying();
  video.currentTime = video.duration;
  video.ended = true;
  video.onended();
  video.remote.state = 'disconnected';
  video.remote.dispatchEvent(new Event('disconnect'));
  video.error = {code: 2};
  video.onerror();
  assert.deepEqual(selection(), ['a', '0']);
});

test('Google Cast waits for user choice on local ended, TV finish and TV errors', async t => {
  const {node, video, cast, session, requests, selection} = await player(t, 'google');
  node('[data-play-episodes]').click();
  video.onplaying();
  let connect;
  cast.requestSession = ok => { connect = () => ok(session); };
  const transfer = node('[data-cast]').click();
  video.ended = true;
  video.currentTime = video.duration;
  video.onended();
  video.error = {code: 2};
  video.onerror();
  assert.deepEqual(selection(), ['a', '0']);
  connect();
  await transfer;
  assert.equal(requests.length, 1);
  video.error = null;
  video.onended();
  const late = session.media.listener;
  Object.assign(session.media, {playerState: 'IDLE', idleReason: 'FINISHED'});
  late(false);
  late(false);
  await new Promise(setImmediate);
  assert.equal(requests.length, 1);
  assert.deepEqual(selection(), ['a', '0']);
  assert.equal(node('button').textContent, '重新播放');
  await node('button').click();
  assert.equal(requests[1].media.url, first.url + '?a');
  assert.equal(requests[1].currentTime, 0);
  late(false);
  session.media.time = 87;
  session.media.listener(true);
  Object.assign(session.media, {playerState: 'IDLE', idleReason: 'ERROR'});
  session.media.listener(false);
  assert.equal(requests.length, 2);
  assert.equal(node('button').textContent, '重试本集');
  await node('button').click();
  assert.equal(requests[2].currentTime, 87);
  node('[data-next]').click();
  await new Promise(setImmediate);
  assert.equal(requests[3].media.url, second.url + '?a');
  assert.deepEqual(selection(), ['a', '1']);
});

test('cancelled picker expires and ordinary playback still switches on timeout and advances once at the real end', async t => {
  const {node, video, selection, tick} = await player(t, 'airplay');
  node('[data-cast]').click();
  tick(20000);
  tick(26000);
  node('retry').click();
  tick(20000);
  assert.deepEqual(selection(), ['b', '0']);
  video.ended = true;
  video.onended();
  video.onplaying();
  video.currentTime = 22;
  video.onended();
  assert.deepEqual(selection(), ['b', '0']);
  video.currentTime = video.duration;
  video.onended();
  video.onended();
  assert.deepEqual(selection(), ['b', '1']);
});

test('Cast starts from preview and a lost receiver never restarts local playback by itself', async t => {
  const {node, video, session, requests, selection, tick} = await player(t, 'google');
  await node('[data-cast]').click();
  assert.equal(requests[0].autoplay, true);
  session.media.time = 95;
  session.listener(false);
  tick(60000);
  assert.equal(video.hidden, true);
  assert.equal(node('[data-play-episodes]').hidden, false);
  assert.match(node('[data-play-label]').textContent, /续看第1集.*95/);
  assert.deepEqual(selection(), ['a', '0']);
  assert.equal(requests.length, 1);
});
