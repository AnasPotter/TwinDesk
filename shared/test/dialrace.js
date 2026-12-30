// A paired computer's addresses dialled together (shared/dialrace.js), through the real link.js of every
// platform on a made-up network and clock: how long, how many dials, and that only one is ever spoken to.
// Run with: node shared/test/dialrace.js
'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const os = require('os');
const path = require('path');

const ROOT = process.env.DIALRACE_ROOT || path.join(__dirname, '..', '..'); // another checkout, to see it fail there
const req = (f) => require(path.join(ROOT, f));
console.log = () => {};

// ---- a clock that moves only when told ----
let now = 1e12;
let timers = [];
let order = 0;
const later = (fn, ms, every) => {
  const t = { at: now + (ms || 0), fn, every, n: order++, unref: () => t, ref: () => t };
  timers.push(t);
  return t;
};
global.setTimeout = (fn, ms, ...a) => later(() => fn(...a), ms);
global.setInterval = (fn, ms, ...a) => later(() => fn(...a), ms, ms);
global.clearTimeout = global.clearInterval = (t) => { timers = timers.filter((x) => x !== t); };
Date.now = () => now;
function run(ms) {
  const end = now + ms;
  for (;;) {
    const t = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at || a.n - b.n)[0];
    if (!t) break;
    now = Math.max(now, t.at);
    if (t.every) t.at = now + t.every; else clearTimeout(t);
    t.fn();
  }
  now = end;
}

// ---- a network: address -> {kind: dead | refused | wrong | good, ms: when it answers} ----
let net = {};
let dials = []; // every socket opened
const FP = 'aa'.repeat(32);
const P = req('shared/protocol.js');
class FakeSocket extends EventEmitter {
  constructor(url, opts) {
    super();
    this.host = /^wss:\/\/\[?([^\]]*?)\]?:\d+$/.exec(url)[1];
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.sent = [];
    this.at = now;
    dials.push(this);
    const n = net[this.host] || { kind: 'dead' };
    if (n.kind === 'dead') later(() => this._fail('Opening handshake has timed out'), opts.handshakeTimeout);
    else if (n.kind === 'refused') later(() => this._fail('ECONNREFUSED'), n.ms || 1);
    else {
      later(() => {
        if (this.readyState) return;
        const fingerprint256 = n.kind === 'wrong' ? 'bb'.repeat(32) : FP;
        this.emit('upgrade', { socket: { getPeerCertificate: () => ({ fingerprint256 }) } });
        this.readyState = 1;
        this.emit('open');
      }, n.ms || 5);
    }
  }
  send(data) {
    const m = JSON.parse(data);
    this.sent.push(m.t);
    if (m.t !== P.T.HELLO) return;
    later(() => this.readyState === 1 && this.emit('message', Buffer.from(JSON.stringify({ t: P.T.WELCOME, v: P.PROTOCOL_VERSION, macId: 'peer', macName: 'Peer', os: 'win', tail: net.tail, ...(m.resume ? { resumed: true } : net.resume ? { resume: 'key' } : {}) })), false), 1);
  }
  _fail(code) {
    if (this.readyState > 1) return;
    this.emit('error', Object.assign(new Error(code), { code }));
    this.close();
  }
  close() {
    if (this.readyState > 1) return;
    this.readyState = 3;
    later(() => this.emit('close', 1006, ''), 0);
  }
  terminate() { // ws: an error of its own when it wasn't open yet
    if (this.readyState > 1) return;
    if (this.readyState === 0) later(() => this.emit('error', new Error('WebSocket was closed before the connection was established')), 0);
    this.close();
  }
}
FakeSocket.CONNECTING = 0;
FakeSocket.OPEN = 1;
FakeSocket.WebSocket = FakeSocket;
FakeSocket.WebSocketServer = FakeSocket.Server = class extends EventEmitter {};
const wsPath = require.resolve('ws', { paths: [ROOT] });
require.cache[wsPath] = { id: wsPath, filename: wsPath, loaded: true, exports: FakeSocket };
os.networkInterfaces = () => ({ Ethernet: [{ family: 'IPv4', internal: false, address: '10.0.0.200', netmask: '255.255.255.0' }], Tailscale: [{ family: 'IPv4', internal: false, address: '100.64.0.1', netmask: '255.255.255.255' }] });

