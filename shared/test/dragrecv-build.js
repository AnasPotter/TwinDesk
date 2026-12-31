// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// windows/dragrecv.js: a drag or paste of many files starts without touching the disk once per file
// (that ran on the main process, mouse and keyboard waiting); each temp file is made when its file is offered.
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'twindesk-dragbuild-'));
const load = Module._load;
Module._load = function (id, ...a) {
  if (id === 'electron') return { app: { getPath: () => root } };
  return load.call(this, id, ...a);
};
const DragRecv = require('../../windows/dragrecv.js');
Module._load = load;
console.log = () => {};

// Every fs call made while fn runs, by name: whatever way a file per entry comes back, it shows here.
function fsCalls(fn) {
  const calls = [], was = {};
  for (const k of Object.keys(fs)) {
    if (typeof fs[k] !== 'function' || /^[A-Z_]/.test(k)) continue;
    was[k] = fs[k];
    fs[k] = function (...a) { calls.push(k); return was[k].apply(this, a); };
  }
  const promises = {};
  for (const k of Object.keys(fs.promises)) {
    if (typeof fs.promises[k] !== 'function') continue;
    promises[k] = fs.promises[k];
    fs.promises[k] = function (...a) { calls.push('promises.' + k); return promises[k].apply(this, a); };
  }
  try { fn(); } finally { Object.assign(fs, was); Object.assign(fs.promises, promises); }
  return calls;
}

function fixture() {
  const sent = [], told = [];
  const link = Object.assign(new EventEmitter(), { send: (m) => sent.push(m) });
  const helper = Object.assign(new EventEmitter(), { send: (cmd, m) => told.push({ cmd, ...m }) });
  const recv = new DragRecv({ link, helper, settings: { files: { edgeDrag: true, acceptFromMac: true } }, isDriven: () => true, onChange() {} });
  return { recv, link, sent, told };
}

const tree = (n) => [...Array(n)].map((_, i) => ({ rel: 'Photos/' + (i % 2 ? 'a/b/' : '') + i + '.jpg', size: i % 3 }));
const starts = {
  drag: (f, list) => f.link.emit('drag.start', { drag: 'd', items: [{ name: 'Photos', dir: true }], dirs: ['Photos'], list }),
  paste: (f, list) => f.recv.startPaste({ batch: 'b', items: [{ name: 'Photos', dir: true }], dirs: ['Photos'], list, dir: 'target' }),
};

(async () => {
  for (const [kind, start] of Object.entries(starts)) {
    const calls = {};
    for (const n of [1, 1000]) {
      const f = fixture();
      calls[n] = fsCalls(() => start(f, tree(n)));
      const c = f.recv.cur;
      assert.ok(c, kind + ' started');
      assert.deepStrictEqual(fs.readdirSync(c.dir), [], kind + ': no temp file before its file is offered');

      // The helper is still told the whole tree: folders first, then each file with where it will be.
      const { cmd, entries } = f.told[0];
      assert.strictEqual(cmd, 'dragStart');
      const files = entries.filter((e) => !e.dir);
      assert.strictEqual(files.length, n);
      files.forEach((e, i) => {
        assert.strictEqual(e.temp, path.join(c.dir, i + '.part'));
        assert.strictEqual(entries[c.files.get(e.rel).index], e);
      });

      // The link goes before the first byte: it ends as cancelled, nothing left to trip over.
      f.link.emit('closed');
      assert.strictEqual(f.recv.cur, null);
      assert.strictEqual(f.told.at(-1).cmd, 'dragCancel');
    }
    assert.deepStrictEqual(calls[1000], calls[1], kind + ': 1000 files start with the same disk calls as 1');
    assert.ok(calls[1].length <= 2, kind + ': ' + calls[1]);
  }

  // Offered files are made and filled as before, an empty one too; the one never offered isn't there.
  const f = fixture();
  starts.drag(f, [{ rel: 'x', size: 0 }, { rel: 'y', size: 3 }, { rel: 'z', size: 1 }]);
  const c = f.recv.cur;
  for (const [rel, data] of [['x', ''], ['y', 'abc']]) {
    f.link.emit('file.offer', { drop: 'drag', drag: 'd', id: rel, rel, size: data.length });
    const file = c.files.get(rel);
    const closed = new Promise((resolve) => file.out.once('close', resolve));
    if (data) f.link.emit('file.chunk', { id: rel, seq: 0, data: Buffer.from(data) });
    f.link.emit('file.end', { id: rel, sha256: crypto.createHash('sha256').update(data).digest('hex') });
    await closed;
    assert.strictEqual(file.state, 'ok');
    assert.strictEqual(fs.readFileSync(file.tmp, 'utf8'), data);
    assert.deepStrictEqual(f.told.at(-1), { cmd: 'dragFile', drag: 'd', index: file.index, state: 'ok' });
  }
  assert.deepStrictEqual(fs.readdirSync(c.dir).sort(), ['0.part', '1.part']);
  f.recv.cancel('cancelled', false);

  // A temp file that can't be made fails that file, and the helper hears it (its read ends).
  const g = fixture();
  starts.paste(g, [{ rel: 'x', size: 1 }]);
  const file = g.recv.cur.files.get('x');
  fs.rmSync(g.recv.cur.dir, { recursive: true });
  g.link.emit('file.offer', { drop: 'paste', batch: 'b', id: 'x', rel: 'x', size: 1 });
  await new Promise((resolve) => file.out.once('close', resolve));
  assert.strictEqual(file.state, 'failed');
  assert.strictEqual(g.told.at(-1).state, 'failed');
  assert.strictEqual(g.sent.at(-1).ok, false);
  g.recv.cancel('cancelled', false);

  fs.rmSync(root, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
