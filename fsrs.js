/* =============================================================================
 * Bar Focus — fsrs.js
 * A compact, dependency-free FSRS-6 scheduler, exposed as window.FSRS.
 *
 * Plain <script> (no ES module / no import). Pure math; the only global it
 * creates is window.FSRS. Safe to run offline, same-origin, file:// or https://.
 *
 * It mirrors Dianne's LOCKED Anki settings exactly (so the app's schedule and
 * her real Anki deck agree):
 *   - desired retention .................. 0.90
 *   - maximum interval ................... 90 days
 *   - learning steps ..................... 1m, 10m
 *   - relearning steps ................... 10m
 *   - fuzz ............................... OFF (deterministic intervals)
 *   - FSRS-6 default 21-weight parameter vector (no per-user optimisation here;
 *     defaults are what Anki uses until she runs Optimize on real history).
 * None of these are surfaced in any UI — they are baked in here.
 *
 * RUNTIME CONTRACT (consumed by anki.js / focus.js):
 *   window.FSRS = {
 *     initCard(nowMs) -> state,
 *     review(state, rating, nowMs) -> state,   // rating: 1=Again 2=Hard 3=Good 4=Easy
 *     LOCKED: { retention:0.90, maxInterval:90 }
 *   }
 *   state = { stability, difficulty, due, reps, lapses,
 *             state:'new'|'learning'|'review'|'relearning', lastReview }
 *
 *   - Short intervals (learning / relearning) follow the STEPS above; `due` is
 *     then nowMs + stepMinutes*60000, and stability is the FSRS short-term
 *     (same-day) stability so a later graduation has a sane starting point.
 *   - Graduated cards use the FSRS interval (in DAYS), clamped to <= 90 days,
 *     rounded to a whole day, then `due` = nowMs + intervalDays*86400000.
 *   - rating 1 (Again) on a review/relearning card lapses it -> 'relearning'
 *     and reschedules at the 10m relearn step (never increases stability).
 *
 * Algorithm reference: FSRS-6 (open-spaced-repetition). See the math section
 * for the exact formulas + default weights used.
 * ========================================================================== */
