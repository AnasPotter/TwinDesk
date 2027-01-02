// TwinDesk - Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// The phone viewer with several screens of the computer (shared/screen-ch.js, screen.policy multi + all):
// each extra stream has its own <video> in a pane. Focus view: one screen large, the next peeking in (tap, drag or
// push the pointer to slide it in); All: portrait stacks the screens, landscape puts them side by side; the touchpad has one pointer that crosses from screen to screen by itself
// (in.* carries that screen's ch), pinch zooms the screen under the fingers, and an extra stream stopping
// removes its pane and restores the single full-screen viewer.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function fixture(W = 400, H = 800, app = null) {
  const windowEvents = new Map();
  const documentEvents = new Map();
  const frames = [];
  let frameId = 0, now = 10000, timerId = 0;
  const timers = new Map();
  const sent = [], events = [];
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
      dispatchEvent(ev) { e.dispatch(ev.type); }, setAttribute() {}, closest(sel) { return sel === '#td-screens' && e._inControls ? e : null; },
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
  const nodes = { video: main, audio, overlay, 'pointer-cue': pointerCue, kbd, by: Object.assign(el('div', 'by'), { firstChild: el('small') }) };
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
      send: (json) => sent.push(JSON.parse(json)), ready() {}, playing() {}, videoState() {}, videoMetrics() {}, haptic() {}, detail() {}, event: (e) => events.push(e),
      canDecodeVideo: () => true,
      ...(app || {}),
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
  // What a <video> says of itself by nature; the fake ones above say it of their own.
  function Media() {}
  for (const name of ['videoWidth', 'videoHeight', 'srcObject', 'paused', 'readyState']) {
    Object.defineProperty(Media.prototype, name, { get() { return name === 'paused' ? true : name === 'srcObject' ? null : 0; }, set() {}, configurable: true });
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../android/app/src/main/assets/web/viewer.js'), 'utf8'), {
    window, document, HTMLVideoElement: function () {}, HTMLMediaElement: Media, Event: class { constructor(type) { this.type = type; } }, RTCPeerConnection: Peer, MediaStream: class { constructor(tracks) { this.tracks = tracks; } },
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
  return { window, document, body, main, overlay, pointerCue, peers, sent, events, fire, resize, pointer, flushFrames, advance, recv: (m) => window.tdRecv(m) };
}
const tick = () => new Promise((r) => setImmediate(r));
const panes = (f) => f.body.children.filter((c) => c.className === 'td-pane');
const paneOf = (f, video) => panes(f).find((p) => p.children.includes(video));
const videoInPane = (p) => p.children.find((c) => c.tagName === 'VIDEO');
const extraPaneOf = (f) => panes(f).find((p) => videoInPane(p) !== f.main);
const extraVideoOf = (f) => { const p = extraPaneOf(f); return p ? videoInPane(p) : null; };
const px = (v) => parseFloat(v);
const at = (p) => { const [x, y, s] = p.style.transform.match(/-?[0-9.]+/g).map(Number); return { x, y, s, w: px(p.style.width), h: px(p.style.height) }; };
const barOf = (f) => f.body.children.find((c) => c.id === 'td-screens');
const nums = (s) => s.match(/-?[0-9.]+/g).map(Number);

async function setupMulti(f, opts = {}) {
  const recv = f.recv;
  recv({ t: 'opts', inputOn: true, touch: 'pad', tap: true, sound: false, touchpadZoom: true, ...opts });
  recv({ t: 'rtc.offer', session: 11, viewerGeneration: 5, sdp: 'main' });
  await tick();
  f.peers[0].ontrack({ track: { kind: 'video' }, receiver: {} });
  f.main.dispatch('playing');
  // Stream 0: the main screen (the right-hand monitor, x = 1920).
  recv({ t: 'screen.state', on: true, mode: 'mirror', touch: false, display: { id: '2', x: 1920, y: 0, w: 1920, h: 1080, primary: false } });
  // The computer's other monitor (the left-hand one, x = 0) comes on ch 1.
  recv({ t: 'screen.state', on: true, mode: 'mirror', ch: 1, display: { id: '1', x: 0, y: 0, w: 1920, h: 1080, primary: true } });
  recv({ t: 'stream.info', ch: 1, name: 'Phone', width: 1920, height: 1080, audio: false });
  recv({ t: 'rtc.offer', session: 21, ch: 1, viewerGeneration: 5, sdp: 'extra' });
  await tick();
  f.peers[1].ontrack({ track: { kind: 'video' }, receiver: {} });
  if (!opts.focus) barOf(f).children[0].dispatch('click'); // All
  return { extraVideo: extraVideoOf(f), extraPane: extraPaneOf(f), mainPane: paneOf(f, f.main) };
}

