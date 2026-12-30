// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Small pictures of photos for TwinDesk Web's lists (shared/web/webhub.js): the page shows them instead of
// each whole original. Made in a hidden window of its own (preload-webthumb.js): Electron's nativeImage, its
// createThumbnailFromPath on Windows too, decodes on the main thread, and a photo there holds up the shared mouse
// for 0.1 to 0.6 s.
//
// new WebThumbs({make?(bytes) → Promise<Buffer|null>} (tests)); get(file, st) → Promise<Buffer (JPEG)|null>
// null: the original is what to show (not a still photo that decodes, see-through, too big to decode, or small already).
'use strict';

const fs = require('fs');
const path = require('path');
const Img = require('../imgsize.js');

const SIDE = 480;
const SMALL = 60e3; // bytes: the original costs no more than a round trip
const BIG = 64e6; // bytes read into memory for one
const AT_ONCE = 2;
const LARGE = 24e6; // pixels: 4 bytes each while it's made, so one of these at a time (48 MP: 300 MB)
const KEEP = 8e6; // bytes of small pictures kept: a list drawn again asks again
const KEEP_N = 500;
const WAIT_MS = 20000;
const IDLE_MS = 60000; // then the window goes (it holds a renderer process); opening it again takes about as long as 3 photos

// It moves in the list today, and one picture wouldn't: GIF, animated WebP, animated PNG (acTL comes before its picture).
function moves(b) {
  if (b.toString('latin1', 0, 4) === 'GIF8') return true;
  if (b.toString('latin1', 8, 16) === 'WEBPVP8X') return !!(b[20] & 2);
  if (b[0] !== 0x89) return false;
  const i = b.indexOf('acTL');
  return i > 0 && i < b.indexOf('IDAT');
}

class WebThumbs {
  constructor({ make } = {}) {
    this.make = make || ((b) => this._make(b));
    this.kept = new Map(); // file, its time and size -> {p, n: bytes}, the longest unused first
    this.bytes = 0;
    this.queue = [];
    this.busy = 0;
    this.large = Promise.resolve(null);
    this.win = null;
    this.waits = new Map();
    this.seq = 0;
  }

  get(file, st) {
    if (st.size <= SMALL || st.size > BIG) return Promise.resolve(null);
    const k = `${file}\n${st.mtimeMs}\n${st.size}`;
    let e = this.kept.get(k);
    if (e) this.kept.delete(k);
    else {
      e = { n: 0 };
      e.p = new Promise((done) => this.queue.push({ file, done })).then((b) => {
        if (b && this.kept.get(k) === e) { e.n = b.length; this.bytes += e.n; this._trim(); }
        return b;
      });
    }
    this.kept.set(k, e);
    this._trim();
    this._next();
    return e.p;
  }

  _trim() {
    for (const [k, e] of this.kept) {
      if (this.bytes <= KEEP && this.kept.size <= KEEP_N) return;
      this.kept.delete(k);
      this.bytes -= e.n;
    }
  }

  _next() {
    while (this.busy < AT_ONCE && this.queue.length) {
      const { file, done } = this.queue.shift();
      this.busy++;
      this._one(file).catch(() => null).then((b) => { this.busy--; done(b); this._next(); });
    }
  }

  async _one(file) {
    const b = await fs.promises.readFile(file);
    const s = Img.size(b);
    if (!s || !Img.fits(b, Img.PIXELS.CLIP) || Math.max(s.w, s.h) <= SIDE || moves(b)) return null;
    const go = () => this.make(b);
    const out = await (s.w * s.h > LARGE ? this.large = this.large.then(go, go) : go());
    return out && out.length < b.length ? out : null;
  }

  // ---- the window ----
  async _window() {
    if (!this.win) {
      const { BrowserWindow } = require('electron');
      const win = this.win = new BrowserWindow({
        show: false, width: 100, height: 100,
        webPreferences: { preload: path.join(__dirname, 'preload-webthumb.js'), partition: 'twindesk-webthumb', backgroundThrottling: false, sandbox: true, contextIsolation: true },
      });
      const gone = () => { if (this.win === win) this._close(); };
      win.on('closed', gone);
      win.webContents.on('render-process-gone', gone);
      win.webContents.ipc.on('webthumb', (_e, id, out) => this._made(id, out));
      this.ready = win.loadURL('about:blank');
    }
    const win = this.win;
    try { await this.ready; } catch (e) { if (this.win === win) this._close(); throw e; }
    return win;
  }

  async _make(b) {
    clearTimeout(this.idle);
    const win = await this._window();
    if (win !== this.win) return null;
    const id = ++this.seq;
    return new Promise((done) => {
      this.waits.set(id, { done, t: setTimeout(() => this._close(), WAIT_MS) }); // stuck: a new window for the next
      win.webContents.send('webthumb', id, b, SIDE);
    });
  }

  _made(id, out) {
    const w = this.waits.get(id);
    if (!w) return;
    this.waits.delete(id);
    clearTimeout(w.t);
    if (!this.waits.size) this.idle = setTimeout(() => this._close(), IDLE_MS);
    w.done(out ? Buffer.from(out) : null);
  }

  stop() {
    this.queue.splice(0).forEach((q) => q.done(null));
    this.kept.clear();
    this.bytes = 0;
    this._close();
  }

  _close() {
    const win = this.win;
    this.win = null;
    for (const id of [...this.waits.keys()]) this._made(id, null);
    clearTimeout(this.idle);
    if (win && !win.isDestroyed()) win.destroy();
  }
}

module.exports = { WebThumbs };
