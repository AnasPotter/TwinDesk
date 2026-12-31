// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// A paired computer's known addresses, dialled together (link.js of every platform). One that's gone
// answers nothing, and waiting out its handshake (5 s) before the next made each dead address cost 5 s.
// Now the next one starts STAGGER_MS after the last, or at once when that one fails; the first that
// opens with the paired certificate wins and the others are closed before anything is sent on them.
// The first address keeps its head start, so the preferred one still wins while it's alive.
// While it runs the race stands in for the link's socket (link.ws): terminate() ends it, silently.
'use strict';

const STAGGER_MS = 300;

class DialRace {
  // targets: [{address, port}], best first. on:
  //   dial(target) -> its WebSocket; pinned(ws) -> it shows the paired certificate;
  //   gone(target, error, wrong): this one is out (wrong: something else answered there);
  //   won(ws, target); lost(): all of them are out.
  constructor(targets, on) {
    this.readyState = 0; // connecting, as a WebSocket's
    this.bufferedAmount = 0;
    this.queue = targets.slice();
    this.on = on;
    this.live = new Set();
    this.timer = null;
    this.over = false;
  }

  start() {
    this._next();
  }

  terminate() {
    this._end(null);
  }

  close() {
    this._end(null);
  }

  _end(winner) {
    this.over = true;
    clearTimeout(this.timer);
    const rest = [...this.live].filter((ws) => ws !== winner);
    this.live.clear(); // first: what they still say no longer counts
    for (const ws of rest) ws.terminate();
  }

  _next() {
    clearTimeout(this.timer);
    if (this.over) return;
    if (!this.queue.length) {
      if (this.live.size) return;
      this.over = true;
      return this.on.lost();
    }
    const target = this.queue.shift();
    let ws;
    try { ws = this.on.dial(target); } catch (e) { return this._gone(target, e.message, false); } // not an address
    let error = '';
    this.live.add(ws);
    ws.on('error', (e) => { error = e.code || e.message; });
    ws.on('open', () => {
      if (!this.live.has(ws)) return;
      if (this.on.pinned(ws)) {
        this._end(ws);
        return this.on.won(ws, target);
      }
      this.live.delete(ws);
      ws.terminate();
      this._gone(target, '', true);
    });
    ws.on('close', () => { if (this.live.delete(ws)) this._gone(target, error, false); });
    if (this.queue.length) this.timer = setTimeout(() => this._next(), STAGGER_MS);
  }

  _gone(target, error, wrong) {
    this.on.gone(target, error, wrong);
    this._next();
  }
}

module.exports = { DialRace, STAGGER_MS };