async function layoutAndSingleView() {
  const f = fixture(400, 800);
  const recv = f.recv;
  recv({ t: 'opts', inputOn: true, touch: 'pad', tap: true, sound: false, touchpadZoom: true });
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
  assert.strictEqual(extraPaneOf(f) !== undefined, true, 'an extra pane for ch 1');
  recv({ t: 'rtc.offer', session: 21, ch: 1, viewerGeneration: 5, sdp: 'extra' });
  await tick();
  assert.strictEqual(f.peers.length, 2, 'its own peer connection');
  const extraPeer = f.peers[1];
  extraPeer.ontrack({ track: { kind: 'video' }, receiver: {} });
  const extraVideo = extraVideoOf(f);
  const extraPane = extraPaneOf(f);
  const mainPane = paneOf(f, f.main);
  assert.ok(extraVideo && extraPane && mainPane, 'each screen is in its own pane');
  assert.ok(extraVideo.srcObject, 'the extra video plays the extra stream');
  assert.strictEqual(extraVideo.muted, true, 'extras carry no sound');
  assert.ok(f.sent.some((m) => m.t === 'rtc.answer' && m.session === 21 && m.ch === 1), 'extra answer carries ch 1');

  // It starts in the focus view: stream 0 large, the left monitor peeking in at the top (portrait), one All button.
  assert.deepStrictEqual(at(mainPane), { x: 0, y: 88, s: 1, w: 400, h: 712 }, 'the main monitor is large, at the bottom');
  assert.ok(at(extraPane).s < 1 && Number(extraPane.style.opacity) < 1, 'the other one is smaller and dimmed');
  assert.strictEqual(Math.round(at(extraPane).y + 356 + (225 * at(extraPane).s) / 2), 80, 'its picture ends 10% into the page');
  const bar = barOf(f);
  assert.ok(bar && bar.style.display === '', 'the button is shown');
  assert.deepStrictEqual(bar.children.map((b) => b.textContent), ['All']);

  // All, portrait: stacked, the left monitor on top; then side by side in landscape.
  bar.children[0].dispatch('click');
  assert.deepStrictEqual(at(extraPane), { x: 0, y: 0, s: 1, w: 400, h: 399 }, 'left monitor on top in portrait');
  assert.deepStrictEqual(at(mainPane), { x: 0, y: 401, s: 1, w: 400, h: 399 }, 'main monitor under it');
  assert.strictEqual(extraVideo.style.position, 'absolute', 'the video is inside its pane, clipped by it');
  assert.strictEqual(mainPane.classList.contains('td-on'), true, 'the screen the pointer is on is marked');
  assert.deepStrictEqual(bar.children.map((b) => b.textContent), ['1', '2']);
  f.resize(800, 400);
  assert.deepStrictEqual(at(extraPane), { x: 0, y: 0, s: 1, w: 399, h: 400 });
  assert.deepStrictEqual(at(mainPane), { x: 401, y: 0, s: 1, w: 399, h: 400 }, 'side by side on a wide screen');

  // "1": the focus view on the left monitor; the touchpad now drives ch 1.
  bar.children[0].dispatch('click');
  assert.deepStrictEqual(at(extraPane), { x: 0, y: 0, s: 1, w: 712, h: 400 });
  let n = f.sent.length;
  f.pointer('pointerdown', 1, 150, 300);
  f.pointer('pointermove', 1, 180, 320);
  f.pointer('pointerup', 1, 180, 320);
  let moves = f.sent.slice(n).filter((m) => m.t === 'in.mm');
  assert.ok(moves.length > 0 && moves.every((m) => m.ch === 1), 'the touchpad sends in.mm to ch 1');

  // A setting changed on the computer: the stream stops and starts again, the pane, its place and the view stay.
  const place = extraPane.style.transform;
  recv({ t: 'stream.stop', ch: 1, session: 21 });
  assert.strictEqual(extraPeer.connectionState, 'closed');
  recv({ t: 'rtc.offer', session: 22, ch: 1, viewerGeneration: 5, sdp: 'again' });
  await tick();
  f.peers[2].ontrack({ track: { kind: 'video' }, receiver: {} });
  assert.strictEqual(extraPaneOf(f), extraPane);
  assert.strictEqual(extraPane.style.transform, place, 'the same screen, large, on the same side');
  assert.ok(f.sent.some((m) => m.t === 'rtc.answer' && m.session === 22 && m.ch === 1));

  // The extra screen goes: its pane too, the single full-screen viewer is back.
  recv({ t: 'screen.state', ch: 1, on: false });
  assert.strictEqual(extraPaneOf(f), undefined, 'extra pane removed');
  assert.strictEqual(panes(f).length, 0, 'no pane wrappers left');
  assert.strictEqual(f.main.parentNode, f.body, 'the main video is back on the page');
  assert.strictEqual(bar.style.display, 'none', 'pick hidden again');
  assert.strictEqual(f.main.style.left, '');
  assert.strictEqual(f.main.style.top, '');
  assert.strictEqual(f.main.style.position, '');
  assert.strictEqual(f.main.style.display, '');
  f.resize(400, 800);
  const before3 = f.sent.length;
  f.pointer('pointerdown', 4, 200, 400);
  f.pointer('pointermove', 4, 230, 420);
  f.pointer('pointerup', 4, 230, 420);
  const moves3 = f.sent.slice(before3).filter((m) => m.t === 'in.mm');
  assert.ok(moves3.length > 0 && moves3.every((m) => !('ch' in m)), 'single view input is stream 0 again');
}

