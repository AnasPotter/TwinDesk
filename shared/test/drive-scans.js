// How often TwinDesk Drive goes through its folder when another device's index or updates come
// (shared/drive.js merge(), shared/drive-link.js): once for a whole index, not once a part, and not for an
// update. And that a change made here just before a merge, or while one runs, is still never lost.
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Drive } = require('../drive.js');
const { DriveLink } = require('../drive-link.js');
const { T } = require('../protocol.js');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'td-drivescans-'));
let clock = Date.now() + 60000; // ahead, so every file counts as settled
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wait = async (fn, what) => {
  for (const end = Date.now() + 20000; Date.now() < end; await sleep(10)) if (fn()) return;
  throw new Error('never: ' + what);
};

let made = 0;
function device(id, platform = process.platform) {
  const top = path.join(base, `${++made}`);
  const d = new Drive({
    me: id, meName: id, folder: () => path.join(top, 'Drive'), indexFile: path.join(top, 'index.json'), watch: false, platform, now: () => clock,
    trash: async (abs) => { if (d.onTrash) d.onTrash(); fs.rmSync(abs); },
  });
  d.dir = path.join(top, 'Drive');
  d.scans = 0;
  const scan = d._scan;
  d._scan = function (...a) { d.scans++; return scan.apply(this, a); };
  return d;
}
const file = (d, rel) => path.join(d.dir, ...rel.split('/'));
function write(d, rel, text, ago = 10000) {
  fs.mkdirSync(path.dirname(file(d, rel)), { recursive: true });
  fs.writeFileSync(file(d, rel), text);
  const t = new Date(clock - ago);
  fs.utimesSync(file(d, rel), t, t);
}
const files = (d) => {
  const out = {};
  const walk = (dir, rel) => {
    for (const n of fs.readdirSync(dir)) {
      if (n === '.twindesk') continue;
      if (fs.statSync(path.join(dir, n)).isDirectory()) walk(path.join(dir, n), rel + n + '/');
      else out[rel + n] = fs.readFileSync(path.join(dir, n), 'utf8');
    }
  };
  walk(d.dir, '');
  return out;
};
const has = (d, text) => Object.values(files(d)).includes(text);

// b merges what a says, and downloads what it needs.
async function oneWay(a, b, entries, look) {
  const pulls = await b.merge(JSON.parse(JSON.stringify(entries)), a.meName, null, look);
  for (const p of pulls) {
    const src = await a.open(p.p, p.h);
    if (!src) { b.release(p); continue; }
    const tmp = b.tempPath();
    fs.copyFileSync(src.abs, tmp);
    await b.adopt(p, tmp);
  }
  return pulls;
}
const same = (d) => JSON.stringify(Object.entries(files(d)).map(([n, text]) => [n.normalize('NFC'), text]).sort());
async function settle(a, b) {
  for (let i = 0; i < 8; i++) {
    await a.scan();
    await b.scan();
    const n = (await oneWay(a, b, a.entries(), false)).length + (await oneWay(b, a, b.entries(), false)).length;
    if (!n && same(a) === same(b)) return;
  }
  throw new Error('never settled: ' + JSON.stringify([files(a), files(b)]));
}

// What the user does here to t.txt, not scanned yet, and what must still be in the folder after.
const HERE = {
  edit: { do: (d) => write(d, 't.txt', 'mine, edited', 5000), keeps: 'mine, edited' },
  'edit, older than theirs': { do: (d) => write(d, 't.txt', 'mine, older', 9000), keeps: 'mine, older' },
  delete: { do: (d) => fs.rmSync(file(d, 't.txt')) },
  rename: { do: (d) => fs.renameSync(file(d, 't.txt'), file(d, 'moved.txt')), keeps: 'base' },
  'put in place of it': { do: (d) => { write(d, 'other.txt', 'mine, moved in', 7000); fs.renameSync(file(d, 'other.txt'), file(d, 't.txt')); }, keeps: 'mine, moved in' },
};
const THERE = {
  edit: (d) => { write(d, 't.txt', 'theirs', 6000); return 'theirs'; },
  delete: (d) => { fs.rmSync(file(d, 't.txt')); },
};

