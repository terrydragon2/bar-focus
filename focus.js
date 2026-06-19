/* =============================================================================
 * Bar Focus — focus.js
 * A gentle, gamified "study-focus" game for Dianne. Registers the Focus tab via
 * BF.registerTab('focus', …) and exposes window.Focus = { start, stop, state }.
 *
 * Plain <script> (NO ES module / NO import). 100% offline & same-origin: the
 * artwork is hand-drawn inline SVG (no <img>, no external URL, no font fetch),
 * and the ONLY globals this file touches are window.BF (the app runtime it is a
 * guest of) and window.Focus (its own small public surface).
 *
 * ---------------------------------------------------------------------------
 * THE GAME (kind, not punishing)
 * ---------------------------------------------------------------------------
 *   You start a focus session for a chosen length (or "match my study block").
 *   A little crew of ORIGINAL round yellow helpers — and, once you've earned it,
 *   their taller goggled leader — keep you company while you work.
 *
 *   The single rule: STAY IN THE APP. Leaving the app (switching apps, locking
 *   the phone, going to the home screen, opening another browser tab) tells the
 *   helpers you've left and, after a short grace period, this session's helpers
 *   wander off (FAIL). Make it to the end without leaving and the crew grows and
 *   your clean-streak ticks up (SUCCESS). After 30 COMPLETED sessions in total
 *   (cumulative, NOT 30-in-a-row — a slip resets the streak counter but never the
 *   leader's progress) the leader joins for good, and every session after that
 *   grows the crew again.
 *
 *   A FAIL is never harsh: a soft, encouraging line, the streak resets to 0, and
 *   you're invited to start again. Nothing about her real study progress is
 *   touched — this is just the focus game.
 *
 * ---------------------------------------------------------------------------
 * STATE MACHINE
 * ---------------------------------------------------------------------------
 *   IDLE ──start()──▶ RUNNING ──reach plannedMin──▶ SUCCESS ──(reset)──▶ IDLE
 *                       │
 *                       ├─ app hidden ≳2s (debounced) ─▶ FAIL ─(reset)─▶ IDLE
 *                       └─ stop()/give-up ─────────────▶ FAIL ─(reset)─▶ IDLE
 *
 *   TRUTH = (now - active.startTs). We NEVER trust a background setInterval to
 *   have ticked (iOS Safari suspends timers for backgrounded/locked pages); on
 *   every BF.onAppVisible we recompute elapsed from wall-clock and, if the
 *   planned time already elapsed while we were away AND we never tripped a
 *   hidden-FAIL, we award the SUCCESS. The foreground interval is only for the
 *   on-screen clock + animation cosmetics.
 *
 * ---------------------------------------------------------------------------
 * LEAVE-DETECTION  →  visibilitychange / pagehide / blur
 * ---------------------------------------------------------------------------
 *   We subscribe via BF.onAppHidden(cb) / BF.onAppVisible(cb), which app.js
 *   wires to the browser's visibilitychange (document.hidden), pagehide, and
 *   window blur events (the contract says so). On iOS, switching apps / locking
 *   fires visibilitychange→hidden (and pagehide on a full suspend); that is our
 *   "she left" signal. We start a ~2s timer on hide; if she returns before it
 *   fires (a momentary blur, a notification glance) nothing happens. If it
 *   fires, the session FAILs. We also persist active.startTs so that even a hard
 *   suspend+reload mid-session is judged correctly from wall-clock on next load.
 * ========================================================================== */
