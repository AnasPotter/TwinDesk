// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Many files sent at once to a device on TwinDesk Web: the computer writes the conversation once
// (shared/web/webhub.js), and the page makes its lists again once, not for each file (web/app.js).
// Counts writes and repaints, never time.
// Run with: node shared/test/web-send-many.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-websend-'));
const ROOT = path.join(__dirname, '../..');
const { WebHub } = require('../web/webhub.js');

// ---- the computer ----
let made = 0;
function rig(sock = {}) {
  const hub = new WebHub({
    dir: path.join(tmp, `web${made++}`), webRoot: path.join(ROOT, 'web'), tdRoot: path.join(ROOT, 'android/app/src/main/assets/web'),
    getCfg: () => ({}), self: () => ({ id: 'pc', name: 'PC', os: 'win' }),
  });
  hub.devices.push({ id: 'a0', name: 'Phone', keyHash: 'x', at: 1 });
  const got = [];
  const saved = () => JSON.parse(fs.readFileSync(hub._chatFile('a0'), 'utf8'));
  if (sock) {
    hub.socks.set('a0', new Set([{ readyState: 1, dev: 'a0', ...sock, send(j) {
      const m = JSON.parse(j);
      if (m.t === 'chat.add') assert.ok(saved().some((x) => x.id === m.item.id), 'on the disk before the device hears of it');
      got.push(m);
    } }]));
  }
  const n = { chat: 0, devices: 0, change: 0 };
  hub.on('change', () => { n.change++; });
  return { hub, got, saved, n };
}
// Every file goes to its place by a rename of a whole one.
const rename = fs.renameSync;
function counted(r, run) {
  Object.assign(r.n, { chat: 0, devices: 0, change: 0 });
  fs.renameSync = (from, to) => { if (to === r.hub._chatFile('a0')) r.n.chat++; if (to === r.hub.files) r.n.devices++; return rename(from, to); };
  try { return run(); } finally { fs.renameSync = rename; }
}

const files = [];
for (let i = 0; i < 100; i++) { files.push(path.join(tmp, `IMG_${1000 + i}.jpg`)); fs.writeFileSync(files[i], 'x'); }
const names = files.map((f) => path.basename(f));

{
  const r = rig();
  const t0 = Date.now();
  assert.strictEqual(counted(r, () => r.hub.sendFiles('a0', [files[0], tmp, path.join(tmp, 'gone.jpg'), ...files.slice(1)])), 100, 'a folder and a missing file are left out');
  assert.deepStrictEqual(r.n, { chat: 1, devices: 0, change: 1 }, '100 files: one write');
  const adds = r.got.filter((m) => m.t === 'chat.add').map((m) => m.item);
  assert.deepStrictEqual(adds.map((x) => x.file.name), names, 'each told, in order');
  assert.deepStrictEqual(r.saved().map((x) => x.file.name), names, 'and kept, in order');
  assert.strictEqual(new Set(adds.map((x) => x.id)).size, 100);
  assert.strictEqual(new Set(adds.map((x) => x.file.fid)).size, 100);
  assert.ok(adds.every((x) => x.from === 'pc' && x.kind === 'files' && !('path' in x.file)));
  assert.ok(adds.every((x, i) => !i || x.at > adds[i - 1].at), 'each its own time');
  assert.ok(adds[99].at <= Date.now() && adds[0].at >= t0 - 100, 'none of them ahead of the clock');

  // One file, a message: as before.
  for (const run of [() => r.hub.sendFiles('a0', [files[0]], 'drop'), () => r.hub.sendText('a0', 'hello')]) {
    counted(r, run);
    assert.deepStrictEqual(r.n, { chat: 1, devices: 0, change: 1 });
  }
  assert.deepStrictEqual(r.got.slice(-2).map((m) => [m.item.kind, m.item.text]), [['drop', undefined], ['drop', 'hello']]);
  assert.strictEqual(counted(r, () => r.hub.sendFiles('a0', [tmp])), 0);
  assert.deepStrictEqual(r.n, { chat: 0, devices: 0, change: 0 }, 'nothing to send, nothing written');

  // Its limit: the oldest go.
  r.hub.sendFiles('a0', files);
  counted(r, () => r.hub.sendFiles('a0', files));
  assert.strictEqual(r.n.chat, 1);
  assert.strictEqual(r.saved().length, 300);
  assert.deepStrictEqual(r.saved().slice(-100).map((x) => x.file.name), names);
}