(async () => {
  // ---- a change here just before the merge, or while it runs ----
  for (const when of ['before', 'during']) for (const [h, here] of Object.entries(HERE)) for (const [t, there] of Object.entries(THERE)) {
    const what = `${h} here ${when} a merge, ${t} there`;
    const a = device('aaa'), b = device('bbb');
    await a.start();
    await b.start();
    write(a, 'first.txt', 'first');
    write(a, 't.txt', 'base');
    await settle(a, b);
    clock += 60000;
    fs.rmSync(file(a, 'first.txt'));
    const theirs = there(a);
    await a.scan();
    const say = ['first.txt', 't.txt'].map((p) => a.index.get(p)); // first.txt's deletion comes first
    if (when === 'before') here.do(b);
    else b.onTrash = () => { b.onTrash = null; here.do(b); };
    await oneWay(a, b, say, false);
    if (here.keeps) assert.ok(has(b, here.keeps), `${what}: still here`);
    await settle(a, b);
    if (here.keeps) assert.ok(has(b, here.keeps), `${what}: still here in the end`);
    if (theirs) assert.ok(has(b, theirs), `${what}: theirs came`);
    if (h === 'delete' && t === 'delete') assert.deepStrictEqual(files(b), {}, what);
    await a.stop();
    await b.stop();
  }

  // The same new name on both, here not seen yet: both are kept.
  for (const when of ['before', 'during']) {
    const a = device('aaa'), b = device('bbb');
    await a.start();
    await b.start();
    write(a, 'first.txt', 'first');
    await settle(a, b);
    fs.rmSync(file(a, 'first.txt'));
    write(a, 'new.txt', 'theirs', 5000);
    await a.scan();
    const mine = () => write(b, 'new.txt', 'mine', 6000);
    if (when === 'before') mine(); else b.onTrash = () => { b.onTrash = null; mine(); };
    await oneWay(a, b, ['first.txt', 'new.txt'].map((p) => a.index.get(p)), false);
    assert.ok(has(b, 'mine'), `a new file here ${when} a merge: still here`);
    await settle(a, b);
    assert.ok(has(b, 'mine') && has(b, 'theirs'), 'both are kept');
    await a.stop();
    await b.stop();
  }

  // Deleted here as a Mac writes the name (é in two), then made again on both with é as one: a conflict
  // copy, not both spellings side by side and a new version at each round.
  {
    const a = device('aaa'), b = device('bbb');
    await a.start();
    await b.start();
    const [nfc, nfd] = ['NFC', 'NFD'].map((f) => 'caf\u00e9.txt'.normalize(f));
    write(b, nfd, 'base');
    await settle(a, b);
    fs.rmSync(file(b, nfd));
    await settle(a, b);
    clock += 60000;
    write(a, nfc, 'theirs', 5000);
    await a.scan();
    write(b, nfc, 'mine', 6000);
    await oneWay(a, b, [a.index.get(nfc)], false);
    await settle(a, b);
    assert.ok(has(b, 'mine') && has(b, 'theirs'), 'both are kept');
    assert.strictEqual(Object.keys(files(b)).filter((n) => n.normalize('NFC') === nfc).length, 1, 'one file of that name');
    await a.stop();
    await b.stop();
  }

  // Edited on both, theirs the later, and ours deleted here since, not seen yet: theirs just comes. (There is
  // nothing to keep as a conflict copy, and trying to must not stop the rest of the merge.)
  {
    const b = device('bbb');
    await b.start();
    write(b, 't.txt', 'mine', 9000);
    await b.scan();
    fs.rmSync(file(b, 't.txt'));
    const theirs = { p: 't.txt', s: 6, m: clock, h: 'c'.repeat(64), d: false, v: { aaa: 1 }, by: 'aaa' };
    const pulls = await b.merge([theirs, { ...theirs, p: 'next.txt' }], 'aaa', null, false);
    assert.deepStrictEqual(pulls.map((p) => p.p), ['t.txt', 'next.txt']);
    await b.stop();
  }

  // Changed here right after it was looked at: what is about to be done checks once more.
  for (const [t, there] of Object.entries(THERE)) {
    const a = device('aaa'), b = device('bbb');
    await a.start();
    await b.start();
    write(a, 't.txt', 'base');
    await settle(a, b);
    clock += 60000;
    there(a);
    await a.scan();
    const look = b._asIndexed;
    if (look) b._asIndexed = async function (...x) { const r = await look.apply(this, x); b._asIndexed = look; HERE.edit.do(b); return r; };
    else HERE.edit.do(b);
    await oneWay(a, b, [a.index.get('t.txt')], false);
    assert.ok(has(b, 'mine, edited'), `edited here right after the look, ${t} there: still here`);
    await settle(a, b);
    assert.ok(has(b, 'mine, edited'), 'and in the end');
    await a.stop();
    await b.stop();
  }

  // Still being written here: left alone, and said to be left for later.
  {
    const a = device('aaa'), b = device('bbb');
    await a.start();
    await b.start();
    write(a, 't.txt', 'base');
    await settle(a, b);
    fs.rmSync(file(a, 't.txt'));
    await a.scan();
    write(b, 't.txt', 'half writ', 500);
    const pulls = await b.merge([a.index.get('t.txt')], 'aaa', null, false);
    assert.ok(pulls.deferred && has(b, 'half writ'), 'being written: not deleted');
    clock += 60000;
    // Renamed to the same name in another case: on Windows and the Mac it still answers to the old one.
    write(b, 'Case.txt', 'cased');
    await settle(a, b);
    fs.rmSync(file(a, 'Case.txt'));
    await a.scan();
    fs.renameSync(file(b, 'Case.txt'), file(b, 'case.txt'));
    await b.merge([a.index.get('Case.txt')], 'aaa', null, false);
    assert.strictEqual(files(b)['case.txt'], 'cased', 'not deleted under its old name');
    // The Drive folder went (a disk): not everything deleted.
    fs.renameSync(b.dir, b.dir + '-away');
    const live = () => [...b.index.values()].filter((e) => !e.d).length;
    const n = live();
    await b.merge([{ ...a.index.get('Case.txt'), p: 'never-here.txt' }], 'aaa', null, false);
    assert.strictEqual(live(), n, 'a folder that went is not a deletion');
    fs.renameSync(b.dir + '-away', b.dir);
    await a.stop();
    await b.stop();
  }

  // ---- how often the folder is gone through: the same 2,100 entries on both ----
  // Most of them deletions, remembered: an index in three parts without 4,200 files on the disk.
  const a = device('aaa'), b = device('bbb');
  await a.start();
  await b.start();
  for (let i = 0; i < 60; i++) for (const d of [a, b]) write(d, `${i % 20}/${i}.txt`, `file ${i}`);
  await a.scan();
  for (let i = 0; i < 2040; i++) a.index.set(`gone/${i}.txt`, { p: `gone/${i}.txt`, s: 0, m: 1, h: '', d: true, v: { aaa: 2 }, by: 'aaa' });
  for (const e of a.index.values()) b.index.set(e.p, { ...e });

  let up = true, cut = 0, old = false;
  const indexes = [];
  let host, guest;
  const across = (to) => (m) => {
    const c = JSON.parse(JSON.stringify(m));
    if (old) { delete c.have; delete c.upto; } // as a TwinDesk before 3.5 speaks
    if (to() === guest && c.t === T.DRIVE_INDEX) { indexes.push(c); if (cut && indexes.length > cut) return; }
    setImmediate(() => up && to().onMessage(c));
  };
  const memA = {}, memB = {};
  const connect = () => {
    up = true;
    indexes.length = 0;
    a.scans = b.scans = 0;
    const session = (h) => () => (up ? { host: h, token: 'x', address: '127.0.0.1', transport: 'ip' } : null);
    host = new DriveLink({ drive: a, send: across(() => guest), session: session(true), memory: memA, partGapMs: 5 });
    guest = new DriveLink({ drive: b, send: across(() => host), session: session(false), memory: memB, partGapMs: 5 });
    host.start();
    guest.start();
  };
  const drop = () => { up = false; host.destroy(); guest.destroy(); memA.ups = memB.ups = []; };
  const quiet = () => !host.merging && !guest.merging;

  // Cut after the first of three parts, then back: a scan for each index, and all of it is there.
  cut = 1;
  connect();
  await wait(() => indexes.length === 3 && b.scans && quiet(), 'the first part');
  assert.strictEqual(b.scans, 1);
  assert.ok(!memB.have, 'half an index: no place in it');
  drop();
  cut = 0;
  connect();
  await wait(() => memA.have && memB.have && quiet(), 'both have all');
  assert.strictEqual(indexes.length, 3, 'three parts');
  assert.deepStrictEqual([a.scans, b.scans], [1, 1], 'a whole index: the folder once');

  // An update: only the file it names is looked at.
  const calls = {};
  for (const k of ['stat', 'lstat', 'readdir']) { const f = fs.promises[k]; fs.promises[k] = (...x) => { calls[k] = (calls[k] || 0) + 1; return f(...x); }; }
  const news = [];
  const send = guest.sendFn;
  guest.sendFn = (m) => { if (m.t === T.DRIVE_UPDATE) news.push(m); send(m); };
  write(a, 'new.txt', 'new');
  await a.scan();
  for (const k in calls) calls[k] = 0;
  b.scans = 0;
  guest._get = (p) => { b.release(p); return Promise.resolve(false); }; // no bytes here: only the merge
  guest.onMessage({ t: T.DRIVE_UPDATE, entries: [{ ...a.index.get('new.txt'), p: 'new too.txt' }] });
  guest.onMessage({ t: T.DRIVE_UPDATE, entries: [a.index.get('5/5.txt')] });
  await wait(quiet, 'the updates merged');
  await b.q;
  assert.strictEqual(b.scans, 0, 'an update: no scan');
  assert.ok(Object.values(calls).reduce((x, y) => x + y, 0) < 20, `only the files it names: ${JSON.stringify(calls)}`);

  // One that isn't as the index says: one scan for the message, however many there are.
  for (let i = 0; i < 50; i++) write(b, `${i % 20}/${i}.txt`, `edited here ${i}`, 3000);
  const theirs = Array.from({ length: 50 }, (_, i) => { const e = b.index.get(`${i % 20}/${i}.txt`); return { ...e, d: true, h: '', s: 0, v: { ...e.v, aaa: 9 } }; });
  b.scans = 0;
  guest.onMessage({ t: T.DRIVE_UPDATE, entries: theirs });
  await wait(quiet, 'the deletions merged');
  assert.strictEqual(b.scans, 1);
  for (let i = 0; i < 50; i++) assert.strictEqual(fs.readFileSync(file(b, `${i % 20}/${i}.txt`), 'utf8'), `edited here ${i}`, 'edited here, deleted there: the edit stays');
  assert.ok(news.length, 'and the other side hears of the edits');
  drop();

  // An older TwinDesk says no have and no upto: the whole index, still one scan.
  old = true;
  connect();
  await wait(() => indexes.length === 3 && quiet() && a.scans && b.scans, 'an older one\'s index');
  await sleep(50);
  await b.q;
  assert.strictEqual(b.scans, 1);
  drop();

  await a.stop();
  await b.stop();
  fs.rmSync(base, { recursive: true, force: true });
  console.log('drive-scans: ok');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