// ---- every platform's link, the same way ----
const PORT = 47800;
const A = (n) => '10.0.0.' + n;
// seen: the addresses discovery sees, in the order they're to be tried; saved: the stored one.
const oneLink = (file, seenAs) => ({ seen, saved, tail }) => {
  const Mod = req(file);
  const Link = Mod.Link || Mod;
  const pairing = { macId: 'peer', macName: 'Peer', address: saved, port: PORT, fp: FP, token: 't', os: 'win', ...(tail ? { tail } : {}) };
  const link = new Link({ device: { id: 'self', name: 'Self' }, store: { load: () => pairing, save() {}, clear() {} }, resolveAddress: () => (seen.length ? seenAs(seen) : null), rankAddress: (a) => (seen.includes(a) ? 100 - seen.indexOf(a) : 1) });
  return { link, start: () => (file.startsWith('linux') ? link._connect('session', true) : link.start()), first: () => link.start(), stop: () => link.disconnect(), saved: () => pairing.address, onState: (fn) => link.onState(fn) };
};
const macOne = ({ seen, saved, tail }) => {
  const store = req('mac/store.js');
  const host = { id: 'peer', name: 'Peer', os: 'mac', address: saved, port: PORT, fp: FP, token: 't', ...(tail ? { tail } : {}) };
  store.read = () => [host];
  store.write = () => {};
  const { Link } = req('mac/link.js');
  const link = new Link({ macId: 'self', macName: 'Self' }, { resolve: () => (seen.length ? { address: seen[0], port: PORT } : null) });
  return { link, start: () => { link.connect(); run(0); }, stop: () => link.disconnect(), saved: () => host.address, onState: (fn) => link.on('change', fn) };
};
const routes = (seen) => ({ address: seen[0], port: PORT, routes: seen.map((address) => ({ address, via: 'Ethernet', local: '' })) });
const single = (seen) => ({ address: seen[0], port: PORT });
const PLATFORMS = {
  'windows/link.js': { make: oneLink('windows/link.js', routes), max: 8 },
  'windows/mesh/link.js': { make: oneLink('windows/mesh/link.js', routes), max: 8 },
  'linux/link.js': { make: oneLink('linux/link.js', single), max: 1 },
  'linux/mesh/link.js': { make: oneLink('linux/mesh/link.js', single), max: 1 },
  'mac/link.js': { make: macOne, max: 1 },
  'mac/mesh/link.js': { make: oneLink('mac/mesh/link.js', (seen) => ({ ...single(seen), addrs: new Map(seen.map((address) => [address, { address, port: PORT }])) })), max: 8 },
};

let current;
function begin(make, network, where, how = 'start') {
  if (current) current.stop();
  timers = [];
  net = network;
  dials = [];
  const t = current = make(where);
  t.states = [];
  t.welcomes = t.closed = 0;
  t.link.on('welcome', () => t.welcomes++);
  t.link.on('closed', () => t.closed++);
  t.onState(() => { const s = t.link.status.state; if (t.states.at(-1) !== s) t.states.push(s); });
  t.t0 = now;
  (t[how] || t.start)();
  return t;
}
const good = (ms) => ({ kind: 'good', ms });
const hosts = () => dials.map((d) => d.host);
const spokenTo = () => dials.filter((d) => d.sent.length).map((d) => d.host);
const until = (t, what) => { for (let i = 0; i < 6000 && !what(); i++) run(10); return now - t.t0; };
const linkedAfter = (t) => until(t, () => t.link.authed);
const open = () => dials.filter((d) => d.readyState < 2).map((d) => d.host);

