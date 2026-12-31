// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// A quiet link (shared/quiet.js, #143) whose host got a new address (another Wi-Fi, a new lease), in each
// guest (link.js of Mac, Windows, Linux, and the multi-device ones) with its own discovery: found within
// seconds, by one probe. Nothing moved, a computer on two networks, one that comes and goes, made-up
// beacons: the pings are counted, and the healthy session stays.
// Fake sockets and a fake clock; the apps' own code.
// Run with: node shared/test/quiet-moved.js
'use strict';

const assert = require('assert');
const os = require('os');
const path = require('path');

const nets = { eth0: [{ family: 'IPv4', internal: false, address: '10.0.0.2', netmask: '255.255.255.0' }] };
os.networkInterfaces = () => nets; // read on every beacon, slow on Windows: hours of them here

process.env.NODE_PATH = ['mac', 'windows', 'linux'].map((a) => path.join(__dirname, '..', '..', a, 'node_modules')).join(path.delimiter);
require('module').Module._initPaths();

const P = require('../protocol.js');
const Q = require('../quiet.js');

const log = console.log;
console.log = () => {}; // the links' own lines
let clock = 1_700_000_000_000;
Date.now = () => clock;

const A = '10.0.0.5'; // where the session is
const B = '10.0.1.9';
const HOUR = 3600;
const SAFETY = HOUR * 1000 / Q.QUIET_PING_MS; // the pings of a quiet hour

// A session on A, its host answering; `sees`: where its beacons come from, changed by the test.
function session(app, file, { quiet = true } = {}) {
  Q._reset();
  const own = file === 'mac/link.js'; // it keeps its hosts itself
  const { Discovery } = require(`../../${app}/discovery.js`);
  const Mod = require(`../../${file}`);
  const Link = Mod.Link || Mod;
  const disc = new Discovery({ id: 'g1', macId: 'g1', name: 'Guest', macName: 'Guest' }, 1);
  disc.rankAddress = () => 2; // the Mac's: else a program asks what each network is, every minute of these hours
  const entry = { macId: 'h1', id: 'h1', macName: 'Host', name: 'Host', address: A, port: 47800, fp: 'AA', token: 't', os: app === 'mac' ? 'mac' : 'win' };
  const link = own ? new Link({ macId: 'g1', macName: 'Guest' }, { resolve: (id) => disc.get(id) })
    : new Link({ device: { id: 'g1', name: 'Guest' }, busy: () => false, store: { load: () => entry, save() {}, clear() {} }, resolveAddress: (id) => disc.get(id), rankAddress: () => 2 });
  const s = { link, disc, sees: [A], pings: 0, alive: true, closed: false, sec: 0 };
  const hear = (m) => { ws.lastRx = clock; link._onMessage(JSON.stringify(m), ws); };
  const ws = s.ws = {
    OPEN: 1, readyState: 1, transport: 'ip', address: A, port: 47800, bufferedAmount: 0, lastRx: clock,
    send(text) {
      const m = JSON.parse(text);
      if (m.t !== 'ping') return;
      s.pings++;
      if (s.alive) s.answer = m.ts;
    },
    terminate() { s.closed = true; ws.readyState = 3; },
    close() { ws.terminate(); },
  };
  const beacon = () => {
    for (const address of s.sees) disc._onMessage(Buffer.from(JSON.stringify({ t: P.T.BEACON, v: P.PROTOCOL_VERSION, id: 'h1', name: 'Host', port: 47800, fp: 'AA', os: entry.os })), { address, port: 1 });
    disc._prune();
  };
  s.run = (seconds, each = () => {}) => {
    for (let i = 0; i < seconds && !s.closed; i++) {
      clock += 1000;
      each(i);
      if (++s.sec % (P.BEACON_MS / 1000) === 0) beacon();
      if (link._keepalive) link._keepalive(); else link._beat();
      if (s.answer) { const ts = s.answer; s.answer = 0; hear({ t: 'pong', ts }); }
    }
    return s;
  };
  s.end = () => {
    if (link.unquiet) link.unquiet();
    for (const t of Object.values(link.timers)) { clearInterval(t); clearTimeout(t); }
  };
  Object.assign(link, { ws, mode: 'session', transport: 'ip', lastRx: clock });
  if (own) Object.assign(link, { host: entry, hosts: [entry], address: A, _save() {} });
  beacon();
  link._onWelcome({ t: 'welcome', macName: 'Host', os: entry.os });
  clearInterval(link.timers.ping); // the test beats, on its own clock
  if (quiet) hear({ t: 'idle', on: true });
  s.run(20); // quiet 15 s after it opened
  assert.equal(!!ws.quietSince, quiet, `${file}: quiet`);
  s.pings = 0;
  return s;
}

