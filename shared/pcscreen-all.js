// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Every real screen of this computer on one viewer ("all" in screen.policy, Windows and Linux one-to-one;
// shared/screen-ch.js). Stream 0 is the PcScreen there always was; while its viewer asks for all screens
// (screen.policy {accept, multi, all}) and it mirrors a real monitor, each other real monitor is mirrored
// by a PcScreen of its own on ch 1…MAX. Each extra stream has its own PcScreen, sender and WebRTC session
// (session numbers far from stream 0's), tagged with its ch by screen-ch.js on the same link.
// A viewer that never says all (an older app, a desktop Monitor 2) sees exactly what it saw before.
'use strict';

const { channel, MAX } = require('./screen-ch.js');

class PcScreenAll {
  // opts: link (raw peer link), primary (PcScreen on channel(link, 0)), make(link, ch) -> PcScreen on that
  //   channel link (its sender takes its own session numbers), displays() -> this computer's real displays
  //   [{ id, x, y, primary }] (virtual ones left out), onChange()
  constructor({ link, primary, make, displays, onChange = () => {} }) {
    Object.assign(this, { link, primary, make, displays, onChange });
    this.extras = new Map(); // ch -> PcScreen
    this.busy = false;
    this.again = false;
    const prev = primary.onChange;
    primary.onChange = () => {
      if (typeof prev === 'function') prev();
      this.sync();
    };
    this.sync();
  }

  // The extra monitors this computer has now, in screen order: every real display but the one stream 0
  // mirrors, at most MAX. Empty unless stream 0's viewer said all (and multi) while mirroring.
  desired() {
    const p = this.primary;
    const mac = (p && p.mac) || {};
    if (!(mac.accept && mac.multi && mac.all && p.mode === 'mirror')) return [];
    if (!this.link || !this.link.status || this.link.status.state !== 'connected') return [];
    const all = (this.displays() || []).filter((d) => d && d.id != null).slice();
    if (all.length < 2) return [];
    all.sort((a, b) => (Number(a.x) - Number(b.x)) || (Number(a.y) - Number(b.y)) || String(a.id).localeCompare(String(b.id)));
    const want = String(p.monitorId || (p.cfg && p.cfg.monitor) || '');
    const main = (want && all.find((d) => String(d.id) === want)) || all.find((d) => d.primary) || all[0];
    return all.filter((d) => d !== main).slice(0, MAX).map((d) => String(d.id));
  }

  // After a policy, mode or display change.
  sync() {
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    (async () => {
      do {
        this.again = false;
        try { await this._apply(); } catch (e) { console.error('[screen-all]', e.message); }
      } while (this.again);
    })().finally(() => {
      this.busy = false;
      if (this.again) this.sync();
    });
  }

  async _apply() {
    const want = this.desired();
    for (let ch = 1; ch <= MAX; ch++) {
      const id = want[ch - 1];
      let pc = this.extras.get(ch);
      if (!id) {
        if (pc && pc.mode !== 'off') {
          await pc.setMode('off');
          if (typeof pc.sendState === 'function') pc.sendState();
          this.onChange();
        }
        continue;
      }
      if (!pc) {
        pc = this.make(channel(this.link, ch), ch);
        this.extras.set(ch, pc);
        pc.monitorId = id;
        pc.stateKey = '';
        if (typeof pc.welcome === 'function') pc.welcome();
        await pc.setMode('mirror');
        if (typeof pc.sendState === 'function') pc.sendState();
        this.onChange();
      } else if (String(pc.monitorId || '') !== id) {
        pc.monitorId = id;
        pc.stateKey = '';
        if (typeof pc.apply === 'function') await pc.apply();
        else await pc.setMode('mirror');
        if (typeof pc.sendState === 'function') pc.sendState();
        this.onChange();
      } else if (pc.mode !== 'mirror') {
        await pc.setMode('mirror');
        if (typeof pc.sendState === 'function') pc.sendState();
        this.onChange();
      } else if (typeof pc.sendState === 'function') {
        pc.sendState(); // unchanged state is not sent again; a moved monitor updates its display
      }
    }
  }

  // A setting changed (quality, resolution, frame rate, capture, Playback): the other monitors too.
  apply() {
    return Promise.all([...this.extras.values()].map((pc) => pc.apply()));
  }

  // Receive input switched off: what is held down on them is let go.
  applyInput() {
    for (const pc of this.extras.values()) pc.applyInput();
  }

  // The other monitors being sent now, for the Share screen page.
  view() {
    return [...this.extras].filter(([, pc]) => pc.mode !== 'off')
      .map(([ch, pc]) => ({ ch, monitor: String(pc.monitorId || ''), status: pc.status.status, error: pc.status.error, stats: pc.stats || null }));
  }

  shutdown() {
    for (const pc of this.extras.values()) {
      try { if (typeof pc.shutdown === 'function') pc.shutdown(); } catch (_) { /* quitting */ }
    }
  }
}

module.exports = { PcScreenAll };
