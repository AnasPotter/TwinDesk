// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Slow link (#904) in each session server (Mac, Windows, Linux, and their multi-device ones): a big
// message that arrives in pieces for longer than the silence limit keeps the session, a silent client
// is closed as before, and trickled bytes don't keep an unauthenticated socket past its deadline.
// Then the same in each guest (link.js, and the multi-device ones): the big message comes once, on the
// session it was asked on, and a host that goes silent, mid-message too, is noticed as fast as before.
// Real sockets and the apps' own handlers, on a fake clock.
// Run with: node shared/test/slow-link.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { EventEmitter, once } = require('events');

process.env.NODE_PATH = ['mac', 'windows', 'linux'].map((a) => path.join(__dirname, '..', '..', a, 'node_modules')).join(path.delimiter);
require('module').Module._initPaths();

const WebSocket = require('ws');
const P = require('../protocol.js');
const Q = require('../quiet.js');
const { loadTestCert } = require('../../windows/mesh/test/lib/testcert.js');

let clock = 1_700_000_000_000;
Date.now = () => clock;
setTimeout(() => { console.error('slow-link: timed out'); process.exit(1); }, 60000).unref();

async function until(what) {
  while (!what()) await new Promise((r) => setTimeout(r, 2));
}

// A masked text frame with an all-zero mask (the payload goes as it is), to be written in pieces.
function frame(text) {
  const head = Buffer.alloc(8);
  head.writeUInt16BE(0x81fe); // FIN + text, masked, 16-bit length
  head.writeUInt16BE(Buffer.byteLength(text), 2);
  return Buffer.concat([head, Buffer.from(text)]);
}

async function run(file) {
  const mesh = file.includes('mesh');
  const { Server } = require(file);
  const s = Object.create(Server.prototype);
  EventEmitter.call(s);
  Object.assign(s, { sockets: new Set(), blePorts: new Map(), closed: false });
  if (mesh) Object.assign(s, { clients: new Map(), busyFlags: new Map(), primaryId: null, ilPool: { drop() {} }, _now: Date.now });
  else Object.assign(s, { current: null, _arm() {}, _phoneGrace() {} });
  const liveness = () => (mesh ? s.liveness() : s._liveness());

  const web = http.createServer();
  const wss = new WebSocket.WebSocketServer({ server: web, maxPayload: P.MAX_PAYLOAD });
  wss.on('connection', (ws, req) => s._onConnection(ws, req));
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');

  async function connect(authed) {
    const accepted = once(wss, 'connection');
    const client = new WebSocket(`ws://127.0.0.1:${web.address().port}`);
    await once(client, 'open');
    const [ws] = await accepted;
    if (authed) {
      Object.assign(ws.ctx, { authed: true, deviceId: 'd1', name: 'Phone', os: 'android' });
      if (mesh) s.clients.set('d1', ws.ctx); else s.current = ws.ctx;
    }
    // Raw bytes, waited for on the server's side.
    const write = async (bytes) => {
      const target = ws._socket.bytesRead + bytes.length;
      client._socket.write(bytes);
      await until(() => ws._socket.bytesRead >= target);
    };
    const end = async () => {
      client.terminate();
      await until(() => !s.sockets.has(ws.ctx));
    };
    return { ws, write, end };
  }

  // A big message, a piece every 5 s: 30 s in all, well past both limits.
  {
    const { ws, write, end } = await connect(true);
    const got = [];
    s.on('message', (msg) => got.push(msg));
    const sent = { t: 'phone.apps', icons: 'x'.repeat(60000) };
    const bytes = frame(JSON.stringify(sent));
    for (let i = 0; i < 6; i++) {
      await write(bytes.subarray(i * 10000, i === 5 ? bytes.length : (i + 1) * 10000));
      if (i === 5) break;
      clock += 5000;
      liveness();
      assert.equal(ws.readyState, ws.OPEN, `${file}: bytes still arriving, closed after ${(i + 1) * 5} s`);
    }
    await until(() => got.length);
    assert.deepEqual(got, [sent], `${file}: the message arrives whole`);

    // … then silence: the same limit as ever, counted from the last byte.
    clock += P.TIMEOUT_MS;
    liveness();
    assert.equal(ws.readyState, ws.OPEN, `${file}: still there at the limit`);
    clock += 1;
    liveness();
    assert.notEqual(ws.readyState, ws.OPEN, `${file}: silent past the limit: closed`);
    await end();
  }

  // Not authenticated: its deadline counts from the connect, whatever trickles in.
  {
    const { ws, write, end } = await connect(false);
    const bytes = frame(JSON.stringify({ t: 'hello', pad: 'x'.repeat(200) }));
    for (let i = 0; i <= P.UNAUTH_TIMEOUT_MS / 5000; i++) {
      await write(bytes.subarray(i, i + 1));
      clock += 5000;
      liveness();
    }
    assert.notEqual(ws.readyState, ws.OPEN, `${file}: unauthenticated, past its deadline: closed`);
    await end();
  }

  wss.close();
  web.close();
  console.log(`  ${file.slice(6)}: ok`);
}

