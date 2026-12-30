// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// shared/histkeep.js: sealed without the private key, opened only by unlock(), old items dropped,
// merged once, off forgets everything.
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { HistKeep, merge } = require('../histkeep.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'histkeep-'));
const secret = crypto.randomBytes(32);
let unwraps = 0;
const wrap = {
  encrypt: (b) => { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', secret, iv); return Buffer.concat([iv, c.update(b), c.final(), c.getAuthTag()]); },
  decrypt: (b) => { unwraps++; const d = crypto.createDecipheriv('aes-256-gcm', secret, b.subarray(0, 12)); d.setAuthTag(b.subarray(b.length - 16)); return Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]); },
};

const h = new HistKeep({ dir, name: 'clip', wrap });
h.add([{ at: Date.now(), text: 'off: not kept' }]);
assert.ok(!fs.existsSync(h.file), 'nothing while off');
h.setOn(true, 7);
const now = Date.now();
h.add([{ at: now - 1000, text: 'one' }]);
h.add([{ at: now, text: 'two' }, { at: now - 10 * 86400000, text: 'old' }]);
const raw = fs.readFileSync(h.file, 'utf8');
assert.ok(!raw.includes('one') && !raw.includes('two'), 'sealed on disk');
assert.strictEqual(raw.trim().split('\n').length, 2);
assert.strictEqual(unwraps, 0, 'writing never unwraps the key');

// A new session: unlock opens it, once.
const h2 = new HistKeep({ dir, name: 'clip', wrap });
h2.setOn(true, 7);
const items = h2.unlock();
assert.deepStrictEqual(items.map((x) => x.text), ['two', 'one'], 'newest first, the old one gone');
assert.strictEqual(unwraps, 1);
assert.strictEqual(fs.readFileSync(h2.file, 'utf8').trim().split('\n').length, 1, 'compacted to one line');
h2.add([{ at: now + 1, text: 'three' }]);
assert.deepStrictEqual(h2.unlock().map((x) => x.text), ['three', 'two', 'one']);
assert.strictEqual(unwraps, 1, 'once a session');

// A day's keeping drops lines by their time without opening them.
const h3 = new HistKeep({ dir, name: 'n', wrap });
h3.setOn(true, 1);
h3.add([{ at: now - 3 * 86400000, id: 'a', title: 'old' }]);
h3.add([{ at: now, id: 'b', title: 'new' }]);
h3.prune();
assert.strictEqual(fs.readFileSync(h3.file, 'utf8').trim().split('\n').length, 1);

// Off: the file and the keys go.
h2.setOn(false, 7);
assert.ok(!fs.existsSync(h2.file) && !fs.existsSync(h2.keyFile));

// A history not looked at for long: only the lines that can be among the newest max are opened, all
// merged once (a sort for each line held the main thread for a minute at 20,000).
const day = 86400000;
const mk = (name, max) => { const k = new HistKeep({ dir, name, wrap, max }); k.setOn(true, 30); return k; };
const work = (k) => { // unlock(), counted
  let opens = 0, sorts = 0;
  const open = k._open, sort = Array.prototype.sort;
  k._open = function (...a) { opens++; return open.apply(this, a); };
  Array.prototype.sort = function (...a) { sorts++; return sort.apply(this, a); };
  try { return { items: k.unlock(), opens, sorts }; } finally { Array.prototype.sort = sort; }
};
const lines = (name) => fs.readFileSync(path.join(dir, name + '.hist'), 'utf8').trim().split('\n');
let w = mk('long', 10);
for (let i = 0; i < 300; i++) w.add([{ at: now - (300 - i) * 1000, text: 'n' + i }]);
const long = lines('long');
let r = work(mk('long', 10));
assert.deepStrictEqual(r.items.map((x) => x.text), Array.from({ length: 10 }, (_, i) => 'n' + (299 - i)));
assert.ok(r.opens <= 10, 'opened ' + r.opens + ' lines for 10 items');
assert.ok(r.sorts <= 6, r.sorts + ' sorts for 300 lines');

// The same ones however the lines are: out of order, broken, cut off, without a time.
const put = (name, ls) => fs.writeFileSync(path.join(dir, name + '.hist'), ls.join('\n') + '\n');
const line = (items, t) => JSON.stringify({ t: t === undefined ? Math.max(...items.map((x) => x.at)) : t, ...w._seal(items) });
put('long', ['junk', 'null', '{"t":' + (now + 5) + '}', ...long.slice().reverse(), long[299].slice(0, 90)]);
r = work(mk('long', 10));
assert.deepStrictEqual(r.items.map((x) => x.text), Array.from({ length: 10 }, (_, i) => 'n' + (299 - i)));

const cases = (max, ls, want, why) => { mk('case', max); w = mk('case', max); put('case', ls()); assert.deepStrictEqual(mk('case', max).unlock().map((x) => x.text), want, why); };
const at = (n, text, id) => ({ at: now + n, text, ...(id ? { id } : {}) });
cases(3, () => [line([at(0, 'a')]), line([at(0, 'b1'), at(0, 'b2')]), line([at(0, 'c')])], ['c', 'b1', 'b2'], 'at the same time: the later line first, in a line as they were');
cases(2, () => [line([at(5, 'big'), at(0, 'early')]), line([at(0, 'late')])], ['big', 'late'], 'a tie with a line not opened yet: opened');
cases(2, () => [line([at(9, 'new', 'x')]), line([at(1, 'y', 'y')]), line([at(2, 'old', 'x')])], ['new', 'y'], 'the same id: the newest, and it counts once');
cases(3, () => [line([at(3, 'k3'), at(2, 'k2'), at(-9, 'k1')]), line([at(4, 'n4')]), line([at(1, 'n1')])], ['n4', 'k3', 'k2'], 'a compacted line and new ones');
cases(2, () => [line([at(40 * day, 'ahead')]), line([at(0, 'a')]), line([at(1, 'b')])], ['ahead', 'b'], 'a clock that was ahead');
cases(1, () => [line([at(5, 'timed')]), line([at(9, 'untimed')], 'x')], ['untimed'], 'a line without a time is opened');
cases(2, () => [line([at(1, 'ok')]), JSON.stringify({ t: now + 9, ...w._seal([at(9, 'half'), null]) })], ['ok'], 'a line with a bad item: skipped whole');
cases(5, () => [line([at(0, 'a'), at(-31 * day, 'gone')]), line([at(-31 * day, 'gone too')])], ['a'], 'older than days');

// Ended half way through writing it again: the log is as it was, and opens the same next time.
put('case', [line([at(1, 'a')]), line([at(2, 'b')])]);
const whole = lines('case');
fs.writeFileSync(path.join(dir, 'case.hist.tmp'), whole[0].slice(0, 50));
const rename = fs.renameSync;
fs.renameSync = () => { throw new Error('ended'); };
try { assert.deepStrictEqual(mk('case', 5).unlock().map((x) => x.text), ['b', 'a']); } finally { fs.renameSync = rename; }
assert.deepStrictEqual(lines('case'), whole);
assert.deepStrictEqual(mk('case', 5).unlock().map((x) => x.text), ['b', 'a']);
assert.strictEqual(lines('case').length, 1);

assert.deepStrictEqual(merge([{ id: 'x', at: 2 }], [{ id: 'x', at: 2 }, { id: 'y', at: 1 }], 10).map((x) => x.id), ['x', 'y']);
fs.rmSync(dir, { recursive: true, force: true });
console.log('histkeep: ok');
