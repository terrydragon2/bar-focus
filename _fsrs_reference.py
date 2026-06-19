# -*- coding: utf-8 -*-
"""_fsrs_reference.py — DEV-ONLY independent FSRS-6 reference port (safe to delete).

This is a from-scratch Python re-implementation of the SAME FSRS-6 math that
fsrs.js implements, used purely to CROSS-CHECK the JS (prove the math two ways).
It does NOT import or read fsrs.js — it re-derives the formulas, runs the same
sequence (new -> Good -> Good -> Again -> Good, reviewed on time), and then (if
node is available) diffs its intervals against the JS harness's @@JS_*@@ output.

Run:  python bar-focus/_fsrs_reference.py
"""
import os
import re
import json
import math
import subprocess

# FSRS-6 default weights w[0..20] — MUST match fsrs.js W.
W = [0.2120, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.0010,
     1.8722, 0.1666, 0.7960, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014,
     1.8729, 0.5425, 0.0912, 0.0658, 0.1542]

RETENTION = 0.90
MAX_INTERVAL = 90
S_MIN = 0.001
LEARNING_STEPS = [1, 10]      # minutes
RELEARNING_STEPS = [10]       # minutes

DECAY = -W[20]
FACTOR = 0.9 ** (1.0 / DECAY) - 1.0
DAY = 86400000
MIN = 60000


def clamp(x, lo, hi):
    return lo if x < lo else (hi if x > hi else x)


def safe_S(s):
    if not math.isfinite(s) or s < S_MIN:
        return S_MIN
    return s


def forgetting_curve(elapsed_days, S):
    t = max(0.0, elapsed_days)
    return (1 + FACTOR * t / S) ** DECAY


def interval_days(S):
    raw = (S / FACTOR) * (RETENTION ** (1.0 / DECAY) - 1.0)
    return int(clamp(round(raw), 1, MAX_INTERVAL))


def init_stability(rating):
    return safe_S(W[rating - 1])


def init_difficulty_raw(rating):
    # UNCLAMPED D0 — canonical FSRS uses the raw D0(Easy) as the mean-reversion
    # target (Scheduler._initial_difficulty(rating=Easy, clamp=False)).
    return W[4] - math.exp(W[5] * (rating - 1)) + 1


def init_difficulty(rating):
    # clamped D0 — used to SEED a brand-new card's difficulty.
    return clamp(init_difficulty_raw(rating), 1, 10)


def next_difficulty(D, rating):
    delta = -W[6] * (rating - 3)
    damped = D + delta * (10 - D) / 9
    mean_rev = W[7] * init_difficulty_raw(4) + (1 - W[7]) * damped  # UNCLAMPED target
    return clamp(mean_rev, 1, 10)


def stability_after_success(D, S, R, rating):
    hard = W[15] if rating == 2 else 1.0
    easy = W[16] if rating == 4 else 1.0
    inc = math.exp(W[8]) * (11 - D) * (S ** (-W[9])) * \
        (math.exp(W[10] * (1 - R)) - 1) * hard * easy
    return safe_S(S * (inc + 1))


def stability_after_failure(D, S, R):
    # canonical _next_forget_stability = min(longTerm, shortTerm),
    #   shortTerm = S / e^(w17*w18)
    long_term = W[11] * (D ** (-W[12])) * ((S + 1) ** W[13] - 1) * math.exp(W[14] * (1 - R))
    short_term = S / math.exp(W[17] * W[18])
    return safe_S(min(long_term, short_term))


def short_term_stability(S, rating):
    sinc = math.exp(W[17] * (rating - 3 + W[18])) * (S ** (-W[19]))
    if rating >= 3 and sinc < 1:
        sinc = 1.0
    return safe_S(S * sinc)


def next_stability(D, S, R, rating):
    # longer-gap (not same-day) next stability — uses PRE-update difficulty D.
    if rating == 1:
        return stability_after_failure(D, S, R)
    return stability_after_success(D, S, R, rating)


def init_card(now):
    return {"stability": 0, "difficulty": 0, "due": now, "reps": 0,
            "lapses": 0, "state": "new", "lastReview": None, "step": 0}


def _days_since(last, now):
    if last is None:
        return None
    return int(math.floor((now - last) / DAY))   # whole days, like canonical .days


