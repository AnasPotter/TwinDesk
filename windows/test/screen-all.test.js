// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// One PC, two monitors, the phone viewer asking for every screen (screen.policy multi + all): stream 0
// mirrors the main monitor, ch 1 the other one, each with its own sender and inputs mapped to its own
// monitor (windows/pcscreen.js + shared/pcscreen-all.js + shared/screen-ch.js).
'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

const d1 = { id: 1, label: 'Main', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, displayFrequency: 60 };
const d2 = { id: 2, label: 'Left', bounds: { x: -1280, y: 0, width: 1280, height: 720 }, scaleFactor: 1, displayFrequency: 60 };
const displays = Object.assign(new EventEmitter(), {
  getAllDisplays: () => [d1, d2],
  getPrimaryDisplay: () => d1,
  dipToScreenRect: (_, b) => ({ x: b.x, y: b.y, width: b.width, height: b.height }),
});
const powerMonitor = new EventEmitter();
const ipcMain = new EventEmitter();
const sources = [
  { id: 'screen:1', display_id: '1', name: 'Main' },
  { id: 'screen:2', display_id: '2', name: 'Left' },
];
const load = Module._load;
Module._load = function (id, ...args) {
  if (id === 'electron') {
    return {
      app: { getLocale: () => 'en' }, powerMonitor, ipcMain, BrowserWindow: class extends EventEmitter {},
      desktopCapturer: { getSources: async () => sources }, screen: displays,
    };
  }
  return load.call(this, id, ...args);
};
const PcScreen = require('../pcscreen.js');
const { PcScreenAll } = require('../../shared/pcscreen-all.js');
const { channel } = require('../../shared/screen-ch.js');
Module._load = load;

const tick = () => new Promise((r) => setImmediate(r));
async function settle() { for (let i = 0; i < 10; i++) await tick(); }

function fixture() {
  ipcMain.removeAllListeners();
  powerMonitor.removeAllListeners();
  const sent = [];
  const link = Object.assign(new EventEmitter(), {
    status: { state: 'connected' }, current: { transport: 'ip' }, peerOs: 'android',
    send: (m) => { sent.push(m); return true; },
  });
  let sessions = 0;
  const starts = new Map(), stops = [], lights = [];
  const fakeSender = (ch) => {
    const s = Object.assign(new EventEmitter(), {
      ch,
      setLight: (n, on) => lights.push([ch, on]),
      start: (opts) => { const n = (ch + 1) * 1000000 + (++sessions); starts.set(n, { ...opts, ch }); return n; },
      stop: (n) => { stops.push(n); if (ch) link.send({ t: 'rtc2.stop', session: n, ch }); },
    });
    return s;
  };
  const helperCalls = [];
  const helper = { send: (cmd, args) => helperCalls.push([cmd, args]) };
  const settings = { pcScreen: { monitor: '1', mbps: 20, input: true, sound: true, fps: 0, maxHeight: 0, remote: true, extendSize: 'mac' }, keys: {}, windows: {}, monitor: {} };
  const vdd = { state: { installed: false, checked: false }, addMode() {}, setOn: async () => null, find: async () => null };
  const link0 = channel(link, 0);
  const primary = new PcScreen({ link: link0, helper, sender: fakeSender(0), vdd, settings, inputAllowed: () => true, onChange: () => primary.sendState() });
  const extras = [];
  const all = new PcScreenAll({
    link, primary,
    make: (l, ch) => {
      const pc = new PcScreen({ link: l, helper, sender: fakeSender(ch), vdd, settings, inputAllowed: () => true, onChange() {} });
      pc.onMoved = null;
      extras.push(pc);
      return pc;
    },
    displays: () => [
      { id: '1', x: 0, y: 0, primary: true },
      { id: '2', x: -1280, y: 0 },
    ],
  });
  link.emit('welcome');
  return { link, sent, starts, stops, lights, helperCalls, primary, extras, all, settings };
}

