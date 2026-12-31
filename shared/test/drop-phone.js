// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// shared/drop.js, catching up a phone: it keeps less than a computer (Drop.kt, Drop.swift: 300 items, 100 MB)
// and throws the oldest away, so a computer that answered with all it lacks sent the same files again on
// every reconnect. Here a room with the phone's caps (in bytes) stands in for it: what a reconnect carries is
// counted, and the phone must end with what it had ended with when sent everything.
// Run: node shared/test/drop-phone.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DropRoom, T, LEAF_KEEP, LEAF_BYTES } = require('../drop.js');

// The three copies of the caps agree.
const src = (p) => fs.readFileSync(path.join(__dirname, '../..', p), 'utf8');
const kt = src('android/app/src/main/java/com/twindesk/android/Drop.kt');
const swift = src('ios/TwinDesk/Core/Drop.swift');
assert.strictEqual(LEAF_KEEP, 300);
assert.strictEqual(LEAF_BYTES, 100 * 1024 * 1024);
assert.match(kt, /KEEP = 300\n|KEEP = 300\r\n/);
assert.match(kt, /KEEP_BYTES = 100L \* 1024 \* 1024/);
assert.match(swift, /keep = 300\r?\n/);
assert.match(swift, /keepBytes: Int64 = 100 \* 1024 \* 1024/);

const base = path.join(os.tmpdir(), 'td-drop-phone-none'); // never made: the files are kept in memory
const mem = new Map();
const read = fs.readFileSync;
let reads = 0;
fs.readFileSync = (p, ...a) => { if (!mem.has(p)) return read(p, ...a); reads += 1; return mem.get(p); };
const CAP = 1000; // the phone's bytes here
let n = 0;

// A computer (pc) with a phone, or another computer, on its link.
function pair({ all = false, leaf = true, pcBytes = 1e9, cap = CAP, keep = 300 } = {}) {
  const w = { q: [], sent: [], up: true, clock: 1000 };
  const room = (id, peer, o) => {
    const s = { drop: { on: true } };
    const r = new DropRoom({
      selfId: id, name: id, dir: path.join(base, `${n}-${id}`), settings: () => s, save() {}, now: () => (w.clock += 10),
      neighbors: () => (w.up ? [peer] : []),
      send: (to, m) => { if (!w.up) return false; w.sent.push([id, m]); w.q.push([to, JSON.parse(JSON.stringify(m)), id]); return true; }, ...o,
    });
    r._writeFile = (it, buf) => { it.file.path = it.file.name; mem.set(path.join(r.root, 'files', it.id, it.file.name), buf); };
    r._dropFile = (x) => { if (x.file) mem.delete(path.join(r.root, 'files', x.id, x.file.name)); };
    r._save = () => {}; // nothing on disk
    r._load();
    return r;
  };
  n += 1;
  w.pc = room('pc', 'phone', { isLeaf: (id) => leaf && id === 'phone', keepBytes: pcBytes, leafKeep: all ? Infinity : keep, leafBytes: all ? Infinity : cap });
  w.phone = room('phone', 'pc', { keep, keepBytes: cap });
  w.run = (max = Infinity) => { for (let i = 0; w.q.length && i < max; i += 1) { const [to, m, from] = w.q.shift(); w[to].heard(m.t, m, from); } };
  // A reconnect: the items and file bytes the computer sent, and the files it read.
  w.again = (max) => {
    w.q.length = 0; w.sent.length = 0; reads = 0; w.up = true;
    w.phone.up('pc'); w.pc.up('phone');
    w.run(max);
    const of = (who) => w.sent.filter(([id, m]) => id === who && m.t === T.MSGS).flatMap(([, m]) => m.items);
    const items = of('pc');
    return { items, bytes: items.reduce((a, x) => a + (x.file ? x.file.size : 0), 0), reads, back: of('phone').length };
  };
  w.file = (who, size, o = {}) => { const r = w[who].post({ ...o, file: { name: 'f.bin', data: Buffer.alloc(size, 1).toString('base64') } }); w.run(); return r.id; };
  w.text = (who, text, o = {}) => { const r = w[who].post({ ...o, text }); w.run(); return r.id; };
  w.ids = () => w.phone.items.map((x) => x.id);
  w.close = () => mem.clear();
  return w;
}
const nothing = (w, why) => { const r = w.again(); assert.deepStrictEqual([r.items.length, r.bytes, r.reads, r.back], [0, 0, 0, 0], why); };
// The same story told to a computer that sends everything: the phone ends with the same items.
function same(name, story, o) {
  const [a, b] = [false, true].map((all) => {
    const w = pair({ ...o, all });
    // Ids differ between the two: compared by their place in the computer's room.
    story(w);
    const got = w.again();
    // Sent everything, it may need another one: what's older came before the deletion that made its room.
    if (all) w.again(); else nothing(w, name + ': the next reconnect carries nothing');
    const at = new Map(w.pc.items.map((x, i) => [x.id, i]));
    return { w, got, kept: w.phone.items.map((x) => [at.get(x.id), !!x.gone, !!x.hid]) };
  });
  assert.deepStrictEqual(a.kept, b.kept, name + ': the phone keeps the same');
  assert.ok(a.got.bytes <= b.got.bytes, name);
  a.w.close(); b.w.close();
  return a;
}