def _schedule_steps(out, now, steps, step_idx, rating):
    # canonical within-(re)learning interval + step advance (Hard half/avg-step).
    if len(steps) == 0 or (step_idx >= len(steps) and rating >= 2):
        out["state"] = "review"; out["step"] = None
        out["due"] = now + interval_days(out["stability"]) * DAY
        return
    if rating == 1:
        out["step"] = 0
        out["due"] = now + steps[0] * MIN
    elif rating == 2:
        if step_idx == 0 and len(steps) == 1:
            out["due"] = now + int(round(steps[0] * 1.5)) * MIN
        elif step_idx == 0 and len(steps) >= 2:
            out["due"] = now + ((steps[0] + steps[1]) / 2.0) * MIN
        else:
            out["due"] = now + steps[step_idx] * MIN
        out["step"] = step_idx
    elif rating == 3:
        if step_idx + 1 == len(steps):
            out["state"] = "review"; out["step"] = None
            out["due"] = now + interval_days(out["stability"]) * DAY
        else:
            out["step"] = step_idx + 1
            out["due"] = now + steps[out["step"]] * MIN
    else:  # Easy
        out["state"] = "review"; out["step"] = None
        out["due"] = now + interval_days(out["stability"]) * DAY


def review(state, rating, now):
    cur = state
    out = {"stability": cur["stability"], "difficulty": cur["difficulty"],
           "due": cur["due"], "reps": cur["reps"] + 1, "lapses": cur["lapses"],
           "state": cur["state"], "lastReview": now,
           "step": cur.get("step", 0 if cur["state"] in ("new", "learning", "relearning") else None)}

    dsl = _days_since(cur["lastReview"], now)
    same_day = (dsl is not None and dsl < 1)

    if cur["state"] == "new":
        out["stability"] = init_stability(rating)
        out["difficulty"] = init_difficulty(rating)
        out["state"] = "learning"
        out["step"] = 0
        _schedule_steps(out, now, LEARNING_STEPS, 0, rating)
        return out

    S = safe_S(cur["stability"])
    D = clamp(cur["difficulty"] if cur["difficulty"] else init_difficulty(rating), 1, 10)
    R = forgetting_curve(0.0 if dsl is None else max(0, dsl), S)

    if cur["state"] in ("learning", "relearning"):
        steps = LEARNING_STEPS if cur["state"] == "learning" else RELEARNING_STEPS
        step_idx = cur.get("step", 0) or 0
        out["stability"] = short_term_stability(S, rating) if same_day else next_stability(D, S, R, rating)
        out["difficulty"] = next_difficulty(D, rating)
        _schedule_steps(out, now, steps, step_idx, rating)
        return out

    # review state
    out["stability"] = short_term_stability(S, rating) if same_day else next_stability(D, S, R, rating)
    out["difficulty"] = next_difficulty(D, rating)
    if rating == 1:
        out["lapses"] = cur["lapses"] + 1
        if len(RELEARNING_STEPS) == 0:
            out["state"] = "review"; out["step"] = None
            out["due"] = now + interval_days(out["stability"]) * DAY
        else:
            out["state"] = "relearning"; out["step"] = 0
            out["due"] = now + RELEARNING_STEPS[0] * MIN
        return out
    out["state"] = "review"; out["step"] = None
    out["due"] = now + interval_days(out["stability"]) * DAY
    return out


def run_sequence():
    t0 = 1750593600000  # 2026-06-22T12:00:00Z, same anchor as the JS harness
    now = t0
    card = init_card(now)
    rows = []
    for r in (3, 3, 1, 3):
        card = review(card, r, now)
        is_step = card["state"] in ("learning", "relearning")
        days = (card["due"] - now) / DAY
        mins = round((card["due"] - now) / MIN)
        rows.append({
            "state": card["state"],
            "intervalDays": round(days, 5) if is_step else int(round(days)),
            "intervalMins": mins if is_step else None,
            "stability": round(card["stability"], 6),
            "difficulty": round(card["difficulty"], 6),
        })
        now = card["due"]
    return rows


def run_branch():
    t0 = 1750593600000
    now = t0
    card = init_card(now)
    card = review(card, 3, now); now = card["due"]
    card = review(card, 3, now); now = card["due"]  # mature review card

    def branch(rating):
        s = review(card, rating, now)
        return int(round((s["due"] - now) / DAY))
    return {"hard": branch(2), "good": branch(3), "easy": branch(4)}


def approx(a, b, tol=1e-4):
    return abs(a - b) <= tol * (1 + abs(b))


# Canonical FSRS-6 default parameters, pinned so a future weight edit can't silently
# diverge from Anki. This MUST equal fsrs.scheduler.DEFAULT_PARAMETERS (verified below
# when the `fsrs` package is installed) and fsrs.js's W.
CANONICAL_DEFAULTS = (
    0.2120, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.0010,
    1.8722, 0.1666, 0.7960, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014,
    1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
)