test('the phone asks for every screen: stream 0 mirrors the main monitor, ch 1 the other', async () => {
  const f = fixture();
  f.link.emit('screen.policy', { t: 'screen.policy', accept: true, width: 800, height: 600, multi: true, all: true });
  await settle();
  assert.equal(f.primary.mac.accept, true);
  assert.equal(f.primary.mac.all, true);
  // The viewer starts Mirror (as the phone does when the computer is not sharing yet).
  f.link.emit('screen.ctl', { t: 'screen.ctl', share: true, mode: 'mirror' });
  await settle();
  assert.equal(f.primary.mode, 'mirror');
  assert.equal(f.extras.length, 1, 'a PcScreen for the other monitor');
  const extra = f.extras[0];
  assert.equal(extra.link.ch, 1);
  assert.equal(extra.monitorId, '2');
  assert.equal(extra.mode, 'mirror');
  // Its screen.state goes out on ch 1 with its display, so the phone can lay it out.
  const st1 = f.sent.filter((m) => m.t === 'screen.state' && m.ch === 1 && m.on === true).at(-1);
  assert.ok(st1, 'extra screen.state on ch 1');
  assert.equal(st1.display.id, '2');
  assert.equal(st1.modes.length, 0);
  const st0 = f.sent.filter((m) => m.t === 'screen.state' && !('ch' in m) && m.on === true).at(-1);
  assert.ok(st0, 'stream 0 screen.state has no ch');
  assert.equal(st0.display.id, '1');
  // Stream 0 started capturing the main monitor (with sound, as its settings say).
  const mainStart = [...f.starts.values()].find((s) => s.ch === 0);
  assert.ok(mainStart && mainStart.sourceId === 'screen:1');
  assert.equal(mainStart.audio, true);
  // The phone answers the extra stream's screen.state with a policy on ch 1: it starts on display 2, no sound.
  f.link.emit('screen.policy', { t: 'screen.policy', accept: true, ch: 1, width: 800, height: 600 });
  await settle();
  assert.equal(extra.mac.accept, true);
  const extraStart = [...f.starts.values()].find((s) => s.ch === 1);
  assert.ok(extraStart, 'extra stream started');
  assert.equal(extraStart.sourceId, 'screen:2');
  assert.equal(extraStart.audio, false, 'the sound stays with stream 0');
  // Input with ch 1 is mapped over the second monitor; stream 0 gets its own.
  const got = [], gotMain = [];
  extra.input.handle = (m, moveTo) => { got.push(m); moveTo(m.x, m.y); };
  f.primary.input.handle = (m, moveTo) => { gotMain.push(m); moveTo(m.x, m.y); };
  f.link.emit('in.mm', { t: 'in.mm', x: 0.5, y: 0.5, ch: 1 });
  assert.equal(got.length, 1);
  assert.equal(gotMain.length, 0, 'stream 0 never hears ch 1 input');
  const moved = f.helperCalls.filter(([c]) => c === 'moveTo').map(([, a]) => a);
  assert.equal(moved.length, 1);
  assert.deepEqual(moved[0], { x: -640, y: 360 }); // in the Left monitor's own screen coordinates
  f.link.emit('in.mm', { t: 'in.mm', x: 0.5, y: 0.5 });
  assert.equal(gotMain.length, 1, 'stream 0 hears input without ch');
  assert.deepEqual(f.helperCalls.filter(([c]) => c === 'moveTo').map(([, a]) => a).at(-1), { x: 960, y: 540 });
  // Asking for all stops: the extra stream stops and says so on ch 1.
  f.link.emit('screen.policy', { t: 'screen.policy', accept: false, multi: true, all: true });
  await settle();
  assert.equal(extra.mode, 'off');
  assert.ok(f.stops.length > 0 && f.sent.some((m) => m.t === 'rtc2.stop' && m.ch === 1), 'extra stopped on ch 1');
  assert.ok(f.sent.some((m) => m.t === 'screen.state' && m.ch === 1 && m.on === false), 'extra state off on ch 1');
  f.all.shutdown();
});

test('a setting changed while every screen is shown reaches the other monitor too', async () => {
  const f = fixture();
  f.link.emit('screen.policy', { t: 'screen.policy', accept: true, width: 800, height: 600, multi: true, all: true });
  f.link.emit('screen.ctl', { t: 'screen.ctl', share: true, mode: 'mirror' });
  await settle();
  f.link.emit('screen.policy', { t: 'screen.policy', accept: true, ch: 1, width: 800, height: 600 });
  await settle();
  const last = (ch) => [...f.starts.values()].filter((s) => s.ch === ch).at(-1);
  assert.equal(last(1).mbps, 20);
  Object.assign(f.settings.pcScreen, { mbps: 50, fps: 30 });
  await Promise.all([f.primary.apply(), f.all.apply()]);
  await settle();
  for (const ch of [0, 1]) assert.deepEqual([last(ch).mbps, last(ch).fps], [50, 30], `ch ${ch}`);
  const n = f.starts.size;
  await f.all.apply();
  assert.equal(f.starts.size, n, 'nothing changed: the stream goes on');
  assert.deepEqual(f.all.view().map((o) => [o.ch, o.monitor]), [[1, '2']]);
  f.settings.pcScreen.sound = false;
  await f.all.apply();
  assert.equal(f.starts.size, n, 'the sound is stream 0’s: the other monitor goes on');
  let released = 0;
  f.extras[0].input.release = () => { released++; };
  f.settings.pcScreen.input = false;
  f.all.applyInput();
  assert.equal(released, 1, 'Receive input off lets go there too');
  // The phone's All screens switched off: only stream 0 is left.
  f.link.emit('screen.policy', { t: 'screen.policy', accept: true, width: 800, height: 600, multi: true, all: false });
  await settle();
  assert.equal(f.extras[0].mode, 'off');
  assert.equal(f.primary.mode, 'mirror');
  assert.deepEqual(f.all.view(), []);
  f.all.shutdown();
});

test('a screen that only peeks in on the phone is light, in the same session', async () => {
  const f = fixture();
  const policy = (o) => f.link.emit('screen.policy', { t: 'screen.policy', accept: true, width: 800, height: 600, ...o });
  policy({ multi: true, all: true });
  f.link.emit('screen.ctl', { t: 'screen.ctl', share: true, mode: 'mirror' });
  await settle();
  policy({ ch: 1, light: true });
  await settle();
  assert.equal([...f.starts.values()].find((s) => s.ch === 1).light, true, 'starts light');
  const n = f.starts.size;
  policy({ ch: 1, light: false });
  policy({ multi: true, all: true, light: true });
  await settle();
  assert.deepEqual(f.lights.filter(([ch, on]) => (ch ? on === false : on === true)), [[1, false], [0, true]]);
  assert.equal(f.starts.size, n, 'no new session');
  assert.equal(f.stops.length, 0);
  f.all.shutdown();
});
