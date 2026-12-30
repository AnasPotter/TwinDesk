// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// shared/foldershare.js: listing a big folder doesn't ask for the real path of every file, a few are
// looked at together, and still nothing a link leads to outside the folder is listed: links and
// junctions, one put in place of a file or of the listed folder while it's being listed, a shared
// folder that is itself a link. Counts work, not time.
// Run: node shared/test/foldershare-list.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { FolderShare } = require('../foldershare.js');

const WIN = process.platform === 'win32';
const real = { ...fs.promises };
for (const k of ['readdir', 'realpath', 'lstat', 'stat', 'readlink']) real[k] = fs.promises[k];

(async () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'td-fslist-')));
  const mine = path.join(base, 'Mine');
  const out = path.join(base, 'Outside');
  fs.mkdirSync(mine);
  fs.mkdirSync(out);
  const app = { hub: { shareServe: true, shareFolder: mine }, drive: { folders: [] } };
  const hub = { settings: app.hub, getSettings: () => app, phone: { deviceId: 'PHONE', address: '1.2.3.4' }, server: { sendToClient() {} }, save() {} };
  const fsh = new FolderShare(hub, { mounter: {}, defaultFolder: mine, tls: () => null });
  const ask = (method, what, p, more = '') => new Promise((resolve, reject) => {
    const req = Readable.from([]);
    Object.assign(req, { method, url: `/${fsh.token}/${what}?p=${encodeURIComponent(p)}${more}`, headers: {}, socket: { remoteAddress: '1.2.3.4' } });
    const res = { writeHead(code) { this.code = code; }, end(b) { resolve({ code: this.code, items: b ? JSON.parse(b).items : null }); }, on() {}, destroy() {} };
    fsh._handle(req, res).catch(reject);
  });
  const list = (p) => ask('GET', 'list', p);
  // One file at a time, all by its real path: what the list has to be.
  const expected = (dir) => fs.readdirSync(dir).filter((n) => !/^(\.DS_Store|\._.*|desktop\.ini|thumbs\.db)$/i.test(n)).flatMap((n) => {
    try {
      const r = fs.realpathSync.native(path.join(dir, n));
      if (!r.startsWith(mine + path.sep)) return [];
      const st = fs.statSync(r);
      return st.isDirectory() || st.isFile() ? [{ name: n, dir: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, mtime: Math.floor(st.mtimeMs) }] : [];
    } catch { return []; }
  });
  const link = (to, at) => fs.symlinkSync(to, at, 'junction'); // a junction on Windows (no rights needed), a link elsewhere
  const names = (r) => r.items.map((x) => x.name).sort();

  // ---- plain files: how much is asked ----
  const N = 300;
  const big = path.join(mine, 'Big');
  fs.mkdirSync(big);
  for (let i = 0; i < N; i++) fs.writeFileSync(path.join(big, `f${i}.txt`), 'x'.repeat(i % 7));
  const calls = {};
  let now = 0, most = 0;
  let wait = 0;
  for (const k of ['realpath', 'lstat', 'stat', 'readlink']) {
    fs.promises[k] = async (...a) => {
      calls[k] = (calls[k] || 0) + 1;
      most = Math.max(most, ++now);
      try {
        if (wait) await new Promise((r) => setTimeout(r, wait));
        return await real[k](...a);
      } finally { now--; }
    };
  }
  const got = await list('Big');
  const asked = { ...calls };
  const quick = most;
  wait = 5; // a slow disk
  most = 0;
  assert.deepStrictEqual((await list('Big')).items, got.items);
  for (const k of Object.keys(calls)) fs.promises[k] = real[k];
  assert.deepStrictEqual(got.items, expected(big), 'the same list, in the same order');
  assert.ok(asked.realpath <= 10, `the real path only of the folder now and then, not of each file: ${asked.realpath} for ${N}`);
  assert.ok(!asked.stat, 'no file is looked at twice');
  assert.strictEqual(asked.lstat, N);
  assert.ok(quick > 1 && quick <= 16, `several at once, not all: ${quick}`);
  assert.ok(most > 1 && most < 4, `a slow disk: one of Node's four disk threads stays free: ${most}`);

  // ---- links ----
  fs.writeFileSync(path.join(out, 'secret.txt'), 'secret');
  fs.mkdirSync(path.join(out, 'Deep'));
  fs.mkdirSync(path.join(mine, 'Sub'));
  fs.writeFileSync(path.join(mine, 'a.txt'), 'abc');
  fs.writeFileSync(path.join(mine, '._a.txt'), 'hidden');
  fs.writeFileSync(path.join(mine, 'Thumbs.db'), 'hidden');
  link(path.join(mine, 'Sub'), path.join(mine, 'in'));
  link(out, path.join(mine, 'out'));
  link(path.join(mine, 'out'), path.join(mine, 'nested')); // a link to a link out
  link(path.join(mine, 'in'), path.join(mine, 'nested-in'));
  link(path.join(base, 'nowhere'), path.join(mine, 'dead'));
  if (!WIN) { // links to files need rights on Windows
    fs.symlinkSync(path.join(mine, 'a.txt'), path.join(mine, 'a-link.txt'));
    fs.symlinkSync(path.join(out, 'secret.txt'), path.join(mine, 'secret-link.txt'));
    fs.symlinkSync('loop', path.join(mine, 'loop'));
  }
  const top = ['Big', 'Sub', 'a.txt', 'in', 'nested-in', ...(WIN ? [] : ['a-link.txt'])].sort();
  let r = await list('');
  assert.deepStrictEqual(names(r), top);
  assert.deepStrictEqual(r.items, expected(mine));
  assert.strictEqual((await list('out')).code, 400);
  assert.strictEqual((await list('nowhere')).code, 404);

  // The shared folder itself a link.
  link(mine, path.join(base, 'Root'));
  app.hub.shareFolder = path.join(base, 'Root');
  assert.deepStrictEqual((await list('')).items, expected(mine));
  app.hub.shareFolder = mine;

  // Windows: a file this user may not open has no real path, and never was listed.
  if (WIN) {
    const icacls = (...a) => require('child_process').execFileSync('icacls', [path.join(mine, 'locked.txt'), ...a]);
    fs.writeFileSync(path.join(mine, 'locked.txt'), 'x');
    icacls('/inheritance:r', '/grant', '*S-1-5-18:F');
    assert.deepStrictEqual(names(await list('')), top, 'not listed');
    icacls('/reset');
    fs.rmSync(path.join(mine, 'locked.txt'));
  }

  // ---- changes while it's listed ----
  const during = async (p, change) => {
    fs.promises.readdir = async (...a) => { const v = await real.readdir(...a); change(); return v; };
    try { return await list(p); } finally { fs.promises.readdir = real.readdir; }
  };
  const race = path.join(mine, 'Race');
  fs.mkdirSync(race);
  for (const n of ['1.txt', '2.txt', '3.txt']) fs.writeFileSync(path.join(race, n), n);
  fs.mkdirSync(path.join(race, 'Folder'));
  r = await during('Race', () => {
    fs.rmSync(path.join(race, '1.txt')); // gone
    fs.rmSync(path.join(race, '2.txt')); // a link out in its place
    link(out, path.join(race, '2.txt'));
    fs.rmdirSync(path.join(race, 'Folder'));
    link(out, path.join(race, 'Folder'));
  });
  assert.strictEqual(r.code, 200);
  assert.deepStrictEqual(names(r), ['3.txt'], 'a file gone or now a link out: only that one is left out');

  // The listed folder itself, with files of the same names outside.
  const swap = path.join(mine, 'Swap');
  const twin = path.join(out, 'Swap');
  for (const d of [swap, twin]) {
    fs.mkdirSync(d);
    for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(d, `${i}.txt`), d);
  }
  r = await during('Swap', () => {
    fs.renameSync(swap, path.join(mine, 'Moved'));
    link(twin, swap);
  });
  assert.deepStrictEqual(r.items, [], 'nothing of the folder outside');
  assert.deepStrictEqual((await list('Moved')).items.length, 100);

  // The phone swaps them itself, by renaming a link out that is in the share, and puts them back before
  // the folder is looked at again: names that are only outside stay there.
  const own = path.join(mine, 'Own');
  const secret = path.join(out, 'Secret');
  for (const d of [own, secret]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(own, 'mine.txt'), '1');
  fs.writeFileSync(path.join(secret, 'private.txt'), '1');
  link(secret, path.join(mine, 'Way'));
  let busy = 0; // a rename's own look at the paths
  const rename = async (p, name) => { busy++; try { assert.strictEqual((await ask('POST', 'rename', p, `&name=${name}`)).code, 200, `${p} to ${name}`); } finally { busy--; } };
  let there = false;
  let back = false;
  const asks = { readdir: fs.promises.readdir, realpath: fs.promises.realpath };
  fs.promises.readdir = async (...a) => {
    if (a[0] === own && !there) { there = true; await rename('Own', 'Hold'); await rename('Way', 'Own'); }
    return asks.readdir(...a);
  };
  fs.promises.realpath = async (...a) => {
    if (a[0] === own && there && !back && !busy) { back = true; await rename('Own', 'Way'); await rename('Hold', 'Own'); }
    return asks.realpath(...a);
  };
  r = await list('Own');
  Object.assign(fs.promises, asks);
  assert.ok(there, 'swapped');
  assert.ok(!names(r).includes('private.txt'), 'the phone’s own renames: nothing of the folder outside');
  await fs.promises.access(path.join(back ? own : path.join(mine, 'Hold'), 'mine.txt'));

  // Each rename of the phone's is counted: a third way to move something would open this again.
  const code = fs.readFileSync(path.join(__dirname, '../foldershare.js'), 'utf8');
  assert.strictEqual(code.match(/\brename\w*\(/g).length, 1, 'only move() renames');

  fsh.stop();
  fs.rmSync(base, { recursive: true, force: true });
  console.log('foldershare-list: ok');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
