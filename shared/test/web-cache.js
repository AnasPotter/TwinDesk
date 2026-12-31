// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// TwinDesk Web's files on a phone (shared/web/webfiles.js): asked for at each visit but only sent when they
// changed, compressed, read once; the page itself and everything private never kept.
// Run with: node shared/test/web-cache.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');

// The work, counted (before the hub takes these).
const n = { read: 0, gzip: 0, stream: 0 };
const { readFile } = fs.promises, { gzip } = zlib, { createReadStream } = fs;
fs.promises.readFile = (...a) => { n.read++; return readFile(...a); };
zlib.gzip = (...a) => { n.gzip++; return gzip(...a); };
fs.createReadStream = (...a) => { n.stream++; return createReadStream(...a); };
zlib.gzipSync = () => assert.fail('compressing holds up the main thread');

const { WebHub } = require('../web/webhub.js');

const ROOT = path.join(__dirname, '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-webcache-'));
const web = path.join(tmp, 'page');
fs.cpSync(path.join(ROOT, 'web'), web, { recursive: true });
let version = '1.0.0';
const hub = new WebHub({
  dir: path.join(tmp, 'web'), webRoot: web, tdRoot: path.join(ROOT, 'android/app/src/main/assets/web'),
  getCfg: () => ({}), self: () => ({ id: 'pc', name: 'PC', os: 'win', version }),
});
const srv = http.createServer((q, r) => hub._http(q, r, false).catch((e) => { r.writeHead(500); r.end(e.stack); }));
const get = (url, headers = {}, method = 'GET') => new Promise((ok, no) => {
  http.request({ host: '127.0.0.1', port: srv.address().port, path: url, method, headers, agent: false }, (r) => {
    const parts = [];
    r.on('data', (c) => parts.push(c)).on('end', () => ok({ code: r.statusCode, head: r.headers, body: Buffer.concat(parts) }));
  }).on('error', no).end();
});
const gz = { 'accept-encoding': 'gzip, deflate, br' };
const onDisk = (f) => fs.readFileSync(path.join(web, f));

