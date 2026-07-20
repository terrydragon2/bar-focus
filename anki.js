/* =============================================================================
 * Bar Focus — anki.js
 * The in-app, LOCKED, plan-gated Anki reviewer tab.
 *
 * Plain <script> (NO ES import / NO build step). The ONLY globals it touches are
 * the runtime contract surfaces published by app.js + fsrs.js:
 *   - window.BF        (store, idb, tabs, dates, locate, toast, helpers)
 *   - window.FSRS      (initCard / review / LOCKED)
 *   - window.__PLAN__  (compact plan; we read .taper, .subjects, .anki_set, weeks…)
 *   - window.__CARDS__ (file:// fallback seed; else we fetch ./cards.seed.json)
 *   - window.Focus     (OPTIONAL — guarded; reviewer "starts a session" if present)
 *
 * 100% offline. No remote URLs, no CDN, no Google Fonts. The only network call
 * is a same-origin RELATIVE fetch('./cards.seed.json'); on file:// (where fetch
 * is blocked) it falls back to window.__CARDS__ from cards.seed.js. Both shapes:
 *   { v, fields:["id","subj","seq","hy","front","back"], cards:[[...],[...]] }
 *
 * WHAT IT DOES
 *   First run  : load the seed, BF.idb.bulkPut every card into the 'cards' store
 *                in chunks behind a "preparing deck… X%" splash, guarded by
 *                meta.seeded so it NEVER re-seeds.
 *   Daily      : at BF.ankiDayISO() (Anki's 4 AM cutoff) build the study queue —
 *                  REVIEWS = every 'sched' row whose due <= now (any subject,
 *                            due-ordered, UNCAPPED), then
 *                  NEW     = unintroduced cards (no sched row yet) whose subject is
 *                            allowed for today (from this date's WEEKS chips via
 *                            BF.locate; launch days -> ['civ']; mixed-subject days
 *                            offer both via a SHARED counter), ordered (hy desc,
 *                            seq asc), pulled only while introducedToday <
 *                            dailyCeiling(date,subj).
 *   Rating     : show front -> reveal back -> Again/Hard/Good/Easy -> FSRS.review
 *                -> persist the 'sched' row + append a 'revlog' row. A NEW card's
 *                sched row is created lazily on its FIRST rating (FSRS.initCard),
 *                and introducedToday is incremented then.
 *   Timer      : 60-min soft cap + 5-min grace, accumulated from timestamps into
 *                BF.state.ext.anki.msUsedToday (reset on anki-day rollover): at 60 min
 *                a soft "finish this card" banner; at 65 min new cards are blocked
 *                and the session ends. Starting the reviewer calls
 *                window.Focus.start({kind:'anki',plannedMin:…}) IF Focus exists.
 *
 * Also rendered in this tab (no fabricated legal content — only her own deck text
 * + official plan labels):
 *   - "Anki settings (locked)" from __PLAN__ (anki_set + the taper bands), and
 *   - "High-Yield Numbers" built in JS from the seed via a STRICT number filter
 *     (periods N day/week/month/year/hour, "within", ₱/PHP amounts, d/d fractions,
 *     not less/more than, percent, two-thirds/three-fourths/majority; bare article
 *     numbers EXCLUDED), grouped by subject, labelled
 *     "auto-extracted from your deck — verify vs your reviewer".
 * ========================================================================== */