// A text frame as a host sends it: not masked.
function hostFrame(text) {
  const head = Buffer.alloc(4);
  head.writeUInt16BE(0x817e); // FIN + text, 16-bit length
  head.writeUInt16BE(Buffer.byteLength(text), 2);
  return Buffer.concat([head, Buffer.from(text)]);
}

async function guest(file) {
  const cert = loadTestCert();
  const web = https.createServer({ pfx: cert.pfx, passphrase: cert.passphrase });
  const wss = new WebSocket.WebSocketServer({ server: web });
  const hosts = []; // a socket per session the guest opened
  let asked = 0;
  wss.on('connection', (ws) => {
    hosts.push(ws);
    ws.on('error', () => {});
    ws.on('message', (data) => {
      const msg = JSON.parse(data);
      if (msg.t === 'hello') ws.send(JSON.stringify({ t: 'welcome', v: P.PROTOCOL_VERSION, macId: 'h1', macName: 'Host', os: 'win', resume: 'key', ...(msg.resume ? { resumed: true } : {}) }));
      if (msg.t === 'papps.list') asked++;
    });
  });
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  const port = web.address().port;

  const Mod = require(file);
  const Link = Mod.Link || Mod;
  const own = file === '../../mac/link.js'; // the Mac's keeps its hosts itself, and hands every message to 'message'
  const limits = file.includes('mesh') ? [[true, P.TIMEOUT_MS], [false, P.IDLE_TIMEOUT_MS]] : [[true, P.TIMEOUT_MS]];

  async function connect(busy) {
    const entry = { macId: 'h1', id: 'h1', macName: 'Host', name: 'Host', address: '127.0.0.1', port, fp: cert.fp, token: 't', os: 'win' };
    let link;
    if (own) {
      link = new Link({ macId: 'g1', macName: 'Guest' });
      link.hosts = [entry];
    } else {
      link = new Link({ device: { id: 'g1', name: 'Guest' }, busy: () => busy, store: { load: () => entry, save() {}, clear() {} }, resolveAddress: () => null });
    }
    const got = [];
    let closed = 0;
    link.on('closed', () => closed++);
    if (own) link.on('message', (msg) => got.push(msg)); else link.onAny = (msg) => got.push(msg);
    if (own) link.connect(); else if (file.includes('linux')) link._connect('session', true); else link.start();
    await until(() => link.authed);
    clearInterval(link.timers.ping); // the test beats, on its own clock
    const ws = link.ws;
    const host = hosts[hosts.length - 1];
    // Raw bytes, waited for on the guest's side (decrypted, so not its bytesRead).
    const hears = (sock) => {
      let heard = 0;
      sock._socket.on('data', (d) => { heard += d.length; });
      return async (from, bytes) => {
        const target = heard + bytes.length;
        from._socket.write(bytes);
        await until(() => heard >= target);
      };
    };
    return {
      link, ws, host, got, hears, write: hears(ws), closed: () => closed,
      beat: () => (link._keepalive ? link._keepalive() : link._beat()),
      end: () => { link.disconnect(); clearTimeout(link.timers.reconnect); if (link.unquiet) { link.unquiet(); link.unquiet = null; } },
    };
  }

  const sent = { t: 'papps.result', icons: 'x'.repeat(60000) };
  const bytes = hostFrame(JSON.stringify(sent));
  for (const [busy, limit] of limits) {
    const what = `${file}${busy ? '' : ' (idle link)'}`;
    const s = await connect(busy);
    s.link.send({ t: 'papps.list' });
    const sessions = hosts.length;
    asked = 0;
    // A piece every 5 s, 30 s in all, well past the limits.
    for (let i = 0; i < 6; i++) {
      await s.write(s.host, bytes.subarray(i * 10000, i === 5 ? bytes.length : (i + 1) * 10000));
      if (i === 5) break;
      clock += 5000;
      s.beat();
      assert.equal(s.ws.readyState, s.ws.OPEN, `${what}: bytes still arriving, closed after ${(i + 1) * 5} s`);
    }
    await until(() => s.got.length);
    assert.deepEqual(s.got, [sent], `${what}: the message arrives whole, once`);
    await until(() => asked);
    assert.deepEqual([asked, hosts.length - sessions, s.closed()], [1, 0, 0], `${what}: asked once, on one session`);

    // The next one stops halfway: the same limit as ever, counted from the last byte.
    clock += 3000;
    await s.write(s.host, bytes.subarray(0, 10000));
    clock += limit;
    s.beat();
    assert.equal(s.ws.readyState, s.ws.OPEN, `${what}: still there at the limit`);
    clock += 1;
    s.beat();
    assert.notEqual(s.ws.readyState, s.ws.OPEN, `${what}: stopped mid-message, past the limit: closed`);
    s.end();

    // A host that's just gone, nothing at all from it.
    const g = await connect(busy);
    clock += limit;
    g.beat();
    assert.equal(g.ws.readyState, g.ws.OPEN, `${what}: silent, still there at the limit`);
    clock += 1;
    g.beat();
    assert.notEqual(g.ws.readyState, g.ws.OPEN, `${what}: silent past the limit: closed`);
    g.end();
  }

  // Multi-device on the Mac moves a session to a better address: the new socket's bytes count, the old one's don't.
  if (file === '../../mac/mesh/link.js') {
    const s = await connect(true);
    s.link._isCandidateFresh = () => true;
    s.link._rank = (a) => (a === 'localhost' ? 2 : 1);
    s.link._startUpgrade({ address: 'localhost', port, key: `localhost:${port}` }, null);
    await until(() => s.link.ws !== s.ws && hosts.length && s.link.ws._socket);
    const moved = s.link.ws;
    const write = s.hears(moved);
    clock += 5000;
    await write(hosts[hosts.length - 1], bytes.subarray(0, 10000));
    clock += 5000;
    s.ws.lastBytes = clock;
    s.beat();
    assert.equal(moved.readyState, moved.OPEN, `${file}: moved, bytes still arriving: kept`);
    clock += P.TIMEOUT_MS - 4999;
    s.beat();
    assert.notEqual(moved.readyState, moved.OPEN, `${file}: moved, then silent: closed`);
    s.end();
  }

  for (const ws of hosts) ws.terminate();
  wss.close();
  web.close();
  console.log(`  ${file.slice(6)}: ok`);
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twindesk-slow-link-')); // the Mac's hosts.json
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  require('../../mac/store.js').init(dir);
  for (const app of ['mac', 'windows', 'linux']) {
    for (const file of [`../../${app}/server.js`, `../../${app}/mesh/server.js`]) {
      Q._reset();
      await run(file);
    }
    for (const file of [`../../${app}/link.js`, `../../${app}/mesh/link.js`]) {
      Q._reset();
      await guest(file);
    }
  }
  console.log('slow-link: ok');
  process.exit(0); // a guest's own timers
})().catch((e) => { console.error(e); process.exit(1); });
