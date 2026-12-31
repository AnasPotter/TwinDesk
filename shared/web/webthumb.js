// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Small pictures of photos for TwinDesk Web's lists (shared/web/webhub.js): the page shows them instead of
// each whole original. Made in a hidden window of its own (preload-webthumb.js): Electron's nativeImage, its
// createThumbnailFromPath on Windows too, decodes on the main thread, and a photo there holds up the shared mouse
// for 0.1 to 0.6 s.
//
// new WebThumbs({make?(bytes) → Promise<Buffer|null>} (tests)); get(file, st, gone?) → Promise<Buffer (JPEG)|null>
// null: the original is what to show (not a still photo that decodes, see-through, too big to decode, or small already).
// gone() → whether who asked has gone: with nobody left waiting, it isn't made.
'use strict';

const fs = require('fs');
const path = require('path');
const Img = require('../imgsize.js');
const IdleWindow = require('../idlewindow.js');

const SIDE = 480;
const SMALL = 60e3; // bytes: the original costs no more than a round trip
const BIG = 64e6; // bytes read into memory for one
const AT_ONCE = 2;
const LARGE = 24e6; // pixels: 4 bytes each while it's made, so one of these at a time (48 MP: 300 MB)
const KEEP = 8e6; // bytes of small pictures kept: a list drawn again asks again
const KEEP_N = 500;
const WAIT_MS = 20000;
const LOST = Symbol('lost'); // the window went (crashed, stuck, closed) while one was made: that says nothing of the photo
const SKIP = Symbol('skip'); // nobody waited for it any more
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
    this.kept = new Map(); // file, its time and size -> {p, n: bytes, lost: times, gone: who waits, until it's begun}, the longest unused first
    this.bytes = 0;
    this.queue = [];
    this.busy = 0;
    this.alone = false;
    this.large = Promise.resolve(null);
    this.win = null;
    this.waits = new Map();
    this.seq = 0;
    this.stops = 0;
  }

  get(file, st, gone = () => false) {
    if (!IdleWindow.allowed()) return Promise.resolve(null); // Linux without a tray: this window closing last would quit the app
    if (st.size <= SMALL || st.size > BIG) return Promise.resolve(null);
    const k = `${file}\n${st.mtimeMs}\n${st.size}`;
    const e = this.kept.get(k) || { n: 0, lost: 0 };
    this.kept.delete(k);
    this.kept.set(k, e);
    if (!e.p) {
      e.gone = [];
      e.p = new Promise((done) => this.queue.push({ file, e, done })).then((b) => {
        // Made when it's asked for again, but one that was lost twice may be what breaks the window.
        if (b === SKIP || (b === LOST && ++e.lost < 2)) e.p = null;
        if (b === SKIP || b === LOST) return null;
        if (b && this.kept.get(k) === e) { e.n = b.length; this.bytes += e.n; this._trim(); }
        return b;
      });
    }
    if (e.gone) e.gone.push(gone);
    const { p } = e;
    this._trim();
    this._next();
    return p;
  }

  _trim() {
    for (const [k, e] of this.kept) {
      if (this.bytes <= KEEP && this.kept.size <= KEEP_N) return;
      this.kept.delete(k);
      this.bytes -= e.n;
    }
  }

  _next() {
    while (this.busy < AT_ONCE && !this.alone && this.queue.length) {
      if (this.busy && this.queue[0].e.lost) return; // lost once: made alone, so only the one that breaks the window is given up
      const { file, e, done } = this.queue.shift();
      const left = e.gone.every((g) => g());
      e.gone = null;
      if (left) { done(SKIP); continue; }
      this.busy++;
      this.alone = !!e.lost;
      this._one(file).catch(() => null).then((b) => { this.busy--; this.alone = false; done(b); this._next(); });
    }
  }

  async _one(file) {
    const { stops } = this;
    const b = await fs.promises.readFile(file);
    const s = Img.size(b);
    if (!s || !Img.fits(b, Img.PIXELS.CLIP) || Math.max(s.w, s.h) <= SIDE || moves(b)) return null;
    const go = () => (stops === this.stops ? this.make(b) : null); // stopped meanwhile: no new window
    const out = await (s.w * s.h > LARGE ? this.large = this.large.then(go, go) : go());
    if (out === LOST) return LOST;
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
    const win = await this._window().catch(() => null);
    if (!win || win !== this.win) return LOST;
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
    w.done(out && out !== LOST ? Buffer.from(out) : out);
  }

  stop() {
    this.stops++;
    this.queue.splice(0).forEach((q) => q.done(null));
    this.kept.clear();
    this.bytes = 0;
    this._close();
  }

  _close() {
    const win = this.win;
    this.win = null;
    for (const id of [...this.waits.keys()]) this._made(id, LOST);
    clearTimeout(this.idle);
    if (win && !win.isDestroyed()) win.destroy();
  }
}

module.exports = { WebThumbs };