// Always connected, the room past what the phone keeps: nothing to send, no file read. At the cap exactly
// (20 files of 5 MB) and one past it.
for (const files of [5, 20, 21, 25, 40]) {
  const r = same(files + ' files', (w) => { for (let i = 0; i < files; i += 1) w.file('pc', 50); });
  assert.strictEqual(r.got.bytes, 0, files + ' files: a reconnect sends none again');
  assert.strictEqual(r.got.reads, 0);
  assert.strictEqual(r.w.phone.items.length, Math.min(files, 20));
}

// Away: all that's new and fits arrives, no more than the phone keeps; also on a new, empty phone.
let r = same('away', (w) => { for (let i = 0; i < 25; i += 1) w.file('pc', 50); w.up = false; for (let i = 0; i < 8; i += 1) w.file('pc', 50); w.text('pc', 'hi'); });
assert.strictEqual(r.got.items.length, 9);
r = same('a new phone', (w) => { w.up = false; for (let i = 0; i < 40; i += 1) w.file('pc', 50); });
assert.strictEqual(r.got.bytes, CAP);

// Text with a file at the edge goes whole or not at all; a text older than the edge goes with it.
r = same('text with a file', (w) => { w.up = false; w.text('pc', 'old'); w.file('pc', 50, { text: 'with a file' }); for (let i = 0; i < 20; i += 1) w.file('pc', 50); });
assert.ok(!r.got.items.some((x) => x.text));
r = same('text with a file, fits', (w) => { w.up = false; w.text('pc', 'old'); w.file('pc', 50, { text: 'with a file' }); for (let i = 0; i < 19; i += 1) w.file('pc', 50); });
assert.deepStrictEqual(r.got.items.map((x) => x.text).filter(Boolean), ['old', 'with a file']);

// A file bigger than all the phone keeps isn't sent (it would only empty the phone's room), what's newer is.
{
  const w = pair();
  w.up = false;
  w.text('pc', 'before'); w.file('pc', CAP + 1); w.text('pc', 'after');
  assert.deepStrictEqual(w.again().items.map((x) => x.text), ['after']);
  nothing(w, 'too big');
  w.close();
}

// Items the phone may not see are neither sent nor counted.
r = same('private', (w) => { w.up = false; w.text('pc', 'first'); for (let i = 0; i < 30; i += 1) { w.file('pc', 60, { to: 'other' }); if (i % 2) w.file('pc', 50); } });
assert.strictEqual(r.got.items.length, 16);
assert.ok(r.got.items.every((x) => x.to === '*'));

// 300 items, more than one answer (150) carries: the rest comes with the next ones, then nothing.
{
  const w = pair();
  w.up = false;
  for (let i = 0; i < 320; i += 1) w.text('pc', 't' + i);
  assert.deepStrictEqual([w.again(), w.again(), w.again()].map((x) => x.items.length), [150, 150, 0]);
  assert.deepStrictEqual(w.phone.items.map((x) => x.text), Array.from({ length: 300 }, (_, i) => 't' + (i + 20)));
  w.close();
}

// Full by count before its hello says so (since comes only with 300 ids).
same('count', (w) => { for (let i = 0; i < 15; i += 1) w.text('pc', 't' + i); }, { keep: 10 });

