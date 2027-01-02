// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// The Mac's screen on the phone (like windows/monitor.js): answers the Mac's WebRTC offer and
// plays the picture (and its sound), and sends input back as in.* (normalized 0–1):
//   touch   touchpad (opts.touch 'pad', the default): slide = move the pointer ·
//           tap = left click ("Tap to click", on unless switched off) · hold = right click ·
//           Android phone: two fingers scroll, pinch zooms, three fingers pan the view ·
//           while zoomed, hold then slide to drag (release after a hold to right-click)
//           direct ('direct'): tap = click · hold = right click · drag = drag
//           (the Mac's pointer follows the finger, so it is a touch screen for the Mac)
//   mouse   and a hardware keyboard work as on a computer
//   stylus  a pen on the computer: where it points, with its pressure, tilt, eraser and side button
//           (opts.pen; off: a mouse). A stroke's samples go each in its own in.mm, paced as the pen
//           made them (Fast writing, opts.penFast: once per pointer event, in.mm `pts`), and the
//           stroke is drawn here at once (the ink preview, opts.ink) until the picture
//           shows the computer's own ink
//   soft keyboard: what is typed goes as keys (the app's Keyboard button shows it)
//   several screens: the computer's other monitors come as extra streams (ch 1…3, shared/screen-ch.js),
//           each with its own <video>. Focus view: the screen the pointer is on is large and the next one
//           peeks in from the edge (tap or drag it, or push the pointer past the edge, and it slides in);
//           All: every screen at once, stacked in portrait, side by side in landscape
// The app talks to it through window.TD (send, ready, …) and window.tdRecv(message).
// Written for WebView 72 and later (no ?., ??, Array.at): TwinDesk TV runs it on TVs whose WebView is old (android-tv/).
'use strict';