// An hour with the host alive on A: the pings it costs. sees(second): where it's seen.
function hour(app, file, sees, what) {
  const s = session(app, file);
  s.run(HOUR, (i) => { s.sees = sees(i); });
  assert.equal(s.closed, false, `${file}: ${what}: the healthy session stays`);
  s.end();
  return s.pings;
}

function run(app, file) {
  // Moved: gone from A, seen at B 3 s later. Once discovery has dropped A, one probe, then its 8 s.
  {
    const s = session(app, file);
    s.alive = false;
    s.sees = [];
    s.run(3);
    s.sees = [B];
    const t0 = s.sec;
    s.run(HOUR);
    assert.equal(s.closed, true, `${file}: moved: closed`);
    const took = s.sec - t0;
    assert.ok(took * 1000 <= P.DEVICE_STALE_MS + Q.PROBE_MS + 4000, `${file}: moved: noticed after ${took} s`);
    assert.equal(s.pings, 1, `${file}: moved: one probe`);
    s.end();
  }

  // Moved right after a false alarm: that one's turn waits, it isn't lost.
  {
    const s = session(app, file);
    s.sees = [B];
    s.run(30);
    assert.equal(s.pings, 1, `${file}: seen elsewhere, alive: one probe`);
    s.sees = [A];
    s.run(30);
    s.alive = false;
    s.sees = [B];
    s.run(HOUR);
    assert.ok(s.closed && s.sec * 1000 <= 20000 + Q.QUIET_PING_MS + P.DEVICE_STALE_MS + Q.PROBE_MS + 4000, `${file}: moved after a false alarm: noticed after ${s.sec} s`);
    s.end();
  }

  // Nothing moved: not one ping more than before.
  assert.equal(hour(app, file, () => [A], 'still'), SAFETY, `${file}: still: only the safety pings`);
  assert.equal(hour(app, file, () => [], 'unseen'), SAFETY, `${file}: not seen at all (beacons don't get here): only the safety pings`);
  // On two networks. Linux's discovery keeps the last beacon's address, so there it looks moved: one probe.
  const two = hour(app, file, () => [A, B], 'two addresses');
  assert.ok(two <= SAFETY + (app === 'linux' ? 1 : 0), `${file}: two addresses: ${two} pings`);
  assert.ok(hour(app, file, () => [B], 'only elsewhere') <= SAFETY + 1, `${file}: a session through another address (Tailscale): one probe`);

  // The worst a network or somebody on it can do: a probe every MOVED_MS, beside the safety pings.
  for (const [what, sees] of [
    ['comes and goes', (i) => (Math.floor(i / 15) % 2 ? [B] : [A])],
    ['flips every beacon', (i) => (Math.floor(i / 2) % 2 ? [B] : [A])],
    ['made-up beacons beside its own', (i) => [A, `10.9.8.${i % 250}`]],
    ['made-up beacons only', (i) => [`10.9.8.${i % 250}`]],
  ]) {
    const n = hour(app, file, sees, what);
    assert.ok(n <= 2 * SAFETY, `${file}: ${what}: ${n} pings in an hour`);
  }

  // Not quiet: discovery changes nothing (as many pings as with nothing moving).
  {
    const pings = (sees) => {
      const s = session(app, file, { quiet: false });
      s.run(300, (i) => { s.sees = sees(i); });
      assert.equal(s.closed, false);
      s.end();
      return s.pings;
    };
    assert.equal(pings(() => [B]), pings(() => [A]), `${file}: a normal link pings as ever`);
  }
  log(`  ${file}: ok`);
}

for (const app of ['mac', 'windows', 'linux']) for (const file of [`${app}/link.js`, `${app}/mesh/link.js`]) run(app, file);

// An address someone told us (links.js _resolve), and Bluetooth: not where discovery hears it.
{
  const ws = { quietSince: 1 };
  Q.moved(ws, A, { address: B, port: 1 }, clock);
  Q.moved(ws, A, { address: 'ble:1', lastSeen: clock }, clock);
  Q.moved(ws, A, null, clock);
  assert.equal(ws.quietProbe, undefined);
}

log('quiet-moved: ok');
process.exit(0);