for (const [name, { make, max }] of Object.entries(PLATFORMS)) {
  const is = (a, b, what) => assert.deepStrictEqual(a, b, `${name}: ${what}`);
  const ok = (a, what) => assert.ok(a, `${name}: ${what}`);
  let t;

  // Alive where it's looked for first: one dial, as ever, even when it takes most of the head start.
  for (const ms of [5, 250]) {
    t = begin(make, { [A(1)]: good(ms), [A(9)]: good(1) }, { seen: [A(1)], saved: A(9) });
    linkedAfter(t);
    run(2000);
    is(hosts().slice(0, 1), [A(1)], 'the first one first');
    is(dials.length, 1, `alive after ${ms} ms: nothing else is dialled`);
  }

  // This computer's network isn't up yet, so every address fails at once: all are tried again soon.
  t = begin(make, { [A(1)]: { kind: 'refused' }, [A(9)]: { kind: 'refused' } }, { seen: [A(1)], saved: A(9) });
  run(800);
  net[A(1)] = good(5);
  linkedAfter(t);
  ok(t.link.authed && now - t.t0 < 5000, `no network for 0.8 s: linked after ${now - t.t0} ms`);

  // Dead ones ahead of it: 300 ms each, not 5 s.
  for (const n of [1, 2, 4, 7].filter((k) => k <= max)) {
    const dead = Array.from({ length: n }, (_, i) => A(i + 1));
    t = begin(make, { [A(9)]: good(5) }, { seen: dead, saved: A(9) });
    const ms = linkedAfter(t);
    is(hosts(), [...dead, A(9)], `${n} dead: each address once, in order`);
    ok(ms >= 300 * n && ms <= 300 * n + 30, `${n} dead: linked after ${ms} ms`);
    is(spokenTo(), [A(9)], 'hello to the winner only');
    is(open(), [A(9)], 'the others are closed');
    run(8000);
    is([dials.length, t.welcomes, t.closed, t.states.includes('reconnecting')], [n + 1, 1, 0, false], 'one session, no reconnect');
  }

  // A slow link: every address opens after 1.2 s. The first still wins; the others get nothing.
  t = begin(make, { [A(1)]: good(1200), [A(9)]: good(1200) }, { seen: [A(1)], saved: A(9) });
  linkedAfter(t);
  is(t.link.ws.address || t.link.address, A(1), 'slow link: the preferred one wins');
  run(5000);
  is([spokenTo(), open(), t.welcomes, t.closed], [[A(1)], [A(1)], 1, 0], 'slow link: one hello, one socket');

  // The first one fails after the second was started and before that one opened: the second goes on.
  t = begin(make, { [A(1)]: { kind: 'refused', ms: 400 }, [A(9)]: good(1200) }, { seen: [A(1)], saved: A(9) });
  ok(linkedAfter(t) <= 1530, 'the second one isn’t started over');
  is([hosts(), t.welcomes, t.states.includes('reconnecting')], [[A(1), A(9)], 1, false], 'the second one wins');

  // The first connect on Linux: the saved address, then where discovery sees it.
  if (name.startsWith('linux')) {
    t = begin(make, { [A(9)]: good(5) }, { seen: [A(1)], saved: A(9) }, 'first');
    ok(linkedAfter(t) <= 30, 'the saved address first');
    t = begin(make, { [A(1)]: good(5) }, { seen: [A(1)], saved: A(9) }, 'first');
    ok(linkedAfter(t) <= 330, 'then discovery’s');
    is([hosts(), t.saved()], [[A(9), A(1)], A(1)], 'which is kept');
  }

  // Refused: the next at once.
  t = begin(make, { [A(1)]: { kind: 'refused' }, [A(9)]: good(5) }, { seen: [A(1)], saved: A(9) });
  ok(linkedAfter(t) <= 30, 'refused: no waiting');

  // Another device at the first, or at the saved address: it hears nothing, and it's no news while the host is found.
  for (const [wrong, right] of [[A(1), A(9)], [A(9), A(1)]]) {
    t = begin(make, { [wrong]: { kind: 'wrong', ms: 5 }, [right]: good(900) }, { seen: [A(1)], saved: A(9) });
    linkedAfter(t);
    run(2000);
    is([spokenTo(), t.welcomes, t.closed], [[right], 1, 0], 'another device never wins');
    ok(!t.states.includes('identity_changed') && !t.states.includes('reconnecting'), 'and isn’t reported: ' + t.states);
    is(t.saved(), right, 'the address that answered is kept');
  }
  // Nothing else answers: at the saved address the identity changed, for good. Elsewhere it's only not that address.
  t = begin(make, { [A(9)]: { kind: 'wrong' } }, { seen: [A(1)], saved: A(9) });
  run(4000);
  ok(!t.states.includes('identity_changed'), 'not while another address may answer');
  run(56000);
  is([t.link.status.state, spokenTo(), dials.length], ['identity_changed', [], 2], 'then the identity changed');
  t = begin(make, { [A(9)]: { kind: 'wrong' } }, { seen: [], saved: A(9) });
  run(20);
  is([t.link.status.state, dials.length], ['identity_changed', 1], 'alone: at once');
  t = begin(make, { [A(1)]: { kind: 'wrong' } }, { seen: [A(1)], saved: A(9) });
  run(60000);
  is([t.states.includes('identity_changed'), spokenTo(), hosts().filter((h) => h === A(1)).length], [false, [], 1], 'an address with another device isn’t dialled again');

  // All dead: one reconnect, one step of the back-off.
  t = begin(make, {}, { seen: [A(1)], saved: A(9) });
  const attempt = t.link.attempt;
  until(t, () => t.states.includes('reconnecting') || t.link.attempt > attempt);
  is([dials.length, t.link.attempt], [2, attempt + 1], 'all dead: tried again once');
  ok(now - t.t0 <= 5320, 'after the last one gave up');

  // Disconnect in the middle: nothing is dialled, spoken to or reported after it, even one that opens then.
  for (const at of [100, 350]) {
    t = begin(make, { [A(1)]: good(400), [A(9)]: good(100) }, { seen: [A(1)], saved: A(9) });
    run(at);
    t.stop();
    const n = dials.length;
    run(20000);
    is([dials.length, spokenTo(), open(), t.welcomes, t.closed, t.link.ws, t.link.status.state], [n, [], [], 0, 0, null, 'stopped'], `disconnected after ${at} ms`);
  }

  // Dropped while discovery sees it at an address that's dead: `closed` once, and back at the last one.
  const seen = [];
  t = begin(make, { [A(9)]: good(5) }, { seen, saved: A(9) });
  linkedAfter(t);
  seen.push(A(1));
  dials[0].terminate();
  run(0);
  is([t.link.authed, t.closed], [false, 1], 'dropped');
  t.t0 = now;
  const again = linkedAfter(t);
  ok(again <= P.RECONNECT_MS[0] + 330, `linked again after ${again} ms`);
  run(5000);
  is([hosts(), t.closed, t.welcomes, open()], [[A(9), A(1), A(9)], 1, 2, [A(9)]], 'dropped once, one session again');

  // Away from home: Tailscale beside the saved address, which stays the saved one.
  t = begin(make, { '100.64.0.9': good(5) }, { seen: [], saved: A(9), tail: ['100.64.0.9'] });
  ok(linkedAfter(t) <= 330, 'Tailscale on the first attempt');
  is(t.saved(), A(9), 'and the address at home is kept');
  if (name !== 'mac/link.js') is(hosts(), [A(9), '100.64.0.9'], 'after the saved one'); // the Mac's first attempt is Tailscale's turn
  t = begin(make, { tail: ['100.64.0.9'], [A(9)]: good(5) }, { seen: [], saved: A(9), tail: ['100.64.0.9'] });
  linkedAfter(t);
  net = { '100.64.0.9': good(5) }; // a reconnect is Tailscale's turn, as ever
  t.link.ws.terminate();
  run(0);
  t.t0 = now;
  ok(linkedAfter(t) <= P.RECONNECT_MS[0] + 30, 'a reconnect away from home: no slower than before');
  t = begin(make, { '100.64.0.9': good(5) }, { seen: [A(9)], saved: A(9), tail: ['100.64.0.9'] });
  run(4000);
  is(hosts(), [A(9)], 'seen here: no Tailscale');
}

