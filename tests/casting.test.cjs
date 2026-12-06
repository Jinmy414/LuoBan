const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const script = readFileSync(join(__dirname, '../assets/casting.js'), 'utf8');
const first = { url: 'https://media.example/first.m3u8', title: '示例 · 第1集' };
const second = { url: 'https://media.example/second.m3u8', title: '示例 · 第2集' };

function fixture(platform) {
  const nodes = new Map();
  function node(selector) {
    if (!nodes.has(selector)) nodes.set(selector, { querySelector: node, textContent: '' });
    return nodes.get(selector);
  }
  const video = new EventTarget();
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
  const hooks = {
    current: () => props.current, position: () => 37, shouldPlay: () => props.playing,
    prepareAirPlay: () => events.push('prepare'), persist() {}, handoff: () => events.push('handoff'),
    returnToPage: (time, play) => events.push(['local', time, play]), next: () => false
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
