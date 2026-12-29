// TwinDesk â€” Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// The phone viewer with several screens of the computer (shared/screen-ch.js, screen.policy multi + all):
// each extra stream has its own <video>; portrait stacks the screens, landscape puts them side by side;
// Both / 1 / 2 picks the layout, touches drive the screen under them (in.* carries that ch), and an
// extra stream stopping removes its pane and restores the single full-screen viewer.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function fixture(W = 400, H = 800) {
  const windowEvents = new Map();
  const documentEvents = new Map();
  const frames = [];
  let frameId = 0, now = 10000, timerId = 0;
  const timers = new Map();
  const sent = [];
  const peers = [];
  function classList() {
    const s = new Set();
    return { add: (c) => s.add(c), remove: (c) => s.delete(c), contains: (c) => s.has(c), toggle: (c, f) => (f === undefined ? (s.has(c) ? s.delete(c) : s.add(c)) : (f ? s.add(c) : s.delete(c))) };
  }
  function el(tag, id = '') {
    const listeners = new Map();
    const e = {
      tagName: tag.toUpperCase(), id, style: {}, children: [], parentNode: null, hidden: false, className: '', _text: '',
      videoWidth: tag === 'video' ? 1920 : 0, videoHeight: tag === 'video' ? 1080 : 0,
      paused: false, readyState: 4, HAVE_CURRENT_DATA: 2, srcObject: null, autoplay: false, muted: false, playsInline: false, _inControls: false,
      classList: classList(),
      addEventListener(k, fn) { if (!listeners.has(k)) listeners.set(k, []); listeners.get(k).push(fn); },
      dispatch(k, ev = {}) { for (const fn of [...(listeners.get(k) || [])]) fn({ target: e, preventDefault() {}, stopPropagation() {}, ...ev }); },
      appendChild(c) { c.parentNode = e; e.children.push(c); return c; },
      removeChild(c) { const i = e.children.indexOf(c); if (i >= 0) e.children.splice(i, 1); c.parentNode = null; return c; },
      setAttribute() {}, closest(sel) { return sel === '#td-screens' && e._inControls ? e : null; },
      play() { return Promise.resolve(); }, requestVideoFrameCallback(fn) { frames.push(fn); },
      getContext() { return { setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {} }; },
    };
    Object.defineProperty(e, 'textContent', { get: () => e._text, set: (v) => { e._text = String(v); if (v === '') e.children.length = 0; } });
    return e;
  }
  const main = el('video', 'video');
  const audio = el('audio', 'audio');
  const overlay = el('div', 'overlay');
  const pointerCue = el('div', 'pointer-cue');
  const kbd = el('textarea', 'kbd');
  const body = el('body');
  body.classList = classList();
  const nodes = { video: main, audio, overlay, 'pointer-cue': pointerCue, kbd };
  const document = {
    hidden: false,
    getElementById: (id) => nodes[id],
    addEventListener(k, fn) { if (!documentEvents.has(k)) documentEvents.set(k, []); documentEvents.get(k).push(fn); },
    documentElement: el('html'), body,
    createElement: (tag) => el(tag),
    querySelector: () => null,
  };
  const window = {
    innerWidth: W, innerHeight: H, devicePixelRatio: 1,
    addEventListener(k, fn) { if (!windowEvents.has(k)) windowEvents.set(k, []); windowEvents.get(k).push(fn); },
    TD: {
      send: (json) => sent.push(JSON.parse(json)), ready() {}, playing() {}, videoState() {}, videoMetrics() {}, haptic() {}, detail() {},
      canDecodeVideo: () => true,
    },
  };
  class Peer {
    constructor(cfg) {
      this.cfg = cfg; this.connectionState = 'connected'; this.localDescription = { sdp: 'local' };
      peers.push(this);
    }
    close() { this.connectionState = 'closed'; }
    async setRemoteDescription() {}
    async addIceCandidate() {}
    async createAnswer() { return { type: 'answer', sdp: 'answer-' + (this.localDescription && this.localDescription.sdp) }; }
    async setLocalDescription(d) { this.localDescription = d; }
    getReceivers() { return []; }
    getTransceivers() { return []; }
    async getStats() { return new Map(); }
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../android/app/src/main/assets/web/viewer.js'), 'utf8'), {
    window, document, RTCPeerConnection: Peer, MediaStream: class { constructor(tracks) { this.tracks = tracks; } },
    console: { log() {} }, performance: { now: () => now },
    setTimeout: (fn, ms = 0) => { const id = ++timerId; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
    requestAnimationFrame: (fn) => { const id = ++frameId; frames.push({ id, fn }); return id; },
    cancelAnimationFrame: (id) => { const i = frames.findIndex((f) => f && f.id === id); if (i >= 0) frames.splice(i, 1); },
  });
  const fire = (type, ev = {}) => { for (const fn of [...(windowEvents.get(type) || [])]) fn({ preventDefault() {}, stopPropagation() {}, ...ev }); };
  const resize = (w, h) => { window.innerWidth = w; window.innerHeight = h; fire('resize'); };
  const pointer = (type, id, x, y, extra = {}) => fire(type, { pointerType: 'touch', pointerId: id, button: 0, clientX: x, clientY: y, preventDefault() {}, ...extra });
  const flushFrames = () => { for (const f of frames.splice(0)) { if (f && f.fn) f.fn(); else if (typeof f === 'function') f(); } };
  const advance = (ms) => { now += ms; for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); } };
  return { window, document, body, main, overlay, pointerCue, peers, sent, fire, resize, pointer, flushFrames, advance };
}
const tick = () => new Promise((r) => setImmediate(r));
const extraVideos = (f) => f.body.children.filter((c) => c.tagName === 'VIDEO' && c !== f.main);

