/* =============================================================================
 * _fsrs_selftest.js  —  DEV-ONLY proof harness for fsrs.js (safe to delete).
 *
 * Run:  node bar-focus/_fsrs_selftest.js
 *
 * It loads the REAL window.FSRS from ./fsrs.js (via its CommonJS escape hatch),
 * drives the required sequence  new -> Good -> Good -> Again -> Good  reviewing
 * each card "on time" (advance the clock by the scheduled interval), and asserts:
 *   1. every interval is <= 90 days (LOCKED maximumInterval),
 *   2. intervals grow while you press Good, then RESET when you press Again,
 *   3. Again on a graduated card -> state 'relearning', rescheduled at 10 min,
 *   4. ratings order at the same step: Easy interval >= Good >= Hard,
 *   5. stability never goes non-finite / below the floor.
 * Also prints a small table of intervals. A Python reference port
 * (_fsrs_reference.py) re-derives the same numbers independently for a cross-check.
 * ========================================================================== */
'use strict';
var path = require('path');
var FSRS = require(path.join(__dirname, 'fsrs.js'));

var DAY = 86400000, MIN = 60000;
var RNAME = { 1: 'Again', 2: 'Hard', 3: 'Good', 4: 'Easy' };

function dueDays(state, nowMs) { return (state.due - nowMs) / DAY; }
function dueMins(state, nowMs) { return (state.due - nowMs) / MIN; }

// Drive one rating "on time": clock = previous due, then review.
function step(log, state, rating, nowMs) {
  var ns = FSRS.review(state, rating, nowMs);
  var isStep = (ns.state === 'learning' || ns.state === 'relearning');
  log.push({
    rating: rating,
    rname: RNAME[rating],
    state: ns.state,
    stability: ns.stability,
    difficulty: ns.difficulty,
    reps: ns.reps,
    lapses: ns.lapses,
    intervalDays: isStep ? +(dueDays(ns, nowMs).toFixed(5)) : Math.round(dueDays(ns, nowMs)),
    intervalMins: isStep ? Math.round(dueMins(ns, nowMs)) : null,
    isStep: isStep
  });
  return ns;
}

var failures = [];
function check(cond, msg) { if (!cond) failures.push(msg); }

// ---------------------------------------------------------------------------
// MAIN SEQUENCE:  new -> Good -> Good -> Again -> Good   (reviewed on time)
// ---------------------------------------------------------------------------
var t0 = Date.UTC(2026, 5, 22, 12, 0, 0); // 2026-06-22 noon (Week-1 start)
var now = t0;
var seq = [3, 3, 1, 3];                    // Good, Good, Again, Good
var log = [];
var card = FSRS.initCard(now);
check(card.state === 'new' && card.reps === 0, 'initCard should be new/reps=0');
check(card.due === now, 'a new card should be due immediately');

seq.forEach(function (r) {
  card = step(log, card, r, now);
  now = card.due;   // advance clock to the next due time (review "on time")
});

// ---------------------------------------------------------------------------
// ASSERTIONS
// ---------------------------------------------------------------------------
// (1) every interval <= 90 days
log.forEach(function (e, i) {
  check(e.intervalDays <= 90, 'interval > 90d at step ' + (i + 1) + ' (' + e.intervalDays + 'd)');
  check(isFinite(e.stability) && e.stability >= 0.001, 'bad stability at step ' + (i + 1));
});

// (2) monotonic-then-reset: Good#1 < Good#2 (growing), then Again resets to a
//     sub-day relearning step, and the final Good's interval is well under Good#2.
var g1 = log[0], g2 = log[1], again = log[2], g3 = log[3];
check(g1.intervalDays >= 0 && g2.intervalDays > g1.intervalDays,
      'Good#2 interval should exceed Good#1 (' + g1.intervalDays + ' -> ' + g2.intervalDays + ')');