// The network chosen on Windows is slower than the head start and another one isn't: linked there at once,
// said so, and moved to the chosen one without the session closing.
{
  const { make } = PLATFORMS['windows/link.js'];
  const t = begin((w) => { const x = make(w); x.link.pairing.route = A(1); return x; }, { resume: true, [A(1)]: good(1200), [A(9)]: good(5) }, { seen: [A(1), A(9)], saved: A(9) });
  assert.ok(linkedAfter(t) <= 330);
  assert.deepStrictEqual([t.link.ws.address, t.link.snapshot().paired.routeMissed], [A(9), A(1)]);
  until(t, () => t.link.ws.address === A(1));
  run(5000);
  assert.deepStrictEqual([t.link.snapshot().paired.routeMissed, t.closed, t.welcomes, open()], ['', 0, 1, [A(1)]]);
  assert.ok(now - t.t0 < 9000);
}

// A computer the mesh introduced, with every address it gave: all are dialled, in its order, and the one
// that answered is stored (_resolve skipped some of an even number of them on Windows).
for (const plat of ['windows', 'linux']) {
  const { LinkManager } = req(`${plat}/mesh/links.js`);
  for (const [k, live] of [[2, 1], [4, 0], [4, 1], [4, 2], [4, 3], [8, 7]]) {
    if (current) current.stop();
    timers = [];
    dials = [];
    const addrs = Array.from({ length: k }, (_, i) => A(20 - i)); // not in alphabetical order
    net = { [addrs[live]]: good(5) };
    const files = {};
    const links = new LinkManager({ device: { id: 'self', name: 'Self' }, storage: { read: (f, d) => files[f] || d, write: (f, v) => { files[f] = JSON.parse(JSON.stringify(v)); } } });
    links.start();
    const t0 = now;
    assert.equal(links.addGrant({ macId: 'peer', macName: 'Peer', os: 'win', fp: FP, port: PORT, token: 't', addrs }), 'added');
    while (!links.get('peer').authed && now - t0 < 60000) run(10);
    assert.deepStrictEqual(hosts(), addrs.slice(0, live + 1), `${plat}: ${k} addresses, number ${live} answers`);
    assert.ok(now - t0 <= 300 * live + 30, `${plat}: linked after ${now - t0} ms`);
    assert.equal(files['pairings.json'][0].address, addrs[live], `${plat}: that one is stored`);
    assert.equal(links.alts.size, 0);
    links.close();
  }
}

process.stdout.write('dialrace: ok\n');
process.exit(0);