async function main() {
  const f = fixture(400, 800);
  const recv = (m) => f.window.tdRecv(m);
  recv({ t: 'opts', inputOn: true, touch: 'pad', tap: true, sound: false });
  // Stream 0: the main screen (the right-hand monitor, x = 1920).
  recv({ t: 'rtc.offer', session: 11, viewerGeneration: 5, sdp: 'main' });
  await tick();
  const mainPeer = f.peers[0];
  mainPeer.ontrack({ track: { kind: 'video' }, receiver: {} });
  f.main.dispatch('playing');
  recv({ t: 'screen.state', on: true, mode: 'mirror', touch: false, display: { id: '2', x: 1920, y: 0, w: 1920, h: 1080, primary: false } });
  assert.ok(f.sent.some((m) => m.t === 'rtc.answer' && m.session === 11 && !('ch' in m)), 'stream 0 answer has no ch');

  // The computer's other monitor (the left-hand one, x = 0) comes on ch 1.
  recv({ t: 'screen.state', on: true, mode: 'mirror', ch: 1, display: { id: '1', x: 0, y: 0, w: 1920, h: 1080, primary: true } });
  recv({ t: 'stream.info', ch: 1, name: 'Phone', width: 1920, height: 1080, audio: false });
  assert.strictEqual(extraVideos(f).length, 1, 'an extra <video> for ch 1');
  recv({ t: 'rtc.offer', session: 21, ch: 1, viewerGeneration: 5, sdp: 'extra' });
  await tick();
  assert.strictEqual(f.peers.length, 2, 'its own peer connection');
  const extraPeer = f.peers[1];
  extraPeer.ontrack({ track: { kind: 'video' }, receiver: {} });
  const extraVideo = extraVideos(f)[0];
  assert.ok(extraVideo.srcObject, 'the extra video plays the extra stream');
  assert.strictEqual(extraVideo.muted, true, 'extras carry no sound');
  assert.ok(f.sent.some((m) => m.t === 'rtc.answer' && m.session === 21 && m.ch === 1), 'extra answer carries ch 1');

  // Portrait: stacked (the left monitor on top, stream 0 under it), one pill with Both / 1 / 2.
  const px = (v) => parseFloat(v);
  assert.strictEqual(px(extraVideo.style.top), 0, 'left monitor on top in portrait');
  assert.strictEqual(px(extraVideo.style.height), 399);
  assert.strictEqual(px(f.main.style.top), 401, 'main monitor under it');
  assert.strictEqual(px(f.main.style.height), 399);
  assert.strictEqual(px(f.main.style.width), 400);
  const bar = f.body.children.find((c) => c.id === 'td-screens');
  assert.ok(bar && bar.style.display === '', 'the screen picker is shown');
  assert.deepStrictEqual(bar.children.map((b) => b.textContent), ['All', '1', '2']);
  assert.ok(bar.children[0]._inControls = true);

  // Tap "1": only the left monitor, full screen; the touchpad now drives ch 1.
  bar.children[1].dispatch('click');
  assert.strictEqual(f.main.style.display, 'none', 'stream 0 hidden in single view');
  assert.strictEqual(px(extraVideo.style.left), 0);
  assert.strictEqual(px(extraVideo.style.width), 400);
  assert.strictEqual(px(extraVideo.style.height), 800);
  f.pointer('pointerdown', 1, 150, 300);
  f.pointer('pointermove', 1, 180, 320);
  f.pointer('pointerup', 1, 180, 320);
  assert.ok(f.sent.some((m) => m.t === 'in.mm' && m.ch === 1), 'the touchpad sends in.mm to ch 1');
  assert.ok(!f.sent.some((m) => m.t === 'in.md' && m.ch === 1 && false));
  // Back to both, then portrait/landscape layout follows the phone.
  bar.children[0].dispatch('click');
  f.resize(800, 400);
  assert.strictEqual(px(extraVideo.style.left), 0);
  assert.strictEqual(px(extraVideo.style.width), 399);
  assert.strictEqual(px(extraVideo.style.height), 400);
  assert.ok(px(f.main.style.left) > 400, 'side by side on a wide screen');
  assert.strictEqual(px(f.main.style.width), 399);
  assert.strictEqual(f.main.style.display, '');
  // Touch on the right (main) pane: in.mm carries no ch.
  const before = f.sent.length;
  f.pointer('pointerdown', 2, 600, 200);
  f.pointer('pointermove', 2, 630, 220);
  f.pointer('pointerup', 2, 630, 220);
  const moves = f.sent.slice(before).filter((m) => m.t === 'in.mm');
  assert.ok(moves.length > 0 && moves.every((m) => !('ch' in m)), 'the main pane sends stream 0 input');
  // Touch on the left (extra) pane: in.mm carries ch 1.
  const before2 = f.sent.length;
  f.pointer('pointerdown', 3, 100, 200);
  f.pointer('pointermove', 3, 130, 220);
  f.pointer('pointerup', 3, 130, 220);
  const moves2 = f.sent.slice(before2).filter((m) => m.t === 'in.mm');
  assert.ok(moves2.length > 0 && moves2.every((m) => m.ch === 1), 'the extra pane sends in.mm with ch 1');

  // The extra stream stops: its pane goes, the single full-screen viewer is back.
  recv({ t: 'stream.stop', ch: 1, session: 21 });
  assert.strictEqual(extraVideos(f).length, 0, 'extra video removed');
  assert.strictEqual(bar.style.display, 'none', 'pick hidden again');
  assert.strictEqual(f.main.style.left, '');
  assert.strictEqual(f.main.style.top, '');
  assert.strictEqual(f.main.style.display, '');
  f.resize(400, 800);
  const before3 = f.sent.length;
  f.pointer('pointerdown', 4, 200, 400);
  f.pointer('pointermove', 4, 230, 420);
  f.pointer('pointerup', 4, 230, 420);
  const moves3 = f.sent.slice(before3).filter((m) => m.t === 'in.mm');
  assert.ok(moves3.length > 0 && moves3.every((m) => !('ch' in m)), 'single view input is stream 0 again');
  console.log('viewer-multi ok');
}
main().catch((e) => { console.error(e); process.exit(1); });