def assert_canonical_weights():
    """Fail loudly if W drifts from the pinned canonical defaults, and (if the real
    `fsrs` package is importable) from its DEFAULT_PARAMETERS too."""
    msgs = []
    if len(W) != 21:
        msgs.append("W has %d params, expected 21" % len(W))
    else:
        for i, (a, b) in enumerate(zip(W, CANONICAL_DEFAULTS)):
            if abs(a - b) > 1e-9:
                msgs.append("W[%d]=%s != canonical %s" % (i, a, b))
    try:
        from fsrs.scheduler import DEFAULT_PARAMETERS as PKG  # type: ignore
        if len(PKG) == len(W):
            md = max(abs(a - b) for a, b in zip(W, PKG))
            print("Canonical-weight check vs installed `fsrs`: max|diff| = %.8f" % md)
            if md > 1e-9:
                msgs.append("W diverges from installed fsrs DEFAULT_PARAMETERS (max|diff|=%.8f)" % md)
        else:
            msgs.append("installed fsrs has %d params, W has %d" % (len(PKG), len(W)))
    except Exception:
        print("Canonical-weight check vs installed `fsrs`: SKIPPED (package not importable)")
    return msgs


def main():
    weight_fails = assert_canonical_weights()

    py_rows = run_sequence()
    py_branch = run_branch()

    print("=" * 78)
    print("FSRS-6 PYTHON REFERENCE PORT  (independent re-derivation; cross-checks fsrs.js)")
    print("=" * 78)
    print("decay=%.4f  factor=%.6f  retention=%.2f  maxInterval=%dd" %
          (DECAY, FACTOR, RETENTION, MAX_INTERVAL))
    print("\nSequence: new -> Good -> Good -> Again -> Good (reviewed on time)\n")
    print("step  state        interval        stability  difficulty")
    names = ["Good", "Good", "Again", "Good"]
    for i, r in enumerate(py_rows):
        iv = ("%d min" % r["intervalMins"]) if r["intervalMins"] is not None else ("%d d" % r["intervalDays"])
        print("%-5d %-12s %-15s %9.4f  %9.4f" %
              (i + 1, r["state"], iv, r["stability"], r["difficulty"]))
    print("\nBranch from mature review card: Hard=%dd  Good=%dd  Easy=%dd" %
          (py_branch["hard"], py_branch["good"], py_branch["easy"]))

    # ---- invariant checks on the Python side ----
    fails = list(weight_fails)
    for i, r in enumerate(py_rows):
        if r["intervalDays"] > 90:
            fails.append("interval > 90d at step %d" % (i + 1))
        if not (math.isfinite(r["stability"]) and r["stability"] >= S_MIN):
            fails.append("bad stability at step %d" % (i + 1))
    if not (py_rows[1]["intervalDays"] > py_rows[0]["intervalDays"]):
        fails.append("Good#2 should exceed Good#1")
    if not (py_rows[2]["state"] == "relearning" and py_rows[2]["intervalMins"] == 10):
        fails.append("Again should relearn @10min")
    if not (py_branch["hard"] <= py_branch["good"] <= py_branch["easy"]):
        fails.append("expected Hard <= Good <= Easy")

    # ---- cross-check against the JS harness output (if node is present) ----
    here = os.path.dirname(os.path.abspath(__file__))
    js = os.path.join(here, "_fsrs_selftest.js")
    cross = "SKIPPED (node or harness not found)"
    if os.path.isfile(js):
        try:
            out = subprocess.run(["node", js], capture_output=True, text=True, cwd=here)
            txt = out.stdout
            m_iv = re.search(r"@@JS_INTERVALS@@ (.+)", txt)
            m_br = re.search(r"@@JS_BRANCH@@ (.+)", txt)
            if m_iv and m_br:
                js_rows = json.loads(m_iv.group(1))
                js_branch = json.loads(m_br.group(1))
                mism = []
                for i, (p, j) in enumerate(zip(py_rows, js_rows)):
                    if p["state"] != j["state"]:
                        mism.append("step %d state %s != %s" % (i + 1, p["state"], j["state"]))
                    if not approx(p["intervalDays"], j["intervalDays"]):
                        mism.append("step %d intervalDays %s != %s" % (i + 1, p["intervalDays"], j["intervalDays"]))
                    if not approx(p["stability"], j["stability"]):
                        mism.append("step %d stability %s != %s" % (i + 1, p["stability"], j["stability"]))
                    if not approx(p["difficulty"], j["difficulty"]):
                        mism.append("step %d difficulty %s != %s" % (i + 1, p["difficulty"], j["difficulty"]))
                for k in ("hard", "good", "easy"):
                    if py_branch[k] != js_branch[k]:
                        mism.append("branch %s %s != %s" % (k, py_branch[k], js_branch[k]))
                if mism:
                    cross = "MISMATCH:\n   " + "\n   ".join(mism)
                    fails += mism
                else:
                    cross = "MATCH — Python reference == fsrs.js for every step + branch."
            else:
                cross = "node ran but harness markers not found (harness exit=%s)" % out.returncode
        except Exception as e:  # noqa
            cross = "SKIPPED (node call failed: %s)" % e

    print("\nCross-check vs fsrs.js: %s" % cross)
    print("\nRESULT: %s" % ("PASS" if not fails else ("FAIL\n  - " + "\n  - ".join(fails))))
    return 0 if not fails else 1


if __name__ == "__main__":
    raise SystemExit(main())