async function focusViewSlides() {
  const f = fixture(800, 400);
  const { extraPane, mainPane } = await setupMulti(f, { focus: true });
  const large = (p) => at(p).s === 1 && p.style.opacity === '1';
  const input = (n) => f.sent.slice(n).filter((m) => m.t.startsWith('in.'));
  assert.ok(large(mainPane) && !large(extraPane));

  // A tap on the peeking edge slides it in; the computer gets no click, only its pointer moved there.
  let n = f.sent.length;
  f.pointer('pointerdown', 1, 20, 200);
  f.pointer('pointerup', 1, 20, 200);
  assert.ok(large(extraPane) && !large(mainPane), 'the tapped screen is the large one');
  assert.ok(extraPane.style.transition.includes('transform'), 'it slides');
  assert.deepStrictEqual(input(n).map((m) => [m.t, m.ch]), [['in.mm', 1]]);

  // A drag moves both with the finger; let go early it springs back, let go late it completes.
  const rest = at(mainPane).x;
  f.pointer('pointerdown', 2, 780, 200);
  f.pointer('pointermove', 2, 760, 200);
  f.pointer('pointermove', 2, 660, 200);
  assert.ok(Math.abs(at(mainPane).x - (rest - 100)) < 1, 'it follows the finger');
  assert.strictEqual(mainPane.style.transition, 'none');
  f.advance(200);
  f.pointer('pointerup', 2, 660, 200);
  assert.ok(large(extraPane) && at(mainPane).x === rest, 'too short: back where it was');
  f.pointer('pointerdown', 3, 780, 200);
  f.pointer('pointermove', 3, 760, 200);
  f.pointer('pointermove', 3, 400, 200);
  f.advance(200);
  f.pointer('pointerup', 3, 400, 200);
  assert.ok(large(mainPane), 'far enough: it is the large one');

  // Cancelled by the system: back.
  f.pointer('pointerdown', 4, 20, 200);
  f.pointer('pointermove', 4, 40, 200);
  f.pointer('pointermove', 4, 400, 200);
  f.pointer('pointercancel', 4, 400, 200);
  assert.ok(large(mainPane) && !large(extraPane));

  // The pointer: touching its screen's edge does nothing, a push past it slides the view along.
  f.pointer('pointerdown', 5, 700, 200);
  for (let x = 690; x >= 460; x -= 10) f.pointer('pointermove', 5, x, 200);
  for (let i = 0; i < 40 && f.sent[f.sent.length - 1].x > 0; i++) f.pointer('pointermove', 5, 460 - i * 5, 200);
  assert.ok(large(mainPane), 'at the edge it stays');
  for (let x = 250; x >= 100; x -= 10) f.pointer('pointermove', 5, x, 200);
  f.pointer('pointerup', 5, 100, 200);
  assert.ok(large(extraPane), 'pushed past it, the other screen slides in');
  assert.strictEqual(f.sent[f.sent.length - 1].ch, 1);

  // A pen on the peeking edge brings it in; its strokes don't reach the computer until it lifts.
  n = f.sent.length;
  const pen = { pointerType: 'pen', buttons: 1, pressure: 0.5 };
  f.pointer('pointerdown', 9, 780, 200, pen);
  f.pointer('pointermove', 9, 500, 200, pen);
  f.pointer('pointerup', 9, 500, 200, { ...pen, buttons: 0 });
  assert.ok(large(mainPane));
  assert.ok(input(n).every((m) => !m.pen), 'no stroke');
  f.pointer('pointerdown', 9, 500, 200, pen);
  f.pointer('pointerup', 9, 500, 200, { ...pen, buttons: 0 });
  assert.ok(input(n).some((m) => m.t === 'in.md' && m.pen), 'the next one writes');
  f.pointer('pointercancel', 9, 500, 200, pen); // out of range
  f.advance(5000);
  f.pointer('pointerdown', 10, 20, 200);
  f.pointer('pointerup', 10, 20, 200);
  assert.ok(large(extraPane));

  // The extra screen going away mid-drag leaves the single viewer.
  f.pointer('pointerdown', 6, 780, 200);
  f.pointer('pointermove', 6, 600, 200);
  f.recv({ t: 'screen.state', ch: 1, on: false });
  f.pointer('pointerup', 6, 600, 200);
  assert.strictEqual(panes(f).length, 0);
}

