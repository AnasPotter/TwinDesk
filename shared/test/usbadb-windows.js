// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// shared/usbadb.js on Windows: looking for a phone on the cable starts no reg.exe while the helper
// answers usbWatch, and a phone is still found at the next poll when an event is missed, the helper
// restarts, hangs or is an older one. Counted in processes started, with a helper and a registry made
// here. Also: each app hands its helper to usbadb.watch, and Wired looks at once on 'change'.
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

Object.defineProperty(process, 'platform', { value: 'win32' });
let plugged = false; // the registry's word: a device on the WinUSB driver
let regs = 0;
require('child_process').execFile = (file, args, opts, done) => {
  assert.strictEqual(file, 'reg');
  regs++;
  setImmediate(done, plugged ? null : new Error('no such key'), plugged ? '    Count    REG_DWORD    0x1\r\n' : '');
};
const usbadb = require('../usbadb.js');

const tick = () => new Promise((r) => setTimeout(r, 5));

// windows/helper.js's shape. mode: 'ok' | 'old' (no usbWatch) | 'hung' (its request times out).
class Helper extends EventEmitter {
  constructor() { super(); this.setMaxListeners(100); this.proc = null; this.mode = 'ok'; this.asked = 0; }
  start(quiet) { this.proc = {}; if (!quiet) this.emit('ready', {}); }
  crash() { this.proc = null; this.emit('exit', 1); }
  async request(cmd) {
    assert.strictEqual(cmd, 'usbWatch');
    this.asked++;
    if (!this.proc) throw new Error('helper not running');
    if (this.mode === 'old') throw new Error('unknown command');
    if (this.mode === 'hung') throw new Error('helper: usbWatch timed out');
    return { ok: true, present: plugged };
  }
  usb(present) { this.emit('event', 'usbAdb', { event: 'usbAdb', present }); }
}

const polls = async (n) => {
  const was = regs;
  const said = [];
  for (let i = 0; i < n; i++) said.push(await usbadb.present());
  return { regs: regs - was, said };
};
const all = (r, yes) => r.said.every((v) => v === yes);

async function helperCases() {
  const h = new Helper();
  usbadb.watch(h); // as main.js: before start()
  let r = await polls(1);
  assert.deepStrictEqual([r.regs, r.said[0]], [3, false], 'no helper yet: the system is asked');
  h.start();
  await tick();

  r = await polls(100);
  assert.ok(all(r, false));
  assert.strictEqual(r.regs, 0, 'no phone: no process in 100 polls');

  // Plugged in after the start, the event missed (or it came before the adb driver and said none).
  plugged = true;
  h.usb(false);
  r = await polls(5);
  assert.ok(all(r, true), 'found at the next poll, and kept');
  plugged = false;
  r = await polls(5);
  assert.ok(all(r, false), 'unplugged with no event: gone at the next poll');
  assert.strictEqual(r.regs, 0);

  // Crashed: the system is asked until it is back.
  h.crash();
  plugged = true;
  r = await polls(1);
  assert.deepStrictEqual([r.regs, r.said[0]], [1, true], 'the helper is down: the system');
  // Back with its 'ready' not passed on (Full KVM's service connected, shared/fullkvm/route.js).
  h.start(true);
  plugged = false;
  r = await polls(10);
  assert.ok(all(r, false));
  assert.strictEqual(r.regs, 0, 'asked again without a ready');

  // Too busy to answer once: that poll asks the system, the next one the helper.
  h.mode = 'hung';
  plugged = true;
  r = await polls(1);
  assert.deepStrictEqual([r.regs, r.said[0]], [1, true]);
  h.mode = 'ok';
  assert.strictEqual((await polls(10)).regs, 0);

  // An older helper: the system as before, and the helper isn't asked at every poll.
  h.crash();
  h.mode = 'old';
  plugged = false;
  h.start();
  await tick();
  h.asked = 0;
  r = await polls(5);
  assert.ok(all(r, false));
  assert.deepStrictEqual([r.regs, h.asked], [15, 0]);
  plugged = true;
  assert.ok(all(await polls(2), true));

  // Updated and started again.
  h.crash();
  h.mode = 'ok';
  plugged = false;
  h.start();
  await tick();
  assert.strictEqual((await polls(10)).regs, 0);
  return h;
}

// The real Wired of each app: a plug event looks at adb now, not at the next 2 s poll.
async function wiredCases(h) {
  for (const file of ['windows/wired.js', 'windows/mesh/wired.js', 'mac/wired.js', 'mac/mesh/wired.js']) {
    const { Wired } = require(path.join('../..', file));
    let looked = 0;
    const adb = { available: true, devices: async () => { looked++; return []; } };
    const peer = Object.assign(new EventEmitter(), { all: () => [], ctxOf: () => null });
    const w = new Wired({ adb, raw: { current: null }, peer, getId: () => 'pc', getName: () => 'PC' });
    clearInterval(w.timer); // only the event
    plugged = true;
    h.usb(true);
    await tick();
    assert.ok(looked >= 1, `${file}: looks as soon as a phone is plugged in`);
    plugged = false;
    h.usb(false);
    await tick();
    looked = 0;
    await w._poll();
    assert.strictEqual(looked, 0, `${file}: unplugged, adb isn't asked`);
    w.stop();
  }
}

// main.js and services.js need Electron: their source says it.
function appsWatch() {
  for (const file of ['windows/main.js', 'windows/mesh/main.js', 'mac/services.js', 'mac/mesh/services.js']) {
    const src = fs.readFileSync(path.join(__dirname, '../..', file), 'utf8');
    assert.match(src, /new Helper\(\);\s+require\('[./]+\/shared\/usbadb\.js'\)\.watch\(helper\);/, `${file} hands its helper to usbadb.watch`);
  }
}

(async () => {
  const h = await helperCases();
  await wiredCases(h);
  appsWatch();
  console.log('usbadb-windows: ok');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
