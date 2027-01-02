# Experiment log

Running record of performance experiments. Append an entry per experiment
(the perf-experiment skill does this as part of its workflow) so nobody
re-runs a settled question. Raw results JSONs are machine-local
(bench/results/, gitignored); this log is the durable record — include the
numbers that matter, not just a verdict.

Entry format: date, machine, what was tried (exact build.mjs flags or code
change), per-pathway geomean deltas vs baseline, size delta, verdict.

---

## 2026-07-02 — Harness validation

Machine: mac arm64 (M-series), Chrome for Testing 136, macOS 14.
Corpus: 33 cases (14 synthetic + 19 user).

- **A/A** (two identical baseline builds): overall geomean −0.0%, no case
  flagged significant. Noise floor on this machine is well under 1%.
- **Sensitivity** (`--opt-level 0 --no-wasm-opt`): +189% overall, all cases
  significant. Harness detects real differences.
- Pixel-check: byte-identical across builds, including across opt levels
  (rustc does not reassociate floats).

## 2026-07-02 — Flag matrix (results/first-pass.json)

Baseline: old production config (`opt-level=s`, lto=true, codegen-units=1,
`wasm-opt -Oz`), 240.2 KiB. Deltas are overall geomean vs that baseline;
negative = faster.

| variant | flags | direct | pf64 | float-exp | overall | size |
|---|---|---|---|---|---|---|
| opt3 | `--opt-level 3 --wasm-opt "-O3 ..."` | −0.1% | −1.3% | −0.3% | −0.7% | +10.7% |
| o3only | `--wasm-opt "-O3 ..."` | −0.2% | −0.5% | +0.3% | −0.3% | +1.5% |
| opt2 | `--opt-level 2 --wasm-opt "-O3 ..."` | −0.1% | −1.5% | −0.2% | −0.7% | +10.2% |
| opt3-simd | opt3 + `+simd128` + `--enable-simd` | −0.0% | −1.4% | **−9.7%** | −2.2% | +12.8% |
| simd-oz | `+simd128` at opt-level s / -Oz | +0.1% | +0.0% | −0.3% | −0.0% | −1.1% |
| opt2-simd | `+simd128` at opt-level 2 / -O3 | −0.6% | −1.2% | −0.6% | −0.9% | +12.1% |
| opt3-simd-oz | opt3+simd, wasm-opt -Oz | +0.7% | −1.1% | −9.8% | −1.8% | +12.0% |

Also slow (`--opt-level 1 --no-wasm-opt`): +0.2% overall — rustc opt levels
1/2/3/s are near-indistinguishable once V8 compiles the wasm.

**Conclusions:**
- The flag space without SIMD is exhausted: everything within ±1%.
- simd128 only pays off at `opt-level 3` (LLVM autovectorization threshold);
  the win is concentrated in the float-exp (ComplexExp) loops.
- wasm-opt -Oz vs -O3 on top of opt3+simd: same speed, ~2 KiB apart.

## 2026-07-02 — SHIPPED: opt-level 3 + simd128 (commit bbea8b5)

Confirmation run (results/simd-confirm.json), 15 samples, float-exp filter:
−9.6% geomean (per-case −9.2% to −10.0%, all significant), cold orbit times
−9.4% to −10.2%, byte-identical output on all 33 corpus cases.
Size 240.2 → 271.0 KiB (+12.8%). Browser floor now Safari 16.4 / Chrome 91 /
Firefox 89 (older browsers fail wasm validation).

New production config: root Cargo.toml `opt-level = 3`; `.cargo/config.toml`
`-C target-feature=+simd128` (wasm target only); mandelbrot/Cargo.toml
`wasm-opt = ["-O3", "--enable-simd", "--enable-mutable-globals"]`.

## 2026-07-02 — SHIPPED: manual f64x2 pixel pairing (backlog #1, code change)

Machine: mac arm64 (M-series), Chrome for Testing 136, macOS 14. No flag
changes — Rust code change only, built with production settings.

Escape loops now iterate two pixels at once, one per f64x2 lane
(`core::arch::wasm32`), freezing escaped lanes with a mask while the other
lane keeps iterating:

- lib.rs: `calculate_escape_iterations_quadratic_pair` + paired pixel loop in
  `render_mandelbrot_set`; `rect_in_set` border checks paired (two border
  points per call).
- perturbation.rs: `perturbed_escape_iterations_f64_pair` — per-lane orbit
  indices stay scalar (rebasing makes them diverge; wasm has no gather), delta
  step and rebase test are vectorized, rebase applied via mask select. Escaped
  lanes keep stepping on garbage values (output is frozen separately); the
  rebase-at-orbit-end rule keeps their indices in bounds. `border_in_set`
  paired.
- Scalar fallbacks: exponent != 2, float-exp pathway, non-wasm targets,
  trailing odd pixel.

Full 35-case corpus, 10 samples (results/*baseline_simd-pair.json):

| pathway | geomean | notes |
|---|---|---|
| direct | **−22.2%** | up to −38% on iteration-heavy tiles; interior/multibrot flat |
| perturbation-f64 | **−9.5%** | −7 to −13% warm and cold; multibrot flat |
| float-exp | −0.3% | untouched, as expected |
| overall | **−13.7%** | |

Size: bench artifact 271.0 → 275.4 KiB (+1.6%); production wasm
272.1 → 276.5 KiB. Correctness: lane arithmetic is IEEE-identical to the
scalar loops (`a*b + b*a` rounds to exactly `2*(a*b)`), pixel-check
byte-identical on all 35 cases, cargo test 53/53.

Verdict: shipped. Not attempted: ComplexExp (float-exp) lane pairing — the
extended-exponent ops are struct-heavy and autovectorization already captured
~10% there; stays on the backlog.

## 2026-07-04 — Regression check: full-grid render, moderate zoom / high iter

Machine: mac arm64 (M-series), Chrome for Testing 136, macOS 14.

User-reported suspicion of a regression at ~z35 / ~50k iterations after the
recent optimizations. New harness: `src/run-grid.mjs` +
`corpus/grid-regression.json` measures the summed wasm time for the ENTIRE
visible tile grid (200px Leaflet tiles around the view center, 1600x900
viewport → 9x5 = 45 tiles), replicating MandelbrotLayer's layout. Scope was
wasm-level changes only (the render-pool cap in 32a1c7d was deliberately
excluded; pool size held constant).

Variants: `old` = pre-optimization source+flags from b47adc6 (scalar loops,
opt-level=s, wasm-opt -Oz, no simd128, 242.8 KiB); `baseline` = scalar code +
shipped flags (2210aea, 271.0 KiB); `head` = shipped SIMD pairing + flags
(275.4 KiB). 1 cold + 1 warmup + 3 measured grid passes, interleaved;
per-tile hashes deterministic.

| case | pathway | old | head | head vs old |
|---|---|---|---|---|
| grid-z36-i51200-report (reported URL) | direct | 43435 ms | 26655 ms | **−38.6%** (cold −36.9%) |
| grid-z46-i6400 | direct | 8003 ms | 5322 ms | −33.5% |
| grid-z20-i1600 | direct | 3842 ms | 2615 ms | −31.9% |
| grid-z48-i20000 | perturbation-f64 | 18352 ms | 16779 ms | −8.6% |

baseline vs old: −0.5% geomean (flags alone are neutral outside float-exp,
as expected). head vs old geomean: −29.0%. No single tile regressed —
worst per-tile movers for head were all −26% to −35%. Grid-total spread
(MAD) was ≤25 ms on totals of 2.6–44 s, far below the 3% floor.

Verdict: **no wasm-level regression**; the reported config is ~1.6x faster
than before the optimizations. If whole-grid wall time regressed for a user,
the remaining in-scope-excluded suspect is the pool cap
(hardwareConcurrency−1 workers, 32a1c7d), which adds ~1/(cores−1) wall time
on uniform heavy grids — measure separately if reports persist.

## 2026-07-04 — Re-run with real worker pool (wall-clock makespan)

Same machine/cases/variants. run-grid.mjs reworked to match production:
one pool of real Web Workers per variant (7 workers on 8 logical cores =
renderPoolSize(), held constant across variants), tiles dispatched FIFO
center-out like Leaflet queues them, pixel buffers posted back via
structured clone like `threads` does. Headline metric is wall-clock
makespan (first dispatch → last tile done); summed per-tile wasm time
kept as secondary. 1 cold + 1 warmup + 5 measured passes
(results/grid-wallclock-old_baseline_head.json).

| case | old wall | head wall | head vs old | cold |
|---|---|---|---|---|
| grid-z36-i51200-report | 8722 ms | 5350 ms | **−38.7%** | **+24.6%** (see below) |
| grid-z46-i6400 | 1421 ms | 943 ms | −33.6% | −33.8% |
| grid-z20-i1600 | 728 ms | 494 ms | −32.2% | −32.0% |
| grid-z48-i20000 | 3436 ms | 3094 ms | −10.0% | −10.2% |

Wall-clock deltas match the sequential CPU-sum deltas within ~1 point
(overall geomean −29.4% vs −29.0%): 7-way contention inflates per-tile
times ~15% on both sides equally, so single-threaded wins carry over to
wall clock. baseline (flags-only) again −0.5% geomean. Worst per-tile
movers under head all negative on every case.

**New finding — cold-start tiering penalty:** head's very first grid pass
of the session on the z36/i51200 case took 11074 ms vs 5350 ms warm
(old: 8884 cold ≈ 8722 warm; baseline: no penalty). The paired-SIMD hot
loop runs much slower under Liftoff until TurboFan tiers it up, and each
of the 7 fresh workers pays that independently on its first heavy tiles.
Later cases show no penalty (workers already tiered), so in production
this costs one page load's first render (~+25% vs old at this config),
after which renders are ~1.6x faster. Possible mitigation for the
backlog: prime each worker at spawn with a tiny offscreen render to
trigger tiering before user tiles arrive.

Verdict: no regression in steady-state wall clock; first-render cold
start at very high iteration counts is the one measurable cost.

## 2026-07-04 — END-TO-END harness (now the standard test) finds the real regression

New standard configuration, per project decision: **all future perf verdicts
come from `src/run-e2e.mjs`**, which drives the actual built client
(`src/build-dist.mjs`, real webpack bundle + wasm + Leaflet + threads pool +
service worker) in Chrome and measures navigation → last visible tile done
(MutationObserver on `.leaflet-tile-loaded`). Each variant dist is served on
its own origin; DNS for everything except 127.0.0.1 is stubbed out
(`--host-resolver-rules`), so no telemetry or external fetches. Wasm-level
runners (run.mjs, run-grid.mjs) remain for iteration only.
Gotcha for future harness work: puppeteer request interception never sees
dedicated-worker requests and stalls the threads pool — block at DNS level.

E2E old (b47adc6 full build) vs head (11b3447 full build), 5 rounds
(results/e2e-regression-old_head.json):

| case | old | head | delta | cold |
|---|---|---|---|---|
| grid-z36-i51200-report | 8827 ms | 10573 ms | **+19.8%** | +9.4% |
| grid-z46-i6400 | 1704 ms | 1508 ms | −11.5% | −12.5% |
| grid-z20-i1600 | 1068 ms | 982 ms | −8.1% | −7.0% |
| grid-z48-i20000 | 3478 ms | 3323 ms | −4.5% | −2.1% |

**The user-reported regression at z36/i51200 is real end-to-end** (+15–20%
across runs, high round-to-round variance ±100–400 ms) even though the same
build is −38.7% on tiered-up wasm (grid runner). Decomposition
(results/e2e-z36-pool-decomposition.json) with a head build whose pool cap
is reverted (8 workers instead of 7):

| variant | z36 median |
|---|---|
| old (8 workers, scalar wasm) | 8871 ms |
| head (7 workers, paired-SIMD wasm) | 10185 ms (+14.8%) |
| head-fullpool (8 workers, paired-SIMD wasm) | 11007 ms (+24.1%) |

So the pool cap is NOT the cause — the 8th worker makes it worse. The
regression is per-page-load wasm warmup: every navigation respawns the
pool, each worker compiles/instantiates the module fresh, and the
paired-SIMD hot loop runs under Liftoff (whose SIMD codegen is poor) until
TurboFan tiers it up — while 7–8 workers grinding 51k-iteration tiles
saturate the cores TurboFan's background compile threads need. Old's scalar
loop is much closer to its tiered speed under Liftoff, so it barely pays.
Lighter configs tier up early in the pass and still win end-to-end. Warm
passes are not faster than cold: the wasm comes back through the service
worker on revisits, which (in this setup) bypasses V8's optimized-code
cache, so every visit pays the penalty. Caveat: bench server sends
`Cache-Control: no-store`; production CDN headers might let V8's wasm code
cache kick in for non-SW paths — unverified.

Verdict: steady-state exploration (pan/zoom after load) is ~1.5–1.6x faster
than pre-optimization, but page loads at very high iteration counts
regressed ~15–20%. Mitigation to test next: warm the hot loop at worker
spawn (tiny high-iteration render during pool init / the 350 ms tile
debounce window) so tier-up completes before real tiles arrive; measure
with run-e2e.

## 2026-07-04 — REVERTED: manual f64x2 pixel pairing (e38df5b)

mandelbrot/src/lib.rs and perturbation.rs restored to their pre-pairing
state (2210aea) because of the e2e page-load regression above. The
opt-level 3 + simd128 flag config (bbea8b5) stays: it showed no e2e
regression and carries the float-exp win. cargo test 53/53 after revert.
The pairing code is preserved in git history (e38df5b); re-landing is
blocked on an e2e-verified tier-up mitigation (worker warmup experiment,
next entry). [Re-landed later the same day with the warmup — see the
matrix entry below.]

## 2026-07-04 — E2E replication of prior wasm-level experiments

Corpus gained grid-z259-i1600 (float-exp, real user point) so all three
pathways have e2e coverage. Run: old (b47adc6 build) vs reverted (2c6334b
build = scalar + opt3/simd128 + pool cap) vs reverted2 (byte-identical A/A
copy), 5 rounds (results/e2e-replication-old_reverted_AA.json).

- **A/A (harness validation replication):** reverted vs reverted2 within
  ±0.6% on every case, no false significants. E2E noise floor is <1% —
  the 3% significance floor holds at this level too. Sensitivity is
  demonstrated by the known-different builds (+18%/−38% detected).
- **opt3+simd128 (flag-change replication):** old vs reverted is
  +1.4–1.8% overall geomean. The −9.6% wasm-level float-exp win shrinks
  to −3.4–3.7% e2e (z259), because deep-zoom page loads are dominated by
  per-worker reference-orbit computation, not delta loops (z259 grid:
  ~15.5 s). z46/z48 show +5.7%* — but this is a complete-build
  comparison: reverted also carries the pool cap (7 vs 8 workers), which
  costs throughput-bound mid-weight grids ~5% while helping the
  compile-contended z36 case. Verdict: the flag change is roughly e2e
  neutral on its own; it stays for the float-exp win and because pairing
  requires simd128 anyway. NOT replicated per-variant: the 7-build
  non-SIMD flag matrix (all were ±1% at wasm level; e2e would cost 7
  client builds to re-answer a settled question).
- **Pairing (e38df5b) replication:** the two entries above — e2e is what
  exposed the regression the wasm-level runners missed.
- Observation for the backlog: at z259 the page load is ~15.5 s in every
  variant — per-worker orbit recomputation dominates deep-zoom loads.
  Orbit cache sharing (backlog #5) is the highest-leverage deep-zoom item
  by far.

## 2026-07-04 — SHIPPED: pairing re-landed + worker tier-up warmup

Experiment: worker.js runs two 64x64, 1000-iteration renders of the
seahorse valley (boundary-rich, exponent 2, direct pathway — exercises the
paired quadratic loop without the rect_in_set interior short-circuit)
right after wasm init, before expose(). This consumes V8's dynamic
tier-up budget during pool spawn, so TurboFan code replaces Liftoff
before the user's first tiles render.

Full 2x2 matrix (pairing x warmup), one session, 5 rounds
(results/e2e-matrix-pairing-x-warmup.json), deltas vs old:

| case | reverted | reverted-warm | pair-warm |
|---|---|---|---|
| z36 i51200 | −2.4% | −2.2% | **−38.1%** (cold −39.6%) |
| z46 i6400 | +5.7%* | +6.2%* | **−19.6%** |
| z20 i1600 | +2.0% | +3.0% | **−14.9%** |
| z48 i20000 | +5.7%* | +5.9%* | −2.5% |
| z259 i1600 | −3.7%* | −3.5%* | −3.4%* |
| overall | +1.4% | +1.8% | **−16.8%** |

Conclusions:
- **Warmup alone does nothing** (reverted-warm ≡ reverted within noise):
  the scalar/autovectorized loops already run near tiered speed under
  Liftoff. The penalty is specific to hand-written f64x2 pairing.
- **Pairing + warmup wins everywhere**, including the case that
  originally regressed (8.8 s → 5.5 s) and the light cases (warmup cost
  is unmeasurable, ≤ a few ms per load).
- Earlier confirmation run (results/e2e-warmup-old_head_pairwarm.json):
  head (pairing, no warmup) +18.3% on z36 — reproducing the regression —
  vs pair-warm −38.7% in the same session.

Shipped: paired Rust code restored (identical to e38df5b) + warmup in
client/js/worker.js. cargo test 53/53. Production wasm back to 276.5 KiB.
Rule for the future, now encoded in the skill: hand-written SIMD hot
loops must ship with a tier-up warmup and an e2e cold-pass check.

## 2026-07-06 — SHIPPED: quad batching + interior checks (direct pathway, sub-40 zoom / >25k iterations)

Machine: mac arm64 (M-series), Chrome for Testing, macOS 14. Code change
only, production flags throughout.

Target regime (user-directed): direct pathway, zoom < 40, iterations > 25k,
prioritizing views with many border pixels (high-but-not-max escape counts).
New focused corpora: corpus/hi-iter-direct.json (6 single-tile cases) and
corpus/hi-iter-direct-grid.json (3 e2e grid cases), compositions verified by
offline 64x64 probes.

**Corpus findings worth keeping:**
- The reported z36/i51200 tile is ~98% interior (minibrot); grid-wide the
  view is 13.5% interior pixels carrying ~90% of the total work.
- The near-parabolic "channels" users park on (cusp exterior d<=1e-6, seahorse
  valley pinch) are **f64-trapped**: every pixel runs the full budget without
  escaping, and most orbits never become exactly periodic within it. These are
  pure throughput workloads; genuinely high-but-not-max escaper bands live
  next to minibrot/interior boundaries (mean 1-6k, p90 up to ~14k at i51200).

**Change (mandelbrot/src/lib.rs):**
1. Quad batching: the quadratic escape loop iterates 4 pixels per step across
   two f64x2 vectors (two independent FP dependency chains), with pair/scalar
   remainder handling; rect_in_set corner + border probes batched 4-wide too.
2. Interior checks: closed-form main-cardioid/period-2-bulb membership before
   the loop, plus exact-equality Brent periodicity inside all escape loops
   (saves at 8,16,32,...; checked every 4th iteration — stride keeps the check
   off the hot path, and detection stays guaranteed because saves land on
   stride multiples). Detected pixels return max_iterations, exactly what the
   timed-out loop would return, so output is unchanged.

Wasm-level (run.mjs, focused corpus, 10 samples), deltas vs clean-tree base:

| case | interior | quad | both+stride |
|---|---|---|---|
| hi-border-z36-rep-u1 | −6.8% | −45.5% | **−48.6%** |
| hi-border-z36-rep-r075 | −46.8% | −48.3% | **−71.8%** |
| hi-border-z30-seahorse | +3.1% | −46.4% | **−44.9%** |
| hi-mixed-z12-valley | −90.0% | −47.3% | **−92.6%** |
| hi-interior-z36-rep | −73.8% | −48.8% | **−86.1%** |
| hi-trapped-z21-cusp | −99.9% | −49.1% | **−99.9%** |
| geomean | −85.3% | −47.6% | **−91.3%** |

Quad batching alone is a uniform ~−47% (ILP win, helps every workload
including trapped/escaper tiles); interior checks crush interior/mixed tiles;
the 4-iteration check stride cut the periodicity overhead on pure-escaper
tiles from ~+10% (vs quad-only) to ~+2%.

Correctness: byte-identical output across all variants on the focused corpus
and all 35 standard-corpus cases (pixel-check); cargo test 59/59. Exactness
argument: cardioid/bulb membership and exact-cycle detection only fire for
points that provably never escape.

E2E (run-e2e.mjs, complete client builds pre=689e024 / post=this change):
- Focused grid corpus: rep-up4 (border-heavy) −20.1% (cold −22.1%), report
  grid −70.4% (5573 → 1649 ms, cold −70.1%), valley −84.6%. Overall −66.9%.
- Standard grid-regression corpus: z36 −70.2%, z46 −26.3%, z20 −19.3%,
  z48 perturbation +0.3% (untouched; a one-shot cold +11.3% did not reproduce:
  two reruns gave cold −0.8%/−0.2%), z259 float-exp −0.2%. Overall −29.2%.
- Cold passes track warm everywhere: the existing worker tier-up warmup
  (two 64x64 seahorse renders at spawn) already exercises the quad kernel
  (64 % 4 == 0), so no new Liftoff penalty.

Size: production module wasm 280.6 → 284.3 KiB (+1.3%).

Reproduce: `node src/run.mjs --variants base-hi,hi-final --corpus
corpus/hi-iter-direct.json --filter hi- --budget-ms 30000`; e2e as usual with
`--corpus corpus/hi-iter-direct-grid.json`.

Verdict: shipped. Follow-ups noted: (a) 8-wide (four-vector) batching
untested — quad's uniform −47% suggests ILP headroom may remain; (b) the
perturbation-f64 delta loop got no interior/quad treatment (its pixels rarely
run full budget at z47+ except near minibrots — measure before touching);
(c) orbit cache sharing remains the top deep-zoom item.

## 2026-07-07 — SHIPPED: lane-refill stream kernel + Mariani–Silver subdivision (direct pathway)

Machine: mac arm64 (M-series), Chrome for Testing, macOS 14. Code change
only, production flags throughout.

Target regime (user-directed refinement of 2026-07-06): tiles dominated by
EXTERIOR set-adjacent pixels escaping at high-but-not-max counts, some
interior mixed in. New focused corpus corpus/hi-border.json (7 cases):
the two hi-border z36 anchors, two new minibrot-halo cases found by probing
~30 candidates around the rep minibrot (hi-band-z39-efar: 44% interior,
escaper mean 6.7k/p90 16.7k, most near-max-dominated tile found;
hi-band-z38-nedge: 90% interior + escaper tail mean 11k/p90 28k), seahorse
(0% interior throughput control), valley, trapped-cusp (now resolves
instantly via rect_in_set + border periodicity — fast-path control only).
Probe finding: near-max escapers are inherently a thin band; no tile is
majority >25k escapers — heavy-tailed escaper work is the realistic shape.

**Change 1 — lane-refill streaming kernel (lib.rs `stream_escape_quadratic`):**
replaces the fixed quad batches for wasm32/exponent-2 tiles. STREAM_CHAINS=4
f64x2 vectors (8 pixels) stay permanently busy; a lane is retired and
refilled the moment its pixel escapes / goes periodic / exhausts budget, so
no lane idles waiting for a slow neighbor (fixed batches pay max-of-batch —
expensive exactly when a near-max escaper sits beside fast escapers). All
bookkeeping (retire/refill, budget compare, periodicity save/compare — the
save schedule fully vectorized per-lane via mask selects) runs every
STREAM_STRIDE=16 steps; escaped lanes freeze iter/z exactly via the alive
mask, so results are bit-identical. Parameter sweep: chains 2/4/6/8 →
4 optimal (2 much worse: bookkeeping without ILP to hide it, refill2 LOST
+4-17% on escaper tiles at stride 4; 6/8 flat-to-worse — register spills);
stride 4→8 −18% uniform, 8→16 another −5-9%, 32 past the knee (delayed
periodicity hurts interior-heavy tiles). Net refill4-s16 vs base: **−44.2%
geomean, −35 to −64% every case.**

**Change 2 — Mariani–Silver subdivision (lib.rs `stream_tile_subdivided`):**
wave-based worklist over sub-rects; each wave streams all pending rects'
uncomputed border-ring pixels through the refill kernel in ONE call, then
per rect: ring all max_iterations → fill inside as interior (no compute);
else split into quadrants; dims ≤ MARIANI_LEAF compute directly. Every pixel
computed at most once, so escaper-only tiles pay only bookkeeping (seahorse
delta identical with/without). Fill exactness: in the continuum a max-iter
ring cannot enclose an in-budget escaper (maximum principle on the Green's
function); only sub-pixel channels break it — the same assumption
rect_in_set already makes at tile level. Leaf sweep: 16 much worse, 4
fastest (−10% vs 8), 2 ≈ 4. **Shipped leaf 8, not 4:** leaf 4's finer fills
misfilled 6 more single-pixel escaper specks on 2 realistic focused cases
(r075: 1px, efar: 5px); leaf 8 diffs only on the degenerate trapped-cusp
control (2 isolated specks on the channel centerline, each fully surrounded
by max-iter pixels in the baseline output; a third speck survived by landing
on a ring). Accepted deliberately: same artifact class the tile-level
rect_in_set already produces resolution-dependently (the same tile is
solid-blacked entirely at 100x100), iteration stats unchanged, and all 35
standard-corpus cases byte-identical (official pixel-check) including
dendrite/filament views and every user case.

Wasm-level (run.mjs, hi-border corpus, 10 samples), final config
(chains 4 / stride 16 / leaf 8) vs clean-tree base:

| case | refill only | + Mariani |
|---|---|---|
| hi-border-z36-rep-u1 | −43.8% | −57.6% |
| hi-border-z36-rep-r075 | −40.2% | −75.8% |
| hi-band-z39-efar | −42.0% | −74.7% |
| hi-band-z38-nedge | −37.5% | −87.2% |
| hi-border-z30-seahorse | −34.9% | −34.4% |
| hi-mixed-z12-valley | −63.9% | −63.1% |
| geomean (7 cases) | −44.2% | **−65.4%** |

Full standard corpus: direct **−13.8%** geomean, perturbation-f64 +0.6%,
float-exp +0.1% (untouched). Known cost: two z0 whole-set user views
+18-24% — but those are ~3 ms tiles (+0.5-0.7 ms of wave/gather overhead);
multibrot (exponent ≠ 2) keeps the old fixed-batch path.

Correctness: cargo test 59/59; pixel-check all 35 standard cases
byte-identical; focused-corpus diffs limited to the justified specks above
(values buffers and min/max iteration stats otherwise identical).

E2E (run-e2e.mjs, complete builds pre=HEAD@d7dd95d / post=this change):
- Standard grid corpus: z36/i51200 **−47.2%** (cold −46.9%), z46 −22.2%,
  z20 −16.4%, z48 pf64 +0.0%, z259 float-exp +0.2%. Overall **−19.2%.**
- Focused grid corpus: report grid −47.5% (cold −47.5%), rep-up4 −9.5%,
  valley −16.5%. Overall **−26.5%.**
- Cold tracks warm everywhere: the existing worker tier-up warmup renders
  64x64 exponent-2 tiles through the new kernel, satisfying the standing
  SIMD-warmup rule with no new Liftoff penalty.

Size: bench artifact 283.2 → 290.5 KiB (+2.6%); production module wasm
284.3 → 291.6 KiB.

Reproduce: `node src/run.mjs --variants base-border,mariani8 --corpus
corpus/hi-border.json --filter hi- --budget-ms 30000`; e2e as usual, plus
`--corpus corpus/hi-iter-direct-grid.json` for the focused grid.

Verdict: shipped. Follow-ups: (a) z0 small-tile wave/gather overhead is the
only measured regression — micro-opt the point-gather path if whole-set
loads ever matter; (b) exponent ≠ 2 could reuse the stream kernel with a
general-exponent step; (c) the perturbation-f64 delta loop could get the
same refill treatment (its batches also pay max-of-pair) — measure first;
(d) orbit cache sharing remains the top deep-zoom item.
[2026-07-07, later: (d) was a misattribution — see the hybrid float-exp
entry below.]

## 2026-07-07 — SHIPPED: hybrid f64/ComplexExp float-exp loop (z259 e2e −84.7%)

Machine: mac arm64 (M1 Pro, 8 logical cores), Chrome for Testing 136,
macOS 14. Code change only, production flags throughout. Session directive:
weight experiments by absolute wall-time saved (30→20 s outweighs 3→2 s
tenfold) and re-audit verdicts reached under naive criteria.

**Corrected verdict (audit finding):** the 2026-07-04 claim "deep-zoom page
loads are dominated by per-worker reference-orbit recomputation" — which
promoted orbit cache sharing to top backlog item — was wrong. A cold/warm
probe (run.mjs, user-z259-3898a95f) showed cold 1325 ms vs warm 1307 ms:
the arbitrary-precision orbit costs ~18 ms; the per-pixel ComplexExp delta
loops are the other ~1300 ms. ComplexExp optimization had been deprioritized
*because of* that misattribution. Orbit sharing demoted (would save
~18 ms/worker once per view). No other logged verdict flips under
time-weighted criteria: the z0 whole-set +18–24% (≈+0.6 ms/tile) and
syn-fexp-z500-cusp-hi +2.5% below are correctly accepted costs, and the
opt3+simd128 "e2e neutral" call still nets positive absolute time (z259
−3.5% ≈ −540 ms vs z46/z48 +5.7% ≈ +290 ms).

**Change (perturbation.rs):** per-pixel hybrid delta loop for the float-exp
pathway (exponent 2, `dc.exp >= -800`). While `|dz|²` stays above 2^-800,
the step runs in plain f64 — bit-identical there because every ComplexExp
op is the same mantissa arithmetic at a power-of-two scale, and the margins
(promote at dz ≥ 2^-380, dc ≥ 2^-800, redo floor at |dz|² < 2^-800) keep all
intermediates plus the 120-bit `+ dc` alignment window clear of subnormals.
A step whose result dips below the floor is *redone* in ComplexExp from the
exact pre-step state, so no f64 rounding of the dip is ever observed; the
pixel demotes to the ComplexExp loop and re-promotes when the delta grows
back. At z259 (dc ≈ 2^-259) pixels run essentially 100% in the f64 phase.

Wasm-level (run.mjs, full 35-case corpus, 10 samples) vs clean-tree base:

| case | delta |
|---|---|
| user-z259-3898a95f | **−85.0%** (1305 → 196 ms; cold −84.8%) |
| syn-fexp-z300-dendrite / -cusp | −83.8% / −83.8% |
| syn-fexp-z500-needle | −58.0% (small-mode phase longer at 2^-500 deltas) |
| syn-fexp-z500-cusp-hi | +2.9% (near-parabolic pixels never promote; below sig floor) |
| direct / perturbation-f64 geomean | −0.2% / +0.0% (untouched) |
| float-exp geomean | **−72.7%** |

Correctness: cargo test 59/59; pixel-check all 35 cases byte-identical
(the bit-exactness argument held empirically, including deep user cases).

E2E (run-e2e.mjs, complete builds pre=HEAD@aff677c / post=this change,
5 rounds): **grid-z259-i1600 15586 → 2382 ms (−84.7%, cold −84.9%)**; z36
+0.6%, z46 −0.8%, z20 +0.6%, z48 +0.2% (all within noise); overall geomean
−31.2%. Cold tracks warm (scalar loop, no new hand-SIMD, warmup rule n/a).
Slowest standard case is now grid-z48-i20000 (pf64) at ~3.4 s.

Size: bench artifact 290.5 → 293.1 KiB (+0.9%); dist module wasm
291.6 → 294.2 KiB.

Reproduce: `node src/run.mjs --variants base259,hybrid-fe --filter float-exp`;
e2e as usual with the standard grid corpus.

Verdict: shipped — the largest absolute win so far (~13.2 s off the slowest
e2e case). Follow-ups moved to the skill backlog: pf64 delta-loop refill
(now the slowest case), SIMD for the hybrid's f64 phase (z259's remaining
2.4 s), rescaled-epoch loop if z400+ traffic materializes.

## 2026-07-08 — Corpus expansion: 7 probed pf64 user cases + holdout ship gate

Machine: mac arm64 (M1 Pro), Chrome for Testing 136. No production code
change — corpus + skill guidance only.

Probed 54 deduped pf64 candidates from events_rows.csv at 64x64 (interior
fraction, escaper mean/p50/p90/p99, iteration sum). Export findings: the
pf64 tier in real usage is essentially all z47–59 (exactly one view past
z60); exactly one float-exp view exists (the z259 already in the corpus);
the slowest real views are 25–50k-iteration pf64 tiles the old corpus
(capped at i20000) never covered.

Added (all perturbation-f64; heavy cases carry tileSize overrides so
samples fit the budget — per-pixel cost is size-invariant):
- user-z47-fb5f0315 i50000 @100px — heaviest real e2 view: 62% interior,
  escaper mean 49.7k/50k (trapped needle channel), ~3.1 s/sample
- user-z48-0a309fb2 i48000 @100px — cusp channel, 68% interior + trapped
- user-z48-f36112fd i50000 @100px — border band, 19% interior, mean 40k
- user-z47-da3d5543 i25600 — fully in-set (border_in_set shortcut path)
- user-z48-58cd3904 i25600 e4 — fully in-set multibrot (general-exponent
  border pixels)
- user-z48-6481040a i999 — low-iter, 60% interior + near-max escapers
- user-z48-0611aae8 i45999 e52 @64px — slowest real view in the export
  (~60 s/tile at 200px): the O(exponent) Horner delta step dominates
  (escaper mean only 100). Candidate target for a future experiment.

Corpus 35 → 42 cases; pixel-check base259 vs hybrid-fe: all 42
byte-identical (hybrid bit-exactness holds on the new views too).

Also added to the skill: holdout validation as an anti-overfitting ship
gate (fresh seeded sample from events_rows.csv, excluding corpus views,
per-tier, pre/post at low sample count) — the fixed corpus stays the
iteration target, the holdout guards tuned constants and accepted diffs.
Possible follow-up flagged: the e2e grid corpus has no heavyweight pf64
case; the z47 i50000 view would represent real ~90 s page loads but would
roughly double e2e runtime — decide deliberately.

## 2026-07-08 — Composition-aware corpus pipeline + holdout validator (harness only)

Machine: mac arm64 (M1 Pro), Chrome for Testing 136. No production code
change — bench harness, corpus, and skill docs only. Baseline artifacts
built at 29e7970 (== HEAD wasm; later commits are docs/corpus only).

**New probe stage (bench/src/enrich.mjs + window.probeCase in page/bench.js):**
every corpus row and every ingest candidate is rendered at 64x64 through
`get_mandelbrot_tile_precise(include_values=true)` and reduced in-page to a
compact stats block: interior (= did-not-escape) fraction, near-max escaper
fractions (>50%/>90% of budget), escaper mean/p50/p90/p99, total iteration
sum (machine-independent work proxy), and an FNV-1a hash of the values
buffer (blessed-output hash). Stats are variant-invariant (escape counts are
the correctness invariant) and committed into corpus rows with provenance
(generator version, artifact sha, date); probe wall times are advisory only.
Probes are cached (results/probe-cache.json, machine-local), watchdogged
(default 15 s budget, skip-and-flag with session restart), and re-runs are
idempotent — unchanged stats keep their original provenance, and a third
`--write` left corpus.json byte-identical. `node src/enrich.mjs --check
<variant>` is the drift detector (all 43 cases matched blessed hashes for
baseline); `--check <v> --bless` is the documented re-bless flow for
intentional output changes.

**Selection rework (bench/src/ingest.mjs):** replaces pathway x
iteration-tercile bucketing. All 24,328 export rows -> 18,370 deduped
candidate views (16,644 direct / 1,725 pf64 / 1 float-exp), all probed in
~2.5 min (cold cache). Per tier: heaviest by iteration sum (in-set class
excluded from heavy slots — nominal sums are huge but rect_in_set renders
them in ~0 ms), border-heavy by near-max escaper fraction, one
most-frequented pick (per-view user weight: distinct sessions + 365-day
recency-decayed sum, aggregated in ingest — session ids never reach the
corpus), coverage picks per composition class (in-set, interior, trapped,
border, multibrot, low-iter), and a zoom-max pick for perturbation tiers
(orbit-length coverage). The 7 hand-picked 2026-07-08 pf64 cases are pinned
(`"pinned": true`) and their stats backfilled; notes/overrides preserved.

Why terciles failed: the raw `iterations` parameter is a poor work proxy.
The old tercile-selected user set had NO direct-tier case above 3.5M probe
iterations; the export's real heavy direct views run 68–204M (e.g. z28
i50000 border view: 1.3 s/tile, escaper mean 41k). Old->new: 26 -> 27 user
cases (11 direct / 15 pf64 / 1 fexp), 17 light incumbents dropped (all
<=6.4M iterSum, <=47 ms probes — reviewed side by side in the ingest
report), 10 new heavy/border cases added, z85 (deepest real pf64 view) and
z259 kept. Corpus 42 -> 43 cases; two-variant full run ~13 min (recorded
samples+cold 553 s; tileSize overrides at 100/64 keep the 9 heavy cases in
budget). Dropped z0 whole-set user views were the accepted-cost +18-24%
(~3 ms) cases from the Mariani entry; syn-direct-z3-home remains the
small-tile overhead guard.

**Runner integration:** run.mjs prints ms per million iterations (probe
iterSum scaled to case tileSize) next to each median — the structural
slowness detector. On the A/A run pf64 escaper cases cluster at 6.2–6.8
ms/Miter while the e52 Horner case sits at 202.7 (O(exponent) delta step)
and direct multibrot at 11.7 — exactly the signal that would have exposed
the z259 ComplexExp misattribution (LOG 2026-07-07) immediately.
compare.mjs adds interior%/near-max90% composition columns and two weighted
summary lines (weighted geomean by baseline median ms, and by user
frequency) alongside the geomeans.

**A/A validation (baseline vs baseline2, 10 samples, full new corpus):**
zero false significants across 43 cases; geomeans direct +0.4% / pf64 +0.0%
/ float-exp +0.2% / overall +0.2%; time-weighted -0.0%; user-weighted
-0.4%. No drift against blessed hashes.

**Holdout validator (bench/src/validate.mjs, skill ship gate):** dedupes
the export, excludes corpus views, stratified-samples per tier (seeded;
default seed = today's date so each experiment gets a fresh sample), runs
a/b run.mjs-style at --samples 3 / --budget-ms 8000 / tileSize 100, reports
per-tier geomeans, worst movers, time-weighted delta; --pixel-check mode
byte-diffs outputs on the holdout. A/A noise floor (seed aa-noise-floor,
40/tier): all aggregates within +/-0.1%; three sub-ms/13-ms views
false-flagged at up to +5.9% (MAD unreliable at n=3) — judge on aggregates,
re-run single movers with --samples 10. Float-exp holdout pool is empty
(the export's only fexp view is in the corpus) — synthetic cases remain the
only deep-zoom guard. Pixel-check mode verified byte-identical on an A/A
sample. Full 80-view timing run ~5 min.

**Flagged, not changed:** corpus/grid-regression.json still has no
heavyweight pf64 e2e case (backlog #4 decides this deliberately — the z47
i50000 view represents real ~90 s page loads but roughly doubles e2e
runtime). The composition stats now on every corpus row are the input that
decision needs.

Reproduce: `node src/ingest.mjs ../events_rows.csv --artifact baseline`
(report only; --write to apply), `node src/enrich.mjs --check baseline`,
`node src/run.mjs --variants baseline,baseline2`,
`node src/validate.mjs --variants baseline,baseline2 --seed aa-noise-floor`.

## 2026-07-08 — Backlog items 1–4 resolved: pf64 verdicts re-validated on the heavyweight cases

Machine: mac arm64 (M1 Pro, 8 logical cores), Chrome for Testing 136,
macOS 14. No production code change — measurements, harness parity fix,
corpus addition, and backlog re-ranking only. Baseline artifact = HEAD wasm
(29e7970); scalar-pf64 artifact built from a git worktree at 2210aea
(pre-pairing scalar code + shipped flags; build.mjs has no --ref, so the
build steps were reproduced manually — 271.0 KiB output matches that ref's
logged size exactly).

**Item 1 — A/A noise floor on the heavy cases: settled, no new run.** The
2026-07-08 A/A (results/aa-new-corpus.json, 10 samples, full 43-case corpus)
already includes all seven heavy additions: every heavy case within ±0.4%,
zero false significants corpus-wide, aggregates ≤ +0.4%. The 3% significance
floor holds despite budget-trimmed samples (~4 on the heaviest cases).

**Item 2 — f64x2 pairing re-validated on heavyweight pf64: verdict holds,
stronger than originally claimed.** scalar-pf64 vs baseline,
`--filter user-z4 --budget-ms 30000`, 10 samples
(results/2026-07-08T01-29-57-137Z-scalar-pf64_baseline.json):

| composition class | cases | delta |
|---|---|---|
| trapped channels (fb5f0315 i50000, 0a309fb2 i48000) | 2 | −11.0% / −10.2% |
| border band, wide spread (f36112fd i50000, d0e211ec) | 2 | −9.9% / −10.7% |
| interior-heavy (953fa585, 9d06c2d7) | 2 | −10.5% / −10.4% |
| all other exponent-2 pf64 | 7 | −10.2% to −11.0% |
| in-set multibrot e4 (58cd3904) | 1 | +0.0% (scalar fallback) |
| e52 Horner (0611aae8 i45999) | 1 | **−0.2% (untouched)** |

Every exponent-2 case −9.9% to −11.0%, all significant; the feared
max-of-pair penalty on wide-spread border compositions is ≤ ~1 point. Cold
tracks warm on all 14 cases (−0.0% to −10.9%). Size delta in the comparison
(271.0 → 293.1 KiB, +8.1%) is cumulative over everything shipped since
2210aea, not pairing alone (pairing itself was +1.6%, LOG 2026-07-02).
First-ever measurement of the e52 case: **195.99 ms/Miter vs 6.1–6.7 for
every exponent-2 pf64 case** — the O(exponent) Horner delta step is ~32x
structurally slower, exactly what the ms/Miter column exists to expose.

**Item 3 — the 2026-07-06 "no pf64 interior treatment" decision is
contradicted and reopened.** Its premise (pf64 pixels rarely run full budget
at z47+) fails against the probe data. Upside cap per case = interior share
of iteration work (interior% x budget x pixels / iterSum) x baseline median:

| case | interior work share | cap on baseline median |
|---|---|---|
| user-z48-0611aae8 (e52) | 98.9% | ~6.3 s of 6.4 s |
| user-z48-9d06c2d7 | 94.3% | ~1.4 s of 1.5 s |
| user-z47-953fa585 | 90.2% | ~1.4 s of 1.5 s |
| user-z48-0a309fb2 | 75.8% | ~2.0 s of 2.6 s |
| user-z47-fb5f0315 | 62.5% | ~1.9 s of 3.1 s |
| user-z48-4ef9f039 | 49.8% | ~0.8 s of 1.5 s |
| user-z48-f36112fd | 22.4% | ~0.6 s of 2.6 s |
| user-z48-d0e211ec | 8.8% | ~0.2 s of 1.9 s |

Roughly 60% of the heavy-pf64 corpus time is interior pixels grinding the
full budget. Trapped-channel *escapers* (49.7k/50k) remain out of reach, as
the backlog predicted — the caps above already exclude them. Mechanism note:
closed-form cardioid/bulb checks cannot work at z47+ (the test needs c
resolved beyond f64), but the paired loop already reconstructs full
z = ref + dz every step (perturbation.rs pair_step), so exact-equality Brent
periodicity on reconstructed z bolts on like the direct path's vectorized
save schedule. Whether the computed sequence becomes exactly periodic
through delta+rebase arithmetic is the prototype's empirical question
(after a rebase the state is self-consistent in (dz, index), so exact cycles
are plausible).

**Item 4 — tier-up warmup holds at heavyweight pf64 scale; no pf64 warmup
tile needed.** Harness parity fix first: bench/page/grid-worker.js now runs
the identical two-tile warmup as production client/js/worker.js at init
(it previously had none, so cold passes overstated what real page loads
pay). run-grid, z47 i50000 grid (45 tiles, 7 workers), 1 cold + 1 warmup +
3 rounds (results/grid-z47-heavy-coldwarm.json): **cold 99596 ms vs warm
median 99189 ms (±974) — +0.4%, within noise.** The direct-tile warmup
suffices even though the pf64 paired loop is a different function; the
compile-contention regime that caused the original +18% regression does not
reproduce here. Also confirms this view is a ~100 s real page load — the
slowest real regime in the export. Decision per the backlog: grid-z47-i50000
added to corpus/grid-regression.json so the e2e ship gate covers the
heavyweight pf64 regime; it adds ~100 s per round per variant (a two-variant
5-round e2e gains ~20 min) — use `--filter` to skip it during iteration.

**Verdict / re-ranked priorities.** Items 2+3 converge on one experiment,
now backlog #1: port the direct pathway's lane-refill stream kernel to the
exponent-2 pf64 delta loop with vectorized Brent periodicity on
reconstructed z (refill/ILP expected −20–40% on every heavy e2 pf64 case;
periodicity upside additionally capped by the table above). New #2: scalar
periodicity in the general-exponent delta loop — the e52 case (slowest real
view, 6.4 s median tile at 64px, ~99% interior work) is untouched by all
SIMD work and needs only the cheap scalar check. No shipped verdict flips:
pairing stays shipped, warmup rule stays as-is.

Reproduce: `node src/run.mjs --variants scalar-pf64,baseline --filter
user-z4 --budget-ms 30000`; `node src/run-grid.mjs --variants baseline
--corpus <z47-grid-case> --rounds 3` (case now in grid-regression.json,
id grid-z47-i50000-fb5f0315).

## 2026-07-08 — SHIPPED: pf64 lane-refill stream kernel + Brent state-periodicity (backlog #1 + #2)

Machine: mac arm64 (M1 Pro, 8 logical cores), Chrome for Testing 136,
macOS 14. Code change only (mandelbrot/src/perturbation.rs, lib.rs); no
flag or config changes. Pre-change ref: 8dd0e98.

**What changed:**
1. Brent-style periodicity on the *full perturbation state* `(dz,
   reference_index)` in the scalar f64-delta loop (all exponents) and the
   pf64 pair kernel. State equality — not reconstructed z as the backlog
   sketched — is the sound check: the step map is deterministic in that
   state, so an exact recurrence proves the pixel can never escape, and
   returning max_iterations is bit-identical to grinding the budget (z is
   unused for interior pixels). A z-only check can false-positive because
   distinct states reconstruct the same z.
2. `stream_perturbed_escape_f64`: the direct pathway's lane-refill stream
   kernel ported to the exponent-2 f64-delta path — 4 chains x 2 pixels via
   the existing `pair_step`, bookkeeping (retire/refill, budget, periodicity)
   every 16 iterations, lanes refilled the moment a pixel finishes. Wired
   through `PerturbedFrame::compute_all` in `render_tile_precise`.
   `border_in_set` stays on the early-exit pair path (streaming the whole
   border would forfeit the first-escaper exit).

**Empirical findings (native probe, 2 minutes, before stage B):** the
periodicity half of the e2 upside estimate was falsified. Interior e2
pixels at z48 never rebase — dz stays tiny relative to z, so
reference_index climbs monotonically to orbit end and the state cannot
recur within budget (probe: 0 mid-orbit rebases on 8/8 pixels of the
9d06c2d7 view). Even z-only recurrence fired on just 1/8 pixels (at iter
20332/25600): index drift changes the rounding path each step. The
interior-heavy e2 win therefore comes entirely from refill/ILP width. The
e52 view is the opposite regime: |z|^52 swings force frequent rebases,
state cycles are short, and scalar periodicity alone cuts the slowest real
view in the export by 31% (6.40 -> 4.42 s at 64px).

**Wasm-level (full 43-case corpus, 10 samples, baseline vs pf64-stream):**
pf64 geomean **-38.9%** — every heavy e2 case -42% to -54% (953fa585
1512 -> 705 ms; 9d06c2d7 1482 -> 677 ms; fb5f0315 3049 -> 1486 ms; dc40277a
2486 -> 1216 ms), e52 -31.0%, z85 -47.6%; e2 pf64 ms/Miter 6.2 -> ~2.9.
direct -0.0%, float-exp -0.1% — untouched. Fully-interior e2 tiles
(da3d5543, cusp synthetics) unchanged as predicted: border_in_set
dominates them and interior pixels cannot cycle without rebases. Cold
tracks warm on all pf64 cases (-42% to -52% cold on the heavy cases).
Chain count: CHAINS=2 is +55% vs 4; CHAINS=8 within noise of 4 (-1%) —
kept 4, matching the direct kernel. Artifact size 293.1 -> 298.9 KiB
(+2.0%).

**Correctness:** cargo test 59/59; pixel-check byte-identical on all 43
corpus cases; enrich --check matches all blessed hashes. Zero output
change — no re-bless, no --allow-diff.

**Holdout ship gate (seed 2026-07-08, 40 views/tier):** pf64 geomean
**-39.9%**, direct +0.1%, time-weighted -33.9%; worst mover in the wrong
direction +0.8% (a fully-interior view, noise-level). No pixel-check run
on the holdout (no accepted output diff exists).

**E2E ship gate (pre-stream @8dd0e98 vs post-stream, 5 rounds + cold):**

| case | pre | post | warm | cold |
|---|---|---|---|---|
| grid-z47-i50000-fb5f0315 | 98955 ms | 59418 ms | **-40.0%*** | -40.9% |
| grid-z48-i20000-d0ddf3dd | 3378 ms | 2181 ms | **-35.4%*** | -33.0% |
| grid-z36 / z46 / z20 / z259 | — | — | -0.1..-0.4% | ±1% |

Overall e2e geomean -14.7%. Cold passes track warm everywhere — the
existing direct-tile tier-up warmup covers the new kernel (standing SIMD
warmup rule satisfied, no extra warmup tile added). Production wasm
294.2 -> 300.0 KiB (+5.8 KiB, +2.0%) — the slowest real page load in the
export drops from ~99 s to ~59 s for that size cost.

**Verdict: shipped.** Backlog #1 and #2 both resolved. Not pursued:
periodicity for fully-interior e2 pf64 borders (needs rebases that never
happen; revisit only if in-set pf64 traffic shows up heavy in user data).

Reproduce: `node src/run.mjs --variants baseline,pf64-stream`;
`node src/validate.mjs --variants baseline,pf64-stream`;
`node src/build-dist.mjs pre-stream --ref 8dd0e98 && node
src/build-dist.mjs post-stream && node src/run-e2e.mjs --variants
pre-stream,post-stream`.

## 2026-07-08 — SHIPPED: general-exponent pf64 stream kernel + conditional multibrot tier-up warmup

Machine: mac arm64 (M1 Pro, 8 logical cores), Chrome for Testing 136,
macOS 14. Code change only (mandelbrot/src/perturbation.rs,
client/js/worker.js, client/js/MandelbrotMap.ts); no flag changes.
Pre-change ref: 45b903d. Chosen over the static backlog #1 (float-exp
big-phase SIMD, ~1.2 s upside on the one z259 view) by absolute-time
weighting: the e52 view — the slowest real view in the export — was
untouched by every SIMD kernel shipped so far (exponent != 2 fell back to
the fully scalar loop; 196 ms/Miter vs ~2.9 for e2 pf64).

**Change 1 (perturbation.rs):** `pair_delta_step<const GENERAL: bool>` —
the O(exponent) Horner delta step evaluated for both f64x2 lanes at once
(coefficients are lane-invariant scalars; per-lane ops are IEEE-identical
to scalar `delta_step_f64`, so results are bit-identical). `pair_step`,
the pair kernel, and the stream kernel take the exponent + a `GENERAL`
const-generic; `compute_all` / `escape_iterations_pair` now route ALL
f64-delta tiles (any exponent 2..=64) through the stream/pair kernels,
dispatching on exponent==2 at the entry points. **Monomorphization is
load-bearing:** a first version with a runtime `exponent == 2` branch
inside `pair_step` cost every e2 pf64 case +3–6%; the const-generic split
restored e2 to baseline exactly.

**Change 2 (worker.js + MandelbrotMap.ts):** conditional tier-up warmup.
The general kernel is a separate wasm function, so the existing spawn
warmup never tiers it and the first e2e run showed the win capped at −8%
(Liftoff): post cold ≈ warm ≈ 122 s vs ~74 s tiered. An unconditional
extra warmup (2 tiny e52 renders) unlocked −44.6% but cost EVERY light
page load +60–75 ms (z20 +10.7%, z46 +8.7%, z36 +6.9%, z259 +3.1%) — an
unacceptable tax for a rare view type. Shipped design: worker exposes a
`warmupGeneral` request (2 renders of the e52 view at 32x32 / i=300 —
probed 5% interior, escaper mean ~139, so border_in_set fails fast and
all pixels stream); `createPool` sends it per worker at spawn only when
`config.exponent != 2`. Share-URL loads recreate the pool after URL
parsing (`setConfigFromUrl` → `refresh`) and exponent changes go through
`refresh`, so every multibrot pool is warmed and exponent-2 loads pay
nothing.

Wasm-level (run.mjs, full 43-case corpus, 10 samples, base-e52 vs
e52-stream, both @45b903d):

| case | delta |
|---|---|
| user-z48-0611aae8 (e52, i45999) | **−46.5%** (4425 → 2367 ms @64px; 138.6 → 72.7 ms/Miter) |
| user-z48-58cd3904 (e4 in-set multibrot) | −31.5% |
| syn-pf64-z100-multibrot3 (in-set) | −27.1% |
| pf64 geomean / direct / float-exp | −7.6% / −0.2% / +0.1% |

e2 pf64 cases all within noise (the focused 11-case run showed +0.1–0.6%).
Correctness: cargo test 59/59; pixel-check byte-identical on all 43 cases;
enrich --check matches all blessed hashes; no output diff anywhere.

Holdout ship gate (seed 2026-07-08, 40/tier): pf64 −2.8%, direct −0.3%,
multibrot holdout views −23% to −53%. One flagged mover
(hold-z48-da230d26, e2, +65.7% at n=3) re-ran at **−0.4%** with
--samples 15 — n=3 scheduler/GC fluke, as the validator's noise-floor
note predicts for ~16 ms views.

E2E (complete builds pre=45b903d / post=this change):
- Standard grid corpus: all six cases ±1.7%, overall geomean +0.3% —
  no regression, no warmup tax (their URLs carry no exponent).
- grid-z48-e52-0611aae8 (new corpus/grid-multibrot.json, 800x600, the
  e52 view at production tile size): **133.4 → 73.9 s (−44.6%, cold
  −44.7%)**. Without the warmup the same wasm delivered only −8.0%
  (whole-tile Liftoff execution: the stream kernel is one call per tile,
  so tier-up never lands mid-tile) — the standing SIMD-warmup rule
  strikes again, now per kernel *instantiation*.
- run-e2e.mjs now passes `e=<exponent>` in case URLs;
  grid-multibrot.json stays out of grid-regression.json deliberately
  (~2–4 min/round/variant) — run it when touching the general kernels.

Size: bench artifact 298.9 → 305.9 KiB (+2.3%); dist module wasm
300.0 → 307.1 KiB (+2.4%) — the duplicated stream-kernel instantiation.

**Finding for the backlog (not shipped):** the unconditional-warmup run
showed heavy e2 pf64 loads improving from *extra spawn-time execution
volume alone* — z47-i50000 −15.9% (−8.7 s!), z48-i20000 −10.6% — i.e.
the current two-render direct warmup does not exhaust V8's per-instance
dynamic-tiering budget, and heavy pf64 first-tiles still run partly under
Liftoff. A follow-up could recover seconds on the slowest real e2 loads
by adding cheap spawn volume (or deferring it off the critical path),
paying tens of ms on light loads — needs its own cost/benefit e2e matrix.

Verdict: shipped — the slowest real view in the export drops from
~133 s to ~74 s per page load end-to-end (−44.6%), on top of the −31%
it got from scalar periodicity yesterday; all other traffic unaffected.

Reproduce: `node src/run.mjs --variants base-e52,e52-stream --filter
user-z48 --budget-ms 30000`; `node src/validate.mjs --variants
base-e52,e52-stream`; e2e standard corpus as usual plus `node
src/run-e2e.mjs --variants pre-e52,post-e52 --corpus
corpus/grid-multibrot.json --viewport 800x600 --rounds 2 --warmup 0`.

## 2026-07-08 — SHIPPED: conditional deep-zoom (pf64) spawn warmup — backlog #1

Machine: mac arm64 (M1 Pro, 8 logical cores), Chrome for Testing 136,
macOS 14. Client JS change only (client/js/worker.js,
client/js/MandelbrotMap.ts); no Rust, no flags, wasm byte-identical
(307.1 KiB both sides). Pre-change ref: 3372666.

Follow-up to yesterday's finding: the spawn warmup only exercised the
*direct* kernel, so the exponent-2 pf64 stream kernel (a separate wasm
function) ran heavy first tiles partly under Liftoff — the unconditional
e52-warmup probe had shown z47-i50000 −15.9% from spawn execution volume
alone.

**Change:** worker exposes a `warmupDeep` request; `createPool` sends it
per worker at spawn when the initial view is already at deep-zoom depth
(`config.zoom >= 47`, mirroring DEEP_ZOOM_THRESHOLD in perturbation.rs)
and the exponent is 2 (multibrot pools already get `warmupGeneral`).
Shallow loads pay nothing; shallow views that later zoom past the
threshold tier up naturally over their first tiles.

**Warmup tile design (probed before implementing):** at pf64 depths a
tile is either fast-escaping or fully capped, and capped tiles are a trap:
the trapped-channel candidate (z47 needle coords) probed 100% interior
with identical wall time at cap 1000 vs 2000 — border_in_set fills the
tile and the kernel never runs. Shipped tile: dendrite tip (0, 1) at
effective zoom 48 (0% interior, escapers mean ~40, so nothing
short-circuits and lanes refill constantly), volume via pixel count
instead of iteration depth: 256x256, ~2.6M iterations/render, 2 renders
(~31 ms cold / ~16 ms tiered each), plus a 2000-step dashu reference
orbit that warms the bignum code deep views run cold per worker.

E2E (complete builds, pre=3372666 / post, standard grid corpus + 2 new
light-pf64 tax cases, 3 rounds):

| case | delta (warm) | cold |
|---|---|---|
| grid-z47-i50000 | **−16.2%** (54.6 → 45.8 s) | −16.0% |
| grid-z48-i20000 | **−12.6%** (2154 → 1881 ms) | −12.0% |
| grid-z48-i800 (light pf64) | **−7.1%** (891 → 828 ms) | −5.2% |
| grid-z85-i200 (ultra-light pf64) | +5.7% (401 → 424 ms) | +5.2% |
| grid-z20 / z36 / z46 / z259 | ±1.1% (gated off / untargeted) | — |

Overall geomean −4.2%. **Accepted trade-off, stated explicitly:** the
+23 ms on the 0.4 s z85-i200 view (warmup cost exceeds tiering benefit at
200 iterations) buys −8.9 s per load on the heaviest real pf64 view and
−273 ms on z48-i20000 — absolute-time weighting says that is a bargain.
Both light views are now committed grid-regression cases so future
spawn-time work stays honest.

**Volume matrix (2 vs 4 renders, focused e2e):** doubling spawn volume
bought nothing on the heavies (z47 −0.1%, z48-i20k −0.3% — the kernel is
fully tiered at 2 renders) and doubled the z85 tax to +10.8%. 2 renders
is the knee. Deferred/idle warmup (the backlog's alternative) is moot for
the conditional design: on deep loads the warmup must precede the first
tile to help it, and shallow loads don't run it at all.

Correctness: no wasm/output change possible (warmup renders are discarded;
tile parameters untouched); tsc, eslint, prettier clean. Holdout gate
n/a — the change is invisible at wasm level; e2e is the gate.

Verdict: shipped. Heavy deep-zoom share-URL loads drop 12–16% end to end
on top of yesterday's kernel wins (grid-z47 cumulative 2026-07-07→08:
99 s → 45.8 s).

Reproduce: `node src/build-dist.mjs pre-pf64warm --ref 3372666 && node
src/build-dist.mjs post-pf64warm && node src/run-e2e.mjs --variants
pre-pf64warm,post-pf64warm --rounds 3` (grid-regression.json now includes
the two tax cases).

## 2026-07-08 — SHIPPED: hybrid float-exp stream kernel + conditional float-exp spawn warmup — backlog #1

Machine: mac arm64 (M1 Pro, 8 logical cores), Chrome for Testing 136,
macOS 14. Code change (mandelbrot/src/perturbation.rs) + client warmup
(client/js/worker.js, client/js/MandelbrotMap.ts); no flag changes.
Pre-change ref: cc36994.

After the 2026-07-07 hybrid ship, float-exp pixels spent most iterations
in a *scalar* plain-f64 loop — the only remaining scalar hot loop. This
routes that big phase through the lane-refill stream machinery.

**Change 1 (perturbation.rs):** `stream_hybrid_escape` — the stream kernel
adapted to the hybrid loop (quadratic only, 4 chains x 2 lanes,
bookkeeping every 16 steps, no periodicity — matching the scalar hybrid,
which has none). Pixels start in the small (ComplexExp) phase, so each is
scalar-stepped until its first promotion before being loaded onto a lane
(`hybrid_warm_in`; at z259 that is one step — dc ≈ 2^-259 promotes
immediately). The floor-dip check is vectorized per step (reusing the
|dz|² the rebase test already needs): if any live lane's step lands below
2^-800, the whole chain skips the commit, the dipped lanes are *evicted*
with their exact pre-step state and finished on the scalar hybrid loop
(whose first advance redoes the step in ComplexExp), and surviving lanes
recompute the identical step next pass. A rebase landing below the floor
evicts post-commit in small mode (the scalar demote path). Eviction means
a pixel that leaves the f64 phase loses SIMD for its remainder — at real
depths (z259–300) dips are ~nonexistent, and at z500 the small mode
dominates anyway. Ineligible pixels (dc zero / exp < -800) run the pure
float-exp loop during warm-in. Every scalar path is the existing code, so
results are bit-identical.

**Change 2 (worker.js + MandelbrotMap.ts):** `warmupFloatExp` at pool
spawn when the initial view has `zoom >= 250` (FLOAT_EXP_THRESHOLD) and
exponent 2 — the new kernel is a separate wasm function, so the standing
per-instantiation warmup rule applies (a float-exp view's tiles never run
the pf64 kernel, so this *replaces* `warmupDeep` at those depths rather
than adding to it). Warmup tile probed before implementing: dendrite tip
(0, 1) at effective zoom 260 (escaper-rich, mean ~240 iterations, 0%
interior, nothing short-circuits; 40 ms warm / 68 ms cold at 200px),
shipped at 128x128 / i=1500 / 2 renders ≈ 3.9M iterations per render,
~16 ms tiered.

Wasm-level (run.mjs, full 43-case corpus, 10 samples, baseline vs
fexp-stream, both from clean tree @cc36994):

| case | delta |
|---|---|
| user-z259-3898a95f | **−53.1%** (196 → 92 ms; cold −52.4%; 9.0 → 4.2 ms/Miter) |
| syn-fexp-z300-dendrite | −49.6% (90 → 45 ms) |
| syn-fexp-z500-needle | −16.9% (small-mode phase untouched) |
| syn-fexp-z300-cusp / z500-cusp-hi | −0.1% / +0.0% (near-parabolic, never promote) |
| float-exp geomean / direct / pf64 | **−27.7%** / +0.3% / −0.0% |

Only the three targeted float-exp cases flagged significant, all wins.

Correctness: cargo test 59/59; pixel-check byte-identical on all 43
corpus cases; enrich --check matches all blessed hashes. Zero output
change — no re-bless, no --allow-diff.

Holdout ship gate (seed 2026-07-08, 40/tier; float-exp holdout pool is
empty, so this guards direct/pf64 neutrality): direct +0.2%, pf64 +0.6%,
time-weighted +0.4% — at the A/A floor. One flagged mover
(hold-z48-da230d26, +29.4% at n=3 — the same ~16 ms view that
false-flagged +65.7% last experiment) re-ran at **+0.2%** with
--samples 15.

E2E ship gate (complete builds pre=cc36994 / post, 3 rounds; first run
died with a transient puppeteer detached-frame error after the heavy
cases, light five re-run in a second session):

| case | delta (warm) | cold |
|---|---|---|
| grid-z259-i1600 | **−47.4%** (2375 → 1250 ms) | **−46.7%** (2370 → 1264 ms) |
| grid-z47-i50000 / z48-i20000 | −0.7% / −1.0% | +0.4% / +1.0% |
| grid-z36 / z46 / z20 | −1.6% / +0.1% / −1.9% | ≤±2.9% |
| grid-z48-i800 / z85-i200 (warmup tax guards) | −1.4% / −3.0% | −1.3% / −5.0% |

Cold tracks warm on the target case — the conditional warmup does its
job — and no light case pays a tax (the warmup fires only at zoom >= 250,
where loads take seconds).

Size: bench artifact 305.9 → 315.8 KiB (+3.2%); production module wasm
307.1 → 317.0 KiB (+9.9 KiB) — the second stream-kernel-sized function.

Verdict: shipped. The float-exp tier's page load halves again on top of
the −84.7% hybrid ship (z259 cumulative 2026-07-06→08: 15.6 s → 1.25 s).
Remaining float-exp headroom is the ultra-deep small mode (backlog: z500
cusp-hi never promotes; z500 needle keeps a long ComplexExp phase) — only
worth it if z400+ traffic materializes.

Reproduce: `node src/run.mjs --variants baseline,fexp-stream --filter
float-exp`; `node src/validate.mjs --variants baseline,fexp-stream`;
`node src/build-dist.mjs pre-fexp --ref cc36994 && node
src/build-dist.mjs post-fexp && node src/run-e2e.mjs --variants
pre-fexp,post-fexp --rounds 3`.

## 2026-07-08 — SHIPPED: Mariani–Silver subdivision for the pf64 pathway (exponent 2)

Machine: mac arm64 (M1 Pro, 8 logical cores), Chrome for Testing 136,
macOS 14. Code change only (mandelbrot/src/lib.rs, perturbation.rs); no
flag, config, or client JS changes. Pre-change ref: fa6d90b.

Motivation: after the pf64 stream-kernel ship, interior pixels on *mixed*
e2 tiles were the last untouched cost — they never rebase at pf64 depths,
so (dz, index) periodicity provably cannot retire them, and border_in_set
only catches fully-interior tiles. The heaviest real e2 views are 62–88%
interior, each interior pixel grinding the full 25–50k budget.

**Change 1 (lib.rs):** the Mariani–Silver wave/worklist machinery moved
out of `stream_tile_subdivided` into `subdivide_tile_streamed`, generic
over a compute-wave closure (uncomputed ring pixel indices → results);
the direct pathway is now a thin wrapper around it. Verified neutral for
direct: wasm-level geomean −0.1%, e2e standard corpus ±1%.

**Change 2 (perturbation.rs):** exponent-2 f64-delta tiles route
`compute_all` through the driver over `stream_perturbed_escape_f64`, so
all-max-iter rings fill their inside without computing it. **Multibrot
pf64 deliberately stays on the plain stream call:** the only real
multibrot pf64 view (e52 0611aae8 — 17% *scattered* interior, escapers
dead by ~100 iters) never fills a ring and paid +2.7% (~+2 s at e2e grid
scale on the slowest real view) of pure wave/drain-tail overhead in the
ungated build; the gate returns it to −0.0%.

No new tier-up warmup needed, with one subtlety worth recording: the wave
call site is a *new monomorphization* of the kernel (generic `dc_of`), but
`warmupDeep`'s tile renders through the subdivided path itself, so the new
instantiation is warmed automatically — e2e colds confirm (below).

Wasm-level (run.mjs, full 43-case corpus, 10 samples): pf64 geomean
**−14.0%**, time-weighted −20.3%. Interior-heavy real views:

| case | int% | delta |
|---|---|---|
| user-z47-953fa585 | 86% | **−69.3%** (688 → 211 ms) |
| user-z48-9d06c2d7 | 88% | **−63.9%** (665 → 240 ms) |
| user-z48-0a309fb2 | 68% | **−57.2%** (1196 → 512 ms) |
| user-z48-6481040a | 60% | −17.3% |
| user-z47-fb5f0315 | 62% | −4.3% (trapped *needle channel*: interior too thin for rings to land) |

Fully-interior (border_in_set) and 0%-interior cases neutral; direct
−0.1%; float-exp noise. Artifact 315.8 → 318.8 KiB (+1.0%).

Correctness: cargo test 59/59; pixel-check byte-identical on all 43
corpus cases (the ring-fill produced zero output change); enrich --check
matches all blessed hashes. No re-bless, no --allow-diff.

Holdout ship gate (seed 2026-07-08, 40/tier): pf64 geomean **−10.3%**,
direct −0.9%, no significant wrong-direction mover. Ran `--pixel-check`
despite zero accepted diffs (fill artifacts are exactly the class that
hides on shapes the corpus lacks): all 80 holdout views byte-identical.

E2E ship gate (complete builds pre=fa6d90b / post, 3 rounds): standard
grid corpus all neutral-or-better — overall geomean −0.3%, grid-z47
−1.0% (−450 ms; its grid's makespan is set by trapped-channel tiles where
fills rarely land), light/tax guards within ±1.3%, colds track warm. The
interior-heavy composition class had no e2e representative, so
grid-z48-i48000-0a309fb2 is now a committed grid-regression case:
warm **−9.7%** (17.04 → 15.38 s), cold **−11.2%** (17.25 → 15.32 s).

Size: production module wasm 317.0 → 320.0 KiB (+3.0 KiB).

Verdict: shipped. Interior-heavy deep-zoom loads drop ~10% e2e and up to
~70% per tile at wasm level, output byte-identical everywhere measured.
Not pursued: a finer MARIANI_LEAF might fill fb5f0315's thin channel, but
the direct-pathway leaf sweep showed leaf 4 misfills single-pixel escaper
specks — not worth risking output diffs for one view's remaining −few %.

Reproduce: `node src/run.mjs --variants baseline,pf64-mariani --filter
perturbation-f64`; `node src/validate.mjs --variants baseline,pf64-mariani
--pixel-check`; `node src/build-dist.mjs pre-mariani --ref fa6d90b && node
src/build-dist.mjs post-mariani && node src/run-e2e.mjs --variants
pre-mariani,post-mariani --rounds 3` (plus `--filter 0a309fb2` for the new
case).

## 2026-07-08 — NEGATIVE: iteration-skipping at real pf64 depths (BLA + multiplier interior detection); backlog #4 and #6 closed

Machine: mac arm64 (M1 Pro, 8 logical cores), Chrome for Testing 136,
macOS 14. **No production change.** Two native decomposition probes (kept as
ignored tests in mandelbrot/src/perturbation_test.rs), one flag experiment,
one readout from existing data. Baseline artifact rebuilt at HEAD (7ed51f6).

Target selection: after the 2026-07-07/08 ships, the slowest standard e2e
case by far is grid-z47-i50000 (~45 s; next-worst standard case ~2 s). Its
tiles are trapped needle channel: 62% interior pixels that never rebase (so
(dz, index) periodicity provably cannot fire) in a channel too thin for
Mariani rings, plus escapers at mean 49.7k of 50k. Every pixel grinds
~full budget at the e2 stream kernel's structural norm (~2.9 ms/Miter) —
the remaining cost IS the iteration count, so only iteration-skipping could
cut it. Both known skipping techniques were probed and both fail.

**Probe 1 — BLA (Zhuoran-style bivariate linear approximation),
`bla_probe`:** per-orbit-index affine steps dz -> A·dz + B·dc merged into
power-of-two levels, validity radius r = eps·|A| (single step, quadratic;
general-exponent analogue for e52), merge r = min(r1, (r2 − |B1|·dc_max)/
|A1|), skips aligned at index mod 2^level, exact single steps otherwise.
Native scalar exact loop vs BLA loop on the 6 heavy e2 corpus views + e52
at 100px (bench-corpus coordinates, worker-identical frame math):

| view | eps 2^-24: skipped / native speedup / diff px (max Δiter) | eps 2^-32: same |
|---|---|---|
| fb5f0315 trapped-needle i50k | 93% / 7.2x / 291 (334) | 62% / 1.18x / 27 (53) |
| 0a309fb2 cusp-channel i48k | 88% / 5.5x / 951 (21987) | 30% / 1.34x / 212 (11676) |
| f36112fd border-band i50k | 56% / 1.3x / 4305 (6448) | 27% / 1.05x / 1153 (3203) |
| d0e211ec trapped i32k | 61% / 1.4x / 2408 (1252) | 27% / 1.01x / 494 (916) |
| 953fa585 interior i25k | 18% / 1.2x / 126 (12469) | 6% / 1.04x / 12 (12469) |
| dc40277a border i16k | 84% / 3.2x / 328 (434) | 55% / 1.29x / 75 (188) |

Even at eps 2^-40 (skip rates 0.7–10%, speed ≤ 1.0x) diffs persist:
f36112fd 312 px (max Δ2821), 0a309fb2 24 px (max Δ16363). e52 is a
non-starter (reference orbit escapes at 85 iterations — nothing to compose;
1.0x at eps 2^-40 with garbage z errors). Why it fails here: at z47–59 the
deltas have only ~47 bits of smallness headroom; after the first ~40
doublings — and permanently after any rebase — pixels iterate with O(1)
deltas where the step is genuinely nonlinear, so tolerances tight enough to
respect the output bar leave almost nothing skippable, and the production
SIMD stream kernel is already ~1.7x scalar per step, which eats the entire
1.0–1.35x native-scalar win. The diffs are not ulp-level: chaos amplifies
any rounding-path change into escape-count shifts of hundreds to thousands
of iterations on boundary pixels. BLA remains a z250+ technique; that tier
(one real view) is already at 1.25 s e2e.

**Probe 2 — attracting-cycle (multiplier) interior detection,
`multiplier_interior_probe`:** on an approximate return |z − z_saved| < δ
(Brent-scheduled saves), accumulate the candidate period's multiplier
∏(2z); |m| < margin would retire the pixel as interior. Simulated on the
exact loop without changing it, so retire decisions are compared against
each pixel's true outcome. Result: unsound at useful δ and useless at safe
δ. δ=1e-6: retires 100% of interior pixels (fb5f0315 saves 81% of interior
work) but falsely retires *thousands of escapers* — including all 10000
pixels of the 0%-interior dc40277a view (chaotic orbits pass near z≈0, so a
spurious near-return plus one tiny |2z| factor mimics contraction; margin
0.9 vs 0.99 changes nothing, i.e. the products are garbage, not
near-threshold). δ=1e-9: retires ~nothing on the channel views (0/6184 on
fb5f0315 — the trapped channels are near-parabolic, |m|≈1, so true
convergence never reaches δ within budget) and *still* falsely retires 17
escapers on 0a309fb2. A rigorous ball-arithmetic version would refuse
near-parabolic cycles by construction — firing on exactly nothing here.

**Structural conclusion (the durable one):** within the project's output
bar (byte-identical, or isolated justified artifacts), the pf64 algorithmic
space is now exhausted — refill/ILP, state periodicity, Mariani fill,
general-exponent SIMD kernels, and spawn warmups have all shipped, and both
iteration-skipping families fail. grid-z47's remaining ~45 s is irreducible
exact per-pixel work. Do not re-probe BLA/multiplier variants at z47–59;
any future attack on this case requires an explicit output-policy decision
(perceptual-equivalence gate instead of byte-exactness) taken deliberately,
not as a side effect of a perf experiment.

**Backlog #4 (smooth-coloring cost) — closed, no action.** From the
2026-07-08 A/A data: syn-pf64-z100-dendrite 25.43 ms vs -nosmooth 23.24 ms
at 200px → ~2.2 ms/tile flat post-processing (~55 ns/px). That is ~9% of a
light tile and ~0.05% of the heavy tiles that set page-load times —
below the action threshold under absolute-time weighting.

**Backlog #6 (panic = "abort") — closed, no benefit, not shipped.** Built
via env passthrough (`CARGO_PROFILE_RELEASE_PANIC=abort node src/build.mjs
panic-abort`; build.mjs spreads process.env). Builds are deterministic
(no-flag rebuild is byte-identical to baseline), the flag did change the
binary — and the size delta is exactly **0 bytes** (326491 both): on
wasm32-unknown-unknown panics already lower to abort, so only the linked
runtime shim changes. Speed: 16-case `--filter syn-` run, all pathways
+0.0–0.1% geomean, time-weighted +0.3% — noise. The real wasm size lever
in this family (nightly -Zbuild-std + panic_immediate_abort) is out of
scope on the stable-toolchain policy.

Correctness: cargo test 59/59 (+2 new ignored probes); no wasm change
anywhere, so no pixel-check/holdout/e2e applicable.

Reproduce: `cargo test --release bla_probe -- --ignored --nocapture` and
`cargo test --release multiplier_interior_probe -- --ignored --nocapture`
(probes committed in mandelbrot/src/perturbation_test.rs);
`CARGO_PROFILE_RELEASE_PANIC=abort node src/build.mjs panic-abort && node
src/run.mjs --variants baseline,panic-abort --filter syn-`.

## 2026-07-09 — SHIPPED: per-orbit-index Horner coefficient table + fused-chain general step (e52 e2e −73.3%)

Machine: mac arm64 (M1 Pro, 8 logical cores), Chrome for Testing 136,
macOS 14. Code change only (mandelbrot/src/perturbation.rs); no flag,
config, or client JS changes. Pre-change ref: d85d0cb.

Session directive: "try ideas implemented in performant Mandelbrot set
projects which we haven't tried." Survey outcome: the canon is nearly
exhausted here — perturbation+rebasing, Mariani–Silver, periodicity,
cardioid/bulb, SIMD kernels, warmups all shipped; BLA/SA and multiplier
interior detection settled negative at real pf64 depths; rescaled-epoch
loops traffic-gated (no z400+ views); XaoS-style pixel reuse violates the
output bar. Two untried ideas remained: conjugation-symmetry mirroring
(structural negative, see next entry) and this one — precomputing the
reference-orbit-derived Horner terms of the general-exponent (multibrot)
delta step once per orbit instead of once per pixel-step, the standard
practice in KF/Imagina-class renderers. Target: the e52 view
(user-z48-0611aae8), still the slowest real view in the export (~74 s
e2e) after the general-exponent stream kernel ship.

**Change 1 — coefficient table:** `ReferenceOrbit` gains `coeff_table`:
for exponent != 2, the Horner terms `C(e,k)·Z_n^(e-k)` depend only on the
orbit index n, so they are built once per orbit (`compute_coeff_table`)
with the exact operation sequence the in-loop code used — consuming them
is bit-identical. `pair_delta_step_table` replaces the per-step serial
`z_power` complex-mul recurrence + coefficient scaling with two v128
loads + two shuffles per term. Capped at 512Ki entries / 8 MiB
(`COEFF_TABLE_MAX_ENTRIES`); over-cap orbits fall back to the on-the-fly
loop. e52 real table: 85-entry orbit × 51 terms ≈ 69 KB. Alone: e52
−33.5% wasm-level (74.5 → 49.5 ms/Miter).

**Change 2 — fused-chain step (the bigger half):** the Horner sum is a
serial mul→add dependency chain (51 dependent steps per pixel-step for
e52), and the stream kernel ran each chain's Horner loop to completion
before the next chain's — latency-bound, not throughput-bound.
`fused_general_table_step` advances all 4 chains' Horner recurrences in
one interleaved loop over terms (per-lane op order unchanged →
bit-identical), giving the pipeline 4 independent chains. On top of the
table: another −60.4% (49.5 → 19.5 ms/Miter). The unfused pair kernel
still serves `border_in_set` early-exit probes.

Wasm-level (run.mjs, full 43-case corpus, 10 samples, baseline vs
coeff-fused, baseline built from clean tree @d85d0cb):

| case | delta |
|---|---|
| user-z48-0611aae8 (e52, i45999) | **−73.7%** (2475 → 651 ms @64px; 74.5 → 20.0 ms/Miter; cold −73.9%) |
| user-z48-58cd3904 (e4 in-set) / syn-pf64-z100-multibrot3 | +1.3% / +0.7% at n=15 (not significant; ~3 ms absolute, accepted) |
| direct / pf64 / float-exp geomean | +0.0% / −5.8% (all from e52) / +0.3% |

Correctness: cargo test 59/59; pixel-check byte-identical on all 43
corpus cases; enrich --check matches all blessed hashes. Zero output
change — no re-bless, no --allow-diff.

Holdout ship gate (seed 2026-07-09, 40/tier): direct +0.4%, pf64 −1.3%,
time-weighted −0.7%; one real mover, a multibrot holdout view
(hold-z48-2e40c56e) at **−52.0%**. The n=3 pass flagged several sub-10 ms
views at +6–8%; the full re-run at --samples 10 dissolved all of them
(two flipped sign) — the validator's noise-floor note strikes again.

E2E ship gate (complete builds pre=d85d0cb / post, 3 rounds standard +
2 rounds multibrot 800x600):
- Standard grid corpus: all eight cases within ±2.9%, overall geomean
  −0.5%; colds track warm; no warmup tax anywhere.
- grid-z48-e52-0611aae8: **73977 → 19758 ms (−73.3%, cold −73.3%)**.
  No new warmup needed: the fused step lives inside the kernel
  `warmupGeneral` already renders through, so tier-up covers it — the
  identical cold deltas confirm.

Size: bench artifact 318.8 → 323.3 KiB (+1.4%); production module wasm
320.0 → 324.6 KiB (+4.6 KiB).

Verdict: shipped. The slowest real view in the export drops 133 s → 74 s
→ **19.8 s** across three days of experiments; all other traffic
unaffected. Mechanism note that survives: when a SIMD kernel's per-step
work contains a long *serial* recurrence, chain-interleaving it is worth
more than removing ops (−60% vs −33% here) — check latency-boundedness
before micro-optimizing op counts.

Reproduce: `node src/run.mjs --variants baseline,coeff-fused --filter
user-z48-0611aae8 --budget-ms 30000`; `node src/validate.mjs --variants
baseline,coeff-fused --samples 10`; `node src/build-dist.mjs pre-coeff
--ref d85d0cb && node src/build-dist.mjs post-coeff && node
src/run-e2e.mjs --variants pre-coeff,post-coeff` plus `--corpus
corpus/grid-multibrot.json --viewport 800x600 --rounds 2 --warmup 0`.

## 2026-07-09 — NEGATIVE (structural, no benchmark): conjugation-symmetry tile mirroring

Settled by arithmetic, not measurement — recording it so nobody probes it
again. The classic fractint "symmetry" trick (tiles below the real axis
are exact vertical mirrors of tiles above it; escape counts are exactly
conjugation-symmetric, and IEEE negation is exact, so mirrored output
would be byte-identical) cannot apply to this client's tile pyramid:

1. **The axis never lands on a tile or pixel boundary.** The tile→complex
   mapping is `(v / 2^(tz-2)) · (200/128) − 4` scaled by `2^-zoomOffset`
   from the view origin (lib.rs `render_tile_precise` docs,
   perturbation.rs `tile_coordinate_offset`). With `origin_im = 0` the
   axis sits at fractional tile coordinate `0.64·2^tz`; the factor
   200/128 = 25/16 puts a 25 in the denominator, so `16·2^tz/25` is never
   an integer or half-integer — no whole-tile mirror pairs exist at any
   zoom, and within a tile the axis is never at a pixel-symmetric offset.
   Pixel rows below the axis are near-mirrors offset by an arbitrary
   sub-pixel amount → not byte-exact → fails the output bar.
2. **The traffic isn't there anyway.** Mirroring needs the axis *in the
   visible grid*. The heavy deep views sit near but not on the axis at
   scales where "near" is astronomically far: grid-z47-i50000 has
   im ≈ 4.4e-3 against a ~4.4e-14 tile span (~10^11 tiles from the axis);
   grid-z48-i48000 similar. Only shallow on-axis views (home view, whole
   needle/cusp) could ever pair tiles, and those are millisecond grids.

Consequence: exact-mirror reuse would require re-anchoring the tile grid
to the axis (a client architecture change that breaks for arbitrary
origins) to save time on views that cost almost nothing. Do not revisit
within the current tile addressing scheme.

## 2026-07-09 — Focus shift (user directive): direct (plain-f64) tier; backlog re-ranked

No production change — skill/docs update plus a structural finding read out
of existing data (no new benchmark).

User directive: prioritize f64 views. Encoded in the skill as a standing
focus: pick direct-tier targets first, deep tiers become regression guards.
Grounding from the 2026-07-08 ingest probe: the direct tier is ~91% of
deduped export views (16,644 of 18,370), and after the 2026-07-07/09
deep-zoom ships the un-mined headroom is concentrated there. The deep-tier
settled verdicts (pf64 byte-exact space exhausted, iteration-skipping
negative, z400+ traffic-gated) are unchanged and stay closed.

**Structural finding (the new backlog #1):** user-z30-f8a50601 — the
slowest direct corpus case (2.9 s at its 100px override, ~11.6 s/tile at
production 200px) — is an e6 multibrot at 11.8 ms/Miter vs the ~0.75
direct escaper norm. Attribution is code inspection, not conjecture:
exponent ≠ 2 direct tiles still run the fully scalar
`calculate_escape_iterations_general` (lib.rs) — `z.powu(e) + c` with a
`z.norm()` sqrt every iteration, scalar Brent periodicity, no
pairing/stream kernel, no Mariani fill — i.e. none of the machinery the
quadratic direct path gained since 2026-07-02. Same signature that flagged
the e52 pf64 view; the ms/Miter column earns its keep again.

Re-ranked backlog (details in the skill): #1 direct multibrot
modernization (sqrt drop + general stream kernel + Mariani; warmup caveat:
`warmupGeneral` renders a pf64-depth tile, which does not tier a
direct-tier kernel instantiation), #2 heavy-direct e2e coverage
(user-z28-543f9cfa i50000 border ≈ 9 s grid and the z30 e6 multibrot
≈ 75 s grid are absent from every e2e corpus), #3 pool-cap re-audit
(~5.7% on throughput-bound grids, motivation since mitigated by spawn
warmups), #4 trapped/border direct throughput (likely irreducible, per the
iteration-skipping verdict), #5 z0 wave/gather micro. Deep items parked
under "deprioritized" with their existing gates.

## 2026-07-10 — SHIPPED: direct-tier multibrot modernization (sqrt drop + general stream kernel + Mariani–Silver)

Backlog item #1 under the 2026-07-09 direct-tier focus directive. Exponent
!= 2 direct tiles previously ran the fully scalar
`calculate_escape_iterations_general` — `z.powu(e) + c` with a `z.norm()`
(hypot) call every iteration, no SIMD, no stream kernel, no Mariani fill.

**Change 1 — sqrt drop (scalar loop):** compare `z.norm_sqr()` against
ESCAPE_RADIUS² (9.0, exactly representable) instead of `z.norm()` (hypot)
against 3.0. Alone: −27.8% on user-z30-f8a50601, byte-identical on all 43
corpus cases (the hypot↔norm_sqr comparison never flips on real data).

**Change 2 — general stream kernel (lib.rs `stream_escape_general`):** the
lane-refilling stream structure of `stream_escape_quadratic` with the step
`z = z.powu(e) + c`, where the power replicates num-complex 0.3.1's
square-and-multiply sequence exactly (same multiply operand order per lane
→ bit-identical to the scalar loop). The powu chain is a serial recurrence
(e6 = 3 dependent complex multiplies per step), so `fused_powu_lanes`
advances all chains through each multiply together — the same
latency-hiding structure as the perturbation fused general step. Chain
sweep: 4 chains best (6: +14.9%, 8: +30.3% on the e6 view — bookkeeping
overhead and small Mariani waves punish wider kernels). No closed-form
interior test exists for e != 2, so points stream unfiltered.

**Change 3 — Mariani–Silver for general exponents:** `stream_tile_subdivided`
takes the exponent and dispatches per wave (branch is per-wave, not
per-step, so the quadratic path is untouched — measured flat). The
ring-fill maximum-principle argument holds for every multibrot degree; same
assumption rect_in_set makes at tile level for all exponents.

Wasm-level (run.mjs, full 43-case corpus, 10 samples, baseline @633ad35):
- user-z30-f8a50601 (e6, i25600, 92% interior — slowest direct corpus
  case): **2931 → 151 ms (−94.9%)**; ms/Miter 11.8 → 0.60, from 16x the
  direct escaper norm to on it.
- syn-direct-z5-multibrot3: −94.0%.
- Everything else flat: direct geomean −31.5% (all from the two multibrot
  cases), pf64 +0.0%, float-exp −0.2%; quadratic direct cases within noise.

Correctness: cargo test 59/59 (scalar loop still the native arbiter).
Pixel-check: 42/43 byte-identical; user-z30-f8a50601 differs on 16/10000
pixels — verified individually: every one an isolated escaper speck
(baseline colored, 6–8 of 8 neighbors interior-black) on a sub-pixel
exterior channel, now ring-filled as interior. Same artifact class the
2026-07-07 quadratic Mariani ship accepted deliberately and that tile-level
rect_in_set produces resolution-dependently. Kernel-vs-scalar bit-exactness
verified separately: a MARIANI_LEAF=100000 diagnostic build (fill disabled,
every pixel through the kernel) is byte-identical to baseline on the case.
valuesHash re-blessed 6f67e811 → 693532ad with this justification (probe
composition ticks: interior 0.916 → 0.9167).

Holdout ship gate (seed 2026-07-10, 40/tier): direct geomean **−23.3%**
(four fresh multibrot views −83..−94%), pf64 −0.4%, time-weighted −21.9%;
positive movers all sub-10 ms n=3 noise-floor class. --pixel-check: 79/80
identical; hold-z6-ee5b9472 (e3) differs on exactly 1/10000 pixels —
verified: isolated escaper speck, 8/8 neighbors interior. Total accepted
artifact rate: 17 pixels across 123 validated views, all multibrot
interior-region specks.

Warmup (client): the direct general kernel is a separate wasm function from
both the quadratic kernel (init warmup) and the deep general perturbation
kernel (warmupGeneral renders an effective-z50 e52 tile), so direct
multibrot first tiles would run Liftoff for their full duration. New
`warmupGeneralDirect` (worker.js): 2 renders of a 128px e6 tile just past
the degree-6 cusp (0.5975, 0) at z10 — probed ~82% escapers, escMean 27,
~360k kernel-iterations per render (the shipped pf64-general warmup
succeeded on ~150k). The pool picks general vs general-direct warmup by
initialZoom against DEEP_ZOOM_THRESHOLD (exclusive, like deep/float-exp);
exponent-2 loads pay nothing.

E2E ship gate (complete builds pre=633ad35 / post):
- Standard grid corpus (2 rounds, warmup 0): all nine cases within ±5.6%
  at n=2, overall geomean −2.0%; colds track warm (single-sample ±8%
  swings on untouched exponent-2 views only).
- grid-multibrot corpus (800x600, 2 rounds, warmup 0):
  - grid-z30-e6-f8a50601 (NEW committed case, heaviest real direct view in
    the export): **34539 → 4351 ms (−87.4%), cold 35821 → 4323 ms
    (−87.9%)** — cold tracks warm, so warmupGeneralDirect covers tier-up
    per the standing SIMD-warmup rule.
  - grid-z48-e52-0611aae8: +0.3% (cold −0.6%) — deep multibrot untouched.

Size: bench artifact 323.3 → 324.2 KiB (+0.3%); production module wasm
324.6 → 328.2 KiB (+3.6 KiB).

Verdict: shipped. The slowest real direct view drops ~8x end to end
(~11.6 s/tile → ~1.4 s/tile at production tile size), closing the last
structural ms/Miter outlier in the direct tier; all exponent-2 and deep
traffic unaffected. Backlog effects: item #1 done; item #2 partially done
(grid-z30-e6 committed to grid-multibrot.json; the z28 border-band direct
case remains uncommitted); item #4's "no byte-exact lever" verdict now
extends to multibrot escaper bands (same structural norm).

Reproduce: `node src/run.mjs --variants baseline,genstream --filter
user-z30-f8a50601`; `node src/validate.mjs --variants baseline,genstream
--pixel-check`; `node src/build-dist.mjs pre-genstream --ref 633ad35 &&
node src/build-dist.mjs post-genstream && node src/run-e2e.mjs --variants
pre-genstream,post-genstream --rounds 2 --warmup 0` plus `--corpus
corpus/grid-multibrot.json --viewport 800x600 --rounds 2 --warmup 0`.

## 2026-07-10 — SETTLED: pool-cap re-audit (7 vs 8 workers) — cap stays; grid-z28 heavy-direct coverage committed

Backlog items #1 (remaining half) and #2 under the direct-tier focus.
Machine: 8-logical-core mac (as all prior entries), AC power.

**Coverage:** grid-z28-i50000-543f9cfa added to grid-regression.json — the
export's heaviest real quadratic direct view (177M probe iters, 77%
near-max escapers, escaper mean 41k/50k border band), the direct-tier
analogue of grid-z47. Measures ~11.0 s per grid pass on the production
build (the "~9 s" backlog estimate was extrapolated from the 64px probe).
Adds ~11 s per round per variant to a full-corpus e2e run; --filter past
it during iteration, same as grid-z47.

**Pool-cap re-audit:** dists pool7 (HEAD = production, cores−1) vs pool8
(cores), built from the same tree path so the wasm is byte-identical and
the bundles differ in exactly one expression (`Math.max(1,t-1)` →
`Math.max(1,t)`). Build gotcha worth keeping: a dist built via
`--ref` goes through a temp git worktree and the worktree *path* leaks
into the wasm (+34 bytes, different contenthash) — for a client-JS-only
A/B, build both variants from the same tree so the wasm hash matches.

run-e2e, full grid-regression corpus (now 10 cases), 5 rounds, warmup 0,
viewport 1600x900 (results/2026-07-10T13-34-13-272Z-e2e-pool7_pool8.json),
pool8 vs pool7:

| case | pool7 median | pool8 delta (warm) | cold |
|---|---|---|---|
| grid-z36-i51200 | 965 ms | −0.7% | −5.3% |
| grid-z46-i6400 | 856 ms | +0.9% | +0.2% |
| grid-z20-i1600 | 681 ms | −0.4% | −1.6% |
| grid-z48-i20000 | 2063 ms | −2.5% | −1.3% |
| grid-z47-i50000 | 50495 ms | **−3.1%*** | −3.5% |
| grid-z48-i48000 | 17324 ms | −1.8% | −0.5% |
| grid-z28-i50000 (new) | 11027 ms | −2.6% | −0.1% |
| grid-z259-i1600 | 1371 ms | −1.7% | +1.1% |
| grid-z48-i800 | 899 ms | +1.0% | −0.6% |
| grid-z85-i200 | 501 ms | +1.2% | −0.8% |
| overall geomean | | −1.0% | |

Findings:
- **The 2026-07-04 contention verdict is overturned.** Then, the 8th
  worker made z36-i51200 *worse* (+24.1%) because 8 workers grinding
  Liftoff code starved TurboFan's background compile threads. With the
  spawn warmups tiering the kernels before real tiles arrive, 8 workers
  is now −0.7% warm / −5.3% cold on that same case. The cap's
  contention-mitigation role is gone.
- **The cap's true latency cost is ~2–3% on throughput-bound heavy
  grids** (z47 −3.1%*, ~1.6 s of 50 s; z28 −2.6%, ~285 ms of 11 s;
  z48-i48k −1.8%; z48-i20k −2.5%), noise (±1.2%) on sub-second cases,
  −1.0% overall. The old "~5.7% on mid-weight grids" figure came from a
  confounded complete-build comparison (reverted-vs-old also carried
  wasm differences); the isolated cost is roughly half that even on the
  heaviest case. The 8th logical core buying only ~3% (not 14%) is
  consistent with makespan being critical-path-bound on the longest
  tiles plus the main thread needing cycles for compositing/callbacks.

Verdict: **cap stays; no production change.** The cap is a deliberate
UX decision (32a1c7d — leave a logical core free so the rest of the
system stays responsive) whose commit claimed "negligible cost to render
latency"; that claim now has numbers and holds (~1.6 s on a 50 s worst
case, ~1% typical). Removing it is a UX-vs-latency call for the user,
not a benchmark question — the benchmark side is answered and settled.
Both dist artifacts kept (bench/artifacts/pool7, pool8).

Reproduce: edit renderPoolSize() in client/js/MandelbrotMap.ts
(cores−1 → cores), `node src/build-dist.mjs pool8`, revert, `node
src/build-dist.mjs pool7`, `node src/run-e2e.mjs --variants pool7,pool8
--rounds 5 --warmup 0`.

## 2026-07-10 — SHIPPED: deferred escape detection in the quadratic stream kernel (+ chains 6 / stride 32 re-sweep)

Backlog item #1 under the direct-tier focus — the class previously framed
"only per-step micro-headroom; don't burn sessions without a genuinely new
mechanism." The mechanism found: the per-step loop carried ~6 of ~13 vector
ops per chain purely for exact escape detection (norm add, lt, alive and,
two freeze bitselects, masked iter sub). Deferring all of it to the stride
boundary leaves the bare z²+c recurrence (7 ops); escaped lanes free-run
past the radius between boundaries (growth past R=3 is monotonic, and
inf/NaN blow-ups fail the boundary `f64x2_lt` the same way), and the exact
escape iteration + frozen z are recovered by replaying at most one stride
of scalar steps from the previous boundary's checkpoint with the kernel's
exact IEEE op order — byte-exact by construction. Every iteration is still
computed: this is check amortization, not iteration-skipping; the settled
iteration-skipping verdicts stand untouched.

Re-sweep under the lighter step (the 2026-07-09 Horner-entry lesson applied:
reduced per-step register pressure moves the ILP optimum): chains 4→6 gave
another −10.5% on the heavies (8 sits between — the old "6/8 spill" verdict
flipped); stride 16→32 another −13%; stride 64 is past the knee
(low-iteration escapers pay free-run waste + replay: syn-z10-seahorse +33%).
Shipped as `QUADRATIC_STREAM_CHAINS = 6`, `QUADRATIC_STREAM_STRIDE = 32`;
the general kernel keeps `STREAM_CHAINS = 4` / `STREAM_STRIDE = 16` (its
fused-powu step is register-hungrier; its measured optima are unchanged).

Wasm-level (run.mjs, full 43-case corpus, 10 samples, baseline @17b1c59):
- user-z28-543f9cfa (the export's heaviest real quadratic direct view, the
  target): **1339 → 726 ms (−45.8%)**; ms/Miter 0.77 → 0.42 — a new
  structural norm for the direct escaper tier.
- Every heavy direct escaper view −44..−46% (user-z14 ×2, z20, z37, z38,
  z44); syn-z30-seahorse −32.4%.
- direct geomean **−24.3%**; pf64 +0.6% and float-exp +0.2% (untouched
  code; noise). Size: bench artifact 324.2 → 324.5 KiB.
- Accepted tax, stated explicitly: light tiles pay the boundary/replay
  overhead — syn-z3-home +13.6% (+0.13 ms), syn-z10-seahorse +13.7%
  (+1.0 ms), user-z2 +9.0% (+0.25 ms). Millisecond-scale against ~600 ms
  saved per heavy tile-set; confirmed invisible at e2e (below).

Correctness: cargo test 59/59 (the SIMD kernel is cfg(wasm32), so the real
gates are:) pixel-check all 43 cases byte-identical vs baseline; enrich
--check all blessed hashes match (no re-bless needed). Holdout (seed
2026-07-10, 40/tier): heavy fresh movers −40..−43%, time-weighted −1.8%;
direct geomean +0.7% — the fresh sample is dominated by sub-2 ms views each
paying ≤ +0.5 ms absolute; judged acceptable under absolute-time weighting.

E2E ship gate (complete builds pre=17b1c59 / post=this change,
grid-regression 10 cases, 3 rounds, warmup 0, 1600x900):
- grid-z28-i50000: **11143 → 6238 ms (−44.0%, cold −44.7%)**
- grid-z36-i51200 −15.6% (cold −19.2%); grid-z46-i6400 −14.1%;
  grid-z20-i1600 −6.9% — the light-tile tax never shows at page-load level.
- Deep tiers + tax guards all within ±0.5% (z47 +0.4%, z48-i48k +0.2%,
  z48-i20k +0.5%, z259 +0.2%, z48-i800 +0.1%, z85-i200 +0.2%).
- Overall geomean **−9.1%**; colds track warm everywhere — the kernel is
  the same wasm function the existing spawn warmup already renders through,
  so the standing SIMD-warmup rule is satisfied with no new warmup.
- Production module wasm 325.5 → 325.8 KiB (+0.3 KiB).

Verdict: shipped. The z28 class's "irreducible" framing was about iteration
counts and remains true; the per-step *op count* still had a ~45% seam.
Mechanism notes that survive: (1) exact-detection machinery inside a SIMD
escape loop can be amortized to any stride whose replay stays cheap — the
free-run is safe because escape-radius growth is monotone and NaN fails lt;
(2) after any step-cost change, re-sweep chains AND stride — both optima
moved (4→6, 16→32) and the stride move alone was worth −13% on the heavies;
(3) the tax lands on low-escape-count escapers (replay + free-run are a
fixed cost per escaper, large relative to short orbits) — watch syn-z10-
seahorse-class cases when touching stride.

Follow-up (new backlog item): the general (multibrot) stream kernel still
runs per-step escape machinery (~25% of its step at e6, more at e3); the
same deferral applies, with the scalar powu loop as the replay. Bounded
upside: a fraction of the e6 view's ~150 ms wasm-level / 4.35 s e2e.

Reproduce: `node src/run.mjs --variants baseline,deferfinal`; sweep
artifacts defer/defer6/defer8/defer6s32/defer6s64; `node src/validate.mjs
--variants baseline,deferfinal`; `node src/build-dist.mjs pre-defer --ref
17b1c59 && node src/build-dist.mjs post-defer && node src/run-e2e.mjs
--variants pre-defer,post-defer --rounds 3 --warmup 0`.

## 2026-07-10 — SHIPPED: deferred escape detection in the general (multibrot) stream kernel (+ chains 6 / stride 32 re-sweep)

Direct-tier backlog item #1: the follow-up from the quadratic deferral ship,
same mechanism applied to `stream_escape_general`. The per-step loop carried
a norm/lt/alive-and plus two freeze bitselects and a masked iter sub around
the fused powu step; all of it now defers to the `STREAM_STRIDE` boundary,
leaving the bare fused powu + c. Free-run safety generalizes to every
exponent d >= 2 (the client clamps exponent to >= 2): once |z| >= R = 3 and
|z| >= |c| — both invariant from the first boundary crossing — |z^d + c| >=
|z|^d − |z| >= 2|z|, so growth past the radius is monotone, and inf/NaN
blow-ups fail the boundary lt as before. The replay is the scalar
`z = z.powu(exponent) + c` loop: `fused_powu_lanes` replicates num-complex's
square-and-multiply order, so replayed steps are bit-identical to the lane
arithmetic and results are byte-exact by construction.

Re-sweep (the standing rule paid again — both optima moved):
- chains 4 → 6: e6 heavy view another −17.0%, e3 another −9.6% (8 sits
  between at −11.5%). The old "general kernel's fused powu step is
  register-hungrier and peaks at 4" verdict flipped: the binding register
  pressure was the per-step escape machinery, not the powu itself.
- stride 16 → 32: e6 another −5.0%, e3 −3.7%. Stride 64 is past the knee
  (e6 only −2% more, e3 flips to +0.8%). Shipped `STREAM_CHAINS = 6`,
  `STREAM_STRIDE = 32` — now equal to the quadratic kernel's constants,
  kept as separate consts since they are independently swept optima.

Wasm-level (run.mjs, full 43-case corpus, 10 samples, baseline @397e111):
- user-z30-f8a50601 (e6 multibrot, the export's heaviest real direct view
  post-modernization): **152.6 → 97.6 ms (−36.0%)**.
- syn-direct-z5-multibrot3 (e3): 4.02 → 3.22 ms (−19.9%).
- direct geomean −4.5% (all of it from the two multibrot cases; quadratic
  cases untouched — QUADRATIC_* constants unchanged); pf64 +0.6% and
  float-exp −0.2% (untouched code; the two flagged light pf64 cases washed
  out to −1.9%/−1.5% at --samples 15). Size: bench artifact 324.5 →
  325.6 KiB.

Accepted tax, stated explicitly: fast-escaping high-exponent views pay
doubled lane-occupancy waste per escaper (stride 16 → 32) plus the scalar
powu replay, and both costs scale with exponent (~2·log2(e) muls per step).
The holdout surfaced the class: hold-z20-1e197d5a (exponent 50, i200,
escapes fast) +12.7% = +0.7 ms at 100px tiles (confirmed at --samples 15).
At stride 16 that tax vanishes (−1.9%) but the e6 heavy loses ~5 ms/tile —
absolute-time weighting keeps stride 32: the tax class is structurally
millisecond-scale (views full of fast escapers are cheap by construction),
the win class is the seconds-scale multibrot heavies.

Correctness: cargo test 59/59; pixel-check all 43 cases byte-identical vs
baseline; enrich --check all blessed hashes match (no re-bless).

Holdout (seed 2026-07-10, 40/tier; float-exp tier empty as always):
direct geomean −1.6%, pf64 −0.1%, time-weighted −0.0%. Real movers, both
re-confirmed at --samples 15: hold-z25-22bbd802 (e3) −37.3%; hold-z20 e50
+12.7% (the accepted tax above). Everything else noise.

E2E ship gate (complete builds pre=397e111 / post=this change, 3 rounds,
warmup 0, 1600x900):
- grid-multibrot.json: **grid-z30-e6-f8a50601 5792 → 3911 ms (−32.5%,
  cold −32.6%)** — colds track warm; the kernel is the same wasm function
  the existing `warmupGeneralDirect` spawn warmup renders through, so no
  new warmup needed. grid-z48-e52 (pf64 general kernel, untouched) +0.3%.
- grid-regression.json (all 10 cases): everything within ±2.6%, overall
  geomean 0.1%; the z36 +2.6% warm is untouched quadratic traffic with its
  cold at −3.4% — round-to-round jitter, not a regression.
- Production module wasm 325.8 → 326.9 KiB (+1.1 KiB).

Verdict: shipped. With this, both direct-tier stream kernels run bare
recurrences between stride boundaries; the general kernel's remaining
per-step cost is the powu chain itself, which is the mathematically
required work per iteration. Mechanism notes that survive: (1) the deferral
mechanism transfers across step functions — the free-run argument only
needs monotone growth past the radius, which holds for every multibrot
degree; (2) a "register-hungry step" verdict about chain count can be
stale the moment the step sheds ops — the escape machinery, not the powu,
was what capped the general kernel at 4 chains; (3) the deferral tax scales
with exponent (replay step cost) and inversely with escape time (per-escaper
fixed cost), so its worst case is a fast-escaping high-exponent view — a
structurally light class, but watch it in holdouts when touching stride.

Reproduce: `node src/run.mjs --variants baseline,gendeferfinal`; sweep
artifacts gendefer/gendefer6/gendefer8/gendefer6s32/gendefer6s64;
`node src/validate.mjs --variants baseline,gendeferfinal`;
`node src/build-dist.mjs pre-gendefer --ref 397e111 && node
src/build-dist.mjs post-gendefer && node src/run-e2e.mjs --variants
pre-gendefer,post-gendefer --rounds 3 --warmup 0` (and the same with
`--corpus corpus/grid-multibrot.json`).

## 2026-07-10 — SHIPPED: initial tile batch dispatches at pool-ready + 100 ms instead of waiting out the 350 ms debounce

Machine: Rosss-MacBook-Pro.local darwin/arm64 Apple M1 Pro, Chrome 136.
Client-JS change only (MandelbrotLayer.ts, MandelbrotMap.ts); wasm untouched
and byte-identical, so pixel-check/enrich/holdout do not apply — run-e2e on
complete builds is the whole gate.

First audit of the fixed per-load floor (new territory under the direct-tier
focus: it taxes 100% of loads, and the 91%-of-traffic direct tier is mostly
light views that are all floor). Decomposition probe: on desktop, every view
with iterations > 500 routes tiles through a 350 ms trailing debounce
(MandelbrotLayer.debounceTileGeneration); the initial burst arrives in one
tick, so the whole grid idles until t≈375 ms while the pool is spawned and
warmed by ~140 ms. Measured by flipping one view across the i≤500
immediate-path boundary (same compute): z20 load 239 ms immediate vs 569 ms
debounced — ~330 ms of pure latency on essentially every real shared-link
load (export views run i800–51200).

The fix took three iterations — the intermediate failures are the durable
lesson:
1. Flush at t≈0 (setTimeout 0): light views −31..−52%, but grid-z28
   +8.0% warm / +15.8% cold *. Tile-completion curves showed first tiles
   per worker at 1.6–2.2x normal: the debounce had been accidentally
   serving as a TurboFan tier-up shadow. The spawn warmups only *trigger*
   tiering; dispatching before the compile lands runs each worker's
   in-flight stream-kernel call (one call per wave) at Liftoff speed.
2. Flush at pool-ready (~140 ms, new MandelbrotMap.poolSpawned promise):
   z28 flipped to −5.8% in an isolated probe but stayed bimodal across
   rounds (5279 vs 6710 ms samples, 2 of 5 curve-probe passes bad) — with
   all 7 workers dispatching real tiles immediately, Liftoff execution
   occupies every core and starves the compile threads, so whether the
   compile wins is a coin flip.
3. Flush at pool-ready + TIER_UP_GRACE_MS = 100 of idle: the compile gets
   a quiet machine; 7/7 curve-probe passes clean (first tiles ~965–1235 ms,
   tight), and z28 becomes a small outright win.

E2E ship gate (complete builds pre=bb5e75e / post=this change, 3 rounds,
warmup 0, 1600x900), grid-regression all 10 cases:
- grid-z20-i1600 615 → 378 ms (−38.6%, cold −35.4%); grid-z46-i6400
  −33.9%; grid-z36-i51200 −30.0%; grid-z48-i800 −18.3%; grid-z259 −11.4%;
  grid-z48-i20000 −7.9% — all *.
- grid-z28-i50000 5586 → 5415 ms (−3.0%*, cold −3.4%, MAD ±25 — no
  bimodality); grid-z47 −0.2%, grid-z48-i48000 −0.9%, grid-z85-i200 −3.4%
  (all n.s. guards).
- Overall geomean −16.0%. grid-multibrot: z30-e6 −5.0%*, z48-e52 −0.8%.
- Wasm size unchanged (byte-identical module).

Interaction behavior is untouched: the flush consumes a once-per-layer flag
on the first debounced batch (which is always a full-view burst — the
debounced path only activates at i>500, reachable from an i≤500 start only
via a settings refresh), and pan/zoom flurries plus the existing drag-flush
keep the 350 ms debounce.

Mechanism notes that survive: (1) the per-load floor decomposes as ~140 ms
pool spawn+warmup, ~235 ms of pure debounce idle, and the debounce idle was
also hiding TurboFan compile latency — any future change to warmups, pool
size, or dispatch timing must re-check the z28-class first-tile curves for
Liftoff staggering (probe pattern: first-8 tile completion times, bad passes
show 1.6–2.4x stagger); (2) "budget consumed" ≠ "tiered" — spawn warmups
guarantee the trigger, not the swap, and the swap needs idle CPU headroom;
(3) an isolated single-case e2e probe can miss an intermittent regression —
the bimodality only showed up across repeated passes (re-run suspicious
heavy-case results with a multi-pass curve probe, not one more 3-round run).

Reproduce: node src/build-dist.mjs pre-flush --ref bb5e75e && node
src/build-dist.mjs post-flush3 && node src/run-e2e.mjs --variants
pre-flush,post-flush3 --rounds 3 --warmup 0 (and the same with --corpus
corpus/grid-multibrot.json).

## 2026-07-10 — SHIPPED: single-pool startup (URL config parsed before the pool spawns)

Machine: Rosss-MacBook-Pro.local darwin/arm64 Apple M1 Pro, Chrome 136.
Client-JS change only (MandelbrotMap.ts); wasm untouched and byte-identical
(326.9 KiB both sides), so pixel-check/enrich/holdout do not apply — run-e2e
on complete builds is the whole gate. Continuation of the per-load-floor
audit the flush ship opened.

Decomposition probe (temporary [probe] console timestamps on a built dist,
grid-z20 URL): on every shared-link load, initializeMap spawned the pool
*before* parsing the URL, so the whole startup ran twice — pool #1 spawns
against the default view (t≈46→103 ms; no conditional warmups because
this.config isn't set yet), setView(default z3, i=200 ≤ 500) dispatches a
burst of throwaway default-view tiles through the immediate path onto that
pool, then setConfigFromUrl → refresh() → createPool #2, whose
`terminate(true)` *waits for pool #1's in-flight spawns to finish* before
the second 7-worker spawn+warmup cycle even starts (ready ≈ 151 ms). Net:
two full spawn cycles serialized plus wasted default-view tiles, and the
initial-batch flush waited on pool #2 (~251 ms dispatch).

Fix (initializeMap reorder): set config from the URL first (setConfigFromUrl
no longer calls refresh(); it runs before the controls exist, whose
constructor does the auto-adjust UI sync), then spawn the one pool — which
now picks its conditional warmups from the real view depth/exponent — then
add the layer and set the view once via goToCoordinates(config), so the
first and only tile batch is the target view. refresh() keeps its
createPool for genuine setting changes. Probe after: single 7/7 spawn ready
≈ 90 ms, dispatch ≈ 190 ms (−60 ms), no throwaway tiles.

Standing-rule check (dispatch timing changed → re-check z28-class first-tile
curves for Liftoff staggering): 6/6 passes clean, first-8 tiles 906–1073 ms
tight, no 1.6–2.4x stagger; last tile 5.31–5.47 s, tracking the shipped
numbers.

E2E ship gate (complete builds pre=97180e8 / post=this change, 3 rounds,
warmup 0, 1600x900), grid-regression all 10 cases:
- grid-z20-i1600 380 → 353 ms (−7.1%*, cold −7.9%); grid-z85-i200 −7.0%*;
  grid-z36-i51200 −7.0%* (cold −9.7%); grid-z46-i6400 −6.0%* (cold −10.0%);
  grid-z48-i800 −3.5%*; grid-z259 −2.9% — the floor cut shows on every
  light/mid view, colds track or beat warm.
- Heavies + guards flat: grid-z28 −1.0%, grid-z47 +0.1%, grid-z48-i48k
  +0.1%, grid-z48-i20k −1.6%. Overall geomean **−3.6%**.
- grid-multibrot: z30-e6 −0.9% warm, **cold −4.3%** (the general-direct
  warmup now rides the first and only pool); z48-e52 −0.3%.
- Smoke (post build): bare-origin load, interactive zoom, and a
  palette-param share URL all render; input fields sync (the auto-adjust
  UI sync moved from setConfigFromUrl to the controls constructor).

Two harness lessons, recorded so they aren't relearned:
- **Never use puppeteer request interception around this client.** The
  decomposition probe's interception intermittently stalled one worker's
  spawn forever (6/7 workers, poolSpawned unresolved, flush degraded to
  the 350 ms debounce) — reproduced in 5/7 passes, vanished without
  interception. run-e2e already knew: its off-localhost blocking uses
  --host-resolver-rules for exactly this reason. Probes must copy that.
- A "detached Frame" crash mid-run-e2e (z47 cold, pre variant) was a
  one-off harness flake; full re-run was clean. Re-run before diagnosing.

Mechanism note that survives: the per-load floor now decomposes as
~45 ms bundle+init, ~45–55 ms single pool spawn+warmup, 100 ms tier-up
grace, then dispatch (~190 ms total on this machine). The remaining
floor levers are the grace itself (load-bearing per the flush ship) and
spawn cost (wasm compile is already process-cached across workers).

Reproduce: node src/build-dist.mjs pre-onepool --ref 97180e8 && node
src/build-dist.mjs post-onepool && node src/run-e2e.mjs --variants
pre-onepool,post-onepool --rounds 3 --warmup 0 (and the same with
--corpus corpus/grid-multibrot.json).

## 2026-07-10 — POLICY (user decision): anchor-relative output-tolerance gate, opt-in; byte-exact stays the default

Machine: Rosss-MacBook-Pro.local darwin/arm64 Apple M1 Pro, Chrome 136.
Harness + policy change only; no production code touched.

Context: with both direct-tier kernels at bare recurrences, the remaining
compute lever the byte-exact bar blocks is the float-rounding class (FMA,
reassociation). The user weighed relaxing byte-exactness against the risk
of functional regressions and of slow drift (N "imperceptible" ships
compounding), and approved this design:

- **Byte-exact remains the default gate.** Nothing changes for ordinary
  experiments.
- **Opt-in tolerance gate, always anchor-relative.** A candidate's output
  is compared against a PINNED ANCHOR build — never against the
  candidate's predecessor — so accepted deviation can never exceed the one
  fixed budget no matter how many tolerance ships land. A candidate that
  would exceed it fails loudly and forces an explicit re-anchor decision
  (LOG entry + re-pin), turning "the drift budget is spent" into a user
  choice instead of a silent ratchet.
- The anchor is pinned in committed bench/anchor.json:
  variant "anchor", sha 3517e5678f5ec9238c970ef714f67d730af7d044
  (2026-07-10, current production output). Artifacts are gitignored, so
  the runners verify the local anchor artifact's meta sha against the pin
  and refuse a stale one; regenerate with
  `node src/build.mjs anchor --ref <sha>` (build.mjs gained --ref for
  this — temp-worktree build like build-dist).
- The diff runs on smoothed escape VALUES (get_mandelbrot_tile_precise
  include_values; Infinity = interior), not RGBA, so palette settings can
  neither mask nor fake an output change. Committed budgets: max |Δ| ≤ 1.0
  smoothed iteration on escapers, ≤ 0.1% of pixels differing, largest
  4-connected diff blob ≤ 2 px, zero escaper↔interior flips (a flip's
  delta is unbounded by construction, so fill-class changes always
  escalate — the multiplier-interior failure mode is contiguous regions,
  which the blob bound also catches).
- Tooling: `node src/pixel-check.mjs --b <variant> --tolerance` (fixed
  corpus) and `node src/validate.mjs --variants a,b --pixel-check
  --tolerance` (fresh holdout; the anchor being a *build* means reference
  values for never-seen views are generated on demand, so drift is
  bounded off-corpus too). New page primitive window.getValues; shared
  gate logic in src/tolerance.mjs.

Validation of the gate itself:
- A/A: anchor vs itself and anchor vs baseline@397e111 (two shipped
  changes apart, byte-identical era) — all 43 corpus cases identical,
  exit 0.
- Escalation, fixed corpus: a 633ad35 build (pre direct-multibrot
  modernization, the re-blessed 16-px speck diff) vs anchor —
  user-z30-f8a50601 flagged OVER BUDGET (16 flips, 0.160% > 0.1%, blob
  3 px > 2), exit 1.
- Escalation, holdout: same variant caught the *other* known historical
  artifact (hold-z6-ee5b9472, exactly 1 flip px, matching the
  modernization ship's holdout note), exit 1.

Consequences: ffast-math-class experiments (RUSTFLAGS reassociation,
wasm-opt --fast-math) are now runnable through a defined gate instead of
being auto-rejected at pixel-check; flip-class diffs (Mariani-speck-like)
still require explicit user acceptance via re-anchor. enrich --check
re-blessing stays as-is for accepted ships. Moving the anchor is a
deliberate, logged user decision — never an experiment side effect.

## 2026-07-10 — Backlog #1: FMA/rounding-class calibration — flag space is EMPTY; gate calibrated with a synthetic probe (nothing ships)

Machine: Rosss-MacBook-Pro.local darwin/arm64 Apple M1 Pro, Chrome 136.
Anchor: 3517e56 (as pinned). Baseline artifact rebuilt from clean HEAD
(c288faa). Probe code reverted after the experiment; production untouched.

### 1. The flag-only rounding class does not exist on this toolchain (settled)

- `wasm-opt --fast-math` (binaryen 112) on top of the production flags:
  **byte-identical binary** — verified both via build.mjs and by running
  wasm-opt by hand on the pre-wasm-opt binary, in both argument orders
  (`-O3 --fast-math` and `--fast-math -O3`). LLVM at opt-level 3 already
  canonicalizes every pattern binaryen's fastMath rules can touch.
- `--rustflags "-C target-feature=+simd128 -C llvm-args=-enable-unsafe-fp-math"`:
  **byte-identical** too. LLVM IR reassociation is gated on per-instruction
  fast-math flags that stable rustc never emits (nightly `fadd_fast`
  intrinsics are out of scope on the stable-toolchain policy), and the wasm
  target has no FMA instruction for codegen-level contraction to target
  (relaxed-SIMD stays blocked by the Safari 16.4 floor).
- Consequence: backlog outcome (a) ("passes + wins → clean ship lane") is
  unreachable via flags. The only remaining routes to rounding-class wins
  are a relaxed-SIMD dual-build (price only if a real win is demonstrated)
  or algorithmic imports from the renderer survey (backlog #2).

### 2. Tolerance tooling verified on both paths — no issues found

The tolerance option was flagged as new/possibly buggy; none surfaced:
- Fixed corpus, A/A (byte-identical variant vs anchor): all 43 cases
  "identical to anchor", exit 0.
- Fixed corpus, real diffs (probe below): 9/43 OVER BUDGET with correct
  per-axis attribution, exit 1. (An early "exit 0" reading was a shell
  artifact — `$?` after a pipe reports tail's status, not node's.)
- Holdout path `validate.mjs --pixel-check --tolerance --per-tier 6`:
  on-demand anchor reference generation for never-seen views works;
  stratified sample drew 6 direct + 6 pf64 (float-exp tier empty as
  expected); 1/12 OVER BUDGET, exit 1.

### 3. Budget calibration with a genuine rounding-class change

Variant `fmaprobe` (experiment-only, reverted): real-part update
`zr²−zi²` → `(zr+zi)(zr−zi)` — the same ±1-ulp perturbation class as FMA
contraction — applied consistently at all four quadratic direct-tier
sites (scalar, pair kernel, quad kernel, stream kernel + its scalar
replay). Deep tiers and the general (multibrot) kernel untouched, and
their outputs came back byte-identical — clean isolation control.

Fixed-corpus gate: 9/43 over budget. Two distinct failure classes:

- **Boundary re-roll (dominant, exactly as the backlog predicted):**
  chaos re-rolls long-orbit boundary pixels rather than shifting them.
  user-z28-543f9cfa (i50000 border band): 56.1% px differ, 7,059 flips,
  blob 2,033 px, max |Δ| 12,182 iterations. user-z14/z20 views: 4.3–5.4%
  px, 17–108 flips, max |Δ| ~26k. syn-direct-z30-seahorse: 23.6% px,
  210 flips. These fail every axis; the flips and |Δ| axes trigger first
  and hardest.
- **Distributional drift (new datum):** user-z44-b1cf403c: 53.4% of px
  differ but max |Δ| 0.106, ZERO flips, blob 10,634 px — ubiquitous
  sub-visual drift that PASSES the per-pixel |Δ| budget and fails only
  the fraction/blob axes (which were designed for specks). Holdout
  hold-z45-31ff9669 is the same class plus 415 flips at |Δ| ≤ 97.9.
  Any future "statistical equivalence" tier must be designed to accept
  exactly the z44 signature while still rejecting the re-roll class —
  that distinction (zero flips + tiny |Δ| vs re-rolled counts) is the
  concrete shape of that policy decision.
- Light/short-orbit views (syn-z3-home, user-z38): 4–6 px at |Δ| ≈ 0.001
  — within budget, so the gate is not trigger-happy on trivial diffs.

### 4. Rounding freedom would buy nothing on this transform anyway

run.mjs, direct filter, 16 cases: the difference-of-squares form is
**+39% per iteration** on the stream-kernel heavies (ms/Miter 0.400 →
0.556 uniformly; z37/z38 with identical/1-px output are +39.0%, so it is
pure per-step cost, not workload change from flips). Direct geomean
+20.9%; multibrot/general-kernel cases 0.0% (control). Wasm-level op
counts are identical (−6 mul / +6 add overall) — V8/M1 punishes the
changed dependency structure; mechanism not chased further since the
transform is a loss regardless. Size +0.0%.

### Verdict

Backlog item #1 resolved as an informative (b): no flag-level candidate
exists to ship; the tolerance gate is validated end-to-end on both the
fixed-corpus and holdout paths; and the committed budgets demonstrably
reject genuine rounding-class changes — dominated by the zero-flips and
|Δ| ≤ 1 axes on boundary re-rolls, with the fraction/blob axes binding
only on the z44-style distributional class. The data a statistical-tier
policy discussion needs is in §3. Hardware-FMA (relaxed-SIMD dual-build)
remains blocked/unpriced; rounding-class hopes now ride on backlog #2
(renderer survey). Artifacts kept: fastmath, unsafefp, preopt, fmaprobe.

## 2026-07-10 — Backlog #1: Renderer survey — 7 projects read; no importable byte-exact idea for the direct tier; field's exact toolkit is a subset of ours

Machine: n/a (reading, no benchmark). Clones made OUTSIDE the repo
(session scratchpad, deleted with it); licenses verified on arrival;
no code copied or translated from any GPL/AGPL source — findings below
are technique names + our own analysis (this entry is the design
note / provenance record the backlog required).

Projects read: XaoS (GPL-2), Fractint lineage via iterated-dynamics
(GPL-3), Kalles Fraktaler 2+ (AGPL-3 in the mathr lineage — note the
backlog said GPL-3), Fraktaler-3 (AGPL-3), mandelbrot-perturbator
(AGPL-3), rust-fractal-core (GPL-3), Fractalshades (MIT — the one
copyable-with-attribution source).

### Ranked idea list (deliverable), mapped against settled verdicts

1. REJECTED (class): boundary tracing / edge following
   (iterated-dynamics libid/engine/BoundaryTrace.cpp; XaoS
   src/engine/btrace.cpp, edge*.cpp). Fills a region once its
   same-iteration-count outline closes. Count-fill on escapers is
   incompatible with smooth-coloring float values (our default output),
   and XaoS's own algorithms.md concedes it misses small connected
   lakes ("many claim that it does not introduce any errors, but this
   is not true"). Flip/blob-class under our tolerance budgets —
   escalation-only. This closes the backlog's "beats ring-fill on
   border-heavy tiles" hope: on border-heavy escaper bands (z28-class)
   no fill method applies at all (the cost is escapers, bands are thin,
   smoothed values vary per pixel); on interior regions our
   Mariani/rect_in_set already covers the same ground in the same
   acceptance class.
2. REJECTED (class): solid guessing / tesseral / half-res guessing
   (iterated-dynamics SolidGuess.cpp, tesseral.cpp; XaoS interlaced
   guessing; KF "guessing"). Same flip/blob class, looser error
   control; XaoS's doc explicitly accepts visible-error risk. The
   2026-07-10 calibration already demonstrated the gate escalates this
   class.
3. REJECTED (settled 2026-07-08): SOI / series approximation
   (iterated-dynamics SynchronousOrbit.cpp, AlmondBread lineage —
   Newton-polynomial interpolation of whole rectangles from key
   orbits; rust-fractal-core probe-based SA; KF SA + NanoMB).
   Count-changing iteration skipping — the BLA settled negative's
   acceptance argument applies verbatim (skip-worthy tolerances
   re-roll boundary counts).
4. REJECTED (settled 2026-07-08): derivative/multiplier interior
   detection (Fractalshades mandelbrot_M2.py dzndz attractivity stop +
   Newton interior via mathr's interior-coordinates method; MIT, so
   copyable — but the technique itself is our settled
   multiplier-interior negative: false-retires escapers loose, never
   fires near-parabolic tight).
5. CONFIRMED (ours, independently): XaoS's Mandelbrot loop unrolls
   blocks of 8 iterations with one bailout test, saving state and
   re-running the last block exactly on escape — the same design as
   our 2026-07-10 deferred-escape ship (we run stride 32, SIMD,
   lane-refilled, with cardioid/bulb + exact Brent on top; Fractint's
   periodicity is tolerance-based `g_close_enough`, weaker than our
   exact compare). Nobody surveyed has a byte-exact escaper lever we
   lack; our direct kernels are at or past the field's frontier.
6. NOT FOUND anywhere: higher-period (3+) closed-form interior
   membership tests — every surveyed renderer stops at cardioid +
   period-2 bulb like us or uses the settled multiplier method.
   Correctly so: Brent already resolves settled interior cycles
   cheaply, Mariani fills interior regions, and the expensive interior
   pixels are near-parabolic where algebraic tests straddle anyway.
   No absolute time available — not backlogged.
7. DEEP TIER (status unchanged, provenance noted): Fraktaler-3's
   rescaled-f64 epoch loop (AGPL — reimplement from note if ever
   unlocked), BLA (settled), reference reuse / period-locked reference
   iterations (our orbits cost ~18 ms — no), Zhuoran rebasing (pf64
   already rebases), KF glitch machinery (perturbation-correctness,
   N/A). All stay traffic-gated at z400+ / closed.
8. OUT OF SCOPE (product, not wasm): XaoS priority-ordered dynamic
   resolution / progressive refinement — tile-scheduling UX idea, not
   a tile-compute change. Parked here for the record only.

### Consequence

Combined with the same-day calibration entry (±1-ulp arithmetic change
re-rolls z28-class boundary bands, 7k flips), the import lanes are now
both closed: no byte-exact idea exists in the field that we lack, and
no rounding-class idea can pass the tolerance gate on the views where
time lives. Remaining routes to direct-tier wins are decisions, not
experiments: (a) a statistical-equivalence output tier (user policy;
required data is in the calibration entry §3), (b) relaxed-SIMD
hardware FMA (Safari-floor/dual-build decision — wasm-level win priced
in the next entry), (c) new traffic data. No tolerance-gate tooling
was needed for the survey itself; the gate's next real exercise is the
FMA pricing run below.

## 2026-07-10 — Relaxed-SIMD hardware FMA priced: −30%/iter on the direct heavies, grid-z28 e2e −27.5% — real, large, and blocked on two user decisions (nothing ships)

Machine: Rosss-MacBook-Pro.local darwin/arm64 Apple M1 Pro, Chrome 136.
Probe code and config edits reverted after measurement; production
untouched. Artifacts kept: fmaprice (wasm-level), fma-pre/fma-post
(dists). This resolves the backlog's "relaxed-SIMD dual-build — price
only if a real win is demonstrated" contingency: the win is demonstrated.

Feasibility unblocked on the stable-toolchain policy: the wasm relaxed
intrinsics are stable Rust since 1.82 (`f64x2_relaxed_madd`/`_nmadd`
verified in the 1.86 sysroot), so this is NOT nightly-gated. Chrome
lowers them to hardware FMA (FMLA/FMLS on ARM64); the blocker is only
the browser floor (relaxed-simd: Chrome 114+/Firefox 125+, **no Safari
support**) plus the output policy.

Setup: quadratic stream kernel step only —
`zr' = madd(zr, zr, nmadd(zi, zi, cr))`, `zi' = madd(2·zr, zi, ci)`
(7 ops → 4, critical path 3 → 2). Scalar replay left in exact non-FMA
order, so recovered escape steps are approximate — fine for a timing
datum, never for production. Build: `--rustflags "-C
target-feature=+simd128,+relaxed-simd"` + wasm-opt
`--enable-relaxed-simd`; 18 relaxed-FMA instructions confirmed in the
binary. Deep tiers and the general kernel untouched (their outputs came
back byte-identical — isolation control).

Wasm-level (run.mjs, direct filter, 16 cases, n=10): every
stream-kernel-dominated heavy lands at −29..−30% with ms/Miter
uniformly 0.40 → 0.28 — user-z28-543f9cfa 684 → 479 ms,
z37 −29.9%, z38 −29.6%, z44 −29.2%, z20 −29.6%, both z14 views
−29%. Direct geomean −17.7%; time-weighted −28.0%. Controls: z30-e6
multibrot +0.4% (general kernel untouched), interior-only views ~+1%
(never in the escape loop). Size −0.0%.

E2E (run-e2e, grid-z28-i50000-543f9cfa, real dists, n=5): 5365 →
3888 ms median, **−27.5% warm, −28.4% cold** (5504 → 3939 ms) — the
kernel win survives bundle/spawn/tier-up intact; Liftoff executes
relaxed SIMD fine and the existing quadratic warmup covers tier-up.
For the temporary dist build, .cargo/config.toml and the Cargo.toml
wasm-opt line carried the relaxed flags (reverted; a real ship would
need the dual-build plumbing instead).

Tolerance gate (first real rounding-class exercise; the new option ran
clean on both invocations — no tooling issues): 9/43 OVER BUDGET,
exit 1, exactly the calibration's predicted classes. z28 is a boundary
re-roll (56.8% px, 7,141 flips, blob 1,401 px, max |Δ| 12,206); z44 is
the distributional class (62.3% px, max |Δ| 0.104, ZERO flips, blob
17,287 px — fails only fraction/blob); z37/z38 pass within budget
(3 px, |Δ| ≤ 0.002). All pf64/float-exp cases identical to anchor.
Escalated, not accepted: FMA cannot pass the current gate on the views
where its time lives.

### Verdict — the decision datum the backlog asked for

Hardware FMA is the single largest direct-tier lever measured since
the deferral ship (−1.5 s per z28 grid load), it is free in size, and
it is implementable on stable Rust today. It stays unshipped because
of exactly two user-level decisions, now priced:
1. **Output policy**: the diff is chaos re-roll on long-orbit boundary
   views — no budget tweak covers it; it needs either a deliberate
   re-anchor or the statistical-equivalence tier sketched in the
   calibration entry (§3). Note z28's re-roll is *statistically* the
   same picture (band structure preserved, counts re-rolled within the
   band) — the same tier that would accept z44 could plausibly be
   designed to accept it, but that design is the user's call.
2. **Browser floor**: no Safari support at any version → shipping
   means a dual-build (relaxed + simd128 fallback) with runtime
   feature detection, i.e. ~2x wasm artifacts in the service worker
   and a selection shim. That cost was previously "unpriced"; the
   payoff side is now −27.5% e2e on the heaviest real direct view and
   −28% time-weighted across the direct corpus.
If both decisions ever land, the ship path is: FMA-ize the scalar
replay consistently (software fma in replay is fine — it runs ≤ stride
steps per escaper... measure it), re-sweep chains/stride (the step got
cheaper again — the deferral entry's rule), holdout + re-bless, e2e
with cold passes, dual-build plumbing. Until then: parked, priced.

## 2026-07-10 — SHIPPED: relaxed-SIMD hardware FMA dual-build (grid-z28 e2e −44.0%) + the statistical-equivalence output tier that gates it

Machine: Rosss-MacBook-Pro.local darwin/arm64 Apple M1 Pro, Chrome 136.
Both blocking user decisions from the pricing entry landed today: (1) build
a statistical-equivalence output tier for the rounding class, and (2) accept
the dual-build shipping cost. This entry ships both. Anchor unchanged
(3517e56); byte-exact remains the default gate for everything else.

### 1. Statistical-equivalence tier (harness; opt-in via --statistical)

`node src/pixel-check.mjs --b <v> --statistical` (fixed corpus) and
`node src/validate.mjs --variants a,b --pixel-check --statistical`
(holdout). Anchor-relative like --tolerance — never candidate-vs-
predecessor, so no drift ratchet. For changes claimed AND LOG-justified as
float-rounding-class only; a failure is an escalation exactly like the
strict gate. Axes (budgets committed in anchor.json `statisticalBudgets`,
semantics in src/tolerance.mjs), calibrated on the kept fmaprice/fmaprobe
artifacts (accept side) and speck-test@633ad35 + synthetic mutations
(reject side):

- flip direction balance |ΔftI−ftE| ≤ max(4, 3√flips): re-rolls are
  symmetric coin flips (z28: 3602/3539 of 7,141), structural fills are
  one-directional (speck-test 16/0 → rejected at 16 > 12).
- delta sign balance ≤ max(16, 4√n) over common escapers: real FMA drift is
  sign-symmetric (worst z28 imbalance 162/499 allowed); uniform shifts,
  scales, and band shifts are 100% one-signed — this axis alone kills the
  shift+2/scale1.01 mutations that hide from KS/quantiles on 40k-iteration
  tiles.
- largest 4-connected FLIP blob ≤ 24 px (FMA max 15; fills are hundreds).
- calm violations ≤ max(8, 0.05%): a flip or |Δ|>1 where the anchor's 3×3
  neighborhood has ≥6 finite values spanning <1.0 iteration. FMA scores 0
  everywhere; interior-embedded pixels are exempt (legitimately chaotic —
  an early roughness-only definition wrongly flagged them).
- escaper-distribution stability: central quantiles p25/p50/p75 rel drift
  ≤1.5%, tile KS ≤0.01, per-16×16-block KS ≤0.25 (band structure),
  interior fraction Δ ≤0.5% global / ≤15% per block. Skipped under 100
  escapers per tile / 64 per block.

Two design bugs found and fixed during validation, both worth remembering:
(a) two-sample KS must consume tied values on BOTH sides before measuring —
nosmooth tiles have integer values with huge tie groups, and the naive walk
scores identical arrays at tieGroup/n (a byte-identical pf64 case failed at
KS 0.012); (b) tail quantiles (p5/p95) are rank-fragile under legitimate
re-roll membership churn — a holdout z7 view (2,419 escapers) moved its p95
by 5.02% from a net 7-escaper tail change while KS read 0.0045, so the
quantile axis is central-only and tail integrity rides KS + sign + flips.

Tier validation: A/A (baseline@c288faa vs anchor) 43/43 identical, exit 0.
fmaprice + fmaprobe: all 43 within budget (the z28 re-roll and z44
distributional signatures both accepted, per the decision). speck-test:
rejected on flip imbalance, exit 1. All 30 synthetic mutations
(shift±2/scale1.01/blobfill24/bandshift2% across 6 representative cases)
rejected, most on several independent axes. Offline cross-check script and
captured buffers in the session scratchpad; the numbers above are the
committed record.

### 2. The kernel change (mandelbrot/src/lib.rs)

Quadratic stream kernel step under `#[cfg(target_feature = "relaxed-simd")]`:
`zr' = relaxed_madd(zr, zr, relaxed_nmadd(zi, zi, cr))`,
`zi' = relaxed_madd(zr+zr, zi, ci)` — 7 ops → 4, critical path 3 → 2. The
not-relaxed branch is the exact step, unchanged. Pair/quad kernels and
rect_in_set stay exact in BOTH builds (fills must stay byte-exact —
FMA there would be flip-class).

**Replay lesson (the pricing entry's "software fma is fine — measure it"
resolved: it is NOT fine):** f64::mul_add lowers to a libm call on wasm32
and cost +139..+223% on low-escape-count views (seahorse class, z2/z3 —
replay is a fixed per-escaper cost). Fix: replay THROUGH the same relaxed
SIMD instructions with the value in lane 0. That is faster than the exact
replay ever was AND makes replay-vs-vector consistency exact by
construction on every engine, fused or not (mul_add only matched "where
relaxed madd is fused"). The former disasters became wins (syn-z10
−11.7%, z3-home −9.8% at 6/32). Watch the loop-exit case: extract lanes
AFTER the loop so a full-stride replay returns the post-step boundary z.

Re-sweep (the deferral rule held again): 4/6/8/10 chains × stride
16/32/64. The FMA step's shorter critical path moved the optimum from 6/32
to **8/64** (chains 8: −12.2..−13.0% over 6; stride 64: another
−9.8..−13.1%; chains 10: +10% — 8 chains × 4 v128 state vectors exactly
fills the 32-register file). Stride-64 tax lands on low-escape-count views
(syn-z10-seahorse +23% vs c8s32 = +1.6 ms on a 7 ms view; net vs baseline
+7.7%) — accepted on absolute-time grounds. The constants are cfg-gated:
the simd128 fallback keeps its measured 6/32. Stride/chains never affect
output (the replay recovers exact escape steps from any checkpoint on the
same trajectory) — confirmed: z28's diff-vs-anchor stats are bit-stable
across 6/32, 8/64, and both replay forms.

### 3. Gates (all green)

- cargo test 59/59 (kernel change is wasm-only; native untouched).
- Fallback build (default flags, current source) **byte-identical to the
  anchor on all 43 cases** — the Safari lane is provably unchanged, so the
  committed enrich hashes and the anchor stay pinned to the byte-exact
  lane and NO re-bless is needed. (Convention going forward: blessed
  hashes track the fallback lane; the relaxed lane is judged by the
  statistical tier.)
- Fixed corpus statistical gate: 43/43 within budget.
- Holdout statistical gate (seed 2026-07-10, 40 direct + 40 pf64): 80/80
  within budget (after the tail-quantile fix above; the escalation that
  prompted it was investigated to root cause first, not budget-tweaked
  away).
- Holdout timing: direct geomean −5.1%, pf64 +0.2% (control), heavies
  −38..−42%; the tax class shows as predicted (two fast-escaping views
  +25% = +0.4–0.5 ms each).

### 4. Wasm-level result (run.mjs, full corpus, n=10, final 8/64 build)

Direct geomean **−25.8%**; every stream-kernel-dominated heavy −44..−46.5%
(user-z28 684 → 366 ms, ms/Miter 0.40 → 0.21; z37 −45.3%, z38 −45.0%,
z44 −43.8%, z20 −46.1%, both z14 views −44%). pf64 −0.1%, float-exp +0.3%
(untouched, as designed). Overall geomean −10.5%; time-weighted −8.8%;
user-frequency-weighted −20.8%. Size +0.1%. Accepted regressions:
syn-z10-seahorse +7.7% (+0.6 ms), z11 +3.4% (+0.02 ms, n.s.).

### 5. Dual build (client) + e2e verdict

- `client/build-relaxed-wasm.js` builds `mandelbrot/pkg-relaxed`
  (wasm-pack --release, RUSTFLAGS +simd128,+relaxed-simd) before webpack;
  WasmPackPlugin builds `pkg` (fallback) exactly as before. Cargo.toml's
  wasm-opt metadata gained --enable-relaxed-simd — verified byte-neutral
  on the fallback binary. bench PRODUCTION_DEFAULTS synced (no-flag build
  = fallback lane).
- worker.js picks the pkg via WebAssembly.validate on wasm-feature-detect's
  relaxed-simd probe module; the two pkgs are separate lazy chunks, so each
  visitor downloads one (~327 KiB either way; relaxed 335,227 B vs fallback
  334,735 B raw). The service worker precaches both (dist total 2.51 MiB)
  for offline; that background fetch is the priced ~2x-artifacts cost.
- webpack gotcha: the worker config's `.wasm` asset rule excluded only
  `pkg/`, so pkg-relaxed's wasm was emitted as a file asset (import returns
  a URL, breaks at runtime) — exclude is now `pkg(-relaxed)?/`.
- Both runtime branches verified rendering on the real dist (fallback
  branch forced by negating the detection in a patched dist copy — Chrome
  136's V8 no longer has a disable flag for shipped relaxed-simd; the
  fallback fetches the simd128 chunk and renders, the default fetches the
  relaxed chunk).
- **E2E (run-e2e, fma-pre2@HEAD vs fma-post2, n=5):**
  grid-z28-i50000 **5336 → 2987 ms, −44.0% warm, −44.0% cold** (the
  priced estimate was −27.5% before the 8/64 re-sweep). z36-i51200 −14.7%
  (cold −19.8%), z46-i6400 −13.8%, z20-i1600 −3.7%. Deep guards flat:
  z47 +1.0% (n.s.), z48-i48000 −0.1%, z48-i20000 −0.3%, z259 +0.7%,
  z48-i800 +0.7%, z85 −0.8%. **Overall e2e geomean −8.7%.** Cold tracks
  warm everywhere — the existing quadratic spawn warmup tiers the relaxed
  kernel, and feature detection adds nothing measurable.

### Reproduce

    node src/build.mjs baseline                      # fallback lane
    node src/build.mjs fma-ship --rustflags "-C target-feature=+simd128,+relaxed-simd"
    node src/run.mjs --variants baseline,fma-ship
    node src/pixel-check.mjs --b fma-ship --statistical
    node src/validate.mjs --variants baseline,fma-ship --pixel-check --statistical
    node src/build-dist.mjs pre --ref <pre-sha> && node src/build-dist.mjs post
    node src/run-e2e.mjs --variants pre,post

Backlog consequences: "residual z28-class throughput" is resolved — the
parked FMA lever shipped; the per-step op space on BOTH direct kernels is
again the bare recurrence, now at hardware-FMA cost. The general
(multibrot) kernel still runs the exact powu chain in both lanes — a
relaxed-FMA complex-multiply for it is the natural next candidate in the
sanctioned rounding lane, gated the same way (its heaviest real view is
z30-e6 at ~3.9 s e2e). Safari stays on the byte-exact lane until
relaxed-simd exists there at all.

## 2026-07-10 — SHIPPED: general (multibrot) kernel relaxed-FMA + fused `+c` powu step (grid-z30-e6 e2e −16.0%)

Machine: M1 MacBook (AC power). Backlog #1 after the quadratic FMA ship: the
same rounding-lane treatment for `stream_escape_general`, riding the existing
dual build and statistical gate. Relaxed lane only; the simd128 fallback keeps
the exact powu chain and is byte-identical to the anchor.

### The change (mandelbrot/src/lib.rs, all under `target_feature = "relaxed-simd"`)

1. `complex_mul_lanes` gains a relaxed branch: each component's second
   multiply fuses into the combining add/sub (`nmadd(a_im, b_im,
   mul(a_re, b_re))` / `madd(a_im, b_re, mul(a_re, b_im))`) — 6 ops → 4 per
   complex multiply. **Measured alone: only −6.3% on the e6 heavy.** The powu
   chain is a serial dependency chain per step (the 2026-07-09 lesson holds:
   latency-bound, not op-bound), so shaving parallel ops barely moves it.
2. The win came from shortening the chain: `fused_powu_add_c_lanes` folds the
   escape step's `+ c` into the powu chain's **final** complex multiply via
   `complex_mul_add_lanes` (`a*b + addend`, both cross terms and the addend
   fused — replaces final-multiply-then-add, one less serial step). Final-op
   identification: the last op is the `trailing_zeros`-th squaring when the
   exponent is a power of two, else the `exp == 1` accumulator multiply (the
   final `exp` is odd, so that multiply always runs last). **Fusion doubled
   the win to −18.5%.**
3. Escape replay runs through `fused_powu_add_c_lanes::<1>` with the value in
   lane 0 — the same instruction sequence as the vector step, per the
   quadratic ship's replay rule (never `f64::mul_add` on wasm32).

Re-sweep (chains 4/6/8 × stride 32/64/128 on the e6 heavy): **6 chains / 
stride 64**, cfg-gated to the relaxed lane (fallback keeps 6/32). Unlike the
quadratic kernel, 6 chains stays optimal — powu's per-chain temporaries make
8 spill (+9%) and 4 starve (+44%). Stride 64 beats 32 (75.3 vs 77.8 ms);
128 buys only another −1% and doubles the free-run/replay tax on
fast-escaping views — declined.

### Gates (all green)

- cargo test 59/59 (change is wasm-cfg-only).
- Fallback lane (no-flag build of the edited tree vs clean tree): **43/43
  byte-identical** — Safari lane provably unchanged, anchor and blessed
  hashes stay pinned, no re-bless.
- Fixed corpus statistical gate vs anchor: 43/43 within budget. The
  general-kernel diffs are tiny (e6: 20 px, 0 flips; multibrot3: 27 px,
  flip blob 1); the large z28/z44 signatures in the report are the
  already-shipped quadratic FMA vs the exact anchor, unchanged.
- Holdout (seed 2026-07-10, 40 direct + 40 pf64, --pixel-check
  --statistical): **80/80 within budget.** Timing overall +0.2% (the sample
  is quadratic-dominated; that kernel is untouched). Movers confirmed at
  --samples 10: hold-z20-1e197d5a (exponent 50, i200) **+29.3% = +1.7 ms**
  — the documented fast-escaping high-exponent stride-tax class (free-run +
  replay are fixed per-escaper costs; stride 64 doubles the free-run
  waste), accepted on absolute-time grounds like the quadratic ship's
  seahorse tax; hold-z48-c728a5ef pf64 +28.1% = +0.2 ms on a 0.7 ms view
  (pf64 code and output untouched — sub-ms layout noise class).

### Results

Wasm-level (run.mjs full corpus, n=10, genfma-final vs fma-base = relaxed
lane @ HEAD): **e6 view 92.7 → 75.3 ms (−18.8%, ms/Miter 0.372 → 0.302)**;
direct geomean −2.1%; pf64 +0.3%, float-exp +0.2% (controls); overall −0.6%.
syn-direct-z5-multibrot3 +0.7% n.s. (3.2 ms, Mariani-filled light view —
the e3 chain is only 2 multiplies, and the view is stride-tax-exposed).
Size 326.1 → 327.6 KiB (+0.5%).

E2E (run-e2e, genfma-pre@a280634 vs genfma-post, n=5):
- grid-multibrot corpus: **grid-z30-e6 3386 → 2845 ms (−16.0% warm, −18.2%
  cold — the existing warmupGeneralDirect tiers the new kernel)**;
  grid-z48-e52 −0.1% (pf64 general kernel untouched, control flat).
- grid-regression corpus: overall geomean −0.2%, every case within noise
  (z28 −1.0%, z47 +0.4%, z48-i48000 −0.0%, z259 +1.3%, z85 −2.1%).
- Fast-lane wasm 327.4 → 328.9 KiB (+1.5 KiB); fallback lane byte-identical.

### Reproduce

    node src/build.mjs fma-base --ref <pre-sha> --rustflags "-C target-feature=+simd128,+relaxed-simd"
    node src/build.mjs genfma-final --rustflags "-C target-feature=+simd128,+relaxed-simd"
    node src/run.mjs --variants fma-base,genfma-final
    node src/pixel-check.mjs --b genfma-final --statistical
    node src/validate.mjs --variants fma-base,genfma-final --pixel-check --statistical
    node src/build-dist.mjs genfma-pre --ref <pre-sha> && node src/build-dist.mjs genfma-post
    node src/run-e2e.mjs --variants genfma-pre,genfma-post --corpus corpus/grid-multibrot.json
    node src/run-e2e.mjs --variants genfma-pre,genfma-post

Backlog consequences: backlog #1 (general-kernel relaxed-FMA) is shipped;
both direct-tier kernels now run hardware-FMA bare recurrences in the fast
lane. Mechanism notes that survive: (a) FMA on a serial complex-multiply
chain buys little — the lever is removing a serial step (fold the recurrence
add into the chain's final multiply); (b) the general kernel's chains
optimum did NOT move under FMA (6, both lanes) — powu register pressure,
not step latency, binds it; only the stride moved (64, relaxed lane).
Remaining rounding-lane candidates in the direct tier: none — the per-step
op space on both kernels is now the fused bare recurrence. Next absolute-time
targets stay as ranked (z0 whole-set micro is the only open direct item).

## 2026-07-10 — Deploy fix: wasm-opt feature flags for modern-rustc default features (bulk-memory, nontrapping-fptoint)

Not a perf experiment; recorded here because it moves the production wasm-opt
flag list and the fallback lane's byte anchor.

The Coolify deploy of fdf9220 failed in `npm run build` (relaxed artifact,
then the fallback would hit it too): the Dockerfile installs latest stable
rustc (1.97.0 on the server; local is 1.86.0), and since rustc 1.87 the
wasm32-unknown-unknown default target features include bulk-memory and
nontrapping-fptoint. The module therefore contains `memory.copy` etc., and an
explicit wasm-opt flag list overrides binaryen's feature-section detection,
so wasm-opt rejected its own input: `[wasm-validator error] Bulk memory
operations require bulk memory`. Reproduced in the same Docker build locally;
does not reproduce on rustc 1.86 (no bulk-memory ops emitted).

Fix: Cargo.toml release wasm-opt list gains `--enable-bulk-memory
--enable-nontrapping-float-to-int` (both below the Safari 16.4 floor —
Safari 15+). Measured on local 1.86 artifacts, old vs new flags, same input:

- `--enable-nontrapping-float-to-int`: byte-neutral, both lanes.
- `--enable-bulk-memory`: NOT byte-neutral — binaryen -O3 may now emit bulk
  ops; +3 B on both lanes (fallback 341835→341838, relaxed 343859→343862).
  The rewrite is in integer/memory helper code — semantics-preserving, no
  float-rounding change — so kernel output is unaffected; but byte-diff
  comparisons against pre-flag anchors will show a codegen delta. Fallback
  lane "byte-identical" claims from entries above are relative to the old
  flag list.

Also fixed in the same pass: the Dockerfile never copied `.cargo/config.toml`
into the build context, so server fallback builds compiled WITHOUT +simd128
(the relaxed artifact was unaffected — build-relaxed-wasm.js passes RUSTFLAGS
explicitly). `COPY .cargo ./.cargo` added; the deployed fallback artifact now
actually carries the simd128 win measured 2026-07-02. Note the server's
rustc (latest stable) still differs from the locally benchmarked 1.86, so
deployed bytes are not the benchmarked bytes; pinning via rust-toolchain.toml
was considered and skipped to keep the track-stable policy.

## 2026-07-15 — Direct/perturbation cutoff moved from a zoom threshold to pixel spacing; corpus + anchor audit

Machine: n/a (correctness/semantics change, not a perf experiment). Recorded
because it changes which kernel renders near-boundary depths and touches the
grid-regression corpus.

The wasm now picks direct vs perturbation from the actual pixel spacing of
the render request (`MIN_DIRECT_PIXEL_SPACING = 2^-50`, two ULPs of f64
coordinate headroom at magnitude 4) instead of `effective_zoom >= 47`
(commit c288d0b). At the corpus-default 200px tiles the switch lands at
effective zoom 46, one level earlier than before; high-DPI tiles switch one
or two levels earlier still — the motivating fix, since a fixed zoom
threshold let 2-3x-denser tiles keep the direct kernel past the point where
adjacent pixel coordinates quantize. `bench/src/normalize.mjs`
DEEP_ZOOM_THRESHOLD follows (47 → 46; note it is spacing-based in the wasm,
so `pathwayFor` labels assume the 200px default).

Corpus impact: grid-z46-i6400-25e95432 existed as "deepest direct/high-iter"
and would have silently become a perturbation case; renamed/nudged to
grid-z45-i6400-25e95432 (same coordinates/iterations, source view was z46)
so the grid keeps a deepest-direct cell. Old grid-run results JSONs don't
line up for that case id; results are machine-local and per-session, so
nothing durable invalidated.

Anchor audit: scanned every corpus case (including tileSize overrides) for
kernel flips between the old rule (zoom >= 47) and the new spacing rule —
none remain after the z46 → z45 nudge, and the kernels themselves are
untouched, so all gated outputs are bit-identical to the pinned anchor
(3517e56, 2026-07-10). The anchor stays valid; no re-pin.

## 2026-07-20 — SHIPPED: orbit budget clamp (iteration budgets past MAX_ORBIT_LENGTH)

Machine: mac arm64 (M-series), Chrome for Testing, macOS 14.
Baseline: 49a9b0d (rebuilt via `build.mjs baseline --ref` from a worktree).

**Problem (user report, 2026-07-19):** a 3e23-magnification view at a 50M
iteration budget rendered a minibrot's interior as a flat indigo disc. Root
cause proven with exact 320-bit arithmetic against a period-71,856 minibrot
(nucleus committed in perturbation_test.rs): once a pixel outlives the
stored reference orbit (MAX_ORBIT_LENGTH = 1M), the forced end-of-orbit
rebase (`dz = z`) desynchronizes the delta from the reference phase; at the
pixel's next close return the `z = Z + dz` reconstruction cancels
catastrophically and the ~1e-16 rounding of the stored orbit values is
amplified until the pixel spuriously escapes. Measured
(`orbit_clamp_post_wrap_trust_probe`): every pixel whose exact escape count
exceeds the orbit length collapses onto ONE corrupted trajectory and
reports the same bogus finite count (1,039,019 at this view), whether exact
says 1.2M, 9M, or interior-forever. Post-wrap counts carry zero
information. Pre-wrap counts match exact (or deviate by rounding-class
near the boundary: 407,860 vs 407,831 at one probed point).

**Change (mandelbrot/src/perturbation.rs):** `PerturbedFrame::kernel_budget()`
clamps the kernel-visible budget to `min(max_iterations, MAX_ORBIT_LENGTH)`
at every perturbation call site (all exponents, pf64 and float-exp tiers);
`report()` maps clamped survivors back to the caller's `max_iterations`
("did not escape within budget" — standard cap semantics), so they classify
and color as interior. No pixel ever reaches the corrupting wrap, and
`border_in_set` / Mariani ring fills re-engage on deep high-budget tiles
(pre-clamp, corrupted finite border counts blocked both). Identity for
every budget <= 1M — i.e. all previously-trustworthy traffic. No kernel or
SIMD code touched.

**Interior detection re-refuted (do not re-ship without an oracle):** the
first implementation attempt was attracting-cycle (multiplier) detection
for clamped survivors. The 2026-07-08 settled negative holds at wrap depths
via a new failure path, proven by exact arithmetic
(`orbit_clamp_ground_truth_probe`, kept as an ignored probe): near an
embedded minibrot every orbit shadows its host island's corridor (here
period 998), and an approximate-return hunt at delta=1e-9 fires there with
a one-period multiplier of 0.709 < 0.8 for exterior dust that provably
escapes at ~170k-300k — false retire, flip-class. A stride-4 hunt cadence
merely hides corridors with period % 4 != 0 while also hiding true periods
% 4 != 0. Single-period contraction is not evidence of an attracting cycle;
corridors contract transiently for many periods.

**Numbers:**
- New pinned corpus case syn-z96-orbitclamp-minibrot (interior-rich deep
  minibrot, 50M budget, tileSize 64; 20% interior, escMean 493k): warm
  67.3 s -> 56.6 s (−15.9%*), cold 124.6 s -> 105.8 s (−15.1%). The delta
  equals the eliminated corrupted-iteration work; this minibrot's
  corruption escapes early (~1.04M), so the win is bounded by the view's
  genuine sub-1M dust (~44 s, unchanged, cache-bound at ~27 ns/iter
  against the 16 MiB orbit table — a separate future target). Views whose
  corruption escapes late (the user's 3e23 report showed fake counts of
  20-40M) save proportionally more.
- Fixed corpus: all 43 pre-existing cases byte-identical (pixel-check);
  timing sweep (samples 3) direct +0.3%, pf64 −0.5%, float-exp −0.2% — all
  noise.
- e2e (real client builds, standard grid-regression suite): overall
  geomean −0.2%; every case within noise warm and cold. No committed e2e
  grid case: at real 200 px tiles ANY wrap-regime view costs minutes per
  tile on pre-clamp builds (a single tile exceeds puppeteer's 180 s
  protocol ceiling — measured twice), and interior tiles at the clamped
  1M budget still cost ~27 s each post-clamp, so a permanent grid case
  would burden every future experiment. Durable guards: the pinned wasm
  corpus case + cargo test regression
  (`orbit_clamp_deep_minibrot_interior`).
- Holdout (seed 2026-07-20): output 80/80 byte-identical; timing direct
  −0.1%, pf64 +0.0%, overall −0.1%.
- Production wasm: fast lane 401.0 -> 400.0 KiB, fallback 398.9 -> 397.9
  KiB (−1.0 KiB each).
- New case blessed from the post-clamp build (its output change vs
  baseline — 8,003/40,000 probe pixels — is the fix itself: corrupted
  noise reclassified as interior).

**Semantics note:** at perturbation depths the effective iteration budget
now saturates at 1M. Raising the iterations control beyond that changes
nothing at depth (previously it produced garbage and burned minutes); the
direct (f64) tier is unaffected. Lifting the 1M wall for real would need
exact orbit continuation (epoch recomputation, ~19 s of bigfloat per 1M
iterations per view per worker) or higher-precision deltas — both
traffic-gated; no real view in the export uses budgets near 1M. The
palette auto-fit needed no change: TileCache.percentileClip already
handles legitimate heavy tails, and the flat-palette symptom was purely
the corrupted counts flooding the escaped histogram.

**Harness observation (not this change):** user-z30-f8a50601's enrich
hash flipped between two same-day probe runs of byte-identical builds
(693532ad vs 6f67e811) — the direct-tier e6 multibrot on the relaxed-SIMD
fast lane. Suspected Liftoff-vs-TurboFan lowering difference of relaxed
FMA making the blessed hash tier-up-timing-dependent. Not re-blessed here
(this ship's pixel-check shows the case byte-identical baseline vs post
within each run); worth a dedicated look if it recurs.

## 2026-11-09 — SHIPPED: skip the tier-up grace on light direct-kernel views

Machine: Apple M1 Pro (8 cores, pool of 7), Chrome for Testing 136.0.7103.94,
rustc 1.99.1 (matches production). Merge base 877422d; the baseline dists were
built from de2c0fc, whose client/crate/config tree is identical to 877422d
(only bench/ and skill notes differ). Experiment built with
`build-dist.mjs --ref perf/tier-up-grace`.

**Discovery (current main, first e2e ranking since the Preact rebuild
2806422).** The A/A pair was clean. Against a pre-Preact dist the cases were
flat: the rebuild cost nothing measurable, although app.js grew from 501,094
to 540,486 bytes. Medians in ms: z36-i51200 447, z45-i6400 408, z20-i1600 362,
z48-i20000 1748, z47-i50000 44973, z48-i48000 15003, z28-i50000 3110,
z259-i1600 1086, z48-i800 732, z85-i200 448.

**Decomposition of z20 (startup probe that wraps Worker/postMessage).**
DOMContentLoaded 17 ms; workers spawned at 18 ms; worker init done at
89–101 ms; the grace runs from 101 to 206 ms; first tile at 218 ms, last
tile at 372 ms. On a light view the 100 ms grace is about 27% of the
load time.

Probe with the grace at 0 everywhere: z20 went from 378 to 293 ms. z28 was
bimodal: 7 of 8 passes ran about 3.0 s (vs 3.15 s), but one ran 5141 ms, with
its first tiles at 2533 ms because the kernel was still on Liftoff. So the
grace stays load-bearing for heavy views (it reconfirms 2026-07-10), and only
light views can safely skip it.

**Traffic (events export, 22,748 deduped views).** By iteration cap:
- ≤500: 58.3%. These already render immediately and bypass the debounce and
  the grace.
- ≤2000: 76.9%.
- ≤2000 and at direct depth: 70.1%. That leaves about 12% of all views that
  newly skip the grace: queued views (cap above 500) at a budget of ≤2000.

**Change (client only: MandelbrotLayer.ts, MandelbrotMap.ts).** The initial
batch flushes with a grace of 0 when two conditions hold:
- the pool was spawned for a power-2 view below DEEP_ZOOM_THRESHOLD
  (`poolRendersDirectQuadratic`);
- maxIterations × supersampling² is at most 2000.

Every other view keeps the 100 ms grace. Rationale: a fully border-bound
200px tile at this budget is about 80M iterations, about 17 ms optimized
(0.21 ms per million iterations), so Liftoff costs less than the grace's idle
time. Output is unchanged. The wasm is byte-identical across all variants
(fast lane 396.1 KiB): size delta 0.

**Adversarial review.** Findings and fixes:
- Deep and multibrot views at a low cap would also have skipped the grace,
  and their kernels are 14–100× costlier per iteration. Fixed with the
  pool-kind flag.
- Supersampling multiplies the work per tile. Fixed: the budget now counts
  ss².

Gates after the fixes: typecheck, lint, format:check, test and build all
pass; verify-e2e passes (8/8).

**Verdict (3 invocations, each with an A/A pair; 0 A/A flags in total).**
Medians across the runs, base → exp, with the change in each run:
- z20-i1600: 369 → 287 ms. Runs −22.2%*, −21.9%*, −23.8%*; cold −24.9%,
  −20.8%, −25.3%. **Win.**
- z259-i1600: +4.3%* in run 1 only, then +2.6% and +0.3%; cold −1.0%, −1.3%,
  −1.7%. This view keeps the grace and runs an identical code path, so this
  is noise. It is significant in only 1 run, so it is not a regression.
- All other cases were within ±5% and never significant.
  z36: −4.9%, +1.1%, −0.7%. z28: +0.9%, +1.3%, −0.1%.

**Harness notes.**
- Build experiment dists with `--ref`. The no-ref form uses the repo's stale
  client/node_modules and produced different wasm (386.5 vs 391.6 KiB).
- After a toolchain update, the first build installs wasm-bindgen and produced
  a nonstandard relaxed wasm. A rebuild fixed it.
- Puppeteer intermittently timed out on Runtime.callFunctionOn (seen once at
  z48-i800). Re-running the case was clean.
- Possible future target: after the last tile there is a recolor pass of
  46 messages (381–391 ms on z20). It is not in the metric, but it is
  main-thread work that runs right after the load.

## 2026-11-10 — SHIPPED (verdict 2026-11-11): defer the share-URL strip until the first tile renders

Machine: Apple M1 Pro (8 cores, pool of 7), Chrome for Testing 136.0.7103.94,
rustc 1.99.1 (matches production; `rustup check` up to date). Branch
`perf/defer-url-strip` (pushed). Merge base c979577.

Quiet-machine runs with a verdict so far: 0 of 3. Runs that found the machine
busy: 1 (2026-11-10: Time Machine backup and a VM at load 6–26, then on battery
power for the rest of the run).

**Discovery: worker init on a light shared-link view (grid-z20-i1600).** A
Chrome trace of a warm load (main's client, the exp-grace dist) showed:
- app.js evaluated at 19 ms;
- the load handler called history.replaceState (bootstrap.tsx strips the share
  parameters), and the browser process's main thread then ran one
  `content.mojom.FrameHost` message for 41.7 ms (24.4–66.1 ms);
- all seven `DedicatedWorkerHostFactory.CreateWorkerHostAndStartScriptLoad`
  messages for the pool queued behind it, so the workers started at 67–73 ms;
- after that, each worker took about 30 ms: script eval 6 ms; wasm from the
  code cache (`compileConsume`) under 1 ms; the init warmup about 15 ms.

The "~70–80 ms of worker init" the backlog named was mostly that browser-side
wait, not worker work.

**Probes (decomposition only: noisy machine, no verdict).**
- Puppeteer A/B on the same dist, with replaceState stubbed out in B, 6 rounds
  on z20: pool ready (the last worker's first message) 114 → 71 ms; last tile
  299 → 267 ms.
- The same A/B in headless Chrome with no DevTools attached. The
  instrumentation was prepended to app.js and the page drove its own
  navigations in one tab. Over 8 warm loads each: pool ready 138 → 90 ms (every
  B load beat every A load); last tile 334 → 309 ms. So the stall is not a
  DevTools artifact.

**Change (client only).** `bootstrap.tsx` still parses the share parameters
before the map and pool exist. The `history.replaceState` strip now runs on a
one-shot `firstTileRenderedEvent` listener instead of at boot. The wasm is
byte-identical (same hashed files in all three dists; size delta 0). The
comment-only follow-up commit 811606d rebuilds to an identical dist (only the
source maps differ).

**Adversarial review: nothing serious.**
- Fixed: comment accuracy.
- Accepted: if no tile ever renders, the share parameters stay in the address
  bar. A reload before the first tile now reopens the shared view instead of
  the default one. Both are cosmetic or better.
- Nothing else reads location or history state between boot and the first
  tile: share URLs are built from config, and the self-heal reloads use
  `initialHref`.
- Two cautions to check in the verdict:
  - the probes removed replaceState rather than moving it, so the deferred
    version itself must be measured;
  - a reused tab's session history grows with every load, which could inflate
    the browser-side cost. Fresh-tab probe:
    `scratchpad freshtab-probe.mjs` style, a new Chrome process per load on
    one warm profile, base-dist vs exp-dist.
- The e2e corpus is all shared links. Loads of the bare site never ran
  replaceState and gain nothing.

**Gates passed** on 2da745f/811606d: typecheck, lint, format:check, test (87
cargo tests), build; verify-e2e 8/8 against the fresh client/dist.

**Verdict (2026-11-11, rustc 1.99.1, `rustup check` up to date).** Quiet-machine
runs with a verdict: 3 of 3, all taken this run on the same builds (base-dist
and base-dist2 at c979577, exp-dist at 811606d), on AC power at a 1-minute load
of 1.3–3.7. The A/A pair flagged 0 cases in all three runs (its largest
unflagged deltas: z259 +5.6% and z20 +4.6%, both in run 2). Results:
`bench/results/e2e-urlstrip-v{1,2,3}.json`.

Base → exp medians across the three runs, with the change in each run:
- z20-i1600: 280 → 251 ms. Runs −11.3%*, −9.3%*, −9.2%*; cold −18.4%, −5.7%,
  −11.6%. **Win.**
- z36-i51200: 445 → 419 ms. Runs −6.1%*, −5.8%*, −5.2%*; cold −15.1%, −7.3%,
  −7.8%. **Win.**
- z45-i6400: 409 → 376 ms. Runs −8.6%*, −6.6%, −7.0%*; cold −7.2%, −8.6%,
  −7.6%. **Win.**
- z48-i800: 699 → 680 ms. Runs −4.2%*, −2.2%, −5.4%*; cold −4.0%, −5.0%,
  −3.8%. **Win.**
- z85-i200: 452 → 431 ms. Runs −9.9%*, −1.2%, −4.1%. Faster in all three but
  significant in only one.
- Heavy and deep cases are flat and never significant: z48-i20000 −1.7%,
  −4.2%, −3.9%; z28 +0.6%, −0.9%, −0.1%; z47 +0.5%, +1.0%, −1.1%; z48-i48000
  −0.2%, +0.1%, +1.3%; z259 −1.4%, +0.4%, −0.4%.
- No case was significantly slower in any run.
- Overall geomean −4.3%, −2.9%, −3.6% (A/A −0.1%, +1.0%, 0.0%).
- The saving is a fixed ~20–30 ms per shared-link load. It is visible on
  light views and lost in the noise of heavy ones, as expected for a change
  that only moves when the workers start.

**Real-user check (fresh browser process per load, no DevTools).** One warm
profile, base-dist vs exp-dist on z20, 12 loads each at load 2.3:
- pool ready 218 → 195 ms;
- first tile 246 → 214 ms;
- last tile 422 → 394 ms (−28 ms, −6.6%).

Every exp load reached pool-ready before every base load. So the stall is real
in a fresh tab with empty session history too, not only in the harness's
reused tab. An earlier probe at load 6.2, while the machine was still busy from
the benchmark, showed a smaller gap (last tile 408 → 404 ms) and is discarded.

**Behaviour check.** A headless load of the fresh client/dist with share
parameters had them in `location.search` at load and stripped after the first
tile (`location.href` ended in `/`). It raised no page errors.

**Gates (re-run this run on f1f1ff2, client identical to 811606d).**
typecheck, lint, format:check, test and build all pass, and verify-e2e passes
8/8 against the fresh client/dist. cargo test was not re-run: there is no Rust
change and the wasm is byte-identical (it passed with 87 tests last run). Size
delta: 0. The adversarial review is the one recorded above, and nothing on the
"Held for Ross" list applies: output, wasm, browser support and dependencies
are all unchanged.

**Mechanism note for the next run.** In Chrome, `history.replaceState` during
startup blocks the browser process's main thread for tens of milliseconds, and
dedicated-worker host creation queues behind it. Keep browser-process work
(history, navigation, storage-partition calls) off the path between bundle
eval and pool spawn.

## 2026-11-12 — NEGATIVE: skip the init warmup on light direct-kernel views

Machine: Apple M1 Pro (8 cores, pool of 7), Chrome for Testing 136.0.7103.94,
rustc 1.99.1 (`rustup update stable`: unchanged). Merge base 7ab215e;
base-dist and base-dist2 built at 7ab215e, exp-dist at 68d4dfe (branch
`perf/light-init-warmup`, deleted unpushed). The wasm is byte-identical across
all three dists (fast lane 396.1 KiB): size delta 0.

**Hypothesis (the backlog's "per-worker init warmup ~15 ms" startup
candidate).** The page-load spawn for a light view, the same views that skip
the tier-up grace (power 2, direct depth, maxIterations × ss² ≤ 2000, ~70% of
real views), dispatches tiles at pool-ready with no grace. The two 64px init
renders cost ~15 ms per worker before the worker can take a tile. If the first
light tiles cost less than that at Liftoff, skipping the warmup should cut
~15 ms from those loads.

**Change (client only).** The init warmup became a `warmupInit` request. After
the adversarial review, `createPool` sent it on every spawn except the
page-load spawn of a light direct view at supersampling ≤ 2. The review's
findings, all fixed in the measured build:
- Respawns after a settings change ran in parallel with the 350 ms debounce,
  so skipping there saved nothing and left the next tiles on Liftoff. They now
  always warm.
- Heavy supersampling made "light" tiles carry up to 2.56M pixels of
  coloring work.
- A failed-wasm worker rejected the new request and failed the spawn.

Gates passed on the first commit: typecheck, lint, format:check, test (87
cargo tests), build, verify-e2e 8/8.

**Measurement (decomposition probes, 1-minute load 3.3–3.9, AC power).**
- Real light case grid-z20-i1600, 9 rounds. The A/A pair was clean (−3.3%,
  not flagged):

  | variant | median | cold |
  |---|---|---|
  | base-dist | 276 ms | 364 ms |
  | base-dist2 | 267 ms | 328 ms |
  | exp-dist | 297 ms | 363 ms |

  exp-dist is +7.3% vs base-dist.
- Border-dense light stress set (seahorse valley z14 at i2000/i1000/i500, cusp
  z20 at i2000), 7 rounds. The A/A pair flagged z14-i500 (−3.6%*), so treat
  this run as indicative only. Exp vs base:
  - i2000: +3.9%*
  - i1000: +4.0%
  - i500: −3.5% (the A/A pair moved by the same −3.6%, so nothing gained)
  - cusp i2000: +6.4%*

**Verdict: negative, settled.** No formal three-invocation verdict was taken:
both probes point the same way, and the real light case is ~20 ms *slower*.
The warmup pays for itself even at light budgets. The light tiles' Liftoff
time exceeds the ~15 ms the warmup costs. The likely reason is that the
warmup's tier-up trigger lets TurboFan code arrive during the first wave,
while tiles alone take most of a wave to consume the budget. No budget
threshold rescues it: at i500 (the immediate-render class) the gain is zero.
Re-open only if V8's wasm tiering changes (e.g. wasm OSR or eager tier-up from
the code cache).

**Harness note.** Ad-hoc e2e corpora work via `run-e2e.mjs --corpus <file>`
with grid-regression's case shape. The stress set's four synthetic light cases
are a cheap guard for any future change to light-view startup.

## 2026-11-12 — DIRECTIVE (Ross): WebGPU rendering lane becomes the performance focus

Decisions (Ross, 2026-11-12):

- **Role:** the GPU renders final tiles where a hardware WebGPU adapter is
  available, gated by the statistical-equivalence tier against the pinned
  anchor (as the relaxed-FMA lane is). Not a preview layer. The wasm
  fallback lane stays byte-exact and keeps tracking the anchor.
- **API:** WebGPU compute, falling back to the existing dual wasm build
  (per tile, on any GPU error or uncovered request). No WebGL2 lane.
- **Priority:** GPU items outrank wasm items; the 2026-07-09 direct-f64
  focus directive now governs only the wasm lanes, which become the
  fallback and regression guards.
- **Shipping (Ross, same day):** GPU work may keep shipping to `main`
  without a hold, as long as the deployed site always works well and is
  not buggy. GPU-lane ships inside this policy are pre-approved, gated by
  improve-performance's "GPU ship gates":
  - both lanes pass the correctness and verify-e2e checks;
  - a no-adapter run and an injected GPU failure both fall back to wasm
    cleanly;
  - uncovered views stay byte-identical and as fast;
  - after deploy, the live smoke test passes with and without a GPU.

  Lane code lands turned off, then turns on one view class at a time.
  Anchor or budget changes, wasm-lane output changes, new dependencies
  and taxes are still held.

Re-opened by the changed criteria (output policy and compute substrate):
the "grid-z47-i50000 ~45 s is irreducible exact work" verdict, which was a
byte-exact CPU verdict. All other settled verdicts stand.

Machine probe (new `src/gpu-probe.mjs`, Chrome for Testing 136.0.7103.94,
puppeteer default headless, same flags as run-e2e): hardware adapter
`apple / metal-3` (M1 Pro; WebGL2 renderer "ANGLE Metal Renderer: Apple
M1 Pro"), WebGPU available inside dedicated workers, features include
`shader-f16`, `subgroups` and `timestamp-query`. One 256×256 f32 escape
dispatch (max 1000 iterations, 16.3M iterations total, readback included):
first 4.9 ms, median 3.0 ms. No GPU timing flags are needed in headless
Chrome on this machine. Chrome `--disable-gpu` gives the no-adapter case
(navigator.gpu present, requestAdapter() null), now `smoke-live.mjs
--no-gpu`; `--disable-features=WebGPU`, `--disable-webgpu` and
`--disable-blink-features=WebGPU` leave WebGPU on in Chrome 136. The live
site passed the smoke test both ways (54 tiles, no page errors).

Traffic by zoom (events export, deduped on re/im/zoom/iterations, 22,748
views): z ≤ 12 35.4%, z13–20 29.5%, z21–38 19.9%, z39–45 5.6%, z ≥ 46
9.5%. Plain f32 covers only the first bucket (light, startup-dominated
views); the heavy cases (z28 ~3 s, z36–46, the pf64 grids up to ~45 s)
need GPU perturbation or double-single arithmetic.

Backlog: perf-experiment gains a "WebGPU lane" section (precision table,
measurement rules, the response contract a GPU kernel must reproduce) and
GPU items G1–G6 at the top of the backlog, starting with G1: make the
harness and correctness gates GPU-capable, which blocks every GPU verdict.

## 2026-11-13 — IN PROGRESS (awaiting a quiet machine): G1 harness + G2 lane skeleton (df32), switched off

Machine: Apple M1 Pro (8 cores, pool of 7), Chrome for Testing 136.0.7103.94,
WebGPU adapter `apple / metal-3` (gpu-probe exit 0). rustc 1.100.0 (`rustup
update stable` this run: 1.99.1 → 1.100.0; `node src/build.mjs baseline`
builds clean). The compiler alone moved the fast-lane wasm from 396.1 to
391.3 KiB. The machine was busy all run (load 6–26: a Time Machine backup and
a VM), so **no timing verdict was taken**. Quiet-machine runs toward the
verdict so far: 0 of 3. Every GPU number below comes from one Apple GPU;
output and speed on other vendors are unmeasured.

**G1, harness — shipped to `main` (4748476 and this commit; bench and skill
files only).**
- run-e2e runs the gpu-probe inside the browser it times with (on a separate
  origin, page closed before timing), records `meta.gpu`, and refuses to time
  without a hardware adapter. `--no-gpu` (Chrome `--disable-gpu`) times the
  wasm fallback lane; `--allow-no-gpu` times anyway.
- gpu-probe.mjs exports `probeGpu()`.
- smoke-live.mjs counts loaded tiles by `data-lane` and takes
  `--expect-lane gpu|wasm`. The live site has no marker yet and reports
  "none".

**G2 skeleton — branch `perf/gpu-lane-skeleton` (976dc59, c0f03fe,
d947b07; pushed, not shipped).**
- `client/js/gpu.js` is a lazy chunk, loaded only when the lane is on. It
  uses one device per worker. Its WGSL kernel reproduces
  `calculate_escape_iterations_quadratic`: z0 = c, `|z|² < 9`, and the
  cardioid/bulb test, all in **double-single (df32)** arithmetic.
- Pixel coordinates are computed in f64 on the CPU exactly as linspace does,
  then uploaded as df32 pairs.
- The kernel returns (count, z). The CPU smooths in f64, and wasm
  `recolor_tile` colors the result.
- Coverage: power 2, escape-time coloring, pixel spacing ≥ 2^-29 (measured,
  below), maxIterations ≤ 100k, ≤ 512² px, and pixels × budget ≤ 2^32 (a
  GPU-watchdog guard: there is no periodicity check or rect_in_set). Any GPU
  error renders that tile through wasm, and a lost device turns the lane off
  for that worker.
- `renderLane.ts` adds `?lane=gpu|wasm` and `&gpuFail=shader|lost|tile`,
  honored only on localhost. **No production view turns the lane on**, so
  production does not fetch the chunk or touch the GPU. The service worker
  precaches the extra ~5 KB chunk, an accepted cost.
- Responses carry `lane`, and tile canvases carry `data-lane`.
- bench additions:
  - `src/lane-check.mjs`: counts tiles by lane and fails on a missing or
    errored tile, a page or console error, or a lane mismatch.
  - run-e2e `dist:gpu` / `dist:wasm` variants, which count GPU tiles per pass
    and warn when a `:gpu` variant rendered none.
  - **`src/gpu-check.mjs`**: G1's GPU statistical gate. It loads gpu.js
    into the bench page and judges GPU values against the pinned anchor with
    `diffValuesStatistical`, runs a GPU A/A check on every case, and takes
    `--force` (ignore the cutoff) and `--holdout N [--seed S]`.

**Precision findings (gpu-check, statistical tier vs anchor @3517e56).**
- **Plain f32 fails even at zoom 2**: 4/6 covered corpus cases, including
  syn-direct-z3-home and user-z2.
  - The failure is a delta-sign imbalance: a one-directional shift, mostly
    from deltas of a few f32 ulps on a regular pixel grid.
  - Moving the smoothing from the shader to f64 on the CPU did not change
    it.
  - So f32 rounding on this grid is structured, not re-roll noise.
- **The Metal backend compiles with fast math.** A two-sum's error term
  came back 0, because reassociation folds error-free transformations away.
  - An opaque barrier fixes it: `bitcast<f32>(bitcast<u32>(x) ^ zero)`,
    with `zero` from a uniform, on every intermediate, including the final
    sum of the two error terms.
  - `fma()` is truly fused on this GPU, so two-product uses it.
  - Mechanism note for every future GPU kernel: no extended-precision
    arithmetic without these barriers.
- **df32 passes.** At the 2^-38 provisional cutoff all 11 covered corpus
  cases pass, including user-z28-543f9cfa (8,250 balanced flips, the same
  re-roll class the FMA lane passed).
  - `--force` deeper: user-z37 (+74/−2) and user-z38 (+876/−30) fail on
    one-directional sign; z44+ and every perturbation-depth case fail
    outright.
  - Holdout (seed 2026-11-13, 80 views): z ≤ 25 all pass, while z26, z27
    and z29 fail on the sign axis alone (no flips, quantile drift 0.00%).
    Further seeds put the first failures at z25–z29, mixed with passes.
  - Computing coordinates on the CPU instead of in the shader, and folding
    the df32 multiply's cross terms in with fma, both left those failures
    unchanged. The source of the z25–z29 bias is open.
- **Measured cutoff: pixel spacing ≥ 2^-29.** At 200px tiles the spacing is
  2^-(zoom+5), so that is zoom 24.
  - At it, gpu-check passes 9/9 corpus cases and 355/355 holdout views over
    five seeds (2026-11-13, gpu-b, gpu-c, gpu-d, gpu-e).
  - Every GPU A/A pair is byte-identical.
  - grid-z28 is outside that coverage.

**Lane gates on the branch (gpu-dist, 1600×900, 45 tiles each, 0 errors).**
- typecheck, lint, format:check, test and build pass.
- verify-e2e passes 8/8 after the review fixes. The later df32 change
  touches only the lazy GPU chunk; lane-check re-ran on it.
- lane-check routing:
  - all-GPU: `lane=gpu` at z5, and grid-z20's view.
  - all-wasm: `lane=wasm`, `--no-gpu`, each of `gpuFail=shader|lost|tile`,
    no parameter, and uncovered z28/z30 views. A 200k-iteration z9 view
    also stays on wasm, under the work cap.
- The matrix caught two WGSL bugs: a constant +Inf, and `smooth` being a
  reserved word.

**Adversarial review (fresh opus agent, read-only).** It found no
systematic output differences and no change to production behaviour. Its
concurrency analysis: the threads pool runs one task per worker, and
`configureLane` completes before the worker takes any tile. Fixed:
- buffer capacity was recorded before allocation, outside an error scope;
- dispatch work was unbounded (the pixel and pixels × budget caps above);
- run-e2e never checked that `:gpu` tiles came from the GPU;
- lane-check missed errored tiles and console errors;
- the warmup ran a loop-free all-escaping view (now a boundary view at
  200px).
One bug the review missed, found while fixing: `{ ...created }` copied the
lane's `usable` getter as a frozen `true`, so a lost device never turned the
lane off. The lane object is now kept as is. Dismissed: the ~5 KB precache
growth.

**Indicative timing (busy machine, 5 rounds; void as a verdict;
`gpu-dist:wasm` → `gpu-dist:gpu`, lane forced on):**

| view | wasm → GPU | change |
|---|---|---|
| adhoc z5-i500 | 165 → 153 ms | −7% |
| adhoc z9-i2000 | 169 → 203 ms | +20% |
| adhoc z11-i20000 | 336 → 570 ms | +70% |
| grid-z20-i1600 | 287 → 315 ms | +10% |

The earlier f32 kernel was 12% and 7% faster on z9 and z11. **df32 with
barriers is correct but slower than the f64 wasm kernels**, so the lane must
stay off for these views. The cost is about 10× the f32 op count, plus
barriers, with seven workers each driving their own device. The skeleton's
job was to measure fixed costs, and that part still holds: lane init and the
first dispatch did not show up as a startup cost (cold times tracked warm).

**What this means for G3 (re-ranked).** Perturbation with **plain f32
deltas** around a reference orbit should be both fast and accurate where it
matters:
- the delta error is relative to the delta, about 24 sub-pixel bits at any
  depth;
- f64 direct has 53 − log2(1/spacing) sub-pixel bits: 24 at z24, 20 at z28.
So f32 perturbation should beat f64 direct precision from about z24 down, at
plain-f32 speed, which is exactly the range df32 could not reach and where
the heavy cases sit. df32 direct stays a candidate only for z ≤ 24 views,
and only if one GPU owner or batched dispatches remove the per-worker
overhead (measure first).

**Verdict builds are ready (machine-local, reuse them).** The branch is
rebased onto ff73d47, the merge base. `base-dist` and `base-dist2` were built
at ff73d47, and `exp-dist` at the branch head 30a6b0a. All three were built
with `--ref`, and their wasm files are byte-identical (same content hashes).

Harness lesson: build every verdict dist with `--ref`, the experiment
included. An in-tree `exp-dist` came out 5 KB smaller than the `--ref`
baselines from identical Rust, because panic-location strings embed the
build path and the temp worktree path is longer. A size or code-layout
difference like that would confound the A/B.

**Next run.**
1. On a quiet machine (rebuild only if `origin/main` has moved past
   ff73d47 or the branch has changed):
   - take three verdict invocations of `run-e2e --variants
     base-dist,base-dist2,exp-dist` over grid-regression, with the lane off;
   - the gate is "uncovered views byte-identical and as fast". If it holds,
     the lane code ships switched off, together with the two-lane smoke test.
2. Decompose GPU tile time inside the e2e span: device and pipeline at
   spawn, then submit, kernel, readback and recolor per tile. Compare one
   GPU owner (or batched multi-tile dispatches) against per-worker devices.
   That decides whether any direct view is worth turning on.
3. Start G3: f32-delta perturbation over the wasm reference orbit, gated by
   gpu-check (which needs a reference-orbit export from wasm). Targets:
   grid-z28 (~3 s), z36–z46, then the pf64 grids.

## 2026-11-14 — SHIPPED (switched off): G1 harness + G2 WebGPU lane skeleton (df32); lane-off verdict holds

Machine: Apple M1 Pro (8 cores, pool of 7), on AC power, Chrome for Testing
136.0.7103.94, WebGPU adapter `apple / metal-3` (gpu-probe exit 0, recorded
in every run's meta), rustc 1.100.0. This closes the 2026-11-13 in-progress
entry. Quiet-machine runs toward the verdict: 3 of 3, all valid. Each started
at 1-minute load ≤ 4.0; a Time Machine backup and a VM came and went, but no
A/A pair flagged any case. Every GPU number here comes from one Apple GPU.

**What ships.** Branch `perf/gpu-lane-skeleton`, rebased onto 7a148a5:
- the WebGPU lane: `client/js/gpu.js` (lazy df32 chunk) and the routing in
  worker.js;
- the localhost-only forced-lane switch (`renderLane.ts`);
- the `lane` field and `data-lane` marker;
- the bench tools lane-check, gpu-check and run-e2e `:gpu`/`:wasm`.

**No production view turns the lane on.** This ship covers no views. It is
the "land lane code turned off" step of the 2026-11-12 policy.

**Builds.** All three were built with `--ref`:
- `base-dist` and `base-dist2` at the merge base 7a148a5;
- `exp-dist` at 06127ff.

The three wasm files are byte-identical across all of them (same content
hashes: fast lane 396.4 KiB, fallback 391.9 KiB, and the third 160.3 KiB).
**Size delta: 0 on the wasm.** The service worker precaches the extra ~5 KB
gpu chunk, an accepted cost.

**Verdict.** Three invocations of `run-e2e --variants
base-dist,base-dist2,exp-dist`, full grid-regression corpus, 5 rounds, 1600×900
(results/e2e-gpuoff-v{1,2,3}.json).
- A/A: no case flagged in any run.
- exp-dist: no case significant in any run, in either direction.
- exp-dist rendered 0 GPU tiles on every pass. That is direct evidence that a
  load with no parameter never routes to the GPU.

Medians across the three runs, base → exp. Cold change is listed per run
(v1 / v2 / v3).

| case | base → exp | change | cold v1 / v2 / v3 |
|---|---|---|---|
| grid-z47-i50000 | 45334 → 44982 ms | −0.8% | −2.1 / +0.8 / −7.5% |
| grid-z48-i48000 | 15359 → 15438 ms | +0.5% | +0.1 / −1.9 / +0.8% |
| grid-z28-i50000 | 3212 → 3251 ms | +1.2% | −0.5 / +2.6 / −2.7% |
| grid-z48-i20000 | 1759 → 1803 ms | +2.5% | +3.4 / −0.7 / −8.5% |
| grid-z259-i1600 | 1084 → 1098 ms | +1.3% | +7.3 / −9.1 / −1.6% |
| grid-z48-i800 | 710 → 720 ms | +1.5% | −7.3 / −1.0 / −2.3% |
| grid-z85-i200 | 462 → 466 ms | +0.8% | −4.6 / +2.5 / −2.5% |
| grid-z36-i51200 | 447 → 445 ms | −0.5% | −17.9 / −3.0 / −19.8% |
| grid-z45-i6400 | 396 → 399 ms | +0.9% | +1.1 / −0.8 / +4.3% |
| grid-z20-i1600 | 263 → 267 ms | +1.3% | −1.0 / −2.0 / −3.9% |

The small positive medians are inside each case's threshold (3.0–12.7%) in
every run, and the A/A pair shows the same spread (+0.3% to +2.9% on light
cases). This is not a speed-up, and none was expected: the gate for a
switched-off lane is "uncovered views byte-identical and as fast", and it
holds.

**Gates (this run, on the rebased branch).**
- client: typecheck, lint, format:check, test (cargo tests included: 87 pass,
  4 ignored) and build all pass.
- `npm run verify-e2e` passes 8/8 on the fresh client/dist.
- lane-check on exp-dist, 45/45 tiles each, 0 page errors:
  - all-GPU: z5 and a z15-i1600 seahorse view;
  - all-wasm:
    - `lane=wasm`;
    - `--no-gpu`;
    - each of `gpuFail=shader|lost|tile`;
    - an uncovered z28-i5000 view.
- lane-check defaults to `--lane gpu`, so it cannot test the no-parameter
  case. The verdict runs' 0 GPU tiles cover that case instead.
- No view class is turned on, so the statistical tier has nothing new to gate.
  gpu-check's 2026-11-13 results (9/9 corpus, 355/355 holdout at the 2^-29
  cutoff) stand for the kernel as shipped.
- Live smoke test before the push: passed with the GPU and with `--no-gpu`
  (54 tiles each, no page errors, lane marker "none").

**Second adversarial review** (fresh opus agent, read-only; the full diff,
including the df32 commit the first review never saw). Its verdict: nothing
changes what production does with the lane off. Two caveats, both accepted:
- every tile canvas now carries `data-lane="wasm"`, and every response
  carries `lane`. Nothing reads them in production.
- the service worker precaches gpu.js, so production downloads it once and
  never runs it. "Production does not fetch the chunk" (2026-11-13) was
  wrong; production does not *execute* it.

Fixed in this ship (harness only):
- gpu-check now exits 1 when no covered case was judged, so a "0/0 pass" no
  longer passes.
- run-e2e now warns when a `:gpu` pass rendered fewer GPU tiles than tiles,
  instead of only when every pass rendered none.

**Must fix before any view turns the lane on** (now in backlog G2):
1. `gpu.js` two-product relies on `fma()` being fused. WGSL allows an
   unfused fma, and Dawn on D3D can lower it to `mad`. That silently drops
   the multiply to f32 precision. Fix: Dekker split with barriers, or a
   startup self-test that turns the lane off when the error terms come back
   zero.
2. `GPU_MAX_WORK = 2^32` was sized for the f32 kernel. df32 is about 10×
   slower, so one covered dispatch can run for seconds, risking a
   GPU-process reset. Fix: re-measure, then split into chunks or lower the
   cap.
3. No timeout on lane start-up. A hung `requestAdapter`, `requestDevice` or
   pipeline creation would stall pool spawn and render no tiles. Fix: race
   it against about 2 s, then fall back to wasm.

Also noted:
- counts are stored as f32 subnormal bit patterns, which a backend that
  flushes subnormals would zero; use a u32 binding;
- GPU tiles report tier 0, so the overlay shows them as Direct;
- the escape test reads only the hi parts (statistical-tier class);
- lane-check without `--expect` passes an all-fallback GPU run, so gate runs
  must pass `--expect`;
- gpu-check does not compare minIter/maxIter.

**Next run.**
1. Verify this deploy if the post-push check below did not finish.
2. G2 item 2 from 2026-11-13: decompose GPU tile time inside the e2e span
   (device and pipeline at spawn, then submit, kernel, readback and recolor),
   and compare one GPU owner against per-worker devices.
3. Then start G3: f32-delta perturbation.

Fix items 1–3 above in whichever change first turns the lane on.

**Deploy check (2026-11-14, after pushing b6aecfb).**
- Before the push, the live smoke test passed with the GPU and with
  `--no-gpu`.
- After the push, the live service worker did not change in over 50 minutes
  of polling. The site's `last-modified` is still Wed 11 Nov 18:34 GMT, so
  **no new deploy was observed**. The 12–13 Nov pushes (bench and LOG only)
  show no deploy either. Pushes are reaching main: GitHub's Tests and Code
  Quality checks passed on b6aecfb.
- The live site (old build) still passes the smoke test both ways: 54 tiles,
  no page errors, lane marker "none". No revert: nothing broke.
- Checked locally that the source builds and runs as production would:
  - `docker build --platform linux/amd64` of the repo Dockerfile at b6aecfb
    succeeds;
  - the resulting nginx image, served on localhost, passes `smoke-live
    --expect-lane wasm` both with the GPU and with `--no-gpu` (54/54 tiles on
    `lane=wasm`, no page errors).

**Two findings for Ross about the deploy environment** (not changed here):
1. **The Coolify deploy appears stalled since 11 Nov.** Check its build log
   or its webhook. This ship (lane switched off, no visible change) is not
   live until it redeploys.
2. **The Dockerfile copies `Cargo.toml` but not `Cargo.lock`.** Production
   therefore re-resolves crates at every build:
   - the image compiled wasm-bindgen 0.2.130, against 0.2.100 in Cargo.lock,
     so the deployed bytes are not the benchmarked bytes;
   - on arm64 the floated wasm-bindgen's prebuilt CLI needs glibc 2.38,
     which bookworm (2.36) lacks, so `docker build` fails at `npm run build`
     on an arm64 builder; amd64 builds fine.

   Copying Cargo.lock would pin the build. It is a deploy change, so it is
   Ross's call.

The perf branch `perf/gpu-lane-skeleton` is merged into main. It stays until a
deploy of b6aecfb or later is observed and smoke-tested; the next run deletes
it then.

## 2026-11-15 — MEASURED (no ship): GPU tile time decomposed; df32 direct is compute-bound and loses; f32 perturbation (G3 prototype) is faster on grid-z28 and more accurate than the anchor past ~z35

Machine: Apple M1 Pro (8 cores), on AC power, Chrome for Testing
136.0.7103.94, WebGPU adapter `apple / metal-3` (gpu-probe exit 0), rustc
1.100.0 (stable, up to date). The machine was busy all run: a Time Machine
backup (backupd) and a VM kept the 1-minute load at 4–10. **Every timing
below is indicative, not a verdict.** No e2e verdict was attempted, and none
was needed: nothing here changes the client. Every GPU number comes from one
Apple GPU; other vendors are unmeasured.

Deploy check carried over from 2026-11-14: the live site's `last-modified` is
still Wed 11 Nov 18:34 GMT, so b6aecfb (lane switched off) is **still not
deployed**. `perf/gpu-lane-skeleton` stays until a deploy is observed.

**New bench tools (bench only; client unchanged):**
- `src/gpu-decompose.mjs`: loads client/js/gpu.js with in-memory timing
  patches (each patch point must match exactly once). It times lane
  start-up, per-tile prep / wait (kernel + copy + mapAsync) / smoothing /
  recolor, and the fixed round trip of a 1-iteration tile. It then times
  grid wall time four ways: wasm fast lane on 7 workers, GPU with one device
  per worker, one GPU owner with every tile in flight, and one owner with
  one submit.
- `src/gpu-throughput.mjs`: one GPU owner and a view's full 45-tile grid.
  Reports Giter/s from each kernel's own counts for df32 (the shipped
  kernel), plain f32 direct, an f32 perturbation kernel and the G3
  prototype module, against the wasm fast lane on 7 workers.
- `page/gpu-perturb.js`: **G3 precision prototype**, never shipped. Same
  interface as gpu.js. Plain-f32 deltas around a reference orbit at the view
  origin. The orbit is computed in BigInt fixed point in JS (no Rust change)
  and stored as f32 hi+lo. The step mirrors
  `perturbed_escape_iterations_f64` exactly: the first step is not counted,
  and rebasing uses the same rule. Strided Brent periodicity on (dz, n) is
  optional.
- `src/gpu-truth.mjs`: arbiter for a GPU-vs-anchor disagreement. It
  iterates a sample of anchor-escaper pixels in BigInt fixed point (exact
  linspace grid, zoom + 160 bits) and reports each side's signed error
  against that truth.
- gpu-check: `--module <url>` gates another lane module the same way;
  `--min-zoom` and `--max-zoom` bound the holdout's zoom range.

**1. Decomposition of the shipped df32 lane** (gpu-decompose, 5 rounds,
45 tiles of 200 px; results/gpu-decompose-v1.json). Times are ms.

| view | wasm pool (7) | GPU, device per worker (7) | one owner, all in flight | one-tile wait | fixed round trip |
|---|---|---|---|---|---|
| z5-i500 | 29 | 35 | 60 | 2.8 | 2.8 |
| z9-i2000 | 43 | 54 | 68 | 2.8 | 2.8 |
| z11-i20000 | 90 | 343 | 339 | 2.9 | 2.8 |
| grid-z20-i1600 | 113 | 182 | 188 | 6.3 | 2.8 |
| z24-i5000 | 91 | 583 | 569 | 17.5 | 2.8 |

- **Fixed costs are small.** Lane start-up is adapter ~2–5 ms, device
  ~0.5–1.3 ms and pipeline ~3–4 ms per worker. A 7-worker GPU pool spawns in
  ~46–69 ms, against ~45–56 ms for the wasm pool. Per-tile prep (coordinates,
  writeBuffer, encode, submit) is ≤ 0.1 ms. The fixed submit → mapAsync
  round trip is **2.8 ms per tile**, which sets the floor on light views
  (z5: the kernel is ~0).
- **One GPU owner vs per-worker devices: no difference in GPU time.** Seven
  devices in seven workers and one device with all 45 tiles in flight
  finish together (z11 343 vs 339 ms, z24 583 vs 569 ms). The GPU is
  saturated either way, so the kernel is the bottleneck. One submit for all
  tiles is slower (z24 648 ms), because nothing returns until the last tile
  does. One owner also serializes smoothing and recolor on its thread (CPU
  57–123 ms per grid). **Keep one device per worker:** it is simpler and
  keeps coloring parallel.
- **df32 direct is 4–6× slower than the wasm pool wherever it has work**
  (z11, z20, z24). That rules out turning it on for any view class this
  lane covers today.

**2. Kernel throughput** (gpu-throughput, 3 rounds; Giter/s from each
kernel's own escape counts, interior pixels included at full budget; wasm
times its own shortcuts, so compare wasm by wall time;
results/gpu-throughput-v1…v4.json). Wall time for 45 tiles, in ms:

| view | wasm pool (7) | df32 | f32 direct (speed only) | f32 perturb | G3 prototype (hi/lo orbit + f64 smoothing) |
|---|---|---|---|---|---|
| z9-i20000 | 64–67 | 239–248 | 367 | 536–548 | 628–651 |
| z11-i20000 | 92–102 | 332–367 | 204 | 297–304 | 360–363 |
| grid-z20-i1600 | 113–127 | 171–184 | 38 | 51 | 96–107 |
| z24-i5000 | 85–92 | 594–600 | 108 | 167 | 210 |
| grid-z28-i50000 | 3072–3544 | 7610–8077 | 1186 | 2233–2242 | **3010–3067** |

- **df32 costs 5–8× plain f32 per iteration** (z24: 9.9 vs 55 Giter/s;
  grid-z28: 9.3 vs 60). The df32 multiply, plus opaque barriers on every
  intermediate, is the cost.
- **f32 perturbation runs ~32–35 Giter/s**, about 55–60% of f32 direct.
  The extra cost is the per-step orbit read and the rebase test.
- **On grid-z28 the G3 prototype beats the wasm fast lane** (busy runs:
  3010 vs 3544 ms and 3067 vs 3072 ms; quiet re-take below: 3043 vs 3438 ms), with periodicity off, so the
  15.6% interior pixels run their whole 50k budget. The hi/lo orbit costs
  ~35% over a hi-only orbit (2240 → 3010 ms).
- On light or interior-heavy views wasm wins by 2–10×. Its interior
  shortcuts (cardioid test, rect_in_set, Mariani–Silver, periodicity) skip
  work the GPU brute-forces. The interior share runs from 54% on z9 to 61%
  on z24.
- **Periodicity on the GPU is unresolved.** A per-iteration Brent check took
  z9 from 651 to 193 ms but grid-z28 from 3010 to 4218 ms. A stride-32 check
  measured slower than none even on z9 (891 vs 628 ms). The code explains
  this, so it is not noise. With saves and checks only at multiples of the
  stride s, a cycle of period p can only be seen once the Brent window
  reaches about s·p/gcd(p, s): for p = 200 at s = 32, that is ~6400
  iterations. The wasm's s = 4 keeps that small. So a strided check on the
  GPU detects almost nothing and pays its cost anyway. Keep the check
  per-iteration, and attack its cost on escapers instead. The likely cause
  is register pressure (saved dz and n per lane) lowering occupancy; a
  cheap index-first compare is worth a try. Other candidates: per-workgroup retirement
  (a warp runs until its slowest lane finishes), a CPU-side rect_in_set or
  Mariani pass that sends only boundary rectangles to the GPU, or fewer live
  registers.

**Quiet-machine re-take** (later the same run; 1-minute load 3.9 at the
start, gpu-probe exit 0; 5 rounds; results/gpu-throughput-quiet.json). The
busy-run picture holds:

| view | wasm pool (7) | G3 prototype, no periodicity | per-iteration periodicity | stride 32 |
|---|---|---|---|---|
| z9-i20000 | 69 ms | 541 | **201** | 739 |
| z11-i20000 | 91 | 307 | 299 | 423 |
| grid-z20-i1600 | 108 | **92** | 105 | 96 |
| z24-i5000 | 79 | 166 | 220 | 227 |
| grid-z28-i50000 | 3438 | **3043 (−11%)** | 4951 | 4090 |

- df32 is 9.3–12 Giter/s, against 60–68 for f32 direct.
- grid-z20 is also slightly faster than wasm without periodicity (92 vs
  108 ms). That view sits inside df32's range, where df32 passes and f32
  perturbation is marginal.
- Per-iteration periodicity is a large win on interior-heavy views and a
  63% tax on the heavy escaper grid. It has to become cheap, or be chosen
  per view, before G3 can turn on anywhere.

**3. Precision: f32 perturbation against the anchor, and against the
truth.**
- gpu-check `--module /bench/page/gpu-perturb.js`, fixed corpus, z13–z45:
  - **user-z28-543f9cfa passes** (5028/4911 balanced flips, the FMA lane's
    re-roll class). df32 direct could not reach z28 at all.
  - user-z37 and user-z38 pass. user-z38 passes only with the hi+lo orbit:
    with a hi-only orbit it failed on sign balance (+2081/−921), because f32
    rounding of Z_n is common to every pixel and shifts the whole tile one
    way.
  - user-z14-b86f9dbc and user-z20 sit on their budgets (quantile drift
    2.09%, budget 1.5%; tile KS 0.0102, budget 0.01). The verdict flips
    between runs, so they are marginal re-rolls. These depths are df32's
    range anyway.
  - user-z44 fails on sign balance (+6797/−14450, zero flips, ≤ 4 f32 ulp).
- Holdout (seed 2026-11-15, 80 views, z25–z45): **48/80 pass**. z25–z27
  pass 13/13. z28–z31 pass 14/18. Failures rise with depth from there: by
  z41–z45, 12 of 15 fail. Almost every failure is a sign imbalance with few
  or no flips.
- **gpu-truth settles which side is biased** (400–600 sampled escapers per
  view; "exact" means equal to the f32-rounded truth):

  | view | anchor exact, signs | GPU exact, signs |
  |---|---|---|
  | hold-z28-031d9444 | 398/400, +0/−2 | 357/400, +24/−19 |
  | hold-z30-38f46158 | 598/600, +0/−2 | 553/600, +24/−23 |
  | hold-z31-4ec8173a | 499/600, +41/−60 | 290/600, +168/−142 |
  | hold-z32-71860576 (needle) | 96/400, +194/−110 | 123/400, +156/−121 |
  | hold-z35-5359dffd (needle) | 82/400, +118/−200 | 278/400, +60/−62 |
  | user-z38-ca7e190c | 399/400 | 392/400 |
  | hold-z41-bcbbf087 | 11/400, +259/−130 | 395/400, +2/−3 |
  | user-z44-b1cf403c | 186/400, +140/−74 | 399/400, +0/−1 |
  | grid-z45 view (i6400) | 4/400, 132 counts moved | 190/400, 58 counts moved |

  - **Up to ~z31 the f64-direct anchor is the more precise side.** The GPU
    lane carries a small, mostly balanced error there: f32 pixel deltas and
    an f32 delta recurrence give ~1e-4 to 1e-5 px, against the anchor's
    53 − (zoom + 5) sub-pixel bits.
  - **From ~z35 the anchor is the biased side.** At z41–z45 it has 4–8
    sub-pixel bits left, and its per-pixel f64 coordinate rounding comes
    out one-directional. The GPU kernel is exact on 395–399 of 400 samples.
  - So the anchor-relative sign axis rejects the more accurate renderer at
    depth.
  - **df32's open "z25–z29 bias" (2026-11-13) is df32's own error, not
    the anchor's.** Tested with gpu-truth on three failing holdout views
    (seed 2026-11-13, `--min-zoom 25 --max-zoom 29`, 600 samples each):
    - z26 e010e8c8: anchor 560/600 exact (+18/−22), df32 365/600
      (+129/−106);
    - z27 6243cb91: anchor 505/600 exact (+48/−47), df32 265/600
      (+182/−153);
    - z29 8976c036: anchor 552/600 exact (+23/−25), df32 219/600
      (+163/−218).
    df32's ~48-bit mantissa runs out before f64's does. The 2^-29 cutoff
    stands.
  - Sample caveat: pixels are drawn from anchor escapers, so GPU-interior
    flips are counted but anchor-interior ones are not. On long chaotic
    orbits (grid-z28 at 50k) both sides re-roll against the truth, and the
    truth's own precision is not proven there.

**Held for Ross: how to gate GPU perturbation output at depth.** Today's
gate, the statistical tier against the f64-direct anchor, cannot pass a
perturbation-depth GPU lane at z ≳ 32. That is not because the lane is
wrong: gpu-truth shows it beating the anchor there. The z32+ heavies are
G3's targets (grid-z36, z45/z46, the pf64 grids). Options:
- (a) Judge perturbation-depth GPU tiles against a reference that is
  accurate at depth. Either render the pinned anchor sha through the wasm
  perturbation path at those depths (exact dc, f64 deltas), or gate on
  sampled BigInt truth with budgets on the GPU's own error. Either one
  changes the gate, or adds an anchor rendering mode.
- (b) Keep the gate. G3 then covers only views where it passes against the
  f64 anchor (about z25–z27, light views where the GPU is slower than wasm),
  and stops short of where it is fast.
- Recommended: (a), with gpu-truth's per-view comparison kept as the
  arbiter whenever the two disagree. Moving the anchor or its budgets is
  Ross's call (improve-performance "Held for Ross").

Resolved 2026-11-17 (Ross): option (a), against sampled BigInt truth. See
the 2026-11-17 DIRECTIVE entry.

Separately, within policy, G3 also needs a lower cutoff. In z28–z31 the GPU
carries the small error itself (table above), so its passes against the
anchor there are close calls.

**Next run.**
1. Verify the deploy (still none since 11 Nov). Delete
   `perf/gpu-lane-skeleton` once a deploy of b6aecfb or later is live and
   smoke-tested.
2. On a quiet machine, re-run gpu-throughput. Cut the per-iteration
   periodicity check's cost on escapers; strided checks are ruled out
   above. Also cut the hi/lo orbit's cost (try reading the lo part only
   where Z meets dz).
3. Interior handling for G3: measure a CPU-side rect_in_set/Mariani pass
   that sends only boundary work to the GPU, against brute force.
4. Without a gate decision, G3 can still progress on correctness and speed.
   Its first possible turn-on is a heavy-view class that passes against
   today's anchor; grid-z28-i50000's view passes, but z28–z31 is marginal on
   the holdout, so that needs a wider holdout first.

## 2026-11-16 — MEASURED (no ship): G3 periodicity made cheap (branchless, z28 tax +65% → +16%); the hi/lo orbit's lo is needed only in the multiplier

Machine: Apple M1 Pro (8 cores), on AC power, Chrome for Testing
136.0.7103.94, WebGPU adapter `apple / metal-3` (gpu-probe exit 0), rustc
1.100.0 (stable). Quiet at the start (1-minute load 2.5); a Time Machine
backup and a VM pushed it to 5–10 mid-run, back to 2.9 for the final take.
Every config is interleaved within each round, so the comparisons below
hold, but they are indicative timings, not e2e verdicts; none was needed,
because nothing here changes the client. One Apple GPU; other vendors are
unmeasured.

Deploy check (carried over): the live site's `last-modified` is still
Wed 11 Nov 18:34 GMT, and its worker bundles contain no `requestAdapter`.
b6aecfb (lane switched off) and the four commits since are **still not
deployed**, although Tests and Code Quality pass on every one. This run's
push is LOG and bench only, so the cause is not here; the deploy
environment is Ross's to look at. `perf/gpu-lane-skeleton` (merged) stays
until a deploy is observed.

**New tool:** `bench/src/gpu-periodicity.mjs` renders each of
gpu-throughput's five views (45 tiles of 200 px, one GPU owner, every tile
in flight) once per prototype config, next to the wasm fast lane on 7
workers. It also checks that every periodicity config's values are
bit-identical to the no-periodicity config's (an exact state recurrence is
a true cycle, so the check may only retire pixels that would have used up
their budget). Every config below passed that check: 0 px differ.

**1. A bug in the prototype's strided check, and the 2026-11-15
explanation it invalidates.** gpu-perturb.js saved (dz, n) on every
iteration that was not a check point (`else { savedDz = dz; ... }`, meant
for the first step only). With stride s > 1, each check compared against
the state one iteration earlier, so it could detect only fixed points
(period 1). That, not the lcm(s, p) window argument in the 2026-11-15
entry, is why stride 32 detected almost nothing. With the bug fixed,
strided checks detect cycles but are still no cheaper:

| view (interior) | none | per-iteration (old shape) | stride 4 (fixed) | stride 32 (fixed) |
|---|---|---|---|---|
| z9-i20000 (54%) | 547 | 196 | 201 | 373 |
| z24-i5000 (61%) | 177 | 215 | 225 | 276 |
| grid-z28-i50000 (16%) | 2530 | 4219 | 4128 | 4036 |

ms, 5 rounds (results/gpu-periodicity-v2.json). Even stride 32, which runs
the compare on 1 iteration in 32, costs grid-z28 +60%. So the tax comes
from the check being in the loop at all, not from the compares it runs.

**2. What does not help, on grid-z28 (none: ~2500 ms):**
- index-first compare (`n == savedN` before the floats): slower everywhere
  (z28 4916 vs 4342 ms for the plain per-iteration check);
- deferred start (no saves or compares before iteration 256 or 1024):
  within ±5%, because grid-z28's escapers average ~41k iterations;
- comparing dz as bits instead of as floats: no change.

**3. What does help: loop shape.**
- Peel the uncounted first step out of the loop (no `first` flag) and save
  at power-of-two i (no `nextSave` counter): z28 4201 → 3516 ms.
- Retire a cycle by setting i to the budget and letting the loop's own
  test end it (one loop exit): 3445 → 3236 ms.
- **Branchless** (the default now): the cycle test is part of the exit
  condition, and the save is a `select`: **2923 ms (+19% over none,
  against +65% for the old check)**. It is also the fastest periodic shape
  on every view. Without the peel it is slower (z28 3102, z24 161 vs
  141 ms).

**4. Hi/lo orbit: the lo part is needed only in the multiplier.** The
step reads Z_n as hi + lo in two places: the multiplier t = 2Z + dz and
z = Z_{n+1} + dz. The 2026-11-15 note said lo matters where Z meets dz.
Measured per site:
- **lo dropped from the multiplier** (gpu-check, fixed corpus): 4/8 pass.
  user-z38 fails with +2077/−921, the hi-only orbit's signature from
  2026-11-15. user-z28 fails on interior fraction (0.650%, budget 0.5%).
  **Rejected.**
- **lo dropped from z = Z + dz** (`zLo: false`, now the default): every
  fixed-corpus verdict is the same as with the full hi/lo orbit (5/8;
  user-z38 875 px, +486/−389 both ways). On the 2026-11-15 holdout (seed
  2026-11-15, 80 views, z25–z45) it passes **49/80, against 48/80** for the
  full hi/lo orbit, which reproduced the 2026-11-15 result exactly. The one
  view that changed, hold-z34-b96068b1, now passes. gpu-truth gives
  identical exact counts on user-z38 (392/400), user-z44 (399/400) and
  syn-direct-z30-seahorse (200 of 398 vs 200 of 395). It is 3–7% faster.

**Final take** (load 2.9 at the start, 5 rounds,
results/gpu-periodicity-v5.json; ms for 45 tiles):

| view | wasm pool (7) | G3 no periodicity | **G3 new default** (branchless, lo in multiplier only) | G3 as of 2026-11-15 (quiet re-take) |
|---|---|---|---|---|
| z9-i20000 | 57 | 521 | **126** | 201 |
| z11-i20000 | 84 | 299 | **179** | 299 |
| grid-z20-i1600 | 105 | 96 | **88** | 105 |
| z24-i5000 | 83 | 165 | **134** | 220 |
| grid-z28-i50000 | 2847 | 2426 | **2824** | 4951 |

- The per-iteration check now costs +16% on the heavy escaper grid and
  still cuts interior-heavy views 4×. With it on, G3 ties wasm on grid-z28
  (2824 vs 2847 ms) and beats it on grid-z20 (88 vs 105 ms).
- Light interior-heavy views are still 1.6–2.2× slower than wasm, which
  skips interior work entirely (cardioid test, rect_in_set,
  Mariani–Silver). Those views take only 57–84 ms, though.
- Turning periodicity off wins only on grid-z28, by 14% (2426 vs 2847 ms).
  Choosing per view would take an interior estimate in advance.

**Verdict:** no ship (prototype only; the G3 gate is still held for Ross,
see 2026-11-15). The prototype's defaults are now branchless per-iteration
periodicity and lo in the multiplier only; strided checks are settled
negative on this GPU. `bench/page/gpu-perturb.js` keeps only the strided
shape (for `periodicity` 0 or N > 1) and the branchless one.

**Next run.**
1. Verify the deploy (none since 11 Nov). Delete `perf/gpu-lane-skeleton`
   once a deploy of b6aecfb or later is live and smoke-tested.
2. Interior handling for G3 (now the top G3 speed item): measure a
   CPU-side rect_in_set/Mariani pass that sends only boundary rectangles
   to the GPU, against brute force with branchless periodicity. This is
   the gap on light interior-heavy views, and it would also drop grid-z28's
   remaining +16% check cost on fully interior blocks.
3. Widen the holdout in z28–z31 (G3's first possible turn-on class
   against today's anchor) with the new defaults.

## 2026-11-17 — MEASURED (no ship): GPU Mariani–Silver for G3 — a shallow 20 px block tree halves interior-heavy views at no cost to the heavy grid; the G3 prototype renders the z47/z48 pf64 grids 13–24× faster than wasm

Machine: Apple M1 Pro (8 cores), on AC power, Chrome for Testing
136.0.7103.94, WebGPU adapter `apple / metal-3` (gpu-probe exit 0), rustc
1.100.0 (`rustup update stable`: already current). 1-minute load 1.6–3.9 at
the start of each take. The benchmarks' own workers and a VM pushed it to 5–9
mid-run, and a few sweep takes started at 4–8. Every config is interleaved
within each round, so the comparisons hold, but these are prototype timings,
not e2e verdicts. None was needed, because nothing here changes the client.
One Apple GPU; other vendors are unmeasured.

Deploy check (carried over): the live site's `last-modified` is still
Wed 11 Nov 18:34 GMT. b6aecfb and everything since are still not deployed.
`perf/gpu-lane-skeleton` (merged) stays until a deploy is observed.

**What was built (bench only).**
- `bench/page/gpu-perturb.js`: the G3 prototype has a GPU Mariani–Silver
  mode. `marianiTree` builds a static rect tree per tile shape.
- Each wave is one `ring` dispatch: it computes that level's scheduled
  pixels, but only for rects whose parent split.
- A `classify` dispatch follows each wave. It marks a rect FILLED when its
  whole ring hit the budget, else SPLIT.
- All waves go in one compute pass, with no CPU round trip. A pixel inside a
  filled rect is never written and reads back as interior.
- Two tree shapes:
  - `mariani: true`: wasm's exact tree (`subdivide_tile_streamed`:
    midpoint quadrants, leaf ≤ 8 px);
  - `mariani: [sizes]`: a shallow tree. Rings of fixed-size blocks first,
    then one leaf wave.
- `leafPeriodicity` sets the leaf wave's periodicity on its own.
- gpu-periodicity: `--pool N` times on N devices, each rendering one tile at
  a time (production's shape: one device per worker). `--deep` adds the
  z36–z48 grid-regression views.
- gpu-check: `--lane-options <json>`. gpu-truth: `--variant <wasm build>`,
  to judge another build in the anchor's place.

**Results** (ms for 45 tiles of 200 px; one GPU owner with every tile in
flight; median of 7 rounds unless noted; results/gpu-mariani-*.json):

| view (interior) | wasm (7) | brute force, branchless | wasm's tree | blocks 20 | blocks 20, no periodicity | **blocks 20, periodicity in ring wave only** |
|---|---|---|---|---|---|---|
| z9-i20000 (54%) | 56 | 125 | 206 | 115 | 179 | **112** |
| z11-i20000 (28%) | 86 | 181 | 211 | 141 | 150 | **122** |
| grid-z20-i1600 (9%) | 106 | 103 | 117 | 100 | 97 | **106** |
| z24-i5000 (61%) | 84 | 134 | 94 | 68 | 69 | **66** |
| grid-z28-i50000 (16%) | 2940 | 2714 | 3755 | 2748 | 2464 | **2424** |

The wasm's-tree column is from results/gpu-mariani-once-v1.json (5 rounds).

Production shape (`--pool 7`, 5 rounds): brute force → blocks 20 with
ring-wave periodicity gives z9 124 → 113 ms, z11 176 → 120 ms, z20 106 → 99 ms,
z24 131 → 79 ms and grid-z28 2429 → 2508 ms (+3%, against −11% with one owner).

What the sweep taught:
1. **wasm's own tree loses on the GPU.** It has six dependent waves per
   tile, and each wave waits for its slowest pixel while the GPU sits mostly
   idle. Seven devices do not hide that: the pool-7 numbers match one owner,
   so dispatches from different devices do not overlap usefully on this
   GPU. grid-z28 went 2.7 → 4.5–4.7 s with that tree.
2. **List each pixel once.** The first shallow trees re-listed ring pixels
   in the leaf wave, where they exited at once. That left idle lanes in every
   row, and grid-z28 paid +14%. Every ancestor of an active rect was active,
   so an earlier ring's pixels are always computed first. Listing each pixel
   only at its first level removed the tax (blocks 20: 2801 → 2728 ms).
3. **Block size: 12–25 px are close.** Two-level trees ([40, 20],
   [50, 25], [100, 25], [200, 25]) cost grid-z28 +10–25% for no gain
   elsewhere.
4. **Periodicity in the ring wave only.** The fills retire interior blocks,
   so the leaf wave can drop the check, which removes its tax on escapers:
   grid-z28 2748 → 2424 ms. The ring wave keeps the check: interior ring
   pixels must finish before a block can fill, and without it z9 costs
   +60%.
5. **A workgroup-local fill loses** (one 256-thread workgroup per 16–50 px
   block: ring, barrier, then fill or compute; one dispatch per tile). It
   lost everywhere: grid-z28 3081–4824 ms, z9 133–330 ms. Each block runs
   its ring and inside in series, and fewer threads are in flight. Removed
   from the prototype.

**Output.**
- **The fills change nothing the gate can see.**
  - Fixed corpus (gpu-check, z13–z45): blocks 20 gives the same per-case
    result as brute force on every line, 5/8 pass.
  - Holdout seed 2026-11-15, 80 views, z25–z45: identical, 49/80 for both
    (also matching 2026-11-16).
  - Fresh holdout, seed 2026-11-17, 60 views, z13–z24: 48/60 for both. One
    failing view (hold-z19-e7381ec6) moved by 5 fill flips, toward the
    anchor (flip imbalance 72 → 67; the anchor fills too).
- Every GPU A/A pair is identical: 0 nondeterministic out of 184 renders.
- Against brute force, 0–5 px differ per 45-tile grid. That is wasm's
  accepted speck-fill class.

**Deep views** (`--deep`, 1–3 rounds; precision past ~z32 is still held
for Ross):

| view (interior) | wasm (7) | brute force | blocks 20, ring-wave periodicity |
|---|---|---|---|
| grid-z36-i51200 (11%) | 208 | 306 | 296 |
| grid-z45-i6400 (0%) | 152 | 126 | 129 |
| grid-z48-i48000 (6%) | **15694** | 1238 | 1247 |
| grid-z47-i50000 (26%) | **56433** | 2408 | 2315 |

These two pf64 grids are the "irreducible ~45 s exact work" verdict that
the 2026-11-12 directive re-opened. With f32 deltas they take 1.2–2.3 s on
this GPU.

**Precision at pf64 depths: an open question for the next run.**
- At z ≥ 46 the anchor build renders through wasm perturbation, not f64
  direct, so gpu-check can judge these views as they are. With `--force`,
  the prototype passes 4 of 10 corpus views at z47–z48 and fails 6:
  - mostly tile KS or sign balance;
  - user-z47-953fa585 fails at +1102/−237.
- gpu-truth then shows the wasm side as the one off the BigInt truth.
  Judged with the current build (`--variant relaxed-now`), the result is
  identical to the anchor's:

  | view | wasm exact, signs, counts moved | GPU exact, signs, counts moved |
  |---|---|---|
  | user-z47-953fa585 (300 samples) | 0/293, +46/−247, 69 | 114/293, +80/−99, 16 |
  | z48-i800 (0.3326…, 0.5745…) | 0/300, +125/−175, 71 | 139/300, +76/−85, 6 |
  | z48-i20000 (−0.8288…, −0.1890…) | 0/200, +93/−107, 120 | 21/200, +81/−98, 51 |

- At 800 iterations a 208-bit truth cannot have lost its precision to chaos,
  and wasm's deltas are f64. So 0 exact pixels is not plain rounding.
- **Checked later this run (code reading, after the first push): it is not a
  grid offset.**
  - wasm's `PerturbedFrame::pixel_dc_f64` and the prototype use the same
    formula: first offset + step × column, then ldexp by −zoomOffset.
  - gpu-truth renders the anchor and the GPU from one `caseToWasmArgs`
    payload, so both get the same geometry.
  - What remains: the pf64 iteration itself (rebasing, reference-orbit
    rounding, stream kernel), its escape-count convention, or its smoothing.
    The GPU prototype matching the truth on 114–139 of 300 pixels argues
    against a convention mismatch shared by all three.
- It is invisible at screen scale, but it decides how every pf64-depth GPU
  verdict reads, and it may be a real wasm-lane accuracy bug.
- Next step: dump a few disagreeing pixels from the z48-i800 view (wasm
  count and |z| against the truth's, per iteration), and replay
  `perturbed_escape_iterations_f64` natively in a Rust probe test to find
  where the wasm trajectory leaves the truth.

**Verdict:** no ship (prototype only; the G3 gate is still held for Ross,
see 2026-11-15).
- The prototype's default is now blocks 20 with ring-wave periodicity
  (`mariani: [20], leafPeriodicity: 0`). `mariani: false` gives brute force.
- G3's speed position on this GPU:
  - ahead of wasm on grid-z28 (−12..−18% one owner, −12% pool-7), z24
    (−21% one owner, −2% pool-7) and the pf64 grids (13–24×);
  - level on grid-z20 and grid-z45;
  - behind on light views (z9 +100%, z11 +40%) and on grid-z36 (+42%).
- The light views are near the per-tile floor: about 1.3 ms of round trip
  per tile, 45 tiles. Fills no longer explain the gap.

**Next run.**
1. Verify the deploy (none since 11 Nov).
2. Resolve the pf64-vs-truth question above (per-pixel trajectory dump and
   a native Rust replay). It is the precondition for reading any z ≥ 46 GPU
   verdict, and those are now G3's biggest wins (grid-z47 56 → 2.3 s).
3. grid-z36 (GPU 296 vs wasm 208 ms): decompose it (interior 11%; budget
   51,200; which waves, and whether one long pixel sets the tail).

## 2026-11-17 — DIRECTIVE (Ross): gate perturbation-depth GPU output against sampled BigInt truth

Resolves the 2026-11-15 "Held for Ross" item on how to gate GPU
perturbation output at depth. Ross chose option (a), judged against
sampled BigInt truth rather than an anchor rendered through the wasm
perturbation path. The wasm pf64 path is itself off the truth (2026-11-17),
so it cannot serve as the reference there.

- **Where it applies.** The truth tier replaces the anchor as the reference
  only from the depth where the f64-direct anchor stops being the more
  precise side. gpu-truth puts that crossover somewhere between ~z31 and
  ~z35 so far. The first run measures it in pixel spacing, the same unit
  as the direct/perturbation cutoff. Shallower than the crossover, GPU
  output keeps the existing statistical gate against the pinned anchor.
- **What it judges.** Each view's GPU render, on sampled pixels, against
  BigInt truth on the same linspace grid (gpu-truth's method). The sample
  must not be drawn only from anchor escapers, because today's gpu-truth
  sampling then misses GPU-interior flips (2026-11-15 caveat). Sample
  across every pixel, or stratify escapers and interior.
- **Budgets.** The first run proposes them from measurements and logs the
  evidence: an absolute bound on the GPU's own error (counts moved, sign
  balance, exact share), set no looser than the anchor-referenced tier
  on any axis the two share. The truth tier and budgets built that way
  ship within the 2026-11-12 GPU policy. A budget looser than that, or a
  later loosening, is still held.
- **Arbiter.** When the truth tier and a per-view gpu-truth run disagree,
  gpu-truth's full per-view comparison decides, and the disagreement is
  logged.
- **Unchanged.** The pinned anchor, its pin, and the statistical budgets for
  the wasm lanes. The wasm fallback lane stays byte-exact and keeps
  tracking the anchor.

**Consequences.**
- GPU verdicts at z ≥ 46 no longer wait on the pf64-vs-truth question,
  because the GPU is judged against the truth directly. That question
  becomes its own item: a possible accuracy bug in the wasm lane. Fixing
  it would change wasm output, which is still held.
- G3's first turn-on can now target its fast range (grid-z28 through the
  pf64 grids), not just z25–z27.

**Next run.**
1. Verify the deploy (none since 11 Nov).
2. Build the truth tier into gpu-check (a `--reference truth` mode reusing
   gpu-truth's BigInt iteration, with unbiased sampling). Measure the
   anchor/truth crossover in pixel spacing, and propose budgets with
   evidence.
3. Re-judge the G3 prototype on the fixed corpus and holdout: anchor tier
   below the crossover, truth tier above it.

## 2026-11-18 — MEASURED (no ship): the truth tier is built; the anchor/truth crossover is at pixel spacing 2^-37.5 (z33); G3's deep sign failures were its f32 multiplier, fixed by a split step; f64 perturbation emulated in JS matches truth, so wasm pf64's error is a wasm bug

Machine: Apple M1 Pro (8 cores), on AC power, Chrome for Testing
136.0.7103.94, WebGPU adapter `apple / metal-3` (gpu-probe exit 0), rustc
1.100.0 (`rustup update stable`: current). 1-minute load 1.8–3.7 at the
start of each correctness run; the speed table below started at 8–10 (my own
truth workers had just finished) and has no A/A pair, so its numbers are
**indicative only**. Nothing here changes the client, so no e2e verdict was
needed. One Apple GPU; other vendors are unmeasured.

Deploy check: the live site's `last-modified` is now Wed 18 Nov 01:33 GMT, so
a deploy after 11 Nov has been observed. `perf/gpu-lane-skeleton` (merged into
`main` 2026-11-14) is deleted. The 2026-11-17 directive commit (6bb5159) had
been committed but not pushed; it goes out with this entry.

**What was built (bench only).**
- `src/truth.mjs`: BigInt truth for tile pixels, on the exact linspace grid
  the lanes render (f64 offsets converted exactly, the step as an exact
  rational), zoom + 160 fraction bits, smoothed exactly as lib.rs
  `smoothed_escape_value` (radius 3). Interior shortcuts are exact for the
  truncated fixed-point map: closed-form cardioid / period-2 bulb with an
  absolute margin, and Brent cycle detection on exact state equality. The
  work fans out over 7 worker threads and is cached in
  `results/truth-cache`. A whole 200 px tile costs 1–72 s (user-z28-i50000
  is the worst at 72 s); 1000 samples cost 0.05–1.8 s.
- Convergence check: 400 extra bits instead of 160 give identical f32 values
  on 2000 of 2000 sampled pixels of user-z48-85c3859b (i800) and
  user-z28-543f9cfa (i50000, the most chaotic heavy view).
- `gpu-check --reference truth|auto`: by default truth for **every pixel**
  of the tile (no sampling bias at all, so GPU-interior flips are seen), and
  the **same statistical tier with the same budgets**, truth as the
  reference. The anchor's own error against the same truth is printed beside
  the GPU's. `--samples N` judges a uniform sample on the non-spatial axes
  only (exploration, not gate runs). `auto` switches tier at truth.json's
  `crossoverSpacingLog2`. Results carry re/im so holdout views can be
  replayed.
- `bench/truth.json`: crossover −37.5, sample seed, `extraBudgets: null`.
- `src/perturb-emulate.mjs`: the G3 step on the CPU with each operation
  rounded to f32 or kept in f64, judged against truth. It reproduces the real
  GPU's sign counts within a few percent: user-z48-85c3859b gives +9987/−12340
  emulated against +9289/−11671 on the GPU, and user-z48-3e744c34 gives
  +14088/−13243 against +14119/−13188. That lets you find which rounding
  causes a shift, with no GPU and no shader compiler involved.
- G3 prototype option `split` (SPLIT_T, below); gpu-periodicity config
  `blocks20-ringp-split`.

**The crossover, measured.** Holdout seed 2026-11-18 (60 views, z25–z45)
plus the fixed corpus, every pixel against truth, anchor vs the G3 default
kernel:

| spacing (≈ zoom) | views | anchor passes vs truth | anchor closer than GPU |
|---|---|---|---|
| 2^-30..-32 (z25–z27) | 21 | 21 | 20 |
| 2^-33..-37 (z28–z32) | 9 | 9 | 9 |
| 2^-38 (z33) | 4 | 2 | 1 |
| 2^-39..-41 (z34–z36) | 8 | 5 | 2 |
| 2^-42..-50 (z37–z45) | 18 | 6 | 0 |

The fixed corpus agrees: user-z37 is the last view where the anchor is both
exact and level with the GPU. From user-z38 on, the anchor fails against
truth on sign balance (user-z44: +14441/−6805 over 53% of pixels, while G3
differs on 0.3%). z33 at 200 px is spacing 2^-37.99, so the boundary is set
at **2^-37.5**. A second holdout (seed 2026-11-18b, z13–z45) confirms it: the
two z33 views the anchor tier failed G3 on are views where the anchor itself
fails against truth (+7413/−6327, +8344/−9085), and G3 passes all four z33
views there under the truth tier. This puts the crossover deeper than
2026-11-15's ~z31–z35 guess, at its far end.

**Budgets proposed.** The truth tier uses anchor.json's
`statisticalBudgets` unchanged, on every axis: the same tier, only the
reference swapped. That is no looser than the anchor tier on any shared axis,
so it ships within the 2026-11-12 GPU policy. The directive also asked for
absolute bounds on counts moved and exact share. I propose **none for now**
(`extraBudgets: null`, report only), because the numbers show that no
absolute bound separates a re-roll from a defect:
- On user-z28-i50000 the anchor itself differs from truth on 60% of pixels.
  It moves the counts of 45% of sampled escapers and is exact on 43%. The
  GPU differs on 87% and is exact on 5%. Both pass the tier, because both
  are symmetric chaos re-rolls.
- On user-z14-a8d71690 the anchor moves 15% of escaper counts (f64 has 34
  sub-pixel bits there).
- A bound loose enough for those views would not bind on the smooth views,
  where the sign axis already catches a 1-ulp systematic shift (below).

A later run can add an absolute bound scaled by view chaos. Tightening is in
policy.

**G3 re-judged, and why its deep views failed.** At pf64 depths with the
default kernel, every failing view failed on sign balance alone, and they
were smooth low-chaos views (zero flips, ±1-ulp deltas). user-z48-85c3859b is
an example: GPU values one ulp low on 4599 pixels and one ulp high on 2918.
The emulator finds the cause by rounding one operation at a time:
- **f32 multiplier t = 2Z_hi + (2Z_lo + dz)** (kept in f64: z48-85c goes from
  +10036/−12259 to +10581/−10724, and z85 from +118/−150 to +68/−66);
- not dc, the products, the dz sum or z = Z + dz (each within noise).

The mechanism: while |dz| ≪ ulp(2Z) (deep views, early iterations), the
rounding of t drops Z_lo the same way for every pixel. That is a coherent
error injected every iteration, and the sign axis is built to catch exactly
that.

**The fix, `split`:** dz' = 2Z_hi·dz + ((2Z_lo + dz)·dz + dc), in that order.
On the real GPU it needed a second opaque barrier: Metal reassociated the sum
to (a + b) + dc, which drops b coherently again. The emulator's `abfirst` mode
reproduces that failure (+10239/−11896).

| run | default kernel | split |
|---|---|---|
| fixed corpus, `--reference auto` (covered z13–z45) | 6/8 | **8/8** |
| holdout 2026-11-18b, auto (80 views, z13–z45) | 62/80 | **75/80** (77/80 at −37.5) |
| — anchor tier (z13–z32) | 50/65 | 60/65 |
| — truth tier (z33–z45) | 12/15 | 15/15 (19/19 at −37.5) |
| holdout 2026-11-18, truth tier, z33–z45 (30 views) | 15/30 | **25/30** |
| holdout 2026-11-18, vs truth, z25–z32 (30 views) | 26/30 | 28/30 |
| fixed corpus z47–z60 vs truth (13 views, outside coverage) | 10/13 | **13/13** |

- GPU A/A: 0 nondeterministic renders across every run above.
- For reference, the anchor itself passes 13/30 against truth on the z33–z45
  views of the 2026-11-18 holdout.
- Still failing with split:
  - three shallow views at z14–z15 (anchor tier: sign balance and tile KS),
    near G3's lower bound;
  - five views at z33–z44: hold-z33-48f2fadc (i200), hold-z38-11acebba
    (i10000), hold-z43-a5595821 (i3200), hold-z44-9792e004 (i4096),
    hold-z44-bb803fe6 (i200);
  - user-z85-c163744e (outside coverage), +48/−141.
- hold-z43-a5595821 sits near the 0.25 cusp, which is parabolic: plain f32 is
  balanced there (+4983/−4934 emulated) and split leans (+2208/−3653). Slow
  parabolic drift rounds onto dz the same way for every pixel. Each step
  form has its own coherent-rounding class, so a full fix needs df32 dz in
  some form, or a per-class choice.
- `dcLo` (propagating the lo part of the f32 pixel offsets) was tried first
  and **changed nothing** (z48-85c: +9288/−11658 vs +9289/−11671). It is
  removed. dc rounding is not a cause.

**Speed of split** (indicative, load 8–10 at start, no A/A; 45 tiles, one
GPU owner, median of 5, `results/gpu-split-speed.json`):

| view | default | split | Δ | wasm (7 workers) |
|---|---|---|---|---|
| z9-i20000 | 112 | 128 | +15% | 58 |
| z11-i20000 | 124 | 147 | +19% | 87 |
| grid-z20-i1600 | 97 | 108 | +11% | 111 |
| z24-i5000 | 66 | 76 | +16% | 81 |
| grid-z28-i50000 | 2444 | 2906 | +19% | 2884 |
| grid-z36-i51200 | 304 | 355 | +17% | 198 |
| grid-z45-i6400 | 131 | 142 | +9% | 152 |
| grid-z48-i48000 | 1252 | 1508 | +20% | 15251 |
| grid-z47-i50000 | 2301 | 2817 | +22% | 44874 |

- The extra complex multiply costs +9..+22%. On grid-z28 that turns G3's lead
  over wasm into a tie.
- At pf64 depths it hardly matters: the deep grids stay 10–16× faster than
  wasm.
- So the natural shape is split where the truth tier judges (z ≥ 33), and
  the default kernel shallower, where it passes the anchor tier as often
  (60/65 vs 50/65 says split helps there too, so measure both before
  choosing).

**wasm pf64 accuracy (an item of its own, wasm lane).** The emulator in
`f64` mode is the same perturbation algorithm, rebasing included, in double
precision. On user-z48-85c3859b it matches truth on **39,931 of 40,000**
pixels (+32/−37, 2 counts moved). wasm pf64 on the same view is exact on 1
of 2000 samples and moves 28% of counts. So the algorithm is sound and the
wasm implementation departs from it somewhere. The emulator is now the
reference to diff wasm against. It is not a grid offset (2026-11-17). Next,
step a disagreeing pixel through `perturbed_escape_iterations_f64` (Rust
probe test) beside `perturb-emulate.mjs f64`, and compare per iteration.
Fixing it changes wasm-lane output, so the fix itself is held for Ross.

**Adversarial review** (fresh Opus subagent, read only). It confirmed:
- truth's geometry, escape test, counting and smoothing against lib.rs and
  perturbation.rs;
- the soundness of the interior shortcuts;
- the sampler, the reference-first argument order, and SPLIT_T's algebra
  and barriers.

Its findings, all fixed:
- `--samples NaN/0` sampled nothing, passed every axis, and could cache an
  empty file under the whole-tile key. It is now validated, the key says
  `all`, the row count is checked, and the cache write is atomic.
- `auto` sent z33 (2^-37.99) to the anchor tier at a −38 cutoff. That is why
  the boundary is −37.5.
- `--min-zoom` alone kept the holdout's max of 31 and silently dropped the
  deep corpus.
- A worker exiting without a result hung the run. Workers now run only when
  flagged as truth jobs.
- Whole-tile output printed the sampled verdict beside the deciding one;
  only the deciding verdict is printed and stored now.
- Sampled verdicts use floors calibrated on whole tiles, so they are looser.
  A run with `--samples` now always exits 1: it is exploratory, never a gate.

Its risk on precision was answered by a second convergence check, 400 vs 160
extra bits on 1000 samples each of user-z48-f36112fd (i50000),
user-z48-0a309fb2 (i48000), user-z47-fb5f0315 (i50000) and the near-cusp
hold-z43-a5595821. 0 differ on all four.

Its point that the truth tier has no absolute bound yet is the
`extraBudgets: null` proposal above. Nothing ships on it yet, so it stands as
a proposal **for Ross to confirm or replace** when G3's first turn-on comes
up.

**Verdict:** no ship. This is bench tooling and a prototype kernel option:
the client is unchanged, and so are the anchor, its pin and every budget. The
truth tier and its −37.5 crossover are in place for G3's verdicts.

**Next run.**
1. Start G3's client port for the truth-tier range (z ≥ 33 at 200 px, in
   pixel spacing): the reference orbit in the worker, the split step, the
   shallow Mariani tree; lane-check; turned off first. The pf64 grids are the
   prize (grid-z47 45 s → ~2.8 s on this GPU).
2. Or first, if the deep residuals matter more: the parabolic-drift class
   (hold-z43-a5595821) and the four other z33–z44 residuals. Try
   perturb-emulate on each before touching the shader.
3. wasm pf64 accuracy: the per-iteration diff against the f64 emulator.

## 2026-11-19 — SHIPPED (switched off): G3 GPU perturbation kernel ported into the client WebGPU lane; lane-off verdict holds

Routine run. Machine: Apple M1 Pro (8 cores), on AC power, Chrome for Testing
136.0.7103.94, WebGPU adapter `apple / metal-3` (gpu-probe exit 0 before
every gate and timing run), rustc 1.100.0 (`rustup update stable`: current).
Harness `PRODUCTION_DEFAULTS` match the production config. One Apple GPU;
other vendors are unmeasured. The working tree held an untracked
`.claude/launch.json` (a preview config from Ross's 18 Nov session); it does
not touch builds or benchmarks, so it was left alone and not committed.

**What changed (client, lane still off).**
- New `client/js/gpuPerturb.js`: the G3 prototype
  (`bench/page/gpu-perturb.js`) with the options its verdicts were taken
  on: split multiplier step, Z's hi part only in z = Z + dz, branchless
  Brent periodicity in the ring waves, none in the leaf wave, 20 px block
  tree. BigInt reference orbit at the view origin, cached per worker;
  output, readback and delta buffers reused and regrown; block trees cached
  per tile shape (at most 4, evicted ones destroyed).
- `gpu.js` routes each request: pixel spacing ≥ 2^-29 to df32 (unchanged),
  2^-65.5..2^-37.5 (z33–z60 at 200 px) to the perturbation kernel, the
  z25–z32 gap and everything else to wasm. The lane object gains
  `covers()`, so a device whose perturbation pipelines fail keeps df32 and
  sends perturbation-range tiles to wasm. GPU tiles report the tier wasm
  would (pf64 below 2^-50).
- `worker.js` warms each kernel at 200 px in `configureLane`, each in its
  own try.
- Production never sends `configureLane` with `gpu` (only the
  localhost-only `?lane=gpu` switch does), so no production load runs any
  of this. The service worker precaches the new chunk, as it does gpu.js.

**Port fidelity.** Holdout seed 2026-11-19 (40 export views, z33–z60), the
client module against the prototype (`--module /bench/page/gpu-perturb.js
--lane-options '{"split":true}' --force`): the GPU-vs-truth stats are
identical on 40/40 views. GPU A/A: 0 nondeterministic renders.

**Gates.**
- `gpu-check --reference auto` (fixed corpus, client module): 25/25 covered
  cases pass (df32 z ≤ 24 against the anchor; G3 z37–z48 against truth
  for every pixel). Re-run after the review fixes: identical, 44/44 rows.
- Holdout seed 2026-11-19, z33–z60, truth tier: **34/40**. Failing:
  - hold-z34-d5b8120a: quantile drift 1.69% (budget 1.5%);
  - hold-z38-11acebba: sign +12398/−13265 (already failing 2026-11-18);
  - hold-z41-13c8c542: sign +1/−67 on 68 px;
  - **hold-z41-c1ae634a: 3640 one-directional interior→escaper flips, one
    blob, 9.1% of the tile.** A new failure class for G3, not a re-roll;
    decompose it (perturb-emulate, gpu-truth) before any turn-on;
  - hold-z46-53cca7fb: sign +395/−106;
  - hold-z48-9493243b: sign +1842/−1467.
  These are kernel residuals, not port bugs (the prototype gives the same
  numbers). They block turning the lane on, not landing it off.
- lane-check on exp-dist, 45/45 tiles each, 0 page or console errors:
  - all-GPU: z48-i800 (pf64 depth), z38-i13400 (cusp), z5;
  - all-wasm: `lane=wasm`, `--no-gpu`, each of `gpuFail=shader|lost|tile`,
    and an uncovered z28 view.
  `gpuFail=tile` is all-wasm by design (every render after the first
  throws; the first is a warmup).
- client typecheck, lint, format:check, test (92 cargo tests pass, 4
  ignored) and build pass; `npm run verify-e2e` 8/8 on the fresh
  client/dist.
- The verdict runs below rendered **0 GPU tiles** on every pass of every
  variant: direct evidence that a load without the parameter never routes
  to the GPU.

**Harness finding: build both dists the same way.** The first exp-dist was
the in-tree build, and its wasm differed from the `--ref` worktree build of
the same Rust source (the two module wasms were 407,004 and 411,526 bytes
in-tree, 412,166 and 416,728 from the worktree; cause not traced). Rebuilt with `build-dist.mjs exp-dist --ref 88cb890`, all
three dists' wasm files are byte-identical (sha-1 checked), so the verdict
compares client JS only. Invocation 1 used the in-tree exp-dist and is void
anyway. Lesson: for a lane-off or JS-only verdict, build exp-dist with
`--ref <commit>` too, and diff the wasm hashes before timing.

**Lane-off verdict.** `run-e2e --variants base-dist,base-dist2,exp-dist`,
base dists at the merge base a359453, exp-dist at 88cb890, wasm identical.
Four invocations, load ≤ 4.0 at each start:
- v1 is **void**: its A/A pair flagged grid-z20 (+6.2%), and it used the
  in-tree exp-dist (results/e2e-g3off-v1.json).
- v2, v3 and v4 are valid (results/e2e-g3off-v{2,3,4}.json): no A/A flag.
- exp-dist: one case significant once, grid-z48-i800 +5.9% in v2 only
  (−1.4% in v3 and −0.3% in v4). It was not slower in two runs, so under
  the verdict protocol it is not a regression. No other case was
  significant in either direction.
- 0 GPU tiles on every pass.

Medians across the three valid runs, base → exp. The cold change is listed
per run.

| case | base → exp (median of run medians) | change | cold v2 / v3 / v4 |
|---|---|---|---|
| grid-z36-i51200 | 437 → 427 ms | -2.5% | -15.4 / -13.7 / -6.6% |
| grid-z45-i6400 | 383 → 385 ms | 0.6% | -13.7 / -2.4 / -6.3% |
| grid-z20-i1600 | 259 → 257 ms | -1.0% | -2.1 / 5.9 / 4.0% |
| grid-z48-i20000 | 1717 → 1735 ms | 1.0% | -8.6 / -4.3 / 5.4% |
| grid-z47-i50000 | 45614 → 45485 ms | -0.3% | 0.4 / -2.4 / 1.7% |
| grid-z48-i48000 | 15088 → 15112 ms | 0.2% | -1.3 / 1.2 / 1.2% |
| grid-z28-i50000 | 3141 → 3216 ms | 2.4% | 0.4 / 2.9 / -0.6% |
| grid-z259-i1600 | 1072 → 1095 ms | 2.2% | 13.8 / 3.5 / 4.7% |
| grid-z48-i800 | 713 → 704 ms | -1.4% | -16.8 / -1.7 / -8.0% |
| grid-z85-i200 | 449 → 444 ms | -1.3% | 8.4 / 2.2 / 3.9% |

None of this is a speed-up, and none was expected: the gate for a
switched-off lane is "uncovered views byte-identical and as fast", and it
holds. The lane-off client adds one lazy chunk (gpuPerturb.js, loaded only
with the lane on); wasm sizes unchanged (407.0 KiB).

**Verdict: shipped, switched off** (lane code landing off is pre-approved
under the 2026-11-12 GPU policy; no view class is turned on, nothing held).

**Adversarial review** (fresh Opus agent, read only). No difference from the
prototype that changes output for any input the client sends; no buffer
lifetime, leak or concurrency bug (one tile in flight per worker; configureLane
completes before the worker joins the pool); routing, tier and return shape
correct; production unchanged. Fixed in this ship:
- a perturbation-pipeline failure used to destroy the device and take df32
  with it; now it costs only perturbation coverage (`covers()`);
- the perturbation warmup was 64 px and ran only if df32's warmup succeeded;
  now 200 px, in its own try;
- stale comments (anchor-only judging, "step for step", the coverage
  evidence, the work cap's df32-only reasoning).

Its three risks are the **must-fix list before any view turns G3 on**
(now in the backlog):
1. dc offsets are f32 from the view origin, and the origin does not move on
   pan, so a tile ≳2^17 px from it quantizes columns coherently (≈2^23 px
   away, half a pixel). Every gated view sits near its origin. Measure, then
   route far tiles to wasm or carry dc as hi + lo.
2. `GPU_MAX_WORK = 2^32` was sized for df32; the split step costs more per
   iteration. Re-measure it, or chunk the dispatch.
3. Coverage past the evidence: the holdout residuals above, and
   supersampled/high-DPI shapes, which move the zoom window and were never
   gated.

**Next run.**
1. Decompose hold-z41-c1ae634a's flip blob (perturb-emulate first).
2. Measure the far-from-origin dc error (must-fix 1) and the worst-case
   split-step dispatch time (must-fix 2).
3. Then the first turn-on candidate: G3 for z ≥ 46 (the pf64 grids, 10–16×
   faster in the prototype) once 1–2 are answered, with its own holdout.
4. wasm pf64 accuracy (per-iteration diff against the f64 emulator) stays
   open; its fix is held.

## 2026-11-20 — SHIPPED (switched off): G3 escape test against an exact per-orbit margin (hold-z41-c1ae634a fixed); far-from-origin error is the f32 delta, not dc

Routine run. Machine: Apple M1 Pro (8 cores), on AC power, Chrome for Testing
136.0.7103.94, WebGPU adapter `apple / metal-3` (gpu-probe exit 0 before
every gate and timing run), rustc 1.100.0 (`rustup update stable`:
unchanged). Harness `PRODUCTION_DEFAULTS` match production. One Apple GPU;
other vendors are unmeasured. The untracked `.claude/launch.json` from Ross's
18 Nov session is still there, left alone as before. The machine was busy at
the start (load 6.4, a Time Machine backup), so the run began with
correctness work and took its timing once the load fell below 4.0.

**Decomposition: hold-z41-c1ae634a** (−0.27523282081727984,
−0.7531535254845783, z41, **23 iterations**), the 2026-11-19 "new failure
class" of 3640 one-directional interior→escaper flips. The reference orbit at
the origin escapes at step 23, the same step as nearly every pixel, so the
level line |z_23| = 3 crosses the tile. At that step dz ≈ 3e-9 while
ulp_f32(Z ≈ 2.6) ≈ 2.4e-7, so the f32 `z = Z + dz` drops dz and the escape
test `dot(z, z) >= 9` gives every pixel of the tile the same answer. The GPU
sent the whole tile one way (all escape); `perturb-emulate` (which tests in
f64 on the f32 z) sent it the other way (`split`: 0/36360 escapers kept, all
interior). `f32,z64` (z kept in f64) is exact, which isolates it. Not a
multiplier problem, and not specific to the split step (`gpu` mode fails
too). Any f32 delta kernel hits this whenever dz is still below ulp(Z) when
the pixel escapes: low iteration budgets at depth, where the whole tile
escapes alongside the reference.

**Fix (client/js/gpuPerturb.js).** The escape test is now
m_n + dz·(2Z_n + dz) ≥ 0, with m_n = |Z_n|² − R² taken exactly from the
BigInt orbit's own squares (already computed for the next step) and rounded
to f32: a small number, so f32 holds it to full relative precision. It runs
after n advances and before the rebase (the rebase does not move z), and the
loop exit tests it instead of `dot(z, z)`. One more storage binding (8 of the
default limit of 8 per stage) holds the margins, cached and destroyed with
the orbit buffer. Review follow-up: where dz outgrows Z (only possible at a
rebase, dz ≈ −Z) the margin form cancels |Z|²-sized terms (error ~1e-5 vs
~1e-6), so the rebase branch keeps the rounded-z test there.
`perturb-emulate` gains `margin` (the kernel's test, order and f32 margin),
flip counts in its report, and `--far K` (below).

**Gates** (gpu-check `--reference auto`, client module):
- holdout seed 2026-11-19, z33–z60: **35/40** (was 34/40).
  hold-z41-c1ae634a is now **identical to truth**. The other 39 views'
  GPU-vs-truth statistics (exact, signs, flips) are unchanged, number for
  number, before and after the review fix.
- fixed corpus: 25/25 (unchanged rows).
- GPU A/A: 0 nondeterministic renders in either run.
- The remaining five holdout failures are other classes: the margin flag
  leaves their emulated numbers unchanged. The emulator reproduces two of
  them closely (hold-z41-13c8c542 +2/−66 vs the GPU's +1/−67;
  hold-z48-9493243b +1920/−1570 vs +1842/−1467), so they can be decomposed
  on the CPU.
- lane-check on exp-dist, 45/45 tiles each, 0 page or console errors, with
  `--expect`: all-GPU at the z41 view itself, z45-i800 and z5; all-wasm with
  `lane=wasm`, `--no-gpu`, each of `gpuFail=shader|lost|tile`, and an
  uncovered z28 view.
- client typecheck, lint, format:check, test (92 cargo tests pass, 4
  ignored) and build pass; `npm run verify-e2e` 8/8 on the fresh
  client/dist.

**Must-fix 1 measured: far-from-origin tiles.** `perturb-emulate --far K`
moves the reference origin K tiles (K·200 px on each axis) from the tile
while the tile renders the same region (the shift is dyadic, so the new
origin is an exact decimal), and compares f32 offsets with f64 (`dc64`)
against truth. Three passing holdout views, `split,margin`:

| view | K = 0 | 64 | 512 | 4096 | 32768 |
|---|---|---|---|---|---|
| hold-z41-8440aeca exact / signs | 39721, +121/−158 | 9373, +15276/−15351 | 1261 | 144 | 24, +24557/−15419 |
| hold-z45-b0cd8af6 exact / flips | 11856, 1/2 | 127, 153/141 | 17, 479/511 | 0, 1609/1556 | 2, 3993/3327 |
| hold-z48-f59d4319 exact / flips | 22704, 6/15 | 546, 267/255 | 51, 702/652 | 8, 1285/1297 | 1, 1945/2159 |

With f64 offsets the numbers are the same at every distance (for example
z45 at K = 64: 128 exact, flips 154/137). **So the backlog's guess was wrong:
dc's f32 rounding is not the error, and carrying dc as hi + lo would not
help.** The limit is the f32 delta itself. Its relative precision is fixed,
so a pixel keeps about 24 − log2(distance from the origin in px) sub-pixel
bits. That is 17 bits next to the origin, but only ~10 at 64 tiles. Most of
the loss is still balanced re-roll, but by 32768 tiles the signs lean (z41
+24557/−15419). Real use reaches these distances easily: each zoom level
doubles a point's pixel distance from an origin that stays put, so a point
100 px off-centre is 2^17 px away after 17 levels. **Before any turn-on:**
route tiles past a measured distance to wasm, or re-reference (a new orbit
nearer the tile). Measure the distance cutoff with gpu-check, not the
emulator, because the emulator does not run the tier.

**Lane-off verdict.** `run-e2e --variants base-dist,base-dist2,exp-dist`.
Base dists at the merge base fb66237, exp-dist at 9461ea7 (the shipped kernel), all built with
`--ref`. The wasm in all three dists is byte-identical (sha-1 checked), so
the verdict compares client JS only. Load ≤ 4.0 at each start; 0 GPU tiles
on every pass of every variant.
- v1 (results/e2e-margin-v1.json): valid, no A/A flag, no exp-dist case
  significant.
- v2 is **void**: its A/A pair flagged grid-z48-i800 (base-dist2 +4.6%).
- v3 (results/e2e-margin-v3.json): valid, no flag either side.
- v4 (results/e2e-margin-v4.json, taken at 11:40 after the session was
  resumed and the Mac went back on AC power): valid by the protocol (no A/A
  flag), but grid-z20 was noisy in every variant (base 315–539 ms, base2 up
  to 905 ms), so its MADs absorbed the spread; exp-dist's +12.7% there is
  not significant and is noise, not signal.
- No exp-dist case was significant in any valid run. 0 GPU tiles on every
  pass.

Medians across the three valid runs, base → exp; the cold change per run
(v1 / v3 / v4):

| case | base → exp | change | cold v1 / v3 / v4 |
|---|---|---|---|
| grid-z36-i51200 | 432 → 436 ms | 0.9% | -8.8 / -12.6 / -23.8% |
| grid-z45-i6400 | 399 → 399 ms | -0.1% | -2.4 / -7.0 / 2.1% |
| grid-z20-i1600 | 277 → 278 ms | 0.3% | -2.8 / -0.7 / 11.1% |
| grid-z48-i20000 | 1722 → 1770 ms | 2.8% | -6.6 / 2.3 / -0.8% |
| grid-z47-i50000 | 44675 → 45037 ms | 0.8% | 0.8 / -2.9 / 0.6% |
| grid-z48-i48000 | 15119 → 15207 ms | 0.6% | -0.8 / 2.3 / -7.4% |
| grid-z28-i50000 | 3191 → 3232 ms | 1.3% | -1.0 / 0.8 / -11.0% |
| grid-z259-i1600 | 1099 → 1113 ms | 1.3% | 0.4 / 9.5 / 8.7% |
| grid-z48-i800 | 713 → 707 ms | -0.9% | -0.1 / 4.5 / 1.0% |
| grid-z85-i200 | 468 → 475 ms | 1.5% | -4.3 / -2.6 / -4.4% |

As expected for a switched-off lane: no speed-up and no regression. The
change touches only the lazy gpuPerturb.js chunk, which no production load
fetches. wasm sizes are unchanged (407.0 KiB).

**Adversarial review** (fresh Opus agent, read only). No blocking bug.
- NaN/inf: esc can be NaN only when dz is, as dot(z, z) could before.
- The first peeled step, margin indexing (margins[0] = −9; the escaping
  entry is included), Brent periodicity and the leaf wave are correct.
- Fast-math reassociation cannot recover the lost-dz form: dz is a linear
  factor of the 2Z·dz term.
- A pipeline failure at the new binding still falls back cleanly
  (`covers()` → wasm).

Fixed in this ship:
- the rebase-branch precision corner (above);
- the emulator's margin is now rounded to f32 and summed in the kernel's
  order;
- the STEP comment no longer claims an exact identity (Z_lo is dropped from
  2Z_n).

Recorded, not fixed:
- CPU smoothing still uses the rounded z, so pixels that escape on the same
  step share one smooth fraction. Cosmetic: truth's own fractions vary below
  f32 resolution there.
- Bindings 1–8 use the whole default storage-buffer limit. The next binding
  needs `requiredLimits` from `adapter.limits`.
- An out-of-memory on the orbit or margin buffer is cached as an invalid
  buffer. Tiles at that origin then fall back to wasm until the origin
  changes (true of the orbit buffer before this change too).

**Verdict: shipped, switched off.** Lane code landing off is pre-approved
under the 2026-11-12 GPU policy. No view class is turned on, the wasm output
is unchanged, and nothing is held.

**Next run.**
1. Must-fix 1 is now a routing question: measure, with gpu-check on shifted
   tiles, the origin distance at which G3 stops passing, then route past it
   to wasm (or prototype per-tile re-referencing and compare).
2. Must-fix 2: the worst-case split-step dispatch time against the 2^32
   work cap.
3. Decompose hold-z41-13c8c542 and hold-z48-9493243b on the CPU
   (perturb-emulate reproduces both).
4. Then the first turn-on candidate: G3 for z ≥ 46 at near-origin tiles.

## 2026-11-25 — SHIPPED (switched off, verdict 2026-11-26): G3 references each tile at its own centre (far-from-origin accuracy fixed); split-step work cap measured safe

Routine run. Machine: Apple M1 Pro (8 cores), on AC power, Chrome for Testing
136.0.7103.94, WebGPU adapter `apple / metal-3` (gpu-probe exit 0 before
every GPU run), rustc 1.100.0 (`rustup update stable`: unchanged). Harness
`PRODUCTION_DEFAULTS` match production. One Apple GPU; other vendors are
unmeasured. **The machine was busy for the whole run** (load 5.9 at the
start with no bench work running: a virtual machine at ~75% CPU, fseventsd,
a Time Machine backup, a simulator), so no timing verdict was taken. This
run did correctness work and measurements that need no quiet machine.
Branch `perf/g3-far-reference` (pushed), commits aee0e8b and 74810e0.
Valid verdict invocations: **3 of 3** (v1 2026-11-25 02:58; v2 and v3 in the
2026-11-26 run, see the end of this entry). Runs that found the machine busy:
the 2026-11-25 one.

**Must-fix 1 measured with the gate, not the emulator.** `gpu-check --far K`
(new: moves the view origin K tiles left and up of the tile while the tile
renders the same region; the shift is dyadic, so exact) on the 2026-11-19
holdout (40 views, z33–z60), truth tier, the shipped kernel with its
reference at the view origin:

| K (tiles from origin) | 0 | 1 | 2 | 4 | 8 | 16 | 64 |
|---|---|---|---|---|---|---|---|
| views passing | 35/40 | 30/40 | 27/40 | 30/40 | 29/40 | 24/40 | 25/40 |
| exact pixels (of common escapers) | 62.8% | 50.5% | 43.4% | 36.4% | 29.7% | 23.6% | 15.0% |
| flips | 3698 | 4660 | 5270 | 6023 | 6952 | 8081 | 11019 |

Accuracy falls from the first tile away. A first load at 1600×900 already
has visible tiles up to ~4 tiles from the origin, and the origin moves only
at a Leaflet zoom rebase (MandelbrotMap.ts `rebaseOriginIfNeeded`, Leaflet
zoom > 26 or < 8 with an offset), so a cutoff by distance would leave the
GPU almost nothing. Re-referencing instead.

**Change (client/js/gpuPerturb.js, lane still off).** `referenceBlock` B
(default 1): a tile's reference orbit sits at the centre of the B×B block of
tiles holding it, as an exact fixed-point offset from the origin
(`fixedOffset`), with the pixel dc computed in f64 relative to it. The tile
whose block holds the view origin keeps the origin as its reference
(`referenceTile`). The orbit cache becomes an LRU of 4 (1 with B = 0). gpu.js
passes the option through createGpuLane.

| reference rule | seed 11-19, K = 0 | K = 1, 2, 4, 16, 32, 64 | seed 11-25, K = 0 | seed 11-25, K = 3 |
|---|---|---|---|---|
| view origin (old) | 35/40, 62.8% | see above | 36/40, 63.7% | 23/40, 37.9% |
| tile centre everywhere (B = 1) | 34/40, 62.8% | 34/40, 62.8% each | 31/40, 63.8% | 31/40, 63.8% |
| B = 4 | 33/40, 56.9% | — | — | — |
| **shipped rule: origin in its tile, else tile centre** | **35/40, 62.8%** (= origin, statistic for statistic) | **34/40, 62.8%** (K = 1, 4 run) | **36/40, 63.7%** (= origin) | **31/40, 63.8%** |

- With per-tile references the output at every distance is identical,
  statistic for statistic, to the same rule at K = 0: accuracy no longer
  depends on where the origin is (measured at Leaflet zoom 12, where the
  bench lays tiles out).
- The tile centre passes fewer views than the origin at K = 0 (65/80 vs
  71/80 over two seeds) at the same exact-pixel share. Its failures are
  sign-axis imbalances in other views (for example hold-z48-b69f499d
  +1232/−1223 → +1038/−1419), so the residual coherent bias depends on the
  reference. Plausible mechanism: a chosen point has a long orbit, and a
  tile centre is an arbitrary point whose orbit escapes early. Hence the
  hybrid rule.
- The second seed (2026-11-25) is fresh: the per-tile references were not
  tuned on it.

**Must-fix 2 measured: the 2^32 work cap is safe for the split step.** New
`src/gpu-dispatch.mjs` times single tiles at the cap's edge through the
client lane, alone and with 7 devices at once (every lane warmed first):
- z47 (grid-z47's view) at budget 100000, work 2^31.9, 2^30.9 escaper
  steps: 149 ms alone, 959 ms with 7. That is ≥ 13.8G steps/s, so a tile
  spending the whole cap would take about 0.3 s alone, inside the ~1 s df32
  basis the cap was sized on;
- z48-i100000: 94 / 734 ms;
- cusp views at z40/z50 (budget 100000) and a 512 px tile at i16384: 44–59 ms
  alone, under 360 ms with 7. Mariani fills them.
These are GPU times with the orbit built (what a watchdog sees), not tile
latency. No cap change.

**Per-tile orbit cost (new turn-on item).** A BigInt reference orbit costs
~25–55 ms per 50k iterations in node on this (loaded) machine. It is now
paid once per tile instead of once per view per worker, before the tile
dispatches. Not in any timed path yet, because the lane is off. Measure it
in the first GPU-on e2e run.

**Gates (all on the review-fixed code, 74810e0):**
- `gpu-check --reference auto`, fixed corpus: 25/25 covered cases pass, 0
  nondeterministic renders.
- Holdouts as in the table, 0 nondeterministic renders in any run.
- lane-check on exp-dist (built `--ref 74810e0`), 45/45 tiles each, 0 page or
  console errors:
  - all-GPU with `--expect gpu`: z45-i800 (hold-z41's point), z48-i800, the
    z38 cusp at i13400, z5;
  - all-wasm with `--expect wasm`: `lane=wasm`, `--no-gpu`, each of
    `gpuFail=shader|lost|tile`, and an uncovered z28 view.
  (lane-check defaults `--lane` to gpu, so it cannot test a no-parameter
  load; the e2e verdict runs count GPU tiles for that.)
- client typecheck, lint (the 4 existing warnings), format:check, test (92
  cargo tests pass, 4 ignored) and build pass; `npm run verify-e2e` 8/8 on
  the fresh client/dist.
- The wasm in base-dist, base-dist2 (both `--ref fe38f80`, the merge base)
  and exp-dist is byte-identical (sha-1 checked), so the verdict will compare
  client JS only. wasm sizes unchanged (407.0 KiB).

**Adversarial review** (fresh Opus agent, read only). No code bug: the
imaginary-axis signs, `fixedOffset`'s exactness and shifts, the cache key,
in-flight eviction (one task per worker, buffers destroyed after submit),
GPU memory (~56 MB worst case across 7 workers), B = 0 equivalence, the
warmup, `shiftOrigin`'s exactness and `payloadArgs` were checked and found
correct. Its blocking point was evidence: B = 1 lost to the origin at K = 0
on the fresh seed (31 vs 36/40), which the hybrid rule above answers
(identical to the origin there). Fixed:
- orbit buffers are allocated inside error scopes and not cached on failure
  (previously an invalid buffer stayed cached for the whole view);
- `referenceBlock` must be a non-negative integer (a fractional B made the
  orbit and the dc disagree);
- gpu-dispatch warms every lane before timing (round 1 had included orbit
  builds);
- comments: the dispatch times are GPU times, not tile latency; the
  "same output whatever the origin" claim is scoped to what was measured;
  gpu-check's `--far` note no longer describes distance routing that does
  not exist.

Dismissed: f64 cancellation in `xMin + columnStep·x − offsetRe`. It rounds at
~K·200·2^-53 px, below f32's resolution until K ≈ 2^28, and Leaflet caps K
near 2^26.

**Lane-off verdict, invocation 1 of 3.** `run-e2e --variants
base-dist,base-dist2,exp-dist --out results/e2e-farref-v1.json`, started
02:58 at load 3.79 on AC power, adapter `apple / metal-3`. Valid: the A/A
pair flagged no case, no exp-dist case was significant, and 0 GPU tiles
rendered on every pass of every variant. It is a weak valid run, though:
- the VM kept running through it, so every time is 30–50% above the
  2026-11-20 runs (grid-z47 68 s vs 45 s);
- base-dist2's unflagged spreads reach +9.6% (grid-z45).
If the next two disagree with it, retake it rather than lean on it.

| case | base → exp (v1 medians) | change | cold | A/A (base2) |
|---|---|---|---|---|
| grid-z36-i51200 | 562 → 607 ms | 8.0% | 3.4% | 3.1% |
| grid-z45-i6400 | 552 → 547 ms | -0.9% | -6.4% | 9.6% |
| grid-z20-i1600 | 371 → 411 ms | 10.8% | 19.7% | 8.2% |
| grid-z48-i20000 | 2539 → 2432 ms | -4.2% | -2.8% | -6.5% |
| grid-z47-i50000 | 67926 → 65440 ms | -3.7% | -1.8% | -2.5% |
| grid-z48-i48000 | 21982 → 22019 ms | 0.2% | -1.7% | 1.1% |
| grid-z28-i50000 | 4641 → 4671 ms | 0.6% | -2.2% | -4.1% |
| grid-z259-i1600 | 1558 → 1557 ms | -0.1% | 1.5% | -3.2% |
| grid-z48-i800 | 1002 → 1007 ms | 0.5% | -17.5% | 4.5% |
| grid-z85-i200 | 759 → 727 ms | -4.3% | -6.9% | 4.1% |

None of the changes is significant, including grid-z20's +10.8% (its MADs
are wide in this run). A second invocation would not have finished before
the run's 3 h 45 min mark (the load was back at 9–12 from the VM and a Time
Machine backup at 03:52), so timing stops here.

**Next run.**
1. Take invocations 2 and 3 of the lane-off verdict for 74810e0 on the same
   builds: `run-e2e --variants base-dist,base-dist2,exp-dist` (base-dist and
   base-dist2 at fe38f80, exp-dist at 74810e0, wasm sha-1 identical; check
   their meta.json shas still match and `origin/main` is still fe38f80,
   otherwise rebase and rebuild). Expect no change (only the lazy
   gpuPerturb.js and gpu.js chunks differ) and 0 GPU tiles. Then ship to
   `main` switched off (pre-approved lane code; nothing held).
2. Then the G3 turn-on list in perf-experiment (per-tile orbit cost first,
   with the first GPU-on e2e run of a z ≥ 46 candidate).

**Lane-off verdict, invocations 2 and 3 (2026-11-26 routine run).** Same
builds (base-dist and base-dist2 at fe38f80, exp-dist at 74810e0, meta shas
checked; `origin/main` still fe38f80, so no rebase). rustc 1.100.0
(`rustup update stable`: unchanged). Adapter `apple / metal-3`, gpu-probe exit
0 before each. v2 started 01:16 at load 4.00, v3 at 02:26 at load 3.95, both on
AC power; the VM was still running (~30–150% CPU) but below the gate. Both
valid: the A/A pair flagged no case, no exp-dist case was significant, and 0
GPU tiles rendered on every pass of every variant in all three runs.

Medians across the three runs (each variant's per-run median, then the median
of the three), and the cold change per run (v1 / v2 / v3):

| case | base → exp | change | cold v1 / v2 / v3 |
|---|---|---|---|
| grid-z36-i51200 | 562 → 607 ms | +8.0% | +3.4 / −0.5 / −51.8% |
| grid-z45-i6400 | 552 → 547 ms | −0.9% | −6.4 / +15.7 / +11.8% |
| grid-z20-i1600 | 371 → 411 ms | +10.8% | +19.7 / +16.1 / +20.4% |
| grid-z48-i20000 | 2539 → 2450 ms | −3.5% | −2.8 / +1.1 / −6.2% |
| grid-z47-i50000 | 64666 → 64157 ms | −0.8% | −1.8 / −0.3 / −4.9% |
| grid-z48-i48000 | 21982 → 22174 ms | +0.9% | −1.7 / +2.4 / +3.1% |
| grid-z28-i50000 | 4812 → 4595 ms | −4.5% | −2.2 / +7.3 / +4.9% |
| grid-z259-i1600 | 1627 → 1602 ms | −1.6% | +1.5 / +9.5 / −17.3% |
| grid-z48-i800 | 1097 → 1047 ms | −4.6% | −17.5 / −3.9 / +19.7% |
| grid-z85-i200 | 762 → 731 ms | −4.0% | −6.9 / −20.4 / −44.3% |

Overall geomean exp vs base: v1 +0.6% (A/A +1.3%), v2 +7.1% (A/A −0.1%),
v3 −3.2% (A/A +1.1%). v2 leaned slow on the light grids (z20 +26%, z45 +25%,
z85 +16%, all inside wide MADs) and v3 leaned the other way on the same cases
(+0.5%, −2.2%, −14.7%). The change cannot reach these timings: worker.js is
unchanged, and a load without `?lane=gpu` never imports gpu.js or
gpuPerturb.js (worker.js `configureLane`), so exp-dist differs from base-dist
only in two chunks no timed load executes (wasm sha-1 identical, 407.0 KiB
each). The one consistent lean, grid-z20's cold +16..+20% in all three runs,
is a single cold sample per run on a ~350 ms case, and base-dist2's own z20
cold read +15.4% in v2; watch it in the next verdict on a light grid rather
than read it as a cost.

**Verdict: the lane-off ship holds** (no case significantly slower in any
run). Shipped to `main` switched off: pre-approved lane code, nothing held.

**Next run.** The G3 turn-on list in perf-experiment, first the per-tile
orbit cost with the first GPU-on e2e run of a z ≥ 46 candidate (near-origin
and far tiles alike now), then the reference-choice question (origin vs tile
centre, 71/80 vs 65/80).

## 2026-11-30 — MEASURED (no ship): G3 per-tile orbit cost is small; a longest-orbit reference among five in-tile candidates is not worth its cost

Routine run. Machine: Apple M1 Pro (8 cores), on AC power, Chrome for Testing
136.0.7103.94, WebGPU adapter `apple / metal-3` (gpu-probe exit 0), rustc
**1.100.1** (`rustup update stable`: 1.100.0 → 1.100.1; `build.mjs baseline`
builds, 479.0 KiB, which includes Ross's minibrot-nucleus code from b3b0f9a).
Harness `PRODUCTION_DEFAULTS` match production. One Apple GPU; other vendors
are unmeasured. **The machine was busy for the whole run** (load 5–19: Time
Machine backup, the VM, fseventsd, plus this run's own gpu-check truth
work), so no timing verdict was taken and nothing here is a verdict.
`main-dist` (client dist at b3b0f9a) is built and waiting for the first
GPU-on e2e run.

**Turn-on item 1: the per-tile BigInt orbit cost, measured.** New
`src/gpu-orbit.mjs` lays out the 1600×900 grid as run-grid/run-e2e do,
builds each tile's reference with gpuPerturb.js's own helpers (loaded from
the unmodified source file), and times every orbit in node (min of 2–3,
machine loaded, so an upper bound). referenceBlock 1 (shipped):

| case | references | full-length | median len | sum ms | sum / 7 workers | longest |
|---|---|---|---|---|---|---|
| grid-z36-i51200 | 45 | 5 | 685 | 92–180 | 13–26 ms | 24–39 ms |
| grid-z45-i6400 | 45 | 0 | 1015 | 12–32 | 2–5 ms | 1–7 ms |
| grid-z48-i20000 | 45 | 0 | 1322 | 19–22 | 3 ms | 1–2 ms |
| grid-z47-i50000 | 45 | 8 | 49397 | 747–1306 | 107–187 ms | 30–61 ms |
| grid-z48-i48000 | 45 | 4 | 14803 | 211–474 | 30–68 ms | 13–45 ms |
| grid-z48-i800 | 45 | 0 | 278 | 3 | 0 ms | 0.2 ms |

(ranges: the quieter and the busier of two runs.) BigInt costs ~2.5–3.3 ms
per 10k iterations at the lower load, below the 25–55 ms per 50k that
2026-11-25 quoted. With the origin as every tile's reference (B = 0) a view
pays one orbit (≤ 17 ms). So the per-tile cost is at most ~0.1–0.2 s per
load on the worst real view (grid-z47), against a GPU render of ~2.3 s and a
wasm render of ~45–65 s, and a few ms on the light views. **Orbit sharing
or moving orbits off the critical path is not needed for turn-on.** The
first GPU-on e2e run should still confirm it (the worker's BigInt is the
same V8, but it is untimed in a real load).

**Turn-on item 2: choosing a longer-orbit reference inside the tile.**
Tried on `perf/g3-reference-choice` (deleted; the patch is ~80 lines):
`referenceCandidates` N tried the block centre, then the four points
half-way to its corners (`fixedOffset` generalised to 1/8-tile coordinates,
exact), keeping the longest orbit and stopping at the first full-length one.
The origin's own tile still keeps the origin, so the test is at `gpu-check
--far 3` (tiles referenced away from the origin), `--reference auto`, z33–z60
holdouts of 40:

| seed | origin rule at K = 0 | shipped (1 candidate), K = 3 | 5 candidates, K = 3 |
|---|---|---|---|
| 2026-11-25 | 36/40, 63.7% exact | 31/40, 63.8% | 34/40, 62.9% |
| 2026-11-19 | 35/40, 62.8% | 34/40, 62.8% | 35/40, 62.2% |
| 2026-11-30 (fresh) | 33/40, 62.4% | 28/40, 62.5% | 29/40, 62.0% |
| total | 104/120 | 93/120 | 98/120 |

The 1-candidate run reproduces the 2026-11-25 hybrid result exactly
(31/40, same failing views), so the refactor was output-neutral. Five
candidates pass five more views, but the gain is one view on the untuned
seed, the exact-pixel share falls on every seed, and some views flip the
other way (hold-z48-5484ae43 and hold-z46-abf3dc18 newly fail). It costs
~3.5× the orbit time (grid-z47 sum 4.6 s, ~0.65 s per worker on the loaded
machine, since most candidates there run the full 50k). **Verdict: not
worth it; the shipped rule stays.** The origin's lead (104 vs 93/120) is
not explained by orbit length alone.

**What the holdouts show about turn-on (item 3).** The failures are mostly
z46–z48 views on the truth tier's sign axis, on every seed and under every
reference rule: imbalances of a few percent of the differing pixels with no
flips (for example hold-z48-04963511 +2828/−3150, |Δ| 322 against a
budget of 309), plus one flip-blob view (hold-z48-75eb89aa, blob 42 > 24,
which fails under the origin too). So **no z ≥ 46 class is clean yet**: a
turn-on there would ship views that fail the gate. The residual
small-coherent-bias class at z46–z48 is now the turn-on blocker, ahead of
orbit cost and reference choice. perturb-emulate reproduced two such views
before (2026-11-20); decompose this class there first.

**Next run.** If the machine is quiet: the first GPU-on e2e measurement,
`run-e2e --variants main-dist:wasm,main-dist:gpu --filter grid-z4` (not a
verdict; it times the lane with the per-tile orbits in it and counts GPU
tiles). Either way: decompose the z46–z48 sign-axis residuals
(hold-z48-04963511, hold-z48-b69f499d, hold-z48-5484ae43 from seed
2026-11-25; hold-z48-f59d4319 from 2026-11-19) with perturb-emulate.

## 2026-12-10 — MEASURED, **Held for Ross**: the z46–z48 GPU sign-axis residuals are sub-visible per-tile rounding offsets, not a kernel bias; a magnitude floor on the truth tier's sign axis would clear them

Routine run. Machine: Apple M1 Pro (8 cores), on AC power, Chrome for Testing
136.0.7103.94, WebGPU adapter `apple / metal-3` (gpu-probe exit 0), rustc
1.100.1 (`rustup update stable`: unchanged). Harness `PRODUCTION_DEFAULTS`
match production. One Apple GPU; other vendors are unmeasured. **The machine
was busy for the whole run** (load 4.5–5.8 with no bench work: Time Machine
backup, the VM, SystemUIServer), so no timing was taken; the first GPU-on
e2e measurement still waits for a quiet machine. Tooling on branch
`perf/g3-sign-residuals` (pushed): perturb-emulate flags and a report-only
statistic in tolerance.mjs, described below.

**Question.** The 2026-11-30 entry named the z46–z48 truth-tier sign-axis
failures as the G3 turn-on blocker: small one-directional delta-sign
imbalances with no flips, under every reference rule.

**1. They live in last-ulp deltas.** On the failing views (three seeds),
the GPU's median |Δ| against truth is 0, p90 |Δ| is 1.9e-6..2e-4 iterations,
and counts move on 0–1 pixels: 1–2 f32 ulps of the smoothed value (ulp at
value 128–256 is 1.5e-5). For example hold-z48-791c6c5a fails at +0/−63 with
max |Δ| 1.5e-5; hold-z48-8635e528 at +976/−1360 with p90 |Δ| 0.

**2. They come from the tile-centre reference.** perturb-emulate gained
`centre` (reference at the tile's centre, the client's rule away from the
origin's tile). It reproduces the GPU: hold-z48-04963511 −2.7σ at the origin
vs −4.8σ at the centre (GPU −4.7σ), hold-z48-b69f499d +0.9σ vs −5.5σ. The
final-z rounding (`zlo`, `zexact`: z = Z_hi + (Z_lo + dz), or exact, for the
smoothing only) changes nothing. A rebase onto Z_hi + (Z_lo + dz) instead of
the rounded z (`rebaselo`) fixes b69f499d (−5.5 → +2.0σ) and 04963511 (→
−2.2σ) but not others; per-stage f64 ablations of the split step (`sa64`,
`sb64`, `su64`, `sbc64`, `ssum64`, `dc64`) each fix a different subset, and
only all of them together reach exact.

**3. Their sign is decided by sub-tile rounding, not by the view.** New
`jit=A:B` moves the centre reference by (A, B)/256 tile: the same pixels and
the same truth, different f32 rounding. Over 12 jitters on each of the 20
failing views (shipped split kernel, 240 renders), the sign statistic swings
both ways on the same view (hold-z48-8635e528: −8.1, +7.9, +9.6, +14.9,
−28.7σ; hold-z48-a0caa22f: +13.3 and −12.7σ) and 59/240 fail. A null model
(`noise`: the f64 algorithm with independent unbiased ±2^-24 relative noise
per step) stays within ±1.5σ, so the 4√n budget is right for independent
errors; f32's errors are not independent. A 20×20 px block vote (also new,
emulator only) shows the offset is tile-wide for a given reference (blocks
+5/−93 at one jitter, +86/−8 at another): **a per-tile common-mode offset of
~1 ulp whose sign depends on where the reference sits.** No spatial test can
tell it from a bias; only its size can.

**4. Above 1e-3 iteration the signs balance.** The same 240 renders,
counting only |Δ| > 1e-3: **0/240 fail** the sign axis (for example
+13/−8, +562/−567, +2338/−2256).

**5. The real GPU agrees.** tolerance.mjs now also reports, without gating
on it, the sign counts over |Δ| > 1e-3 (`signPosVisible`/`signNegVisible`,
`signVisibleImbalanceOk`). `gpu-check --holdout 40 --min-zoom 33 --max-zoom
60 --reference auto`, client lane, three old seeds plus a fresh one
(2026-12-10), at K = 0 and K = 3 (`--far`). "Visible" = would pass if the sign
axis counted only |Δ| > 1e-3, every other axis unchanged:

| seed | K = 0 now → visible | K = 3 now → visible |
|---|---|---|
| 2026-11-19 | 35 → 39 | 34 → 39 |
| 2026-11-25 | 36 → 40 | 31 → 38 |
| 2026-11-30 | 33 → 38 | 28 → 39 |
| 2026-12-10 (fresh) | 35 → 40 | 35 → 40 |
| total of 160 | 139 → 157 | 128 → 156 |
| z ≥ 46 views only | 72/83 → 83/83 | 60/83 → 82/83 |

The old-seed numbers reproduce the 2026-11-25/30 runs exactly. What still
fails is another class: hold-z48-75eb89aa (flip blob 42 > 24, also under the
origin), hold-z34-d5b8120a (quantile drift 1.7–2.4%), hold-z37-1e6d666a (tile
KS 0.011–0.012), hold-z36-44ce5b42 (interior Δ 0.575%), and
hold-z36-29d2409e (visible sign too).

**6. What a magnitude floor would cost.** It would stop the sign axis from
seeing a coherent bias smaller than 1e-3 iteration. The pre-split G3 kernel
(the f32 multiplier bias fixed 2026-11-18) is such a bias at z48: hold-z48-
2adf7e9d +18030/−8451 (58.9σ) on all deltas, +434/−415 above 1e-3. At
z33–z45, where that bias was found, the floored axis still flags it on 9 of
64 holdout views (33 on all deltas; the shipped split kernel: 3 vs 7). So
the floor keeps sensitivity at mid depths and gives it up at z46+ for
biases too small to see. The flip, blob, calm, quantile, KS and interior
axes are untouched.

**Held for Ross: the truth tier's sign axis at z ≥ 46.** The f32 G3 kernel
cannot pass the current sign axis reliably at z46–z48 (it fails ~10–20% of
views, at random, depending on where the reference falls), and the per-stage
ablation shows no cheap kernel fix. Removing the offset needs f64-class
arithmetic in most stages of the step. Options:
- **(a) recommended:** the sign axis counts only deltas above a visible
  floor (1e-3 iteration measured here; an ulp-relative floor is the
  alternative for high-iteration views). Truth tier only, the anchor tier
  unchanged. It unblocks z ≥ 46 turn-on (83/83 at K = 0, 82/83 at K = 3).
  It changes a gate, which is held;
- (b) keep the axis, and keep G3 off at z ≥ 46 until a higher-precision
  step exists, which is the depth where G3 is 13–24× faster than wasm;
- (c) a block-level or bootstrap sign test: it does not help, because the
  offset is tile-wide (point 3).

Resolved 2026-12-29 (Ross): option (a), with a floor of 1e-4. See that entry.
Since 2027-01-01 the sign axis is a note and fails nothing, so branch
`perf/g3-sign-residuals` is finished with: do not resume it.

**First GPU-on e2e measurement (not a verdict).** The load fell to 3.2 at
02:15, so `run-e2e --variants main-dist:wasm,main-dist:gpu --filter grid-z4
--rounds 3` ran on main-dist (b3b0f9a; client and wasm unchanged on main
since). gpu-probe exit 0. Every gpu pass rendered 45/45 tiles on the GPU,
every wasm pass 0. No A/A pair and one invocation, so it is a measurement:

| case | wasm → gpu (median, n = 3) | change | cold |
|---|---|---|---|
| grid-z47-i50000 | 48266 → 3943 ms | −91.8% | 51308 → 4413 ms |
| grid-z48-i48000 | 16498 → 2367 ms | −85.7% | 17489 → 2421 ms |
| grid-z48-i20000 | 1776 → 549 ms | −69.1% | 1844 → 546 ms |
| grid-z48-i800 | 709 → 476 ms | −32.9% | 738 → 507 ms |
| grid-z45-i6400 | 404 → 450 ms | **+11.2%** | 506 → 511 ms |

So the per-tile BigInt orbits fit in the e2e time: grid-z47 saves ~44 s a
load, close to the in-page prototype's 56 → 2.3 s once ~1.6 s of
orbits and dispatch is included. grid-z45 (spacing 2^-50, inside the
window) is a tax: ~46 ms slower warm, equal cold. It should become its own
routing question (a spacing or iteration-budget floor for the GPU) before
any z < 46 class turns on. The 1-minute load read 47 right after the run
(the VM again); the run's own medians are tight (±2..±377 ms).

**Next run.** If Ross has answered, act on it (under (a): make the floor a
truth-tier budget in truth.json, rerun the four holdouts, then decompose
the five remaining non-sign failures). Either way, when the machine is
quiet: the first GPU-on e2e measurement, `run-e2e --variants
main-dist:wasm,main-dist:gpu --filter grid-z4` (rebuild main-dist if its
meta sha is not origin/main).

## 2026-12-29 — SHIPPED (issue #58, setting off by default): the GPU becomes an opt-in setting for z46–z60; df32 kernel removed; GPU work split into jobs

Machine: Apple M1 Pro (8 cores), Chrome for Testing 136, WebGPU adapter
`apple / metal-3` (gpu-probe exit 0). One Apple GPU, busy machine (load
9–37), so read the timings below as measurements, not a verdict.

**Decision (Ross, issue #58).** The GPU ships as a setting, "Use GPU when
possible", off by default, instead of being turned on for one view class at a
time without the visitor knowing. Racing the GPU against the CPU, or splitting
a view between them, was considered and dropped for a fixed cutoff.

**What changed.**
- The main thread decides per tile (`gpuSupport.js` `gpuCovers`): power 2,
  standard coloring, 200 px, budget ≤ 100,000, pixel spacing below 2^-50 and
  down to 2^-65.5 (z46–z60). Before, the G3 window started at 2^-37.5 (z33).
  The new start is the wasm's own switch to perturbation, so grid-z45, the
  2026-12-10 tax (+11%), stays on wasm.
- The df32 kernel is gone (4–6× slower than wasm, 2026-11-15), and with it
  `gpu-decompose` and `gpu-throughput`, which patched its source. All are in
  git history.
- The worker starts the GPU on the first tile that asks. `configureLane` and
  the warmups at pool spawn are gone.
- A GPU that won't start, is lost, or makes no progress for 15 s turns the
  setting off; the tile layer re-requests each failed tile from wasm.

**Job splitting.** One submit per tile could run past the ~2 s driver
watchdog on a slow GPU. Work is now cut into jobs of at most 2^30 worst-case
steps, two queued per tile.
- 2^28 made the heaviest tiles 2–3× slower: a job waits for its slowest pixel
  (~26 ms at 100k iterations), leaving the GPU idle.
- At 2^24 without the queue limit, one worker's whole tile blocked the others
  long enough to trip the watchdog falsely. Two queued jobs per tile fixed it.
- gpu-dispatch, one submit → 2^30 jobs: z47-i100000 158 → 185 ms alone,
  890 → 1072 ms with 7 at once; z48-i100000 96 → 150 and 660 → 755 ms;
  cusp-z50 44 → 49 and 307 → 310 ms. A rerun on the final code read
  186/1112, 148/816 and 49/360 ms.
- Estimate, not a measurement: a job takes about 1 s on a GPU 13× slower.

**End to end** (run-e2e, medians).

| comparison | case | change |
|---|---|---|
| GPU on, vs main-dist:gpu (b3b0f9a), n = 3 | grid-z47-i50000 | 3912 → 4305 ms, +10.0% |
| | grid-z48-i48000 | 2405 → 2499 ms, +3.9% |
| | grid-z48-i20000 | 522 → 539 ms, +3.3% |
| | grid-z48-i800 | 466 → 459 ms, −1.5% |
| setting off, vs HEAD (6b6bf8e) | grid-z20, n = 24 | −2.1% (A/A copy of HEAD: −3.4%) |
| | grid-z45, n = 10 | −0.5% |
| | grid-z48-i800, n = 10 | −0.5% |

- The +10% is the price of splitting; wasm took 48.3 s on that case on
  2026-12-10. It is not re-measured here.
- No cold case got slower by more than 8.6% (grid-z47, the same splitting
  cost), so dropping the warmup shows no cost of its own.
- With the setting off there is no measurable change. An earlier n = 10 run
  read +4.8% on grid-z20; the n = 24 run with an A/A copy did not reproduce it.

**Accuracy** (truth tier, z46–z60 holdouts of 40, `--reference auto`): seed
2026-11-19 35/40, seed 2026-11-25 33/40. The JSON is byte-identical before and
after this change, so splitting does not alter output. **The gate still
fails**; the 12 failures are:
- 11 fail only the sign axis and pass when it counts just |Δ| > 1e-3, the
  sub-visible offsets of 2026-12-10;
- hold-z47-611e8c7c also trips KS: a flat tile where every pixel is one f32
  ulp (3e-8) off.

The f64 wasm anchor passes the same gate on 8/40 and 5/40 of these views, with
26.2%/22.2% of pixels exact against the GPU's 73.7%/69.1% and 5.7×/3.3× the
flips (seeds in the order 2026-11-25, 2026-11-19). So the GPU is the more
accurate renderer here.

**hold-z48-75eb89aa**, open since 2026-12-10, looks like a chaotic view rather
than a kernel bug: 55% of its GPU escape counts move, and which renderer
passes depends on where the reference falls. At K = 0 the GPU passes (flip
blob 20, budget 24) and the anchor fails (83); at K = 3 the GPU fails (42) and
the anchor passes (4).

No gate or budget changed in this entry; the next one settles the sign axis.

**Failures checked on the built dist.** lane-check rendered 45/45 tiles with no
page error for: GPU on (45 gpu), forced wasm, z45, z5, no adapter, and `shader`,
`lost`, `start-hang`, `render-hang` (all 45 wasm) and `tile` (7 gpu, 38 wasm).
Killing Chrome's real GPU process mid-render turned the setting off in about
0.1 s and wasm finished the view; it stayed off after a reload, and turning it
back on worked. That test found two bugs the injections had missed, both
fixed: unhandled rejections from queued jobs, and a 7 s delay because the
worker held the news until its wasm tile was done. verify-e2e 8/8, cargo test
103 passed.

smoke-live.mjs used to ignore its URL argument, and test the live site
instead, whenever `--expect-lane` was absent and the URL came first. Fixed.

**Not covered.** No slower GPU, Windows machine, phone or other vendor has run
this; issue #58 asks for the slower-GPU test before release. Tiles over 200 px
(supersampled, high-DPI) are ungated and stay on wasm.

## 2026-12-29 — DIRECTIVE (Ross): the truth tier ignores imperceptible differences; floor measured at 1e-4 iteration, z46–z60 holdouts 398/400

**Ross:** "we can ignore imperceivable differences." This settles the item held
since 2026-12-10. truth.json gains `invisibleDelta`: an escaper within that
many smoothed iterations of truth counts as equal to it before the tier judges
the tile (`ignoreInvisible`, truth.mjs). It applies to every axis, not only
the sign axis, because one-ulp offsets on a flat tile trip KS too
(hold-z47-611e8c7c). Flips always count. Truth tier only: the anchor tier and
every budget are unchanged, and the summary lines still print raw output.

**The floor is 1e-4, not the 1e-3 proposed on 2026-12-10**, because 1e-3 can
be seen. Every escaper of 53 cached truth tiles was shifted by the floor and
recolored with the site's `recolor_tile`, palette window fitted to the tile
(largest channel change, 0–255; all 23 palettes on a quarter of the tiles, two
on the rest):

| coloring | 1e-3 | 1e-4 |
|---|---|---|
| default | 5 | 1 |
| 10 color cycles | 41 | 5 |
| 100 color cycles | 238 | 44 |
| histogram 100% | 255 | 76 |

The extreme settings stretch nearly flat tiles, so no useful floor is invisible
under all of them. That table moves every pixel by the whole floor. The
differences the GPU really makes below 1e-4, on 200 holdout tiles with turbo:
at most 1 level at default and at 10 cycles, 3 with histogram 100%, 5 at 100
cycles.

**Results at 1e-4** (z46–z60, 40 views a seed, gpu-check):

| seed | `--far 0` | `--far 3` |
|---|---|---|
| 2026-11-19 | 40 | 39 |
| 2026-11-25 | 39 | 40 |
| 2026-11-30 | 40 | 40 |
| 2026-12-10 | 40 | 40 |
| 2026-12-29 (fresh) | 40 | 40 |

- Raw, the `--far 0` column was 166/200. Fixed corpus at z46–z60: 13/13.
- The wasm f64 anchor passes 41/200 at the same floor (28/200 raw).
- Left failing, both marginal sign imbalances that pass at the other reference
  position: hold-z48-5bf80650 (+17027/−18027, allowance 749; values reach 5804,
  where one f32 step is 4.9e-4, above the floor) and hold-z48-9f5669a0
  (+333/−185, allowance 91). The floor was not raised to clear them.

**What the gate still catches.** The prototype without `split`, which has the
2026-11-18 multiplier bias, is rejected on 5/40 views against 1/40 with it
(seed 2026-11-25). Synthetic defects on 35 truth tiles, rejected at floor
0 → 1e-4 → 1e-3: uniform shift 2e-4 31 → 31 → 0; shift 1e-3 35 → 35 → 25;
scale by 1 + 1e-6 35 → 32 → 8; 10×10 fill 35 → 35 → 35. A uniform shift below
1e-4 is no longer seen, by design.

## 2026-12-30 — SHIPPED: the GPU setting becomes "Renderer: Auto / CPU / GPU" with no shallow limit; the version shipped on 2026-12-29 could lose blocks on heavy deep views, now detected and made rare; deltas and orbits get their full f32 range

Machine: Apple M1 Pro (8 cores), Chrome for Testing 136, WebGPU adapter
`apple / metal-3`. One Apple GPU. Timings were taken at load 2–12 unless
noted, so read them as measurements, not verdicts.

**The shipped version could draw black blocks.** With "Use GPU when possible"
on, the 2026-12-29 build sometimes left 20 px blocks black, permanently and
with no error. Measured on whole views, seven workers: grid-z47-i50000 3 of 14
loads (8, 26 and 78 black blocks), grid-z48-i48000 0 of 11, grid-z48-i20000 0
of 6. The setting is off by default, and grid-z47 is among the heaviest views in
the corpus.
- **Cause.** macOS aborts a GPU job that keeps the screen waiting. Chrome does
  not tell the page: that job's writes and uploads are lost and later jobs run
  as if nothing happened. The tile then showed whatever the buffer held.
- **Why the gate missed it.** gpu-check draws one tile at a time. The app has
  seven workers sharing the GPU, so a job waits for six others. lane-check did
  load whole views, but only counted tiles and never looked at the pictures.

**Every lost job is now detected** (`gpuPerturb.js`). Each tile has a sequence
number, and every word the shader writes (pixels, block states) carries it.
The second wave also checks that this tile's uploads arrived. After readback
one word with another tile's number, or none, throws "GPU job lost": the
worker drops its GPU buffers and the CPU redraws that tile. The setting stays
as it was.
- With the first, classify, a middle or the last job dropped, or any one
  upload lost, the old kernel returned wrong tiles without an error (22,111 to
  37,635 of 40,000 pixels wrong) and the new one threw in every case where
  there was such a job to drop.
- The sequence number wraps after 32,767 tiles; 32,770 tiles in a row gave no
  wrong pixel.
- Output is otherwise identical to the untagged kernel on 22 views (z1–z195).
  Cost: +0.7–2.1% on heavy tiles, within noise on light ones.

**Job size: 2^30 → 2^28 steps.** Loads with a lost tile / loads (tiles lost),
median ms, seven workers, two jobs queued per tile:

| view | 2^30 | 2^29 | 2^28 | 2^27 | 2^26 |
|---|---|---|---|---|---|
| hold-z26-6af01b00 | 6/6 (88) 4131 | 2/6 (3) 4761 | 0/6 4866 | 0/6 4934 | 0/2 6498 |
| grid-z28-i50000 | 2/6 (2) 4542 | 0/6 4719 | 0/6 5035 | 0/6 6465 | 0/2 10770 |
| grid-z47-i50000 | 3/6 (3) 7191 | 0/6 4701 | 0/6 5032 | 0/6 6346 | 0/2 11033 |
| cusp-z50-i100000 | 1/6 (1) 2419 | 0/6 2523 | 0/6 3039 | 0/6 4755 | 0/2 9317 |
| z28 at i100000 | 1/6 (1) 6931 | 0/6 7839 | 0/6 10981 | – | – |
| z47 at i100000 | 0/6 6402 | 0/6 7447 | 0/6 10594 | 0/6 19081 | – |
| grid-z48-i48000 | 0/6 2537 | 0/6 2583 | 0/6 3212 | – | – |
| grid-z36-i51200 | 0/6 763 | 0/6 858 | 0/6 1028 | – | 0/2 1849 |
| hold-z20-cc05568d | 0/6 1535 | 0/6 1577 | 0/6 1955 | 0/6 2667 | – |

- Queueing one job per tile instead of two did not help: at 2^29 it still lost
  24 tiles over 15 of 30 loads of the z26 view, where 2^28 with two lost none
  in 30. 2^28 has lost nothing in over 150 loads.
- A redraw costs 2–5 s on grid-z47 (4.6 → 6.5–9.8 s with one lost tile) and
  nothing measurable at z26, z28 or the cusp.

**Kernel accuracy, found while testing outside z46–z60.**
- f32 flushes numbers below 2^-126 to zero, which wiped out small deltas:
  from z126 up to 98–100% of a tile was noticeably wrong. Deltas are now
  scaled by 2^100 (worst tile under 8%).
- Orbit values and escape margins were cut off at a fixed 2^-60. They now keep
  f32's full relative precision: tiles on a level line pass 84/84 (were
  56/84) and 42/42 (14/42), minibrots at z124–z126 go from 39–88% noticeable
  to 0.8–1.8%.
- Together about 5% slower on heavy grids.

**Shallow views, gpu-check, no budget changed.** 60 fresh views a band
(seeds `renderer-2026-12-29-<band>` at `--far 0` and `renderer-2026-12-29b-<band>` at
`--far 3`), judged as the gate does; "noticeable" is the share of pixels whose default
color differs from the reference by ΔE > 2.3, median / 90th percentile / worst:

| band | GPU passes | CPU passes | GPU noticeable % | CPU noticeable % |
|---|---|---|---|---|
| z0–2 | 60 | 60 | 0.05 / 0.20 / 0.33 | 0 / 0 / 0.01 |
| z3–8 | 60 | 60 | 0.13 / 0.43 / 1.03 | 0 / 0.01 / 0.06 |
| z9–14 | 60 | 60 | 0.31 / 8.3 / 14.9 | 0 / 0.7 / 2.7 |
| z15–20 | 60 | 60 | 2.1 / 17.4 / 41.9 | 0.06 / 4.3 / 16.3 |
| z21–26 | 59 | 60 | 0.14 / 18.8 / 64.2 | 0.01 / 6.7 / 46.4 |
| z27–32 | 59 | 58 | 0.04 / 8.3 / 34.0 | 0.01 / 5.4 / 24.0 |
| z33–39 | 59 | 48 | 0 / 6.8 / 29.6 | 0.01 / 5.1 / 29.4 |
| z40–45 | 58 | 22 | 0.06 / 5.5 / 16.9 | 2.8 / 20.1 / 52.6 |

- GPU failures, all five at `--far 3`: hold-z26-6af01b00 (flip blob 33, block
  interior 16.4%), hold-z32-af42fbd7 (KS 0.0287), hold-z34-d5b8120a (drift
  2.37%), hold-z44-4121d770 (KS 0.0130), hold-z45-4b00d482 (signs
  +13228/−15175). Synthetic views 201/204 (CPU 200): axis-needle19-z10,
  axis-p2joint-z5 and heavy-cusp-z8 fail. Far outside the set 6/6.
- The z46–z60 regression on the final kernel: 398/400, the same two known
  failures. **Those seeds hold nothing deeper than z48**, because the sampler
  runs out of views, and the same is true of the earlier "z46–z60" results.
  z49–z60 rests on made-up views: 32 at z51–z60 and 30 more at z50–z60, all
  passing.

**Whole views, default colors, GPU against CPU** (35 views, z0–z45, 1600×900).
The differences are speckle in chaotic areas, where neither lane is right to
the pixel, and these, left as they are:
- z45-43b97d4f is tinted (ΔE 3.2 in calm areas) because the CPU is off: its
  palette runs to 2924, the GPU's to 2829, truth to 2831;
- small palette shifts at z43-68e6cae2 (CPU 1225, GPU 1271, truth 1240) and
  z41-08ecbea8 (CPU 1669, GPU 1692, truth 1623);
- z0-6a7c9e29: about 16 pixels on the real needle turn black on the GPU. Truth
  agrees with the CPU.

**The wasm lane loses digits of a short coordinate (not fixed, held).** At z60
on re 0.33260077192171966, im 0.5745793274081237 the CPU draws the view 427 px
too high; the GPU matches truth. `parse_decimal` (`perturbation.rs`) converts
with `to_binary()`, which keeps only as many bits as the typed digits imply
and cuts off the rest: 56 bits for that `im`, which predicts 426.6 px. Adding
zeros to the coordinates fixes it: pixels off truth go from 100% to 0.40% at
z60, and at z48 from 99.9% to 0.19%, a pass, where the GPU still has 27%.
- This is most of the open "wasm pf64 is off the truth" item (2026-11-17,
  2026-11-18). The holdout views have 15–18 digits: on 43 of them the CPU
  passes 10 as written and 40 with zeros added, the last three all at z46.
- Reachable from a hand-shortened or outside link. Coordinates the app writes
  carry 32 spare bits (`decimalDigitsForZoom`), so they should not show it.
- On an affected link the lanes disagree: Auto's picture jumps when it changes
  hands, and a CPU redraw of a lost tile does not line up.
- The fix changes wasm output, so it is Ross's call.

**The setting.** "Renderer" has Auto, CPU (default) and GPU. GPU draws every
view it can (`gpuLimit`: power 2, standard coloring, 1× supersampling, at most
100,000 iterations, down to 2^-65.5). Auto adds `prefersGpu`, today's rule
(below 2^-50, z46 up). A line under it says who is drawing and why. A saved
"Use GPU when possible" becomes Auto. When the GPU stops, the setting goes to
CPU.

GPU / CPU, ms for the whole view at 2^28 (medians of 3, CPU once): z0 231/262,
default 394/383, z20-cc05568d 1981/826, z26-6af01b00 4848/1742, grid-z28
5051/3205, grid-z36 1060/548, grid-z47 5071/43238, grid-z48-i48000 3266/14468,
cusp-z50 2968/4690. So GPU at shallow depth is about even on light views and
up to 2.8× slower on heavy ones, which is why Auto starts at z46.

**Checks.** The new whole-view check (`lane-check --corpus
corpus/gpu-views.json`, 9 views × 3 loads) passes with no lost tile and fails
on the 2^30 kernel's z26 view (789–808 bad blocks). lane-check also passes for
CPU, Auto at z5/z45 (wasm) and z46/z47 (gpu), GPU at z0–z60, z61 (wasm), no adapter
and all nine injected failures. It fails on the short coordinate above at z60,
where the CPU is wrong. verify-e2e 8/8, cargo test 103 passed. CPU
mode against the previous commit, 6 views × 15 rounds: +0.2%, and +0.2% for a
second copy of the old build. A UI run (options, status texts, reset, saved
value, old value, phone, no adapter, crash and retry, fast panning) passed 66
of 67 checks; the other, one picture that differed from its redraw after a fast
pan (ΔE 32.6 in one block), did not come back in 18 tries and is unexplained.

lane-check now starts a browser per load. puppeteer 24 can match a late error
from a closed page to an unrelated call, which crashed long runs.

**Past z60, held for Ross.** The edge stays at 2^-65.5
(`MIN_GPU_PIXEL_SPACING`). On the fixed kernel: z61–80 37/38, z81–100 26/31,
z101–118 27/32, z119–140 40/52, z141–205 28/43 (every failure a sign imbalance
only), z212 4/5, z218 2/5, z224–240 0/15 (broken). Long real deep views 12/21
(nine sign-only), minibrots 4/8. If it is ever moved, 2^-200 (z195) is as far
as this supports.

**Not covered.** No other GPU, integrated graphics, Windows, phone, or
high-DPI and supersampled tiles. The job size is tuned to one M1 Pro; a slower
GPU may still lose jobs, which cost time but no longer pixels.

## 2026-12-30 — FIXED: the wasm lane keeps every digit of a short coordinate; CPU passes at z46–z48 go from 21/80 to 80/80

Ross approved the wasm output change held in the entry above. `parse_decimal`
now converts straight to the precision the renderer asks for
(`with_base_and_precision`) instead of through `to_binary()`, which kept only as
many bits as the typed digits imply. The nucleus finder parses with the same
function.

- **Accuracy** (truth tier, holdouts of 40 at z46–z60, seeds 2026-11-25 and
  2026-12-29, simd128 build; these seeds hold nothing deeper than z48): passes
  21/80 → 80/80, exact escapers 5.3% → 99.5%, noticeable pixels median 2.5% → 0,
  worst view 86% → 1.5%. This closes the "wasm pf64 is off the truth" item
  (2026-11-17, 2026-11-18). The CPU is now the more accurate lane on these
  views, which reverses the 2026-12-29 comparison.
- **What changes:** pixel-check against the previous build is identical on 32 of
  44 corpus cases. The 12 that differ are all z47–z48 views with 15–18 digits.
- **In the app:** the z60 view 427 px off now matches the GPU (lane-check:
  3475 bad blocks → 0). On `?re=-0.7753070362934&im=0.1304397130303&z=52&i=3000`
  the old build is about 305 px off.
- **Speed** (run-e2e, 12 rounds, load about 10, with an A/A copy of the old
  build): grid-z48-i800 −1.2% (copy +0.1%), grid-z20 −1.7% (copy −2.6%). No
  change.
- Two new tests fail on the old code: parsed values against exact integer
  arithmetic for 1–80 digits, and a short view against its zero-padded twin.
  cargo test 105 passed, verify-e2e 8/8, lint 0 errors.

## 2026-12-31 — SHIPPED: zoom animations render nested rings instead of keyframes, in about half the time (issue #59)

Each frame is now made from frame-shaped rings (three per doubling of the zoom)
plus a "center" layer rendered once per doubling
(`client/js/frameLayers.ts`). Every pixel comes from exactly one layer, so the
cross-fade is gone. Averaging now returns finished RGBA bytes from wasm.

**Simpler than the issue.** It planned thinned-out samples, workers pinned to
slices, deepest-first rendering and encoding in reversed groups, because a
frame's middle would come from every deeper ring. The center layers remove that
need for about 1/8 more samples, and no more frames are unfinished at once than
before.

**Samples:** 43% of before at 1280x720, z18, 8 s; 41% at z45, 30 s; 84% at
z100, 8 s. Shorter deep zooms still render every frame on its own.

**Time** (M1 Pro, puppeteer Chrome, other load on the machine, one or two runs
each):

| Video                                       | Before    | After  |
| ------------------------------------------- | --------- | ------ |
| z18, 1280x720, 8 s (default size)           | 11.2 s    | 6.4 s  |
| z18, 1920x1080, 2 s                         | 13.5 s    | 8.6 s  |
| z20, 1600 iterations, 1280x720, 4 s         | 9.1 s     | 4.9 s  |
| z45, 1280x720, 8 s                          | over 60 s | 40.4 s |
| z50, 60,000 iterations, 640x360, 4 s        | 37.5 s    | 37.4 s |
| z45, 1280x720, 1 s (every frame on its own) | 9.8 s     | 10.0 s |

Deep views gain less: their time goes into the deepest view, which is sampled as
finely as before.

**Flicker** (new `src/animation-check.mjs`: mean change between frames of the
difference from an oversampled reference, in levels of 255):

| Case                                                  | Before | Rings |
| ----------------------------------------------------- | ------ | ----- |
| Raw frames, z18, 480x272                              | 1.36   | 2.02  |
| Finished H.264 video, z18, 1280x720                   | 4.88   | 4.99  |
| Finished H.264 video, z7.5, 1280x720                  | 1.79   | 1.82  |
| Finished H.264 video, distance estimate, z9, 1280x720 | 2.39   | 2.44  |

The standard-coloring rows were measured before the change in the second point below,
which only adds samples.

- **The old surplus samples were not wasted in the raw frames.** Flicker falls
  with sample count whatever the layout, and matching the old raw figure takes
  about 2.9 samples per axis, or 85% of the old samples. Compression hides
  nearly all of that, so the density stays at the 2 per axis "Standard"
  promised. At 2.5 the finished video scores 4.92.
- **The deepest view gets 4 samples per axis**, as before. With 2, the frame a
  zoom in ends on was visibly noisier with distance estimate (worst raw flicker
  15.7 against 6.3; now 6.9). It costs 9% more samples.

**Tried:** two rings per doubling (same time, more samples); centers a third of
the frame (fewer samples, but more unfinished frames in memory); unchecked table
lookups and four running sums while averaging (no change).

**Checked:** every pixel covered exactly once, for 10 sizes and depths in both
directions; standard, adaptive, distance estimate, atom domain, cubic and z45
videos against the old build (mean signed difference at most 0.23 levels); both
directions, cancelling, a failing encoder and the recorder fallback. Not tested:
Safari, Firefox, phones.

The Quality setting is removed; videos are always what was "Standard".

## 2027-01-01 — DIRECTIVE (Ross): output may change as long as nobody can see it; one perceptual gate replaces byte-exactness and both tolerance tiers

**Ross:** "rewrite our performance harness to allow imperceivable differences."
Harness and policy only; no production code changed.

**The rule.** `pixel-check`, `validate --pixel-check` and `gpu-check` now share
one verdict (`bench/src/perceptual.mjs`): color the tile as the site does, from
the reference's values and from the candidate's, and fail only if the pictures
look different. `--tolerance`, `--statistical` and `--allow-diff` are gone.
`--exact` still asks for byte-identical output, for changes that should not
touch it. Three tests, in default colors and at 10 color cycles:
- specks: pixels off by ΔE > 2.3 and by more than 5x the color spread around
  them. New and vanished ones may differ in number by max(4, 3√total), and no
  more than 6 may touch;
- tint: a 16 or 48 px window's average color moves by ΔE > 1 and by more than 4x
  what chance explains;
- texture: a window's color spread changes by more than 50%, and by more than 4x
  what chance explains.

Specks and texture first had no allowance for chance, and wrongly failed 7 of
27 GPU tiles the old tier had accepted: a few stray dots had landed elsewhere.

**The reference** (`reference.mjs`) is BigInt truth at z33 and deeper (exponent
2, up to 100,000 iterations) and the pinned anchor elsewhere, now for wasm
builds too. It never depends on the baseline, so differences cannot add up. The
anchor's own coordinate bug (2026-12-30) is avoided by adding zeros to the
coordinates it is given. Past 2^20 iterations at perturbation depth the anchor
is wrong (2026-07-20), so that one corpus case is judged against the baseline.

**Accepted** (M1 Pro, one Apple GPU):

| output | views | pass |
| --- | --- | --- |
| relaxed-SIMD build, fixed corpus | 44 | 44 |
| relaxed-SIMD build, fresh holdout (seed perc-1) | 80 | 80 |
| GPU, fixed corpus | 27 | 27 |
| GPU, fresh holdout, z0–z32 (seed perc-1) | 40 | 40 |
| GPU, holdout, z46–z60 (seed 2026-12-29) | 40 | 40 |

**Visible corrections pass.** Ross: "perceivable differences are fine if it's in
fact more accurate." When a tile looks different from the anchor, the pixels the
two disagree on are computed exactly (any exponent, up to 100,000 iterations) and
it is judged again. The case that prompted this is user-z30-f8a50601 (exponent
6): the pre-2026-07-10 build draws 16 dots that the anchor and today's builds
fill in as interior (the multibrot Mariani–Silver fill of 2026-07-10). All 16
really do escape, so that build is right. It failed at first and now passes.
Today's build passes too, because it matches the anchor: an error the two share
is not caught.

**Rejected.** That old build and a later one still fail on user-z48-0611aae8 and
user-z48-3e744c34, which the 2026-12-30 coordinate bug got wrong. Defects planted in the relaxed
build's corpus tiles, caught / tiles where the defect changed any color:

| defect | caught |
| --- | --- |
| values shifted by 1% or 3% of the palette | 33/33 each |
| smooth coloring lost | 12/12 |
| half resolution | 31/33 |
| picture moved by 1 / 3 / 20 px | 17/33, 30/33, 33/33 |
| filled square of 3 / 5 / 10 / 20 px | 13/21, 19/21, 22/24, 24/26 |
| iteration budget cut by 10% | 13/21 |
| 1% / 0.1% of pixels turned to interior | 22/34, 17/33 |

The misses are changes to a few pixels (under 0.4% of the tile, mostly under
0.1%), or changes inside noise.

**What it no longer catches, by design.** Small one-sided biases, such as a
shift under 0.1% of the palette; a picture moved by a pixel in a noisy view; and
most of the error the pre-2026-12-30 coordinate bug caused at z47–z48 (that
build now fails 2 of 43 corpus cases). The old statistical axes still run and
print `note:` lines, which never fail a run (`drift.mjs`). They still show a
hidden bias: the GPU prototype without `split` (the 2026-11-18 multiplier bias)
passes 25/25 views, with a sign imbalance noted on 15, against 2 with `split`
(seed 2026-11-25, z46–z60). Extreme palette
settings (100 cycles, full histogram) can show differences the two judged looks
do not; nothing but exact output avoids that (2026-12-29).

**Consequences.** A passing output change is no longer held for Ross, in either
build. Changes to the gate's limits or the anchor still are. Ideas rejected only
for not being byte-exact are open again, and Ross asked for them to be tried
again before anything else: items R1–R4 at the top of perf-experiment's backlog,
BLA first (at eps 2^-24 it ran grid-z47's tile 7.2x faster, 2026-07-08). A probe of 144 points per
view found how much of the work is done while a whole 200 px tile is still a
blob under 0.01 wide, the most that one shared jump per tile could skip: z47
99.6%, z48 79%, z36 70%, z28 54%, z26 19%. Nothing has been built on that yet.

## 2027-01-01 — DIRECTIVE (Ross): the GPU has no priority over the CPU

**Ross:** "GPU should be given no special precedent over CPU." This ends the
priority part of the 2026-11-12 directive, and the 2026-07-09 direct-tier focus
it replaced. Items are ranked by the time they would save, whichever lane they
are in. The rest of the 2026-11-12 directive stands: the GPU's role, its API,
and how GPU work ships.

## 2027-01-01 — Auto becomes the default renderer on computers (Ross)

**Ross:** "Make Auto default." The setting started on CPU, so a visitor got the
GPU only by choosing it. Auto draws z46–z60 on the GPU and the rest with wasm.
Phones still never use the GPU, nor do exports and animations. Still tested on
one Apple GPU only; other vendors are unproven.

What had to change besides the default (`client/js/state/gpuPreference.ts`):
- **The saved value.** Every visit saved "cpu", chosen or not, so nobody who
  had visited would have got the new default. The choice now has a new key and
  the default is never saved. An old "gpu" is kept; an old "cpu" becomes Auto,
  including for the few who picked it or whose GPU had failed.
- **Devices without a usable GPU.** Workers would have tried it, failed, and
  saved "CPU" for good. A tile that wants the GPU now waits for the page's own
  check first (asked once, at most 2 s), and phones answer no. Views the CPU
  draws never ask.

**Checks** (built dist, no `?lane`): 13 of 13 pass. Fresh visit at z47 (GPU) and
z5 (CPU), no adapter, a phone, an adapter request that never answers, old saved
"cpu" and "gpu", a chosen CPU across a reload and back to Auto, and four
injected GPU failures, which all finish on the CPU and stay there on the next
visit. A GPU that hangs costs its visitor about 15 s, once. verify-e2e 8/8.

lane-check in Auto: z45 and z61 on the CPU, z46, z47 and z60 on the GPU, each
matching the CPU's picture. **No timing was taken**: the machine was on battery
at load 25–89, and the run over the heavy views of `gpu-views.json` was stopped
for the same reason. The kernel is unchanged, so the last numbers stand:
grid-z48-i800 709 → 476 ms and grid-z47-i50000 48.3 → 3.9 s (2026-12-10, before
the smaller GPU jobs). Re-time z46–z60 on a quiet machine, light views above all.

## 2027-01-01 — All maths moves to Rust (Ross)

Not an experiment: a rule (CONTRIBUTING.md, "Where Maths Lives"), and the
client maths that broke it moved into the crate. That is coordinates (was
decimal.js), the palette fit and histogram tables, the animation's ranges and
steady colors, and the GPU renderer's reference orbit, deltas and smoothing
(was BigInt). The page now loads the wasm too, for quick calculations that
can't queue behind tiles. The harness gets the same module from
`src/maths.mjs`.

**Same pictures.** Tiles byte-identical between the old and new builds on six
detailed views: z48 i20000 and i800 on the GPU; z20, z48, z85 and z259 on the
CPU. Zoom video: same error and flicker. `gpu-check` 27/27, `lane-check` over
`gpu-views.json` 9/9, `verify-e2e` 8/8.

**Faster.** M1 Pro, `run-e2e`, complete builds, load average 15–30 at the start
(builds take turns, so the comparison holds better than the absolute times):

| view | old | new | |
|---|---|---|---|
| home, z3 (15 rounds) | 169 ms | 139 ms | −17.8% |
| grid-z48-i800 (5) | 415 ms | 318 ms | −23.3% |
| grid-z48-i20000 (5) | 557 ms | 442 ms | −20.7% |
| grid-z48-i48000 (5) | 3119 ms | 3049 ms | −2.2%, not significant |

Which part of the change saves the time was not separated. In node, against the
old functions: the palette fit of 40 tiles 20.3 → 5.8 ms, and GPU reference
orbits 2.5× faster, once they stopped using dashu's big integers (4× slower
than BigInt) for a fixed-width type (`fixed_point.rs`).

**Size.** wasm 499.6 → 621.8 KiB (brotli 164 → 198 kB), app.js 10.5 kB smaller
in brotli. Both bundles name the wasm by module id, so webpack emitted it twice
until ids were taken from module paths (`moduleIds: "hashed"`); keep that, or
visitors download it twice. run-e2e runs on localhost, so it does not show the
cost of the extra ~30 kB on a slow connection.

## 2027-01-02 — IN PROGRESS (awaiting a quiet machine; 1 run so far): blocks of pixels iterated together as one polynomial, z46–z249 on the CPU (grid-z47 45 → 0.9 s)

Machine: mac arm64 (M1 Pro, 8 cores), Chrome for Testing 136, rustc 1.101.0.
Baseline 4db05c9, experiment d193014 (branch `perf/shared-jump`, pushed). Backlog
item R1, in its "one jump shared by the whole tile" form rather than BLA.

**The idea** (`mandelbrot/src/shared_jump.rs`). Until a tile's pixels drift
apart, their z values are a smooth function of their position. So a tile at
z46–z249 (quadratic, f64 deltas) is first iterated as one polynomial of degree
12 in that position. When the polynomial would stop being accurate the block
splits into parts, down to 32 px, and then each pixel goes on alone in the
existing stream kernel, from its block's value and with those iterations
counted. On grid-z47 the pixels start alone at iteration ~49,450 of 50,000.
`border_in_set` is skipped on this path: the wave driver does the same job.

**Wasm level** (one 100–200 px tile, warm, ms; sizes of the corpus overrides):

| view | before | after |
|---|---|---|
| user-z47-fb5f0315 (i50000) | 1245 | 27 |
| user-z48-dc40277a | 1064 | 15 |
| user-z48-f36112fd | 1089 | 365 |
| user-z48-d0e211ec | 815 | 203 |
| user-z48-4ef9f039 | 633 | 154 |
| user-z48-3e744c34 | 530 | 65 |
| user-z48-0a309fb2 (cusp channel) | 488 | 361 |
| user-z47-953fa585 (86% interior) | 198 | 144 |
| user-z47-da3d5543 (all interior) | 130 | 63 |

No perturbation case is slower. Multibrot and float-exp do not use it.

**End to end**, two of the three invocations, renderer on CPU, each part with
its own A/A pair (`*` = significant):

| case | invocation 1 | invocation 2 | cold, 1 and 2 |
|---|---|---|---|
| grid-z20 | 173 → 182 ms, +5.3%* | 167 → 171 ms, +2.1% | −8.4%, +0.3% |
| grid-z28 | 3269 → 3287 ms, +0.6% | 3067 → 3184 ms, +3.8% | +0.4%, −7.5% |
| grid-z36 | 394 → 400 ms, +1.6% | 380 → 368 ms, −3.2% | −2.2%, −5.3% |
| grid-z45 | 327 → 331 ms, +1.2% | 320 → 333 ms, +3.9% | −13.9%, −3.5% |
| grid-z47 | 44802 → 915 ms, −98.0%* | 46778 → 859 ms, −98.2%* | −97.9%, −98.0% |
| grid-z48-i48000 | 15319 → 4953 ms, −67.7%* | 16176 → 5007 ms, −69.0%* | −67.8%, −68.4% |
| grid-z48-i20000 | 1719 → 596 ms, −65.3%* | 1605 → 534 ms, −66.7%* | −68.3%, −68.3% |
| grid-z48-i800 | 587 → 330 ms, −43.8%* | 572 → 340 ms, −40.6%* | −47.7%, −44.4% |
| grid-z85 | 330 → 216 ms, −34.8%* | 309 → 206 ms, −33.1%* | −42.0%, −43.9% |
| grid-z259 | 1011 → 1101 ms, +8.9% | 932 → 993 ms, +6.5%* | −4.5%, −4.6% |

Size: fallback 621.1 → 631.3 KiB, fast lane 625.9 → 636.1 KiB (+1.6%).

**Not shipped yet.** What is left:
1. **The third invocation.** A third was started at load 4.56, over the limit, so
   it is void and was stopped; another project's tests were running. In the two
   that count, parts with a flagged A/A pair were retaken (z20 in the second).
   Same builds: `base-dist`, `base-dist2` and `exp-dist` in `bench/artifacts`.
   `bench/results/shared-jump/verdict.sh` runs it (its loop does all three, and
   it goes ahead after 5 minutes even if the load is still high: fix both).
2. **grid-z259 decides.** It was 9% slower, then 6.5% slower and flagged. One
   more flag makes it a regression in two runs: a tax, so **hold for Ross**. It is
   about 60 ms on a view that is rendered by code this change does not touch.
   Tiles render equally fast (`run-grid`: 709 ms both) and cold loads are
   4–5% faster, so the likely cause is V8's tier-up or code cache on a repeat
   visit; that is not proven. Moving the new path to its own function (below)
   did not reliably cure it.
3. Then land the branch and verify the deploy. The other gates are done on
   d193014: cargo test, client checks and build, verify-e2e 8/8, pixel-check
   and adversarial review pass; the holdout has four failures that the baseline
   shares (see below). Re-bless the enrich hashes: 12 were already stale on the
   baseline (the 2026-12-30 coordinate fix), and syn-z96 now joins them. One
   comment to move on the way: "Multibrot tiles stay on the plain stream call"
   belongs at the `else` in `compute_all`.

**Output.** Fixed corpus 44/44 in both lanes. Holdout (seeds `fin-sharedjump`
and `fin-sharedjump-relaxed`, 80 views each) 77 and 79: hold-z46-c3232f7b,
-c90c2895, -52f5e5ce and hold-z48-c557853b. **The baseline fails the same four**,
so they are old errors. The z46 ones are 100 px tiles the direct kernel draws at
the end of f64's precision; c557853b (-1.9999999999880922, z48) is unexplained.

Sampling nearly missed a real bug, so every distinct quadratic view at these
depths in the export (1,779) was also compared with unshared iteration, at
200 px (`shared_jumps_probe`, 3.5 minutes natively). 247 views have pixels that
change sides, as many inwards as outwards: the largest imbalance is 2.6 sigma.

**What it taught:**
- **Compare the error with the closest neighbors, not with the block.** The
  first criterion was relative to the block's spread. It passed the corpus and
  320 holdout tiles, and then erased a 63 px minibrot (hold-z48-ef7400fb, next
  to -2). Near a minibrot's center the derivative is almost 0, so neighbors
  almost share a value and a small error covers all of them. The bound is now
  `|b1| - sum k|b_k|`, the smallest derivative in the block. It is faster too.
- 2^-10 of a pixel was visible on the z96 million-iteration case; 2^-16 is not.
- **One function holds most of the tile code.** `inline(never)` stops LLVM, but
  wasm-opt then inlines anything with one caller, so every kernel ends up in
  `render_tile_precise` (59 KB, ~55 ms to optimize, and no tile is fast until it
  is). Adding 9 KB there delayed the float-exp kernel. A call through a
  `black_box`ed function pointer stays separate; that took the shared function
  to 52 KB and 43 ms. `node --trace-wasm-compilation-times` shows this directly.
- Blocks of 16 px are faster on trapped views (d0e211ec 203 → 123 ms) but four
  times as slow on the all-interior tile (63 → 252 ms).
- grid-z259 is a noisy case: identical builds differed by up to 5%, and the
  experiment by −5% to +9% between sessions.
- The harness builds `artifacts/maths` on first use, so several checks started
  at once overwrite each other's. Run one first, then touch its wasm.

**Auto may now send these views to the slower renderer (a question for Ross,
once this ships).** In Auto, computers draw z46–z60 on the GPU. Its last logged
time for grid-z47 is 3.9 s (2026-12-10), against 0.9 s here on the CPU. Until
Auto changes, the gain reaches phones, browsers without WebGPU, exports,
animations, budgets over 100,000 and z61–z249. Nothing was timed on the GPU in
this run: time `exp-dist:auto` against `exp-dist:wasm` on the z46–z48 cases
first.

Reproduce: `build-dist.mjs base-dist --ref 4db05c9`, `exp-dist --ref d193014`,
then `run-e2e.mjs --variants base-dist:wasm,base-dist2:wasm,exp-dist:wasm`, one
case at a time (4 rounds on light cases, 2 on z28 and z48-i48000, 1 on z47).