async function pointerCrossesWithoutPicking() {
  const f = fixture(800, 400);
  const { extraVideo, extraPane, mainPane } = await setupMulti(f);
  const recv = f.recv;
  assert.ok(f.sent.some((m) => m.t === 'rtc.answer' && m.session === 21 && m.ch === 1));
  assert.strictEqual(mainPane.classList.contains('td-on'), true, 'starts on the main screen');

  // Touch on the extra pane: it must NOT select that pane; the pointer moves on the screen it is on (main).
  let n = f.sent.length;
  f.pointer('pointerdown', 1, 100, 200);
  f.pointer('pointermove', 1, 130, 200);
  f.pointer('pointerup', 1, 130, 200);
  let moves = f.sent.slice(n).filter((m) => m.t === 'in.mm');
  assert.ok(moves.length > 0 && moves.every((m) => !('ch' in m)), 'a finger on another pane still moves the pointer on its screen');
  assert.strictEqual(extraPane.classList.contains('td-on'), false, 'the pane under the finger is not picked');
  assert.strictEqual(mainPane.classList.contains('td-on'), true);

  // Slide left on the main screen: the pointer reaches its left edge and continues onto the left monitor.
  n = f.sent.length;
  f.pointer('pointerdown', 2, 300, 200);
  f.pointer('pointermove', 2, 150, 200);
  f.pointer('pointerup', 2, 150, 200);
  moves = f.sent.slice(n).filter((m) => m.t === 'in.mm');
  const crossed = moves.find((m) => m.ch === 1);
  assert.ok(crossed, 'the pointer crosses into the left monitor without picking it first');
  assert.ok(crossed.x > 0.8 && crossed.x < 1.0, 'it arrives at the right edge of the left monitor');
  assert.strictEqual(extraPane.classList.contains('td-on'), true, 'the left monitor becomes the current screen');
  assert.strictEqual(mainPane.classList.contains('td-on'), false);

  // A tap now clicks on the left monitor where the pointer is.
  n = f.sent.length;
  f.pointer('pointerdown', 3, 200, 200);
  f.pointer('pointerup', 3, 200, 200);
  const clicks = f.sent.slice(n);
  assert.ok(clicks.some((m) => m.t === 'in.md' && m.ch === 1 && m.b === 0), 'the tap clicks on the screen the pointer is on');
  assert.ok(clicks.some((m) => m.t === 'in.mu' && m.ch === 1 && m.b === 0));

  // Slide further left on the left monitor: it stays on ch 1.
  n = f.sent.length;
  f.pointer('pointerdown', 4, 300, 200);
  f.pointer('pointermove', 4, 260, 200);
  f.pointer('pointerup', 4, 260, 200);
  moves = f.sent.slice(n).filter((m) => m.t === 'in.mm');
  assert.ok(moves.length > 0 && moves.every((m) => m.ch === 1), 'the pointer moves on the left monitor');

  // Slide right past the left monitor's right edge: back onto the main screen (stream 0, no ch).
  n = f.sent.length;
  f.pointer('pointerdown', 5, 100, 200);
  f.pointer('pointermove', 5, 400, 200);
  f.pointer('pointerup', 5, 400, 200);
  moves = f.sent.slice(n).filter((m) => m.t === 'in.mm');
  assert.ok(moves.some((m) => !('ch' in m)), 'the pointer crosses back onto the main screen');
  assert.strictEqual(mainPane.classList.contains('td-on'), true);
  assert.strictEqual(extraPane.classList.contains('td-on'), false);
}