(async () => {
  await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });

  // ---- a first visit: text compressed, once however many ask at the same time ----
  const many = await Promise.all(Array.from({ length: 8 }, () => get('/app.js', gz)));
  for (const r of many) {
    assert.ok(r.code === 200 && r.head['content-encoding'] === 'gzip' && r.head['content-type'].startsWith('text/javascript'));
    assert.strictEqual(Number(r.head['content-length']), r.body.length);
    assert.ok(zlib.gunzipSync(r.body).equals(onDisk('app.js')), 'the same file');
  }
  assert.ok(many[0].body.length * 3 < onDisk('app.js').length, 'under a third of its size');
  assert.deepStrictEqual(n, { read: 1, gzip: 1, stream: 0 }, 'read and compressed once');

  // ---- the next: asked, and nothing sent, read or compressed ----
  const tag = many[0].head.etag;
  for (const inm of [tag, tag.slice(2), `"x", ${tag}`, '*']) {
    const r = await get('/app.js?v=1.0.0', { ...gz, 'if-none-match': inm });
    assert.ok(r.code === 304 && !r.body.length && r.head.etag === tag && r.head['cache-control'] === 'no-cache' && r.head.vary === 'Accept-Encoding', inm);
  }
  assert.strictEqual((await get('/app.js', { ...gz, 'if-none-match': '"x"' })).code, 200);
  assert.deepStrictEqual(n, { read: 1, gzip: 1, stream: 0 });

  // ---- without gzip, HEAD, a range, pictures ----
  for (const ae of [undefined, 'identity', 'br', 'gzip;q=0', 'gzip; q=0.0, br', 'x-gzip']) {
    const r = await get('/app.js', ae ? { 'accept-encoding': ae } : {});
    assert.ok(r.code === 200 && !r.head['content-encoding'] && r.head.vary === 'Accept-Encoding' && r.body.equals(onDisk('app.js')), `Accept-Encoding: ${ae}`);
  }
  for (const ae of ['gzip', 'br;q=1, GZIP;q=0.5', 'gzip;q=1.0']) assert.strictEqual((await get('/app.js', { 'accept-encoding': ae })).head['content-encoding'], 'gzip', ae);
  const hd = await get('/app.js', gz, 'HEAD');
  assert.ok(hd.code === 200 && !hd.body.length && Number(hd.head['content-length']) === many[0].body.length && hd.head.etag === tag);
  assert.strictEqual((await get('/app.js', { ...gz, 'if-none-match': tag }, 'HEAD')).code, 304);
  const part = await get('/app.js', { range: 'bytes=0-9' });
  assert.ok(part.code === 200 && part.body.equals(onDisk('app.js')), 'a range: the whole file, as before');
  const pic = await get('/icon.png', gz);
  assert.ok(!pic.head['content-encoding'] && !pic.head.vary && pic.body.equals(onDisk('icon.png')), 'a picture as it is');
  assert.strictEqual((await get('/icon.png', { 'if-none-match': pic.head.etag })).code, 304);
  assert.strictEqual((await get('/shared/deck-model.js', gz)).head['content-encoding'], 'gzip');

  // ---- the computer's app updates: the new file at once, even with the old one's size and date ----
  const was = fs.statSync(path.join(web, 'app.js')), src = onDisk('app.js').toString('latin1');
  fs.writeFileSync(path.join(web, 'app.js'), src.replace('inukaasith', 'INUKAASITH'), 'latin1');
  fs.utimesSync(path.join(web, 'app.js'), was.atime, was.mtime);
  const now = await get('/app.js', { ...gz, 'if-none-match': tag });
  assert.ok(now.code === 200 && now.head.etag !== tag && zlib.gunzipSync(now.body).equals(onDisk('app.js')));

  // ---- the page itself: never kept, and it names its files by version (Back takes those without asking) ----
  for (const url of ['/', '/index.html', '/?go=files', '/td/viewer.html', '/td/remote.html']) {
    version = '1.0.0';
    const a = await get(url, { ...gz, 'if-none-match': '*' });
    assert.ok(a.code === 200 && a.head['cache-control'] === 'no-store' && !a.head.etag && !a.head['content-encoding'], `${url} isn’t kept`);
    version = '2.0.0 "<';
    const files = [...(await get(url)).body.toString().matchAll(/<(?:script|link rel="stylesheet")[^>]*(?:src|href)="([^"]*)"/g)].map((m) => m[1]);
    assert.ok(files.length >= 3 && files.every((f) => f.endsWith('?v=2.0.0%20%22%3C')), `${url}: ${files}`);
    for (const f of files) assert.strictEqual((await get(new URL(f, `http://x${url}`).href.slice(8), gz)).code, 200, f);
    version = '';
    assert.strictEqual((await get(url)).code, 200, 'no version known');
  }
  // …which pick.js passes on to the language.
  const wrote = [];
  vm.runInNewContext(onDisk('lang/pick.js').toString(), { localStorage: { getItem: () => 'ar' }, navigator: {}, document: { currentScript: { src: 'http://x/lang/pick.js?v=2.0.0' }, write: (h) => wrote.push(h) } });
  assert.deepStrictEqual(wrote, ['<script src="/lang/ar.js?v=2.0.0"></script>']);

  // …and app.js to the parts it loads later.
  const loader = /^  const VER = .*\n  const script = .*$/m.exec(onDisk('app.js').toString().replace(/\r/g, ''));
  assert.ok(loader, 'app.js loads its parts by version');
  const added = [];
  await vm.runInNewContext(`${loader[0]}\nscript('/deck.js')`, {
    document: { currentScript: { src: 'http://x/app.js?v=2.0.0' }, head: { append: (e) => { added.push(e.src); e.onload(); } } }, el: (_, a) => a,
  });
  assert.deepStrictEqual(added, ['/deck.js?v=2.0.0']);

  // ---- a page that can't be read just then (an update replacing it) is answered, not left waiting ----
  const { readFileSync } = fs;
  fs.readFileSync = (f, ...a) => { if (String(f).endsWith('index.html')) throw new Error('EBUSY'); return readFileSync(f, ...a); };
  assert.strictEqual((await Promise.race([get('/'), new Promise((r) => { setTimeout(r, 3000, {}); })])).code, 500);
  fs.readFileSync = readFileSync;
  assert.strictEqual((await get('/')).code, 200);

  // ---- everything else stays no-store and uncompressed ----
  hub.certs = { ca: { certPem: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----' } };
  for (const url of ['/api/ping', '/api/peers', '/manifest.webmanifest?h=d%3Dsecret', '/twindesk.mobileconfig', '/twindesk.cer', '/deck-lang/fr.js', '/share-target', '/none.js', '/pp/x/y.js', '/api/f/x']) {
    const r = await get(url, { ...gz, 'if-none-match': '*' });
    assert.ok(r.code !== 304 && !r.head.etag && !r.head['content-encoding'], url);
    if (url !== '/api/f/x') assert.strictEqual(r.head['cache-control'], 'no-store', url);
  }

  // ---- what's kept in memory has a limit ----
  const { kept, MAX, sendFile } = require('../web/webfiles.js');
  const big = path.join(tmp, 'big');
  fs.mkdirSync(big);
  const sink = { writeHead() {}, end() {} };
  for (let i = 0; i < 7; i++) {
    fs.writeFileSync(path.join(big, `${i}.png`), Buffer.alloc(1 << 20, i));
    await sendFile({ method: 'GET', headers: {} }, sink, path.join(big, `${i}.png`), {});
  }
  const sum = [...kept.values()].reduce((a, x) => a + x.size, 0);
  assert.ok(sum <= MAX && kept.has(path.join(big, '6.png')) && !kept.has(path.join(big, '0.png')), 'the oldest go');
  // A file that can't be read isn't remembered as one.
  await assert.rejects(sendFile({ method: 'GET', headers: {} }, sink, big, {}));
  assert.ok(!kept.has(big));

  srv.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('web-cache: ok');
})().catch((e) => { console.error(e); process.exit(1); });