check(again.intervalDays < 1, 'Again should reset to a sub-day (relearning) interval');
check(g3.intervalDays < g2.intervalDays,
      'post-lapse Good interval should be below the pre-lapse Good#2 interval');

// (3) Again on a graduated card -> relearning @ 10 min, lapses incremented
check(again.state === 'relearning', 'Again on review card should enter relearning');
check(again.intervalMins === 10, 'relearning step should be 10 minutes (got ' + again.intervalMins + ')');
check(again.lapses === 1, 'Again should increment lapses to 1 (got ' + again.lapses + ')');

// (4) rating order at the SAME starting point: Easy >= Good >= Hard (graduated card)
//     Take the state right after Good#2 (a mature review) and branch.
var matureNow = t0;
var mature = FSRS.initCard(matureNow);
mature = FSRS.review(mature, 3, matureNow); matureNow = mature.due;
mature = FSRS.review(mature, 3, matureNow); matureNow = mature.due; // now a 'review' card
function branchIntervalDays(rating) {
  var s = FSRS.review(mature, rating, matureNow);
  return Math.round((s.due - matureNow) / DAY);
}
var iHard = branchIntervalDays(2), iGood = branchIntervalDays(3), iEasy = branchIntervalDays(4);
check(iEasy >= iGood, 'Easy interval should be >= Good (' + iEasy + ' vs ' + iGood + ')');
check(iGood >= iHard, 'Good interval should be >= Hard (' + iGood + ' vs ' + iHard + ')');
check(iEasy <= 90 && iGood <= 90 && iHard <= 90, 'branch intervals must all be <= 90d');

// (5) LOCKED surface present and correct
check(FSRS.LOCKED && FSRS.LOCKED.retention === 0.90 && FSRS.LOCKED.maxInterval === 90,
      'LOCKED must be {retention:0.90, maxInterval:90}');

// ---------------------------------------------------------------------------
// REPORT
// ---------------------------------------------------------------------------
console.log('FSRS-6 self-test  (sequence: new -> Good -> Good -> Again -> Good, reviewed on time)');
console.log('decay=', FSRS._internal.DECAY.toFixed(4),
            ' factor=', FSRS._internal.FACTOR.toFixed(6),
            ' retention=', FSRS.LOCKED.retention,
            ' maxInterval=', FSRS.LOCKED.maxInterval + 'd');
console.log('');
console.log('step  rating  state        interval         stability  difficulty  reps  lapses');
log.forEach(function (e, i) {
  var iv = e.isStep ? (e.intervalMins + ' min') : (e.intervalDays + ' d');
  console.log(
    String(i + 1).padEnd(5),
    e.rname.padEnd(7),
    e.state.padEnd(12),
    iv.padEnd(16),
    e.stability.toFixed(4).padStart(9),
    e.difficulty.toFixed(4).padStart(11),
    String(e.reps).padStart(5),
    String(e.lapses).padStart(6)
  );
});
console.log('');
console.log('Same-point branch from a mature review card (interval in days):');
console.log('   Hard=' + iHard + 'd   Good=' + iGood + 'd   Easy=' + iEasy + 'd   (expect Hard <= Good <= Easy, all <= 90)');

// Machine-readable block for the Python cross-check to diff against.
console.log('\n@@JS_INTERVALS@@ ' + JSON.stringify(log.map(function (e) {
  return { state: e.state, intervalDays: e.intervalDays, intervalMins: e.intervalMins,
           stability: +e.stability.toFixed(6), difficulty: +e.difficulty.toFixed(6) };
})));
console.log('@@JS_BRANCH@@ ' + JSON.stringify({ hard: iHard, good: iGood, easy: iEasy }));

console.log('');
if (failures.length) {
  console.log('RESULT: FAIL (' + failures.length + ')');
  failures.forEach(function (m) { console.log('  - ' + m); });
  process.exit(1);
} else {
  console.log('RESULT: PASS — all FSRS-6 invariants held.');
  process.exit(0);
}