async function pinchZoomPerScreen() {
  const f = fixture(400, 800);
  const { extraVideo, extraPane, mainPane } = await setupMulti(f);
  assert.ok(extraPane && mainPane);
  assert.strictEqual(extraVideo.style.transform, 'translate(0px, 0px) scale(1)');
  assert.strictEqual(f.main.style.transform, 'translate(0px, 0px) scale(1)');

  // Pinch out with two fingers on the top (left monitor) pane: that screen zooms, not the main one.
  f.pointer('pointerdown', 1, 150, 200);
  f.pointer('pointerdown', 2, 250, 200);
  f.pointer('pointermove', 1, 50, 200);
  f.pointer('pointermove', 2, 350, 200);
  f.flushFrames();
  let m = nums(extraVideo.style.transform);
  assert.ok(m[2] > 1.5, 'the screen under the fingers zooms');
  assert.strictEqual(f.main.style.transform, 'translate(0px, 0px) scale(1)', 'the other screen keeps its view');
  f.pointer('pointerup', 1, 50, 200);
  f.pointer('pointerup', 2, 350, 200);
  const zoomedExtra = extraVideo.style.transform;

  // Fingers on two different panes are not a pinch on either.
  f.pointer('pointerdown', 3, 150, 200);
  f.pointer('pointerdown', 4, 250, 600);
  f.pointer('pointermove', 3, 50, 200);
  f.pointer('pointermove', 4, 350, 600);
  f.flushFrames();
  f.pointer('pointerup', 3, 50, 200);
  f.pointer('pointerup', 4, 350, 600);
  assert.strictEqual(extraVideo.style.transform, zoomedExtra, 'a pinch across two panes is ignored');
  assert.strictEqual(f.main.style.transform, 'translate(0px, 0px) scale(1)');

  // Pinch on the main (bottom) pane: it zooms too, and the extra screen keeps its zoom.
  f.pointer('pointerdown', 5, 150, 600);
  f.pointer('pointerdown', 6, 250, 600);
  f.pointer('pointermove', 5, 50, 600);
  f.pointer('pointermove', 6, 350, 600);
  f.flushFrames();
  m = nums(f.main.style.transform);
  assert.ok(m[2] > 1.5, 'the main screen zooms as well');
  assert.strictEqual(extraVideo.style.transform, zoomedExtra, 'the first screen keeps its zoom');
  f.pointer('pointerup', 5, 50, 600);
  f.pointer('pointerup', 6, 350, 600);

  // Three fingers pan the zoomed view locally without sending input.
  f.sent.length = 0;
  f.pointer('pointerdown', 7, 100, 600);
  f.pointer('pointerdown', 8, 200, 600);
  f.pointer('pointerdown', 9, 300, 600);
  f.pointer('pointermove', 7, 140, 630);
  f.pointer('pointermove', 8, 240, 630);
  f.pointer('pointermove', 9, 340, 630);
  f.flushFrames();
  f.pointer('pointerup', 7, 140, 630);
  f.pointer('pointerup', 8, 240, 630);
  f.pointer('pointerup', 9, 340, 630);
  const panned = nums(f.main.style.transform);
  assert.ok(panned[0] > 0 && panned[1] > 0, 'three fingers pan the zoomed main screen');
  assert.deepStrictEqual(f.sent.filter((x) => x.t.startsWith('in.')), [], 'local pan does not send input');
}