(function (root) {
  'use strict';

  // --------------------------------------------------------------------------
  // LOCKED parameters (her verified Anki config — exposed read-only, NO UI).
  // --------------------------------------------------------------------------
  var DESIRED_RETENTION = 0.90;   // FSRS "desired retention"
  var MAX_INTERVAL_DAYS = 90;     // exam is ~87 days out; nothing parks past it
  var S_MIN = 0.001;              // FSRS minimum stability floor (days)

  // Learning / relearning STEPS, in MINUTES (Anki "1m 10m" / "10m").
  var LEARNING_STEPS   = [1, 10]; // applied while state === 'learning'
  var RELEARNING_STEPS = [10];    // applied while state === 'relearning'

  // FSRS-6 DEFAULT weights, w[0..20] (21 params). These are the values Anki
  // ships with and uses until a user runs Optimize on their own review history.
  var W = [
    0.2120, 1.2931, 2.3065, 8.2956,   // w0..w3  : initial stability per rating
    6.4133, 0.8334,                   // w4,w5   : initial difficulty
    3.0194, 0.0010,                   // w6,w7   : difficulty delta + mean reversion
    1.8722, 0.1666, 0.7960,           // w8,w9,w10 : stability-after-success
    1.4835, 0.0614, 0.2629, 1.6483,   // w11..w14 : stability-after-failure
    0.6014, 1.8729,                   // w15,w16 : hard penalty / easy bonus
    0.5425, 0.0912, 0.0658,           // w17,w18,w19 : short-term (same-day)
    0.1542                            // w20     : decay (DECAY = -w20)
  ];

  // FSRS-6 power-forgetting-curve constants (decay is parameterised by w20).
  var DECAY = -W[20];
  // factor chosen so that R(t=S) === 0.9 (i.e. stability is the 90%-retention age).
  var FACTOR = Math.pow(0.9, 1.0 / DECAY) - 1.0;

  var DAY_MS = 86400000;
  var MIN_MS = 60000;

  // --------------------------------------------------------------------------
  // Small numeric guards.
  // --------------------------------------------------------------------------
  function clamp(x, lo, hi) { return x < lo ? lo : (x > hi ? hi : x); }
  function isFiniteNum(x) { return typeof x === 'number' && isFinite(x); }
  function safeStability(s) {
    // never let stability fall below the floor or go non-finite
    if (!isFiniteNum(s) || s < S_MIN) return S_MIN;
    return s;
  }
  function normRating(r) {
    // accept anything; coerce to an integer 1..4 (defaults to Good)
    r = Math.round(+r);
    if (!(r >= 1 && r <= 4)) return 3;
    return r;
  }
  function normNow(nowMs) {
    return isFiniteNum(nowMs) ? nowMs : Date.now();
  }

  // --------------------------------------------------------------------------
  // FSRS-6 math (pure functions of stability/difficulty/retrievability).
  // --------------------------------------------------------------------------

  // R(t,S): probability of recall after t days at stability S.
  function forgettingCurve(elapsedDays, stability) {
    var t = elapsedDays < 0 ? 0 : elapsedDays;
    return Math.pow(1 + FACTOR * t / stability, DECAY);
  }

  // Interval (in days) to reach the desired retention from a given stability.
  // Inverse of the forgetting curve at R = DESIRED_RETENTION.
  function intervalDays(stability) {
    var raw = (stability / FACTOR) * (Math.pow(DESIRED_RETENTION, 1.0 / DECAY) - 1.0);
    var d = Math.round(raw);
    return clamp(d, 1, MAX_INTERVAL_DAYS);   // >=1 day, <=90 days (LOCKED)
  }

  // Initial stability for a brand-new card given the first rating: S0(G)=w[G-1].
  function initialStability(rating) {
    return safeStability(W[rating - 1]);
  }

  // Initial difficulty: D0(G) = w4 - exp(w5*(G-1)) + 1.
  //  - initialDifficultyRaw(): the UNCLAMPED value. Canonical FSRS uses the raw
  //    D0(Easy) as the mean-reversion target inside nextDifficulty (its
  //    `_initial_difficulty(rating=Easy, clamp=False)`), and with the default
  //    weights D0(Easy) is < 1 (about -4.77), so clamping it here would change the
  //    difficulty trajectory and break Anki parity. Keep it unclamped for that use.
  //  - initialDifficulty(): the clamped [1,10] value, used to SEED a brand-new
  //    card's difficulty (canonical clamps there).
  function initialDifficultyRaw(rating) {
    return W[4] - Math.exp(W[5] * (rating - 1)) + 1;
  }
  function initialDifficulty(rating) {
    return clamp(initialDifficultyRaw(rating), 1, 10);
  }

  // Difficulty update with FSRS-6 linear damping + mean reversion to D0(Easy).
  // NOTE: the mean-reversion target is the UNCLAMPED D0(Easy) (canonical), and the
  // caller MUST pass the PRE-update difficulty here (stability is computed first,
  // from the old difficulty, then difficulty is advanced — see review()).
  function nextDifficulty(D, rating) {
    var deltaD = -W[6] * (rating - 3);              // Good (3) => no drift
    var damped = D + deltaD * (10 - D) / 9;         // linear damping toward bounds
    var meanRev = W[7] * initialDifficultyRaw(4) + (1 - W[7]) * damped; // revert to D0(Easy), unclamped target
    return clamp(meanRev, 1, 10);
  }

  // Stability after a SUCCESSFUL recall (rating 2/3/4) on a (re)learned card.
  // S'_r = S * ( e^w8 * (11-D) * S^-w9 * (e^{w10*(1-R)} - 1) * hard * easy + 1 )
  function stabilityAfterSuccess(D, S, R, rating) {
    var hardPenalty = (rating === 2) ? W[15] : 1.0;   // shaky recall -> < 1
    var easyBonus   = (rating === 4) ? W[16] : 1.0;   // confident    -> > 1
    var inc = Math.exp(W[8]) * (11 - D) * Math.pow(S, -W[9]) *
              (Math.exp(W[10] * (1 - R)) - 1) * hardPenalty * easyBonus;
    return safeStability(S * (inc + 1));
  }

  // Stability after a LAPSE (rating 1 on a review/relearning card). Canonical
  // FSRS-6 `_next_forget_stability` = min(longTerm, shortTerm), where
  //   longTerm  = w11 * D^-w12 * ((S+1)^w13 - 1) * e^{w14*(1-R)}
  //   shortTerm = S / e^{w17*w18}
  // (the short-term cap keeps a lapse from over-shrinking a same-session card).
  function stabilityAfterFailure(D, S, R) {
    var longTerm = W[11] * Math.pow(D, -W[12]) *
                   (Math.pow(S + 1, W[13]) - 1) * Math.exp(W[14] * (1 - R));
    var shortTerm = S / Math.exp(W[17] * W[18]);
    return safeStability(Math.min(longTerm, shortTerm));
  }

  // Short-term (same-day / step) stability used while a card is still in
  // learning or relearning steps, OR on a same-day review:
  //   S' = S * e^{w17*(G-3+w18)} * S^-w19.
  // For Good/Easy we keep SInc>=1 (canonical) so a same-day pass never shrinks S.
  function shortTermStability(S, rating) {
    var sinc = Math.exp(W[17] * (rating - 3 + W[18])) * Math.pow(S, -W[19]);
    if (rating >= 3 && sinc < 1) sinc = 1;     // rating 3 (Good) or 4 (Easy)
    return safeStability(S * sinc);
  }

  // Dispatch the longer-gap (not same-day) next-stability: a lapse (rating 1) uses
  // the forget formula; a successful recall (2/3/4) uses the recall formula.
  // Always called with the PRE-update difficulty D (canonical ordering).
  function nextStability(D, S, R, rating) {
    return (rating === 1) ? stabilityAfterFailure(D, S, R)
                          : stabilityAfterSuccess(D, S, R, rating);
  }

  // --------------------------------------------------------------------------
  // State helpers.
  // --------------------------------------------------------------------------
  // Canonical FSRS measures elapsed time as WHOLE days ((now - last).days) for
  // both the retrievability calc and the same-day (< 1 day) short-term branch, so
  // we floor here. Returns null when there is no prior review (card never seen on a
  // real clock), matching canonical's `days_since_last_review = None`.
  function daysSinceLastReview(lastReview, nowMs) {
    if (!isFiniteNum(lastReview)) return null;
    return Math.floor((nowMs - lastReview) / DAY_MS);
  }

  // Build a fresh, never-reviewed card. `due` = now (it's due immediately).
  // `step` mirrors canonical FSRS's learning/relearning step pointer: it is 0 for a
  // brand-new card and while inside (re)learning steps, and null once graduated to
  // review. anki.js persists it on the sched row so a stepped card keeps its place
  // across reloads/merges (without it, repeated Good would never graduate).
  function initCard(nowMs) {
    nowMs = normNow(nowMs);
    return {
      stability: 0,        // unset until first review
      difficulty: 0,       // unset until first review
      due: nowMs,          // a new card is due now
      reps: 0,
      lapses: 0,
      state: 'new',
      lastReview: null,
      step: 0
    };
  }

  // Coerce an arbitrary object back into a valid state (defends consumers that
  // hand us a persisted/partial object). Never throws.
  function coerceState(state, nowMs) {
    if (!state || typeof state !== 'object') return initCard(nowMs);
    var st = state.state;
    if (st !== 'new' && st !== 'learning' && st !== 'review' && st !== 'relearning') {
      st = (state.reps > 0) ? 'review' : 'new';
    }
    // step: keep a persisted finite step; otherwise default by phase. A card mid
    // (re)learning that somehow lost its step starts at step 0 (canonical-safe);
    // a review/new card uses 0 (review ignores step until it re-enters relearning).
    var step = isFiniteNum(state.step) ? state.step
             : ((st === 'learning' || st === 'relearning' || st === 'new') ? 0 : null);
    return {
      stability: isFiniteNum(state.stability) ? state.stability : 0,
      difficulty: isFiniteNum(state.difficulty) ? state.difficulty : 0,
      due: isFiniteNum(state.due) ? state.due : nowMs,
      reps: isFiniteNum(state.reps) ? state.reps : 0,
      lapses: isFiniteNum(state.lapses) ? state.lapses : 0,
      state: st,
      lastReview: isFiniteNum(state.lastReview) ? state.lastReview : null,
      step: step
    };
  }

  function scheduleMinutes(out, nowMs, minutes) {
    out.due = nowMs + minutes * MIN_MS;
  }
  function scheduleReview(out, nowMs) {
    var days = intervalDays(out.stability);
    out.due = nowMs + days * DAY_MS;
  }
  // Graduate a (re)learning card to the review state and schedule it in days.
  function graduate(out, nowMs) {
    out.state = 'review';
    out.step = null;
    scheduleReview(out, nowMs);
  }
  // Schedule the within-(re)learning interval + advance `out.step`, EXACTLY as
  // canonical FSRS does (Again -> step 0; Hard -> stays, with the step-0 half/avg
  // special-case; Good -> advance or graduate at the last step; Easy -> graduate).
  // `steps` is the active step list (LEARNING_STEPS or RELEARNING_STEPS); `stepIdx`
  // is the card's CURRENT step coming in.
  function scheduleSteps(out, nowMs, steps, stepIdx, rating) {
    // Edge case (canonical): no steps, or we're already past the end on a pass.
    if (steps.length === 0 || (stepIdx >= steps.length && rating >= 2)) {
      graduate(out, nowMs);
      return;
    }
    if (rating === 1) {                 // Again -> back to the first step
      out.step = 0;
      scheduleMinutes(out, nowMs, steps[0]);
    } else if (rating === 2) {          // Hard -> step unchanged
      if (stepIdx === 0 && steps.length === 1) {
        scheduleMinutes(out, nowMs, steps[0] * 1.5);
      } else if (stepIdx === 0 && steps.length >= 2) {
        scheduleMinutes(out, nowMs, (steps[0] + steps[1]) / 2.0);
      } else {
        scheduleMinutes(out, nowMs, steps[stepIdx]);
      }
      out.step = stepIdx;
    } else if (rating === 3) {          // Good -> advance, or graduate at last step
      if (stepIdx + 1 === steps.length) {
        graduate(out, nowMs);
      } else {
        out.step = stepIdx + 1;
        scheduleMinutes(out, nowMs, steps[out.step]);
      }
    } else {                            // Easy -> graduate now
      graduate(out, nowMs);
    }
  }

  // --------------------------------------------------------------------------
  // review(): advance a card by one rating. Returns a NEW state object.
  //
  // This mirrors canonical FSRS-6 (fsrs Scheduler.review_card) step-for-step so
  // the in-app schedule matches Dianne's real Anki deck exactly:
  //   * stability is updated FIRST (from the PRE-update difficulty), THEN difficulty
  //     is advanced — doing it the other way (old behaviour) scheduled Hard/lapsed
  //     cards meaningfully sooner and broke parity;
  //   * same-day passes (days since last review < 1) use short-term stability; longer
  //     gaps use the next-stability (recall/forget) formula with retrievability R;
  //   * learning/relearning use a persisted `step` pointer with the canonical Hard
  //     half/avg-step intervals; Good graduates from the last step; Easy graduates.
  // --------------------------------------------------------------------------
  function review(state, rating, nowMs) {
    nowMs = normNow(nowMs);
    rating = normRating(rating);
    var cur = coerceState(state, nowMs);

    var out = {
      stability: cur.stability,
      difficulty: cur.difficulty,
      due: cur.due,
      reps: cur.reps + 1,
      lapses: cur.lapses,
      state: cur.state,
      lastReview: nowMs,
      step: cur.step
    };

    // whole-day gap since the last review (null if never reviewed on a real clock)
    var dsl = daysSinceLastReview(cur.lastReview, nowMs);
    var sameDay = (dsl != null && dsl < 1);

    if (cur.state === 'new') {
      // -------- first ever exposure: seed S and D (clamped), then enter steps --------
      out.stability = initialStability(rating);
      out.difficulty = initialDifficulty(rating);
      out.state = 'learning';
      out.step = 0;
      // schedule within the learning steps from step 0 (Easy graduates inside the helper)
      scheduleSteps(out, nowMs, LEARNING_STEPS, 0, rating);
      return out;
    }

    // For non-new cards we need stability, difficulty and retrievability at review time.
    var S = safeStability(cur.stability);
    var D = clamp(isFiniteNum(cur.difficulty) && cur.difficulty ? cur.difficulty
                  : initialDifficulty(rating), 1, 10);
    var R = forgettingCurve((dsl == null ? 0 : (dsl < 0 ? 0 : dsl)), S);

    if (cur.state === 'learning' || cur.state === 'relearning') {
      // -------- still inside (re)learning steps --------
      var steps = (cur.state === 'learning') ? LEARNING_STEPS : RELEARNING_STEPS;
      var stepIdx = isFiniteNum(cur.step) ? cur.step : 0;

      // update stability (old D first) then difficulty — canonical ordering.
      out.stability = sameDay ? shortTermStability(S, rating)
                              : nextStability(D, S, R, rating);
      out.difficulty = nextDifficulty(D, rating);
      // schedule the within-steps interval (or graduate) and advance the step pointer.
      scheduleSteps(out, nowMs, steps, stepIdx, rating);
      return out;
    }

    // -------- state === 'review' (a graduated card) --------
    // update stability (old D first) then difficulty.
    out.stability = sameDay ? shortTermStability(S, rating)
                            : nextStability(D, S, R, rating);
    out.difficulty = nextDifficulty(D, rating);

    if (rating === 1) {
      // Lapse: count it; if there are relearning steps, enter relearning at step 0,
      // else reschedule straight back into review (canonical handles both).
      out.lapses = cur.lapses + 1;
      if (RELEARNING_STEPS.length === 0) {
        graduate(out, nowMs);
      } else {
        out.state = 'relearning';
        out.step = 0;
        scheduleMinutes(out, nowMs, RELEARNING_STEPS[0]);
      }
      return out;
    }
    // Hard/Good/Easy: successful review — reschedule in days.
    graduate(out, nowMs);
    return out;
  }

  // --------------------------------------------------------------------------
  // Public surface (the ONLY global created).
  // --------------------------------------------------------------------------
  var FSRS = {
    initCard: initCard,
    review: review,
    LOCKED: { retention: DESIRED_RETENTION, maxInterval: MAX_INTERVAL_DAYS },

    // ---- internals exposed for the self-test / debugging (no UI uses these) ----
    _internal: {
      W: W, DECAY: DECAY, FACTOR: FACTOR, S_MIN: S_MIN,
      LEARNING_STEPS: LEARNING_STEPS, RELEARNING_STEPS: RELEARNING_STEPS,
      forgettingCurve: forgettingCurve,
      intervalDays: intervalDays,
      initialStability: initialStability,
      initialDifficulty: initialDifficulty,
      initialDifficultyRaw: initialDifficultyRaw,
      nextDifficulty: nextDifficulty,
      nextStability: nextStability,
      stabilityAfterSuccess: stabilityAfterSuccess,
      stabilityAfterFailure: stabilityAfterFailure,
      shortTermStability: shortTermStability,
      daysSinceLastReview: daysSinceLastReview,
      coerceState: coerceState
    }
  };

  // The ONLY global this module creates: window.FSRS (in a browser, `root` IS
  // window). Plain <script> use needs nothing more than this assignment.
  root.FSRS = FSRS;

  // Node/CommonJS escape hatch so the self-test can require() this file too.
  // (Harmless in the browser: `module` is undefined there, so this is skipped.)
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = FSRS;
  }
})(typeof window !== 'undefined' ? window :
   (typeof globalThis !== 'undefined' ? globalThis : this));