(function () {
  'use strict';

  // The app runtime. focus.js is a guest of app.js; if BF is somehow missing we
  // degrade to a no-op rather than throwing (keeps the rest of the app alive).
  var BF = (typeof window !== 'undefined') ? window.BF : null;

  // ---- tuning constants -----------------------------------------------------
  var LEAVE_GRACE_MS = 2000;     // ~2s debounce before a hide becomes a FAIL
  var LEADER_AT = 30;            // CUMULATIVE completed sessions to unlock the leader
  var TICK_MS = 1000;            // foreground clock/animation tick (cosmetic only)
  var MIN_MINUTES = 5;           // shortest pickable session
  var MAX_MINUTES = 240;         // safety clamp on any planned length
  var MAX_HELPERS_SHOWN = 5;     // <= ~6 animated nodes (helpers); +1 leader = 6
  var DEFAULT_MINUTES = 25;

  // ---- the optional iOS "Study Focus" nudges --------------------------------
  // She uses her phone normally between sessions, so the reminder to switch on
  // her iOS Study Focus rides WITH each study session (on at start, off at end)
  // instead of only firing at night. The app can't toggle iOS Focus itself; this
  // is just a gentle, skippable in-app nudge. Kept short on purpose.
  var SF_ON_NOTE = 'Quick lang, babe — Turn on your Study Focus now so the other apps stay tahimik while you work.';
  var SF_OFF_NOTE = 'Okay, tapos na — Turn off your Study Focus and unblock your apps. Free ka na hanggang sa susunod na session.';

  // Preset session lengths offered in the UI.
  var PRESETS = [
    { min: 25, label: '25 min', sub: 'a quick sprint' },
    { min: 50, label: '50 min', sub: 'one deep block' },
    { min: 90, label: '90 min', sub: 'isang buong reviewer block' }
  ];

  // ---- module-local runtime (NOT persisted) ---------------------------------
  var PHASE = { IDLE: 'IDLE', RUNNING: 'RUNNING', SUCCESS: 'SUCCESS', FAIL: 'FAIL' };
  var phase = PHASE.IDLE;
  var tickHandle = null;     // foreground setInterval handle
  var leaveTimer = null;     // the ~2s hide->FAIL debounce timer
  var rootEl = null;         // the tab's mount node (set in render)
  var lastResult = null;     // {ok, plannedMin, gained, leaderJustUnlocked} for the result screen
  var subscribed = false;    // guard so we only wire BF hide/visible once

  // ---- prayer view-state (NOT part of the IDLE/RUNNING/SUCCESS/FAIL machine) -
  // pendingStart holds the start() options while we show the before-study prayer
  // interstitial; if it's set we render the prayer instead of the start cards.
  // prayerThisSession is captured at the moment a session begins so the AFTER
  // prayer on the success screen matches what we decided for the BEFORE prayer
  // (one decision per session — important for mode:'daily').
  var pendingStart = null;   // {minutes}|{matchBlock} while the before-prayer shows
  var prayerThisSession = false;

  // =====================================================================
  //  PERSISTED STATE  —  BF.state.focus
  //  { creatures, cleanStreak, leaderUnlocked, onboarded,
  //    active: { startTs, plannedMin, kind } | null,
  //    totals: { sessions, completed } }
  // =====================================================================
  function defaultsFocus() {
    return {
      creatures: 1,          // she starts with one little helper
      cleanStreak: 0,
      leaderUnlocked: false,
      onboarded: false,
      active: null,
      totals: { sessions: 0, completed: 0 }
    };
  }

  // Read (and self-heal) the persisted slice. Never throws; always returns a
  // well-shaped object that is the SAME reference stored on BF.state.focus, so
  // mutations + BF.save() persist.
  function fs() {
    var d = defaultsFocus();
    if (!BF || !BF.state || typeof BF.state !== 'object') return d;
    var f = BF.state.focus;
    if (!f || typeof f !== 'object') {
      BF.state.focus = d;
      return d;
    }
    // coerce each field defensively (a bad persisted value must never break us)
    f.creatures = clampInt(f.creatures, 0, 9999, d.creatures);
    f.cleanStreak = clampInt(f.cleanStreak, 0, 99999, 0);
    f.leaderUnlocked = !!f.leaderUnlocked;
    f.onboarded = !!f.onboarded;
    if (f.active && typeof f.active === 'object') {
      var st = numOr(f.active.startTs, null);
      var pm = clampInt(f.active.plannedMin, MIN_MINUTES, MAX_MINUTES, null);
      if (st == null || pm == null) {
        f.active = null;            // garbage active block -> treat as no session
      } else {
        f.active = { startTs: st, plannedMin: pm, kind: (f.active.kind || 'preset') };
      }
    } else {
      f.active = null;
    }
    if (!f.totals || typeof f.totals !== 'object') f.totals = { sessions: 0, completed: 0 };
    f.totals.sessions = clampInt(f.totals.sessions, 0, 1e9, 0);
    f.totals.completed = clampInt(f.totals.completed, 0, 1e9, 0);
    return f;
  }

  function clampInt(v, lo, hi, dflt) {
    v = Math.round(+v);
    if (!isFinite(v)) return dflt;
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
  }
  function numOr(v, dflt) {
    v = +v;
    return isFinite(v) ? v : dflt;
  }
  function save() { try { if (BF && BF.save) BF.save(); } catch (e) {} }

  // =====================================================================
  //  PRAYERS  (PRAYER CONTRACT)
  //  Source of text: window.__PLAN__.prayers = { before:{title,author,lines:[]},
  //  after:{...} } — embedded VERBATIM by the build. We NEVER write/alter it.
  //  Mode + bookkeeping live in BF.state.prayer = { mode, lastShownDay }, owned
  //  by app.js (settings + the 🙏 Prayers view). Both partners may load before
  //  or after us, so EVERY access here is defensive: missing prayers => we just
  //  don't show one (sessions still start/complete); missing/odd state.prayer =>
  //  we self-heal to the contract default ('session') without clobbering app.js.
  // =====================================================================
  // Default is 'session' (USER DECISION, finalization notes #11): the before/after
  // prayers bookend EVERY focus session unless she dials it back in Settings.
  var PRAYER_DEFAULT_MODE = 'session';
  var PRAYER_MODES = { daily: 1, session: 1, off: 1 };

  // Read the verbatim prayer block (or null). Validates shape; never throws.
  function prayers() {
    var plan = (typeof window !== 'undefined') ? window.__PLAN__ : null;
    var p = plan && plan.prayers;
    return (p && typeof p === 'object') ? p : null;
  }
  function onePrayer(which) {
    var p = prayers();
    var one = p && p[which];
    if (!one || typeof one !== 'object') return null;
    var lines = Array.isArray(one.lines) ? one.lines : null;
    if (!lines) return null;
    return { title: one.title || '', author: one.author || '', lines: lines };
  }
  function hasPrayers() { return !!(onePrayer('before') || onePrayer('after')); }

  // BF.state.prayer accessor — returns the SAME reference stored on the live
  // state (so a mode write here persists), self-healing a bad/absent slice to
  // the contract default. If BF.state is unavailable we hand back a throwaway
  // object so callers never crash; nothing is persisted in that (degraded) case.
  function ps() {
    if (!BF || !BF.state || typeof BF.state !== 'object') {
      return { mode: PRAYER_DEFAULT_MODE, lastShownDay: null };
    }
    var p = BF.state.prayer;
    if (!p || typeof p !== 'object') {
      p = { mode: PRAYER_DEFAULT_MODE, lastShownDay: null };
      BF.state.prayer = p;
      return p;
    }
    if (!PRAYER_MODES[p.mode]) p.mode = PRAYER_DEFAULT_MODE;
    if (typeof p.lastShownDay !== 'string') p.lastShownDay = null;
    return p;
  }
  function prayerMode() { return ps().mode; }
  function ankiDay() {
    try { return (BF && BF.ankiDayISO) ? BF.ankiDayISO() : null; } catch (e) { return null; }
  }

  // Should THIS session show prayers? off => never; session => always; daily =>
  // only the first session of the anki-day (compared via lastShownDay). Requires
  // that at least one prayer text actually exists.
  function shouldShowPrayerForNewSession() {
    if (!hasPrayers()) return false;
    var mode = prayerMode();
    if (mode === 'off') return false;
    if (mode === 'session') return true;
    // 'daily'
    var today = ankiDay();
    if (!today) return true;                 // no clock truth -> err toward showing
    return ps().lastShownDay !== today;
  }
  // Record that we've shown the daily prayer for today (no-op for other modes).
  function markPrayerShownIfDaily() {
    if (prayerMode() !== 'daily') return;
    var today = ankiDay();
    if (!today) return;
    var p = ps();
    if (p.lastShownDay !== today) { p.lastShownDay = today; save(); }
  }

  // =====================================================================
  //  TIME TRUTH
  // =====================================================================
  function now() { return Date.now(); }
  function elapsedMs() {
    var f = fs();
    if (!f.active) return 0;
    var e = now() - f.active.startTs;
    return e < 0 ? 0 : e;            // clock skew guard
  }
  function plannedMs() {
    var f = fs();
    return f.active ? f.active.plannedMin * 60000 : 0;
  }
  function remainingMs() {
    var r = plannedMs() - elapsedMs();
    return r < 0 ? 0 : r;
  }
  function isDone() {
    var f = fs();
    return !!f.active && elapsedMs() >= plannedMs();
  }

  // =====================================================================
  //  STATE TRANSITIONS
  // =====================================================================

  // requestStart(opts): the UI entry point. If the before-study prayer is due for
  // this session (per BF.state.prayer.mode) we stash the options and show the
  // "Pray, then begin" interstitial; otherwise we start right away. Either path
  // ends in start(). Returns true if a session began synchronously.
  function requestStart(opts) {
    if (phase === PHASE.RUNNING) return false;
    if (shouldShowPrayerForNewSession()) {
      pendingStart = opts || {};
      renderInto(rootEl);          // shows the before-prayer screen
      return false;
    }
    return start(opts);
  }

  // start(opts): opts = { minutes } | { matchBlock:true }. Returns true if a
  // session actually began. IDLE -> RUNNING. The before-prayer interstitial (if
  // any) has already been shown/skipped by the time we get here.
  function start(opts) {
    opts = opts || {};
    if (phase === PHASE.RUNNING) return false;   // already running; ignore
    var minutes = resolveMinutes(opts);
    if (!(minutes >= MIN_MINUTES)) minutes = DEFAULT_MINUTES;
    minutes = clampInt(minutes, MIN_MINUTES, MAX_MINUTES, DEFAULT_MINUTES);

    // Decide prayers ONCE per session so the after-prayer on success matches the
    // before-prayer we showed (matters for mode:'daily'). Capture before we mark
    // today as shown.
    prayerThisSession = shouldShowPrayerForNewSession();
    pendingStart = null;

    var f = fs();
    f.active = {
      startTs: now(),
      plannedMin: minutes,
      kind: (opts.matchBlock ? 'block' : 'preset')
    };
    f.totals.sessions += 1;
    phase = PHASE.RUNNING;
    lastResult = null;
    clearLeaveTimer();
    // If a daily prayer was due, today is now "prayed" so the next session today
    // won't re-prompt. (No-op unless mode==='daily'.)
    if (prayerThisSession) markPrayerShownIfDaily();
    save();
    startTick();
    renderInto(rootEl);
    // One brief toast at the top of the session: keep the app up, and (if you use
    // it) flip on your Study Focus. The running screen keeps the same reminder in
    // view, so this is a nudge, not the only place she sees it.
    safeToast('Tara, andito na tayo — keep Bar Focus on the screen, ' + minutes + ' min to go. Turn on your Study Focus now. Kaya mo ’to.');
    return true;
  }

  // stop(): manual give-up. RUNNING -> FAIL (creatures die, kindly).
  function stop() {
    if (phase !== PHASE.RUNNING) return false;
    fail('gaveup');
    return true;
  }

  // SUCCESS: reached plannedMin without leaving.
  function succeed() {
    if (phase !== PHASE.RUNNING) return;
    var f = fs();
    var planned = f.active ? f.active.plannedMin : DEFAULT_MINUTES;
    f.creatures = clampInt(f.creatures + 1, 0, 9999, f.creatures + 1);
    f.cleanStreak += 1;
    f.totals.completed += 1;
    // Leader unlock is CUMULATIVE: it's the 30th finished session overall, not 30
    // in a row. A slip resets the streak counter (still shown, as a nice run to
    // chase) but never pushes the leader out of reach. So the leader is guaranteed
    // by her 30th completed session no matter how the road there went.
    var leaderJustUnlocked = false;
    if (!f.leaderUnlocked && f.totals.completed >= LEADER_AT) {
      f.leaderUnlocked = true;
      leaderJustUnlocked = true;
    }
    f.active = null;
    phase = PHASE.SUCCESS;
    lastResult = { ok: true, plannedMin: planned, gained: 1, leaderJustUnlocked: leaderJustUnlocked };
    stopTick();
    clearLeaveTimer();
    save();
    renderInto(rootEl);
    safeToast((leaderJustUnlocked
      ? 'Tapos na — and look, dumating na ang leader mo! That’s 30 finished sessions. Ang galing mo talaga, babe. '
      : 'Tapos! Lumaki ang crew mo. Clean streak: ' + f.cleanStreak + '. Ang galing mo! ')
      + 'Turn off your Study Focus and unblock your apps.');
  }

  // FAIL: she left (hidden too long) or gave up. RUNNING -> FAIL.
  // reason ∈ {'left','gaveup'}. Kind messaging; streak resets; THIS session's
  // helpers "wander off" (creatures stay at >=1 so the scene is never empty).
  function fail(reason) {
    if (phase !== PHASE.RUNNING) return;
    var f = fs();
    var planned = f.active ? f.active.plannedMin : DEFAULT_MINUTES;
    f.cleanStreak = 0;
    f.active = null;
    // The helpers from THIS session wander off. We keep at least one so she is
    // never staring at an empty meadow — the crew regrows on the next success.
    f.creatures = clampInt(f.creatures - 1, 1, 9999, 1);
    phase = PHASE.FAIL;
    lastResult = { ok: false, plannedMin: planned, reason: (reason || 'left') };
    stopTick();
    clearLeaveTimer();
    save();
    renderInto(rootEl);
    safeToast((reason === 'gaveup'
      ? 'Pahinga muna — okay lang ’yan. '
      : 'Naglakad-lakad ang helpers nung umalis sa screen ang app. Huwag mag-alala, isa pang round tayo. ')
      + 'Turn off your Study Focus and unblock your apps.');
  }

  // Reset the result screen back to IDLE (start-a-session view).
  function toIdle() {
    if (phase === PHASE.RUNNING) return;
    phase = PHASE.IDLE;
    lastResult = null;
    renderInto(rootEl);
  }

  // Resolve the session length she actually picked. "Match my study block" wins
  // first; otherwise we take the chosen length from EITHER opts.minutes (the UI
  // presets / custom field) OR opts.plannedMin (the key anki.js sends through
  // Focus.start). We must honor whatever she chose — a 120 picked here has to RUN
  // for 120, not silently fall back to the 25-minute default. Only a genuinely
  // missing/garbage value lands on DEFAULT_MINUTES.
  function resolveMinutes(opts) {
    if (opts && opts.matchBlock) {
      var m = studyBlockMinutes();
      if (m >= MIN_MINUTES) return m;
      return DEFAULT_MINUTES;
    }
    var chosen = null;
    if (opts) {
      if (opts.minutes != null) chosen = opts.minutes;
      else if (opts.plannedMin != null) chosen = opts.plannedMin;
    }
    return clampInt(chosen, MIN_MINUTES, MAX_MINUTES, DEFAULT_MINUTES);
  }

  // =====================================================================
  //  "MATCH MY STUDY BLOCK"  (reads the plan via BF, read-only)
  //  Find the horarium row she's in (or the next study row today) and use its
  //  duration. Falls back to a sensible default if the plan is unavailable.
  // =====================================================================
  var STUDY_ROW_TYPES = { 't-rev': 1, 't-qa': 1, 't-cod': 1, 't-ank': 1, 't-lec': 1 };

  function studyBlockMinutes() {
    try {
      var iso = BF && BF.todayISO ? BF.todayISO() : null;
      if (!iso) return 0;
      var loc = BF.locate ? BF.locate(iso) : null;
      var rows = (loc && loc.horarium && loc.horarium.rows) ? loc.horarium.rows : null;
      // The contract's horaria are lists of [type,time,title,note,tag]; BF.locate
      // may hand either that raw form or an object form. Normalise both.
      if (!rows) rows = pickHoraria(iso);
      if (!rows || !rows.length) return 0;
      var nowMin = nowMinutesLocal(iso);
      var best = 0;
      for (var i = 0; i < rows.length; i++) {
        var r = normRow(rows[i]);
        if (!r || !STUDY_ROW_TYPES[r.t]) continue;
        var span = rowSpanMinutes(r.time);
        if (span <= 0) continue;
        // prefer the row that contains "now"; else remember the first study row
        var s = startMinutes(r.time);
        if (s != null && nowMin != null && nowMin >= s && nowMin < s + span) {
          var rem = (s + span) - nowMin;
          return clampInt(rem, MIN_MINUTES, MAX_MINUTES, span);
        }
        if (!best) best = span;
      }
      return clampInt(best, MIN_MINUTES, MAX_MINUTES, DEFAULT_MINUTES);
    } catch (e) {
      return 0;
    }
  }

  // Best-effort horaria fetch straight from window.__PLAN__ if BF.locate didn't
  // give us rows. Read-only; tolerant of both {weekday,sat,sun} and {WEEKDAY,...}.
  function pickHoraria(iso) {
    var plan = (typeof window !== 'undefined') ? window.__PLAN__ : null;
    if (!plan || !plan.horaria) return null;
    var h = plan.horaria;
    var d = isoDow(iso); // 0=Sun..6=Sat
    var key = (d === 0) ? ['sun', 'SUN'] : (d === 6) ? ['sat', 'SAT'] : ['weekday', 'WEEKDAY'];
    return h[key[0]] || h[key[1]] || null;
  }
  function normRow(r) {
    if (!r) return null;
    if (Array.isArray(r)) return { t: r[0], time: r[1], title: r[2], note: r[3], tag: r[4] };
    if (typeof r === 'object') return { t: r.t || r.type, time: r.time, title: r.title, note: r.note, tag: r.tag };
    return null;
  }
  function isoDow(iso) {
    var p = String(iso || '').split('-');
    var dt = new Date(+p[0], (+p[1]) - 1, +p[2]);
    return dt.getDay();
  }
  function nowMinutesLocal(iso) {
    // only meaningful when viewing the real current local day
    var d = new Date();
    var todayIso = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    if (iso !== todayIso) return null;
    return d.getHours() * 60 + d.getMinutes();
  }
  // Parse a single clock time like "4:30", "~9:00", "10:00" into minutes since
  // midnight, honouring this schedule's PM rollover (1:00–7:45 written without an
  // am/pm marker are morning EXCEPT the afternoon 1:00–3:00 block). We keep it
  // simple and robust: hours 1–3 are treated as PM (13:00–15:00) since the day
  // begins at 4:00 and lunch is at noon.
  function startMinutes(timeStr) {
    if (!timeStr) return null;
    var head = String(timeStr).split(/[–-]/)[0].trim().replace(/^~/, '');
    if (/evening/i.test(head)) return 19 * 60;
    var m = head.match(/(\d{1,2})(?::(\d{2}))?/);
    if (!m) return null;
    var h = +m[1], mi = m[2] ? +m[2] : 0;
    if (h >= 1 && h <= 3) h += 12;     // afternoon block
    return h * 60 + mi;
  }
  function rowSpanMinutes(timeStr) {
    if (!timeStr) return 0;
    var parts = String(timeStr).split(/[–-]/);
    if (parts.length < 2) return 0;
    var a = startMinutes(parts[0]);
    var b = endMinutes(parts[1]);
    if (a == null || b == null) return 0;
    var span = b - a;
    return span > 0 ? span : 0;
  }
  function endMinutes(s) {
    s = String(s || '').trim().replace(/^~/, '');
    var m = s.match(/(\d{1,2})(?::(\d{2}))?/);
    if (!m) return null;
    var h = +m[1], mi = m[2] ? +m[2] : 0;
    if (h >= 1 && h <= 3) h += 12;
    return h * 60 + mi;
  }

  // =====================================================================
  //  LEAVE-DETECTION  (BF.onAppHidden / BF.onAppVisible)
  // =====================================================================
  function wireVisibility() {
    if (subscribed || !BF) return;
    subscribed = true;
    try {
      if (BF.onAppHidden) BF.onAppHidden(onHidden);
      if (BF.onAppVisible) BF.onAppVisible(onVisible);
    } catch (e) { /* if the app didn't provide these, the foreground tick still runs */ }
    // Pause/resume the CSS animation with document visibility regardless of BF.
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', syncAnimation, false);
    }
  }

  function onHidden() {
    // pause cosmetic animation immediately (and stop the cosmetic tick)
    syncAnimation();
    // BAIL on a pure window blur (page still VISIBLE). app.js fires onAppHidden on
    // window 'blur' with no document.hidden gate, but on desktop Chrome — a primary
    // target ("double-click index.html") — blur fires whenever the window merely
    // loses focus (another app/monitor/notification/DevTools) while the tab stays
    // visible. Treating that as "she left" is a false FAIL in a game meant to be
    // gentle. A true leave (iOS lock/app-switch, tab switch, home screen) sets
    // document.hidden, so we still get full coverage via the visibilitychange path.
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') return;
    if (phase !== PHASE.RUNNING) return;
    // If the planned time is ALREADY satisfied at the moment we leave, that's a
    // win, not a desertion — award it now (covers "left right at the finish").
    if (isDone()) { succeed(); return; }
    // Otherwise start the grace timer. A momentary glance that returns within
    // ~2s does NOT kill the helpers.
    clearLeaveTimer();
    leaveTimer = setTimeout(function () {
      leaveTimer = null;
      // Re-check it's a REAL hide before failing: a foreground blur that lingered
      // past the grace must not desert her (document.hidden stays false then).
      var trulyHidden = (typeof document === 'undefined') || document.hidden;
      // Still running and still not done AND really hidden? She left -> FAIL.
      if (phase === PHASE.RUNNING && !isDone() && trulyHidden) fail('left');
      else if (phase === PHASE.RUNNING && isDone()) succeed();
    }, LEAVE_GRACE_MS);
  }

  function onVisible() {
    syncAnimation();
    // She came back before the grace timer fired -> cancel the pending FAIL.
    clearLeaveTimer();
    if (phase !== PHASE.RUNNING) { renderInto(rootEl); return; }
    // RECOMPUTE from wall-clock: timers don't run while suspended on iOS, so the
    // session may have completed while we were away.
    if (isDone()) { succeed(); return; }
    // resume the cosmetic tick and refresh the clock to the true elapsed value
    startTick();
    paintClock();
  }

  function clearLeaveTimer() {
    if (leaveTimer) { clearTimeout(leaveTimer); leaveTimer = null; }
  }

  // =====================================================================
  //  FOREGROUND TICK (cosmetic only — never the source of truth)
  // =====================================================================
  function startTick() {
    stopTick();
    if (phase !== PHASE.RUNNING) return;
    tickHandle = setInterval(function () {
      if (phase !== PHASE.RUNNING) { stopTick(); return; }
      if (isDone()) { succeed(); return; }   // foreground completion path
      paintClock();
    }, TICK_MS);
  }
  function stopTick() {
    if (tickHandle) { clearInterval(tickHandle); tickHandle = null; }
  }

  // =====================================================================
  //  RENDERING
  // =====================================================================
  function ensureStyle() {
    if (typeof document === 'undefined') return;
    if (document.getElementById('focus-style')) return;
    var st = document.createElement('style');
    st.id = 'focus-style';
    st.textContent = FOCUS_CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  // small DOM helpers (mirror app.js style; textContent-only for any text)
  function el(tag, cls, txt) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (txt != null) e.textContent = txt;
    return e;
  }
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function fmtClock(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    var m = Math.floor(s / 60), ss = s % 60;
    return pad2(m) + ':' + pad2(ss);
  }
  function safeToast(msg) { try { if (BF && BF.toast) BF.toast(msg); } catch (e) {} }

  // A quiet inline reminder line for the optional iOS Study Focus. Kind ∈ {'on','off'}.
  // It’s only a note — nothing here blocks starting or ending a session. We keep the
  // toast AND this so the nudge is still in view after the toast fades.
  function studyFocusNote(kind) {
    var p = el('p', 'subtle focus-sf-note');
    p.textContent = (kind === 'off') ? SF_OFF_NOTE : SF_ON_NOTE;
    return p;
  }

  function renderInto(root) {
    if (!root) return;
    rootEl = root;
    ensureStyle();
    clear(root);

    var f = fs();
    if (!f.onboarded) { root.appendChild(renderOnboarding()); return; }

    // Before-study prayer interstitial: when a start is pending behind a prayer,
    // this takes over the tab. It never enters the RUNNING machine — the buttons
    // here call start() (begin) or just clear pendingStart (changed my mind).
    if (pendingStart && phase !== PHASE.RUNNING) {
      root.appendChild(renderBeforePrayer());
      return;
    }

    root.appendChild(renderHeader());
    root.appendChild(renderScene());

    if (phase === PHASE.RUNNING) root.appendChild(renderRunning());
    else if (phase === PHASE.SUCCESS || phase === PHASE.FAIL) root.appendChild(renderResult());
    else root.appendChild(renderStart());

    root.appendChild(renderHelp());
    syncAnimation();
  }

  function renderHeader() {
    var f = fs();
    var box = el('div', 'cardbox');
    box.appendChild(el('h2', null, 'Focus'));
    box.appendChild(el('p', 'subtle',
      'Stay sa Bar Focus the whole session and your little helpers stay and grow. Umalis ka sa app, lalakad sila. Laro lang ’to, babe — gaan-gaan lang.'));
    var grid = el('div', 'focus-stats');
    grid.appendChild(stat(String(f.creatures), 'helpers'));
    grid.appendChild(stat(String(f.cleanStreak), 'clean streak'));
    // Leader unlock counts CUMULATIVE finished sessions (totals.completed), not the
    // streak — so it only ever counts DOWN and can't be reset by a slip.
    var toGo = LEADER_AT - f.totals.completed;
    if (toGo < 0) toGo = 0;
    grid.appendChild(stat(f.leaderUnlocked ? 'yes' : (toGo + ' to go'),
      f.leaderUnlocked ? 'leader joined' : 'leader unlock'));
    grid.appendChild(stat(String(f.totals.completed), 'sessions done'));
    box.appendChild(grid);
    return box;
  }
  function stat(v, k) {
    var s = el('div', 'focus-stat');
    s.appendChild(el('div', 'v', v));
    s.appendChild(el('div', 'k', k));
    return s;
  }

  // ---- the animated SCENE -------------------------------------------------
  // Niceness scales with the planned length (longer plan => lusher meadow). We
  // cap visible helpers at MAX_HELPERS_SHOWN so there are <= ~6 animated nodes.
  function renderScene() {
    var f = fs();
    var box = el('div', 'cardbox focus-scene-box');
    var planned = f.active ? f.active.plannedMin : DEFAULT_MINUTES;
    var niceness = sceneNiceness(planned);     // 0..1
    var n = visibleHelpers();
    var wrap = el('div', 'focus-scene tier-' + Math.round(niceness * 3));
    wrap.setAttribute('aria-hidden', 'true');  // decorative
    wrap.innerHTML = sceneSVG(n, f.leaderUnlocked, niceness, phase);
    box.appendChild(wrap);
    var cap = el('p', 'subtle focus-scene-cap');
    cap.textContent = sceneCaption(f, n);
    box.appendChild(cap);
    return box;
  }
  function visibleHelpers() {
    var f = fs();
    // show her crew, capped; while RUNNING show at least the count she has.
    return Math.max(1, Math.min(MAX_HELPERS_SHOWN, f.creatures));
  }
  function sceneNiceness(min) {
    // 5min -> ~0.15, 25 -> ~0.4, 50 -> ~0.7, 90+ -> 1.0
    var x = (min - MIN_MINUTES) / (90 - MIN_MINUTES);
    if (x < 0) x = 0; if (x > 1) x = 1;
    return 0.15 + 0.85 * x;
  }
  function sceneCaption(f, n) {
    if (phase === PHASE.RUNNING) return 'Your ' + n + ' helper' + (n === 1 ? '' : 's') + ' ' + (f.leaderUnlocked ? 'and their leader ' : '') + 'are studying with you. Stay lang sa screen.';
    if (phase === PHASE.SUCCESS) return 'Nanatili sila buong oras. Tingnan mo, lumago ang garden.';
    if (phase === PHASE.FAIL) return 'Tahimik muna ang garden. Magsimula ng round para bumalik ang helpers.';
    return 'Pumili lang ng haba sa baba and the helpers will get to work.';
  }

  // ---- START (IDLE) -------------------------------------------------------
  function renderStart() {
    var box = el('div', 'cardbox');
    box.appendChild(el('h3', null, 'Tara, simulan na natin'));
    box.appendChild(el('p', 'subtle', 'Pumili lang kung gaano katagal kang heads-down. Bilang ng totoong oras ang timer kahit dumilim ang screen, so keep Auto-Lock on Never.'));

    var grid = el('div', 'focus-presets');
    PRESETS.forEach(function (p) {
      var b = el('button', 'focus-card-btn');
      b.appendChild(el('div', 'fc-min', p.label));
      b.appendChild(el('div', 'fc-sub', p.sub));
      b.addEventListener('click', function () { requestStart({ minutes: p.min }); });
      grid.appendChild(b);
    });
    box.appendChild(grid);

    // custom length + match-block
    var rowc = el('div', 'focus-row');
    var lab = el('label', 'focus-inline');
    lab.appendChild(el('span', 'tag-line', 'custom minutes'));
    var inp = el('input'); inp.type = 'number'; inp.min = String(MIN_MINUTES); inp.max = String(MAX_MINUTES);
    inp.value = String(DEFAULT_MINUTES); inp.className = 'focus-num';
    lab.appendChild(inp);
    var go = el('button', 'btn', 'Start custom');
    go.addEventListener('click', function () {
      var v = clampInt(inp.value, MIN_MINUTES, MAX_MINUTES, DEFAULT_MINUTES);
      requestStart({ minutes: v });
    });
    rowc.appendChild(lab);
    rowc.appendChild(go);
    box.appendChild(rowc);

    var bm = studyBlockMinutes();
    var match = el('button', 'btn primary focus-match');
    match.textContent = bm >= MIN_MINUTES
      ? ('Match my study block (' + bm + ' min)')
      : 'Match my study block';
    match.addEventListener('click', function () { requestStart({ matchBlock: true }); });
    box.appendChild(match);
    if (bm < MIN_MINUTES) {
      box.appendChild(el('p', 'subtle', 'Walang study block na active ngayon, so "Match my study block" will use ' + DEFAULT_MINUTES + ' minutes.'));
    }
    return box;
  }

  // ---- RUNNING ------------------------------------------------------------
  var clockNode = null;
  function renderRunning() {
    var f = fs();
    var box = el('div', 'cardbox');
    var bar = el('div', 'focus-timer-wrap');
    clockNode = el('div', 'focus-clock');
    clockNode.textContent = fmtClock(remainingMs());
    bar.appendChild(clockNode);
    var meta = el('div', 'focus-timer-meta');
    meta.appendChild(el('div', null, f.active ? (f.active.plannedMin + '-minute session') : 'session'));
    meta.appendChild(el('div', 'subtle', f.active && f.active.kind === 'block' ? 'matched to your horarium block' : 'in progress'));
    bar.appendChild(meta);
    box.appendChild(bar);

    // progress bar
    var pb = el('div', 'focus-progress');
    var fill = el('i'); fill.style.width = progressPct() + '%';
    pb.appendChild(fill);
    box.appendChild(pb);
    progFill = fill;

    box.appendChild(el('p', 'subtle focus-stay', 'Stay lang sa Bar Focus, babe. Pag nag-switch ka ng apps or na-lock ang phone, the helpers wait a couple seconds, tapos lalakad na sila.'));
    box.appendChild(studyFocusNote('on'));

    var give = el('button', 'btn danger', 'Give up this session');
    give.addEventListener('click', function () {
      doGiveUp(give);
    });
    box.appendChild(give);
    return box;
  }
  var progFill = null;
  function progressPct() {
    var p = plannedMs();
    if (p <= 0) return 0;
    var pct = Math.round(100 * elapsedMs() / p);
    return pct < 0 ? 0 : (pct > 100 ? 100 : pct);
  }
  function paintClock() {
    if (clockNode && phase === PHASE.RUNNING) clockNode.textContent = fmtClock(remainingMs());
    if (progFill && phase === PHASE.RUNNING) progFill.style.width = progressPct() + '%';
  }
  function doGiveUp(btn) {
    // BF.confirmDialog returns a Promise; degrade to window.confirm if absent.
    var msg = 'Susuko na ba tayo sa session na ’to? The helpers will wander off and your streak resets to 0.';
    var p = (BF && BF.confirmDialog) ? BF.confirmDialog(msg)
      : Promise.resolve(typeof confirm === 'function' ? confirm(msg) : true);
    Promise.resolve(p).then(function (ok) { if (ok) stop(); });
  }

  // ---- PRAYER rendering (verbatim text; calm styling) --------------------
  // Build a quiet prayer card from the verbatim block. Blank lines in .lines
  // (the gap before "Amen.") become spacing, not stray empty <p>s. We only ever
  // READ the text — never edit, reflow, or re-case it.
  function renderPrayerCard(one) {
    var card = el('div', 'focus-prayer');
    if (one.title) card.appendChild(el('div', 'fp-title', one.title));
    var body = el('div', 'fp-body');
    for (var i = 0; i < one.lines.length; i++) {
      var line = one.lines[i];
      if (line === '' || line == null) {
        body.appendChild(el('div', 'fp-gap'));
      } else {
        body.appendChild(el('p', 'fp-line', String(line)));
      }
    }
    card.appendChild(body);
    if (one.author) card.appendChild(el('div', 'fp-author', '— ' + one.author));
    return card;
  }

  // BEFORE-study prayer interstitial: "Pray, then begin." Begin and Skip BOTH
  // start the session (skipping the prayer still starts it, per the contract).
  // "Back" simply returns to the length picker without starting.
  function renderBeforePrayer() {
    var box = el('div', 'cardbox focus-pray-box');
    box.appendChild(el('h2', null, 'Manalangin muna, tapos simulan na'));
    box.appendChild(el('p', 'subtle', 'Sandali lang bago tayo magsimula. Basahin mo nang dahan-dahan, or dumiretso ka na sa pag-aaral — okay lang ’yan. Either way, the timer starts when you’re ready.'));

    var before = onePrayer('before');
    if (before) box.appendChild(renderPrayerCard(before));

    box.appendChild(studyFocusNote('on'));

    var opts = pendingStart || {};
    var row = el('div', 'focus-pray-actions');

    var begin = el('button', 'btn primary', 'Begin');
    begin.addEventListener('click', function () { start(opts); });
    row.appendChild(begin);

    var skip = el('button', 'btn', 'Skip prayer');
    skip.addEventListener('click', function () { start(opts); });
    row.appendChild(skip);
    box.appendChild(row);

    var back = el('button', 'btn sm focus-pray-back', 'Back to lengths');
    back.addEventListener('click', function () {
      pendingStart = null;
      renderInto(rootEl);
    });
    box.appendChild(back);
    return box;
  }

  // ---- RESULT (SUCCESS / FAIL) -------------------------------------------
  function renderResult() {
    var f = fs();
    var box = el('div', 'cardbox');
    var ok = lastResult && lastResult.ok;
    box.appendChild(el('h3', null, ok ? 'Tapos na ang session!' : 'Tapos na ang round'));

    var p = el('p');
    if (ok) {
      if (lastResult.leaderJustUnlocked) {
        p.textContent = 'Ayan na — that’s 30 finished sessions! Dumating na ang leader mo, and they’re staying for good. Mula ngayon, every session grows the garden again. Sobrang proud ako sa’yo, babe.';
      } else {
        p.textContent = 'Buong ' + (lastResult.plannedMin) + ' minutes, nandito ka lang — ang galing! May bagong helper na sumama, and your clean streak is up to ' + f.cleanStreak + '. Pahinga muna, tapos ulit tayo.';
      }
    } else {
      // Kind, never harsh — and no rule-of-three. The give-up line keeps the "real
      // study progress" reassurance (one of the two places we keep it); the
      // left-the-screen line points her at the one setting that prevents it.
      if (lastResult && lastResult.reason === 'gaveup') {
        p.textContent = 'Huminto ka nang maaga, and that’s okay, babe. Mag-stretch ka, uminom ng tubig, balik ka lang pag ready ka na. Walang nagbago sa totoong study progress mo.';
      } else {
        p.textContent = 'Umalis sa screen ang Bar Focus, kaya naglakad ang helpers. Nangyayari ’yan. Set Auto-Lock to Never, keep this app in front of you, and start another one kapag ready ka na.';
      }
    }
    box.appendChild(p);

    // AFTER-study prayer on the SUCCESS screen (only if this session prayed).
    if (ok && prayerThisSession) {
      var after = onePrayer('after');
      if (after) {
        box.appendChild(el('p', 'subtle focus-pray-lead', 'Isang pasasalamat muna bago ka magpahinga.'));
        box.appendChild(renderPrayerCard(after));
      }
    }

    // The session is over either way — remind her to unblock her phone. Shown on
    // BOTH the success and the ended/gave-up screens.
    box.appendChild(studyFocusNote('off'));

    var again = el('button', 'btn primary', ok ? 'Start another' : 'Try again');
    again.addEventListener('click', function () { toIdle(); });
    box.appendChild(again);
    return box;
  }

  // ---- HELP / re-show onboarding -----------------------------------------
  function renderHelp() {
    var box = el('div', 'cardbox');
    var row = el('div', 'row-sb');
    row.appendChild(el('h3', null, 'Paano gumagana ang helpers'));
    var re = el('button', 'btn sm', 'Show the intro again');
    re.addEventListener('click', function () {
      var f = fs(); f.onboarded = false; save(); renderInto(rootEl);
    });
    row.appendChild(re);
    box.appendChild(row);
    var ul = el('ul', 'focus-help');
    [
      'Stay sa app buong oras and you get a new helper plus a longer clean streak.',
      'Umalis ka sa app (switching apps, locking the phone, another tab) and the session ends. The streak resets to 0. Okay lang, walang masama.',
      'Set Auto-Lock to Never (Settings → Display & Brightness → Auto-Lock) para hindi mag-lock ang screen sa gitna ng session.',
      'Totoong oras ang binibilang ng timer. Kahit dumilim ang screen, bilang pa rin. Pero pag talagang umalis ka, hihinto ang round.',
      'Tapusin mo ang 30 sessions in total and the leader joins for good. Hindi ’yan binabawi ng reset na streak. Pagdating ng leader, every session grows the crew again.'
    ].forEach(function (t) { ul.appendChild(el('li', null, t)); });
    box.appendChild(ul);
    return box;
  }

  // ---- ONBOARDING (first launch) -----------------------------------------
  function renderOnboarding() {
    ensureStyle();
    var box = el('div', 'cardbox focus-onboard');
    box.appendChild(el('h2', null, 'Kilalanin ang study helpers mo'));

    var hero = el('div', 'focus-scene tier-2');
    hero.setAttribute('aria-hidden', 'true');
    hero.innerHTML = sceneSVG(3, false, 0.7, PHASE.IDLE);
    box.appendChild(hero);

    box.appendChild(el('p', null,
      'May maliit na crew ng round yellow helpers na nag-aaral kasama mo. Magsimula ng session and they get to work. Mas mahabang session ang pipiliin mo, mas lalago ang maliit nilang garden.'));

    var ul = el('ul', 'focus-help');
    [
      ['Isang rule lang', 'Keep Bar Focus on the screen hanggang matapos ang timer. Tapusin mo nang hindi umaalis and a new helper joins the crew and your clean streak grows.'],
      ['Pag-alis, tapos na', 'Switch apps, lock the phone, or open another tab and the helpers wait a couple seconds, tapos lalakad na sila. Magtatapos ang round and the streak resets, dahan-dahan lang. Walang nababago sa totoong study plan mo.'],
      ['Set Auto-Lock to Never', 'Sa iPhone mo: Settings → Display & Brightness → Auto-Lock → Never, para hindi mag-lock ang screen sa gitna ng session. (Pwede mo namang ibalik after the Bar.)'],
      ['Nasa harap lang lagi', 'Iwanang bukas at nasa ibabaw ang Bar Focus habang nagbabasa ka or gumagawa ng Anki sa papel. Kung kailangan mo ang phone sa iba, end the round first.'],
      ['Optional: isang iOS Focus block', 'Para mas tahimik, turn on a Focus (Settings → Focus, or the Control Center) na nagpapatahimik sa ibang apps habang nag-aaral ka. Wag mo lang kalimutang i-turn off afterwards para hindi ka ma-miss ng messages later.'],
      ['Ang leader', 'Tapusin mo ang 30 sessions in total and the crew’s taller, goggled leader shows up and stays for good. Binibilang nito lahat ng session na natapos mo, kaya hindi mababawi ng reset na streak ang leader. Mula noon, every session grows the crew again.']
    ].forEach(function (pair) {
      var li = el('li');
      li.appendChild(el('strong', null, pair[0] + ': '));
      li.appendChild(document.createTextNode(pair[1]));
      ul.appendChild(li);
    });
    box.appendChild(ul);

    var btn = el('button', 'btn primary', 'Sige, tara na — let’s focus');
    btn.addEventListener('click', function () {
      var f = fs(); f.onboarded = true; save(); renderInto(rootEl);
    });
    box.appendChild(btn);
    return box;
  }

  // =====================================================================
  //  ORIGINAL ARTWORK  (inline SVG; no external assets, no copyrighted design)
  //  Helpers: round buttery-yellow blobs with two stubby legs, one or two simple
  //  eyes, a tuft of hair, and a small leaf they carry. The LEADER is a taller,
  //  rounded figure with ski-style goggles and a flowing scarf — an original
  //  "expedition guide" character. The design is intentionally generic and not
  //  drawn from any film or franchise (no overalls, no named characters, our own
  //  warm palette). All animation is via CSS classes defined in FOCUS_CSS (and is
  //  paused when the document is hidden and disabled under prefers-reduced-motion).
  // =====================================================================
  // GROUND geometry (kept in one place so the SVG, the helpers and the leader all
  // sit on the same line). The scene is 480x160; the ground band starts at GROUND_Y.
  // Helper/leader FEET land on FOOT_Y (just inside the ground band) so nothing ever
  // floats above the meadow or pokes out the top.
  var GROUND_Y = 118;
  var FOOT_Y = 132;          // where the bottom of the legs/shadow rests
  var HELPER_GAP = 46;       // horizontal spacing between helpers
  var HELPER_X0 = 44;        // first helper's center x

  // IMPORTANT (clipping fix): the positioning translate lives on an OUTER static
  // <g> (a presentation attribute we never animate). The animated wobble lives on
  // an INNER <g class="helper …"> whose CSS `transform` only nudges it a few px
  // around its own bottom origin. We must NOT put the animation on the same node
  // that carries the translate(): a CSS `transform` on an SVG element REPLACES the
  // element's `transform` attribute (they don't compose), which would snap every
  // helper to the SVG origin (top-left) — exactly the reported "only the head
  // shows, clipped at the top" bug. Nesting keeps position and motion independent.
  function helperSVG(i, hue) {
    // i varies eye-count / sway phase a touch (still original art). The helper is
    // drawn in LOCAL coords with its feet at y=0, so translating the outer group to
    // FOOT_Y plants it firmly on the ground regardless of the wobble.
    var two = (i % 2 === 0);
    var cx = HELPER_X0 + i * HELPER_GAP;
    var eyes = two
      ? '<circle cx="-7" cy="-40" r="7" fill="#fff"/><circle cx="7" cy="-40" r="7" fill="#fff"/>' +
        '<circle cx="-7" cy="-40" r="3.2" fill="#3a3326"/><circle cx="7" cy="-40" r="3.2" fill="#3a3326"/>' +
        '<rect x="-15" y="-43" width="30" height="5" rx="2.5" fill="#7a6a3a"/>'
      : '<circle cx="0" cy="-40" r="8" fill="#fff"/><circle cx="0" cy="-40" r="3.6" fill="#3a3326"/>' +
        '<rect x="-9" y="-43" width="18" height="5" rx="2.5" fill="#7a6a3a"/>';
    return '' +
      '<g class="helper-pos" transform="translate(' + cx + ',' + FOOT_Y + ')">' +
      '<g class="helper sway' + (i % 3) + '">' +
        '<ellipse class="shadow" cx="0" cy="2" rx="18" ry="5" fill="#00000022"/>' +
        // legs (bottoms at y=0 -> exactly on the ground)
        '<rect x="-8" y="-14" width="6" height="14" rx="3" fill="#caa83a"/>' +
        '<rect x="2" y="-14" width="6" height="14" rx="3" fill="#caa83a"/>' +
        // body (sits just above the legs)
        '<rect x="-20" y="-60" width="40" height="52" rx="20" fill="' + hue + '" stroke="#caa83a" stroke-width="2"/>' +
        // little carried leaf (cosmetic), arm
        '<g class="arm">' +
          '<path d="M18 -32 q12 -2 16 -12" stroke="#caa83a" stroke-width="3" fill="none" stroke-linecap="round"/>' +
          '<path d="M34 -46 q8 -2 6 -10 q-8 0 -6 10 z" fill="#7bbf6a"/>' +
        '</g>' +
        // hair tuft
        '<path d="M-4 -60 q4 -7 8 0" stroke="#6b5a2c" stroke-width="2.5" fill="none" stroke-linecap="round"/>' +
        eyes +
        // smile
        '<path d="M-6 -28 q6 6 12 0" stroke="#3a3326" stroke-width="2.4" fill="none" stroke-linecap="round"/>' +
      '</g>' +
      '</g>';
  }

  function leaderSVG(cx) {
    // Taller original guide: rounded amber body, ski goggles, flowing scarf. Drawn
    // in LOCAL coords with FEET at y=0; the OUTER static <g> plants those feet on
    // the ground (FOOT_Y). Animation lives on the INNER <g class="leader …"> so it
    // wobbles in place instead of overriding the positioning translate (see the
    // helperSVG note on why CSS transform + transform attribute must be split).
    cx = (cx == null) ? 300 : cx;
    return '' +
      '<g class="leader-pos" transform="translate(' + cx + ',' + FOOT_Y + ')">' +
      '<g class="leader float">' +
        '<ellipse class="shadow" cx="0" cy="2" rx="22" ry="6" fill="#00000026"/>' +
        '<rect x="-9" y="-18" width="7" height="18" rx="3.5" fill="#b8801f"/>' +
        '<rect x="2" y="-18" width="7" height="18" rx="3.5" fill="#b8801f"/>' +
        // taller body
        '<rect x="-24" y="-96" width="48" height="82" rx="24" fill="#f4c542" stroke="#b8801f" stroke-width="2.5"/>' +
        // flowing scarf (animated)
        '<path class="scarf" d="M-18 -56 q-22 8 -30 26 q12 -6 18 -10 q-2 10 -6 16 q14 -10 20 -22 z" fill="#c8462f"/>' +
        '<rect x="-20" y="-58" width="40" height="9" rx="4.5" fill="#c8462f"/>' +
        // goggles: two round lenses + bridge + strap (deliberately a two-lens
        // design, not any single-lens motif)
        '<rect x="-26" y="-76" width="52" height="6" rx="3" fill="#7a5a1e"/>' +
        '<circle cx="-11" cy="-70" r="11" fill="#2b3140" stroke="#7a5a1e" stroke-width="3"/>' +
        '<circle cx="11" cy="-70" r="11" fill="#2b3140" stroke="#7a5a1e" stroke-width="3"/>' +
        '<rect x="-3" y="-72" width="6" height="5" rx="2" fill="#7a5a1e"/>' +
        '<circle cx="-14" cy="-73" r="3" fill="#9fb2d6"/><circle cx="8" cy="-73" r="3" fill="#9fb2d6"/>' +
        // hair tuft + smile
        '<path d="M-6 -96 q6 -9 12 0" stroke="#6b4f18" stroke-width="3" fill="none" stroke-linecap="round"/>' +
        '<path d="M-8 -54 q8 7 16 0" stroke="#3a3326" stroke-width="2.6" fill="none" stroke-linecap="round"/>' +
      '</g>' +
      '</g>';
  }

  function sceneSVG(nHelpers, leader, niceness, ph) {
    var grade = (niceness >= 0.66) ? 'g3' : (niceness >= 0.33 ? 'g2' : 'g1');
    var sky = (ph === PHASE.FAIL) ? '#e7e2d6' : '#f3ecd9';
    var ground = (ph === PHASE.FAIL) ? '#cfd3c2' : '#d8e6c2';
    var sun = (ph === PHASE.SUCCESS)
      ? '<circle class="sun beam" cx="430" cy="40" r="22" fill="#f4c542"/>'
      : '<circle class="sun" cx="430" cy="42" r="18" fill="#f0d98a"/>';
    // a few decorative tufts/flowers scale with niceness. These are STATIC (never
    // animated) so we stay within the <= ~6 animated-node budget. They grow UP from
    // the ground line so they read as sprouts, not floating dashes.
    var flora = '';
    var blades = Math.round(2 + niceness * 6);
    for (var b = 0; b < blades; b++) {
      var x = 16 + b * (468 / blades);
      var h = 10 + (b % 3) * 6;
      flora += '<path d="M' + x + ' ' + (GROUND_Y + 12) + ' q3 -' + h + ' 6 0" stroke="#7aa45a" stroke-width="3" fill="none" stroke-linecap="round"/>';
      if (niceness > 0.5 && b % 2 === 0) {
        flora += '<circle cx="' + (x + 3) + '" cy="' + (GROUND_Y + 2 - (b % 3) * 4) + '" r="3" fill="#e8a0b0"/>';
      }
    }
    // Render the crew left-to-right; the leader (once unlocked) stands just past the
    // last helper so the group stays together and inside the frame.
    var count = Math.min(nHelpers, MAX_HELPERS_SHOWN);
    var helpers = '';
    for (var i = 0; i < count; i++) {
      helpers += helperSVG(i, '#f7d24a');
    }
    var leaderX = HELPER_X0 + count * HELPER_GAP + 8;
    if (leaderX > 452) leaderX = 452;          // keep the leader fully inside the 480-wide frame
    return '' +
      '<svg class="focus-svg ' + grade + '" viewBox="0 0 480 160" preserveAspectRatio="xMidYMid meet" role="img" aria-label="A garden of friendly yellow helpers">' +
        '<rect x="0" y="0" width="480" height="160" fill="' + sky + '"/>' +
        sun +
        '<rect x="0" y="' + GROUND_Y + '" width="480" height="' + (160 - GROUND_Y) + '" fill="' + ground + '"/>' +
        flora +
        helpers +
        (leader ? leaderSVG(leaderX) : '') +
      '</svg>';
  }

  // Pause animation when hidden; honour prefers-reduced-motion (handled in CSS,
  // but we also toggle a class so the SVG truly stops painting when backgrounded).
  function syncAnimation() {
    if (typeof document === 'undefined') return;
    var hidden = !!document.hidden;
    if (rootEl) {
      var scenes = rootEl.querySelectorAll ? rootEl.querySelectorAll('.focus-scene') : [];
      for (var i = 0; i < scenes.length; i++) {
        if (hidden) scenes[i].classList.add('is-paused');
        else scenes[i].classList.remove('is-paused');
      }
    }
    // also drop the cosmetic tick while hidden to save the slow phone's battery
    if (hidden) stopTick();
    else if (phase === PHASE.RUNNING && !tickHandle) startTick();
  }

  // =====================================================================
  //  CSS  (scoped to .focus-* ; reuses theme tokens already on :root)
  //  Animation is DISABLED entirely under prefers-reduced-motion, and PAUSED
  //  when the scene carries .is-paused (set whenever document.hidden).
  // =====================================================================
  var FOCUS_CSS = '' +
    '.focus-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;margin-top:10px}' +
    '.focus-stat{background:var(--paper);border:1px solid var(--line);border-radius:10px;padding:10px 12px}' +
    '.focus-stat .v{font-family:var(--font-mono);font-size:20px;color:var(--ink);font-weight:500;line-height:1}' +
    '.focus-stat .k{font-size:11.5px;color:var(--ink-3);margin-top:5px}' +
    '.focus-scene-box{padding:14px}' +
    // The SVG keeps its 480x160 (3:1) aspect via preserveAspectRatio, and every
    // figure is anchored to the ground line INSIDE the 0..160 viewBox, so overflow
    // here only rounds the corners — it never crops a helper. min-height guards the
    // band from collapsing if width math is briefly off on a slow device.
    '.focus-scene{width:100%;min-height:120px;border-radius:12px;overflow:hidden;border:1px solid var(--line-2);background:#f3ecd9}' +
    '.focus-svg{display:block;width:100%;height:auto}' +
    '.focus-scene-cap{margin:10px 2px 0}' +
    '.focus-presets{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;margin:6px 0 14px}' +
    '.focus-card-btn{cursor:pointer;text-align:left;background:var(--card);border:1px solid var(--line-2);border-radius:12px;padding:14px 16px;color:var(--ink)}' +
    '.focus-card-btn:hover{background:var(--paper-2)}' +
    '.focus-card-btn:focus-visible{outline:2px solid var(--gold);outline-offset:2px}' +
    '.focus-card-btn .fc-min{font-family:var(--font-mono);font-size:18px;color:var(--ink)}' +
    '.focus-card-btn .fc-sub{font-size:12px;color:var(--ink-3);margin-top:3px}' +
    '.focus-row{display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;margin:0 0 12px}' +
    '.focus-inline{display:flex;flex-direction:column;gap:4px}' +
    '.focus-num{width:90px}' +
    '.focus-match{width:100%}' +
    '.focus-timer-wrap{display:flex;align-items:center;gap:16px;flex-wrap:wrap;background:var(--ink);color:#F1EFE9;border-radius:12px;padding:16px 18px}' +
    '.focus-clock{font-family:var(--font-mono);font-size:40px;font-weight:500;color:#fff;line-height:1;min-width:120px}' +
    '.focus-timer-meta{font-size:13px;color:#C9C5BB}' +
    '.focus-timer-meta .subtle{color:#9aa0ac}' +
    '.focus-progress{height:12px;background:var(--paper-2);border:1px solid var(--line-2);border-radius:999px;overflow:hidden;margin:12px 0}' +
    '.focus-progress > i{display:block;height:100%;background:var(--gold);width:0;transition:width .3s ease}' +
    '.focus-stay{margin:6px 0 12px}' +
    '.focus-sf-note{margin:8px 0 12px;padding:9px 12px;background:var(--gold-bg);border:1px solid #E4D4AE;border-left:3px solid var(--gold);border-radius:9px;color:var(--ink-2)}' +
    '.focus-help{margin:8px 0 0;padding-left:18px}' +
    '.focus-help li{margin:0 0 8px;font-size:14px;color:var(--ink-2);line-height:1.55}' +
    '.focus-onboard h2{margin-top:0}' +
    // --- prayers (calm, quiet card; verbatim text) ---
    '.focus-pray-box h2{margin-top:0}' +
    '.focus-prayer{background:var(--gold-bg);border:1px solid #E4D4AE;border-left:4px solid var(--gold);border-radius:12px;padding:18px 22px;margin:12px 0}' +
    '.focus-prayer .fp-title{font-family:var(--font-mono);font-size:12px;letter-spacing:.16em;text-transform:uppercase;color:var(--ink-3);margin:0 0 10px}' +
    '.focus-prayer .fp-body{margin:0}' +
    '.focus-prayer .fp-line{margin:0;font-size:15.5px;line-height:1.6;color:var(--ink);font-style:italic}' +
    '.focus-prayer .fp-gap{height:12px}' +
    '.focus-prayer .fp-author{margin-top:12px;font-size:13px;color:var(--ink-3);font-family:var(--font-mono)}' +
    '.focus-pray-lead{margin:14px 2px 0}' +
    '.focus-pray-actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:6px}' +
    '.focus-pray-actions .btn{flex:1;min-width:120px}' +
    '.focus-pray-back{margin-top:10px;color:var(--ink-3)}' +
    // --- animations (cosmetic) ---
    // The body wobble is TRANSLATE-ONLY on purpose: a translate has no pivot, so it
    // behaves identically across engines no matter how each one resolves
    // transform-box / transform-origin for SVG. (A rotate here on old iOS WebKit was
    // the source of the top-left clipping when paired with a transform attribute —
    // we now (a) split position onto a static parent and (b) avoid rotating the body
    // at all.) A faint x-drift keeps it alive without any rotation pivot.
    '@keyframes focus-sway{0%,100%{transform:translate(-1px,0)}50%{transform:translate(1px,-4px)}}' +
    '@keyframes focus-float{0%,100%{transform:translate(0,0)}50%{transform:translate(0,-5px)}}' +
    '@keyframes focus-arm{0%,100%{transform:rotate(-4deg)}50%{transform:rotate(8deg)}}' +
    '@keyframes focus-scarf{0%,100%{transform:rotate(0deg)}50%{transform:rotate(-6deg)}}' +
    '@keyframes focus-beam{0%,100%{opacity:.85}50%{opacity:1}}' +
    // The animated groups (.helper/.leader) DO NOT carry a positioning translate —
    // that lives on their static .helper-pos/.leader-pos parent — so these CSS
    // transforms compose as a pure local wobble and can NEVER snap the figure to the
    // SVG origin (the reported clip). The arm/scarf rotations are tiny decorative
    // sub-parts; fill-box just centres their pivot, and if an old engine ignores it
    // the body still never moves off the ground.
    '.focus-scene .helper{animation:focus-sway 3.4s ease-in-out infinite}' +
    '.focus-scene .helper.sway1{animation-duration:3.9s;animation-delay:-.6s}' +
    '.focus-scene .helper.sway2{animation-duration:4.4s;animation-delay:-1.2s}' +
    '.focus-scene .helper .arm{transform-box:fill-box;transform-origin:50% 50%;animation:focus-arm 2.8s ease-in-out infinite}' +
    '.focus-scene .leader{animation:focus-float 3.6s ease-in-out infinite}' +
    '.focus-scene .leader .scarf{transform-box:fill-box;transform-origin:50% 0;animation:focus-scarf 3s ease-in-out infinite}' +
    '.focus-scene .sun.beam{animation:focus-beam 2.6s ease-in-out infinite}' +
    // PAUSE when backgrounded (document.hidden -> .is-paused added in JS)
    '.focus-scene.is-paused *{animation-play-state:paused !important}' +
    // DISABLE all motion if the user prefers reduced motion
    '@media (prefers-reduced-motion: reduce){.focus-scene *{animation:none !important}}';

  // =====================================================================
  //  TAB REGISTRATION + PUBLIC SURFACE
  // =====================================================================
  function registerTab() {
    if (!BF || !BF.registerTab) return;
    try {
      BF.registerTab('focus', {
        label: 'Focus',
        icon: '🌱',
        render: function (root) {
          wireVisibility();
          // If we reload mid-session, resume the RUNNING phase from persisted
          // active{startTs,plannedMin}; judge completion from wall-clock truth.
          resumeIfActive();
          renderInto(root);
        },
        onShow: function () {
          // Re-check truth whenever the tab is shown (cheap; covers the case
          // where time passed on another tab of the same app).
          resumeIfActive();
          if (phase === PHASE.RUNNING && isDone()) { succeed(); return; }
          paintClock();
          syncAnimation();
        }
      });
    } catch (e) { /* registration is best-effort */ }
  }

  // On (re)entry, if a persisted active session exists and we're not already
  // RUNNING, restore RUNNING — unless wall-clock says it already finished, in
  // which case award SUCCESS (she completed it while away/closed).
  function resumeIfActive() {
    var f = fs();
    if (phase === PHASE.RUNNING) return;
    if (!f.active) return;
    // We lost the in-memory prayerThisSession flag on reload. Recompute from the
    // persisted mode so a resumed session that then completes still shows (or
    // hides) the after-prayer correctly: 'session' -> show, 'daily' -> only if
    // today hasn't been prayed yet, 'off' -> never. Best-effort and never throws.
    prayerThisSession = shouldShowPrayerForNewSession();
    pendingStart = null;       // a live/resumed session is never behind the interstitial
    if (now() - f.active.startTs >= f.active.plannedMin * 60000) {
      // completed while the app was closed/backgrounded -> count it as a win
      phase = PHASE.RUNNING;     // briefly enter RUNNING so succeed() applies
      succeed();
    } else {
      phase = PHASE.RUNNING;
      startTick();
    }
  }

  // window.Focus — the small documented surface other code / the console can use.
  var Focus = {
    start: start,
    stop: stop,
    // live snapshot (read-only-ish view of the machine + persisted slice)
    get state() {
      var f = fs();
      return {
        phase: phase,
        creatures: f.creatures,
        cleanStreak: f.cleanStreak,
        leaderUnlocked: f.leaderUnlocked,
        onboarded: f.onboarded,
        active: f.active ? { startTs: f.active.startTs, plannedMin: f.active.plannedMin, kind: f.active.kind } : null,
        elapsedMs: elapsedMs(),
        remainingMs: remainingMs(),
        plannedMin: f.active ? f.active.plannedMin : null
      };
    },
    // exposed for completeness / debugging (no UI depends on these)
    PHASES: PHASE,
    LEADER_AT: LEADER_AT
  };
  if (typeof window !== 'undefined') window.Focus = Focus;

  // Register as soon as BF exists. app.js loads first per the bundle order, but
  // if focus.js somehow runs earlier we poll briefly for BF, then give up
  // gracefully (the tab simply won't appear, rather than crashing the app).
  (function boot() {
    if (BF && BF.registerTab) { wireVisibility(); registerTab(); return; }
    var tries = 0;
    var iv = setInterval(function () {
      tries++;
      BF = (typeof window !== 'undefined') ? window.BF : null;
      if (BF && BF.registerTab) { clearInterval(iv); wireVisibility(); registerTab(); }
      else if (tries > 50) { clearInterval(iv); }   // ~5s, then stop trying
    }, 100);
  })();

})();