(() => {
  const video = document.getElementById('video');
  const audio = document.getElementById('audio');
  const overlay = document.getElementById('overlay');
  const pointerCue = document.getElementById('pointer-cue');
  const kbd = document.getElementById('kbd');
  let keysBar = null, keysBottom = 0; // made when first wanted, as is the on-screen mouse
  let mouse = null, mouseTip = null;
  const keysDown = new Map(); // the keys bar's modifiers that are down -> 'once' or 'stays'
  let autoKeyboard = false; // opts.autoKeyboard: the soft keyboard comes up for a text field there
  let asked = 0;
  let repeating = false; // a key of the bar is held: its modifiers stay for all of it
  let mouseOn = false; // opts.mouse
  let mac = false; // opts.mac: a Mac's names on the keys
  document.addEventListener('visibilitychange', () => { if (document.hidden) hidePointerCue(); });
  window.addEventListener('blur', hidePointerCue);
  window.addEventListener('resize', hidePointerCue);
  video.addEventListener('resize', hidePointerCue);
  for (const event of ['waiting', 'stalled', 'emptied', 'ended']) video.addEventListener(event, hidePointerCue);
  // The app's language (I18n.kt through TD.tr): {name} parts filled from vars, English without the app.
  const TD = window.TD;
  const lang = typeof TD.lang === 'function' ? TD.lang() : 'en';
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'he' || lang === 'ar' || lang === 'fa' ? 'rtl' : 'ltr';
  const t = (text, vars = {}) => (typeof TD.tr === 'function' ? TD.tr(text, JSON.stringify(vars))
    : text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)));
  const send = (m) => {
    if (m.t === 'in.kd' && keysDown.size) m.mods = (m.mods || 0) | barMods();
    TD.send(JSON.stringify(m));
    if (m.t === 'in.mu' && !m.pen) clicked(m);
    else if (m.t === 'in.ku' && !MODS[m.code] && !repeating) usedMods();
  };
  // in.mm straight to the socket (WebHost's TD.move; TD.moveCh for an extra screen ch): no object or JSON per pointer event.
  const sendMove = (ch, x, y) => {
    if (!ch && typeof TD.move === 'function') TD.move(2, x, y, false);
    else if (ch && typeof TD.moveCh === 'function') TD.moveCh(2, x, y, false, ch);
    else send(ch ? { t: 'in.mm', x, y, ch } : { t: 'in.mm', x, y });
  };
  const sendAt = (ch, x, y) => {
    sendMove(ch, x, y);
    if (mouseOn) { const c = cursorOf(ch); c.x = x; c.y = y; placeMouse(); } // the on-screen mouse goes along
  };
  // A message to one screen of the computer: ch 0 is the shared screen there always was, an extra
  // monitor (shared/screen-ch.js) is ch 1…3 and carries ch on every message it sends.
  const sendOn = (ch, m) => send(ch ? { ...m, ch } : m);
  const chOf = (m) => (m && Number.isInteger(m.ch) && m.ch > 0 && m.ch <= 3 ? m.ch : 0);
  const B = { LEFT: 0, RIGHT: 1, MIDDLE: 2 };

  let pc = null;
  let session = null;
  let pending = null;
  let viewerGeneration = 0;
  let videoOwner = null;
  let frameProbe = 0;
  let name = t('the computer'); // the one we're connected to (opts)
  let streamAudio = false;
  let sound = true;
  let pacing = 'fast';
  let touchMode = 'pad'; // 'pad' | 'direct' (opts.touch)
  let speed = 1; // the touchpad's pointer speed (opts.speed)
  let tapClick = true; // a quick tap left-clicks (opts.tap)
  let penOn = true; // a stylus is a pen (opts.pen); off: a mouse
  let penFast = false; // Fast writing (opts.penFast): a stroke's samples in one in.mm (pts); off: each its own, paced
  let realTouch = false; // the computer injects real touch (screen.state touch): Direct sends in.tc
  let zoom = 1, panX = 0, panY = 0;
  let touchpadZoom = false; // opts.touchpadZoom, available in the phone viewer
  let viewGestures = false;
  let detail = null;
  let detailTimer = null;
  let detailRevision = 0;
  let detailHeight = 0;
  // Extra monitors of the computer (shared/screen-ch.js), each its own stream and <video>. With any extra
  // shown the viewer lays the screens out along the phone's long side (layoutPanes).
  const extras = new Map(); // ch -> { ch, state, info, pc, session, pending, stream, video }
  let mainState = null; // stream 0's screen.state (its display, for the order of the screens)
  const extraUi = { bar: null, labels: new Map() };
  let activeCh = 0; // the screen the touchpad/pointer drives now
  let viewMode = 'focus'; // 'focus': activeCh large, its neighbours peeking in · 'both': every screen at once
  let viewTold = false; // opts.view was taken
  let paneBoxes = new Map(); // ch -> { x, y, w, h }: where each screen is drawn now
  const paneAt = new Map(); // ch -> { x, y, w, h, s, o }: the pane's place, scale and opacity as last set
  const paneEls = new Map(); // ch -> wrapper div (clips a zoomed screen to its pane) while extras are shown
  // Pinch/pan state of each screen while extras are shown; with one screen the legacy zoom/panX/panY
  // globals stay in charge (viewOf returns an object reading and writing them).
  const views = new Map(); // ch -> { zoom, panX, panY }
  const legacyView = {
    get zoom() { return zoom; }, set zoom(v) { zoom = v; },
    get panX() { return panX; }, set panX(v) { panX = v; },
    get panY() { return panY; }, set panY(v) { panY = v; },
  };
  function viewOf(ch) {
    if (!extras.size) return ch === 0 || ch === undefined ? legacyView : { zoom: 1, panX: 0, panY: 0 };
    let v = views.get(ch);
    if (!v) { v = { zoom: 1, panX: 0, panY: 0 }; views.set(ch, v); }
    return v;
  }
  const clamp01 = (v) => Math.min(1, Math.max(0, v));
  const supportsViewGestures = () => !!detail || (touchpadZoom && touchMode === 'pad');

  // TdStream (TdPicture.kt): the app draws the pictures itself, under this page, and all the rest here stays: touch, pen, zoom,
  // what's said over them. Where it does, <video> and its connection only say what the app tells of the picture. Each screen of
  // the computer has its own, and goes this way or through WebRTC by itself.
  const unders = new Map(); // ch -> {w, h, stats}
  const px = (v) => v * (window.devicePixelRatio || 1); // the app counts the screen's own pixels
  const placeUnder = (ch, st) => {
    if (!unders.has(ch)) return;
    if (ch) TD.placeCh(ch, px(st.panX), px(st.panY), st.zoom); else TD.place(px(st.panX), px(st.panY), st.zoom);
  };
  function seenUnder(v, ch) {
    if (typeof TD.place !== 'function') return;
    const own = (name) => Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, name) || Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, name);
    const say = (name, what) => { const d = own(name); Object.defineProperty(v, name, { get: () => (unders.has(ch) ? what(unders.get(ch)) : d.get.call(v)), set: (x) => { if (d.set) d.set.call(v, x); } }); };
    say('videoWidth', (u) => u.w);
    say('videoHeight', (u) => u.h);
    say('srcObject', (u) => u.stream);
    say('paused', (u) => !u.w);
    say('readyState', (u) => (u.w ? 4 : 0));
    const next = v.requestVideoFrameCallback;
    v.requestVideoFrameCallback = (fn) => {
      const u = unders.get(ch);
      return u ? setTimeout(() => { if (unders.get(ch) === u && u.w) fn(); }, 0) : next ? next.call(v, fn) : requestAnimationFrame(fn);
    };
  }
  seenUnder(video, 0);
  const underNow = () => document.documentElement.classList.toggle('under', [...unders.values()].some((u) => u.w)); // the page is see-through

  // The picture of screen ch comes this way: what stands for its connection.
  function takeUnder(ch) {
    const mine = { w: 0, h: 0, stats: new Map(), stream: {} };
    unders.set(ch, mine);
    return [mine, {
      connectionState: 'connected',
      getStats: async () => mine.stats,
      getReceivers: () => [],
      close() {
        if (unders.get(ch) !== mine) return;
        unders.delete(ch);
        const v = videoOf(ch);
        if (v) v.classList.remove('under');
        underNow();
      },
    }];
  }

  function onUnder(msg) {
    if (viewGestures) cancelInput();
    closePc();
    const [mine, line] = takeUnder(0);
    pc = line;
    session = msg.session;
    streamAudio = msg.audio === true;
    applyAudio();
    viewGestures = supportsViewGestures();
    viewerGeneration = msg.viewerGeneration || 0;
    videoOwner = { pc, stream: mine.stream, generation: viewerGeneration, session };
    setOverlay(t('Connecting to {name}…', { name }));
  }

  // Another monitor of the computer, the same way.
  function onExtraUnder(ch, msg) {
    const ex = ensureExtra(ch);
    if (ex.pc) { try { ex.pc.close(); } catch (_) {} }
    ex.pc = takeUnder(ch)[1];
    ex.session = msg.session;
    ex.pending = ex.stream = null;
  }

  function underSize(ch, msg) {
    const u = unders.get(ch), v = videoOf(ch);
    const first = !u.w;
    u.w = msg.w;
    u.h = msg.h;
    v.classList.add('under');
    underNow();
    v.dispatchEvent(new Event(first ? 'playing' : 'resize'));
  }

  function cancelDetail() {
    clearTimeout(detailTimer);
    detailTimer = null;
    detailRevision++;
  }

  function readDetail(raw) {
    if (!raw || !Number.isInteger(raw.baseline) || raw.baseline < 1 ||
        !Number.isFinite(raw.fps) || raw.fps < 1 || raw.fps > 120 || !Array.isArray(raw.sizes)) return null;
    const sizes = raw.sizes.slice(0, 8).filter(size => size && Number.isInteger(size.width) &&
      Number.isInteger(size.height) && size.width > 0 && size.width <= 4096 &&
      size.height > raw.baseline && size.height <= 2160);
    if (!sizes.length) return null;
    return { baseline: raw.baseline, fps: raw.fps, sizes: sizes.sort((a, b) => a.height - b.height) };
  }

  function scheduleDetail() {
    cancelDetail();
    const owner = videoOwner, revision = detailRevision;
    if (!detail || !viewGestures || typeof TD.detail !== 'function' ||
        typeof TD.canDecodeVideo !== 'function' || !(owner && owner.playing) ||
        (viewOf(0).zoom <= 1 && detailHeight === 0)) return;
    const current = () => revision === detailRevision && owner === videoOwner &&
      owner.pc === pc && owner.playing && !document.hidden &&
      pc.connectionState === 'connected' && !touches.size;
    detailTimer = setTimeout(async () => {
      detailTimer = null;
      if (!current()) return;
      let height = 0;
      const r = fitRect(0);
      if (!r) return;
      const z = viewOf(0).zoom;
      const need = r.h * z * (window.devicePixelRatio || 1) / 1.04;
      if (z > 1 && need > detail.baseline) {
        if (!(owner.detailSizes && owner.detailSizes.length)) {
          let codec;
          try {
            const stats = await owner.pc.getStats();
            const inbound = [...stats.values()].find(stat =>
              stat.type === 'inbound-rtp' && (stat.kind === 'video' || stat.mediaType === 'video'));
            const c = inbound && stats.get(inbound.codecId);
            codec = c && c.mimeType;
          } catch { return; }
          if (!current() || typeof codec !== 'string') return;
          owner.detailSizes = detail.sizes.filter(size =>
            TD.canDecodeVideo(codec, size.width, size.height, detail.fps));
        }
        const supported = owner.detailSizes;
        const fit = supported.find(size => size.height >= need) || supported[supported.length - 1];
        height = (fit && fit.height) || 0;
      }
      if (!current() || height === detailHeight) return;
      detailHeight = height;
      TD.detail(owner.generation, owner.session, height);
    }, 400);
  }

  function videoOf(ch) { return ch === 0 ? video : (extras.get(ch) || {}).video || null; }
  function boxOf(ch) {
    if (extras.size) return paneBoxes.get(ch) || null;
    return ch === 0 ? { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight } : null;
  }
  function fitRect(ch = 0) {
    const v = videoOf(ch);
    const b = boxOf(ch);
    if (!v || !b) return null;
    const vw = v.videoWidth, vh = v.videoHeight;
    if (!vw || !vh || b.w <= 0 || b.h <= 0) return null;
    const k = Math.min(b.w / vw, b.h / vh);
    return { x: b.x + (b.w - vw * k) / 2, y: b.y + (b.h - vh * k) / 2, w: vw * k, h: vh * k };
  }
  function drawnFor(ch) {
    const r = fitRect(ch);
    if (!r) return null;
    const st = viewOf(ch);
    if (st.zoom <= 1) return r;
    const b = boxOf(ch) || { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    return { x: cx + st.panX - r.w * st.zoom / 2, y: cy + st.panY - r.h * st.zoom / 2, w: r.w * st.zoom, h: r.h * st.zoom };
  }
  function resetLocalZoom() {
    if (extras.size) {
      let any = false;
      for (const v of views.values()) if (v.zoom !== 1 || v.panX || v.panY) { any = true; break; }
      if (!any) return;
      cancelInput();
      for (const [ch, v] of views) {
        if (v.zoom === 1 && !v.panX && !v.panY) continue;
        v.zoom = 1; v.panX = 0; v.panY = 0;
        applyViewport(ch);
      }
      scheduleDetail();
      return;
    }
    if (zoom === 1) return;
    cancelInput();
    zoom = 1;
    panX = panY = 0;
    applyViewport();
    scheduleDetail();
  }

  function applyViewport(ch = 0) {
    const v = videoOf(ch);
    if (!v) return;
    const st = viewOf(ch);
    const b = boxOf(ch);
    const r = st.zoom > 1 && b ? fitRect(ch) : null;
    const dx = r ? Math.max(0, (r.w * st.zoom - b.w) / 2) : 0;
    const dy = r ? Math.max(0, (r.h * st.zoom - b.h) / 2) : 0;
    st.panX = Math.max(-dx, Math.min(dx, st.panX));
    st.panY = Math.max(-dy, Math.min(dy, st.panY));
    if (!extras.size) {
      video.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
      placeUnder(0, st);
      placeMouse();
      return;
    }
    fitVideo(ch);
    v.style.transform = `translate(${st.panX}px, ${st.panY}px) scale(${st.zoom})`;
    placeUnder(ch, st);
    if (ch === activeCh) placeMouse();
  }
  // The <video> is exactly its picture (no letterbox in it), so its corners can be rounded.
  function fitVideo(ch) {
    const v = videoOf(ch), b = boxOf(ch), r = fitRect(ch);
    if (!v || !b) return;
    const set = (k, val) => { if (v.style[k] !== val) v.style[k] = val; };
    set('left', r ? (r.x - b.x) + 'px' : '0');
    set('top', r ? (r.y - b.y) + 'px' : '0');
    set('width', r ? r.w + 'px' : '100%');
    set('height', r ? r.h + 'px' : '100%');
  }
  window.addEventListener('resize', () => { if (viewGestures || peek) cancelViewTouch(); if (extras.size) layoutPanes(false); applyViewport(); scheduleDetail(); });

  function setOverlay(text) {
    overlay.textContent = text || '';
    overlay.classList.toggle('hidden', !text);
    const by = document.getElementById('by'); // this app takes TdStream, and it isn't WebRTC that's connecting
    by.hidden = !text || typeof TD.place !== 'function' || (!!pc && !unders.has(0));
    if (!by.hidden) by.firstChild.textContent = t('Powered by');
  }

  // ---- several screens of the computer (shared/screen-ch.js: extras ch 1…3) ----
  // The panes are in the computer's own arrangement (screen.state display x, y) when it said it; else
  // stream 0 first, then the channels.
  function orderedChannels() {
    const chs = [0, ...[...extras.keys()].sort((a, b) => a - b)];
    const pos = (ch) => {
      const st = ch === 0 ? mainState : (extras.get(ch) || {}).state;
      const d = st && st.display;
      return d && Number.isFinite(d.x) && Number.isFinite(d.y) ? d : null;
    };
    if (chs.some((ch) => pos(ch))) {
      chs.sort((a, b) => {
        const pa = pos(a), pb = pos(b);
        if (!pa || !pb) return a - b;
        return (pa.x - pb.x) || (pa.y - pb.y) || (a - b);
      });
    }
    return chs;
  }
  function ensureControls() {
    if (extraUi.bar) return extraUi.bar;
    const bar = document.createElement('div');
    bar.id = 'td-screens';
    const stop = (e) => e.stopPropagation();
    for (const ev of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'wheel', 'click']) bar.addEventListener(ev, stop, { passive: ev !== 'wheel' });
    document.body.appendChild(bar);
    extraUi.bar = bar;
    return bar;
  }
  let controlsKey = '';
  function updateControls() {
    if (!extraUi.bar && !extras.size) return;
    const bar = ensureControls();
    if (!extras.size) { bar.style.display = 'none'; return; }
    bar.style.display = '';
    const live = orderedChannels();
    const focus = viewMode === 'focus';
    if (bar.classList) bar.classList.toggle('td-small', focus);
    if (focus) { // on the peeking edge, where it covers nothing in use
      const g = focusGeometry(live), last = live.indexOf(activeCh) === live.length - 1;
      const half = Math.max(g.peek / 2, 24); // a thin edge: still whole on the page
      const mid = last ? half : g.L - half;
      bar.style.left = g.portrait ? 'auto' : mid + 'px';
      bar.style.right = g.portrait ? '12px' : 'auto';
      bar.style.top = g.portrait ? mid + 'px' : 'auto';
      bar.style.bottom = g.portrait ? 'auto' : '14px';
      bar.style.transform = g.portrait ? 'translateY(-50%)' : 'translateX(-50%)';
    } else {
      bar.style.left = '50%'; bar.style.right = 'auto'; bar.style.top = 'auto'; bar.style.bottom = '18px';
      bar.style.transform = 'translateX(-50%)';
    }
    // The buttons are made again only when they change: a new one under a finger loses its tap.
    const key = viewMode + ':' + live.join(',');
    if (key === controlsKey) return;
    controlsKey = key;
    bar.textContent = '';
    const mk = (label, go) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'td-scr-btn';
      b.textContent = label;
      b.addEventListener('click', (e) => { e.stopPropagation(); go(); });
      bar.appendChild(b);
    };
    if (focus) mk(t('All'), () => setViewMode('both'));
    else live.forEach((ch, i) => mk(String(i + 1), () => { focusOn(ch); setViewMode('focus'); }));
  }
  function placeLabel(ch, box, n) {
    let el = extraUi.labels.get(ch);
    if (!el) {
      el = document.createElement('div');
      el.className = 'td-scr-tag';
      document.body.appendChild(el);
      extraUi.labels.set(ch, el);
    }
    el.textContent = String(n);
    el.style.display = '';
    el.style.left = (box.x + 8) + 'px';
    el.style.top = (box.y + 8) + 'px';
    if (el.classList) el.classList.toggle('on', ch === activeCh);
  }
  function hideLabel(ch) { const el = extraUi.labels.get(ch); if (el) el.style.display = 'none'; }
  function markActive() {
    for (const ch of [0, ...extras.keys()]) {
      const p = paneEls.get(ch);
      if (p && p.classList) p.classList.toggle('td-on', extras.size > 0 && ch === activeCh && paneBoxes.has(ch));
      const v = videoOf(ch);
      if (v && v.classList && !p) v.classList.toggle('td-on', extras.size > 0 && ch === activeCh && paneBoxes.has(ch));
      const lab = extraUi.labels.get(ch);
      if (lab && lab.classList) lab.classList.toggle('on', ch === activeCh);
    }
  }
  function adopt(parent, child) {
    if (child.parentNode && child.parentNode !== parent) {
      try { child.parentNode.removeChild(child); } catch (_) {}
    }
    if (child.parentNode !== parent) {
      try { parent.appendChild(child); } catch (_) {}
    }
  }
  function ensurePane(ch) {
    let p = paneEls.get(ch);
    if (p) return p;
    p = document.createElement('div');
    p.className = 'td-pane';
    document.body.appendChild(p);
    paneEls.set(ch, p);
    return p;
  }
  function dropPane(ch, videoEl) {
    const p = paneEls.get(ch);
    if (!p) return;
    paneEls.delete(ch);
    paneAt.delete(ch);
    const v = videoEl || (ch === 0 ? video : (extras.get(ch) || {}).video || null);
    if (v && v.parentNode === p) { try { p.removeChild(v); } catch (_) {} }
    if (p.parentNode) { try { p.parentNode.removeChild(p); } catch (_) {} }
    if (typeof TD.pane === 'function') TD.pane(ch, 0, 0, 0, 0, 1, 1, false); // it fills the page again, or is gone
  }
  // ---- the focus view (like the split view of foldables: one large, the next peeking in) ----
  let PEEK = 0.1; // of the long side (opts.peek: 5, 10 or 15 %)
  const PEEK_GAP = 8, PEEK_SCALE = 0.94, PEEK_DIM = 0.6;
  const SLIDE = 'transform 460ms cubic-bezier(.2, 1.04, .3, 1), opacity 320ms ease-out';
  const still = () => { try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_) { return false; } };
  function focusGeometry(live) {
    const W = Math.max(0, window.innerWidth), H = Math.max(0, window.innerHeight);
    const portrait = H >= W;
    const L = portrait ? H : W;
    const peek = Math.round(L * PEEK);
    // Every pane has the same size whichever is large, so a slide only moves them (no layout, no new textures).
    const A = Math.max(1, L - (live.length > 2 ? 2 : 1) * (peek + PEEK_GAP));
    return { W, H, portrait, L, peek, A, w: portrait ? W : A, h: portrait ? A : H };
  }
  function pictureIn(ch, w, h) {
    const v = videoOf(ch);
    const vw = (v && v.videoWidth) || w, vh = (v && v.videoHeight) || h;
    const k = Math.min(w / vw, h / vh);
    return { w: vw * k, h: vh * k };
  }
  // Where pane k is while pane i is the large one.
  function focusPlace(live, g, i, k) {
    const ch = live[k];
    const s = k === i ? 1 : PEEK_SCALE;
    let off;
    if (k === i) off = i === 0 ? 0 : i === live.length - 1 ? g.L - g.A : g.peek + PEEK_GAP;
    else {
      // The picture's own edge peeks in, not the empty band beside it.
      const pic = pictureIn(ch, g.w, g.h);
      const len = Math.min(g.A, (g.portrait ? pic.h : pic.w) * viewOf(ch).zoom) * s;
      const start = k > i ? g.L - g.peek + (k - i - 1) * g.L : g.peek - (i - k - 1) * g.L - len;
      off = start - (g.A - len) / 2;
    }
    return { x: g.portrait ? 0 : off, y: g.portrait ? off : 0, w: g.w, h: g.h, s, o: k === i ? 1 : PEEK_DIM };
  }
  // Said to the app as well: what it draws under a pane moves with it, along the same curve (TdPictures.pane).
  const tellPane = (ch, a, slide) => { if (typeof TD.pane === 'function') TD.pane(ch, px(a.x), px(a.y), px(a.w), px(a.h), a.s, a.o, slide); };
  const writePane = (ch, p, a, slide) => {
    p.style.transform = `translate(${a.x}px, ${a.y}px) scale(${a.s})`;
    p.style.opacity = String(a.o);
    tellPane(ch, a, slide);
  };
  function dimPane(ch, o) {
    const p = paneEls.get(ch), a = paneAt.get(ch);
    if (!p) return;
    p.style.opacity = String(o);
    if (a) tellPane(ch, { ...a, o }, false);
  }
  function movePane(ch, to, animate) {
    const p = paneEls.get(ch);
    if (!p) return;
    const was = paneAt.get(ch);
    if (was && ['x', 'y', 'w', 'h', 's', 'o'].every((k) => Math.abs(was[k] - to[k]) < 0.01)) return;
    paneAt.set(ch, to);
    if (!was || was.w !== to.w || was.h !== to.h) {
      p.style.transition = 'none';
      p.style.width = to.w + 'px'; p.style.height = to.h + 'px';
      if (was && animate) { // a new size: start from where the picture was, as large as it was
        const k = pictureIn(ch, was.w, was.h).w * was.s / pictureIn(ch, to.w, to.h).w;
        writePane(ch, p, { w: to.w, h: to.h, x: was.x + (was.w - to.w) / 2, y: was.y + (was.h - to.h) / 2, s: k, o: was.o }, false);
        void p.offsetWidth;
      }
    }
    const slide = !!(was && animate && !still());
    p.style.transition = slide ? SLIDE : 'none';
    writePane(ch, p, to, slide);
  }
  function focusOn(ch) {
    if (ch === activeCh) return;
    setActive(ch);
    // The computer's pointer comes along: it scrolls whatever the pointer is over.
    if (touchMode === 'pad') { const c = cursorOf(ch); sendAt(ch, c.x, c.y); }
  }
  // The screen peeking in at this point of the page, or null.
  function peekAt(x, y) {
    if (!extras.size || viewMode !== 'focus') return null;
    const live = orderedChannels(), g = focusGeometry(live), i = live.indexOf(activeCh);
    const at = g.portrait ? y : x;
    if (i > 0 && at <= g.peek) return live[i - 1];
    if (i < live.length - 1 && at >= g.L - g.peek) return live[i + 1];
    return null;
  }
  // A finger on the peeking screen: a tap brings it in; a drag moves both screens with the finger.
  let peek = null; // { id, ch, live, g, i, k, from, travel, at, t, v, p, moved }
  function peekDown(e, ch) {
    const live = orderedChannels(), g = focusGeometry(live);
    const i = live.indexOf(activeCh), k = live.indexOf(ch);
    const axis = g.portrait ? 'y' : 'x';
    const at = g.portrait ? e.clientY : e.clientX;
    peek = { id: e.pointerId, ch, live, g, i, k, from: at, at, t: performance.now(), v: 0, p: 0, moved: false,
      travel: focusPlace(live, g, k, k)[axis] - focusPlace(live, g, i, k)[axis] };
    dimPane(ch, 0.85); // it answers the touch at once
    tellLight(); // full quality from the touch on
  }
  function peekMove(e) {
    const d = peek;
    const at = d.g.portrait ? e.clientY : e.clientX;
    if (!d.moved && Math.abs(at - d.from) <= SLOP) return;
    if (!d.moved) { d.moved = true; d.from = at; }
    const now = performance.now(), dt = Math.max(1, now - d.t);
    d.v = d.v * 0.4 + ((at - d.at) / dt) * 0.6;
    d.at = at; d.t = now;
    d.p = Math.max(-0.03, Math.min(1, (at - d.from) / (d.travel || 1)));
    d.live.forEach((ch, n) => {
      const a = focusPlace(d.live, d.g, d.i, n), b = focusPlace(d.live, d.g, d.k, n), m = {};
      for (const key of Object.keys(a)) m[key] = a[key] + (b[key] - a[key]) * d.p;
      movePane(ch, m, false);
    });
  }
  function peekEnd(go) {
    const d = peek;
    if (!d) return;
    peek = null;
    dimPane(d.ch, (paneAt.get(d.ch) || { o: PEEK_DIM }).o);
    if (go && paneEls.has(d.ch)) { focusOn(d.ch); TD.haptic(); }
    layoutPanes();
  }
  function peekUp() {
    const d = peek;
    const flick = performance.now() - d.t < 80 ? d.v * Math.sign(d.travel) : 0; // px per ms toward the large place
    peekEnd(!d.moved || (flick > -0.3 && (flick > 0.3 || d.p > 0.35)));
  }

  // A screen that only peeks in needs little: the computer sends it light (screen.policy light) until it
  // is the large one. Full quality at once; light only after a moment, so going back and forth costs nothing.
  let lightTold = '', lightTimer = null;
  function tellLight() {
    if (typeof TD.event !== 'function') return;
    const want = !extras.size || viewMode !== 'focus' ? []
      : orderedChannels().filter((ch) => ch !== activeCh && !(peek && peek.ch === ch));
    const told = lightTold ? lightTold.split(',').map(Number) : [];
    const tell = (list) => {
      const key = list.join(',');
      if (key !== lightTold) TD.event('light:' + (lightTold = key));
    };
    clearTimeout(lightTimer);
    tell(told.filter((ch) => want.includes(ch)));
    if (want.join(',') !== lightTold) lightTimer = setTimeout(() => tell(want), 800);
  }

  function layoutPanes(animate = true) {
    if (peek) return; // the finger is moving them; peekEnd lays them out
    tellLight();
    if (!extras.size) {
      const had = paneEls.size > 0;
      for (const ch of [...paneEls.keys()]) dropPane(ch);
      paneBoxes = new Map();
      if (had) {
        if (video.parentNode && video.parentNode !== document.body) {
          try { video.parentNode.removeChild(video); } catch (_) {}
        }
        if (video.parentNode !== document.body) {
          try { document.body.appendChild(video); } catch (_) {}
        }
        video.style.position = ''; video.style.left = ''; video.style.top = '';
        video.style.width = ''; video.style.height = ''; video.style.objectFit = '';
        video.style.display = ''; video.style.transform = ''; video.style.zIndex = '';
        if (video.srcObject) video.play().catch(() => {}); // moved in the page: the browser paused it
        if (video.classList) video.classList.remove('td-on');
        zoom = 1; panX = panY = 0;
        views.clear();
      }
      for (const el of extraUi.labels.values()) el.style.display = 'none';
      if (extraUi.bar) extraUi.bar.style.display = 'none';
      video.style.left = ''; video.style.top = ''; video.style.width = ''; video.style.height = ''; video.style.display = '';
      if (video.classList) video.classList.remove('td-on');
      activeCh = 0;
      viewGestures = !!pc && supportsViewGestures();
      return;
    }
    const live = orderedChannels();
    if (!live.includes(activeCh)) activeCh = live[0] || 0;
    if (zoom !== 1 || panX || panY) {
      cancelInput();
      zoom = 1; panX = panY = 0;
      video.style.transform = '';
    }
    for (const ch of live) {
      const v = videoOf(ch);
      if (!v) continue;
      const fresh = !paneEls.has(ch);
      const p = ensurePane(ch);
      if (fresh && ch === 0) paneAt.set(0, { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight, s: 1, o: 1 }); // it filled the page
      if (v.parentNode !== p) {
        adopt(p, v);
        if (v.srcObject) v.play().catch(() => {}); // moved in the page: the browser paused it
      }
      v.style.position = 'absolute';
      v.style.objectFit = 'contain';
      v.style.display = '';
    }
    const boxes = new Map();
    const focus = viewMode === 'focus';
    if (focus) {
      const g = focusGeometry(live), i = live.indexOf(activeCh);
      live.forEach((ch, k) => boxes.set(ch, focusPlace(live, g, i, k)));
    } else {
      const W = Math.max(0, window.innerWidth), H = Math.max(0, window.innerHeight);
      const gap = 2, n = live.length;
      const portrait = H >= W;
      const w = portrait ? W : Math.max(0, (W - gap * (n - 1)) / n);
      const h = portrait ? Math.max(0, (H - gap * (n - 1)) / n) : H;
      live.forEach((ch, i) => boxes.set(ch, { x: portrait ? 0 : i * (w + gap), y: portrait ? i * (h + gap) : 0, w, h, s: 1, o: 1 }));
    }
    for (const ch of live) movePane(ch, boxes.get(ch), animate);
    if (document.body.classList) document.body.classList.toggle('td-both', !focus);
    paneBoxes = boxes;
    live.forEach((ch, i) => {
      applyViewport(ch);
      if (focus) hideLabel(ch); else placeLabel(ch, fitRect(ch) || boxes.get(ch), i + 1);
    });
    viewGestures = !!pc && supportsViewGestures();
    markActive();
    updateControls();
    hidePointerCue();
  }
  function hitChannel(x, y) {
    if (!extras.size) return 0;
    if (viewMode === 'focus') return activeCh; // the peeking ones are peekAt's
    for (const [ch, b] of paneBoxes) {
      if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) return ch;
    }
    return paneBoxes.has(activeCh) ? activeCh : (paneBoxes.keys().next().value || 0);
  }
  function displayOf(ch) {
    const st = ch === 0 ? mainState : (extras.get(ch) || {}).state;
    const d = st && st.display;
    return d && Number.isFinite(d.x) && Number.isFinite(d.y) && d.w > 0 && d.h > 0 ? d : null;
  }
  // The computer's own arrangement of the screens shown now, in its desktop pixels (screen.state
  // display): when it didn't tell us, side by side, 1920×1080 each, in the order shown.
  function deskRects() {
    const chs = [...paneBoxes.keys()];
    const rects = new Map();
    if (chs.length && chs.every((ch) => displayOf(ch))) {
      for (const ch of chs) {
        const d = displayOf(ch);
        rects.set(ch, { x: d.x, y: d.y, w: d.w, h: d.h });
      }
      return rects;
    }
    orderedChannels().filter((ch) => paneBoxes.has(ch)).forEach((ch, i) => {
      rects.set(ch, { x: i * 1920, y: 0, w: 1920, h: 1080 });
    });
    return rects;
  }
  // The pointer went past the edge of its screen (nx/ny beyond 0…1). When the point beyond the edge
  // lands on an adjacent screen of the computer's desktop, the pointer moves onto it; else null (it
  // stays at the edge of its screen).
  function crossChannel(ch, nx, ny) {
    const rects = deskRects();
    const d = rects.get(ch);
    if (!d) return null;
    const eps = 1;
    if (nx < 0 || nx > 1) {
      const edge = nx < 0 ? d.x : d.x + d.w;
      const gy = d.y + clamp01(ny) * d.h;
      for (const [ch2, r] of rects) {
        if (ch2 === ch) continue;
        const beside = nx > 1 ? r.x >= edge - eps : r.x + r.w <= edge + eps;
        const onEdge = r.x - eps <= edge && r.x + r.w + eps >= edge;
        if (beside && onEdge && gy >= r.y - eps && gy <= r.y + r.h + eps) {
          const gx = d.x + nx * d.w;
          return { ch: ch2, x: clamp01((gx - r.x) / r.w), y: clamp01((gy - r.y) / r.h) };
        }
      }
    }
    if (ny < 0 || ny > 1) {
      const edge = ny < 0 ? d.y : d.y + d.h;
      const gx = d.x + clamp01(nx) * d.w;
      for (const [ch2, r] of rects) {
        if (ch2 === ch) continue;
        const beside = ny > 1 ? r.y >= edge - eps : r.y + r.h <= edge + eps;
        const onEdge = r.y - eps <= edge && r.y + r.h + eps >= edge;
        if (beside && onEdge && gx >= r.x - eps && gx <= r.x + r.w + eps) {
          const gy = d.y + ny * d.h;
          return { ch: ch2, x: clamp01((gx - r.x) / r.w), y: clamp01((gy - r.y) / r.h) };
        }
      }
    }
    return null;
  }
  function setActive(ch) {
    if (ch === activeCh) return;
    activeCh = ch;
    if (viewMode === 'focus') layoutPanes(); // the screens slide
    else markActive();
    hidePointerCue();
    placeMouse();
  }
  function setViewMode(mode) {
    if (mode === viewMode) return;
    cancelInput();
    viewMode = mode;
    if (typeof TD.event === 'function') TD.event('view:' + mode); // kept for the next time
    layoutPanes();
  }
  // A message to or from an extra screen (ch 1…3): each has its own peer connection and <video>.
  function ensureExtra(ch) {
    let ex = extras.get(ch);
    if (ex) return ex;
    const v = document.createElement('video');
    v.autoplay = true;
    v.muted = true;
    v.playsInline = true;
    v.className = 'td-extra';
    if (typeof v.setAttribute === 'function') {
      v.setAttribute('playsinline', '');
      v.setAttribute('disablepictureinpicture', '');
      v.setAttribute('poster', 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7');
    }
    seenUnder(v, ch);
    ex = { ch, state: null, info: null, pc: null, session: null, pending: null, stream: null, video: v };
    extras.set(ch, ex);
    v.addEventListener('playing', () => layoutPanes());
    v.addEventListener('resize', () => layoutPanes()); // its shape decides where its edge peeks in
    layoutPanes();
    return ex;
  }
  function closeExtra(ch) {
    const ex = extras.get(ch);
    if (!ex) return;
    if (ex.pc) { try { ex.pc.close(); } catch (_) {} }
    dropPane(ch);
    views.delete(ch);
    extras.delete(ch);
    try { ex.video.srcObject = null; } catch (_) {}
    if (ex.video.parentNode) ex.video.parentNode.removeChild(ex.video);
    const lab = extraUi.labels.get(ch);
    if (lab) { if (lab.parentNode) lab.parentNode.removeChild(lab); extraUi.labels.delete(ch); }
    if (peek) peek = null;
    if (activeCh === ch) activeCh = 0;
    dropLost();
    layoutPanes();
  }
  function closeExtras() {
    for (const ch of [...extras.keys()]) {
      const ex = extras.get(ch);
      if (ex.pc) { try { ex.pc.close(); } catch (_) {} }
      dropPane(ch);
      views.delete(ch);
      try { ex.video.srcObject = null; } catch (_) {}
      if (ex.video.parentNode) ex.video.parentNode.removeChild(ex.video);
      extras.delete(ch);
      const lab = extraUi.labels.get(ch);
      if (lab) { if (lab.parentNode) lab.parentNode.removeChild(lab); extraUi.labels.delete(ch); }
    }
    views.clear();
    peek = null;
    activeCh = 0;
    dropLost();
    layoutPanes();
  }
  function extraRecv(ch, msg) {
    switch (msg.t) {
      case 'screen.state': {
        if (!msg.on) { if (extras.has(ch)) closeExtra(ch); return; }
        const ex = ensureExtra(ch);
        ex.state = msg;
        layoutPanes();
        break;
      }
      case 'stream.info': {
        const ex = ensureExtra(ch);
        ex.info = msg;
        break;
      }
      case 'rtc.offer': onExtraOffer(ch, msg); break;
      case 'tds.offer': onExtraUnder(ch, msg); break;
      case 'tds.size': {
        const ex = extras.get(ch);
        if (ex && unders.has(ch) && msg.session === ex.session) underSize(ch, msg);
        break;
      }
      case 'rtc.ice': {
        const ex = extras.get(ch);
        if (!ex || !ex.pc || msg.session !== ex.session || !msg.candidate) break;
        if (ex.pending) ex.pending.push(msg.candidate);
        else ex.pc.addIceCandidate(msg.candidate).catch(() => {});
        break;
      }
      case 'tds.lost': // it comes through WebRTC now
      case 'stream.stop': { // a setting changed there: it starts again at once, in the same place (gone for good: screen.state off)
        const ex = extras.get(ch);
        if (ex && ex.pc && (msg.session == null || msg.session === ex.session)) { try { ex.pc.close(); } catch (_) {} ex.pc = null; }
        break;
      }
      default: break;
    }
  }

  // steady: no hints, and the answer leaves out the playout-delay extension, so the computer's
  // "show it now" on every frame never arrives: WebRTC's own pacing, as a web browser plays it.
  function pace(r) {
    const fast = pacing === 'fast';
    if ('jitterBufferTarget' in r) r.jitterBufferTarget = fast ? 0 : pacing === 'steady' ? null : 16;
    if ('playoutDelayHint' in r) r.playoutDelayHint = fast ? 0 : null;
  }
  const steadySdp = (sdp) => (pacing === 'steady' ? sdp.replace(/^a=extmap:[^\r\n]*\/playout-delay\r?\n/gm, '') : sdp);

  let doctorTimer = null, doctorRevision = 0;
  let doctorLast = null;

  function stopDoctor() {
    clearTimeout(doctorTimer);
    doctorTimer = null;
    doctorLast = null;
    doctorRevision++;
  }

  function scheduleDoctor(owner = videoOwner) {
    if (doctorTimer !== null || typeof TD.videoMetrics !== 'function' || !(owner && owner.playing) ||
        document.hidden) return;
    const revision = doctorRevision;
    const current = () => revision === doctorRevision && owner === videoOwner && owner.pc === pc &&
      owner.playing && !document.hidden && video.srcObject === owner.stream &&
      pc.connectionState === 'connected';
    doctorTimer = setTimeout(async () => {
      doctorTimer = null;
      if (!current()) return;
      doctorTimer = -1; // Do not overlap getStats calls for this owner.
      try {
        const report = await owner.pc.getStats();
        if (!current()) return;
        const inbound = [...report.values()].find(stat =>
          stat.type === 'inbound-rtp' && (stat.kind === 'video' || stat.mediaType === 'video'));
        if (inbound) {
          const last = doctorLast;
          const elapsed = last && inbound.id === last.id ? inbound.timestamp - last.timestamp : 0;
          const rate = (key, factor) => elapsed >= 250 && elapsed <= 10000 &&
            Number.isFinite(inbound[key]) && Number.isFinite(last[key]) && inbound[key] >= last[key]
            ? Math.round((inbound[key] - last[key]) * factor / elapsed) : -1;
          const dropped = Number.isSafeInteger(inbound.framesDropped) && inbound.framesDropped >= 0
            ? inbound.framesDropped : -1;
          TD.videoMetrics(owner.generation, owner.session, video.videoWidth, video.videoHeight,
            rate('framesDecoded', 1000), rate('bytesReceived', 8), dropped);
          doctorLast = inbound;
        }
      } catch { /* Statistics can be unavailable while the receiver changes tracks. */ }
      finally {
        if (revision === doctorRevision && doctorTimer === -1) doctorTimer = null;
      }
      if (current()) scheduleDoctor(owner);
    }, 2000);
  }

  function reportVideo(playing, owner = videoOwner) {
    if (!playing) stopDoctor();
    if (!playing) { frameProbe++; cancelDetail(); if (owner) owner.playing = false; }
    if (owner && owner === videoOwner && owner.pc === pc && video.srcObject === owner.stream &&
        (!playing || owner.pc.connectionState === 'connected') && typeof TD.videoState === 'function' && Number.isInteger(owner.generation) && owner.generation > 0 && Number.isInteger(owner.session)) {
      owner.playing = playing;
      TD.videoState(owner.generation, owner.session, playing, video.videoWidth, video.videoHeight);
      if (playing) scheduleDetail();
      if (playing) scheduleDoctor(owner);
    }
  }

  function requireCurrentFrame(owner = videoOwner) {
    if (typeof TD.videoState !== 'function') return;
    if (!owner || owner !== videoOwner || owner.pc !== pc || video.srcObject !== owner.stream) return;
    const probe = ++frameProbe;
    const current = () => probe === frameProbe && owner === videoOwner && owner.pc === pc && video.srcObject === owner.stream;
    if (typeof video.requestVideoFrameCallback === 'function') {
      video.requestVideoFrameCallback(() => { if (current()) reportVideo(true, owner); });
    } else {
      const started = video.currentTime;
      let left = 60;
      const check = () => {
        if (!current()) return;
        if (video.currentTime > started && video.videoWidth > 0 && video.videoHeight > 0) reportVideo(true, owner);
        else if (--left > 0) requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    }
  }

  function closePc() {
    reportVideo(false);
    videoOwner = null;
    if (viewGestures) {
      if (extras.size) {
        for (const [ch, v] of views) { v.zoom = 1; v.panX = 0; v.panY = 0; applyViewport(ch); }
      } else {
        zoom = 1; panX = panY = 0;
        applyViewport();
      }
    }
    detail = null;
    detailHeight = 0;
    viewGestures = false;
    if (pc) pc.close();
    pc = null;
    session = null;
    pending = null;
    video.srcObject = null;
    audio.srcObject = null;
    hidePointerCue();
  }

  function applyAudio() {
    audio.muted = !sound || !streamAudio;
    if (typeof TD.sound === 'function') TD.sound(unders.has(0) && !audio.muted); // the app plays what comes through TdStream
    if (audio.srcObject && !audio.muted) audio.play().catch(() => {});
  }

  async function onOffer(msg) {
    if (viewGestures) cancelInput();
    closePc();
    // On a USB cable the computer sends its relay (msg.ice): the picture goes through adb.
    const my = (pc = new RTCPeerConnection(msg.ice || { iceServers: [] }));
    session = msg.session;
    detail = readDetail(msg.detail);
    viewGestures = supportsViewGestures();
    viewerGeneration = msg.viewerGeneration || 0;
    const queue = (pending = []);
    setOverlay(t('Connecting to {name}…', { name }));
    my.ontrack = (e) => {
      if (my !== pc) return;
      if (e.track.kind === 'audio') {
        if ('jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = 0;
        audio.srcObject = new MediaStream([e.track]);
        applyAudio();
        return;
      }
      hidePointerCue();
      pace(e.receiver);
      const stream = new MediaStream([e.track]);
      videoOwner = { pc: my, stream, generation: viewerGeneration, session: msg.session };
      video.srcObject = stream;
      video.play().catch(() => {});
    };
    my.onicecandidate = (e) => {
      if (e.candidate && my === pc) send({ t: 'rtc.ice', session: msg.session, candidate: e.candidate.toJSON() });
    };
    my.onconnectionstatechange = () => {
      if (my !== pc) return;
      if (my.connectionState !== 'connected') hidePointerCue();
      const connection = my.connectionState;
      if (connection === 'connected') requireCurrentFrame();
      else if (connection === 'failed') { reportVideo(false); setOverlay(t('Reconnecting…')); }
      else if (connection === 'disconnected') { reportVideo(false); setOverlay(t('The video connection was interrupted…')); }
    };
    try {
      await my.setRemoteDescription({ type: 'offer', sdp: steadySdp(msg.sdp) });
      for (const c of queue) await my.addIceCandidate(c).catch(() => {});
      if (my !== pc) return;
      pending = null;
      preferH264(my);
      await my.setLocalDescription(await my.createAnswer());
      if (my !== pc) return;
      send({ t: 'rtc.answer', session: msg.session, sdp: my.localDescription.sdp });
    } catch (err) {
      console.log(`viewer offer failed: ${err.message}`);
      if (my === pc) setOverlay(t('Couldn’t start the video: {error}', { error: err.message }));
    }
  }

  function preferH264(my) {
    if (typeof RTCRtpReceiver === 'undefined' || !RTCRtpReceiver.getCapabilities) return;
    const caps = RTCRtpReceiver.getCapabilities('video');
    if (!caps || !Array.isArray(caps.codecs)) return;
    const h264 = caps.codecs.filter((c) => c.mimeType && c.mimeType.toLowerCase() === 'video/h264');
    const rest = caps.codecs.filter((c) => !c.mimeType || c.mimeType.toLowerCase() !== 'video/h264');
    if (!h264.length) return;
    const trs = my.getTransceivers ? my.getTransceivers() : [];
    for (let i = 0; i < trs.length; i++) {
      const tr = trs[i];
      if (tr.receiver && tr.receiver.track && tr.receiver.track.kind === 'video' && typeof tr.setCodecPreferences === 'function') {
        try { tr.setCodecPreferences(h264.concat(rest)); } catch (_) {}
      }
    }
  }

  // Another monitor of the computer (ch 1…3): its own peer connection and <video>, with no sound
  // (the sound goes with stream 0) and no detail tier or doctor (those are stream 0's).
  async function onExtraOffer(ch, msg) {
    const ex = ensureExtra(ch);
    if (ex.pc) { try { ex.pc.close(); } catch (_) {} }
    ex.pending = [];
    ex.session = msg.session;
    ex.stream = null; // the last picture stays until the new one
    const my = (ex.pc = new RTCPeerConnection(msg.ice || { iceServers: [] }));
    my.ontrack = (e) => {
      if (my !== ex.pc) return;
      if (e.track.kind !== 'video') return;
      if ('jitterBufferTarget' in e.receiver) { try { e.receiver.jitterBufferTarget = pacing === 'fast' ? 0 : pacing === 'steady' ? null : 16; } catch (_) {} }
      const stream = new MediaStream([e.track]);
      ex.stream = stream;
      ex.video.srcObject = stream;
      ex.video.play().catch(() => {});
    };
    my.onicecandidate = (e) => {
      if (e.candidate && my === ex.pc) send({ t: 'rtc.ice', session: msg.session, candidate: e.candidate.toJSON(), ch });
    };
    my.onconnectionstatechange = () => {
      if (my !== ex.pc) return;
      if (my.connectionState !== 'connected') hidePointerCue();
    };
    try {
      await my.setRemoteDescription({ type: 'offer', sdp: steadySdp(msg.sdp) });
      for (const c of ex.pending) await my.addIceCandidate(c).catch(() => {});
      if (my !== ex.pc) return;
      ex.pending = null;
      preferH264(my);
      await my.setLocalDescription(await my.createAnswer());
      if (my !== ex.pc) return;
      send({ t: 'rtc.answer', session: msg.session, sdp: my.localDescription.sdp, ch });
    } catch (err) {
      console.log(`viewer extra offer failed: ${err.message}`);
    }
  }

  video.addEventListener('playing', () => {
    setOverlay('');
    applyViewport();
    TD.playing(video.videoWidth, video.videoHeight);
    requireCurrentFrame();
  });
  for (const event of ['waiting', 'stalled', 'emptied', 'ended']) video.addEventListener(event, () => {
    reportVideo(false);
    if (event === 'waiting' || event === 'stalled') requireCurrentFrame();
  });
  let videoAspect = 0;
  video.addEventListener('resize', () => {
    const aspect = video.videoHeight ? video.videoWidth / video.videoHeight : 0;
    if (viewGestures && videoAspect && Math.abs(aspect - videoAspect) > 0.001) cancelInput();
    videoAspect = aspect;
    if (extras.size) layoutPanes();
    applyViewport(); TD.playing(video.videoWidth, video.videoHeight);
    requireCurrentFrame();
  });

  window.tdRecv = (msg) => {
    const mch = chOf(msg);
    if (mch) {
      if (msg.t !== 'rtc.ice') console.log(`viewer[${mch}] <- ${msg.t}${msg.session != null ? ` #${msg.session}` : ''}`);
      extraRecv(mch, msg);
      return;
    }
    if (msg.t !== 'rtc.ice') console.log(`viewer <- ${msg.t}${msg.session != null ? ` #${msg.session}` : ''}`);
    switch (msg.t) {
      case 'viewer.probe':
        if (videoOwner && msg.session === session && Number.isInteger(msg.viewerGeneration) && msg.viewerGeneration > 0) {
          reportVideo(false);
          viewerGeneration = msg.viewerGeneration;
          videoOwner = { ...videoOwner, generation: viewerGeneration };
          if (msg.accept === true) requireCurrentFrame();
        }
        break;
      case 'stream.info': // its name is the display shared, not the computer
        streamAudio = msg.audio === true;
        applyAudio();
        if (!pc) setOverlay(t('Waiting for {name}…', { name }));
        break;
      case 'rtc.offer':
        setOverlay(t('Waiting for {name}…', { name }));
        onOffer(msg); break;
      case 'tds.offer':
        onUnder(msg); break;
      case 'tds.size':
        if (unders.has(0) && msg.session === session) underSize(0, msg);
        break;
      case 'tds.stats':
        if (unders.has(0) && msg.session === session) unders.get(0).stats = new Map([['v', { id: 'v', type: 'inbound-rtp', kind: 'video', timestamp: msg.at, framesDecoded: msg.pictures, framesDropped: msg.refused, bytesReceived: msg.bytes }]]);
        break;
      case 'tds.lost':
        if (!unders.has(0) || msg.session !== session) break;
        if (viewGestures) cancelInput();
        closePc();
        setOverlay(t('Reconnecting…'));
        break;
      case 'rtc.ice':
        if (!pc || msg.session !== session || !msg.candidate) break;
        if (pending) pending.push(msg.candidate);
        else pc.addIceCandidate(msg.candidate).catch(() => {});
        break;
      case 'stream.stop':
        if (viewGestures) cancelInput();
        closePc();
        setOverlay(t('{name} isn’t sharing its screen', { name }));
        break;
      case 'viewer.input':
        inputAllowsCue = msg.on === true;
        placeMouse();
        if (!inputAllowsCue) hidePointerCue();
        break;
      case 'screen.state': {
        mainState = msg;
        const wasDirect = real();
        if ('touch' in msg) realTouch = msg.touch === true;
        shareAllowsCue = msg.on === true;
        placeMouse();
        if (!shareAllowsCue) hidePointerCue();
        if (viewGestures && !wasDirect && real()) resetLocalZoom();
        if (msg.on === false) { reportVideo(false); if (extras.size) closeExtras(); }
        else if (extras.size) layoutPanes(); // its display (x, y) may have changed the order of the screens
        if (!pc) setOverlay(msg.on ? t('Waiting for {name}…', { name })
          : t('{name} isn’t sharing its screen. Start it with the button below.', { name }));
        break;
      }
      case 'opts': {
        inputAllowsCue = msg.inputOn === true;
        if (!inputAllowsCue) hidePointerCue();
        if (msg.name) name = msg.name;
        sound = msg.sound !== false;
        pacing = ['smooth', 'steady'].includes(msg.pacing) ? msg.pacing : 'fast';
        const touch = msg.touch === 'direct' ? 'direct' : 'pad';
        const wasDirect = real();
        const leavingTouchpad = touchpadZoom && touchMode === 'pad' && touch === 'direct';
        if (touch !== touchMode) cancelInput();
        touchMode = touch;
        touchpadZoom = msg.touchpadZoom === true;
        if (viewGestures && (leavingTouchpad || (!wasDirect && real()))) resetLocalZoom();
        viewGestures = !!pc && supportsViewGestures();
        if (Number(msg.speed) > 0) speed = Number(msg.speed);
        if ([5, 10, 15].includes(msg.peek) && msg.peek / 100 !== PEEK) { PEEK = msg.peek / 100; if (extras.size) layoutPanes(); }
        if (!viewTold && (msg.view === 'focus' || msg.view === 'both')) { // as it was left, once: later opts keep the view in use
          viewTold = true;
          if (msg.view !== viewMode) { viewMode = msg.view; if (extras.size) layoutPanes(false); }
        }
        tapClick = msg.tap === true;
        if (msg.pen === false && penOn) penLeave(); // switched off while it is near
        penOn = msg.pen !== false;
        penFast = msg.penFast === true;
        penPace.flush();
        ink.set(msg.ink !== false);
        autoKeyboard = msg.autoKeyboard === true;
        mac = msg.mac === true;
        nameKeys();
        mouseOn = msg.mouse === true;
        placeMouse();
        document.body.classList.toggle('pad', touchMode === 'pad');
        applyAudio();
        if (pc) for (const r of pc.getReceivers()) if (r.track.kind === 'video') pace(r);
        break;
      }
      case 'bottom': // the soft keyboard covers this much of the page
        keysBottom = Math.max(0, Number(msg.px) || 0);
        if (keysBar) keysBar.style.bottom = `${keysBottom}px`;
        placeMouse();
        break;
      case 'keys': showKeys(msg.on === true); break;
      case 'keyboard':
        if (msg.on) { kbd.value = ''; sent = ''; kbd.focus(); } else kbd.blur();
        break;
      default: break;
    }
  };

  // ---- input ----

  function drawn(ch = activeCh) {
    return drawnFor(ch);
  }
  function norm(cx, cy, clamp, ch = activeCh) {
    const r = drawnFor(ch);
    if (!r) return null;
    let x = (cx - r.x) / r.w, y = (cy - r.y) / r.h;
    if (!clamp && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
    x = Math.min(1, Math.max(0, x));
    y = Math.min(1, Math.max(0, y));
    return { x, y };
  }

  // One finger controls the PC, two scroll or pinch, three pan locally.
  // Other viewers retain two-finger scrolling.
  const touches = new Map(); // pointerId -> {x, y, ch}
  let one = null; // {ch, start, at, moved, dragging, timer, right}
  let two = null; // {ch, x, y} average of the two fingers
  const SLOP = 10;
  let gesture = null;
  function cancelFinger() {
    if (one) {
      clearTimeout(one.timer);
      if (one.dragging) dropDrag();
    }
    one = null; two = null;
  }
  // The button goes up where the drag is now. Its screen went away: on the one it began on (or stream 0),
  // where the pointer is, so the computer is never left holding it.
  function dropDrag() {
    const live = (ch) => !ch || extras.has(ch);
    if (live(one.ch)) sendOn(one.ch || 0, { t: 'in.mu', x: one.p.x, y: one.p.y, b: B.LEFT });
    else sendOn(live(one.from) ? one.from || 0 : 0, { t: 'in.mu', b: B.LEFT });
  }
  function dropLost() { if (one && one.ch && !extras.has(one.ch)) cancelFinger(); }
  function cancelViewTouch() { peekEnd(false); cancelFinger(); gesture = null; touches.clear(); }
  function fingerGeometry(ids) {
    const p = ids.map((id) => touches.get(id));
    if (p.some((v) => !v)) return null;
    return { x: p.reduce((n, v) => n + v.x, 0) / p.length,
      y: p.reduce((n, v) => n + v.y, 0) / p.length,
      span: Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) };
  }
  function beginGesture() {
    cancelFinger();
    if (touches.size >= 4) { if (gesture) gesture.frozen = true; return; }
    if (gesture && gesture.frozen) return;
    const ids = [...touches.keys()];
    let gch = 0;
    if (extras.size) {
      const list = ids.map((id) => touches.get(id));
      gch = list[0] && Number.isInteger(list[0].ch) ? list[0].ch : 0;
      // Fingers on different screens are not a gesture on either one.
      if (list.some((v) => !v || v.ch !== gch)) {
        gesture = { ids, ch: gch, frozen: true };
        return;
      }
    }
    if (gesture && gesture.latched) {
      if (gesture.ids.length !== 2 || touches.size !== 3 || performance.now() - gesture.started >= 150) return;
      const v = viewOf(gesture.ch);
      v.zoom = gesture.zoom; v.panX = gesture.panX; v.panY = gesture.panY;
      applyViewport(gesture.ch);
    }
    const at = fingerGeometry(ids);
    const view = viewOf(gch);
    gesture = { ch: gch, ids, at, last: at, zoom: view.zoom, panX: view.panX, panY: view.panY, started: performance.now(), latched: false, frozen: false, mode: null, queued: false };
  }
  function moveGesture(e) {
    const g = gesture;
    if (g.frozen || !g.ids.includes(e.pointerId)) return;
    // A frame contains both fingers' moves; classifying the first event alone
    // makes parallel scrolling look like a pinch.
    if (g.queued) return;
    g.queued = true;
    requestAnimationFrame(() => { g.queued = false; if (gesture === g) updateGesture(); });
  }
  function updateGesture(ending = false) {
    const g = gesture;
    if (!g || g.frozen) return;
    const at = fingerGeometry(g.ids);
    if (!at) { g.frozen = true; return; }
    if (!g.latched) {
      if (Math.hypot(at.x - g.at.x, at.y - g.at.y) <= SLOP &&
          (g.ids.length !== 2 || Math.abs(at.span - g.at.span) <= SLOP)) return;
      g.latched = true;
      g.mode = g.ids.length === 3 ? 'pan' :
        Math.abs(at.span - g.at.span) > Math.hypot(at.x - g.at.x, at.y - g.at.y) * 1.5 ? 'pinch' : 'scroll';
    }
    if (g.mode === 'scroll') {
      // Let a slightly staggered third finger turn the gesture into a local
      // pan before committing any remote scroll. A lift settles two fingers.
      const wait = 150 - (performance.now() - g.started);
      if (!ending && wait > 0) {
        if (!g.scrollTimer) g.scrollTimer = setTimeout(() => {
          g.scrollTimer = null;
          if (gesture === g) updateGesture();
        }, wait);
        return;
      }
      const dx = (g.last.x - at.x) * 2, dy = (g.last.y - at.y) * 2;
      if (Math.abs(dx) + Math.abs(dy) >= 1) { sendOn(g.ch || 0, { t: 'in.wh', dx, dy }); g.last = at; }
      return;
    }
    if (!fitRect(g.ch)) return;
    const view = viewOf(g.ch);
    const b = boxOf(g.ch);
    const cx = b ? b.x + b.w / 2 : window.innerWidth / 2;
    const cy = b ? b.y + b.h / 2 : window.innerHeight / 2;
    if (g.mode === 'pan') {
      view.panX = g.panX + at.x - g.at.x;
      view.panY = g.panY + at.y - g.at.y;
      applyViewport(g.ch);
      return;
    }
    const min = 1;
    const max = Math.max(4, g.zoom);
    const next = Math.max(min, Math.min(max, g.at.span > 0 ? g.zoom * at.span / g.at.span : g.zoom));
    view.zoom = Math.abs(next - 1) < 0.05 ? 1 : next;
    view.panX = at.x - cx - (g.at.x - cx - g.panX) * view.zoom / g.zoom;
    view.panY = at.y - cy - (g.at.y - cy - g.panY) * view.zoom / g.zoom;
    applyViewport(g.ch);
  }
  function followCursor(ch = activeCh) {
    if (!viewGestures) return;
    const b = boxOf(ch);
    const r = drawn(ch);
    if (!r || !b || (r.w <= b.w && r.h <= b.h)) return;
    const c0 = cursorOf(ch);
    const x = r.x + c0.x * r.w, y = r.y + c0.y * r.h;
    const margin = 32;
    const v = viewOf(ch);
    if (x < b.x + margin) v.panX += b.x + margin - x;
    else if (x > b.x + b.w - margin) v.panX += b.x + b.w - margin - x;
    if (y < b.y + margin) v.panY += b.y + margin - y;
    else if (y > b.y + b.h - margin) v.panY += b.y + b.h - margin - y;
    applyViewport(ch);
  }

  // Real touch (Direct, the computer takes in.tc): every finger as a finger on its touch screen, so
  // a swipe scrolls, a pinch zooms, as the computer's own touch screen does. Moves go once a frame.
  const slots = new Map(); // pointerId -> {id 0–9, x, y}
  let slotsCh = 0; // the screen the fingers in slots are on
  let tcQueued = false;
  function tcSend() {
    tcQueued = false;
    sendOn(slotsCh, { t: 'in.tc', p: [...slots.values()].map((s) => [s.id, s.x, s.y]) });
    if (!slots.size) slotsCh = 0;
  }
  function tcDown(e, ch) {
    if (slots.size >= 10) return;
    if (slots.size && ch !== slotsCh) return; // fingers already on another screen
    const p = norm(e.clientX, e.clientY, false, ch);
    if (!p) return;
    slotsCh = ch;
    let id = 0;
    while ([...slots.values()].some((s) => s.id === id)) id++;
    slots.set(e.pointerId, { id, ...p });
    tcSend();
  }
  function tcMove(e) {
    const s = slots.get(e.pointerId);
    if (!s) return;
    const p = norm(e.clientX, e.clientY, true, slotsCh);
    if (!p) return;
    s.x = p.x; s.y = p.y;
    if (!tcQueued) { tcQueued = true; requestAnimationFrame(tcSend); }
  }
  function tcUp(e) {
    if (!slots.delete(e.pointerId)) return;
    tcSend();
    if (!slots.size) clicked({});
  }
  const real = () => realTouch && touchMode === 'direct';

  function fingerDown(e) {
    cancelDetail();
    if (penNear || performance.now() - Math.max(penAway, penAt) < PALM_MS) return; // the hand holding the pen
    if (peek) return; // one finger moves the screens; the others wait
    const edge = touches.size || slots.size ? null : peekAt(e.clientX, e.clientY);
    if (edge !== null) return peekDown(e, edge);
    const ch = hitChannel(e.clientX, e.clientY);
    // Several screens, touchpad: one pointer crosses from screen to screen by itself, so a finger
    // landing on a pane doesn't pick that pane; only the pointer's position decides.
    const padAcross = extras.size > 0 && touchMode === 'pad';
    if (!touches.size && !padAcross) setActive(ch);
    if (real()) return tcDown(e, ch);
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY, ch });
    if (viewGestures && (touches.size > 1 || gesture)) { beginGesture(); return; }
    if (touchMode === 'pad') return padDown(e, padAcross ? activeCh : ch);
    if (touches.size === 1) {
      const p = norm(e.clientX, e.clientY, false, ch);
      if (!p) return;
      one = { id: e.pointerId, ch, sx: e.clientX, sy: e.clientY, p, moved: false, dragging: false, right: false };
      sendAt(ch, p.x, p.y);
      one.timer = setTimeout(() => { // held still: a right click
        if (!one || one.moved) return;
        one.right = true;
        sendOn(one.ch, { t: 'in.md', x: one.p.x, y: one.p.y, b: B.RIGHT });
        sendOn(one.ch, { t: 'in.mu', x: one.p.x, y: one.p.y, b: B.RIGHT });
        TD.haptic();
      }, 550);
    } else if (touches.size === 2) {
      if (one) {
        clearTimeout(one.timer);
        if (one.dragging) sendOn(one.ch, { t: 'in.mu', x: one.p.x, y: one.p.y, b: B.LEFT });
        one = null;
      }
      const [a, b] = [...touches.values()];
      two = a.ch === b.ch ? { ch: a.ch, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : null;
    }
  }

  function fingerMove(e) {
    if (peek && e.pointerId === peek.id) return peekMove(e);
    if (slots.size) return tcMove(e);
    if (!touches.has(e.pointerId)) return;
    const t = touches.get(e.pointerId);
    t.x = e.clientX; t.y = e.clientY;
    if (viewGestures && gesture) return moveGesture(e);
    if (two && touches.size >= 2) {
      const [a, b] = [...touches.values()];
      const c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const dx = (two.x - c.x) * 2, dy = (two.y - c.y) * 2;
      if (Math.abs(dx) + Math.abs(dy) >= 1) {
        sendOn(two.ch || 0, { t: 'in.wh', dx, dy });
        two = { ch: two.ch, x: c.x, y: c.y };
      }
      return;
    }
    if (!one) return;
    if (touchMode === 'pad') return padMove(e);
    if (one.id !== undefined && e.pointerId !== one.id) return;
    if (extras.size && touches.size === 1) {
      const over = hitChannel(e.clientX, e.clientY);
      if (over !== one.ch && paneBoxes.has(over)) {
        const np = norm(e.clientX, e.clientY, true, over);
        if (np) {
          if (one.dragging) {
            one.ch = over; // the button stays down: what is dragged comes along
            one.p = np;
            sendAt(over, np.x, np.y);
          } else {
            one.ch = over;
            one.p = np;
            if (one.moved) sendAt(over, np.x, np.y);
          }
          return;
        }
      }
    }
    const p = norm(e.clientX, e.clientY, true, one.ch);
    if (!p) return;
    if (!one.moved && Math.hypot(e.clientX - one.sx, e.clientY - one.sy) > SLOP) {
      one.moved = true;
      clearTimeout(one.timer);
      if (!one.right) {
        one.dragging = true;
        one.from = one.ch;
        sendOn(one.ch, { t: 'in.md', x: one.p.x, y: one.p.y, b: B.LEFT });
      }
    }
    one.p = p;
    if (one.moved) sendAt(one.ch, p.x, p.y);
  }

  function fingerUp(e) {
    if (peek && e.pointerId === peek.id) return peekUp();
    if (slots.has(e.pointerId)) return tcUp(e);
    if (viewGestures && gesture) updateGesture(true);
    touches.delete(e.pointerId);
    if (viewGestures && gesture) {
      if (gesture.ids.includes(e.pointerId)) gesture.frozen = true;
      if (!touches.size) { gesture = null; scheduleDetail(); }
      return;
    }
    if (touches.size === 0) { two = null; scheduleDetail(); }
    if (!one) return;
    if (touchMode === 'pad') return padUp(e);
    if (one.id !== undefined && e.pointerId !== one.id) return;
    clearTimeout(one.timer);
    if (one.dragging) sendOn(one.ch, { t: 'in.mu', x: one.p.x, y: one.p.y, b: B.LEFT });
    else if (!one.right && !one.moved) {
      sendOn(one.ch, { t: 'in.md', x: one.p.x, y: one.p.y, b: B.LEFT });
      sendOn(one.ch, { t: 'in.mu', x: one.p.x, y: one.p.y, b: B.LEFT });
    }
    one = null;
  }

  // Touchpad: the pointer moves by how far the finger slides (faster flicks go further).
  // Each screen has its own pointer, normalized like in.mm.
  const cursors = new Map();
  function cursorOf(ch) {
    let c = cursors.get(ch);
    if (!c) cursors.set(ch, c = { x: 0.5, y: 0.5 });
    return c;
  }
  let cueFrame = null, cueTimer = null;
  let inputAllowsCue = false, shareAllowsCue = false;

  function hidePointerCue() {
    clearTimeout(cueTimer);
    if (cueFrame !== null) cancelAnimationFrame(cueFrame);
    cueFrame = cueTimer = null;
    if (pointerCue) pointerCue.hidden = true;
  }

  function previewPointer() {
    const ch = activeCh;
    const v = videoOf(ch);
    if (!pointerCue || !inputAllowsCue || !shareAllowsCue || document.hidden ||
        !pc || pc.connectionState !== 'connected' || !v || !v.srcObject ||
        v.paused || v.readyState < (v.HAVE_CURRENT_DATA || 2)) return;
    clearTimeout(cueTimer);
    cueTimer = setTimeout(hidePointerCue, 160);
    if (cueFrame !== null) return;
    cueFrame = requestAnimationFrame(() => {
      cueFrame = null;
      const r = drawn(ch);
      if (!r) return hidePointerCue();
      const c = cursorOf(ch);
      pointerCue.style.transform = `translate(${r.x + c.x * r.w}px, ${r.y + c.y * r.h}px)`;
      pointerCue.hidden = false;
    });
  }

  let lastTap = null; // { t, x, y, ch }: the last left click by a tap; a finger back at once and sliding drags
  const TAP_DRAG_MS = 250, TAP_DRAG_PX = 60;
  function padDown(e, ch) {
    const tap = lastTap;
    lastTap = null;
    if (touches.size === 1) {
      const zoomed = touchpadZoom && viewOf(ch).zoom > 1;
      const r = zoomed ? drawn(ch) : null;
      const cur = cursorOf(ch);
      const x = e.clientX, y = e.clientY;
      let reposition = null;
      if (r) {
        const b = boxOf(ch);
        const cursorX = r.x + cur.x * r.w, cursorY = r.y + cur.y * r.h;
        // After a manual pan, keep the chosen view if the old pointer is offscreen.
        if (!b || cursorX < b.x || cursorX > b.x + b.w || cursorY < b.y || cursorY > b.y + b.h) reposition = norm(x, y, true, ch);
      } else followCursor(ch);
      one = { ch, id: e.pointerId, sx: x, sy: y, lx: x, ly: y, t0: performance.now(), moved: false, right: false, held: false, reposition,
        tap: !!tap && tap.ch === ch && performance.now() - tap.t < TAP_DRAG_MS && Math.hypot(x - tap.x, y - tap.y) < TAP_DRAG_PX };
      one.timer = setTimeout(() => {
        if (!one || one.moved) return;
        if (zoomed) one.held = true;
        else padRightClick();
        TD.haptic();
      }, 550);
    } else if (touches.size === 2) {
      hidePointerCue();
      cancelFinger();
      const [a, b] = [...touches.values()];
      two = a.ch === b.ch ? { ch: a.ch, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : null;
    }
  }
  function placePadPointer() {
    if (!one.reposition) return;
    Object.assign(cursorOf(one.ch), one.reposition);
    one.reposition = null;
  }
  function padRightClick() {
    one.right = true;
    placePadPointer();
    const c = cursorOf(one.ch);
    sendOn(one.ch, { t: 'in.md', x: c.x, y: c.y, b: B.RIGHT });
    sendOn(one.ch, { t: 'in.mu', x: c.x, y: c.y, b: B.RIGHT });
  }
  const PUSH = 36; // px past the edge
  // The pointer of screen ch on by dx, dy (of its picture, drawn at r): the screen it's on then. held.push: how far past the edge so far.
  function movePointer(held, ch, dx, dy, r) {
    const cur = cursorOf(ch), nx = cur.x + dx, ny = cur.y + dy;
    let next = null;
    // Several screens: past the edge of this screen the pointer carries on into the one next to it.
    // So does what it drags: the button stays down on the computer, which has one pointer for all its screens.
    if (extras.size && (nx < 0 || nx > 1 || ny < 0 || ny > 1)) {
      const crossed = crossChannel(ch, nx, ny);
      // In the focus view that slides the screens, so it takes a push, not a touch of the edge.
      held.push = (held.push || 0) + Math.hypot((nx - clamp01(nx)) * r.w, (ny - clamp01(ny)) * r.h);
      if (crossed && (viewMode !== 'focus' || held.push > PUSH)) { next = crossed; held.push = 0; }
    } else held.push = 0;
    cur.x = clamp01(nx); cur.y = clamp01(ny);
    if (!next) return ch;
    const c = cursorOf(next.ch);
    c.x = next.x; c.y = next.y;
    setActive(next.ch);
    return next.ch;
  }
  function padMove(e) {
    if (e.pointerId !== one.id) return;
    const ch = one.ch;
    const r = drawn(ch);
    if (!r) return;
    const cur = cursorOf(ch);
    if (!one.moved) {
      if (Math.hypot(e.clientX - one.sx, e.clientY - one.sy) <= SLOP) return;
      one.moved = true;
      clearTimeout(one.timer);
      placePadPointer();
      if (one.held || (one.tap && !one.right)) {
        if (!one.held) { // a few pixels along: pressed on the very spot of the tap it would be a double click
          const d = displayOf(ch), v = videoOf(ch) || video, len = Math.hypot(e.clientX - one.sx, e.clientY - one.sy);
          cur.x = clamp01(cur.x + 4 * (e.clientX - one.sx) / len / (d ? d.w : v.videoWidth || 1920));
          cur.y = clamp01(cur.y + 4 * (e.clientY - one.sy) / len / (d ? d.h : v.videoHeight || 1080));
          TD.haptic();
        }
        one.dragging = true;
        one.from = ch;
        one.p = cur;
        sendOn(ch, { t: 'in.md', x: cur.x, y: cur.y, b: B.LEFT });
      }
      one.lx = one.sx; // the slide counts from where the finger came down
      one.ly = one.sy;
    }
    const dx = e.clientX - one.lx, dy = e.clientY - one.ly;
    one.lx = e.clientX;
    one.ly = e.clientY;
    const g = speed * (1 + Math.min(1, Math.hypot(dx, dy) / 30));
    one.ch = movePointer(one, ch, (dx * g) / r.w, (dy * g) / r.h, r);
    if (one.dragging) one.p = cursorOf(one.ch);
    const now = one.ch;
    const cNow = cursorOf(now);
    followCursor(now);
    sendAt(now, cNow.x, cNow.y);
    previewPointer();
  }
  function padUp(e) {
    if (e.pointerId !== one.id) return;
    hidePointerCue();
    if (one.dragging) { cancelFinger(); return; }
    clearTimeout(one.timer);
    if (one.held) padRightClick();
    else if (tapClick && !one.moved && !one.right && performance.now() - one.t0 < 300) {
      placePadPointer();
      const c = cursorOf(one.ch);
      sendOn(one.ch, { t: 'in.md', x: c.x, y: c.y, b: B.LEFT });
      sendOn(one.ch, { t: 'in.mu', x: c.x, y: c.y, b: B.LEFT });
      lastTap = { t: performance.now(), x: e.clientX, y: e.clientY, ch: one.ch };
    }
    one = null;
  }

  // A stylus: where it points, as a pen on the computer. in.mm/md/mu carry `pen`: {p pressure 0–1,
  // tx/ty tilt (degrees, −90…90), tw twist (degrees, 0–359), c the tip (or the eraser) touches,
  // er the eraser end, bar the side button held, out it left the screen's range}. The helpers inject
  // a tablet pen; a computer that doesn't know `pen` takes it as a mouse. md/mu: b 0 the tip or the
  // eraser, b 1 the side button (a right click as a mouse). While it is near, fingers do nothing (the
  // hand resting on the screen).
  //
  // An Apple Pencil in Safari (iPadOS), as drawing apps on the web handle it:
  //   - tilt from altitudeAngle/azimuthAngle when the browser has them (Safari's tiltX/tiltY are whole
  //     degrees; the angles are exact), else tiltX/tiltY;
  //   - the first sample of a stroke can come with pressure 0: the stroke's last pressure (or a light
  //     touch) instead, so a line doesn't start with a gap;
  //   - Scribble (iPadOS handwriting) swallows pointer events unless touchmove is cancelled
  //     (WebKit bug 217430): every touchmove here is, and a stylus touchstart too;
  //   - palm rejection: while the pen is near, and for PALM_MS after it last did anything, a finger
  //     is the hand holding it (a Pencil without hover is only "near" while it touches).
  const PEN_BUTTON = { 0: B.LEFT, 5: B.LEFT, 2: B.RIGHT };
  const PALM_MS = 1500;
  let penNear = false;
  let penAway = 0; // when it left (fingers count again a moment later)
  let penAt = 0; // when it last did anything
  let penLast = null; // {x, y, pen} what was sent last
  let strokeP = 0; // the stroke's last pressure
  const penHeld = new Set();
  const DEG = 180 / Math.PI;
  function penTilt(e) {
    const alt = e.altitudeAngle, az = e.azimuthAngle;
    if (typeof alt === 'number' && typeof az === 'number' && alt > 0) {
      if (alt >= Math.PI / 2 - 1e-6) return [0, 0]; // straight up
      const t = Math.tan(alt);
      return [Math.round(Math.atan(Math.cos(az) / t) * DEG * 10) / 10, Math.round(Math.atan(Math.sin(az) / t) * DEG * 10) / 10];
    }
    return [Math.round(e.tiltX || 0), Math.round(e.tiltY || 0)];
  }
  function penState(e) {
    const c = (e.buttons & 33) !== 0; // the tip (1) or the eraser (32)
    let p = c ? Math.min(1, Math.max(0, e.pressure || 0)) : 0;
    if (c && p === 0) p = strokeP || 0.2; // a first sample without pressure
    strokeP = c ? p : 0;
    const [tx, ty] = penTilt(e);
    return {
      p: Math.round(p * 10000) / 10000,
      tx, ty, tw: Math.round(e.twist || 0) % 360,
      c, er: (e.buttons & 32) !== 0 || e.button === 5, bar: (e.buttons & 2) !== 0,
    };
  }
  // Scribble: cancelled touch moves keep Safari from taking the Pencil's strokes for handwriting.
  document.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
  document.addEventListener('touchstart', (e) => {
    if ([...e.changedTouches].some((t) => t.touchType === 'stylus')) e.preventDefault();
  }, { passive: false });
  function penNearNow() {
    penAt = performance.now();
    if (!penNear) { // the hand comes with it: let go of what fingers were doing
      penNear = true;
      hidePointerCue();
      cancelViewTouch();
      if (slots.size) { slots.clear(); tcSend(); }
    }
  }
  function penSend(t, e, b) {
    penPace.flush(); // a down, up or hover after the stroke's samples, never before
    const ch = hitChannel(e.clientX, e.clientY);
    const p = norm(e.clientX, e.clientY, penHeld.size > 0 || t !== 'in.mm', ch);
    if (!p) return penOut(); // hovering outside the picture
    penLast = { ch, x: p.x, y: p.y, pen: penState(e) };
    ink.at(e, penLast.pen);
    sendOn(ch, b === undefined ? { t, x: p.x, y: p.y, pen: penLast.pen } : { t, x: p.x, y: p.y, b, pen: penLast.pen });
  }
  // A stroke's samples since the last event (120–240 a second) in one in.mm: the last one as x, y
  // and pen, those before it in `pts` [[x, y, p, tx, ty], …] (P.penPoints; a computer that doesn't
  // know `pts` takes the last). One message instead of several keeps up on a busy link.
  function penSendAll(list) {
    penPace.flush();
    const ch = hitChannel(list[0].clientX, list[0].clientY);
    const pts = [];
    let last = null;
    for (const e of list) {
      const p = norm(e.clientX, e.clientY, true, ch);
      if (!p) continue;
      const st = penState(e);
      ink.at(e, st);
      if (last) pts.push([last.x, last.y, last.pen.p, last.pen.tx, last.pen.ty]);
      last = { ch, x: p.x, y: p.y, pen: st };
    }
    if (!last) return;
    penLast = last;
    sendOn(ch, pts.length ? { t: 'in.mm', x: last.x, y: last.y, pen: last.pen, pts } : { t: 'in.mm', x: last.x, y: last.y, pen: last.pen });
  }

  // Precise writing (Fast writing off, the default): every sample its own in.mm, sent as far apart
  // as the pen made them (their timeStamps, at most a frame behind). Samples that arrive together
  // are injected together, and macOS and Windows merge a burst of pen moves into its last one: the
  // line on the computer loses the points between (the ink preview here still has them).
  const penPace = (() => {
    const GAP_MAX = 8; // ms between two samples, at most
    const LAG_MAX = 20; // ms behind the pen, at most: past it the rest go at once
    let q = [], timer = 0, due = 0, prevT = 0;
    function run() {
      timer = 0;
      const now = performance.now();
      while (q.length && q[0].due <= now + 0.5) send(q.shift().m);
      if (q.length) timer = setTimeout(run, Math.max(0, q[0].due - now));
    }
    return {
      add(m, t) {
        const now = performance.now();
        if (!q.length && due <= now) { due = now; prevT = t; send(m); return; }
        due = Math.max(now, due + Math.min(GAP_MAX, Math.max(0, t - prevT)));
        if (due - now > LAG_MAX) due = now;
        prevT = t;
        q.push({ m, due });
        if (!timer) timer = setTimeout(run, Math.max(0, q[0].due - now));
      },
      flush() {
        if (timer) { clearTimeout(timer); timer = 0; }
        for (const x of q) send(x.m);
        q = [];
        due = 0;
      },
    };
  })();
  function penSendEach(list) {
    const ch = hitChannel(list[0].clientX, list[0].clientY);
    for (const e of list) {
      const p = norm(e.clientX, e.clientY, true, ch);
      if (!p) continue;
      const st = penState(e);
      ink.at(e, st);
      penLast = { ch, x: p.x, y: p.y, pen: st };
      penPace.add(ch ? { t: 'in.mm', x: p.x, y: p.y, pen: st, ch } : { t: 'in.mm', x: p.x, y: p.y, pen: st }, e.timeStamp);
    }
  }

  // The ink preview: the stroke drawn under the pen at once, fading once the picture has had time
  // to show the computer's own (the video comes back a frame or several later).
  const ink = (() => {
    const HOLD = 220, FADE = 260;
    const cv = document.createElement('canvas');
    cv.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:1';
    document.body.appendChild(cv);
    const g = cv.getContext('2d');
    let on = true, segs = [], prev = null, queued = false;
    function size() {
      const d = Math.min(window.devicePixelRatio || 1, 3);
      cv.width = Math.round(window.innerWidth * d);
      cv.height = Math.round(window.innerHeight * d);
      g.setTransform(d, 0, 0, d, 0, 0);
      g.lineCap = 'round';
    }
    size();
    window.addEventListener('resize', size);
    function frame() {
      queued = false;
      const now = performance.now();
      segs = segs.filter((s) => now - s.t < HOLD + FADE);
      g.clearRect(0, 0, cv.width, cv.height);
      for (const s of segs) {
        g.globalAlpha = Math.min(1, Math.max(0, 1 - (now - s.t - HOLD) / FADE));
        g.lineWidth = s.w;
        g.strokeStyle = s.er ? 'rgba(255,255,255,0.6)' : 'rgba(90,160,255,0.95)';
        g.beginPath();
        g.moveTo(s.x1, s.y1);
        g.lineTo(s.x2, s.y2);
        g.stroke();
      }
      if (segs.length) { queued = true; requestAnimationFrame(frame); }
    }
    return {
      set(v) { on = v; if (!on) { segs = []; prev = null; g.clearRect(0, 0, cv.width, cv.height); } },
      // A pen sample (client px) in its state: a segment from the last one while it touches.
      at(e, st) {
        if (!on || !st.c) { prev = null; return; }
        const x = e.clientX, y = e.clientY;
        if (prev) segs.push({ x1: prev.x, y1: prev.y, x2: x, y2: y, w: 1.2 + 3 * st.p, er: st.er, t: performance.now() });
        prev = { x, y };
        if (!queued) { queued = true; requestAnimationFrame(frame); }
      },
    };
  })();
  function penOut() {
    penPace.flush();
    ink.at(null, { c: false });
    if (penLast && !penLast.pen.out) {
      const ch = penLast.ch || 0;
      for (const b of penHeld) sendOn(ch, { t: 'in.mu', x: penLast.x, y: penLast.y, b, pen: { ...penLast.pen, c: false, p: 0 } });
      penHeld.clear();
      penLast.pen = { ...penLast.pen, c: false, p: 0, bar: false, out: true };
      sendOn(ch, { t: 'in.mm', x: penLast.x, y: penLast.y, pen: penLast.pen });
    }
    penLast = null;
  }
  function penDown(e) {
    e.preventDefault();
    penNearNow();
    const b = PEN_BUTTON[e.button];
    if (b === undefined) return;
    penHeld.add(b);
    penSend('in.md', e, b);
  }
  function penMove(e) {
    penNearNow();
    // Every sample since the last event (a pen reports 120–240 a second): strokes stay smooth.
    // Hovering, only where it is now.
    const all = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    if (!penHeld.size) return penSend('in.mm', e);
    if (penFast) return all.length ? penSendAll(all) : penSend('in.mm', e);
    penSendEach(all.length ? all : [e]);
  }
  function penUp(e) {
    const b = PEN_BUTTON[e.button];
    if (b === undefined || !penHeld.has(b)) return;
    penHeld.delete(b);
    penSend('in.mu', e, b);
  }
  function penLeave() {
    penOut();
    penNear = false;
    penAway = performance.now();
  }
  // Out of its range: the pen leaves the page (pointerleave doesn't bubble up to window).
  document.documentElement.addEventListener('pointerleave', (e) => { if (e.pointerType === 'pen') penLeave(); });

  // A mouse (or trackpad) on the phone: as on a computer.
  const BUTTONS = { 0: B.LEFT, 1: B.MIDDLE, 2: B.RIGHT, 3: 3, 4: 4 };
  const held = new Map(); // button -> the screen it went down on
  const keyHeld = new Set();
  let mouseLast = { x: 0.5, y: 0.5, ch: 0 };
  let penSkip = false; // the pen that brought in the peeking screen: nothing of it goes to the computer until it lifts
  const onControls = (e) => !!(e && e.target && typeof e.target.closest === 'function' && e.target.closest('#td-screens'));
  function cancelInput() {
    letGoKeys();
    mouseCancel();
    cancelDetail();
    cancelViewTouch();
    if (slots.size) { slots.clear(); tcSend(); }
    if (penNear || penLast || penHeld.size) penLeave();
    for (const b of held.keys()) sendOn(extras.has(mouseLast.ch) ? mouseLast.ch : 0, { t: 'in.mu', x: mouseLast.x, y: mouseLast.y, b }); // where it is
    held.clear();
    for (const code of keyHeld) send({ t: 'in.ku', code });
    keyHeld.clear();
  }
  window.addEventListener('pointerdown', (e) => {
    if (onControls(e)) return;
    if (e.pointerType !== 'touch') { // a pen or a mouse on the peeking screen brings it in
      const edge = peekAt(e.clientX, e.clientY);
      if (edge !== null) {
        e.preventDefault();
        if (e.pointerType === 'pen' && penOn) { penLeave(); penSkip = true; }
        return focusOn(edge);
      }
    }
    if (e.pointerType === 'pen' && penOn) return penDown(e);
    if (e.pointerType === 'touch') return fingerDown(e);
    e.preventDefault();
    const ch = hitChannel(e.clientX, e.clientY);
    setActive(ch);
    const p = norm(e.clientX, e.clientY, false, ch);
    const b = BUTTONS[e.button];
    if (!p || b === undefined) return;
    mouseLast = { x: p.x, y: p.y, ch };
    held.set(b, ch);
    sendOn(ch, { t: 'in.md', x: p.x, y: p.y, b });
  });
  // pointerrawupdate comes as soon as the system has the sample, not once a frame (Chromium; Safari
  // has none): the pen goes from there, a frame sooner.
  const RAW = 'onpointerrawupdate' in window;
  if (RAW) window.addEventListener('pointerrawupdate', (e) => { if (!onControls(e) && e.pointerType === 'pen' && penOn && !penSkip) penMove(e); });
  window.addEventListener('pointermove', (e) => {
    if (onControls(e)) return;
    if (e.pointerType === 'pen' && penOn) return RAW || penSkip ? undefined : penMove(e);
    if (e.pointerType === 'touch') return fingerMove(e);
    const ch = hitChannel(e.clientX, e.clientY);
    const p = norm(e.clientX, e.clientY, held.size > 0, ch);
    if (p) { mouseLast = { x: p.x, y: p.y, ch }; sendAt(ch, p.x, p.y); }
  });
  window.addEventListener('pointerup', (e) => {
    if (e.pointerType === 'pen' && penSkip) { penSkip = false; return; }
    if (onControls(e)) return;
    if (e.pointerType === 'pen' && penOn) return penUp(e);
    if (e.pointerType === 'touch') return fingerUp(e);
    const b = BUTTONS[e.button];
    if (!held.has(b)) return;
    held.delete(b);
    const ch = hitChannel(e.clientX, e.clientY); // where it's let go, also on another screen
    const p = norm(e.clientX, e.clientY, true, ch);
    if (p) sendOn(ch, { t: 'in.mu', x: p.x, y: p.y, b });
  });
  window.addEventListener('pointercancel', (e) => {
    if (e.pointerType === 'pen') penSkip = false;
    if (e.pointerType === 'pen') { if (penOn) penLeave(); }
    else if (e.pointerType === 'touch') {
      if (peek && e.pointerId === peek.id) return peekEnd(false);
      if (viewGestures && !real()) { cancelFinger(); touches.delete(e.pointerId); if (gesture) gesture.frozen = true; if (!touches.size) gesture = null; }
      else fingerUp(e);
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (viewGestures) cancelInput();
      reportVideo(false);
    }
    else requireCurrentFrame();
  });
  window.addEventListener('blur', () => { if (viewGestures) cancelInput(); });
  window.addEventListener('contextmenu', (e) => e.preventDefault());
  window.addEventListener('wheel', (e) => {
    if (onControls(e)) return;
    e.preventDefault();
    const k = e.deltaMode === 1 ? 40 : 1;
    const ch = hitChannel(e.clientX, e.clientY);
    sendOn(ch, { t: 'in.wh', dx: e.deltaX * k, dy: e.deltaY * k });
  }, { passive: false });

  // Keys: a hardware keyboard sends codes; the soft keyboard sends characters (mapped to keys).
  // The soft keyboard's Backspace or Enter on an empty field comes as a key, with no code sometimes.
  const keyCode = (e) => e.code || ({ Backspace: 'Backspace', Enter: 'Enter' })[e.key] || '';
  window.addEventListener('keydown', (e) => {
    if (!keyCode(e) || e.keyCode === 229 || e.isComposing) return; // composing on the soft keyboard: see 'input'
    e.preventDefault();
    keyHeld.add(keyCode(e));
    // mods: the modifiers down here, so the computer lets go of one whose key-up never came (a stuck
    // Shift typed symbols for digits and made Enter Shift+Enter).
    send({ t: 'in.kd', code: keyCode(e), mods: (e.shiftKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0) });
  });
  window.addEventListener('keyup', (e) => {
    if (!keyCode(e) || e.keyCode === 229 || e.isComposing) return;
    e.preventDefault();
    keyHeld.delete(keyCode(e));
    send({ t: 'in.ku', code: keyCode(e) });
  });

  const SHIFTED = '~!@#$%^&*()_+{}|:"<>?';
  const PLAIN = '`1234567890-=[]\\;\',./';
  const CODES = ['Backquote', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0', 'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash'];
  function keyFor(ch) {
    if (/^[a-z]$/.test(ch)) return { code: `Key${ch.toUpperCase()}`, shift: false };
    if (/^[A-Z]$/.test(ch)) return { code: `Key${ch}`, shift: true };
    if (ch === ' ') return { code: 'Space', shift: false };
    if (ch === '\n') return { code: 'Enter', shift: false };
    let i = PLAIN.indexOf(ch);
    if (i >= 0) return { code: CODES[i], shift: false };
    i = SHIFTED.indexOf(ch);
    if (i >= 0) return { code: CODES[i], shift: true };
    return null;
  }
  function tap(code, shift) {
    if (shift) send({ t: 'in.kd', code: 'ShiftLeft', mods: 1 });
    send({ t: 'in.kd', code, mods: shift ? 1 : 0 });
    send({ t: 'in.ku', code });
    if (shift) send({ t: 'in.ku', code: 'ShiftLeft' });
  }
  // The soft keyboard composes in the field ("h", "he", "hel", then autocorrect) and that can't be
  // prevented: what's sent is the difference from what was sent before, and the field is emptied
  // once nothing is being composed.
  let sent = '';
  let composing = false;
  function sync() {
    const v = kbd.value;
    let i = 0;
    while (i < sent.length && i < v.length && sent[i] === v[i]) i++;
    for (const ch of sent.slice(i)) if (keyFor(ch)) tap('Backspace', false);
    for (const ch of v.slice(i)) {
      const k = keyFor(ch);
      if (k) tap(k.code, k.shift);
    }
    sent = v;
  }
  function settle() {
    setTimeout(() => { if (!composing) { kbd.value = ''; sent = ''; } }, 0);
  }
  kbd.addEventListener('compositionstart', () => { composing = true; });
  kbd.addEventListener('compositionend', () => { composing = false; sync(); settle(); });
  kbd.addEventListener('input', (e) => {
    sync();
    if (!e.isComposing && !composing) settle();
  });

  // ---- the keys bar: Ctrl, Shift and the others a phone's keyboard lacks (the top bar's Keys) ----
  // A modifier tapped counts for the next key or click; held for a moment it stays down until it's tapped again.
  const KEYS = [['Escape', 'Esc'], ['Tab', 'Tab'], ['ShiftLeft', 'Shift'], ['ControlLeft', 'Ctrl'], ['AltLeft', 'Alt'], ['MetaLeft', 'Win'],
    ['ArrowLeft', '←'], ['ArrowUp', '↑'], ['ArrowDown', '↓'], ['ArrowRight', '→'], ['Delete', 'Del'], ['Home', 'Home'], ['End', 'End'], ['PageUp', 'PgUp'], ['PageDown', 'PgDn'],
    ...Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, `F${i + 1}`])];
  const MODS = { ShiftLeft: 1, ControlLeft: 2, AltLeft: 4, MetaLeft: 8 };
  const AGAIN = /^Arrow|^Page|^Delete$/;
  function barMods() { let m = 0; for (const code of keysDown.keys()) m |= MODS[code]; return m; }
  function setMod(code, how) { // how: '' up, 'once' or 'stays'
    const was = keysDown.get(code) || '';
    if (how) keysDown.set(code, how); else keysDown.delete(code);
    if (!was && how) send({ t: 'in.kd', code });
    else if (was && !how) send({ t: 'in.ku', code });
    const b = keysBar && keysBar.querySelector(`[data-code="${code}"]`);
    if (b) { b.classList.toggle('on', !!how); b.classList.toggle('stays', how === 'stays'); b.setAttribute('aria-pressed', String(!!how)); }
  }
  function usedMods() { for (const [code, how] of [...keysDown]) if (how === 'once') setMod(code, ''); }
  function letGoKeys() { for (const code of [...keysDown.keys()]) setMod(code, ''); }
  function press(code) { send({ t: 'in.kd', code, mods: 0 }); send({ t: 'in.ku', code }); }
  function nameKeys() {
    if (!keysBar) return;
    const own = { ControlLeft: mac ? '⌃' : 'Ctrl', AltLeft: mac ? '⌥' : 'Alt', MetaLeft: mac ? '⌘' : 'Win' };
    for (const code of Object.keys(own)) { const b = keysBar.querySelector(`[data-code="${code}"]`); if (b) b.textContent = own[code]; }
  }
  const part = (tag, id) => { const e = document.createElement(tag); e.id = id; e.hidden = true; return e; };
  function keysMade() {
    keysBar = part('div', 'keys');
    for (const [code, label] of KEYS) {
      const b = document.createElement('button');
      b.type = 'button'; b.tabIndex = -1; b.dataset.code = code; b.textContent = label;
      let timer = null, done = false;
      const end = () => {
        clearTimeout(timer); clearInterval(timer); timer = null;
        if (repeating) { repeating = false; usedMods(); }
      };
      b.addEventListener('pointerdown', (e) => {
        e.preventDefault(); // the field for the soft keyboard keeps the focus
        done = false;
        end();
        timer = setTimeout(() => {
          if (MODS[code]) { done = true; setMod(code, 'stays'); TD.haptic(); }
          else if (AGAIN.test(code)) { done = repeating = true; press(code); timer = setInterval(() => press(code), 60); }
        }, 450);
      });
      b.addEventListener('pointercancel', () => { done = true; end(); }); // the bar is being slid
      b.addEventListener('pointerleave', end);
      b.addEventListener('pointerup', () => {
        end();
        if (done) return;
        if (MODS[code]) return setMod(code, keysDown.has(code) ? '' : 'once');
        press(code);
      });
      keysBar.append(b);
    }
    alone(keysBar);
    keysBar.style.bottom = `${keysBottom}px`;
    document.body.append(keysBar);
    nameKeys();
  }
  function showKeys(on) {
    if (on && !keysBar) keysMade();
    if (keysBar) keysBar.hidden = !on;
    if (!on) letGoKeys();
    placeMouse();
  }
  // What touches it isn't a touch of the picture, and the field for the soft keyboard keeps the focus.
  function alone(e) {
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'mousedown', 'touchstart']) {
      e.addEventListener(type, (x) => { x.stopPropagation(); if (type === 'mousedown') x.preventDefault(); }, { passive: type !== 'mousedown' });
    }
  }

  // ---- after a click: does a text field have the keys there now? (Keyboard for text fields, on the Screen page) ----
  let askTimer = null;
  function askField() {
    if (!autoKeyboard) return;
    clearTimeout(askTimer);
    askTimer = setTimeout(() => send({ t: 'screen.field', n: ++asked }), 250); // the program there needs a moment
  }
  function clicked(m) {
    if (keysDown.size) usedMods();
    if (!m.b) askField();
  }

  // ---- the on-screen mouse (a setting of the Screen page) ----
  // It lies beside the pointer and goes along with it: slid, it moves the pointer, so no finger covers what is pointed
  // at. Its buttons are held as a mouse's are, and slid while held they drag.
  const mouseParts = new Map(); // pointerId -> {what, x, y, sx, sy, moved}
  const mouseHeld = new Set();
  const mousePush = {}; // how far past the edge of its screen it was pushed
  const mouseShown = () => mouseOn && inputAllowsCue && shareAllowsCue && !!drawn();
  function placeMouse() {
    const show = mouseShown();
    if (!mouse) { if (show) mouseMade(); else return; }
    if (mouse.hidden === show) { mouse.hidden = !show; if (!show) mouseCancel(); }
    if (!show) return;
    const r = drawn(), cur = cursorOf(activeCh);
    const x = r.x + cur.x * r.w, y = r.y + cur.y * r.h;
    const w = mouse.offsetWidth, h = mouse.offsetHeight, W = window.innerWidth, H = window.innerHeight - (keysBar && !keysBar.hidden ? window.innerHeight - keysBar.offsetTop : keysBottom);
    const right = x + 14 + w <= W, below = y + 14 + h <= H;
    mouse.style.transform = `translate(${right ? x + 14 : Math.max(0, x - 14 - w)}px, ${below ? y + 14 : Math.max(0, y - 14 - h)}px)`;
    mouseTip.style.transform = `translate(${x}px, ${y}px)`;
    mouseTip.hidden = false;
  }
  function mouseMove(dx, dy) {
    const r = drawn();
    if (!r) return;
    const g = speed * (1 + Math.min(1, Math.hypot(dx, dy) / 30));
    movePointer(mousePush, activeCh, (dx * g) / r.w, (dy * g) / r.h, r);
    followCursor();
    const cur = cursorOf(activeCh);
    sendAt(activeCh, cur.x, cur.y);
  }
  function mouseButton(b, down) {
    if (down === mouseHeld.has(b)) return;
    if (down) mouseHeld.add(b); else mouseHeld.delete(b);
    const el = mouse.querySelector(`[data-b="${b}"]`);
    if (el) el.classList.toggle('on', down);
    const cur = cursorOf(activeCh);
    sendOn(activeCh, { t: down ? 'in.md' : 'in.mu', x: cur.x, y: cur.y, b });
  }
  function mouseCancel() {
    if (!mouse) return;
    mouseParts.clear();
    for (const b of [...mouseHeld]) mouseButton(b, false);
    if (mouse.hidden) mouseTip.hidden = true;
  }
  function mouseMade() {
    mouse = part('div', 'mouse');
    mouseTip = part('div', 'mouse-tip');
    for (const b of [B.LEFT, B.RIGHT, B.MIDDLE]) { const i = document.createElement('i'); i.dataset.b = b; mouse.append(i); }
    alone(mouse);
    document.body.append(mouseTip, mouse);
    mouse.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const on = e.target.closest('[data-b]');
      const what = on ? Number(on.dataset.b) : -1; // -1: its body
      mouseParts.set(e.pointerId, { what, x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, moved: false });
      mouse.setPointerCapture(e.pointerId);
      if (what === B.LEFT || what === B.RIGHT) mouseButton(what, true);
    });
    mouse.addEventListener('pointermove', (e) => {
      const p = mouseParts.get(e.pointerId);
      if (!p) return;
      if (!p.moved) {
        if (Math.hypot(e.clientX - p.sx, e.clientY - p.sy) <= (p.what < 0 ? 3 : SLOP)) return;
        p.moved = true;
        p.x = e.clientX; p.y = e.clientY;
        return;
      }
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      p.x = e.clientX; p.y = e.clientY;
      if (p.what === B.MIDDLE) sendOn(activeCh, { t: 'in.wh', dx: 0, dy: dy * -4 });
      else mouseMove(dx, dy);
    });
    const mouseUp = (e) => {
      const p = mouseParts.get(e.pointerId);
      if (!mouseParts.delete(e.pointerId)) return;
      if (p.what === B.MIDDLE && !p.moved && e.type === 'pointerup') { mouseButton(B.MIDDLE, true); mouseButton(B.MIDDLE, false); }
      else if (p.what >= 0) mouseButton(p.what, false);
    };
    mouse.addEventListener('pointerup', mouseUp);
    mouse.addEventListener('pointercancel', mouseUp);
  }
  window.addEventListener('resize', placeMouse);

  setOverlay(t('Waiting for the computer…'));
  TD.ready();
})();