// The peeking screen is light, the large one (and the one a finger brings in) full; All: every one full.
async function peekingIsLight() {
  const f = fixture(800, 400);
  await setupMulti(f, { focus: true });
  const lights = () => f.events.filter((e) => e.startsWith('light:'));
  assert.deepStrictEqual(lights(), [], 'not at once');
  f.advance(1000);
  assert.deepStrictEqual(lights(), ['light:1']);
  f.pointer('pointerdown', 1, 20, 200);
  assert.deepStrictEqual(lights().slice(1), ['light:'], 'full from the touch on');
  f.pointer('pointerup', 1, 20, 200);
  f.advance(1000);
  assert.deepStrictEqual(lights().slice(2), ['light:0'], 'the main screen peeks in now');
  barOf(f).children[0].dispatch('click');
  f.advance(1000);
  assert.deepStrictEqual(lights().slice(3), ['light:'], 'All: both full');
  barOf(f).children[1].dispatch('click'); // 2: the main screen
  f.advance(1000);
  assert.strictEqual(lights().at(-1), 'light:1');
  f.recv({ t: 'screen.state', ch: 1, on: false });
  assert.strictEqual(lights().at(-1), 'light:');
}

// Tap, then touch and slide: a drag, which goes on to the next screen with one press and one release.
async function dragCrosses() {
  const f = fixture(800, 400);
  const { extraPane } = await setupMulti(f, { focus: true });
  const buttons = (n) => f.sent.slice(n).filter((m) => m.t === 'in.md' || m.t === 'in.mu').map((m) => [m.t, m.ch || 0]);
  const tapThenDown = (id, x) => { f.pointer('pointerdown', id, x, 200); f.pointer('pointerup', id, x, 200); f.advance(100); f.pointer('pointerdown', id + 1, x, 200); };
  tapThenDown(1, 700);
  const n = f.sent.length, tapped = f.sent[n - 1];
  for (let x = 690; x >= 100; x -= 10) f.pointer('pointermove', 2, x, 200);
  assert.deepStrictEqual(buttons(n), [['in.md', 0]], 'held while it moves');
  const down = f.sent.slice(n).find((m) => m.t === 'in.md');
  assert.ok(Math.round((tapped.x - down.x) * 1920) === 4, 'pressed beside the tap: no double click');
  assert.strictEqual(extraPane.style.opacity, '1', 'the other screen slid in');
  f.pointer('pointerup', 2, 100, 200);
  assert.deepStrictEqual(buttons(n), [['in.md', 0], ['in.mu', 1]], 'let go on the other screen');
  const up = f.sent.at(-1);
  assert.ok(up.x > 0 && up.x < 1);

  // A slide a moment after a tap only moves the pointer; two quick taps are two clicks.
  f.advance(1000);
  f.pointer('pointerdown', 3, 400, 200); f.pointer('pointerup', 3, 400, 200);
  f.advance(400);
  let k = f.sent.length;
  f.pointer('pointerdown', 4, 400, 200); f.pointer('pointermove', 4, 440, 200); f.pointer('pointerup', 4, 440, 200);
  assert.deepStrictEqual(buttons(k), []);
  k = f.sent.length;
  tapThenDown(5, 400); f.pointer('pointerup', 6, 400, 200);
  assert.deepStrictEqual(buttons(k).map((b) => b[0]), ['in.md', 'in.mu', 'in.md', 'in.mu']);

  // Tap, touch and hold (a right click), then slide: no left drag after it.
  f.advance(1000);
  k = f.sent.length;
  tapThenDown(20, 400); f.advance(600);
  f.pointer('pointermove', 21, 440, 200); f.pointer('pointerup', 21, 440, 200);
  assert.deepStrictEqual(f.sent.slice(k).filter((m) => m.t === 'in.md').map((m) => m.b), [0, 1]);

  // The screen a drag is on goes away: the button is let go on the one left.
  f.advance(1000);
  f.pointer('pointerdown', 7, 20, 200); f.pointer('pointerup', 7, 20, 200); // whichever peeks at the left
  f.advance(1000);
  barOf(f).children[0].dispatch('click');
  barOf(f).children[1].dispatch('click'); // the main screen
  k = f.sent.length;
  tapThenDown(8, 700);
  for (let x = 690; x >= -900; x -= 10) f.pointer('pointermove', 9, x, 200);
  assert.strictEqual(f.sent.at(-1).ch, 1);
  f.recv({ t: 'screen.state', ch: 1, on: false });
  assert.strictEqual(f.sent.at(-1).t + (f.sent.at(-1).ch || 0), 'in.mu0');
  assert.ok(!('x' in f.sent.at(-1)), 'where the pointer is');
  f.pointer('pointerup', 9, 0, 200);
  assert.strictEqual(buttons(k).filter((b) => b[0] === 'in.md').length, buttons(k).filter((b) => b[0] === 'in.mu').length);

  // Direct touch, every screen shown: a drag over the gap stays one drag.
  const g = fixture(800, 400);
  await setupMulti(g, { touch: 'direct' });
  k = g.sent.length;
  g.pointer('pointerdown', 1, 600, 200); g.pointer('pointermove', 1, 560, 200); g.pointer('pointermove', 1, 200, 200); g.pointer('pointerup', 1, 200, 200);
  assert.deepStrictEqual(g.sent.slice(k).filter((m) => /^in.m[du]$/.test(m.t)).map((m) => [m.t, m.ch || 0]), [['in.md', 0], ['in.mu', 1]]);
}