{
  // The computer stops in the middle of the write: what was there before is whole, and no device heard of the rest.
  const r = rig();
  r.hub.sendText('a0', 'before');
  const write = fs.writeFileSync;
  fs.writeFileSync = (f, d, ...o) => { if (String(f).startsWith(r.hub._chatFile('a0'))) { write(f, String(d).slice(0, 50), ...o); throw new Error('stopped'); } return write(f, d, ...o); };
  r.hub.socks.clear();
  try { r.hub.sendFiles('a0', files); } finally { fs.writeFileSync = write; }
  assert.deepStrictEqual(r.saved().map((x) => x.text), ['before']);
}

{
  // The page out of sight: an alert for each file, the devices' file written once.
  const r = rig({ hidden: true });
  counted(r, () => r.hub.sendFiles('a0', files));
  assert.deepStrictEqual(r.n, { chat: 1, devices: 1, change: 1 });
  const alerts = r.got.filter((m) => m.t === 'alert');
  assert.deepStrictEqual(alerts.map((m) => m.body), names);
  assert.strictEqual(new Set(alerts.map((m) => m.tag)).size, 100, 'one doesn’t take another’s place on the phone');
  assert.strictEqual(alerts[99].badge, 100);
  assert.strictEqual(JSON.parse(fs.readFileSync(r.hub.files, 'utf8'))[0].unread, 100, 'the count of unread, kept');
  // The page closed, no push: nothing to save, as before.
  const c = rig(null);
  counted(c, () => c.hub.sendFiles('a0', files));
  assert.deepStrictEqual(c.n, { chat: 1, devices: 0, change: 1 });
  assert.strictEqual(c.saved().length, 100, 'there when it opens');
}

// ---- the page: its own code for the conversation's messages, and Drop and Files, on a small stand-in for the DOM ----
const src = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8').replace(/\r\n/g, '\n');
const cut = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); assert.ok(a >= 0 && b > a, `web/app.js: ${from.trim()}`); return src.slice(a, b); };

let painted = 0;
class El {
  constructor(tag, p = {}, kids = []) { Object.assign(this, { tag, value: '', kids: [], style: {}, scrollTop: 0, clientHeight: 100, classList: { add() {}, remove() {} } }, p, { style: {} }); this.append(...kids); }
  get children() { return this.kids; }
  get scrollHeight() { return this.kids.length * 20; }
  append(...k) { this.kids.push(...k.filter((x) => x instanceof El)); }
  replaceChildren(...k) { painted += k.length; this.kids = k; }
  desc() {}
  paint() {}
}
function page(cur) {
  const timers = [];
  const el = (t, p, k) => new El(t, p, k);
  const env = {
    el, cur, timers, document: { hidden: false }, S: { chat: [], uploads: new Map() },
    setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout() {}, toast() {}, tr: (s) => s, pcName: () => 'PC', load: () => ({ dropSeen: 0 }), save() {},
    head: () => el('head'), btn: (text) => el('button', { text }), seg: () => el('seg', {}, [el('b'), el('b')]), icon: () => el('i'), tile: () => el('i'),
    row: () => el('row'), bubble: (x) => el('msg', { id: x.id }), fileRow: (x) => Object.assign(el('msg', { id: x.id }), { setHint() {} }), bytes: String, ago: String,
    ME: { mobile: true }, IPAD: false, wideQ: { matches: false }, PAGE: { drop: {}, files: {} }, online: () => true, queueMicrotask,
    console: { error(e) { throw e; } }, // the page only logs what a repaint throws
  };
  const make = new Function('env', `with (env) {
    const BUILD = {}, more = false, built = new Map(); let topEl, sideEl, sideDev;
    const policyNote = () => {}, renderNav = () => {}, dropSeen = () => { env.seen = (env.seen || 0) + 1; };
    ${cut('  function renderPage() {', '  const offlineNote')}
    ${cut('  BUILD.files = (page)', '  function bubble(x)')}
    const el0 = el('div'); built.set(cur, { el: el0, render: BUILD[cur](el0) }); renderPage();
    return { page: el0, renderPage, on(m) { switch (m.t) { ${cut("      case 'chat.all':", "      case 'notifs.all'")} } } };
  }`);
  const p = make(env);
  const find = (e, f) => (f(e) ? e : e.kids.reduce((r, k) => r || find(k, f), null));
  const ids = (e = p.page) => [...(e.tag === 'msg' ? [e.id] : []), ...e.kids.flatMap((k) => ids(k))];
  const fire = () => { const t = timers.splice(0); for (const x of t) x.fn(); return t.length; };
  return { ...p, env, ids, fire, thread: () => find(p.page, (e) => e.class === 'thread') };
}
const item = (i, kind) => ({ id: `m${i}`, at: Date.now(), from: 'pc', kind, file: { fid: `f${i}`, name: `a${i}.pdf`, size: 5 } });

