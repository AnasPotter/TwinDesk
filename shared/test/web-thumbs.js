// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// TwinDesk Web's photo lists show small pictures (shared/web/webthumb.js), and the photo itself goes only when it's
// opened or saved: what is sent, what is made and how often, and when the original goes instead.
// Run with: node shared/test/web-thumbs.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Writable } = require('stream');

const ROOT = path.join(__dirname, '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-webthumbs-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const { WebHub } = require('../web/webhub.js');
let WebThumbs = null;
try { ({ WebThumbs } = require('../web/webthumb.js')); } catch (_) {} // before it existed: the checks below say what was sent

// Only as much of each kind as is looked at, then filled up to a size.
const fill = (head, n) => Buffer.concat([head, Buffer.alloc(n - head.length, 7)]);
const jpeg = (w, h, n) => { const b = Buffer.from('ffd8ffc0001108000000000301220002110103110100', 'hex'); b.writeUInt16BE(h, 7); b.writeUInt16BE(w, 9); return fill(b, n); };
const png = (w, h, n, chunk = 'IDAT') => { const b = Buffer.from('89504e470d0a1a0a0000000d49484452000000000000000008060000000000000000000000', 'hex'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return fill(Buffer.concat([b, Buffer.from(chunk + '....IDAT')]), n); };
const gif = fill(Buffer.from('GIF89a\x00\x04\x00\x03\x00\x00\x00', 'latin1'), 90000);
const webp = (flags) => { const b = Buffer.alloc(30); b.write('RIFF', 0); b.write('WEBPVP8X', 8); b[20] = flags; b.writeUIntLE(1999, 24, 3); b.writeUIntLE(999, 27, 3); return fill(b, 90000); };

const SMALL = Buffer.from('small picture');
let made = 0, now = 0, most = 0, answer = () => SMALL;
const make = async (b) => { made++; most = Math.max(most, ++now); await new Promise((r) => { setTimeout(r, 2); }); now--; return answer(b); };
const thumbs = WebThumbs && new WebThumbs({ make });
const hub = new WebHub({ dir: path.join(tmp, 'web'), webRoot: path.join(ROOT, 'web'), tdRoot: tmp, getCfg: () => ({}), self: () => ({ id: 'pc', name: 'PC', os: 'win' }), thumbs });
hub.devices.push({ id: 'a', name: 'a', keyHash: 'x', at: 1 }, { id: 'b', name: 'b', keyHash: 'y', at: 1 });
const token = hub._token(hub.devices[0]);
hub.running = true;

const get = async (url, { method = 'GET', headers = {}, cut = false } = {}) => {
  const parts = [];
  const res = new Writable({ write(c, e, cb) { parts.push(c); cb(); } });
  Object.assign(res, { code: 0, head: {}, writeHead(c, h) { this.code = c; Object.assign(this.head, h); return this; } });
  const done = new Promise((r) => { res.on('close', r); });
  const p = hub._http({ method, url, headers: { host: '10.0.0.2:47990', ...headers }, socket: { remoteAddress: '10.0.0.5' }, on() {} }, res, false);
  if (cut) res.destroy();
  await p;
  await done;
  res.body = Buffer.concat(parts);
  return res;
};
const add = (name, bytes) => {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, bytes);
  hub.sendFiles('a', [file], 'drop');
  const { fid } = hub._chat('a').at(-1).file;
  return { file, bytes, view: `/api/f/${fid}?t=${token}&view=1`, thumb: `/api/f/${fid}?t=${token}&view=1&thumb=1`, save: `/api/f/${fid}?t=${token}` };
};
const same = (r, bytes, why) => { assert.strictEqual(r.code, 200, why); assert.ok(r.body.equals(bytes), `${why}: ${r.body.length} bytes`); };

(async () => {
  // ---- the lists: small ones; opened or saved: the photo, byte for byte ----
  const photos = [...Array(20)].map((_, i) => add(`p${i}.jpg`, jpeg(4000, 3000, 200000 + i)));
  let sent = 0;
  for (const r of await Promise.all(photos.map((p) => get(p.thumb)))) { sent += r.body.length; assert.strictEqual(r.head['Content-Type'], 'image/jpeg'); }
  assert.strictEqual(sent, 20 * SMALL.length, 'bytes for 20 previews');
  assert.strictEqual(made, 20);
  assert.strictEqual(most, 2, 'two at a time');
  await Promise.all(photos.concat(photos).map((p) => get(p.thumb)));
  assert.strictEqual(made, 20, 'a list drawn again makes none again');
  const p = photos[0];
  same(await get(p.view), p.bytes, 'opened, and an older page');
  const s = await get(p.save);
  same(s, p.bytes, 'saved');
  assert.ok(/^attachment/.test(s.head['Content-Disposition']));
  assert.strictEqual((await get(p.thumb, { headers: { range: 'bytes=0-9' } })).body.length, 10, 'a range is of the photo');
  assert.strictEqual(made, 20, 'none of these makes one');

  most = 0;
  await Promise.all([1, 2, 3, 4].map((i) => add(`large${i}.jpg`, jpeg(8000, 6000, 100000))).map((x) => get(x.thumb)));
  assert.strictEqual(most, 1, 'large ones one at a time: 300 MB each while made');
  made = 20;

  // ---- who may ---- the same as for the photo
  const other = hub._token(hub.devices[1]);
  assert.strictEqual((await get(p.thumb.replace(token, 'f'.repeat(40)))).code, 401);
  assert.strictEqual((await get(p.thumb.replace(token, other))).code, 404, 'another device’s file');
  assert.strictEqual(made, 20);

  // ---- the original instead, and nothing decoded for it ----
  for (const [name, bytes] of Object.entries({
    'small.jpg': jpeg(4000, 3000, 5000), 'narrow.jpg': jpeg(480, 300, 90000), 'bomb.png': png(50000, 40000, 90000), 'moves.gif': gif,
    'moves.png': png(1000, 1000, 90000, 'acTL'), 'moves.webp': webp(2), 'junk.jpg': Buffer.alloc(90000, 'junk'), 'empty.jpg': Buffer.alloc(0), 'a.heic': fill(Buffer.from('\0\0\0\x18ftypheic'), 90000),
    'svg.jpg': fill(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">'), 90000),
  })) same(await get(add(name, bytes).thumb), bytes, name);
  assert.strictEqual(made, 20, 'none of them decoded');
  await get(add('still.webp', webp(0)).thumb);
  await get(add('still.png', png(1000, 1000, 90000)).thumb);
  assert.strictEqual(made, 22, 'still ones are');

  // ---- it couldn't be made (damaged, see-through), or came out no smaller ----
  for (const [name, a] of Object.entries({ none: () => null, threw: () => { throw new Error('no'); }, bigger: () => Buffer.alloc(200000) })) {
    answer = a;
    const x = add(`${name}.jpg`, jpeg(2000, 1000, 100000));
    same(await get(x.thumb), x.bytes, name);
    const n = made;
    same(await get(x.thumb), x.bytes, name);
    assert.strictEqual(made, n, 'not tried again');
  }
  answer = () => SMALL;

  // ---- changed after it was sent; gone; gone while its picture was made ----
  const c = add('c.jpg', jpeg(4000, 3000, 100000));
  let n = made;
  await get(c.thumb);
  fs.writeFileSync(c.file, jpeg(4000, 3000, 100001));
  await get(c.thumb);
  assert.strictEqual(made, n + 2, 'made again for the changed file');
  answer = () => { fs.rmSync(c.file); return null; };
  fs.writeFileSync(c.file, jpeg(4000, 3000, 100002));
  assert.strictEqual((await get(c.thumb)).code, 404);
  assert.strictEqual((await get(c.thumb)).code, 404);
  answer = () => SMALL;

  // ---- the page went on before it was ready ----
  const gone = await get(add('d.jpg', jpeg(4000, 3000, 100000)).thumb, { cut: true });
  assert.strictEqual(gone.code, 0, 'nothing written');

  let asked = null;
  const real = thumbs.get;
  thumbs.get = (f, s2, g) => { asked = g; return real.call(thumbs, f, s2, g); };
  const e2 = add('e2.jpg', jpeg(4000, 3000, 100000));
  await get(e2.thumb, { cut: true });
  assert.strictEqual(asked(), true, 'the page left: it says so');
  asked = null;
  hub.running = false;
  same(await get(e2.thumb), e2.bytes, 'TwinDesk Web is off: the photo');
  assert.strictEqual(asked, null);
  hub.running = true;
  thumbs.get = real;

  // ---- memory stays bounded ----
  answer = () => Buffer.alloc(90000);
  const big = path.join(tmp, 'e.jpg');
  fs.writeFileSync(big, jpeg(4000, 3000, 100000));
  await Promise.all([...Array(120)].map((_, i) => thumbs.get(big, { size: 100000, mtimeMs: i })));
  const held = await Promise.all([...thumbs.kept.values()].map((e) => e.p));
  assert.strictEqual(held.reduce((t, b) => t + b.length, 0), thumbs.bytes);
  assert.ok(thumbs.bytes <= 8e6, `${thumbs.bytes} bytes kept`);
  thumbs.stop();
  assert.strictEqual(thumbs.bytes + thumbs.kept.size, 0);

  // ---- without Electron (or its window): the original ----
  const none = add('n.jpg', jpeg(4000, 3000, 100000));
  hub.thumbs = new WebThumbs();
  same(await get(none.thumb), none.bytes, 'no window');

  // ---- the window (Electron's, stood in for) ----
  let wins = 0, open = 0, last = null, reply = () => {};
  class BrowserWindow {
    constructor() {
      wins++; open++; last = this;
      const on = (o) => Object.assign(o, { h: {}, on(n, f) { this.h[n] = f; } });
      on(this);
      this.webContents = on({ ipc: on({}), send: (_n, id) => reply(id, this) });
    }
    loadURL() { return Promise.resolve(); }
    isDestroyed() { return this.dead; }
    destroy() { this.dead = true; open--; }
  }
  const Module = require('module'), load = Module._load;
  Module._load = (id, ...a) => (id === 'electron' ? { BrowserWindow } : load(id, ...a));
  const w = new WebThumbs(), st = (i) => ({ size: 100000, mtimeMs: i });
  const works = (id, win) => setImmediate(() => win.webContents.ipc.h.webthumb({}, id, SMALL));
  const crashes = (id, win) => setImmediate(() => win.webContents.h['render-process-gone']());
  reply = crashes;
  assert.deepStrictEqual(await Promise.all([w.get(big, st(1)), w.get(big, st(2))]), [null, null], 'it crashed: the originals');
  reply = works;
  assert.ok(SMALL.equals(await w.get(big, st(1))) && SMALL.equals(await w.get(big, st(2))), 'made when asked for again');
  reply = crashes;
  await w.get(big, st(3));
  await w.get(big, st(3));
  n = wins;
  reply = works;
  assert.strictEqual(await w.get(big, st(3)), null, 'one that breaks it each time isn’t tried for ever');
  assert.strictEqual(wins, n);

  // …and the healthy one made beside it isn't given up with it.
  reply = (id, win) => { if (w.waits.size === 2) crashes(id, win); }; // with both in it
  assert.deepStrictEqual(await Promise.all([w.get(big, st(20)), w.get(big, st(21))]), [null, null]);
  const breaks = w.seq + 1; // the first of the two, asked for again
  reply = (id, win) => (id === breaks ? setTimeout(crashes, 30, id, win) : setTimeout(works, 60, id, win));
  const pair = await Promise.all([w.get(big, st(20)), w.get(big, st(21))]);
  assert.ok(pair[0] === null && SMALL.equals(pair[1]));

  // Asked for by a page that's gone: not made, unless somebody else waits for it, or asks later.
  reply = works;
  let left = false;
  const first = [w.get(big, st(4)), w.get(big, st(5))]; // these two are begun
  const waits = [w.get(big, st(6), () => left), w.get(big, st(7), () => left), w.get(big, st(7))];
  left = true;
  await Promise.all(first);
  const [a6, a7, b7] = await Promise.all(waits);
  assert.ok(a6 === null && SMALL.equals(a7) && SMALL.equals(b7));
  assert.ok(SMALL.equals(await w.get(big, st(6))), 'asked for again');

  // Stopped while photos are read: no window comes after.
  w.stop();
  n = wins;
  const cut = [w.get(big, st(8)), w.get(big, st(9)), w.get(big, st(10))];
  w.stop();
  assert.deepStrictEqual(await Promise.all(cut), [null, null, null]);
  assert.ok(wins === n && open === 0 && last.dead, 'no window left');

  // Linux without a tray: no window at all.
  const Idle = require('../idlewindow.js');
  Idle.allowed = () => false;
  assert.strictEqual(await w.get(big, st(11)), null);
  assert.strictEqual(wins, n);
  Idle.allowed = () => true;
  w.stop();
  Module._load = load;

  // ---- the page asks for small ones in its two lists only ----
  const app = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8');
  assert.strictEqual((app.match(/src: thumbUrl\(x\)/g) || []).length, 2);
  assert.strictEqual((app.match(/thumbUrl/g) || []).length, 3, 'its links and Save have the photo');
  assert.ok(/thumbUrl = \(x\) => `\$\{fileUrl\(x, true\)\}&thumb=1`/.test(app), 'view=1 with it: an older computer shows the photo');
  console.log('web-thumbs: ok');
})().catch((e) => { console.error(e); process.exit(1); });