(function () {
  'use strict';

  // app.js owns the contract; if it isn't present we simply do nothing (degrade).
  var BF = window.BF;
  if (!BF || typeof BF.registerTab !== 'function') {
    try { console.warn('[anki] window.BF missing — Anki tab not registered.'); } catch (e) {}
    return;
  }

  // ---------------------------------------------------------------------------
  // Small local helpers (do not depend on anything outside BF/DOM).
  // ---------------------------------------------------------------------------
  var DAY_MS = 86400000;
  var MIN_MS = 60000;
  var SOFT_MIN = 60;            // soft cap (minutes)
  var HARD_MIN = 65;            // hard cap = soft + 5-min grace
  var CHUNK = 800;             // bulkPut chunk size (lean for an old phone)

  function el(tag, cls, txt) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (txt != null) e.textContent = txt;
    return e;
  }
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }
  function isFiniteNum(x) { return typeof x === 'number' && isFinite(x); }
  function nowMs() { return Date.now(); }

  // FAIL-LOUD scheduler guard. The whole point of this tab is FSRS-driven
  // scheduling; if window.FSRS (fsrs.js) didn't load, we must NOT pretend to
  // rate cards and quietly persist a sched row that was never scheduled (that
  // would silently corrupt her queue). When this returns false we disable
  // rating and show an error instead — see drawCard()/rate().
  function fsrsReady() {
    return !!(window.FSRS &&
              typeof window.FSRS.initCard === 'function' &&
              typeof window.FSRS.review === 'function');
  }

  // Strip HTML + decode entities from a card field, using the DOM (offline-safe).
  // The seed stores fronts/backs with markup ("<b>…</b>", "&#x27;", "<\/…") so we
  // must render to text for the High-Yield Numbers list. textContent is the safe sink.
  var _stripDiv = null;
  function stripHtml(s) {
    if (s == null) return '';
    s = String(s);
    if (s.indexOf('<') < 0 && s.indexOf('&') < 0) return s.replace(/\s+/g, ' ').trim();
    try {
      if (!_stripDiv) _stripDiv = document.createElement('div');
      _stripDiv.innerHTML = s;                       // parse markup
      var t = _stripDiv.textContent || _stripDiv.innerText || '';
      return t.replace(/\s+/g, ' ').trim();
    } catch (e) {
      return s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    }
  }

  // ---------------------------------------------------------------------------
  // PLAN access (all defensive; the tab must degrade if data is missing).
  // ---------------------------------------------------------------------------
  var PLAN = window.__PLAN__ || {};
  var TAPER = (PLAN && PLAN.taper) || {};
  var SUBJECTS = (PLAN && PLAN.subjects) || [];
  var ANKI_SET = (PLAN && PLAN.anki_set) || [];

  // Day-3 subjects (Criminal / Remedial / Ethics) may take NEW cards a week past the
  // general stop. Read from the plan; fall back to the known three keys.
  var DAY3 = (TAPER.day3_subjects && TAPER.day3_subjects.length) ? TAPER.day3_subjects
            : ['crim', 'rem', 'eth'];
  function isDay3(subj) { return DAY3.indexOf(subj) >= 0; }

  var STOP_GENERAL = TAPER.stop_new_general || '2026-08-23';
  var STOP_DAY3 = TAPER.stop_new_day3 || '2026-08-30';

  // subject key -> display name (prefer plan; fall back to the key).
  var SUBJ_NAME = {};
  SUBJECTS.forEach(function (s) { if (s && s.key) SUBJ_NAME[s.key] = s.name || s.key; });
  // sensible fallbacks for the eight deck subjects even if a name is missing
  var SUBJ_NAME_FALLBACK = {
    civ: 'Civil', lab: 'Labor', tax: 'Taxation', comm: 'Commercial',
    pol: 'Political & PIL', crim: 'Criminal', rem: 'Remedial', eth: 'Legal Ethics'
  };
  function subjName(k) { return SUBJ_NAME[k] || SUBJ_NAME_FALLBACK[k] || k || ''; }
  // a stable display ORDER for grouped lists (reading order; eth last as a finish-it deck)
  var SUBJ_ORDER = ['civ', 'lab', 'tax', 'comm', 'pol', 'crim', 'rem', 'eth'];

  // ---------------------------------------------------------------------------
  // dailyCeiling(dateISO, subj) — LOCAL mirror of the plan taper.
  //
  //   Bands come from __PLAN__.taper.bands = [[startISO,endISO,perDay], …] and are
  //   applied inclusively. Per the plan (re-dated by the Jul-20 reality reset):
  //     <2026-06-22            -> 0        (plan hasn't started)
  //     2026-06-22 .. 07-12    -> 65
  //     2026-07-13 .. 07-19    -> 35       (history: that week actually ran at 35)
  //     2026-07-20 .. 08-09    -> 40
  //     2026-08-10 .. 08-23    -> 30
  //     >2026-08-23            -> 0 (general)  BUT Day-3 decks (crim/rem/eth) may run
  //                                            new to 2026-08-30 at the last band's
  //                                            rate (now 30 by data — no logic change).
  //   The 60-minute timer is the REAL cap; this is the ceiling on NEW cards only.
  //
  //   Literal fallback bands mirror the contract if __PLAN__.taper.bands is absent.
  //   Keep these HAND-SYNCED with _plan_data.TAPER_BANDS (anki.js has no build step).
  // ---------------------------------------------------------------------------
  var FALLBACK_BANDS = [
    ['2026-06-22', '2026-07-12', 65],
    ['2026-07-13', '2026-07-19', 35],
    ['2026-07-20', '2026-08-09', 40],
    ['2026-08-10', '2026-08-23', 30]
  ];
  function bands() {
    var b = TAPER.bands;
    if (Array.isArray(b) && b.length) return b;
    return FALLBACK_BANDS;
  }
  // raw band lookup: the perDay ceiling whose [start,end] contains the date (else 0)
  function bandCeiling(dateISO) {
    var B = bands();
    for (var i = 0; i < B.length; i++) {
      var row = B[i];
      if (!row || row.length < 3) continue;
      if (dateISO >= row[0] && dateISO <= row[1]) {
        var n = +row[2];
        return isFiniteNum(n) && n > 0 ? Math.floor(n) : 0;
      }
    }
    return 0;
  }
  function dailyCeiling(dateISO, subj) {
    if (!dateISO) return 0;
    var base = bandCeiling(dateISO);
    if (base > 0) return base;                  // inside a taper band: same for every subject
    // Past every band (i.e. after the general stop): general subjects get 0, but
    // Day-3 decks may keep taking new cards through STOP_DAY3 at the last band's rate.
    if (subj && isDay3(subj) && dateISO > STOP_GENERAL && dateISO <= STOP_DAY3) {
      // use the final (smallest) band rate as the Day-3 continuation rate (now 30/day).
      var B = bands();
      var last = B.length ? B[B.length - 1] : null;
      var rate = last ? +last[2] : 0;
      return isFiniteNum(rate) && rate > 0 ? Math.floor(rate) : 0;
    }
    return 0;
  }

  // ---------------------------------------------------------------------------
  // allowedSubjectsFor(iso) — the deck subjects whose NEW cards may be introduced
  // on this calendar date, derived from the plan via BF.locate(iso).
  //
  //   launch day -> ['civ']                       (per contract)
  //   week cell  -> subjects named by the cell's chips. The plan keys some chips
  //                 under a different bucket than their true subject (Legal-Ethics
  //                 rows are keyed 'rem' with labels "ETHICS R1"/"REM+ETH"), so we
  //                 read BOTH the chip key AND the chip label. "REM+ETH" yields both
  //                 rem AND eth -> a mixed-subject day with a SHARED new-card counter.
  //   anything else (before/exam/after/no-cell) -> [] (no new cards).
  // ---------------------------------------------------------------------------
  // Map a chip label to a deck subject when the key alone is ambiguous/aggregated.
  // (Mirrors the Companion's LABEL_SUBJECT; ethics first so "ETHICS" wins over "REM".)
  var LABEL_SUBJECT = [
    [/\beth(ics)?\b/i, 'eth'],
    [/\bciv(il)?\b/i, 'civ'],
    [/\blab(or)?\b/i, 'lab'],
    [/\btax(ation)?\b/i, 'tax'],
    [/\bcomm(ercial)?\b/i, 'comm'],
    [/\bpol(itical)?\b|\bPIL\b/i, 'pol'],
    [/\bcrim(inal)?\b/i, 'crim'],
    [/\brem(edial)?\b/i, 'rem']
  ];
  var DECK_SUBJECTS = { civ: 1, lab: 1, tax: 1, comm: 1, pol: 1, crim: 1, rem: 1, eth: 1 };
  function subjectsFromChips(chips) {
    var set = {};
    (chips || []).forEach(function (ch) {
      if (!ch) return;
      // chips are 2-element ARRAY tuples [key,label] (mirrors app.js cellSubjects,
      // which reads ch[0]/ch[1]); NOT objects. Read both the key and the label.
      var k = ch[0], lab = ch[1] || '';
      // a chip key that is itself a deck subject counts (civ/lab/…/rem); skip lec/slow/set
      if (k && DECK_SUBJECTS[k]) set[k] = 1;
      LABEL_SUBJECT.forEach(function (p) { if (p[0].test(lab)) set[p[1]] = 1; });
    });
    return Object.keys(set);
  }
  function allowedSubjectsFor(iso) {
    var loc = null;
    try { loc = BF.locate(iso); } catch (e) { loc = null; }
    if (!loc) return [];
    if (loc.kind === 'launch') return ['civ'];
    if (loc.kind === 'week') {
      var cell = loc.cell || null;
      if (!cell) return [];
      var chips = cell.chips || [];
      return subjectsFromChips(chips);
    }
    // 'before' | 'exam' | 'after' | unknown -> no new cards today
    return [];
  }

  // ---------------------------------------------------------------------------
  // Reactive store slice (BF.state.ext.anki). app.js owns BF.state + persistence; we
  // only read/write our slice and call BF.save() (debounced, never wipes).
  //   anki: {
  //     seedAttempted   : bool   (UI hint only; meta.seeded is the source of truth)
  //     dayISO          : 'YYYY-MM-DD' (anki-day this counter belongs to)
  //     introducedToday : int    (NEW cards introduced during dayISO)
  //     msUsedToday     : int    (ms of reviewer time used during dayISO)
  //   }
  // ---------------------------------------------------------------------------
  function ankiStore() {
    if (!BF.state || typeof BF.state !== 'object') return null;
    // Persist under the PRESERVED ext namespace. app.js coerceState() rebuilds
    // BF.state from a fixed whitelist on every load and DROPS unknown top-level
    // keys (a top-level BF.state.anki would not survive a reload), but it keeps
    // ext:{} intact for partner modules — so the per-day counters live there.
    var x = BF.state.ext || (BF.state.ext = {});
    var a = x.anki;
    if (!a || typeof a !== 'object') {
      a = { seedAttempted: false, dayISO: null, introducedToday: 0, msUsedToday: 0 };
      x.anki = a;
    }
    // coerce fields defensively (a bad persisted value must never break us)
    if (!isFiniteNum(a.introducedToday) || a.introducedToday < 0) a.introducedToday = 0;
    if (!isFiniteNum(a.msUsedToday) || a.msUsedToday < 0) a.msUsedToday = 0;
    if (typeof a.dayISO !== 'string') a.dayISO = null;
    return a;
  }
  // Roll the per-day counters forward when the Anki day (4 AM cutoff) changes.
  function rolloverIfNeeded() {
    var a = ankiStore(); if (!a) return null;
    var today = BF.ankiDayISO ? BF.ankiDayISO() : null;
    if (today && a.dayISO !== today) {
      a.dayISO = today;
      a.introducedToday = 0;
      a.msUsedToday = 0;
      try { BF.save(); } catch (e) {}
    }
    return a;
  }

  // ---------------------------------------------------------------------------
  // SEED: load cards (fetch ./cards.seed.json else window.__CARDS__) and bulkPut
  // into the 'cards' store, ONCE, guarded by meta.seeded. Returns a Promise that
  // resolves when the store is ready (already-seeded resolves immediately).
  //
  // Stored card record shape (one per seed row):
  //   { id, subj, seq, hy:0|1, front, back }
  // 'id' is the keyPath; we rely on app.js declaring index 'subj' (and ideally a
  // compound order). We never *require* an index for new-card selection — we read
  // all card ids once and order them in JS — so this works whatever indexes exist.
  // ---------------------------------------------------------------------------
  function loadSeed() {
    // file:// fallback first if fetch is unavailable or the global is already present.
    function fromGlobal() {
      var g = window.__CARDS__;
      return (g && Array.isArray(g.cards)) ? g : null;
    }
    var isFileProto = (location.protocol === 'file:');
    if (isFileProto || typeof fetch !== 'function') {
      return Promise.resolve(fromGlobal());
    }
    // https/http: fetch the same-origin RELATIVE seed; fall back to the global.
    return fetch('./cards.seed.json', { cache: 'force-cache' })
      .then(function (r) { if (!r || !r.ok) throw new Error('seed http ' + (r && r.status)); return r.json(); })
      .then(function (j) { return (j && Array.isArray(j.cards)) ? j : fromGlobal(); })
      .catch(function () { return fromGlobal(); });
  }

  function seedRecordsFrom(seed) {
    // map [id,subj,seq,hy,front,back] -> record using the declared field order.
    var fields = (seed && seed.fields) || ['id', 'subj', 'seq', 'hy', 'front', 'back'];
    var iId = fields.indexOf('id'), iSubj = fields.indexOf('subj'), iSeq = fields.indexOf('seq'),
        iHy = fields.indexOf('hy'), iFront = fields.indexOf('front'), iBack = fields.indexOf('back');
    var rows = seed.cards || [];
    var out = new Array(rows.length);
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      out[i] = {
        id: r[iId],
        subj: r[iSubj],
        seq: +r[iSeq],
        hy: r[iHy] ? 1 : 0,
        front: r[iFront] || '',
        back: r[iBack] || ''
      };
    }
    return out;
  }

  var _seedPromise = null;   // memoise so render()/onShow() don't double-seed
  function ensureSeeded(onProgress) {
    if (_seedPromise) return _seedPromise;
    _seedPromise = (function () {
      if (!BF.idb || typeof BF.idb.get !== 'function') {
        return Promise.reject(new Error('BF.idb unavailable'));
      }
      return BF.idb.get('meta', 'seeded').then(function (flag) {
        if (flag) return 'already';            // NEVER re-seed
        return loadSeed().then(function (seed) {
          if (!seed || !Array.isArray(seed.cards) || !seed.cards.length) {
            throw new Error('no seed data (fetch failed and window.__CARDS__ absent)');
          }
          var recs = seedRecordsFrom(seed);
          return BF.idb.bulkPut('cards', recs, CHUNK, function (done, total) {
            if (typeof onProgress === 'function') {
              onProgress(total ? Math.floor(100 * done / total) : 100);
            }
          }).then(function () {
            // mark seeded ONLY after the bulkPut resolves, so an interrupted first
            // run re-attempts next time instead of leaving a half-empty store flagged.
            // The meta store keyPath is 'k' (app.js), so the object MUST carry 'k'
            // (an out-of-line key arg is ignored by a keyPath store, and a missing
            // keyPath property throws DataError synchronously). A .catch keeps a
            // flag-write hiccup from discarding an otherwise-successful seed.
            return BF.idb.put('meta', { k: 'seeded', value: true, when: Date.now(), count: recs.length })
                     .catch(function () {});
          }).then(function () { return 'seeded'; });
        });
      });
    })();
    // if seeding fails, allow a later retry (don't cache the rejection forever)
    _seedPromise.catch(function () { _seedPromise = null; });
    return _seedPromise;
  }

  // ---------------------------------------------------------------------------
  // QUEUE BUILD
  //   reviews: every 'sched' row with due <= now, due-ascending (UNCAPPED).
  //   new    : unintroduced cards (no 'sched' row) whose subject is allowed today,
  //            ordered (hy desc, seq asc), pulled while a SHARED introducedToday
  //            counter is below dailyCeiling(date, subjOfThatCard).
  //
  // We read the set of already-scheduled ids once (so new-selection "skips cards
  // already in sched"), then walk candidate cards. Reading is via BF.idb.
  // ---------------------------------------------------------------------------
  // get all sched rows due now, ordered by due asc. Uses the 'due' index when the
  // helper supports a range; otherwise falls back to reading all and filtering.
  function dueReviews(now) {
    if (!BF.idb) return Promise.resolve([]);
    var upper = now;
    // Prefer an indexed range read [.., now] on 'due' using a REAL IDBKeyRange.
    // (A plain {upper:…} object is neither a valid key nor a key range and would
    // throw DataError in openCursor.) Guard for environments without IDBKeyRange.
    var range = (typeof IDBKeyRange !== 'undefined') ? IDBKeyRange.upperBound(upper) : null;
    return BF.idb.getAllByIndex('sched', 'due', range, 0).then(function (rows) {
      rows = rows || [];
      // upperBound is inclusive, but filter defensively in case the index is absent
      // and we fell through to a full scan returning every row.
      rows = rows.filter(function (s) { return (s.due || 0) <= upper; });
      // already due-ordered by the index, but sort defensively
      rows.sort(function (a, b) { return (a.due || 0) - (b.due || 0); });
      return rows;
    }).catch(function () {
      // fall back: read everything from 'sched' and filter/sort in JS
      return allSched().then(function (rows) {
        return rows.filter(function (s) { return (s.due || 0) <= upper; })
                   .sort(function (a, b) { return (a.due || 0) - (b.due || 0); });
      });
    });
  }
  // read every sched row (used for fallbacks + the "already scheduled" id set).
  function allSched() {
    if (!BF.idb) return Promise.resolve([]);
    // INDEX-FREE full keyPath scan (index name null) so a future schema slip that
    // drops the 'due' index can never silently zero the queue; sort in JS.
    return BF.idb.getAllByIndex('sched', null, null, 0).then(function (rows) {
      rows = rows || [];
      rows.sort(function (a, b) { return (a.due || 0) - (b.due || 0); });
      return rows;
    }).catch(function () { return []; });
  }
  function scheduledIdSet() {
    return allSched().then(function (rows) {
      var set = Object.create(null);
      rows.forEach(function (s) { if (s && s.id != null) set[s.id] = 1; });
      return set;
    });
  }

  // Pull up to `room` new-card candidates for the allowed subjects, ordered
  // (hy desc, seq asc) and skipping ids already scheduled. Per-subject we further
  // clamp by that subject's own ceiling (Day-3 vs general), but the live counter
  // (introducedToday) is SHARED across subjects on a mixed day.
  function newCandidates(allowedSubjs, scheduledSet, dateISO, alreadyIntroduced) {
    if (!allowedSubjs || !allowedSubjs.length) return Promise.resolve([]);
    // overall room from the *max* subject ceiling today minus what we've introduced.
    var maxCeil = 0;
    allowedSubjs.forEach(function (s) { maxCeil = Math.max(maxCeil, dailyCeiling(dateISO, s)); });
    var room = maxCeil - (alreadyIntroduced || 0);
    if (room <= 0) return Promise.resolve([]);

    // Gather candidate cards per subject via the 'subj' index (or full scan fallback).
    var perSubj = allowedSubjs.map(function (s) {
      return cardsForSubject(s).then(function (cards) {
        // filter to unintroduced (no sched row) + this subject's ceiling room
        var ceil = dailyCeiling(dateISO, s);
        if (ceil <= 0) return [];
        var avail = [];
        for (var i = 0; i < cards.length; i++) {
          var c = cards[i];
          if (c && c.id != null && !scheduledSet[c.id]) avail.push(c);
        }
        // order: high-yield first, then ascending codal position (seq)
        avail.sort(function (a, b) {
          if ((b.hy ? 1 : 0) !== (a.hy ? 1 : 0)) return (b.hy ? 1 : 0) - (a.hy ? 1 : 0);
          return (a.seq || 0) - (b.seq || 0);
        });
        return avail.slice(0, ceil);   // never offer more than this subject's ceiling
      });
    });

    return Promise.all(perSubj).then(function (lists) {
      // Interleave fairly across subjects on a mixed day, preserving each list's
      // (hy desc, seq asc) order, until the SHARED room is filled.
      var out = [];
      var idx = 0, exhausted = false;
      while (out.length < room && !exhausted) {
        exhausted = true;
        for (var li = 0; li < lists.length; li++) {
          var list = lists[li];
          if (idx < list.length) {
            exhausted = false;
            out.push(list[idx]);
            if (out.length >= room) break;
          }
        }
        idx++;
      }
      return out;
    });
  }
  function cardsForSubject(subj) {
    if (!BF.idb) return Promise.resolve([]);
    // Use a REAL IDBKeyRange.only(subj) on the 'subj' index (a plain {only:…}
    // object would throw DataError in openCursor). Guard for no IDBKeyRange.
    var range = (typeof IDBKeyRange !== 'undefined') ? IDBKeyRange.only(subj) : null;
    return BF.idb.getAllByIndex('cards', 'subj', range, 0).then(function (rows) {
      rows = rows || [];
      // if the index was missing and a full scan returned everything, filter here.
      return rows.filter(function (c) { return c && c.subj === subj; });
    }).catch(function () {
      // fall back to a single full read, filtered by subject (cached after first call)
      return allCardsCached().then(function (all) {
        return all.filter(function (c) { return c.subj === subj; });
      });
    });
  }
  var _allCardsP = null;
  function allCardsCached() {
    if (_allCardsP) return _allCardsP;
    // INDEX-FREE full keyPath scan (index name null) so the fallback can't itself
    // depend on the 'subj' index existing.
    _allCardsP = (BF.idb && typeof BF.idb.getAllByIndex === 'function')
      ? BF.idb.getAllByIndex('cards', null, null, 0).then(function (r) { return r || []; }).catch(function () { return []; })
      : Promise.resolve([]);
    return _allCardsP;
  }

  // ---------------------------------------------------------------------------
  // PERSIST a rating: write the sched row + append a revlog row.
  //   sched row : { id, subj, seq, hy, ...FSRSstate, due }
  //   revlog row: { id?(auto), cardId, subj, rating, ts, state, due, elapsedMs }
  // ---------------------------------------------------------------------------
  function persistReview(cardRec, prevSched, fsrsState, rating, ts) {
    var sched = {
      id: cardRec.id,
      subj: cardRec.subj,
      seq: cardRec.seq,
      hy: cardRec.hy ? 1 : 0,
      stability: fsrsState.stability,
      difficulty: fsrsState.difficulty,
      due: fsrsState.due,
      reps: fsrsState.reps,
      lapses: fsrsState.lapses,
      state: fsrsState.state,
      lastReview: fsrsState.lastReview,
      // FSRS learning/relearning step pointer — MUST be persisted so a stepped card
      // keeps its place across reloads/merges; without it, repeated Good would never
      // graduate out of 'learning'. (null once the card is in review.)
      step: (fsrsState.step === undefined ? null : fsrsState.step)
    };
    var log = {
      cardId: cardRec.id,
      subj: cardRec.subj,
      rating: rating,
      ts: ts,
      state: fsrsState.state,
      due: fsrsState.due,
      lastReview: prevSched && prevSched.lastReview ? prevSched.lastReview : null
    };
    var pPut = BF.idb.put('sched', sched).catch(function () {});
    var pLog = BF.idb.add('revlog', log).catch(function () {
      // some stores use put for revlog; tolerate either
      return BF.idb.put('revlog', log).catch(function () {});
    });
    return Promise.all([pPut, pLog]).then(function () { return sched; });
  }

  // ===========================================================================
  // REVIEWER UI / SESSION
  // ===========================================================================
  var SESSION = null;   // { queue:[{cardRec, sched|null, isNew}], pos, revealed, startTs, lastTickTs, finished }

  function startedFocus(plannedMin) {
    // Starting the reviewer asks the Focus game to begin a session IF it exists.
    // We pass kind:'anki' so focus.js can tailor itself (e.g. skip the "keep Bar
    // Focus on screen" toast that's only meant for the Focus tab), and we send the
    // length under BOTH keys — `minutes` (what focus.js reads today) and
    // `plannedMin` — so the session runs for the real length either way.
    try {
      if (window.Focus && typeof window.Focus.start === 'function') {
        window.Focus.start({ kind: 'anki', minutes: plannedMin, plannedMin: plannedMin });
      }
    } catch (e) { /* Focus is optional — never let it break the reviewer */ }
  }
  // NOTE: the reviewer never calls window.Focus.stop(). On the Focus side, stop() is
  // the give-up/FAIL path (streak + creatures drop). Finishing your due cards or
  // running out the 60+5 timer is a SUCCESS, not a desertion — so when our session
  // ends naturally we simply stop our own clock and leave the Focus session running;
  // focus.js awards the win on its own wall-clock once the planned minutes elapse,
  // and still handles a real "she left the app" via its own visibility guard.

  // accumulate elapsed reviewer time into msUsedToday from wall-clock deltas.
  function accrue(a) {
    if (!SESSION || SESSION.finished) return;
    var t = nowMs();
    if (isFiniteNum(SESSION.lastTickTs)) {
      var dt = t - SESSION.lastTickTs;
      // ignore absurd gaps (tab slept / clock jumped) so a backgrounded tab can't
      // burn the hour; cap each accrual delta at 2 minutes.
      if (dt > 0 && dt < 2 * MIN_MS) a.msUsedToday += dt;
    }
    SESSION.lastTickTs = t;
  }
  function minutesUsed(a) { return (a.msUsedToday || 0) / MIN_MS; }

  function buildSession(onReady, onError) {
    var a = rolloverIfNeeded();
    if (!a) { onError && onError(new Error('store unavailable')); return; }
    var now = nowMs();
    var dateISO = BF.ankiDayISO ? BF.ankiDayISO() : (BF.todayISO ? BF.todayISO() : null);

    // 1) reviews due now (uncapped), 2) compute allowed new for today.
    Promise.all([dueReviews(now), scheduledIdSet()]).then(function (res) {
      var reviews = res[0] || [];
      var schedSet = res[1] || Object.create(null);
      var allowed = allowedSubjectsFor(dateISO);
      // remaining room respects the timer too: if past the hard cap, no new cards.
      var pastHard = minutesUsed(a) >= HARD_MIN;
      var newP = (allowed.length && !pastHard)
        ? newCandidates(allowed, schedSet, dateISO, a.introducedToday)
        : Promise.resolve([]);
      return newP.then(function (news) {
        var queue = [];
        reviews.forEach(function (s) {
          queue.push({ cardId: s.id, sched: s, isNew: false });
        });
        news.forEach(function (c) {
          queue.push({ cardId: c.id, cardRec: c, sched: null, isNew: true });
        });
        // hydrate card records for review rows (we have sched but need front/back)
        return hydrateCards(queue).then(function () {
          SESSION = {
            queue: queue, pos: 0, revealed: false,
            startTs: now, lastTickTs: now, finished: false,
            allowed: allowed, dateISO: dateISO,
            counts: { reviews: reviews.length, news: news.length }
          };
          onReady && onReady(SESSION);
        });
      });
    }).catch(function (err) { onError && onError(err); });
  }
  // fill in cardRec (front/back/subj/seq/hy) for any queue item missing it.
  function hydrateCards(queue) {
    var need = queue.filter(function (q) { return !q.cardRec && q.cardId != null; });
    if (!need.length) return Promise.resolve();
    var gets = need.map(function (q) {
      return BF.idb.get('cards', q.cardId).then(function (rec) {
        q.cardRec = rec || { id: q.cardId, subj: (q.sched && q.sched.subj) || '', seq: 0, hy: 0,
                             front: '(card text unavailable)', back: '' };
      }).catch(function () {
        q.cardRec = { id: q.cardId, subj: (q.sched && q.sched.subj) || '', seq: 0, hy: 0,
                      front: '(card text unavailable)', back: '' };
      });
    });
    return Promise.all(gets);
  }

  // ---- DOM: render the reviewer panel for the current SESSION ----
  function renderReviewer(host) {
    clear(host);
    var a = rolloverIfNeeded();

    var wrap = el('div', 'bf-anki-reviewer');
    // header: counters + timer
    var head = el('div', 'bf-anki-rev-head');
    var left = el('div', 'bf-anki-rev-counts');
    var remaining = SESSION ? (SESSION.queue.length - SESSION.pos) : 0;
    left.appendChild(el('span', 'bf-anki-count', remaining + ' to go'));
    if (SESSION) {
      var sub = el('span', 'bf-anki-subcount');
      sub.textContent = '(' + SESSION.counts.reviews + ' reviews · ' + SESSION.counts.news + ' new · ' + a.introducedToday + ' started today)';
      left.appendChild(sub);
    }
    head.appendChild(left);
    var timer = el('div', 'bf-anki-timer');
    timer.id = 'bf-anki-timer';
    head.appendChild(timer);
    wrap.appendChild(head);

    // soft/hard cap banner area
    var banner = el('div', 'bf-anki-banner');
    banner.id = 'bf-anki-banner';
    wrap.appendChild(banner);

    // card area
    var area = el('div', 'bf-anki-card');
    area.id = 'bf-anki-cardarea';
    wrap.appendChild(area);

    host.appendChild(wrap);
    updateTimerUI();
    drawCard();
  }

  // Natural end of the reviewer: the queue ran out, or the 60+5 timer is spent and
  // there's nothing left to do. This is a SUCCESS, not a give-up — so we just stop
  // our own ticking and DO NOT touch the Focus session. focus.js keeps its own
  // wall-clock and awards the win when the planned minutes elapse (whether she's
  // still on this screen or another Bar Focus tab). Calling Focus.stop here is what
  // used to drop her streak/creatures on a clean finish — we don't anymore.
  function endSession(msg) {
    if (SESSION) SESSION.finished = true;
    stopTickLoop();
    if (msg) { try { BF.toast(msg); } catch (e) {} }
  }

  function currentItem() {
    if (!SESSION || SESSION.pos >= SESSION.queue.length) return null;
    return SESSION.queue[SESSION.pos];
  }

  function drawCard() {
    var area = document.getElementById('bf-anki-cardarea');
    if (!area) return;
    clear(area);
    var a = ankiStore();
    var item = currentItem();

    if (!item) {
      // queue exhausted
      var doneBox = el('div', 'bf-anki-done');
      doneBox.appendChild(el('h3', null, 'Ayan, tapos na for now!'));
      var p = el('p', 'bf-subtle');
      var m = minutesUsed(a);
      p.textContent = 'Wala nang due ngayon. ' + Math.round(m) + ' min ka nag-aral and you started ' + a.introducedToday + ' new cards today -- ang galing mo talaga, love.';
      doneBox.appendChild(p);
      var again = el('button', 'bf-btn', 'Check for more');
      again.addEventListener('click', function () {
        // endSession stopped our timer when the queue ran dry; if there's more to
        // do, rebuild AND restart the tick loop so time keeps accruing correctly.
        buildSession(function () {
          renderReviewer(area.parentNode.parentNode || area);
          startTickLoop();
        }, function () {});
      });
      doneBox.appendChild(again);
      area.appendChild(doneBox);
      endSession(null);
      return;
    }

    var rec = item.cardRec || {};
    // subject + new/review chip
    var meta = el('div', 'bf-anki-cardmeta');
    var chip = el('span', 'bf-subj bf-s-' + (rec.subj || 'x'));
    chip.textContent = subjName(rec.subj);
    meta.appendChild(chip);
    var kind = el('span', 'bf-anki-kind ' + (item.isNew ? 'is-new' : 'is-rev'));
    kind.textContent = item.isNew ? 'NEW' : 'review';
    meta.appendChild(kind);
    if (rec.hy) { var hy = el('span', 'bf-anki-hy'); hy.textContent = 'high-yield'; meta.appendChild(hy); }
    area.appendChild(meta);

    // FRONT (rendered text only — we strip markup so no fabricated styling leaks,
    // and textContent prevents any HTML injection from card data).
    var front = el('div', 'bf-anki-front');
    front.textContent = stripHtml(rec.front);
    area.appendChild(front);

    if (!SESSION.revealed) {
      var showBtn = el('button', 'bf-btn bf-primary bf-anki-show', 'Show answer');
      showBtn.addEventListener('click', function () { SESSION.revealed = true; drawCard(); });
      area.appendChild(showBtn);
      // keyboard: space/enter reveals
      area.setAttribute('tabindex', '-1');
      return;
    }

    // BACK
    var hr = el('div', 'bf-anki-sep'); area.appendChild(hr);
    var back = el('div', 'bf-anki-back');
    back.textContent = stripHtml(rec.back);
    area.appendChild(back);

    // FAIL-LOUD: if the FSRS scheduler isn't loaded, do NOT show rating buttons.
    // Rating a card without FSRS would persist a sched row with no real interval,
    // silently breaking her schedule — so we surface the problem and stop here.
    if (!fsrsReady()) {
      var errBox = el('div', 'bf-anki-banner hard');
      errBox.appendChild(el('span', null, 'The scheduler (fsrs.js) didn’t load, so I can’t grade this card safely. Nothing got saved. Try reloading. If it keeps happening, make sure fsrs.js is sitting in the same folder.'));
      area.appendChild(errBox);
      return;
    }

    // rating buttons (1 Again / 2 Hard / 3 Good / 4 Easy)
    var rateBox = el('div', 'bf-anki-rate');
    [[1, 'Again'], [2, 'Hard'], [3, 'Good'], [4, 'Easy']].forEach(function (r) {
      var b = el('button', 'bf-btn bf-anki-rate-' + r[0], r[1]);
      b.addEventListener('click', function () { rate(r[0]); });
      rateBox.appendChild(b);
    });
    area.appendChild(rateBox);
  }

  function rate(rating) {
    var item = currentItem();
    if (!item) return;
    // FAIL-LOUD guard (defense in depth alongside drawCard's button gating): never
    // run a rating — and never persist an unscheduled sched row — without FSRS.
    if (!fsrsReady()) {
      try { BF.toast('Scheduler didn’t load, so nothing was graded or saved. Try reloading.'); } catch (e) {}
      drawCard();   // re-render so the error banner shows instead of buttons
      return;
    }
    var a = rolloverIfNeeded();
    accrue(a);
    var ts = nowMs();

    // Block introducing brand-new cards past the hard cap (reviews of already-seen
    // cards are still allowed — they protect retention; only NEW intake is capped).
    if (item.isNew && minutesUsed(a) >= HARD_MIN) {
      // skip the unstarted new card out of the queue, keep going with reviews
      SESSION.queue.splice(SESSION.pos, 1);
      SESSION.revealed = false;
      try { BF.toast('Ayan na ang time cap, babe. No more new cards today -- pero tuloy lang sa reviews.'); } catch (e) {}
      drawCard();
      updateTimerUI();
      return;
    }

    // fsrsReady() is guaranteed true here (gated above), so call FSRS directly —
    // no silent fallback to an unscheduled state. A brand-new card seeds via
    // initCard; everything else advances its persisted state via review().
    var prev = item.sched;                      // null for a brand-new card
    var prevState = (item.isNew || !prev) ? window.FSRS.initCard(ts) : prev;
    var next;
    try {
      next = window.FSRS.review(prevState, rating, ts);
    } catch (e) {
      // The scheduler is loaded but blew up on this card. Do NOT persist prevState
      // (its due hasn't advanced — that's the unscheduled-row bug we must avoid).
      // Surface it and leave the card where it is so a reload/retry can recover.
      try { console.error('[anki] FSRS.review threw — card not graded:', e); } catch (e2) {}
      try { BF.toast('Couldn’t schedule that card, so nothing was saved. Give it another tap, or reload.'); } catch (e3) {}
      return;
    }

    var wasNew = item.isNew;
    persistReview(item.cardRec, prev, next, rating, ts).then(function () {
      if (wasNew) {
        a.introducedToday += 1;                  // count the new card on its FIRST rating
      }
      try { BF.save(); } catch (e) {}
      // advance: a lapse/again reschedules the card soon; for the in-session flow we
      // simply move past it (it'll resurface on the next due-build). Keep it simple
      // and lean: linear walk through the queue.
      SESSION.pos += 1;
      SESSION.revealed = false;
      drawCard();
      updateTimerUI();
    }).catch(function () {
      // even if persistence failed, don't get stuck on the card
      SESSION.pos += 1;
      SESSION.revealed = false;
      drawCard();
    });
  }

  // ---- timer UI + tick loop ----
  var _timerHandle = null;
  function updateTimerUI() {
    var a = ankiStore(); if (!a) return;
    var t = document.getElementById('bf-anki-timer');
    var banner = document.getElementById('bf-anki-banner');
    var m = minutesUsed(a);
    var remain = Math.max(0, SOFT_MIN - m);
    if (t) {
      var mm = Math.floor(remain), ss = Math.floor((remain - mm) * 60);
      t.textContent = (m >= SOFT_MIN ? 'over by ' + Math.floor(m - SOFT_MIN) + 'm' : (mm + ':' + (ss < 10 ? '0' : '') + ss + ' left of 60'));
      t.className = 'bf-anki-timer' + (m >= SOFT_MIN ? ' over' : '');
    }
    if (banner) {
      clear(banner);
      if (m >= HARD_MIN) {
        banner.className = 'bf-anki-banner hard';
        banner.appendChild(el('span', null, '65 minutes na. New cards are off now -- tapusin mo na lang ang reviews, or call it for today. Sobra ka nang galing today.'));
      } else if (m >= SOFT_MIN) {
        banner.className = 'bf-anki-banner soft';
        banner.appendChild(el('span', null, '60 minutes na, babe -- tapusin mo muna ’tong card na ’to. May 5-minute buffer ka pa, then new cards stop.'));
      } else {
        banner.className = 'bf-anki-banner';
      }
    }
  }
  function startTickLoop() {
    stopTickLoop();
    _timerHandle = setInterval(function () {
      if (!SESSION || SESSION.finished) { stopTickLoop(); return; }
      var a = rolloverIfNeeded();
      accrue(a);
      try { BF.save(); } catch (e) {}
      updateTimerUI();
      // at the hard cap, if the current card is a not-yet-revealed NEW card, drop it.
      if (minutesUsed(a) >= HARD_MIN) {
        var item = currentItem();
        if (item && item.isNew && !SESSION.revealed) {
          SESSION.queue.splice(SESSION.pos, 1);
          drawCard();
        }
      }
    }, 1000);
  }
  function stopTickLoop() { if (_timerHandle) { clearInterval(_timerHandle); _timerHandle = null; } }

  // ===========================================================================
  // STATIC INFO RENDERERS (settings + high-yield numbers) — no scheduler state.
  // ===========================================================================
  function renderSettings(host) {
    var box = el('div', 'bf-card');
    box.appendChild(el('h3', null, 'Your Anki settings (locked)'));
    var lead = el('p', 'bf-subtle');
    lead.textContent = 'These match the FSRS settings you already checked, so the reviewer here grades cards the exact same way your real deck does. You can’t edit them from here, on purpose. The locked rules: retention 0.90, max interval 90 days, learn 1m/10m, relearn 10m, reviews-first.';
    box.appendChild(lead);

    if (ANKI_SET.length) {
      var tbl = el('table', 'bf-set');
      var thead = el('thead'), trh = el('tr');
      ['Setting', 'Value', 'Why'].forEach(function (h) { trh.appendChild(el('th', null, h)); });
      thead.appendChild(trh); tbl.appendChild(thead);
      var tb = el('tbody');
      ANKI_SET.forEach(function (s) {
        var tr = el('tr');
        tr.appendChild(el('td', 'k', s.setting || ''));
        tr.appendChild(el('td', 'v', s.value || ''));
        tr.appendChild(el('td', null, s.why || ''));
        tb.appendChild(tr);
      });
      tbl.appendChild(tb); box.appendChild(tbl);
    } else {
      box.appendChild(el('p', 'bf-empty', '(Couldn’t load the settings list right now.)'));
    }
    host.appendChild(box);

    // taper bands (from the plan) — the new-card ceiling this reviewer enforces.
    var tap = el('div', 'bf-card');
    tap.appendChild(el('h3', null, 'How new cards taper off'));
    tap.appendChild(el('p', 'bf-subtle', 'The 60-minute timer is the real limit. This is just the cap on how many NEW cards a day. Reviews never get capped. The Day-3 subjects (Criminal, Remedial, Ethics) keep taking new cards a bit longer, to ~' + STOP_DAY3 + ', after everything else stops around ' + STOP_GENERAL + '.'));
    var tt = el('table', 'bf-set');
    var th2 = el('thead'), tr2 = el('tr');
    ['Window', 'New / day'].forEach(function (h) { tr2.appendChild(el('th', null, h)); });
    th2.appendChild(tr2); tt.appendChild(th2);
    var tbb = el('tbody');
    bands().forEach(function (row) {
      if (!row || row.length < 3) return;
      var tr = el('tr');
      tr.appendChild(el('td', 'k', BF.fmtDateLong ? (BF.fmtDateLong(row[0]) + ' – ' + BF.fmtDateLong(row[1])) : (row[0] + ' – ' + row[1])));
      tr.appendChild(el('td', 'v', String(row[2])));
      tbb.appendChild(tr);
    });
    var trStop = el('tr');
    trStop.appendChild(el('td', 'k', 'after ' + STOP_GENERAL));
    trStop.appendChild(el('td', 'v', '0 (general) · Day-3 to ' + STOP_DAY3));
    tbb.appendChild(trStop);
    tt.appendChild(tbb); tap.appendChild(tt);
    host.appendChild(tap);
  }

  // ---- High-Yield Numbers: STRICT number filter over the seed, in JS ----
  // Mirrors _build_app.py's _STRICT_NUM exactly in INTENT (kept identical here so
  // the in-app list and the printable sheet agree). KEEPS genuine periods /
  // deadlines / amounts / fractions / shares / percents / voting thresholds;
  // EXCLUDES bare article/section numbers (a number only qualifies when bound to a
  // unit/amount/fraction/percent — never on its own).
  var STRICT_NUM = new RegExp(
    '(?:\\b\\d{1,4}\\s*(?:day|days|week|weeks|month|months|year|years|hour|hours)\\b)' + // N day/week/month/year/hour
    '|(?:\\bwithin\\b)' +                                                                // "within ..."
    '|(?:(?:₱|php|p)\\s?\\d[\\d,]*)' +                                              // ₱/PHP/P amounts
    '|(?:\\b\\d+\\s*/\\s*\\d+\\b)' +                                                     // fractions d/d
    '|(?:\\bnot\\s+(?:less|more)\\s+than\\b)' +                                          // not less/more than
    '|(?:\\b\\d{1,3}(?:\\.\\d+)?\\s*%|\\bpercent\\b|\\bper\\s*cent\\b|\\bpercentum\\b)' + // percent
    '|(?:\\btwo[\\s-]?thirds?\\b|\\bthree[\\s-]?fourths?\\b|\\bthree[\\s-]?quarters?\\b' +
    '|\\bone[\\s-]?half\\b|\\bmajority\\b|\\bplurality\\b)',                              // voting thresholds / shares
    'i'
  );
  function strictNumberBits(text) { return STRICT_NUM.test(text || ''); }

  var NUMBERS_CAP = 90;              // per-subject cap (keep the page lean for her phone)
  var _numbersCache = null;
  // build {subjKey:[front lines]} from the loaded seed (high-yield fronts with a real
  // number/period/amount). Uses the SAME seed source as the reviewer.
  function buildNumbers() {
    if (_numbersCache) return Promise.resolve(_numbersCache);
    return loadSeed().then(function (seed) {
      var out = {};
      if (!seed || !Array.isArray(seed.cards)) { _numbersCache = out; return out; }
      var fields = seed.fields || ['id', 'subj', 'seq', 'hy', 'front', 'back'];
      var iSubj = fields.indexOf('subj'), iHy = fields.indexOf('hy'),
          iFront = fields.indexOf('front'), iBack = fields.indexOf('back');
      var seen = {};
      var rows = seed.cards;
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        var subj = r[iSubj];
        if (!subj) continue;
        var frontTxt = stripHtml(r[iFront]);
        if (!frontTxt) continue;
        // high-yield gate: the seed already flags hy; require it AND a strict number
        var isHy = !!r[iHy];
        if (!isHy) continue;
        if (!strictNumberBits(frontTxt)) continue;
        var bucket = out[subj] || (out[subj] = []);
        var s = seen[subj] || (seen[subj] = Object.create(null));
        var key = frontTxt.toLowerCase();
        if (s[key]) continue;
        s[key] = 1;
        if (bucket.length >= NUMBERS_CAP) continue;
        bucket.push(frontTxt);
      }
      _numbersCache = out;
      return out;
    }).catch(function () { return {}; });
  }

  function renderNumbers(host) {
    var box = el('div', 'bf-card');
    box.appendChild(el('h3', null, 'High-Yield Numbers'));
    var lead = el('p', 'bf-subtle');
    lead.textContent = 'All the number-heavy prompts (periods, deadlines, fractions, amounts, percents, voting thresholds) pulled off the FRONT of your own high-yield cards, sorted by subject. Handy for drilling the figures that are easy to mix up.';
    box.appendChild(lead);
    var note = el('div', 'bf-note');
    note.appendChild(el('strong', null, 'auto-extracted from your deck — verify vs your reviewer. '));
    note.appendChild(document.createTextNode('These are the prompts, not the answers (the numbers live on the back of each card). A text filter pulled this together, so double-check each one against your codal or reviewer before you trust it.'));
    box.appendChild(note);

    var listHost = el('div', 'bf-hy-host');
    listHost.appendChild(el('p', 'bf-subtle', 'pulling these together…'));
    box.appendChild(listHost);
    host.appendChild(box);

    buildNumbers().then(function (NUM) {
      clear(listHost);
      var grand = 0;
      SUBJ_ORDER.forEach(function (k) { grand += (NUM[k] || []).length; });
      if (!grand) { listHost.appendChild(el('p', 'bf-empty', 'Didn’t find any number-heavy lines to pull.')); return; }
      var tot = el('p', 'bf-tagline');
      var nSubj = SUBJ_ORDER.filter(function (k) { return (NUM[k] || []).length; }).length;
      tot.textContent = grand + ' lines across ' + nSubj + ' subjects.';
      listHost.appendChild(tot);
      SUBJ_ORDER.forEach(function (k) {
        var items = NUM[k] || [];
        if (!items.length) return;
        var det = el('details', 'bf-hy-det');
        var sm = el('summary');
        sm.appendChild(el('span', 'bf-subj bf-s-' + k, subjName(k)));
        var ct = el('span', 'bf-tagline'); ct.style.marginLeft = '8px'; ct.textContent = items.length + ' lines';
        sm.appendChild(ct);
        det.appendChild(sm);
        var ol = el('ol', 'bf-hy-list');
        items.forEach(function (fr) { ol.appendChild(el('li', null, fr)); });  // textContent — safe
        det.appendChild(ol);
        listHost.appendChild(det);
      });
    });
  }

  // ===========================================================================
  // PROVISION FINDER — search her own 11,340 codal cards for the exact words.
  //
  //   Her #1 gap is producing the exact language of a legal basis (great intuition,
  //   fuzzy wording). This searches ONLY her deck (no fabricated content) so she can
  //   look up the codal's own phrasing, copy it, or log it to the Weak ladder as a
  //   drill. Depends ONLY on loadSeed() (the same seed the reviewer/Numbers use) —
  //   NOT on IndexedDB — so it works on file:// via window.__CARDS__ and even when
  //   the IDB seed failed (that's why render() draws it in BOTH branches).
  // ===========================================================================
  // Lazy one-time search index built from the seed. Shape per entry:
  //   { id, subj, seq, hy, frontText, backText, hay }
  // hay is the lower-cased (front+' '+back) stripped text for token substring match.
  var _finderIndexP = null;         // memoised Promise (build once per session)
  function finderIndex() {
    if (_finderIndexP) return _finderIndexP;
    _finderIndexP = loadSeed().then(function (seed) {
      var out = [];
      if (!seed || !Array.isArray(seed.cards)) return out;
      var fields = seed.fields || ['id', 'subj', 'seq', 'hy', 'front', 'back'];
      var iId = fields.indexOf('id'), iSubj = fields.indexOf('subj'), iSeq = fields.indexOf('seq'),
          iHy = fields.indexOf('hy'), iFront = fields.indexOf('front'), iBack = fields.indexOf('back');
      var rows = seed.cards;
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        var ft = stripHtml(r[iFront]);
        var bt = stripHtml(r[iBack]);
        out.push({
          id: r[iId],
          subj: r[iSubj] || '',
          seq: +r[iSeq] || 0,
          hy: r[iHy] ? 1 : 0,
          frontText: ft,
          backText: bt,
          hay: (ft + ' ' + bt).toLowerCase()
        });
      }
      return out;
    }).catch(function () { return []; });
    return _finderIndexP;
  }

  // Copy text to the clipboard, OFFLINE-SAFE: try the async Clipboard API, but fall
  // back to a hidden <textarea> + document.execCommand('copy') for file:// / older
  // Safari where navigator.clipboard is unavailable or blocked.
  function copyText(text) {
    text = text == null ? '' : String(text);
    try {
      if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        return navigator.clipboard.writeText(text).then(function () { return true; },
                                                        function () { return execCopy(text); });
      }
    } catch (e) {}
    return Promise.resolve(execCopy(text));
  }
  function execCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'absolute';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      return ok;
    } catch (e) { return false; }
  }
  function trunc(s, n) { s = s == null ? '' : String(s); return s.length > n ? s.slice(0, n) : s; }

  // Run the query against the (lazily built) index and paint results into listHost.
  function runFinderSearch(q, subjFilter, hyOnly, listHost) {
    var query = (q || '').toLowerCase().trim();
    clear(listHost);
    // min 2 chars — below that, show nothing (not the empty state) so the box is calm.
    if (query.length < 2) {
      listHost.appendChild(el('p', 'bf-finder-count bf-subtle', 'Type at least two letters to search your deck.'));
      return;
    }
    var tokens = query.split(/\s+/).filter(function (t) { return t.length; });
    finderIndex().then(function (idx) {
      var matches = [];
      for (var i = 0; i < idx.length; i++) {
        var c = idx[i];
        if (subjFilter && c.subj !== subjFilter) continue;
        if (hyOnly && !c.hy) continue;
        var ok = true;
        for (var t = 0; t < tokens.length; t++) {
          if (c.hay.indexOf(tokens[t]) < 0) { ok = false; break; }
        }
        if (ok) matches.push(c);
      }
      // sort: high-yield first, then ascending codal position (seq)
      matches.sort(function (a, b) {
        if (b.hy !== a.hy) return b.hy - a.hy;
        return a.seq - b.seq;
      });
      clear(listHost);
      if (!matches.length) {
        // S2 — empty state (functional, clear English per _voice.md)
        listHost.appendChild(el('p', 'bf-finder-count bf-empty',
          'No matches. Try fewer or simpler words — the cards use the codal’s own language.'));
        return;
      }
      var shown = matches.slice(0, 25);
      var count = el('p', 'bf-finder-count');
      count.textContent = matches.length + (matches.length === 1 ? ' match' : ' matches')
        + (matches.length > shown.length ? ' (showing first ' + shown.length + ')' : '');
      listHost.appendChild(count);

      var ul = el('div', 'bf-finder-results');
      shown.forEach(function (c) { ul.appendChild(finderRow(c)); });
      listHost.appendChild(ul);
    });
  }

  // One result row: subject chip + front + back + Copy + Log-to-Weak.
  function finderRow(c) {
    var row = el('div', 'bf-finder-row');
    // meta line: subject chip via the app-wide chipSpan (styled .subj s-<key>) + hy tag
    var meta = el('div', 'bf-finder-meta');
    if (BF.chipSpan) meta.appendChild(BF.chipSpan(c.subj, subjName(c.subj)));
    else { var ch = el('span', 'subj ' + (BF.subjCss ? BF.subjCss(c.subj) : 's-' + c.subj)); ch.textContent = subjName(c.subj); meta.appendChild(ch); }
    if (c.hy) { var hy = el('span', 'bf-anki-hy'); hy.textContent = 'high-yield'; meta.appendChild(hy); }
    row.appendChild(meta);

    var front = el('div', 'bf-finder-front');
    front.textContent = c.frontText;             // textContent — safe, no injection
    row.appendChild(front);
    var back = el('div', 'bf-finder-back');
    back.textContent = c.backText;
    row.appendChild(back);

    var btns = el('div', 'bf-finder-btns');
    var copy = el('button', 'btn sm', 'Copy');
    copy.addEventListener('click', function () {
      copyText(c.frontText + '\n\n' + c.backText).then(function (ok) {
        try { BF.toast(ok ? 'Copied.' : 'Couldn’t copy automatically — select and copy the text.'); } catch (e) {}
      });
    });
    btns.appendChild(copy);

    var logw = el('button', 'btn sm', 'Log to Weak');
    logw.addEventListener('click', function () {
      // CRITICAL: store the 8-key deck subject, NEVER subjName() — Weak items key on
      // the deck subject everywhere (chip styling + subject filter). A display name
      // would produce an unstyled s-Taxation chip and break the Weak subject filter.
      try {
        BF.addWeak({ subject: c.subj, topic: trunc(c.frontText, 120), ruleMissed: trunc(c.backText, 200), source: 'finder' });
        BF.toast('Logged. It’ll come back as a drill.');   // S3
      } catch (e) {}
      logw.textContent = 'logged ✓';
      logw.disabled = true;
    });
    btns.appendChild(logw);
    row.appendChild(btns);
    return row;
  }

  function renderFinder(host) {
    var box = el('div', 'bf-card bf-finder');
    box.appendChild(el('h3', null, 'Provision Finder'));       // S4 title (feature name, English)
    // S4 subtitle (warm, Taglish) — proofread pending; see Tagalog to Proofread.md
    box.appendChild(el('p', 'bf-subtle', 'Di mo ma-recall ang exact words? Nasa sarili mong deck lang ’yan — hanapin mo dito.'));

    var controls = el('div', 'bf-finder-controls');
    // text input (S1 placeholder)
    var input = el('input', 'bf-finder-q');
    input.type = 'text';
    input.setAttribute('placeholder', 'Search your codal cards — e.g. ‘double taxation’, ‘Rule 45’…');
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('autocapitalize', 'off');
    input.setAttribute('spellcheck', 'false');
    controls.appendChild(input);

    // subject <select>: All + the 8 deck subjects (labels via BF.subjName)
    var sel = el('select', 'bf-finder-subj');
    var optAll = el('option', null, 'All subjects'); optAll.value = ''; sel.appendChild(optAll);
    SUBJ_ORDER.forEach(function (k) {
      var o = el('option', null, subjName(k)); o.value = k; sel.appendChild(o);
    });
    controls.appendChild(sel);

    // high-yield-only checkbox
    var hyLabel = el('label', 'bf-finder-hy');
    var hyBox = el('input'); hyBox.type = 'checkbox'; hyLabel.appendChild(hyBox);
    hyLabel.appendChild(document.createTextNode(' High-yield only'));
    controls.appendChild(hyLabel);

    box.appendChild(controls);

    var listHost = el('div', 'bf-finder-listhost');
    box.appendChild(listHost);
    host.appendChild(box);

    function doSearch() { runFinderSearch(input.value, sel.value, hyBox.checked, listHost); }

    // 250 ms debounce on typing; instant on subject/hy toggle.
    var deb = null;
    input.addEventListener('input', function () {
      if (deb) clearTimeout(deb);
      deb = setTimeout(doSearch, 250);
    });
    sel.addEventListener('change', doSearch);
    hyBox.addEventListener('change', doSearch);

    // Consume an Essay→Finder handoff: BF.finderPrefill = {q, subj}. Fill, search,
    // scroll into view, then DELETE the field so a later tab visit doesn't re-fire it.
    var pf = BF.finderPrefill;
    if (pf && typeof pf === 'object') {
      try {
        if (typeof pf.q === 'string') input.value = pf.q;
        if (typeof pf.subj === 'string') {
          // only accept a subject the select actually offers
          for (var oi = 0; oi < sel.options.length; oi++) {
            if (sel.options[oi].value === pf.subj) { sel.value = pf.subj; break; }
          }
        }
      } catch (e) {}
      try { delete BF.finderPrefill; } catch (e) { BF.finderPrefill = null; }
      doSearch();
      try { box.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { try { box.scrollIntoView(); } catch (e2) {} }
    }
  }

  // ===========================================================================
  // TAB rendering: the seed splash, the reviewer launcher, and the info panels.
  // ===========================================================================
  function renderSplash(host, pct) {
    clear(host);
    var box = el('div', 'bf-card bf-anki-splash');
    box.appendChild(el('h3', null, 'Inaayos ko muna ang deck mo'));
    var p = el('p', 'bf-subtle', 'Sini-save ang lahat ng 11,340 cards dito sa phone mo so they work offline -- iisang beses lang ito, the first time you open it. Sandali lang, babe.');
    box.appendChild(p);
    var bar = el('div', 'bf-pbar'); var fill = el('i'); fill.style.width = (pct || 0) + '%';
    bar.appendChild(fill); box.appendChild(bar);
    var lbl = el('div', 'bf-tagline'); lbl.id = 'bf-anki-splash-pct'; lbl.textContent = 'inaayos ang deck mo… ' + (pct || 0) + '%';
    box.appendChild(lbl);
    host.appendChild(box);
  }

  // Wire a "Start reviewing" button: begins the Focus session (if any), builds the
  // queue, and swaps the launcher card for the live reviewer. Shared by the
  // has-new-cards state and the reviews-only-with-due state so they behave the same.
  function makeStartButton(box, minutesNow) {
    var start = el('button', 'bf-btn bf-primary', 'Start reviewing');
    start.addEventListener('click', function () {
      // plannedMin = min(60, time left to the soft cap), at least 1 minute.
      var leftToSoft = Math.max(1, Math.ceil(SOFT_MIN - minutesNow));
      var planned = Math.min(60, leftToSoft);
      startedFocus(planned);
      var area = el('div', 'bf-anki-revhost');
      box.appendChild(area);
      start.disabled = true;
      buildSession(function () {
        renderReviewer(area);
        startTickLoop();
      }, function (err) {
        clear(area);
        area.appendChild(el('p', 'bf-empty', 'Hmm, couldn’t get the reviewer going (' + (err && err.message ? err.message : 'unknown error') + '). Try again in a sec.'));
        start.disabled = false;
      });
    });
    return start;
  }

  // ---------------------------------------------------------------------------
  // ANKI HEALTH STRIP — a small, honest, READ-ONLY dashboard on the launcher card.
  //
  //   again rate (7d) : share of ratings that were "Again" (rating===1) across ALL
  //                     revlog reps in the last 7 anki-days. Lower is better; ~10%
  //                     tracks the 0.90 desired-retention target. Guarded n>=20 else
  //                     "—". ⚠️ We do NOT compute "true retention": revlog rows store
  //                     the POST-review state (a failed review lands as 'relearning',
  //                     a learning graduation as 'review'), so filtering on state
  //                     would read ~100% forever. Again-rate is the honest proxy.
  //   due now         : sched rows whose due <= now (what the reviewer would queue).
  //   new today x/y   : introducedToday / today's ceiling (0 on rest/exam/post-stop).
  //   seen            : sched rows with reps>0 (cards she has actually started).
  //   No writes anywhere; reuses the existing IDB read helpers.
  // ---------------------------------------------------------------------------
  // Local epoch ms for an ISO date at a given local hour (used for the 7-day cutoff).
  function isoToLocalMs(iso, hour) {
    if (typeof iso !== 'string') return NaN;
    var p = iso.split('-');
    if (p.length !== 3) return NaN;
    var d = new Date(+p[0], (+p[1]) - 1, +p[2], hour || 0, 0, 0, 0);
    return d.getTime();
  }
  function computeHealth(now) {
    // 7 anki-days = today's anki-day + the 6 before it; window opens at 4 AM local of
    // the earliest day (matches the anki-day 4 AM cutoff). revlog rows carry ts (epoch
    // ms) but no 'day' field, so we filter by ts against this computed cutoff.
    var todayAnki = BF.ankiDayISO ? BF.ankiDayISO() : (BF.todayISO ? BF.todayISO() : null);
    var startISO = (todayAnki && BF.addDays) ? BF.addDays(todayAnki, -6) : todayAnki;
    var cutoff = isoToLocalMs(startISO, 4);
    var pRev = (BF.idb && typeof BF.idb.getAllByIndex === 'function')
      ? BF.idb.getAllByIndex('revlog', null, null, 0).then(function (r) { return r || []; }).catch(function () { return []; })
      : Promise.resolve([]);
    var pSched = allSched();   // index-free full scan; already defined above
    return Promise.all([pRev, pSched]).then(function (res) {
      var rev = res[0] || [], sched = res[1] || [];
      // again rate (7d): share of rating===1 across ALL reps in the window.
      var n = 0, again = 0;
      for (var i = 0; i < rev.length; i++) {
        var lg = rev[i];
        if (!lg) continue;
        var ts = +lg.ts;
        if (!isFiniteNum(ts)) continue;
        if (isFiniteNum(cutoff) && ts < cutoff) continue;
        n++;
        if (+lg.rating === 1) again++;
      }
      var againRate = (n >= 20) ? (Math.round(100 * again / n) + '%') : '—';
      // due now + total seen from the sched store.
      var dueNow = 0, seen = 0;
      for (var j = 0; j < sched.length; j++) {
        var s = sched[j];
        if (!s) continue;
        if ((s.due || 0) <= now) dueNow++;
        if ((s.reps || 0) > 0) seen++;
      }
      return { againRate: againRate, dueNow: dueNow, seen: seen };
    }).catch(function () { return { againRate: '—', dueNow: 0, seen: 0 }; });
  }
  // Build the strip element and fill it asynchronously. new-today x/y is synchronous
  // (from the store + today's ceiling); the rest arrive from computeHealth().
  function buildHealthStrip(dateISO, a, maxCeil) {
    var strip = el('div', 'bf-health');
    function item(numText, labelText, id) {
      var it = el('div', 'bf-health-item');
      var num = el('div', 'bf-health-num', numText);
      if (id) num.id = id;
      it.appendChild(num);
      it.appendChild(el('div', 'bf-health-lbl', labelText));
      strip.appendChild(it);
      return num;
    }
    item('…', 'again rate (7d)', 'bf-health-again');
    item('…', 'due now', 'bf-health-due');
    // new today x/y — known synchronously.
    item((a ? a.introducedToday : 0) + '/' + (maxCeil || 0), 'new today', null);
    item('…', 'seen', 'bf-health-seen');

    computeHealth(nowMs()).then(function (h) {
      var ag = document.getElementById('bf-health-again'); if (ag) ag.textContent = h.againRate;
      var du = document.getElementById('bf-health-due'); if (du) du.textContent = String(h.dueNow);
      var se = document.getElementById('bf-health-seen'); if (se) se.textContent = String(h.seen);
    });
    return strip;
  }

  function renderLauncher(host) {
    var a = rolloverIfNeeded();
    var box = el('div', 'bf-card');
    box.appendChild(el('h2', null, 'Anki for today'));
    var lead = el('p', 'bf-subtle');
    var dateISO = BF.ankiDayISO ? BF.ankiDayISO() : (BF.todayISO ? BF.todayISO() : '');
    var allowed = allowedSubjectsFor(dateISO);

    // The real question for the launcher is NOT "are any subjects allowed today?"
    // but "is there any NEW-card room today?". On launch days, on rest/exam days,
    // and once the taper has dropped a subject to 0 new/day, the ceiling is 0 even
    // though a subject is technically "allowed" — so branching on allowed.length
    // used to print a confusing "Civil ≤0". Branch on the ceiling instead: list only
    // the subjects that actually have room, and otherwise show a clean reviews-only
    // card (offer due reviews; if none, a friendly "nothing due" note — never "≤0").
    var withRoom = allowed.filter(function (s) { return dailyCeiling(dateISO, s) > 0; });
    var maxCeil = 0;
    withRoom.forEach(function (s) { maxCeil = Math.max(maxCeil, dailyCeiling(dateISO, s)); });

    // Read-only health strip (again rate 7d · due now · new today x/y · seen), common
    // to both the has-new-room and reviews-only branches below.
    box.appendChild(buildHealthStrip(dateISO, a, maxCeil));

    var m = minutesUsed(a);
    var tlineText = 'Time on cards today: ' + Math.round(m) + ' / 60 min' +
      (m >= HARD_MIN ? ' (you’re at the hard stop)' : (m >= SOFT_MIN ? ' (past the 60-min mark)' : ''));

    if (maxCeil > 0) {
      // NEW cards are available today.
      var parts = withRoom.map(function (s) { return subjName(s) + ' ≤' + dailyCeiling(dateISO, s); });
      lead.textContent = 'New cards today (' + dateISO + '): ' + parts.join(', ') + '. ' + a.introducedToday + ' na ang nasimulan mo so far -- kaya mo ’to, babe.';
      box.appendChild(lead);
      box.appendChild(el('p', 'bf-subtle', tlineText));
      box.appendChild(makeStartButton(box, m));
      host.appendChild(box);
      return;
    }

    // REVIEWS-ONLY: no new-card room today. Don't promise a launcher until we know
    // whether anything is actually due — check the schedule, then fill the card.
    lead.textContent = 'No new cards today (' + dateISO + ') -- reviews day tayo, babe. (Could be a launch/setup day, a rest day, the exam window, or a subject that’s already past its new-card cutoff.)';
    box.appendChild(lead);
    box.appendChild(el('p', 'bf-subtle', tlineText));
    var pending = el('p', 'bf-subtle bf-anki-due-check', 'Tinitingnan ko kung ano ang due…');
    box.appendChild(pending);
    host.appendChild(box);

    dueReviews(nowMs()).then(function (due) {
      var n = (due && due.length) || 0;
      if (pending.parentNode) pending.parentNode.removeChild(pending);
      if (n > 0) {
        box.appendChild(el('p', 'bf-subtle', 'May ' + n + ' card' + (n === 1 ? '' : 's') + ' due for review. Tapusin natin habang sariwa pa sa isip mo.'));
        box.appendChild(makeStartButton(box, m));
      } else {
        // genuinely nothing to do — a calm, encouraging dead-stop (no broken button).
        var done = el('div', 'bf-anki-done');
        done.appendChild(el('p', 'bf-subtle', 'Walang due ngayon, at wala ring bagong cards for today. Sakto lahat ang deck mo -- magpahinga ka na, love. Sasabihin ko sa’yo ’pag may bago.'));
        box.appendChild(done);
      }
    }).catch(function () {
      // if the due-check itself fails, fall back to offering the reviewer rather
      // than stranding her with nothing — buildSession will simply show "all done".
      if (pending.parentNode) pending.parentNode.removeChild(pending);
      box.appendChild(makeStartButton(box, m));
    });
  }

  function render(rootEl) {
    if (!rootEl) return;
    clear(rootEl);
    var a = rolloverIfNeeded();

    // info panels first if seeding is still going; we render the splash then swap.
    var seedHost = el('div', 'bf-anki-seedhost');
    rootEl.appendChild(seedHost);
    renderSplash(seedHost, 0);

    ensureSeeded(function (pct) {
      var lbl = document.getElementById('bf-anki-splash-pct');
      var bar = seedHost.querySelector('.bf-pbar > i');
      if (lbl) lbl.textContent = 'inaayos ang deck mo… ' + pct + '%';
      if (bar) bar.style.width = pct + '%';
    }).then(function () {
      // seeded (or already) — render the real tab.
      clear(rootEl);
      renderLauncher(rootEl);
      renderSettings(rootEl);
      renderNumbers(rootEl);
      // Finder after the numbers panel; depends only on loadSeed(), not the IDB store.
      renderFinder(rootEl);
    }).catch(function (err) {
      clear(rootEl);
      var box = el('div', 'bf-card');
      box.appendChild(el('h3', null, 'Anki'));
      box.appendChild(el('p', 'bf-empty', 'Couldn’t load the deck onto this phone (' + (err && err.message ? err.message : 'unknown') + '). The settings and high-yield numbers below still work, so you’re not stuck.'));
      rootEl.appendChild(box);
      // settings + numbers don't need the seeded store (numbers reads the seed file).
      renderSettings(rootEl);
      renderNumbers(rootEl);
      // Finder MUST render here too — it needs only loadSeed(), not IDB — so an
      // Essay→Finder handoff (BF.finderPrefill) is never dropped when seeding fails.
      renderFinder(rootEl);
    });
  }

  function onShow() {
    // re-accrue/rollover and refresh the timer if a session is live; otherwise the
    // tab's render() handles a fresh draw. Keep it cheap.
    var a = rolloverIfNeeded();
    if (SESSION && !SESSION.finished) {
      // reset the tick anchor so time spent on other tabs isn't charged.
      SESSION.lastTickTs = nowMs();
      updateTimerUI();
      startTickLoop();
    }
  }

  // Pause time accrual when the app is hidden/backgrounded; resume on visible.
  // (Guarded: BF.onAppHidden/Visible exist per contract, but degrade if not.)
  try {
    if (typeof BF.onAppHidden === 'function') {
      BF.onAppHidden(function () {
        var a = rolloverIfNeeded(); accrue(a);
        if (SESSION) SESSION.lastTickTs = null;   // stop charging while hidden
        try { BF.save(); } catch (e) {}
        stopTickLoop();
      });
    }
    if (typeof BF.onAppVisible === 'function') {
      BF.onAppVisible(function () {
        var a = rolloverIfNeeded();
        if (SESSION && !SESSION.finished) { SESSION.lastTickTs = nowMs(); startTickLoop(); updateTimerUI(); }
      });
    }
  } catch (e) {}

  // ---------------------------------------------------------------------------
  // Register the tab. app.js fixes tab order for known ids; we just provide the
  // render/onShow + a label/icon.
  // ---------------------------------------------------------------------------
  BF.registerTab('anki', {
    label: 'Anki',
    icon: '🃏',   // 🃏 playing-card joker (decorative, original; no third-party art)
    render: render,
    onShow: onShow
  });

})();
