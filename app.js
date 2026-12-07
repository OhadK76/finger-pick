/*
 * Finger Pick: everyone puts a finger on the screen, one gets picked.
 *
 * How it works:
 *   - Each finger gets a glowing, pulsing circle that follows it.
 *   - Once 2+ fingers have been down and unchanged for STABLE_MS, a short
 *     "spin-up" (suspense) plays, then a winner is revealed.
 *   - Lifting every finger after the result starts a new round.
 *
 * Secret modes (stored in localStorage):
 *   - "first"  (default): the winner is the earliest finger still on screen.
 *   - "random":           the winner is truly random.
 *   Both modes run the exact same code path and timing; only the one line
 *   that picks the winner differs.
 *
 * Secret toggle: hold ONE finger in the top-left corner for 3 seconds.
 * A tiny dot flashes in the top-right corner: teal = first, amber = random.
 */
(() => {
  'use strict';

  // ---------------------------------------------------------------- config
  const STABLE_MS = 2000;      // fingers unchanged this long -> start picking
  const SUSPENSE_MS = 900;     // spin-up animation before the reveal
  const REVEAL_MS = 1000;      // winner reveal animation
  const RESET_FADE_MS = 450;   // fade-out after everyone lifts
  const APPEAR_MS = 260;       // circle pop-in
  const VANISH_MS = 220;       // circle pop-out when a finger lifts

  const CORNER_HOLD_MS = 3000; // secret gesture hold time
  const CORNER_SIZE = 80;      // px from the safe-area corner
  const CORNER_SLOP = 30;      // px the finger may drift during the hold
  const MODE_KEY = 'fingerpick.mode';
  const MODE_DOT_COLOR = { first: '#2ee6c8', random: '#ffb020' };
  const MODE_DOT_MS = 1600;

  // Vivid finger colours (one per finger, no repeats while possible).
  const PALETTE = [
    '#ff3b5c', '#ffb800', '#2bd94a', '#1fa8ff', '#b04bff',
    '#ff7a1a', '#00e5d4', '#ff4fd8', '#c8ff2e', '#6e7bff'
  ];

  // --------------------------------------------------------------- helpers
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
  const easeInCubic = (t) => t * t * t;
  const easeOutBack = (t) => {
    const c1 = 1.70158, c3 = c1 + 1;
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
  };

  /** Cryptographically random integer in [0, n). */
  function randInt(n) {
    if (window.crypto && crypto.getRandomValues) {
      const buf = new Uint32Array(1);
      const limit = Math.floor(0x100000000 / n) * n; // avoid modulo bias
      do { crypto.getRandomValues(buf); } while (buf[0] >= limit);
      return buf[0] % n;
    }
    return Math.floor(Math.random() * n);
  }

  const rgbCache = {};
  function rgba(hex, a) {
    let c = rgbCache[hex];
    if (!c) {
      const n = parseInt(hex.slice(1), 16);
      c = rgbCache[hex] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    return `rgba(${c[0]},${c[1]},${c[2]},${a})`;
  }

  // ------------------------------------------------------------------ mode
  let mode = 'first';
  try { if (localStorage.getItem(MODE_KEY) === 'random') mode = 'random'; } catch (e) {}

  function toggleMode() {
    mode = mode === 'first' ? 'random' : 'first';
    try { localStorage.setItem(MODE_KEY, mode); } catch (e) {}
    modeDot = { color: MODE_DOT_COLOR[mode], start: performance.now() };
    Haptics.light();
  }

  // ----------------------------------------------------------------- sound
  // Everything is synthesized with Web Audio: no audio files.
  // iOS only allows audio after a user gesture, so unlock() runs on touches.
  const Sound = (() => {
    let ac = null, master = null, unlocked = false, riser = null;

    function unlock() {
      try {
        if (!ac) {
          const AC = window.AudioContext || window.webkitAudioContext;
          if (!AC) return;
          ac = new AC();
          master = ac.createGain();
          master.gain.value = 0.7;
          master.connect(ac.destination);
        }
        if (ac.state !== 'running') ac.resume().catch(() => {});
        if (!unlocked) {
          // Playing a silent buffer inside the gesture fully unlocks older iOS.
          const src = ac.createBufferSource();
          src.buffer = ac.createBuffer(1, 1, 22050);
          src.connect(master);
          src.start(0);
          unlocked = true;
        }
      } catch (e) { /* no audio, no problem */ }
    }

    const ok = () => ac && ac.state === 'running';

    /** One enveloped oscillator note. */
    function note(freq, delay, dur, type, gain, freqEnd) {
      const t0 = ac.currentTime + delay;
      const osc = ac.createOscillator();
      const g = ac.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t0);
      if (freqEnd) osc.frequency.exponentialRampToValueAtTime(freqEnd, t0 + dur);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(gain, t0 + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(g).connect(master);
      osc.start(t0);
      osc.stop(t0 + dur + 0.05);
    }

    /** Soft blip when a finger lands. */
    function tick() {
      if (!ok()) return;
      try { note(660, 0, 0.08, 'sine', 0.06, 990); } catch (e) {}
    }

    /** Rising tone during the suspense phase. */
    function startRiser(ms) {
      if (!ok()) return;
      stopRiser();
      try {
        const t0 = ac.currentTime, t1 = t0 + ms / 1000;
        const osc = ac.createOscillator();
        const lfo = ac.createOscillator();
        const lfoGain = ac.createGain();
        const g = ac.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(180, t0);
        osc.frequency.exponentialRampToValueAtTime(720, t1);
        lfo.frequency.setValueAtTime(6, t0);              // wobble speeds up
        lfo.frequency.linearRampToValueAtTime(22, t1);
        lfoGain.gain.value = 0.03;
        lfo.connect(lfoGain).connect(g.gain);
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.exponentialRampToValueAtTime(0.07, t1);
        osc.connect(g).connect(master);
        osc.start(t0); lfo.start(t0);
        osc.stop(t1 + 0.1); lfo.stop(t1 + 0.1);
        riser = { g, osc, lfo };
      } catch (e) {}
    }

    function stopRiser() {
      if (!riser || !ac) return;
      try {
        const t = ac.currentTime;
        riser.g.gain.cancelScheduledValues(t);
        riser.g.gain.setValueAtTime(riser.g.gain.value, t);
        riser.g.gain.linearRampToValueAtTime(0, t + 0.04);
        riser.osc.stop(t + 0.05);
        riser.lfo.stop(t + 0.05);
      } catch (e) {}
      riser = null;
    }

    /** Bright chord + low thump when the winner is revealed. */
    function chime() {
      stopRiser();
      if (!ok()) return;
      try {
        note(150, 0, 0.3, 'sine', 0.4, 50);
        [1046.5, 1318.5, 1568.0, 2093.0].forEach((f, i) =>
          note(f, i * 0.06, 0.9, 'triangle', 0.1));
      } catch (e) {}
    }

    return { unlock, tick, startRiser, stopRiser, chime };
  })();

  // --------------------------------------------------------------- haptics
  // Android: navigator.vibrate. iOS has no vibrate API; on iOS 18+ toggling a
  // hidden <input type="checkbox" switch> produces a system haptic tick.
  // Everything fails silently where unsupported.
  const Haptics = (() => {
    const canVibrate = typeof navigator.vibrate === 'function';
    let label = null;

    function iosTick() {
      try {
        if (!label) {
          label = document.createElement('label');
          label.className = 'haptic-label';
          label.setAttribute('aria-hidden', 'true');
          const input = document.createElement('input');
          input.type = 'checkbox';
          input.setAttribute('switch', '');
          input.tabIndex = -1;
          label.appendChild(input);
          document.body.appendChild(label);
        }
        label.click();
      } catch (e) {}
    }

    function buzz(pattern, iosTicks) {
      if (canVibrate) {
        try { navigator.vibrate(pattern); } catch (e) {}
      } else {
        for (let i = 0; i < iosTicks; i++) setTimeout(iosTick, i * 110);
      }
    }

    return {
      light: () => buzz(12, 1),
      select: () => buzz([45, 70, 90], 2)
    };
  })();

  // ------------------------------------------------------------ wake lock
  // Keep the screen on while the app is in use (where supported).
  let wakeLock = null, wakePending = false;
  function keepAwake() {
    if (!('wakeLock' in navigator) || wakeLock || wakePending) return;
    wakePending = true;
    navigator.wakeLock.request('screen')
      .then((l) => { wakeLock = l; l.addEventListener('release', () => { wakeLock = null; }); })
      .catch(() => {})
      .finally(() => { wakePending = false; });
  }

  // ---------------------------------------------------------------- canvas
  const canvas = document.getElementById('stage');
  const ctx = canvas.getContext('2d');
  const probe = document.getElementById('safe-probe');
  let W = 0, H = 0, baseR = 50;
  const safe = { top: 0, right: 0, bottom: 0, left: 0 };

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    W = window.innerWidth;
    H = window.innerHeight;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    baseR = clamp(Math.min(W, H) * 0.12, 40, 70);
    const cs = getComputedStyle(probe);
    safe.top = parseFloat(cs.paddingTop) || 0;
    safe.right = parseFloat(cs.paddingRight) || 0;
    safe.bottom = parseFloat(cs.paddingBottom) || 0;
    safe.left = parseFloat(cs.paddingLeft) || 0;
  }
  window.addEventListener('resize', resize);
  window.addEventListener('orientationchange', () => setTimeout(resize, 150));
  resize();

  // ----------------------------------------------------------------- state
  /** Fingers currently on screen, by touch identifier. */
  const fingers = new Map();
  /** Circles of lifted fingers, animating out. */
  const ghosts = [];
  let seq = 0;                // increases on every new finger: lower = earlier
  let phase = 'waiting';      // 'waiting' | 'suspense' | 'result'
  let phaseStart = 0;
  let stableTimer = 0, suspenseTimer = 0;
  let winner = null;          // finger object (kept even after it lifts)
  let losers = [];
  let fade = null;            // previous result fading out
  let modeDot = null;
  let corner = null;          // secret gesture in progress

  /** Pick a colour no current finger is using (random among free ones). */
  function pickColor() {
    const used = new Set([...fingers.values()].map((f) => f.color));
    const free = PALETTE.filter((c) => !used.has(c));
    const pool = free.length ? free : PALETTE;
    return pool[randInt(pool.length)];
  }

  function addFinger(t, now) {
    fingers.set(t.identifier, {
      id: t.identifier,
      x: t.clientX,
      y: t.clientY,
      color: pickColor(),
      order: seq++,
      born: now,
      wobble: Math.random() * Math.PI * 2  // per-finger pulse offset
    });
  }

  function removeFinger(id, now) {
    const f = fingers.get(id);
    if (!f) return false;
    fingers.delete(id);
    if (phase !== 'result') ghosts.push({ f, died: now });
    return true;
  }

  /**
   * THE PICK. Called at the exact same moment in both modes, so timing and
   * animation are identical; only the choice differs.
   */
  function chooseWinner() {
    const list = [...fingers.values()];
    if (mode === 'random') return list[randInt(list.length)];
    // Earliest finger that is still on the screen.
    return list.reduce((a, b) => (a.order < b.order ? a : b));
  }

  /** Any finger added or removed: cancel a pick in progress, restart the timer. */
  function fingersChanged() {
    if (phase === 'suspense') {
      phase = 'waiting';
      Sound.stopRiser();
    }
    clearTimeout(stableTimer);
    clearTimeout(suspenseTimer);
    if (phase === 'waiting' && fingers.size >= 2) {
      stableTimer = setTimeout(startSuspense, STABLE_MS);
    }
  }

  function startSuspense() {
    if (fingers.size < 2) return;
    phase = 'suspense';
    phaseStart = performance.now();
    Sound.startRiser(SUSPENSE_MS);
    suspenseTimer = setTimeout(reveal, SUSPENSE_MS);
  }

  function reveal() {
    if (fingers.size < 2) { phase = 'waiting'; return; }
    winner = chooseWinner();
    losers = [...fingers.values()].filter((f) => f !== winner);
    ghosts.length = 0;
    phase = 'result';
    phaseStart = performance.now();
    Sound.chime();
    Haptics.select();
  }

  /** Everyone lifted after a result: fade it out and start over. */
  function endRound() {
    if (winner) fade = { winner, start: performance.now() };
    resetAll();
  }

  function resetAll() {
    clearTimeout(stableTimer);
    clearTimeout(suspenseTimer);
    cancelCorner();
    Sound.stopRiser();
    phase = 'waiting';
    winner = null;
    losers = [];
    fingers.clear();
  }

  // ---------------------------------------------------- secret corner hold
  function inCorner(x, y) {
    return x <= safe.left + CORNER_SIZE && y <= safe.top + CORNER_SIZE;
  }

  function cancelCorner() {
    if (corner) clearTimeout(corner.timer);
    corner = null;
  }

  function maybeStartCorner() {
    cancelCorner();
    if (phase !== 'waiting' || fingers.size !== 1) return;
    const f = fingers.values().next().value;
    if (!inCorner(f.x, f.y)) return;
    corner = {
      id: f.id, x0: f.x, y0: f.y,
      timer: setTimeout(() => {
        const ok = corner && phase === 'waiting' && fingers.size === 1 && fingers.has(corner.id);
        corner = null;
        if (ok) toggleMode();
      }, CORNER_HOLD_MS)
    };
  }

  // --------------------------------------------------------- touch events
  /** Drop any finger the browser no longer reports (missed touchend etc.). */
  function reconcile(e, now) {
    const live = new Set();
    for (const t of e.touches) live.add(t.identifier);
    let removed = false;
    for (const id of [...fingers.keys()]) {
      if (!live.has(id)) removed = removeFinger(id, now) || removed;
    }
    return removed;
  }

  function onTouchStart(e) {
    e.preventDefault();
    Sound.unlock();
    keepAwake();
    const now = performance.now();
    const removed = reconcile(e, now);

    // Once a winner is shown, extra fingers are ignored until everyone lifts.
    if (phase === 'result') return;

    let added = false;
    for (const t of e.changedTouches) {
      if (!fingers.has(t.identifier)) { addFinger(t, now); added = true; }
    }
    if (added) Sound.tick();
    if (added || removed) fingersChanged();
    maybeStartCorner();
  }

  function onTouchMove(e) {
    e.preventDefault();
    for (const t of e.changedTouches) {
      const f = fingers.get(t.identifier);
      if (!f) continue;
      f.x = t.clientX;
      f.y = t.clientY;
      if (corner && corner.id === f.id &&
          Math.hypot(f.x - corner.x0, f.y - corner.y0) > CORNER_SLOP) cancelCorner();
    }
  }

  function onTouchEnd(e) {
    e.preventDefault();
    Sound.unlock(); // iOS also accepts touchend as the unlocking gesture
    const now = performance.now();
    let removed = false;
    for (const t of e.changedTouches) removed = removeFinger(t.identifier, now) || removed;
    removed = reconcile(e, now) || removed;
    cancelCorner();

    if (phase === 'result') {
      if (e.touches.length === 0) endRound();
      return;
    }
    if (removed) fingersChanged();
    // Note: iPhones track about 5 touches. A 6th finger makes iOS cancel all
    // of them (touchcancel), which lands here and simply clears the board.
  }

  const opts = { passive: false };
  document.addEventListener('touchstart', onTouchStart, opts);
  document.addEventListener('touchmove', onTouchMove, opts);
  document.addEventListener('touchend', onTouchEnd, opts);
  document.addEventListener('touchcancel', onTouchEnd, opts);

  // Block remaining browser gestures (iOS pinch, context menu, double-click).
  ['gesturestart', 'gesturechange', 'gestureend', 'contextmenu', 'dblclick', 'selectstart']
    .forEach((type) => document.addEventListener(type, (e) => e.preventDefault(), opts));

  // App switched away: touches are lost, so start clean when we come back.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { resetAll(); ghosts.length = 0; fade = null; }
  });

  // -------------------------------------------------------------- drawing
  let pulsePhase = 0;   // shared pulse clock (radians)
  let spin = 0;         // suspense ring rotation (radians)
  let lastFrame = performance.now();

  function circle(x, y, r) {
    ctx.beginPath();
    ctx.arc(x, y, Math.max(0, r), 0, Math.PI * 2);
  }

  /** Current pulse factor for a finger (around 1.0). */
  const pulse = (f, amount) => 1 + amount * Math.sin(pulsePhase + f.wobble);

  /** Glowing ring + core for one finger. */
  function drawFinger(x, y, r, color, alpha) {
    if (r <= 0 || alpha <= 0) return;
    const glow = ctx.createRadialGradient(x, y, r * 0.4, x, y, r * 2);
    glow.addColorStop(0, rgba(color, 0.5 * alpha));
    glow.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = glow;
    circle(x, y, r * 2);
    ctx.fill();

    ctx.fillStyle = rgba(color, 0.9 * alpha);
    circle(x, y, r * 0.62);
    ctx.fill();

    ctx.strokeStyle = rgba(color, alpha);
    ctx.lineWidth = r * 0.14;
    circle(x, y, r);
    ctx.stroke();
  }

  /** Winner reveal: colour flood + black halo + enlarged winner circle. */
  function drawResult(w, t, now, loserList) {
    const growT = easeOutBack(clamp(t / 0.45, 0, 1));
    const wr = baseR * (1 + 0.35 * growT) * pulse(w, 0.05);

    const floodT = easeOutCubic(clamp((t - 0.12) / 0.88, 0, 1));
    if (floodT > 0) {
      const maxR = Math.hypot(Math.max(w.x, W - w.x), Math.max(w.y, H - w.y)) + 20;
      ctx.fillStyle = w.color;
      circle(w.x, w.y, floodT * maxR);
      ctx.fill();
      ctx.fillStyle = '#000';
      circle(w.x, w.y, wr * 1.75);
      ctx.fill();
    }

    for (const l of loserList) {
      const s = 1 - easeInCubic(clamp(t / 0.35, 0, 1));
      drawFinger(l.x, l.y, baseR * s * pulse(l, 0.07), l.color, s);
    }
    drawFinger(w.x, w.y, wr, w.color, 1);
  }

  function draw(now) {
    const dt = Math.min(0.05, (now - lastFrame) / 1000);
    lastFrame = now;

    // Pulse speeds up during the suspense phase (same for every finger).
    let freq = 1.1;
    if (phase === 'suspense') freq = 1.1 + 4 * clamp((now - phaseStart) / SUSPENSE_MS, 0, 1);
    pulsePhase += dt * freq * Math.PI * 2;

    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);

    // Previous result fading away.
    if (fade) {
      const k = 1 - (now - fade.start) / RESET_FADE_MS;
      if (k <= 0) fade = null;
      else {
        ctx.globalAlpha = k;
        drawResult(fade.winner, 1, now, []);
        ctx.globalAlpha = 1;
      }
    }

    if (phase === 'result') {
      drawResult(winner, clamp((now - phaseStart) / REVEAL_MS, 0, 1), now, losers);
    } else {
      // Lifted fingers popping out.
      for (let i = ghosts.length - 1; i >= 0; i--) {
        const g = ghosts[i];
        const s = 1 - (now - g.died) / VANISH_MS;
        if (s <= 0) { ghosts.splice(i, 1); continue; }
        drawFinger(g.f.x, g.f.y, baseR * s, g.f.color, s);
      }

      // Suspense: a spinning arc around every finger, accelerating.
      let st = 0;
      if (phase === 'suspense') {
        st = clamp((now - phaseStart) / SUSPENSE_MS, 0, 1);
        spin += dt * (4 + 18 * st);
      }

      for (const f of fingers.values()) {
        const appear = easeOutBack(clamp((now - f.born) / APPEAR_MS, 0, 1));
        const r = baseR * appear * pulse(f, 0.07);
        drawFinger(f.x, f.y, r, f.color, clamp(appear, 0, 1));
        if (st > 0) {
          ctx.strokeStyle = rgba(f.color, 0.4 + 0.6 * st);
          ctx.lineWidth = 3 + 3 * st;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.arc(f.x, f.y, r * 1.45, spin, spin + 0.6 + 4.2 * st);
          ctx.stroke();
        }
      }
    }

    // Secret mode confirmation: tiny dot in the top-right corner.
    if (modeDot) {
      const t = now - modeDot.start;
      if (t > MODE_DOT_MS) modeDot = null;
      else {
        const a = Math.min(1, t / 150, (MODE_DOT_MS - t) / 400);
        ctx.fillStyle = rgba(modeDot.color, a);
        circle(W - safe.right - 10, safe.top + 10, 2.5);
        ctx.fill();
      }
    }
  }

  function frame(now) {
    draw(now);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // -------------------------------------------------------- offline support
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    });
  }
})();
