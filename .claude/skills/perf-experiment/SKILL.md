---
name: perf-experiment
description: Run performance experiments for Mandelbrot tile generation in Chrome - the WebGPU rendering lane (the active focus) and the WebAssembly lanes it falls back to; build variants (shader/kernel changes, alternative compiler/optimizer flags, client changes), benchmark them against a baseline across real and synthetic workloads, verify correctness, and apply measured winners to the production config. Use when asked to optimize tile generation, GPU or wasm performance, or run/interpret benchmarks.
---

# Mandelbrot tile-rendering performance experiments (WebGPU and wasm)

All benchmarking lives in `bench/` (own package.json; run `npm ci` there once).
There are three runners, in decreasing order of realism:

1. **`src/run-e2e.mjs` — THE STANDARD TEST; every experiment's final verdict
   must come from this.** Drives the actual built client (webpack bundle,
   real wasm, real Leaflet, real `threads` pool, real service worker) in
   Chrome via puppeteer, loads a shareable URL per corpus case
   (corpus/grid-regression.json), and measures wall-clock time from
   navigation to the last visible tile's done callback. Variants are complete
   client builds made by `src/build-dist.mjs <name> [--ref <git-ref>]`, so a
   comparison includes every shipped difference (client JS such as pool
   sizing, service worker, wasm). To isolate one change, build both dists
   from trees differing only in that change.
2. `src/run-grid.mjs` — wasm-level, full visible tile grid on a real worker
   pool (pool size held constant across variants); use to iterate on wasm
   changes with grid-level realism but without client-build turnaround.
3. `src/run.mjs` — wasm-level, single tile per case, main thread; fastest
   iteration and pathway isolation across the full corpus
   (corpus/corpus.json). Calls `get_mandelbrot_image_precise` with the exact
   argument shape the production worker uses (client/js/worker.js).

The wasm-level runners (2, 3) exist because they are fast and isolate the
wasm; they are not the ship gate. A change ships only after run-e2e confirms
it on real client builds.

## Architecture you must know before interpreting numbers

Rendering pathway is selected in mandelbrot/src/perturbation.rs. Since
2026-07-15 (LOG) direct vs perturbation is chosen from the request's actual
pixel spacing (`MIN_DIRECT_PIXEL_SPACING = 2^-50`), not a zoom threshold: at
the corpus-default 200px tiles the switch lands at effective zoom 46, and
denser (high-DPI) tiles switch one or two levels earlier. Float-exp is still
`effective_zoom = tile_zoom + zoom_offset >= 250` (exponent 2).

| pathway | effective zoom (200px tiles) | what runs |
|---|---|---|
| `direct` | < 46 | plain f64 escape loop |
| `perturbation-f64` | 46–249 | arbitrary-precision (dashu) reference orbit + f64 pixel deltas |
| `float-exp` | >= 250 | reference orbit + ComplexExp extended-exponent deltas |

At perturbation depths the kernel-visible iteration budget saturates at
`MAX_ORBIT_LENGTH` = 1M (orbit budget clamp, LOG 2026-07-20); the direct
tier is unaffected.

- The reference orbit is cached thread-locally per (origin, exponent,
  precision). The runner reports the first call per case as **cold** (includes
  orbit computation) and warm samples separately. Cold times matter for
  first-tile latency when a user pans/zooms to a new region.
- Production is a DUAL build (2026-07-10): two wasm artifacts from the same
  source. The **fallback lane** (`mandelbrot/pkg`, what Safari gets) is
  `opt-level = 3` (root Cargo.toml) + `-C target-feature=+simd128`
  (.cargo/config.toml, wasm target only) + `wasm-opt -O3 --enable-simd
  --enable-relaxed-simd --enable-mutable-globals --enable-bulk-memory
  --enable-nontrapping-float-to-int` (mandelbrot/Cargo.toml; the relaxed
  flag is byte-neutral without relaxed instructions; the last two are
  required since rustc 1.87 emits those features by default — LOG
  2026-07-10 deploy fix). The **fast lane**
  (`mandelbrot/pkg-relaxed`, built by client/build-relaxed-wasm.js, what
  relaxed-simd browsers get via WebAssembly.validate detection in
  client/js/worker.js) adds `+relaxed-simd` to RUSTFLAGS: the quadratic
  direct kernel uses hardware FMA there (rounding-class output, judged by
  the statistical tier below; the fallback lane stays byte-exact and is
  what the anchor and blessed enrich hashes track). A no-flag bench build
  reproduces the fallback lane; add `--rustflags "-C
  target-feature=+simd128,+relaxed-simd"` for the fast lane. Each visitor
  downloads one ~400 KiB wasm (2026-07-20 sizes); the service worker precaches both, so
  **every speed claim must also report the size delta** (compare output
  includes it). simd128 sets the hard browser floor at Safari 16.4 /
  Chrome 91 / Firefox 89; relaxed-simd (Chrome 114+/Firefox 125+, no
  Safari) only selects the faster artifact - do not add wasm features
  beyond these without flagging the compat change.

## WebGPU lane — the active focus (2026-11-12 directive)

Decided by Ross 2026-11-12 (LOG entry of the same date). The wasm lanes have
had their byte-exact headroom mined (see the settled verdicts below); the
next large wins are expected from rendering tiles on the GPU.