// The view is as it was left; the edge as wide as chosen.
async function viewAndEdgeKept() {
  const f = fixture(800, 400);
  const opts = { focus: true, view: 'both', peek: 15 };
  const { extraPane, mainPane } = await setupMulti(f, opts);
  assert.deepStrictEqual([at(extraPane).s, at(mainPane).s], [1, 1], 'opened on All');
  barOf(f).children[1].dispatch('click');
  assert.ok(f.events.includes('view:focus'));
  assert.strictEqual(at(mainPane).w, 800 - 120 - 8, '15%');
  f.recv({ t: 'opts', inputOn: true, touch: 'pad', tap: true, touchpadZoom: true, view: 'both', peek: 5 });
  assert.strictEqual(at(mainPane).w, 800 - 40 - 8, '5%, at once; the view in use stays');
  f.recv({ t: 'opts', inputOn: true, touch: 'pad', tap: true, touchpadZoom: true, peek: 99 });
  assert.strictEqual(at(mainPane).w, 800 - 40 - 8);
}

// TdStream: the app draws every screen itself, under the page, and the page says where each goes (TdPicture.kt).
async function everyScreenUnder() {
  const placed = new Map(), paned = new Map();
  const f = fixture(400, 800, {
    place: (x, y, zoom) => placed.set(0, { x, y, zoom }), placeCh: (ch, x, y, zoom) => placed.set(ch, { x, y, zoom }),
    pane: (ch, x, y, w, h, s, o, slide) => paned.set(ch, { x, y, w, h, s, o, slide }),
  });
  f.window.devicePixelRatio = 2;
  const recv = f.recv, html = f.document.documentElement;
  const display = (x, primary) => ({ id: String(x), x, y: 0, w: 1920, h: 1080, primary });
  recv({ t: 'opts', inputOn: true, touch: 'pad', tap: true, sound: false, touchpadZoom: true });
  recv({ t: 'tds.offer', session: 11, viewerGeneration: 5 });
  recv({ t: 'tds.size', session: 11, w: 1920, h: 1080 });
  recv({ t: 'screen.state', on: true, mode: 'mirror', touch: false, display: display(1920, false) });
  assert.ok(html.classList.contains('under') && f.main.classList.contains('under'));
  assert.strictEqual(paned.size, 0, 'by itself it fills the screen');

  recv({ t: 'screen.state', on: true, mode: 'mirror', ch: 1, display: display(0, true) });
  recv({ t: 'tds.offer', session: 21, ch: 1 });
  const extraVideo = extraVideoOf(f);
  assert.ok(!extraVideo.classList.contains('under'), 'no picture yet');
  recv({ t: 'tds.size', session: 20, ch: 1, w: 800, h: 600 });
  assert.strictEqual(extraVideo.videoWidth, 0, 'the size of an older one');
  recv({ t: 'tds.size', session: 21, ch: 1, w: 1920, h: 1080 });
  assert.strictEqual(extraVideo.videoWidth, 1920);
  assert.ok(extraVideo.classList.contains('under'));
  assert.strictEqual(f.peers.length, 0, 'no WebRTC');
  const same = (ch, p) => {
    const a = at(p), b = paned.get(ch);
    assert.deepStrictEqual([b.x, b.y, b.w, b.h, b.s, b.o], [a.x * 2, a.y * 2, a.w * 2, a.h * 2, a.s, Number(p.style.opacity)], `the picture of ${ch} is where its pane is, in the phone's own pixels`);
  };
  const extraPane = extraPaneOf(f), mainPane = paneOf(f, f.main);
  same(0, mainPane); same(1, extraPane);

  // The peeking one is tapped: both slide, in the app too.
  f.pointer('pointerdown', 1, 200, 20); f.pointer('pointerup', 1, 200, 20);
  same(0, mainPane); same(1, extraPane);
  assert.strictEqual(paned.get(1).s, 1);
  assert.ok(paned.get(0).slide && paned.get(1).slide);

  // A pinch zooms that screen's picture only.
  barOf(f).children[0].dispatch('click');
  f.pointer('pointerdown', 2, 150, 200); f.pointer('pointerdown', 3, 250, 200);
  f.pointer('pointermove', 2, 50, 200); f.pointer('pointermove', 3, 350, 200);
  f.flushFrames();
  f.pointer('pointerup', 2, 50, 200); f.pointer('pointerup', 3, 350, 200);
  assert.ok(placed.get(1).zoom > 1.5);
  assert.strictEqual(placed.get(0).zoom, 1);

  // Its line breaks: that one goes through WebRTC, in the same pane, and the other stays.
  recv({ t: 'tds.lost', session: 21, ch: 1 });
  assert.ok(!extraVideo.classList.contains('under') && f.main.classList.contains('under'));
  recv({ t: 'rtc.offer', session: 22, ch: 1, viewerGeneration: 5, sdp: 'extra' });
  await tick();
  f.peers[0].ontrack({ track: { kind: 'video' }, receiver: {} });
  assert.strictEqual(extraPaneOf(f), extraPane);
  assert.ok(f.sent.some((m) => m.t === 'rtc.answer' && m.session === 22 && m.ch === 1));
  assert.ok(html.classList.contains('under'));

  // And gone: the one left fills the screen again.
  recv({ t: 'screen.state', ch: 1, on: false });
  assert.deepStrictEqual([paned.get(0).w, paned.get(1).w], [0, 0]);
  assert.ok(f.main.classList.contains('under'));
  recv({ t: 'stream.stop' });
  assert.ok(!html.classList.contains('under') && !f.main.classList.contains('under'));
}

// A mouse held on one screen and let go on another: let go there, in the middle of it.
async function mouseDragCrosses() {
  const f = fixture(800, 400);
  await setupMulti(f);
  const mouse = { pointerType: 'mouse' }, n = f.sent.length;
  f.pointer('pointerdown', 1, 600, 200, mouse); f.pointer('pointermove', 1, 200, 200, mouse); f.pointer('pointerup', 1, 200, 200, mouse);
  assert.deepStrictEqual(f.sent.slice(n).filter((m) => m.t.startsWith('in.')).map((m) => [m.t, m.ch || 0]), [['in.md', 0], ['in.mm', 1], ['in.mu', 1]]);
  assert.ok(Math.abs(f.sent.at(-1).x - 0.5) < 0.01);
}

async function main() {
  await mouseDragCrosses();
  await everyScreenUnder();
  await peekingIsLight();
  await dragCrosses();
  await viewAndEdgeKept();
  await layoutAndSingleView();
  await focusViewSlides();
  await pointerCrossesWithoutPicking();
  await pinchZoomPerScreen();
  console.log('viewer-multi ok');
}
main().catch((e) => { console.error(e); process.exit(1); });
