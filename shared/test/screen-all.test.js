// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Every real screen of a computer on one viewer (screen.policy multi + all): shared/pcscreen-all.js for
// the one-to-one app, shared/pcscreen-set.js (Multi-device) and the ch of stream.info in protocol.js.
'use strict';
const assert = require('assert');
const { EventEmitter } = require('events');
const { channel } = require('../screen-ch.js');
const { PcScreenAll } = require('../pcscreen-all.js');
const { PcScreenSet } = require('../pcscreen-set.js');
const P = require('../protocol.js');

const tick = () => new Promise((r) => setImmediate(r));
async function settle() { for (let i = 0; i < 6; i++) await tick(); }

// A fake PcScreen good enough for the extras: mirror only, state recorded, onChange when its mode changes.
function fakeScreen(link, log, extra = {}) {
  const pc = {
    link, mode: 'off', monitorId: null, mac: null, stateKey: '', cfg: { monitor: '' }, onChange: null,
    welcome() { pc.mac = { accept: false, width: 0, height: 0, told: false, multi: false, all: false }; },
    async setMode(m) { pc.mode = m; if (pc.onChange) pc.onChange(); },
    async apply() { if (pc.onChange) pc.onChange(); },
    sendState() { log.push({ t: 'state', ch: pc.link.ch || 0, on: pc.mode !== 'off', monitorId: pc.monitorId, mode: pc.mode }); },
    shutdown() { log.push({ t: 'shutdown', link }); },
    ...extra,
  };
  return pc;
}

async function oneToOne() {
  const log = [];
  const link = Object.assign(new EventEmitter(), { status: { state: 'connected' } });
  const primary = fakeScreen(channel(link, 0), log, { cfg: { monitor: '1' } });
  primary.mac = { accept: false, width: 0, height: 0, told: false, multi: false, all: false };
  const displays = () => [
    { id: '1', x: 0, y: 0, primary: true },
    { id: '2', x: -1920, y: 0 }, // left of the main one
    { id: '3', x: 1920, y: 0 },  // right of it
  ];
  const extras = [];
  const all = new PcScreenAll({
    link, primary, displays,
    make: (l, ch) => {
      const pc = fakeScreen(l, log);
      pc.ch = ch;
      extras.push(pc);
      return pc;
    },
  });
  // Not asking for all: no extra streams.
  primary.mode = 'mirror';
  primary.onChange();
  await settle();
  assert.strictEqual(extras.length, 0, 'no extras without all');
  // The phone asks for every screen (multi + all): the two other monitors, in screen order (left, right).
  primary.mac = { accept: true, width: 0, height: 0, told: true, multi: true, all: true };
  primary.onChange();
  await settle();
  assert.deepStrictEqual(extras.map((x) => [x.ch, x.monitorId, x.mode]), [[1, '2', 'mirror'], [2, '3', 'mirror']]);
  assert.strictEqual(extras[0].link.ch, 1);
  assert.strictEqual(extras[1].link.ch, 2);
  const states = log.filter((x) => x.t === 'state');
  assert.ok(states.some((s) => s.ch === 1 && s.on && s.monitorId === '2'));
  assert.ok(states.some((s) => s.ch === 2 && s.on && s.monitorId === '3'));
  // The main screen follows the shared setting: mirrored monitor changes to 2 -> its extra is monitor 1.
  primary.cfg.monitor = '2';
  primary.onChange();
  await settle();
  assert.deepStrictEqual(extras.map((x) => [x.ch, x.monitorId, x.mode]), [[1, '1', 'mirror'], [2, '3', 'mirror']]);
  // Extend: stream 0 is the virtual monitor, so the extras go away (their state says off).
  primary.mode = 'extend';
  primary.onChange();
  await settle();
  assert.deepStrictEqual(extras.map((x) => x.mode), ['off', 'off']);
  // Back to Mirror: the extras come back.
  primary.mode = 'mirror';
  primary.onChange();
  await settle();
  assert.deepStrictEqual(extras.map((x) => x.mode), ['mirror', 'mirror']);
  // Viewer closes (policy accept false): extras stop.
  primary.mac = { accept: false, width: 0, height: 0, told: true, multi: true, all: true };
  primary.onChange();
  await settle();
  assert.deepStrictEqual(extras.map((x) => x.mode), ['off', 'off']);
  // A computer with only one real monitor gets no extra stream.
  const log2 = [];
  const link2 = Object.assign(new EventEmitter(), { status: { state: 'connected' } });
  const one = fakeScreen(channel(link2, 0), log2, { cfg: { monitor: '1' } });
  one.mode = 'mirror';
  let made = 0;
  const single = new PcScreenAll({ link: link2, primary: one, displays: () => [{ id: '1', x: 0, y: 0, primary: true }], make: () => { made++; return fakeScreen(channel(link2, 1), log2); } });
  one.mac = { accept: true, width: 0, height: 0, told: true, multi: true, all: true };
  one.onChange();
  await settle();
  assert.strictEqual(made, 0, 'one monitor: no extra stream');
  all.shutdown();
  single.shutdown();
  console.log('screen-all one-to-one ok');
}