// Deleted for everyone while the phone was away: it hears of it, the oldest it has too, and gets no more
// than now fits. Deleted by the phone: its deletion reaches the computer.
r = same('deleted by the computer', (w) => { const ids = []; for (let i = 0; i < 25; i += 1) ids.push(w.file('pc', 50)); w.up = false; w.pc.del(ids[5], true); w.pc.del(ids[24], true); for (let i = 0; i < 3; i += 1) w.file('pc', 50); });
assert.strictEqual(r.w.phone.items.filter((x) => x.gone).length, 1, 'the newest; the oldest made room');
r = same('the oldest deleted', (w) => { const ids = []; for (let i = 0; i < 25; i += 1) ids.push(w.file('pc', 50)); w.up = false; w.pc.del(ids[5], true); });
assert.ok(r.got.items.some((x) => x.gone), 'told');
{
  const w = pair();
  const ids = [];
  for (let i = 0; i < 25; i += 1) ids.push(w.file(i % 2 ? 'phone' : 'pc', 50));
  w.up = false;
  w.phone.del(ids[23], true);
  w.again();
  assert.ok(w.pc.byId.get(ids[23]).gone, 'the phone’s deletion is heard');
  assert.ok(w.phone.byId.has(ids[4]), 'and the room it made is filled at once');
  w.again();
  nothing(w, 'deleted by the phone');
  w.close();
}

// Deleted for me here: the phone still has the file, so its room isn't bigger for it.
{
  const w = pair();
  const ids = [];
  for (let i = 0; i < 30; i += 1) ids.push(w.file('pc', 50));
  for (const id of ids.slice(20, 26)) w.pc.del(id, false);
  nothing(w, 'deleted for me on the computer');
  w.close();
}
// Deleted for me, or Clear All, on the phone: a deletion still reaches it, and all that's new does.
{
  const w = pair();
  const ids = [];
  for (let i = 0; i < 30; i += 1) ids.push(w.file('pc', 50));
  const keep = w.text('pc', 'to delete');
  for (const id of ids) w.phone.del(id, false);
  w.up = false;
  w.pc.del(keep, true);
  const late = []; for (let i = 0; i < 20; i += 1) late.push(w.file('pc', 50));
  // Written before, come to the computer only now (from a device that was away).
  w.pc.heard(T.MSG, { item: { id: 'late-item-0001', from: 'other', at: w.pc.byId.get(ids[29]).at + 1, to: '*', text: 'late' } }, 'other');
  w.again();
  for (const id of [...late, 'late-item-0001']) assert.ok(w.phone.byId.has(id), 'new after a clear');
  assert.ok(w.phone.byId.get(keep).gone);
  w.again();
  nothing(w, 'cleared on the phone');
  w.close();
}

// Files deleted on the phone: the computer doesn't know, and by what it knows a text and a file older than
// all of it (from a device that was away) don't fit. They go, and nothing goes twice; under, at and over the cap,
// and also when the phone really is full, or a file on the way is gone from the disk.
for (const [files, cleared] of [[20, 20], [19, 19], [21, 21], [30, 30], [20, 3], [30, 3], [30, 0]]) {
  const w = pair();
  w.up = false;
  const first = w.clock;
  w.clock += 1000;
  w.up = true;
  for (let i = 0; i < files; i += 1) w.file('pc', 50);
  for (const x of w.phone.items.slice(Math.max(0, w.phone.items.length - cleared))) w.phone.del(x.id, false);
  if (cleared) w.file('pc', 50);
  w.up = false;
  const late = (id, at, o) => w.pc.heard(T.MSG, { item: { id, from: 'other', at, to: '*', ...o } }, 'other');
  const name = files + ' files, ' + cleared + ' deleted there';
  const data = Buffer.alloc(30, 1).toString('base64');
  late('late-item-0002', first + 1, { file: { name: 'gone.bin', size: 30, mime: '', data } });
  late('late-item-0003', first + 2, { text: 'late' });
  late('late-item-0004', first + 3, { file: { name: 'f.bin', size: 30, mime: '', data } });
  mem.delete(path.join(w.pc.root, 'files', 'late-item-0002', 'gone.bin'));
  w.again();
  if (cleared === files) for (const id of ['late-item-0003', 'late-item-0004']) assert.ok(w.phone.byId.has(id), name + ': ' + id);
  w.again(); // a file that went when it was full comes back, now that there is room
  nothing(w, name);
  w.close();
}

// The app started again: it can't tell what the phone threw away from what it missed, so what may fit goes
// once more, never more than the phone keeps, then nothing.
{
  const w = pair();
  for (let i = 0; i < 60; i += 1) w.file('pc', 50);
  nothing(w, 'before');
  w.pc.offered.clear();
  const r1 = w.again();
  assert.ok(r1.bytes > 0 && r1.bytes <= CAP);
  nothing(w, 'started again');
  w.close();
}

