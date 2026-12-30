// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// TwinDesk Web's own files (web/, the phone app's pages) for webhub.js: the browser keeps them but asks
// each time (no-cache + ETag), and gets a 304 while they're the same. Text goes compressed.
// Only for files that come with the app: never for anything private, nor a reply with a request's text in it.
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { promisify } = require('util');

const gzip = promisify(zlib.gzip), gunzip = promisify(zlib.gunzip);
const TEXT = new Set(['.js', '.css', '.json', '.svg', '.txt']);
const MAX = 4 << 20; // bytes kept: all of web/ comes to about 0.8 MB
const kept = new Map(); // file → {key, size, got: Promise<{tag, body, gz}>}

// Read and compressed once, off the main thread (the hub shares Electron's); again when it changes.
function load(file, st) {
  const key = [st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':'); // an installer may give every version the same date
  const old = kept.get(file);
  if (old && old.key === key) return old.got;
  const e = { key, size: 0 };
  // The promise is kept, not its result: a service worker asks for a file while the page still waits for it.
  e.got = (async () => {
    const raw = await fs.promises.readFile(file);
    const gz = TEXT.has(path.extname(file).toLowerCase());
    const body = gz ? await gzip(raw, { level: 9 }) : raw;
    e.size = body.length;
    let all = 0;
    for (const x of kept.values()) all += x.size;
    for (const [f, x] of kept) { if (all <= MAX) break; all -= x.size; kept.delete(f); } // the oldest first
    // Weak: the same tag for the file compressed and not.
    return { tag: `W/"${crypto.createHash('sha256').update(raw).digest('base64url').slice(0, 22)}"`, body, gz };
  })();
  kept.delete(file);
  kept.set(file, e);
  e.got.catch(() => { if (kept.get(file) === e) kept.delete(file); });
  return e.got;
}

const takesGzip = (req) => /(^|,)\s*gzip\s*(;(?!\s*q=0(\.0*)?\s*(,|$))|,|$)/i.test(req.headers['accept-encoding'] || '');
const has = (req, tag) => String(req.headers['if-none-match'] || '').split(',').some((t) => t.trim() === '*' || t.trim().replace(/^W\//, '') === tag.slice(2));

// headers: the reply's, without its caching.
async function sendFile(req, res, file, headers) {
  const f = await load(file, await fs.promises.stat(file));
  const keep = { 'Cache-Control': 'no-cache', ETag: f.tag, ...(f.gz ? { Vary: 'Accept-Encoding' } : {}) };
  if (has(req, f.tag)) { res.writeHead(304, keep); return res.end(); }
  const gz = f.gz && takesGzip(req);
  const body = f.gz && !gz ? await gunzip(f.body) : f.body;
  res.writeHead(200, { ...headers, ...keep, ...(gz ? { 'Content-Encoding': 'gzip' } : {}), 'Content-Length': body.length });
  return res.end(req.method === 'HEAD' ? undefined : body);
}

// A page itself is always sent whole (no-store), with the version on its scripts and styles: Back, and a tab
// the phone had put away, take those from the browser's cache without asking, so an updated page would run old ones.
const stamp = (html, version) => html.replace(/((?:src|href)="[\w/.-]+\.(?:js|css))"/g, (_, a) => `${a}?v=${encodeURIComponent(version || '')}"`);

module.exports = { sendFile, stamp, kept, MAX };