**How it ships (Ross, issue #58; LOG 2026-12-30): a setting, "Renderer", with
the options Auto, CPU (the default) and GPU.** So the wasm lanes stay the
default renderer for every visitor, and a GPU win reaches only those who
choose GPU or Auto.

- **What the GPU can draw** is decided by `gpuLimit` in
  `client/js/gpuSupport.js`, which also words the reason shown under the
  setting: power 2, standard coloring, 200 px tiles (1× supersampling), budget
  ≤ 100,000, and pixel spacing down to 2^-65.5 (z60). There is no shallow
  limit. GPU draws all of that, even where it is slower.
- **Auto** also asks `prefersGpu`: spacing below 2^-50 (z46 and up), where the
  wasm switches to perturbation. That is a constant in code and so the same on
  every device; the size of the win is not.
- **Only on-screen tiles ask for the GPU.** Exports and animations always
  use wasm, so their output never depends on a device setting. The setting is
  hidden without a hardware adapter and on phones.
- **There is one GPU kernel**, `client/js/gpuPerturb.js`. The shallow df32
  kernel was removed; it is in git history before 2026-12-29.
- **GPU work is split into jobs** of at most `MAX_JOB_STEPS`, two queued per
  tile, so a slow GPU stays under the ~2 s driver watchdog. Don't raise it for
  speed on the M1 Pro alone.
- **A job can vanish without an error.** macOS aborts jobs that hold the GPU
  too long and Chrome does not tell the page, so the kernel tags every word
  with the tile it belongs to and checks the tags after readback. Keep that
  true of every new buffer and pass: nothing may be readable that this tile
  did not write. It happens only with several workers on the GPU, which
  gpu-check cannot see, so run the whole-view check below.
- **A dead GPU sets the renderer to CPU.** If it won't start, is lost while
  rendering or makes no progress for 15 s, wasm finishes the view and the
  setting stays on CPU until the user changes it. A single failed tile, a
  lost job included, just falls back to wasm.
- **Settled, needs Ross to re-open:** turning the GPU on by default; racing
  the GPU against the CPU or splitting a view between them (rejected as more
  machinery than Auto's fixed cutoff needs; revisit only if the cutoff proves
  wrong on other devices).
- **Changing coverage changes the interface.** The status line gets its
  reasons from `gpuLimit`, so change them there.

- **Role: final tiles, not previews.** Where a hardware WebGPU adapter is
  available, the GPU renders the tile the user keeps. Its output is judged
  by the **statistical-equivalence tier against the pinned anchor**
  (`--statistical`, same budgets as the relaxed-FMA lane). Past the depth
  where the f64 anchor stops being the more precise side, it is judged
  instead by the **truth tier against sampled BigInt truth** (Ross,
  2026-11-17; LOG directive of that date). The GPU output can never be
  byte-exact (WGSL has no f64, and shader compilers may contract or
  reorder float ops differently per driver). The wasm fallback lane stays
  byte-exact, and the anchor and blessed enrich hashes keep tracking it.
- **API: WebGPU compute, wasm fallback.** No WebGL2 lane unless a later
  decision adds one. Detect in the worker (`navigator.gpu`, then
  `requestAdapter()`; treat `adapter.info.isFallbackAdapter` and a
  failed/lost device as "no GPU"), and fall back to today's wasm path
  per tile on any GPU error — a GPU failure must never cost the user a
  tile. WebGPU works in dedicated workers in Chrome (verified by
  `gpu-probe.mjs`), so the lane can live beside `render_tile` in
  client/js/worker.js. Browsers without WebGPU (and every view the GPU
  lane does not cover) keep the current dual wasm build unchanged.
- **Priority: GPU items outrank wasm items.** The 2026-07-09 direct-f64
  focus directive is superseded: the wasm tiers become the fallback lane
  and regression guards. A wasm change still ships on its merits, but the
  backlog's top items are GPU items.
- **GPU work ships to `main` incrementally, and the live site must keep
  working.** Ross pre-approved GPU-lane ships that stay inside this policy
  (2026-11-12), so they are not held. Each must pass improve-performance's
  "GPU ship gates", including both lanes, an injected GPU failure, and the
  two-lane live smoke test after deploy. Widen coverage one view class at a
  time, which keeps every step small enough to verify and to revert, and Auto's
  only for classes where the GPU also wins end to end. With the renderer on
  CPU, nothing may change: no tax, no GPU work beyond the check for an adapter.
  Anything outside the policy (on by default, anchor or budget changes, a
  wasm-lane output change, a new dependency, a tax) is still held.

### Precision and pathway coverage

WGSL has f32 (and f16 behind `shader-f16`), no f64. Pixel spacing at the
corpus-default 200px tiles is about 2^-(zoom+7), so (rough guides, to be
replaced by measured thresholds — never ship a cutoff that was not
measured against the anchor):

| technique | covers about | notes |
|---|---|---|
| plain f32 direct | zoom ≲ 12 | 24-bit mantissa; light views, startup-dominated |
| double-single (df32) direct | zoom ≲ 24 (measured) | settled negative: 4–6x slower than wasm |
| f32 perturbation (deltas on GPU, reference orbit from wasm) | zoom ≳ 13 up to ~120 | rebasing (Zhuoran) for glitches; f32 exponent range ends near 2^-126 |
| rescaled/extended-exponent deltas | deeper | float-exp analogue; traffic-gated like the z400+ item |

The reference orbit already exists in the wasm (perturbation.rs, cached
per origin/exponent/precision); a GPU perturbation lane uploads it as a
storage buffer rather than reimplementing bignum math in a shader.
Deduped share/save views by zoom (events export, 2026-11-12; 22,748
distinct re/im/zoom/iterations): z ≤ 12 35%, z13–20 30%, z21–38 20%,
z39–45 6%, z ≥ 46 9.5%. The heavy absolute-time cases are z28 (direct,
~3 s), z36–z46 and the pf64 grids (grid-z47-i50000 ~45 s): those are
where a GPU kernel can save seconds, so rank by them, not by view share.

**Re-opened by this directive (criteria changed: output policy and compute
substrate):** "grid-z47-i50000's ~45 s is irreducible exact work" was a
byte-exact CPU verdict; it does not bind a statistically gated GPU lane.
BLA/series approximation stay settled negative on the CPU, but are worth a
fresh look on the GPU only if plain GPU perturbation leaves deep heavies
slow. Every other settled verdict stands.

### What the GPU lane must reproduce

A tile response is more than RGBA: `includeValues` returns the smoothed
escape values the histogram, recolor pass, PointTooltip and image export
use; coloring methods (smooth/non-smooth, distance estimate, atom domain),
multibrot exponents, supersampling and palette settings all change what
`render_tile` produces (client/js/protocol.ts). A GPU kernel may cover a
subset — route uncovered requests to wasm explicitly, and test that the
routing is right — but whatever it covers must match the wasm contract,
including the tier reported to tierOverlay.

### Measuring GPU work (rules on top of the wasm rules)

- **Confirm real hardware before every GPU timing run:** `node
  src/gpu-probe.mjs` (from `bench/`) must exit 0. Headless Chrome can fall
  back to SwiftShader or a fallback adapter that still "works"; numbers
  from it are void. Record the adapter line (e.g. `apple / metal-3`, M1
  Pro) in the LOG entry. A/A pairs remain the noise gate; GPU work from
  other processes (simulators, video) shows up there.
- **Time to completion, not submission.** A tile is done when its pixels
  are on the canvas: readback (`mapAsync`) or a canvas present must be
  inside the measured span. `queue.submit` returning proves nothing.
- **Count the GPU's cold costs.** Adapter/device creation, shader-module
  compile and pipeline creation are the GPU's tier-up: measure them in the
  e2e cold pass, and warm them at pool spawn (the standing warmup rule
  applies — conditional on the view when they cost light loads).
- **One GPU, many workers.** Seven workers submitting to one device
  contend; measure whether one GPU-owning worker (or the main thread with
  OffscreenCanvas) beats per-worker devices before building on either.
- **One machine's GPU is not the population.** The bench runs on one Apple
  GPU; output and speed differ on other vendors. State that limit in every
  GPU LOG entry, and design kernels that do not depend on driver-specific
  float behaviour (no reliance on FMA contraction either way).
- The wasm-level runners (run.mjs, run-grid.mjs) and the correctness tools
  (pixel-check, validate, enrich) only load wasm artifacts. GPU work has its
  own tools:
  - `gpu-check` (statistical tier vs the anchor; `--module` for a prototype
    kernel, `--holdout`). `--reference truth` is the truth tier (2026-11-18,
    `src/truth.mjs`): BigInt truth for every pixel of the tile (or
    `--samples N`, a uniform sample), judged by the same statistical tier
    and budgets with truth as the reference, printed beside the anchor's
    own error against the same truth. Differences up to `invisibleDelta`
    are ignored in the verdict; the `gpu` and `anchor` summary lines above it
    still report the raw output. Truth is cached under
    `results/truth-cache`. `--reference auto` switches at truth.json's
    `crossoverSpacingLog2`;
  - `gpu-truth` (BigInt arbiter when the GPU and the anchor disagree);
  - `gpu-dispatch` (the slowest tiles in coverage, alone and with 7 at once;
    run it after any kernel or job-size change);
  - `gpu-periodicity` (G3 prototype loop and Mariani configs, timed and
    output-checked against no periodicity; `--pool 7` for production's
    one-device-per-worker shape, `--deep` for the z36–z48 grids);
  - `lane-check`, the whole-view check: the built app draws each view with all
    seven workers on the GPU and again on the CPU, and the check fails if the
    CPU had to redraw a tile or the pictures differ in structure. Run it after
    any kernel, job-size or worker change, with nothing else on the GPU:

    ```sh
    node src/build-dist.mjs gpu-dist
    node src/lane-check.mjs gpu-dist --corpus corpus/gpu-views.json --expect gpu --rounds 3
    ```

    With `--gpu-fail` it injects a failure instead (a lost job, a crash, a
    hang), and with `--lane` it checks the other settings;
  - run-e2e `:gpu`/`:auto`/`:wasm` on built dists. Like lane-check it uses the
    localhost-only `?lane=auto|gpu|wasm`, which overrides the setting for one
    load without saving it (`client/js/state/gpuPreference.ts`).
- **The anchor is f64 direct, so its own precision runs out with depth**
  (53 − log2(1/spacing) sub-pixel bits). From about z35 it is less accurate
  than an f32-perturbation GPU kernel, and its coordinate rounding comes out
  one-directional, which the tier's sign axis flags. Before calling a deep
  GPU failure a kernel bug, run gpu-truth on it (LOG 2026-11-15).
- client/js/worker.js is plain JS (not type-checked), so GPU code there
  needs no type package; TypeScript 5.9's lib.dom has no WebGPU types, and
  adding `@webgpu/types` is a new dependency (held for Ross).

## Workflow

Iterate with the wasm-level runners, then confirm with the standard e2e test:

```sh
cd bench
npm ci                                   # once
node src/build.mjs baseline              # no flags = exact production settings
node src/build.mjs myexp --opt-level s --wasm-opt "-Oz --enable-simd --enable-mutable-globals"
node src/run.mjs --variants baseline,myexp        # fast iteration
node src/run-grid.mjs --variants baseline,myexp   # grid realism (worker pool)

# Final verdict — real client builds, end to end:
node src/build-dist.mjs base-dist --ref HEAD      # or a pre-change ref
node src/build-dist.mjs exp-dist                  # current tree (applies your change)
node src/run-e2e.mjs --variants base-dist,exp-dist

# Algorithmic winners additionally pass the holdout ship gate before applying
# (fresh sample from the events export; see "Holdout validation" below):
node src/validate.mjs --variants baseline,myexp
node src/validate.mjs --variants baseline,myexp --pixel-check   # if any accepted diff
```

run-e2e measures navigation → last tile done on the real client (includes
bundle parse, worker spawn, wasm compile/tier-up — cold passes catch Liftoff
tiering penalties that warm wasm-level numbers hide). Its cases live in
corpus/grid-regression.json; `--viewport WxH` (default 1600x900), `--rounds`,
`--warmup`, `--filter` as usual. Each variant's dist is served on its own
origin; off-localhost requests are blocked so no telemetry fires.

- `run.mjs` writes JSON to `bench/results/` and prints the comparison
  (per-case medians, per-pathway + overall geomean, size delta, cold times).
  `node src/compare.mjs <results.json>` re-prints it.
- Useful runner flags: `--filter <id-substring|pathway>` (e.g. `--filter
  float-exp`, `--filter syn-`), `--samples N` (default 10), `--warmup N`
  (default 3), `--budget-ms N` (per case x variant cap, default 15000).
- Variants live in `bench/artifacts/<name>/` with a `meta.json` recording
  flags, tool versions, git sha, and wasm size. Rebuild after any Rust change
  — artifacts do not track the source tree.

### build.mjs knobs

| flag | maps to | production value |
|---|---|---|
| `--opt-level s\|z\|1\|2\|3` | `CARGO_PROFILE_RELEASE_OPT_LEVEL` | `3` |
| `--lto true\|fat\|thin\|off` | `CARGO_PROFILE_RELEASE_LTO` | `true` (= fat) |
| `--codegen-units N` | `CARGO_PROFILE_RELEASE_CODEGEN_UNITS` | `1` |
| `--rustflags "..."` | `RUSTFLAGS` | (empty; simd128 comes from .cargo/config.toml) |
| `--wasm-opt "<flags>"` / `--no-wasm-opt` | post-build binaryen pass | `-O3 --enable-simd --enable-relaxed-simd --enable-mutable-globals --enable-bulk-memory --enable-nontrapping-float-to-int` |

Experiments never edit production config: variant builds go through
`wasm-pack build --profiling` (release profile, wasm-opt disabled via
mandelbrot/Cargo.toml metadata) with env-var overrides, then bench's own
wasm-opt. **Gotcha:** a `--rustflags` value replaces the `.cargo/config.toml`
rustflags entirely, so it must re-include `-C target-feature=+simd128` (and
keep `--enable-simd` in the wasm-opt flags) to stay comparable to production.

## Prioritizing experiments and judging trade-offs

**Weight by absolute wall-time saved, not percentages.** Cutting a render
from 30 s to 20 s is worth 10x more than cutting one from 3 s to 2 s. Before
picking an experiment, rank the e2e corpus cases by absolute time and target
the slowest; rank them *within each pathway tier* (conventional `direct` vs
arbitrary-precision `perturbation-f64`/`float-exp`) so a slow deep-zoom tier
is not masked by fast direct cases, and each tier's worst case gets attention.
A small regression on a millisecond-scale case is an acceptable price for
seconds off a heavyweight case — say so explicitly in the log rather than
letting a geomean average it away.

**Focus directive (2026-11-12, Ross): the WebGPU lane comes first** (see
"WebGPU lane" above). The 2026-07-09 directive below now governs only the
wasm lanes, which are the fallback and regression guards.

**Former focus directive (2026-07-09, user): prioritize the direct (plain-f64)
pathway.** It serves ~91% of real views (16,644 of 18,370 deduped export
views) and, after the 2026-07-07/09 deep-zoom ships, it is where the
un-mined headroom is: pick direct-tier targets first, treat the deep tiers
as regression guards. The deep-zoom settled verdicts (pf64 byte-exact space
exhausted; iteration-skipping negative; z400+ traffic-gated) are unchanged
by this — do not re-open them under the new focus.

**Decompose before you optimize.** Attribute the slow case's time with a
direct measurement (e.g. run.mjs's cold-vs-warm split separates
reference-orbit computation from per-pixel loops) before choosing a fix.
Lesson learned: deep-zoom loads were assumed "orbit-dominated" from indirect
e2e reasoning and orbit sharing was promoted to top priority; a 2-minute
cold/warm probe showed the orbit was ~18 ms and the ComplexExp pixel loops
were ~1300 ms — the fix that followed cut the case by 85%.

**Re-audit old verdicts when criteria change.** A "failed" or "deprioritized"
verdict is only as good as the metric it was judged on; when the weighting or
the corpus changes, re-check whether any settled question flips.

## Interpreting results

- A per-case difference is significant (`*`) when it clears
  `max(3%, 2*(MAD_a + MAD_b)/median_a)`. Judge experiments primarily on
  **absolute time deltas on the slowest cases per pathway tier** (see above),
  with the overall and per-pathway geomeans as secondary regression guards.
- Variants are interleaved within one Chrome session, so thermal drift hits
  both sides. Still: run on AC power, close heavy apps, and re-run close calls
  (within ~2x the threshold) with `--samples 15` before believing them.
- Never trust a single run near the 3% floor. An A/A run
  (`node src/build.mjs baseline2 && node src/run.mjs --variants baseline,baseline2`)
  tells you the current machine's noise floor.
- Watch `direct` vs deep pathways separately: direct is pure f64 loop code;
  the deep pathways also exercise dashu bignum (cold) and delta loops (warm).

## Code-change (algorithmic) experiments

The harness is not just for compiler flags — data-structure and algorithm
changes in the Rust crate (mandelbrot/src/lib.rs, perturbation.rs,
float_exp.rs) are benchmarked the same way. The one extra rule: **build the
baseline artifact from the clean tree before editing any Rust code.**
Artifacts snapshot the source at build time, so afterwards you can iterate on
the code and rebuild only the experiment variant:

```sh
node src/build.mjs baseline        # BEFORE touching the Rust code
# ... edit mandelbrot/src/... ...
node src/build.mjs myalgo          # same flags as production, new code
node src/run.mjs --variants baseline,myalgo
```

(If the tree is already dirty, build the baseline from a stash or a git
worktree of HEAD.) Rebuild the variant after every code tweak — artifacts do
not track the tree. Use `--filter` to iterate quickly on the pathway you're
changing, then do a full-corpus run before drawing conclusions: algorithmic
changes often trade one pathway against another, and corpus pairs (tileSize,
smoothColoring, multibrot exponent) exist precisely to isolate those costs.
Correctness gate for code changes is `cargo test`, not pixel-check (see
below).

## Correctness gates (mandatory before applying any winner)

- **Flag-only change** (opt-level, lto, wasm-opt, codegen-units):
  `node src/pixel-check.mjs --a baseline --b <variant>` must report all cases
  byte-identical. Float reassociation (e.g. ffast-math-style RUSTFLAGS,
  wasm-opt --fast-math) legitimately changes pixels — such experiments go
  through the anchor-relative tolerance gate below, not --allow-diff.
- **Rust code change**: `cargo test` must pass (insta snapshot suite). Use
  `cargo insta test --accept` only when the visual diff is understood and
  intended. Then rebuild the variant and re-run the benchmark.
- **Drift detector (either kind of change):** `node src/enrich.mjs --check
  <variant>` re-probes every corpus case and compares the values buffer
  against the committed blessed hashes (`stats.valuesHash`) — catches output
  changes that snuck in across experiments. Intentional changes are
  re-blessed with `--check <variant> --bless` plus a LOG.md justification.

### Output policy: byte-exact by default, anchor-relative tolerance by opt-in

Decided by the user 2026-07-10 (LOG entry of the same date). Byte-exactness
stays the default bar for everything above. An experiment whose output
change is float-rounding-class (FMA, reassociation) may instead opt into
the **tolerance gate**, which bounds deviation against a PINNED ANCHOR
build — never against the experiment's own predecessor, so accepted
deviation can never compound across ships (no drift ratchet):

```sh
node src/pixel-check.mjs --b <variant> --tolerance              # fixed corpus
node src/validate.mjs --variants base,<variant> --pixel-check --tolerance  # holdout
```

The anchor is pinned in committed `bench/anchor.json` (variant name, git
sha, budgets); the artifact itself is machine-local and regenerated with
`node src/build.mjs anchor --ref <pinned-sha>` (the runners verify the
artifact's meta sha against the pin and refuse a stale one). The diff runs
on smoothed escape VALUES, not RGBA. Budgets (committed): max |Δ| ≤ 1.0
iteration on escapers, ≤ 0.1% of pixels differing, largest 4-connected
diff blob ≤ 2 px, and **zero escaper↔interior flips** — a flip's delta is
unbounded, so flip-class changes (Mariani-speck-like fills) always
escalate to the user rather than passing quietly. A failing tolerance run
is an escalation, not an acceptance path: the change is either wrong or
needs a deliberate re-anchor (LOG.md entry + re-pin anchor.json + rebuild
the anchor artifact) — moving the anchor is a user-level decision, never
an experiment side effect. Tolerance-accepted ships still re-bless
enrich hashes as usual and must run the holdout tolerance check.
Validated 2026-07-10: A/A identical on all 43 cases; the two known
historical artifact classes (16-flip speck cluster on user-z30, 1-px flip
on a holdout e3 view, both from the 633ad35→ modernization re-bless) are
correctly caught and escalated.

### Statistical-equivalence tier (rounding-class changes; opt-in via --statistical)

Added 2026-07-10 (user decision; LOG entry of the same date) for changes
claimed AND LOG-justified as float-rounding-class (hardware FMA,
reassociation) — the class whose legitimate diff (chaos re-roll on
long-orbit boundary views: tens of percent of pixels, unbounded per-pixel
|Δ|, thousands of balanced escaper↔interior flips) can never fit the
strict budgets:

```sh
node src/pixel-check.mjs --b <variant> --statistical            # fixed corpus
node src/validate.mjs --variants a,b --pixel-check --statistical  # holdout
```

Still anchor-relative (no drift ratchet); a failure is an escalation
exactly like the strict gate. Budgets committed in anchor.json
`statisticalBudgets`, axis semantics in `bench/src/tolerance.mjs`:
flip-direction balance and delta-sign balance (re-rolls are symmetric;
fills/shifts/scales/band-shifts are one-directional — the sign axis is
what catches uniform shifts that hide from KS on high-iteration tiles),
flip-blob bound, calm-region stability (big change needs a chaotic anchor
neighborhood), central-quantile (p25/50/75 — tails are rank-fragile under
re-roll churn) + tile/block KS distribution stability, and global/block
interior-fraction bounds. Calibrated against real FMA diffs (accept) and
speck/fill/shift/scale/band-shift classes (reject); the FMA ship passed
43/43 fixed + 80/80 holdout while speck-test and every synthetic
structural mutation escalate. The production consequence of the first
ship: the fallback (simd128) lane stays byte-exact — anchor and blessed
hashes track it — while the relaxed lane's output is bounded by this tier
against the same pinned anchor.

## Applying a winner

1. Edit the real config: root `Cargo.toml` `[profile.release]`,
   `.cargo/config.toml` (wasm rustflags), and/or
   `[package.metadata.wasm-pack.profile.release] wasm-opt = [...]` in
   mandelbrot/Cargo.toml. Keep `bench/src/build.mjs` `PRODUCTION_DEFAULTS`
   in sync so a no-flag build stays a true baseline.
2. Rebuild production: `cd client && npm run build`; record the production
   wasm size before/after (client/dist `*.wasm`).
3. **Confirm end to end (mandatory):** `node src/build-dist.mjs pre --ref
   <sha-before-change> && node src/build-dist.mjs post && node src/run-e2e.mjs
   --variants pre,post`. The win must survive on real client builds,
   including cold passes. A wasm-level win that disappears or regresses cold
   starts here does not ship without a written justification in LOG.md.
   For algorithmic winners, also pass the holdout gate first:
   `node src/validate.mjs --variants <pre>,<post>` (plus `--pixel-check` if
   any output diff was accepted) — see "Holdout validation" below.
4. Append the entry to `bench/LOG.md` and commit with the numbers: e2e
   deltas (warm and cold), wasm-level geomean delta per pathway, size delta,
   and how to reproduce.

## Workload corpus

`bench/corpus/corpus.json`: synthetic cases (`syn-*`) guarantee coverage of
all three pathways using exact boundary points (cardioid cusp `0.25`,
dendrite `i`, needle `-2`) that stay meaningful at any zoom depth, plus
tileSize and smoothColoring pairs. User cases (`user-*`) come from a Supabase
`events` export via `node src/ingest.mjs <export.csv> --artifact <name>
--write`. Ingest validates and dedupes the rows, **probes every surviving
candidate at 64x64 through the wasm** (enrich.mjs; interior fraction,
near-max escaper fractions, escaper mean/p50/p90/p99, total iteration sum),
then selects per pathway tier by composition/cost: heaviest views by
iteration sum, border-heavy views by near-max escaper fraction, the
most-frequented view, plus one coverage pick per distinctive composition
class (in-set, interior-heavy, trapped/throughput, multibrot, low-iter).
The raw `iterations` parameter is deliberately not the work proxy — a
50k-iteration empty-exterior view is cheap, a 1k-iteration trapped channel
is not. Review the printed old-vs-new selection report before `--write`.
An export is checked out at the repo root as `events_rows.csv` (~24k rows:
id, created_at, share_url, re, im, zoom, iterations, event_name,
session_id) — use it for ingest, frequency weighting, or finding real slow
views; never copy session_ids or share URLs into committed corpus rows.
Keep the corpus small enough that a two-variant run finishes in minutes.

Each written corpus row carries a generated `stats` block (probe composition
+ iteration sum + provenance: generator version, artifact sha, date) and a
`weight` block (distinct sessions + recency-decayed user frequency). Stats
are **generated, never hand-edited** — re-run `node src/enrich.mjs --write`
(or ingest) to refresh them; unchanged stats keep their provenance so
re-runs are idempotent. Hand-maintained `note` text, `overrides`, and
`pinned` rows are always preserved: set `"pinned": true` on a hand-added
case to exempt it from selection pressure. `stats.valuesHash` is the blessed
FNV-1a hash of the probe's values buffer; `node src/enrich.mjs --check
<variant>` re-probes and reports output drift (the re-bless flow for an
intentional output change is `--check <variant> --bless`, justified in
LOG.md). Composition stats and iteration sums are variant-invariant (escape
counts are the correctness invariant) and safe to commit; probe wall times
are machine-dependent and never committed.

When adding or choosing cases, **favor views with many border pixels** —
pixels close to but outside the set, escaping at high-but-not-max counts.
That is where users park and where the real work is (interior-heavy tiles
short-circuit via rect_in_set/periodicity; low-iteration exteriors are
cheap). The probe stats make this checkable; keep each pathway tier
represented by its realistic worst case. Heavy cases may carry a `tileSize`
override (100 or 64) so a sample fits the per-case budget: per-pixel cost is
size-invariant, so relative deltas are preserved (ingest suggests the
override automatically from the probe time). run.mjs scales each case's
iteration sum to its tileSize and prints **ms per million iterations** next
to the median — watch that column: a case whose ms/Miter is far off its
pathway's norm is structurally slow for a reason iteration counts don't
explain (this is what would have caught the z259 ComplexExp misattribution
immediately). compare.mjs prints composition columns (interior %, near-max
%) plus time-weighted and user-frequency-weighted delta summaries alongside
the geomeans.
What the export says about real usage (probed 2026-07-07/08): the direct
(plain-f64) tier is ~91% of deduped views (16,644 of 18,370; 1,725 pf64,
1 float-exp), and its real heavy views run 68–204M probe iterations — the
top two are user-z28-543f9cfa (i50000 border band, escaper mean 41k,
~1.3 s/tile at 200px) and user-z30-f8a50601 (e6 multibrot, 92% interior,
~11.6 s/tile at 200px on the scalar general loop). The pf64 tier is
effectively all z47–59 (one lone view past z60), there is exactly one
float-exp view (z259), and the slowest deep views are 25k–50k-iteration
pf64 tiles — including an exponent-52 view whose O(exponent) Horner delta
step, not the iteration count, was the cost (~60 s/tile at 200px when
found; ~6 s/tile after the 2026-07-08/09 general-kernel + coefficient-table
ships).

### Holdout validation (anti-overfitting ship gate)

The fixed corpus is what you iterate against, and that also makes it easy to
overfit: tuned constants and accepted trade-offs are only ever validated on
its ~40 views. Before shipping an algorithmic winner — especially one with
tuned thresholds (e.g. the hybrid promote/floor exponents) or deliberately
accepted pixel diffs — validate against a *fresh* sample with
`src/validate.mjs`:

```sh
node src/validate.mjs --variants baseline,myexp            # timing gate
node src/validate.mjs --variants baseline,myexp --pixel-check   # output gate
```

It dedupes events_rows.csv, excludes views already in corpus.json,
stratified-samples `--per-tier N` (default 40) per pathway tier with a
seeded RNG, and runs a/b like run.mjs at low sample count
(`--samples 3`, `--budget-ms 8000`, tiles at `--tile-size 100` — per-pixel
cost is size-invariant, so relative deltas are preserved while heavyweight
views stay in budget). The default seed derives from today's date: a rerun
the same day reproduces, but each experiment gets a fresh sample so the
holdout does not become a second training set (pin `--seed` only to
reproduce a specific run). It reports per-tier geomeans, the worst movers,
and a time-weighted delta (weighted by variant-a median ms). Judge on those
aggregates: the measured A/A noise floor (2026-07-08) is <=0.1% on every
aggregate, but at `--samples 3` individual sub-millisecond views can
false-flag up to ~6% — re-run a suspicious single mover with `--samples 10`
before believing it. Run
`--pixel-check` (byte-diffs the two variants' output on the holdout) whenever
the change has any accepted output diff — artifact classes can hide on view
shapes the fixed corpus lacks. The fixed corpus stays the fast iteration
target; the holdout is a ship gate, paid once per experiment. Note the
export's tier skew: the float-exp tier has ~1 real view (already in the
corpus), so the float-exp holdout is empty — synthetic corpus cases remain
the only deep-zoom guard.

## Experiment log — read it first, then append to it

**`bench/LOG.md` is the durable record of every experiment.** Check it before
starting so you don't re-run a settled question (headline so far: the flag
space without code changes is exhausted — everything non-SIMD measured within
±1%; opt3+simd128 shipped at −9.6% float-exp). After every experiment —
win, loss, or inconclusive — append an entry: date, machine, exact flags or
code change, per-pathway geomean deltas, size delta, verdict. Raw results
JSONs are gitignored and machine-local; the log is what survives.

## Experiment backlog (ranked by absolute time on the slowest e2e cases per tier)

Items #1 (pf64 lane-refill stream kernel) and #2 (scalar pf64
periodicity) **shipped 2026-07-08** — see the LOG entry: pf64 geomean
−38.9% wasm-level / −40% on the heavyweight e2e cases (grid-z47 99 → 59 s),
e52 view −31% via scalar state-periodicity, outputs byte-identical.
Mechanism notes that survive: periodicity must compare the full state
(dz, reference_index) — z-only is unsound; interior e2 pixels at pf64
depths *never rebase*, so their state cannot recur and periodicity cannot
touch them (the e2 win is pure refill/ILP; the e52 win is periodicity via
that view's frequent rebases). Fully-interior e2 tiles (border_in_set
regime) remain untouched by everything shipped so far.

The general-exponent pf64 stream kernel **shipped 2026-07-08 (later the
same day)** — see the LOG entry: lane-parallel SIMD Horner delta step, e52
view e2e 133 → 74 s (−44.6%), e4/multibrot3 −27..−31%, all other traffic
neutral. Mechanism notes that survive: monomorphize per exponent-class
(a runtime `exponent == 2` branch in the step cost e2 +3–6%); a new SIMD
kernel *instantiation* is a separate wasm function needing its own tier-up
warmup, and the stream kernel is one call per tile, so an untiered first
tile runs Liftoff for its entire duration (−8% instead of −45% e2e);
warmups that cost every load must be made conditional (the multibrot
warmup rides `config.exponent != 2` at pool spawn).

Conditional deep-zoom (pf64) spawn warmup (former item #1) **shipped
2026-07-08 (same day, third entry)** — see the LOG entry: `warmupDeep`
rides `config.zoom >= 47 && exponent == 2` at pool spawn; grid-z47
54.6 → 45.8 s (−16.2%), z48-i20k −12.6%, light-pf64 z48-i800 −7.1%,
accepted +23 ms on the ultra-light z85-i200 view (now a committed
grid-regression tax-guard case, along with z48-i800). Mechanism notes
that survive: at pf64 depths a warmup tile must get volume from *pixel
count*, not iteration caps — trapped/capped tiles read as 100% interior
and border_in_set fills them without running the kernel (probe: identical
wall time at cap 1000 vs 2000); 2 renders of a 256px dendrite tile
(~5.2M iters) fully tier the e2 stream kernel — doubling to 4 renders
bought nothing on the heavies and doubled the light-view tax.

Former item #1 (float-exp big-phase SIMD) **shipped 2026-07-08** as the
hybrid float-exp stream kernel + conditional `warmupFloatExp` — see the LOG
entry: z259 e2e 2375 → 1250 ms (−47.4%), float-exp geomean −27.7% wasm-level,
all other traffic neutral. Mariani–Silver for pf64 also **shipped
2026-07-08**: interior-heavy real views −57..−69% wasm-level,
grid-z48-i48000 e2e −9.7% (new committed grid-regression case); multibrot
pf64 deliberately stays ungated off the wave driver (scattered interior
pays wave overhead for nothing).

**SETTLED 2026-07-08 (negative — do not re-run): iteration-skipping at
real pf64 depths (z47–59).** Both known families fail against the output
bar; probes are committed as ignored tests in
mandelbrot/src/perturbation_test.rs (`bla_probe`,
`multiplier_interior_probe`), full numbers in the LOG entry. BLA: at
tolerances loose enough to skip meaningful work it shifts boundary-pixel
escape counts by hundreds–thousands of iterations (chaos amplifies any
rounding-path change); at safe tolerances the native win is 1.0–1.35x,
which the shipped SIMD stream kernel (~1.7x scalar) fully eats; the delta
headroom that makes BLA work simply doesn't exist below ~z250, and the e52
view's 85-iteration reference orbit leaves nothing to compose. Multiplier
interior detection: false-retires thousands of escapers at δ=1e-6 (spurious
near-returns + one tiny |2z| factor mimic contraction) and never fires on
the near-parabolic trapped channels (|m|≈1) at δ=1e-9. Consequence:
**grid-z47-i50000's ~45 s is irreducible exact work** — every remaining
pf64 lever inside byte-exact semantics has shipped. Attacking it further
requires an explicit output-policy decision (perceptual-equivalence gate
instead of byte-exactness), taken deliberately by the user, not as a side
effect of an experiment.

### WebGPU lane — the active focus (2026-11-12 directive)

Ranked by the absolute time each could save on the slowest e2e cases,
prerequisites first. These ship incrementally under the "WebGPU lane"
policy above. Replace these estimates with measurements as items run.

- ~~**G1. GPU-capable harness**~~ **done 2026-11-14**: the adapter check and
  `meta.gpu` in run-e2e, the lane override, `data-lane` on tiles, failure
  injection, gpu-check with its A/A check and holdout, and smoke-live's lane
  options. Chrome 136's `--disable-features=WebGPU`, `--disable-webgpu` and
  `--disable-blink-features=WebGPU` do not hide WebGPU; use `--disable-gpu`.
- ~~**G2. Direct (shallow) kernel**~~ **settled negative, removed
  2026-12-29.** Plain f32 fails the statistical tier even at z2, and df32 is
  4–6× slower than the wasm pool wherever it has work (LOG 2026-11-15).
  Re-open only for a cheaper extended-precision scheme. What it taught:
  - start-up is ~5–8 ms per worker, so nothing warms the GPU at pool spawn
    (dropping the warmup cost nothing measurable, LOG 2026-12-29);
  - submit → readback is ~2.8 ms per tile;
  - one GPU owner equals per-worker devices on GPU time, so keep per-worker,
    which leaves coloring parallel;
  - the Metal backend reassociates floats, so error-free transforms need an
    opaque XOR barrier on every intermediate.
- **G3. GPU perturbation, quadratic (the big one).** **Shipped behind the
  setting 2026-12-29** (LOG) for z46–z60, and from z0 since 2026-12-30. What
  is left is at the end of this item; the rest is how it got here.
  **Prototype measured
  2026-11-15 (LOG):** `bench/page/gpu-perturb.js`, gated with `gpu-check
  --module`, uses a BigInt orbit in JS, stored as f32 hi+lo. A hi-only
  orbit shifts whole tiles one way, because Z_n's rounding is common to
  every pixel. **The lo part is needed only in the multiplier 2Z + dz**
  (2026-11-16: dropping it from z = Z + dz keeps every verdict and
  gpu-truth's exact counts, and is 3–7% faster; that is now the default).
  Speed: ~32–35 Giter/s. **Periodicity settled 2026-11-16 (LOG):**
  branchless per-iteration Brent (first step peeled, cycle test in the
  loop exit, select-based power-of-two save) costs grid-z28 +16% over no
  check (the old branch-and-break shape cost +65%). It cuts interior-heavy
  views 4×. Strided checks lose on the GPU: the 2026-11-15 strided result
  came from a save bug, and fixed strides still cost as much. With the new
  defaults G3 ties wasm on grid-z28 (2824 vs 2847 ms) and beats it on
  grid-z20 (88 vs 105 ms). **Interior handling measured 2026-11-17
  (LOG):** a GPU Mariani–Silver pass, built as a shallow static tree (rings
  of 20 px blocks, then one leaf wave, every pixel listed once, periodicity
  in the ring wave only), is now the prototype default. Against brute force
  it gives z24 134 → 66 ms, z11 181 → 122 ms and grid-z28 2714 → 2424 ms,
  and the gate sees no change (fixed corpus and 140 holdout views,
  identical verdicts). wasm's own 6-wave tree, and fills done inside one
  workgroup, are settled negative on this GPU: a dependent wave costs its
  slowest pixel's latency, and seven devices do not overlap their
  dispatches. Still behind wasm: light views (z9 112 vs 56 ms, z11 122 vs
  86 ms), which sit near the ~1.3 ms per-tile round-trip floor, and grid-z36
  (296 vs 208 ms, not yet decomposed). **At pf64 depths the prototype is
  13–24× faster than wasm** (grid-z48-i48000 15.7 → 1.25 s, grid-z47-i50000
  56 → 2.3 s, same in-page harness). z ≥ 46 GPU verdicts are read against
  truth, not the wasm pf64 anchor, which is itself off the truth (LOG
  2026-11-17, 2026-11-18). Precision: user-z28 passes
  the tier. Holdout z25–z45 passes 48/80: z25–z27 13/13, z28–z31 14/18,
  failing more with depth. `src/gpu-truth.mjs` shows why: up to ~z31 the
  f64-direct anchor is the more precise side, and from ~z35 the anchor is
  the biased side (z41/z44: GPU exact on 395–399 of 400 samples, anchor
  biased +259/−130 and +140/−74). **Gate decided 2026-11-17 (Ross):**
  past the anchor/truth crossover, judge GPU output against BigInt truth
  (LOG directive of that date). **Built 2026-11-18 (LOG):** `gpu-check
  --reference auto` uses the anchor tier at spacing above 2^-37.5 and, at
  or below it (z ≥ 33 at 200 px), truth for every pixel with the same
  statistical tier and budgets (truth.json; extra absolute budgets report
  only, with the evidence logged). The crossover was measured: through
  2^-37 the anchor is closer to truth on every view, and from 2^-38 it fails
  against truth on half the views. G3's deep failures were its f32
  multiplier: rounding t = 2Z_hi + (2Z_lo + dz) drops Z_lo the same way for
  every pixel while dz ≪ ulp(Z). The prototype's `split` option (dz' =
  2Z_hi dz + ((2Z_lo + dz) dz + dc), barrier-ordered) fixes most of them:
  - fixed corpus 6/8 → 8/8 under auto;
  - holdout 62/80 → 77/80;
  - truth tier z33–z45 15/30 → 25/30 and 19/19;
  - z47–z60 corpus views 10/13 → 13/13.

  It costs +9..+22% (grid-z28 then ties wasm; the pf64 grids stay 10–16×
  faster), so use it where the truth tier judges. Residuals: a parabolic
  (cusp) drift class (hold-z43-a5595821, where split leans and plain f32
  does not), four other z33–z44 views, and z14–z15 near the lower bound.
  `src/perturb-emulate.mjs` reproduces the GPU's sign counts on the CPU:
  try it first on any new bias. **Ported to the client lane 2026-11-19
  (LOG), switched off:** `client/js/gpuPerturb.js`, routed by gpu.js for
  pixel spacing 2^-65.5..2^-37.5 (z33–z60 at 200 px), reachable only via
  `?lane=gpu`. Its output equals the prototype's (split, `[20]` blocks) on
  40/40 holdout views; fixed corpus 25/25 under `--reference auto`; holdout
  seed 2026-11-19 (z33–z60) 34/40. **Escape test fixed 2026-11-20 (LOG):**
  the f32 z = Z + dz drops dz below ulp(Z), so tiles that escape alongside
  the reference (low iteration budgets at depth) got one escape answer per
  tile (hold-z41-c1ae634a). The kernel now tests m_n + dz·(2Z_n + dz) ≥ 0
  with m_n = |Z_n|² − R² exact from the BigInt orbit (the client departs from
  the prototype here); holdout 35/40, the other 39 views unchanged.
  **Far-from-origin tiles fixed 2026-11-25 (LOG; on `main` switched off
  since 2026-11-26, lane-off verdict held over three valid runs):** a tile
  is referenced at its own centre (`referenceBlock` 1), except the tile
  holding the view origin, which keeps the origin. `gpu-check --far K` showed
  the origin reference failing from one tile away (holdout 35/40 at K = 0,
  30/27/30/29 at K = 1/2/4/8; fresh seed 36 → 23/40 at K = 3), so routing
  by distance would leave almost nothing on the GPU; per-tile references
  give the K = 0 output at every distance. The 2^32 work cap is measured
  safe for the split step (`src/gpu-dispatch.mjs`: z47 i100000 at the cap's
  edge, 147 ms alone, < 1 s with 7 devices).
  Settled on the way: per-tile BigInt orbits cost at most ~0.1–0.2 s a load
  (`src/gpu-orbit.mjs`), so no sharing is needed; and the reference is the
  origin in its own tile, else the tile centre (the longest of five
  candidates was not worth its cost). Both LOG 2026-11-30.
  **Open, in order:**
  1. **slower GPUs are unmeasured.** Every number is from one M1 Pro. The
     job size, the 15 s timeout and Auto's z46 start need a run on integrated
     graphics, ideally on Windows;
  2. **supersampled and high-DPI tiles** (400 px and up) were never gated.
     wasm switches a level or two earlier there, so Auto's range moves too;
  3. **smaller jobs without the idle GPU.** A job waits for its slowest pixel,
     and jobs are 2^28 steps since 2026-12-30, because macOS drops bigger
     ones. That costs 2–42% on heavy views against 2^29. Jobs that cap
     iterations and resume from saved state, rather than cap pixels, would
     keep every pixel busy;
  4. **z0–z45 is wasm in Auto**, and GPU only when the user picks GPU: the
     colors hold up there (LOG 2026-12-30) but it is slower end to end on
     heavy grids. Only a class where it wins belongs in Auto.
  5. **past z60** is held for Ross (LOG 2026-12-30): one constant,
     `MIN_GPU_PIXEL_SPACING`;
  6. seven of the eight storage buffers a stage gets by default are in use; a
     ninth needs `requiredLimits`.

  **The truth tier ignores differences nobody can see (Ross, 2026-12-29).**
  An escaper within truth.json's `invisibleDelta` (1e-4 iterations) of truth
  counts as equal to it on every axis. That settles the z ≥ 46 sign failures
  held since 2026-12-10. The size was measured (LOG 2026-12-29): 1e-4 moves
  the default colors by at most 1 level in 255, while 1e-3 moved them by up
  to 5, so do not raise it to pass a kernel. The pre-split kernel's bias is
  still caught. z46–z60 holdouts pass 398/400. The two known failures are
  marginal sign imbalances, each at one reference position only:
  hold-z48-5bf80650 (`--far 0`) and hold-z48-9f5669a0 (`--far 3`).
  The pf64-vs-truth question is
  no longer a blocker: f64 perturbation emulated in JS matches truth
  (39,931/40,000 exact on user-z48-i800), so wasm pf64's error is a wasm
  implementation bug, a wasm-lane accuracy item whose fix is held. Cause found
  2026-12-30 (LOG): `parse_decimal` cuts a coordinate to the bits its digit
  count implies. Until that is fixed, add zeros to a short coordinate before
  reading the wasm lane as right or wrong at depth.
- **G4. Multibrot exponents on the GPU** (the e52 view): the general-exponent
  perturbation step, at the depths the setting covers.
- **G5. Deep tiers (float-exp, z ≥ 250).** Extended-exponent or rescaled
  deltas; traffic-gated like the wasm z400+ item.
- **G6. Shader-side coloring and direct canvas present.** Skip the values
  readback when `includeValues` is off; only once a profile of G3 shows readback or
  wasm coloring in the profile.

### Direct (f64) wasm tier — fallback lane and regression guard (was the focus under the 2026-07-09 directive)

Item #1 (direct multibrot modernization) **shipped 2026-07-10** — see the
LOG entry: sqrt drop + `stream_escape_general` (powu-exact SIMD, fused
across chains) + Mariani dispatch for all exponents; the e6 view −94.9%
wasm-level, grid-z30-e6 e2e 34.5 → 4.35 s (−87.4%, cold tracks warm via
the new `warmupGeneralDirect`). Mechanism notes that survive: replicate
num-complex's square-and-multiply order exactly for bit-exactness; 4
chains beat 6/8 (small Mariani waves + refill bookkeeping punish wider
kernels); the accepted output-diff class is isolated escaper specks
ring-filled as interior (17 px across 123 validated views, same class as
tile-level rect_in_set) — any future fill-related diff must match that
signature or it's a bug. grid-z30-e6-f8a50601 is committed to
grid-multibrot.json as the direct-multibrot regression guard.

Heavy-direct e2e coverage (former item #1) **DONE 2026-07-10**:
grid-z28-i50000-543f9cfa committed to grid-regression.json (~11.0 s per
grid pass on the production build; +11 s per round per variant — use
--filter to skip it during iteration, like grid-z47).

**SETTLED 2026-07-10 (measured, cap stays): pool-cap re-audit (7 vs 8
workers).** The 2026-07-04 contention finding is overturned — the spawn
warmups fixed it (z36-i51200 with 8 workers: −0.7% warm / −5.3% cold,
vs +24% in 2026-07-04). On current builds the cap costs ~2–3% on
throughput-bound heavy grids (grid-z47 −3.1%*, ~1.6 s of 50 s; z28
−2.6%; z48-i48k −1.8%; z48-i20k −2.5%), noise on light cases, overall
geomean −1.0% — far below the old confounded ~5.7% estimate. The cap
is a deliberate UX decision (32a1c7d: leave a core for the OS; "video
decode stutters, fans spin up"), and its measured latency cost fits
that commit's "negligible" claim, so it stays. Full numbers in the LOG
entry; re-open only if the user re-weighs the UX tradeoff — the
benchmark side is answered.

Former item #1 (trapped/border direct throughput, the z28-i50000 class)
**shipped 2026-07-10** as deferred escape detection in the quadratic
stream kernel — see the LOG entry: grid-z28 e2e 11.1 → 6.2 s (−44.0%),
direct geomean −24.3% wasm-level, outputs byte-identical, deep tiers
flat. Mechanism notes that survive: exact-detection machinery in a SIMD
escape loop (norm/lt/alive/freeze-selects/masked iter) can be amortized
to stride boundaries — escaped lanes free-run safely (escape-radius
growth is monotone; inf/NaN fail the boundary lt) and a ≤stride scalar
replay from a boundary checkpoint recovers the exact escape step
byte-exactly. After any step-cost change, re-sweep chains AND stride:
both optima moved (4→6 chains, 16→32 stride). The tax lands on
low-escape-count escapers (replay + free-run are fixed per-escaper
costs) — watch syn-z10-seahorse-class cases when touching stride. The
iteration counts themselves remain irreducible (settled).

General-kernel deferred escape detection (former item #1) **shipped
2026-07-10** — see the LOG entry: e6 view 152.6 → 97.6 ms wasm-level
(−36.0%), grid-z30-e6 e2e 5.79 → 3.91 s (−32.5%, colds track — the
existing warmupGeneralDirect covers it), e3 −19.9%, all else byte-
identical noise. Re-sweep flipped the general kernel's optima to 6/32
too — the "register-hungry powu caps it at 4 chains" verdict was stale
the moment the step shed its escape machinery. Free-run safety
generalizes to every exponent d ≥ 2 (growth past R=3 is monotone for
all multibrot degrees). Accepted tax: fast-escaping high-exponent
views (holdout e50 view +12.7% = +0.7 ms/100px tile) — the class is
structurally millisecond-scale, but watch it in holdouts when touching
stride.

The FMA/rounding-class calibration run (former item #1) **DONE
2026-07-10 (settled — do not re-run at flag level)** — see the LOG
entry. The flag-only rounding class is EMPTY on this toolchain:
`wasm-opt --fast-math` is byte-identical to `-O3` alone (both argument
orders, verified at tool level — LLVM opt3 pre-canonicalizes everything
binaryen's fastMath touches), and `-C llvm-args=-enable-unsafe-fp-math`
is byte-identical too (IR reassociation needs per-instruction fast
flags stable rustc never emits; wasm has no FMA instruction to
contract into). The tolerance gate itself was exercised on both paths
(fixed corpus + holdout, A/A and real diffs) with **no tooling issues**.
Budget calibration via a synthetic rounding probe (difference-of-squares
real-part update, reverted): 9/43 corpus cases escalate in two classes —
boundary re-rolls (z28: 56% px, 7,059 flips, |Δ| 12k — flips/|Δ| axes
gate first) and **distributional drift** (user-z44: 53% px differ at
max |Δ| 0.106, zero flips — passes |Δ|, fails only fraction/blob). A
future statistical tier must accept the z44 signature while rejecting
re-rolls; that data is in the LOG. Bonus finding: the probe's DoS form
is +39%/iter on V8/M1 at identical op counts — the quadratic step's
dependency structure is performance-load-bearing; don't reorder it
without measuring. Hardware-FMA relaxed-SIMD stays blocked by the
Safari floor; rounding-class hopes now ride on the renderer survey.

The renderer survey (former item #1, user-approved) **DONE 2026-07-10
(settled — do not re-run)** — see the LOG entry (it is also the
provenance design note). Seven projects read (XaoS, iterated-dynamics/
Fractint, KF2+ [AGPL-3, not GPL], Fraktaler-3, mandelbrot-perturbator,
rust-fractal-core, Fractalshades [MIT]); clones stayed outside the
repo, no code copied. Outcome: **no importable idea survives.** The
field's exact toolkit (periodicity, cardioid/bulb, deferred bailout
with block replay — XaoS independently converged on our deferral
design) is a subset of what already shipped here; everything else is
either flip/blob-class fill (boundary tracing, solid guessing —
escalation-only, and inapplicable to smoothed escaper bands anyway),
settled-negative (SOI/series approx = BLA class; Fractalshades'
dzndz stop = multiplier interior), or deep-tier/traffic-gated
(rescaled-f64 epoch loop, reference tricks). Higher-period interior
closed forms appear nowhere in the field and have no absolute time
here. Together with the FMA calibration (same-day LOG entry), both
import lanes were closed pending the two user decisions — which
landed the same day (see below).

Relaxed-SIMD hardware FMA **SHIPPED 2026-07-10** (both user decisions
landed: statistical-equivalence tier built + dual-build cost accepted)
— see the LOG entry. Quadratic direct kernel only, in the fast lane of
the new dual build: **grid-z28 e2e 5336 → 2987 ms (−44.0% warm, −44.0%
cold)**, z36-i51200 −14.7%, z46 −13.8%, overall e2e geomean −8.7%,
deep tiers flat, size +0.1%; wasm-level direct geomean −25.8% with
every stream-kernel heavy −44..−46.5% (ms/Miter 0.40 → 0.21). Gates:
fixed corpus statistical 43/43, holdout 80/80, fallback lane
byte-identical to anchor (no re-bless needed — blessed hashes track
the fallback lane). Mechanism notes that survive: NEVER use
f64::mul_add in the scalar replay (libm call on wasm32; +139..+223%
on low-escape-count views) — replay THROUGH the same relaxed SIMD
instructions in lane 0, which is faster and exactly consistent on any
engine; the FMA step's shorter critical path (2 vs 3) moved the
chains/stride optimum to 8/64 (cfg-gated; fallback keeps 6/32; 10
chains spills — 8×4 v128 state vectors exactly fills the register
file); stride/chains never affect output (replay recovers exact
escapes on the same trajectory). Two harness lessons from the tier's
first real use: two-sample KS must consume ties on both sides
(nosmooth integer tie groups), and tail quantiles are rank-fragile
under re-roll membership churn (central p25/50/75 only).

General (multibrot) kernel relaxed-FMA (former item #1) **shipped
2026-07-10** — see the LOG entry: grid-z30-e6 e2e 3386 → 2845 ms
(−16.0% warm, −18.2% cold); relaxed lane 6 chains / stride 64. The
lever was folding the `+c` into the powu chain's final multiply
(removing a serial step), not the FMA itself. Both direct-tier kernels
now run fused bare recurrences in the fast lane; no rounding-lane
candidates remain in the direct tier.

Since then the client was rebuilt on Preact with signal-based state
(2806422), and production builds with the latest stable rustc (1.100.1
since 2026-11-25; local matches as of 2026-11-30). The 2026-11-09..12
startup experiments took their e2e verdicts on that client; the next
direct-tier targets come from discovery (startup, dispatch, main-thread
work while tiles stream), not from this list.

1. z0 whole-set small-tile wave/gather overhead — micro (accepted
   +0.6 ms/tile from the Mariani ship); only if whole-set loads ever
   matter in user data.

**Settled negatives are unchanged under the 2026-07-10 tolerance
policy — do not re-litigate them under the new bar.** BLA fails the
loosened gate as badly as the byte gate (skip-worthy tolerances shift
boundary escape counts by hundreds–thousands across whole bands) and
had no headroom at safe tolerances; multiplier interior detection is
flip-class (the zero-flip budget exists precisely for it); fill
loosenings (bigger Mariani leaves, cheaper boundary sampling) are
flip-class, escalation-only. Smooth-coloring/post-processing math now
has a sanctioned lane but stays closed on absolute-time grounds
(~2.2 ms/tile).

### Deep wasm tiers — regression guards (GPU coverage of these depths is G3/G5 above)

- Ultra-deep small-mode cost: at effective zoom ≳ 400 the hybrid's
  ComplexExp phase dominates again (syn-fexp-z500-needle −58% not −85%;
  syn-fexp-z500-cusp-hi +2.5% — near-parabolic pixels never promote).
  Options: cheaper ComplexExp step, or a rescaled-f64 epoch loop
  (Fraktaler-style). Only worth it if user data shows z400+ traffic.
  (BLA is also viable at these depths — the headroom argument above
  inverts — but same traffic gate applies.)
- ~~Orbit cache sharing across worker threads~~ **DEMOTED 2026-07-07**: the
  "orbit-dominated deep-zoom loads" claim (LOG 2026-07-04) was a
  misattribution — a cold/warm probe showed the z259 orbit costs ~18 ms per
  worker vs ~1300 ms of per-pixel ComplexExp work (fixed by the hybrid
  loop). Sharing would save ~18 ms × workers on first view; revisit only if
  very high iteration counts (long orbits) at depth show up in user data.
- ~~Smooth-coloring cost~~ **CLOSED 2026-07-08**: ~2.2 ms flat per 200px
  tile (~55 ns/px post-processing; the smooth/nosmooth pair differs by 9%
  only on light tiles). Negligible on the heavy tiles that set page-load
  times — below the action threshold under absolute-time weighting.
- Deep sub-1M dust cache cost (LOG 2026-07-20): post-clamp, the
  syn-z96-orbitclamp-minibrot case's genuine sub-1M work (~44 s at 64px)
  runs at ~27 ns/iter, cache-bound against the 16 MiB orbit table.
  Traffic-gated like the z400+ item: no real export view budgets near 1M.
- dashu precision headroom (perturbation.rs: `(zoom + 64) -> 32-bit`
  granularity): affects cold times only; correctness-sensitive.
- ~~`panic = "abort"` in release profile~~ **CLOSED 2026-07-08**: exactly
  0 bytes size delta and speed within noise — wasm32 panics already lower
  to abort, only the runtime shim changes. The real lever
  (nightly -Zbuild-std + panic_immediate_abort) is out of scope on the
  stable-toolchain policy.

**SETTLED 2026-07-09 (structural negative — do not revisit):
conjugation-symmetry tile mirroring.** The 200/128 = 25/16 factor in the
tile→complex mapping puts the real axis at fractional tile coordinate
0.64·2^tz — never on a tile or pixel boundary at any zoom, so exact mirror
pairs cannot exist in this pyramid; and the heavy deep views sit ~10^11
tiles off-axis anyway. Full arithmetic in the LOG entry.

Shipped milestones: manual f64x2 pixel pairing + tier-up warmup (2026-07-04,
−16.8% e2e; **standing rule: hand-written SIMD hot loops ship only with a
tier-up warmup and an e2e cold-pass check**); quad batching + interior checks
(2026-07-06); lane-refill stream kernel + Mariani–Silver (2026-07-07); hybrid
f64/ComplexExp float-exp loop (2026-07-07, z259 e2e −84.7%); pf64 lane-refill
stream kernel + (dz, index) Brent periodicity (2026-07-08, grid-z47 e2e
−40%, e52 −31%); general-exponent pf64 stream kernel + conditional warmups
(2026-07-08, e52 e2e −44.6%); pf64 Mariani–Silver + hybrid float-exp stream
kernel (2026-07-08); per-orbit-index Horner coefficient table + fused-chain
general step (2026-07-09, e52 e2e −73.3%, 74 → 19.8 s — mechanism note: a
long *serial* recurrence inside a SIMD step is latency-bound; interleaving
independent chains beat removing ops, −60% vs −33%); direct multibrot
modernization (2026-07-10, grid-z30-e6 e2e −87.4%); deferred escape
detection in the quadratic stream kernel + chains/stride re-sweep
(2026-07-10, grid-z28 e2e −44.0%, direct geomean −24.3% wasm-level,
byte-identical — mechanism note: exact escape detection can be amortized
to stride boundaries with a ≤stride scalar replay; after any step-cost
change, re-sweep chains and stride); deferred escape detection in the
general (multibrot) stream kernel + its own 6/32 re-sweep (2026-07-10,
grid-z30-e6 e2e −32.5%, e6 view −36.0% wasm-level, byte-identical —
both direct-tier kernels now run bare recurrences between boundaries);
initial-batch dispatch at pool-ready + 100 ms grace (2026-07-10, overall
e2e geomean −16.0% — mechanism note: spawn warmups only trigger tier-up,
the TurboFan swap needs idle CPU; re-check z28 first-tile curves after
any warmup/pool/dispatch-timing change); single-pool startup — URL config
parsed before the pool spawns (2026-07-10, light/mid cases −3.5..−7.1%,
overall geomean −3.6%, z30-e6 cold −4.3% — kills the double
spawn+warmup cycle and the throwaway default-view tile burst on every
shared-link load; harness rule: never use puppeteer request interception
around this client — it intermittently stalls worker spawns; block
off-localhost via --host-resolver-rules like run-e2e). Per-load floor
after both ships: ~45 ms bundle+init, ~50 ms pool spawn+warmup, 100 ms
tier-up grace, dispatch ≈ 190 ms; remaining levers are the grace itself
(load-bearing) and spawn cost. Relaxed-SIMD hardware FMA dual-build +
statistical-equivalence output tier (2026-07-10, grid-z28 e2e −44.0%
warm and cold, overall e2e geomean −8.7%, direct geomean −25.8%
wasm-level — first ship through the statistical gate; mechanism notes:
replay through the kernel's own relaxed SIMD instructions, never
f64::mul_add on wasm32; the cheaper FMA step moved the quadratic
optimum to 8 chains/stride 64 in the fast lane only). Light-view tier-up grace skip (2026-11-09: power-2 direct-depth views at
maxIterations × ss² ≤ 2000 flush at pool-ready; grid-z20 e2e −22%, cold
−21..−25%; heavy views keep the grace — at grace 0 grid-z28 went bimodal,
one pass 5.1 s on Liftoff). Deferred share-URL strip (2026-11-11:
`history.replaceState` moved from boot to the first rendered tile;
light/mid shared-link views −5..−11% e2e, ~20–30 ms per load; mechanism
note: in Chrome a startup replaceState blocks the browser process's main
thread ~40 ms and dedicated-worker host creation queues behind it, so the
backlog's "~70–80 ms of worker init" was mostly that wait — keep
browser-process work off the path to pool spawn). Each worker now takes
~30 ms after it starts (script eval ~6 ms, cached wasm compile <1 ms,
init warmup ~15 ms). Skipping the init warmup on light views is **settled negative
(2026-11-12)**: grid-z20 went +7.3% slower and border-dense light views
+4..+6% slower, because Liftoff on the first wave costs more than the
warmup's ~15 ms even at budget ≤ 2000; keep the warmup on every spawn.
Remaining startup candidate: the post-load recolor pass (46 messages right
after the last tile; not in the metric, so it needs a metric for
post-load main-thread jank first).