// The link cut in the middle of the catch-up: the reconnect sends only what hadn't arrived.
{
  const w = pair();
  w.up = false;
  // Each file nearly fills a message of its own (BATCH_BYTES), so the phone's room here is bigger.
  w.phone.keepBytes = 24 * 1024 * 1024;
  w.pc.leafBytes = 24 * 1024 * 1024;
  for (let i = 0; i < 9; i += 1) w.file('pc', 4 * 1024 * 1024);
  const first = w.again(5); // the two hellos, the devices, and two of the answers
  assert.strictEqual(first.items.length, 6);
  const had = new Set(w.ids());
  assert.ok(had.size > 0 && had.size < 6, 'cut in the middle');
  const second = w.again();
  assert.strictEqual(second.items.length, 6 - had.size);
  assert.ok(second.items.every((x) => !had.has(x.id)), 'nothing twice');
  assert.deepStrictEqual(w.ids(), w.pc.items.slice(-6).map((x) => x.id));
  nothing(w, 'after the cut');
  w.close();
}

// The other way: a computer full by size (of files between others) gets what the phone wrote and deleted
// while away, also when that is older than all it has left (written before the files, or a slow clock).
{
  const MB = 1024 * 1024;
  const w = pair({ pcBytes: 24 * MB, cap: 12 * MB });
  for (let i = 0; i < 3; i += 1) w.file('phone', 3 * MB);
  for (let i = 0; i < 6; i += 1) w.file('pc', 4 * MB, { to: 'other' });
  assert.ok(!w.pc.items.some((x) => x.from === 'phone'), 'gone from the computer');
  assert.strictEqual(w.again().bytes, 0, 'a full computer sends nothing again');
  w.up = false;
  const id = w.text('phone', 'written away');
  w.again();
  assert.ok(w.pc.byId.has(id));
  w.close();
}
{
  const MB = 1024 * 1024;
  const w = pair({ pcBytes: 24 * MB, cap: 12 * MB });
  w.up = false;
  const id = w.text('phone', 'before the files');
  const gone = w.text('phone', 'deleted before it arrived');
  w.phone.del(gone, true);
  for (let i = 0; i < 6; i += 1) w.file('pc', 4 * MB, { to: 'other' });
  assert.ok(w.phone.byId.get(id).at < w.pc.items[0].at);
  w.again();
  assert.ok(w.pc.byId.has(id), 'older than all the computer has');
  assert.ok(w.pc.byId.get(gone).gone, 'its deletion too');
  nothing(w, 'older, once it is there');
  w.close();
}

// Computer to computer: everything it lacks, as before.
{
  const w = pair({ leaf: false, cap: 1e9 });
  w.up = false;
  for (let i = 0; i < 40; i += 1) w.file('pc', 50);
  assert.strictEqual(w.again().items.length, 40);
  assert.ok(!w.sent.some(([, m]) => m.t === T.HI && m.since));
  nothing(w, 'computers');
  w.close();
}

// Anything at all, in any order (seeded): without the phone's own Delete for me it ends as if sent
// everything; with it, too, two reconnects on nothing is sent again.
let seed = 7;
const rnd = (k) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * k); };
for (let round = 0; round < 60; round += 1) {
  const steps = Array.from({ length: 50 }, () => [rnd(12), rnd(1000), rnd(300)]);
  const hides = round % 2 === 1;
  const story = (w) => {
    for (const [what, a, size] of steps) {
      if (what < 5) w.file(what < 4 ? 'pc' : 'phone', size, a % 5 ? {} : { to: 'other', text: 'x' });
      else if (what < 7) w.text(what === 5 ? 'pc' : 'phone', 't');
      else if (what === 7) w.up = false;
      else if (what === 8) { w.again(a % 6); w.again(); }
      else {
        const who = what === 11 && hides ? 'phone' : 'pc';
        const x = w[who].items[a % (w[who].items.length || 1)];
        if (x) { w[who].del(x.id, what === 9); w.run(); }
      }
    }
  };
  if (!hides) { same('round ' + round, (w) => { story(w); w.again(); }); continue; }
  const w = pair();
  story(w);
  w.again(); w.again();
  nothing(w, 'round ' + round);
  w.close();
}

console.log('drop-phone: ok');