async function multiDevice() {
  const log = [];
  const hub = new EventEmitter();
  hub.selectedId = null;
  const sessions = new Map([['dev', { connected: true, displayName: () => 'Phone', peerOs: 'android' }]]);
  hub.sessions = sessions;
  hub._connectedIds = () => [...sessions.values()].filter((s) => s.connected).map(() => 'dev');
  hub.scoped = () => {
    const raw = { id: null, status: { state: 'connected' }, on() { return this; }, off() { return this; }, send() { return true; }, bind(id) { this.id = id; return this; } };
    return raw;
  };
  const MODEL = () => [
    { id: '1', name: 'Main', x: 0, y: 0, w: 2560, h: 1440, scale: 1, primary: true },
    { id: '2', name: 'Left', x: -1920, y: 0, w: 1920, h: 1080, scale: 1, primary: false },
  ];
  const set = new PcScreenSet({
    hub, model: MODEL, realModel: MODEL,
    make: (scoped, extendFree) => {
      const pc = fakeScreen(scoped, log);
      pc.view = () => ({ mode: pc.mode });
      pc._extendSize = () => [1920, 1080];
      return pc;
    },
  });
  const pc = set.byId.get('dev');
  assert.ok(pc, 'device has its unit');
  pc.mode = 'mirror';
  pc.cfg = { monitor: '1' };
  pc.mac = { accept: true, width: 0, height: 0, told: true, multi: true, all: true };
  pc.onChange();
  await settle();
  const ex = set.extras.get('dev') && set.extras.get('dev').get(1);
  assert.ok(ex, 'the other real monitor is an extra stream on ch 1');
  assert.strictEqual(ex.monitorId, '2');
  assert.strictEqual(ex.mode, 'mirror');
  assert.strictEqual(set.byId.get('dev').mode, 'mirror', 'stream 0 stays where it was');
  pc.mac = { accept: true, width: 0, height: 0, told: true, multi: true, all: false };
  pc.onChange();
  await settle();
  assert.strictEqual(ex.mode, 'off', 'not asking for all turns the extra off');
  // Without realModel (Linux) nothing automatic happens.
  const hub2 = new EventEmitter();
  hub2.sessions = new Map([['d2', { connected: true, displayName: () => 'Phone', peerOs: 'android' }]]);
  hub2._connectedIds = () => ['d2'];
  hub2.scoped = () => ({ id: null, status: { state: 'connected' }, on() { return this; }, off() { return this; }, send() { return true; }, bind(id) { this.id = id; return this; } });
  const set2 = new PcScreenSet({ hub: hub2, model: MODEL, make: (s) => { const p = fakeScreen(s, log); p.view = () => ({ mode: p.mode }); return p; } });
  const p2 = set2.byId.get('d2');
  p2.mode = 'mirror'; p2.cfg = { monitor: '1' }; p2.mac = { accept: true, width: 0, height: 0, told: true, multi: true, all: true };
  p2.onChange();
  await settle();
  assert.strictEqual((set2.extras.get('d2') || new Map()).size, 0, 'no automatic extras without realModel');
  console.log('screen-all multi-device ok');
}

function protocolCh() {
  const st = P.newRoleSwapState('Phone');
  const out = P.swapRole({ t: 'rtc2.offer', session: 7, ch: 2, kind: 'screen', width: 1920, height: 1080, sdp: 's' }, st);
  assert.strictEqual(out.length, 2);
  assert.deepStrictEqual(out[0], { t: 'stream.info', name: 'Phone', width: 1920, height: 1080, audio: false, ch: 2 });
  assert.strictEqual(out[1].t, 'rtc.offer');
  assert.strictEqual(out[1].ch, 2);
  const back = P.swapRole({ t: 'rtc.answer', session: 7, ch: 2, sdp: 'a' }, P.newRoleSwapState('Phone'));
  assert.strictEqual(back.length, 1);
  assert.deepStrictEqual([back[0].t, back[0].ch], ['rtc2.answer', 2]);
  const main = P.swapRole({ t: 'rtc2.offer', session: 1, kind: 'screen', width: 1920, height: 1080, sdp: 's' }, P.newRoleSwapState('Phone'));
  assert.ok(!('ch' in main[0]) && !('ch' in main[1]), 'stream 0 carries no ch');
  console.log('screen-all protocol ok');
}

(async () => {
  protocolCh();
  await oneToOne();
  await multiDevice();
})().catch((e) => { console.error(e); process.exit(1); });