for (const [cur, kind, shown] of [['drop', 'drop', 100], ['files', 'files', 60]]) {
  const p = page(cur);
  const all = Array.from({ length: 100 }, (_, i) => item(i, kind));
  const order = (l) => (cur === 'files' ? [...l].reverse().slice(0, shown) : l).map((x) => x.id);
  painted = 0;
  for (const x of all) p.on({ t: 'chat.add', item: x });
  assert.strictEqual(p.env.S.chat.length, 100, 'known at once');
  assert.strictEqual(p.env.timers.length, 1, `${cur}: one repaint for all of them`);
  assert.ok(p.env.timers[0].ms <= 100, 'and soon');
  p.fire();
  assert.ok(painted <= shown + 5, `${cur}: each made once (${painted})`);
  assert.deepStrictEqual(p.ids(), order(all), `${cur}: all there, in order`);
  assert.strictEqual(p.fire(), 0, 'no timer left running');

  // One by itself, after that.
  const one = item(100, kind);
  p.on({ t: 'chat.add', item: one });
  p.fire();
  assert.deepStrictEqual(p.ids(), order([...all, one]));

  // Removed while it waits to be painted.
  p.on({ t: 'chat.add', item: item(101, kind) });
  p.on({ t: 'chat.gone', id: 'm101' });
  assert.deepStrictEqual(p.ids(), order([...all, one]));
  p.fire();
  assert.deepStrictEqual(p.ids(), order([...all, one]), 'it doesn’t come back');

  // The connection went in the middle: the whole conversation comes again, nothing twice.
  p.on({ t: 'chat.add', item: item(102, kind) });
  const again = [...all, one, item(102, kind), item(103, kind)];
  p.on({ t: 'chat.all', items: again });
  p.fire();
  assert.deepStrictEqual(p.ids(), order(again));

  // Another page opened while it waits: nothing painted there for it.
  p.on({ t: 'chat.add', item: item(104, kind) });
  p.env.cur = 'camera';
  painted = 0;
  p.fire();
  assert.strictEqual(painted, 0);
}

{
  // Drop's place: at the end it follows, further up it stays. Out of sight nothing counts as seen.
  const p = page('drop');
  for (let i = 0; i < 50; i++) p.on({ t: 'chat.add', item: item(i, 'drop') });
  p.fire();
  const th = p.thread();
  assert.strictEqual(th.scrollTop, th.scrollHeight, 'follows');
  th.scrollTop = 200;
  for (let i = 50; i < 99; i++) p.on({ t: 'chat.add', item: item(i, 'drop') });
  p.fire();
  assert.strictEqual(th.scrollTop, 200, 'stays');
  const seen = p.env.seen;
  p.env.document.hidden = true;
  p.on({ t: 'chat.add', item: item(99, 'drop') });
  p.fire();
  assert.strictEqual(p.env.seen, seen);
  assert.strictEqual(p.ids().length, 100, 'painted all the same');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('web-send-many: one write and one repaint for many files passed');
