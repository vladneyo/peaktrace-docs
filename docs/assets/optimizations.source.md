# Optimization Patterns Catalog

**Created**: 2026-04-17
**Updated**: 2026-11-28

A case-by-case dictionary of performance optimization patterns proven on
measured rendering and DSP hot paths. Most entries come from the spectrogram
renderer in `app/src/components/spectrogram_component.rs` and worker in
`dsp/src/modules/spectrogram.rs`; bounded-batch scratch sizing also covers the
multiband vectorscope. Each entry is self-contained so it can be applied to
other modules (spectrum, oscilloscope, loudness, pitch, or future components)
whenever a similar problem class is encountered.

## How to use this document

Each entry has the same four-section shape:

1. **Problem / assumption / detected issue** — what was wrong and how it was
   measured.
2. **Solution** — what was changed, pointing at concrete code references.
3. **How it works** — the mechanism and invariants, including trade-offs and
   the conditions under which the pattern does *or does not* apply.
4. **When to reuse** — concrete signals in a new codebase location that this
   pattern is applicable. Often includes a Mermaid diagram.

Pick patterns by matching a profile finding to the **"Problem"** bullet, not
by matching a technology (e.g. "should I add SIMD?"). Every pattern here
landed only after it was justified by a measurement.

Most measurements quoted in individual entries are historical darwin-aarch64
release results from the spectrogram overhaul (phases 0–7 of
`plans/done/2026-04-17-spectrogram_performance_overhaul.md`) and its artifact
layout. Preserve them as evidence of those patterns, but use the current
workflow below for new runs.

---

## Brief: the performance harness used to validate each pattern

Every optimization below was validated using a small, deterministic
performance harness located under `app/tests/`:

- `app/tests/perf_support/` — shared scaffolding for perf harness runs.
- `perf/matrix/spectrogram.toml` — 40 scenarios across sample rate, hop
  size, block size, viewport, profile, and fixture signal.
- `app/tests/spectrogram_perf.rs` — typed binder from manifest axes to the
  spectrogram app scenario.
- `app/tests/spectrogram_downsample_regression.rs` — per-pixel correctness
  regression that guards the SIMD and parallel paths with a ±1 LUT index
  bound against a naive scalar reference.

Each current run is stored under
`artifacts/runs/<series>/<run-id>/`. Compact mode is the default and writes a
bounded `summary.json`/`report.md`, exact aggregate `metrics.json`, complete
`metadata.json`, and terminal `run.json`. Full mode adds
`detail/matrix.csv`, `detail/folded.stacks`, and one streamed
`detail/spans.json`; use it only when aggregate evidence cannot answer the
question.

The `perf` crate also owns optional macOS diagnostics behind the
`macos-diagnostics` feature: egui render-stat log parsing, WindowServer CPU
sampling, Quartz surface audit, powermetrics GPU sampling, Core Animation
trace capture, Metal System Trace capture, and visibility-delta evidence.
Normalized results belong in `diagnostics/`; raw streams and trace bundles
belong in `collector_raw/`. These are run-level sidecars, not per-stage probes.
Use them when a finding needs GPU/compositor attribution; CPU trap totals alone
cannot prove a GPU bottleneck.

Stages are named `G0..G5.4`:

- `G0` analyzer dispatch, `G1` spectrogram ingest, `G2` FFT + reassignment,
  `G3` column emission scroll bookkeeping.
- `G4.0` cold full downsample, `G4.1` partial downsample, `G4.2` patch
  staging.
- `G5` UI draw UV prep (atlas-window math via `oldest_u` + UV range; sibling to `G5.2`–`G5.5`, not an
  inclusive parent), `G5.1` texture upload, `G5.2` image submission,
  `G5.3` axes/grid/legend, `G5.4` hover overlay, and `G5.5` clipped-hop marker overlay.

A new module adopting these patterns should first carve out analogous stages
(see "Pattern M-1: Disjoint stage scopes"), then capture one compact run per
change under a stable series and comparison identity. Configure automatic best
selection only after a primary metric, both meaningful improvement margins,
and regression guards are calibrated; routine runs do not require manual
promotion.

---

## Table of contents

**[M — Measurement patterns](#measurement-patterns)**
- [M-1 — Disjoint stage scopes](#m-1--disjoint-stage-scopes)
- [M-2 — Warm-up + tier-cold scenarios](#m-2--warm-up--tier-cold-scenarios)

**[H — Hot-loop patterns](#hot-loop-patterns)**
- [H-1 — Branch-free clamped-cast indexing](#h-1--branch-free-clamped-cast-indexing)
- [H-2 — Cache 1:1 fast-path flags outside the pixel loop](#h-2--cache-11-fast-path-flags-outside-the-pixel-loop)
- [H-3 — Hoist possibly-aliasing loads](#h-3--hoist-possibly-aliasing-loads)
- [H-4 — Write through `bytemuck::cast_slice_mut` as `u32`](#h-4--write-through-bytemuckcast_slice_mut-as-u32)
- [H-5 — Pre-baked `u32` LUT reused across frames](#h-5--pre-baked-u32-lut-reused-across-frames)

**[S — SIMD patterns](#simd-patterns)**
- [S-1 — `wide::f32x4` lane reduction with scalar tail](#s-1--widef32x4-lane-reduction-with-scalar-tail)
- [S-2 — Pairwise reduction for determinism](#s-2--pairwise-reduction-for-determinism)
- [S-3 — Min-row gate against SIMD](#s-3--min-row-gate-against-simd)
- [S-4 — Per-element SIMD transform (no cross-element dependency)](#s-4--per-element-simd-transform-no-cross-element-dependency)

**[P — Parallelism patterns](#parallelism-patterns)**
- [P-1 — Dedicated named thread pool, not global rayon](#p-1--dedicated-named-thread-pool-not-global-rayon)
- [P-2 — Pixel-area threshold for parallel dispatch](#p-2--pixel-area-threshold-for-parallel-dispatch)
- [P-3 — Row-disjoint `par_chunks_mut` fan-out](#p-3--row-disjoint-par_chunks_mut-fan-out)

**[A — Allocation & handoff patterns](#allocation--handoff-patterns)**
- [A-1 — Rotating `Arc<T>` pool with `strong_count` discipline](#a-1--rotating-arct-pool-with-strong_count-discipline)
- [A-2 — Reserve pixel capacity once per geometry change](#a-2--reserve-pixel-capacity-once-per-geometry-change)
- [A-3 — Resize-in-place instead of re-constructing buffers](#a-3--resize-in-place-instead-of-re-constructing-buffers)
- [A-4 — Size scratch to the producer's maximum batch](#a-4--size-scratch-to-the-producers-maximum-batch)
- [A-5 — Page-retaining global allocator for per-frame UI churn](#a-5--page-retaining-global-allocator-for-per-frame-ui-churn)

**[SC — Scheduling & state patterns](#scheduling--state-patterns)**
- [SC-1 — Amortize cold rebuild into incremental fill](#sc-1--amortize-cold-rebuild-into-incremental-fill)
- [SC-2 — Drain-throttle cap on backlog columns](#sc-2--drain-throttle-cap-on-backlog-columns)
- [SC-3 — Distinguish genuine resize from cold init](#sc-3--distinguish-genuine-resize-from-cold-init)
- [SC-4 — `ViewComponent::update_config` is called every frame](#sc-4--viewcomponentupdate_config-is-called-every-frame)
- [SC-5 — Repaint-rate ceiling + pipeline idle-skip](#sc-5--repaint-rate-ceiling--pipeline-idle-skip)

**[G — GPU-level patterns](#gpu-level-patterns)**
- [G-1 — Disable window transparency for opaque content](#g-1--disable-window-transparency-for-opaque-content)
- [G-2 — Replace egui_plot with direct painter for fixed-viewport visualizers](#g-2--replace-egui_plot-with-direct-painter-for-fixed-viewport-visualizers)
- [G-3 — Batched `epaint::Mesh` for point clouds](#g-3--batched-epaintmesh-for-point-clouds)
- [G-4 — Evaluate analytic coverage in a fragment shader](#g-4--evaluate-analytic-coverage-in-a-fragment-shader)

**[OI — Open investigation concerns](#open-investigation-concerns)**
- [OI-1 — Feature isolation does not isolate GPU load](#oi-1--feature-isolation-does-not-isolate-gpu-load)

**[X — Explicitly ineffective approaches](#explicitly-ineffective-approaches)**
- [X-1 — CPU-only toggles do not reduce GPU](#x-1--cpu-only-toggles-do-not-reduce-gpu)

---


# Measurement patterns

Everything below this section depends on having good measurement first. If
the patterns are applied without the measurement discipline, the changes
cannot be validated, regressions become invisible, and later agents cannot
reconstruct which change produced which effect.

## M-1 — Disjoint stage scopes

### Problem / assumption / detected issue

In the first spectrogram profile, `G4 ui_prep_downsample_lut` showed 91.50%
of pipeline total and `G5.1 texture_upload_dirty_rect` showed 2.49%. The
numbers were wrong because the `G5.1` scope was opened **inside** the `G4`
scope on the full-rebuild path — both stages measured the same texture
upload nanoseconds. `share_of_total` was not actually disjoint; it summed
to more than 100%.

**How it was detected**: adding the sub-stages below revealed that
`G4.0 + G4.1 + G4.2 + G5.1` no longer summed to `G4 + G5.1` — the old
`G4` was "eating" the entire texture-upload window.

### Solution

1. Split one umbrella stage into sub-stages that correspond to disjoint code
   paths. `G4` became `G4.0 UiPrepDownsampleFull`, `G4.1 UiPrepDownsamplePartial`,
   `G4.2 UiPrepPatchStaging` — each wraps exactly one branch of the render
   dispatch.
2. Un-nest child scopes: end the `G4.*` scope before any call that itself is
   already instrumented (`texture.set`, `load_texture`, `set_partial` are
   `G5.1`).
3. Use `::perf::trap!("stage.id", { ... })` block scopes so the guard always
   ends at the correct brace.

See `app/src/components/spectrogram_component.rs` for the disjoint trap
placement in `render()`.

### How it works

A profile of share percentages is only meaningful if the stages partition
wall time. Nesting two measured scopes silently produces double-counting: a
10 ms stage inside a 20 ms stage makes the outer stage look like 20 ms even
though only 10 ms was "new" work. When the ratio between an outer and inner
stage is questioned ("why does G4 = 91% and G5.1 = 2.5%, but G5.1 is
literally a texture upload that I know costs millis?"), nesting is almost
always the answer.

**Invariant**: each stage enum variant corresponds to exactly one code
region. Code regions do not overlap in the call graph. When a new stage is
added, its region must be carved out of an existing stage, not layered on
top.

### When to reuse

Every time a new module is instrumented. Start by choosing 5–10 stable dotted
`perf` trap ids that cover the pipeline end-to-end. Review the placement by
checking exclusive stage totals on a real run. If summed inclusive views exceed
wall time by more than expected parent/child overlap, there is likely a nested
scope somewhere.

```mermaid
flowchart LR
  subgraph Bad["Nested — double counts"]
    B1[G4 scope opens] --> B2[downsample] --> B3[G5.1 opens inside G4] --> B4[upload] --> B5[G5.1 closes] --> B6[G4 closes]
  end
  subgraph Good["Disjoint — true share"]
    G1[G4.0 opens] --> G2[downsample] --> G3[G4.0 closes] --> G4[G5.1 opens] --> G5[upload] --> G6[G5.1 closes]
  end
```

## M-2 — Warm-up + tier-cold scenarios

### Problem / assumption / detected issue

Scenario `p50_ns` and `p95_ns` were wildly different for the same stage
(e.g. G4 `p50 ≈ 42 ns`, `p95 ≈ 21,459 ns`). Interpretation: 127 of 128
iterations were the steady-state partial path; exactly one iteration was a
cold full rebuild. The cold-rebuild outlier dominated `total_ns` and made
every phase delta look like noise because the single outlier was louder
than any real micro-optimization.

### Solution

1. `perf::scenario::run_one` runs `DEFAULT_WARMUP_ITERS = 16` iterations with
   traps disabled before resetting and enabling them for the measured loop.
   This pushes cache / thread-pool / FFT-plan / texture-handle startup out of
   the measured window.
2. Added `tier_cold` scenarios with `iterations = 1, warmup_iters = 0` so
   the cold start path stays measurable — just in its own scenario row,
   not inside a warmed scenario's tail.

See `perf/src/scenario.rs` and the `SpectrogramPerfScenario::warmup_iters`
field.

### How it works

Without warm-up, first-iteration cost (allocator fast path warm-up, branch
predictor training, CPU frequency scaling up, FFT twiddle table first
touch, thread pool spin-up, `egui::load_texture` one-shot setup) is mixed
into the steady-state measurement. Because these costs are O(1) per run,
they bias `mean_ns` and dominate `total_ns` for short benches. The warmed
measurement answers "how much does a steady frame cost?"; the cold-tier
scenario answers "how much does the first frame cost?". **Both questions
are legitimate; they just should not be mixed.**

### When to reuse

Any time a bench reports both very low `p50` and very high `p95` for the
same stage. That bimodality is almost always a cold-path outlier. The fix
is always the same: add warm-up iterations to the main bench and add a
separate one-shot scenario to keep the cold path visible.

```mermaid
flowchart TB
  start[Scenario start] --> warm["warmup_iters × step() — traps OFF"]
  warm --> reset[perf reset + enable]
  reset --> measured["iterations × step() — traps ON"]
  measured --> report[emit compact summary / exact metrics / terminal marker]
```

---

# Hot-loop patterns

These patterns target scalar throughput in the innermost per-pixel /
per-sample loop — the tight loop body that runs millions of times per
second and whose cost dominates `mean_ns` after stage-level issues are
fixed.

## H-1 — Branch-free clamped-cast indexing

### Problem / assumption / detected issue

The old `display_unit_to_lut_index` called `.round()` followed by `.clamp()`
in the pixel loop. `round()` is a library call on some backends and
`clamp()` is two branches. On the 1280×720 × many-iteration hot path this
adds up.

### Solution

```rust
#[inline(always)]
fn display_unit_to_lut_index(u: f32) -> usize {
    let unit = u.clamp(0.0, 1.0);
    (unit * 255.0 + 0.5) as u32 as usize
}
```

The `+ 0.5) as u32` is algebraically `floor(u * 255 + 0.5)` which equals
`round(u * 255)` for `u ∈ [0, 1]`; the pre-cast `clamp` keeps us in-range,
so the `as u32` cast cannot wrap. No call, no branches.

See `app/src/components/spectrogram_component.rs::display_unit_to_lut_index`.

### How it works

Once the input is clamped to `[0, 1]`, `u * 255.0 + 0.5` is in `[0.5, 255.5]`
— always a legal `u32` and always the correct bucket under banker-less
round-half-up. `as u32` truncates toward zero, which on a positive input
equals `floor`. This collapses two library calls + two branches into four
float ops + one cast, which vectorizes with `wide::f32x4` cleanly for the
SIMD variant.

**Invariant**: the `u.clamp(0.0, 1.0)` must stay *before* the multiply; if
the clamp is moved after, `NaN` or out-of-range inputs can trip UB on the
cast. Even with `forbid(unsafe_code)`, Rust's `as u32` of an out-of-range
float is a defined but surprising value (saturates) — the clamp is a
correctness guard, not just a speed guard.

### When to reuse

Any `[0, 1] → [0, N)` discrete lookup with a float input, especially in a
loop where the index feeds a LUT read. Works for LUT-indexed color,
dB-to-color, or amplitude-to-row-index mappings.

## H-2 — Cache 1:1 fast-path flags outside the pixel loop

### Problem / assumption / detected issue

`rebuild_source_ranges` computes, per destination pixel, the source span it
pools from. In many viewports the ratio is 1:1 (no pooling) — a single
source pixel maps to a single destination pixel. The inner loop was
re-computing `(src_x1 - src_x0) == 1 && (src_y1 - src_y0) == 1` every
iteration to detect this case.

### Solution

Cache the result as a `bool` flag inside `SourceXRange` and `SourceYRange`
when the ranges are built:

```rust
type SourceXRange = (usize, usize, f32, bool); // (src_x0, src_x1, peak_lock, is_single_col)
type SourceYRange = (usize, usize, bool);       // (src_y0, src_y1, is_single_row)
```

Then the pixel loop becomes:

```rust
if is_single_col && is_single_row {
    // 1:1 fast path: single grid read, single LUT lookup
    row_pixels[dx] = lut_u32[Self::display_unit_to_lut_index(grid[src_x0 * src_h + src_y0])];
    continue;
}
```

See `app/src/components/spectrogram_component.rs::fill_row` and
`::rebuild_source_ranges`.

### How it works

Precomputing a flag is pure work reduction: `rebuild_source_ranges` runs
once per geometry change (rarely), while the pixel loop runs `dst_w × dst_h`
times per frame. Moving the comparison out of the hot loop exchanges two
subtractions and two equality checks per pixel for a single AND of two
pre-computed booleans. On a 1280×720 viewport that is ~921k saved
subtraction pairs per frame.

**Invariant**: every time the ranges are rebuilt, the flags must be
rebuilt too. Any future expansion of `SourceXRange` must preserve the
invariant that `flag == true` iff the range is degenerate (1 pixel wide).

### When to reuse

Any loop that has a "degenerate case" it can short-circuit on. Examples in
this codebase we have not yet fully exploited:

- Spectrum component: `lod_target_points_scales_with_viewport_width` at
  `app/src/components/spectrum_component.rs:1058` — the "one source point
  per dest pixel" case.
- Oscilloscope: triggered / untriggered downsample when the ring is 1:1
  with screen width.

```mermaid
flowchart LR
  subgraph Before["Per-pixel branch on range width"]
    B1["compute dx = src_x1 - src_x0"] --> B2["dx == 1 && dy == 1?"] --> B3[fast path]
    B2 --> B4[pool path]
  end
  subgraph After["Per-pixel branch on cached flag"]
    A1["is_single_col && is_single_row?"] --> A2[fast path]
    A1 --> A3[pool path]
  end
```

## H-3 — Hoist possibly-aliasing loads

### Problem / assumption / detected issue

Inside the pixel loop, the code read `snapshot.height`, `snapshot.grid`,
`buffer.size[0]`, and `source_y_ranges[dy]` on every iteration. The Rust
optimizer cannot prove those fields do not alias each other (they are
behind a reference each), so it reloads them on every access.

### Solution

Hoist before the loop and assign to locals:

```rust
let src_h = snapshot.height;
let dst_w = buffer.size[0];
let dst_h = buffer.size[1];
let grid = snapshot.grid;
let y_ranges = &source_y_ranges[..y_count];
let x_ranges = &source_x_ranges[dst_x0..x_end];
```

The optimizer then treats each local as an SSA value and keeps it in a
register for the entire loop.

See `app/src/components/spectrogram_component.rs::downsample_snapshot_span_to_buffer`.

### How it works

Aliasing is a pessimistic-by-default property in the Rust compiler. Even
when the programmer knows `buffer` and `snapshot` cannot alias (they come
from different lifetimes with non-overlapping types), LLVM cannot prove it
without hints. Hoisting to a local is the "manual noalias" annotation —
once it is in a local, there is no referent for the optimizer to worry
about.

### When to reuse

Any inner loop that reads fields through multiple references. Particularly
for loops that read from one reference and write through another. Rule of
thumb: if the loop body references `.x`, `.y`, or `[i]` through a reference
more than twice, hoist.

## H-4 — Write through `bytemuck::cast_slice_mut` as `u32`

### Problem / assumption / detected issue

Writing `Color32` (a four-`u8` struct) to `buffer.pixels: Vec<Color32>` in
the inner loop generated a sub-optimal store pattern. The compiler saw
struct writes as four potentially-scalable byte stores. For
unaligned-byte-write pipelines this is slower than a single 32-bit store.

### Solution

View `&mut [Color32]` as `&mut [u32]` via `bytemuck::cast_slice_mut` once
per call, then write `u32` LUT entries directly:

```rust
let pixels_u32: &mut [u32] = bytemuck::cast_slice_mut(&mut buffer.pixels);
// ... in the loop:
row_pixels[dx] = lut_u32[lut_idx];
```

The LUT itself is pre-baked as `Vec<u32>` (see
[H-5](#h-5--pre-baked-u32-lut-reused-across-frames)) so the write is a
single 32-bit store. See
`app/src/components/spectrogram_component.rs:605` and
`new()::color_lut_u32`.

### How it works

`Color32` is `#[repr(C)]` with four `u8` fields, which is layout-compatible
with `u32` on little-endian targets. `bytemuck` asserts this at compile
time. The cast is zero-cost — same pointer, different type. But the
generated store instruction is now one aligned 32-bit write instead of
four byte writes, which aarch64 issues in one micro-op instead of four.

**Invariant**: the LUT must be built in the same byte order as the target
platform's `u32` layout. `bytemuck` handles the static assertion; the
dynamic discipline is just "keep the LUT as `u32` throughout" — never cast
back and forth.

### When to reuse

Any inner loop writing `Color32`, `[u8; 4]`, `[f32; 2]` (complex), or any
POD struct whose layout maps to a single machine word. Oscilloscope path
writes: if ever `ColorImage`-like state is populated per pixel, adopt this
pattern before tuning the loop further.

## H-5 — Pre-baked `u32` LUT reused across frames

### Problem / assumption / detected issue

The LUT was originally built as `Vec<Color32>` and read inside the inner
loop. Every read required a conversion back to `u32` for the write. The
conversion is cheap individually but runs `dst_w × dst_h` times per frame.

### Solution

Build the LUT once, at `SpectrogramComponent::new()` time, in both forms if
needed — but the hot-loop form is `Vec<u32>`:

```rust
let lut_u32 = bytemuck::cast_slice::<Color32, u32>(&lut).to_vec();
// ... stored as self.color_lut_u32: Vec<u32>
```

See `app/src/components/spectrogram_component.rs::new()`.

### How it works

LUTs are a classic precomputation pattern: move work from per-iteration to
per-construction. Because the conversion is lossless (one direction is a
compile-time type view, the other is a byte-level copy), the two
representations stay in sync by construction. The hot loop touches only
the `u32` form; the `Color32` form is used once at startup for
color-lerping.

**Invariant**: if the LUT ever becomes "hot-swappable" (e.g. user picks a
different palette at runtime), the `u32` form must be rebuilt alongside
the `Color32` form, and both must be swapped atomically from the render's
perspective. For `SpectrogramComponent` today the LUT is fixed at
construction.

### When to reuse

Any data the hot loop reads that does not change per frame. Good
candidates: color palettes, frequency-to-row mappings (when grid geometry
is stable), dB-to-display-unit mappings, window function weights for a
fixed FFT size. Bad candidates: anything that varies with the audio
snapshot or the viewport.

---

# SIMD patterns

These patterns target the arithmetic pool reduction and any other
accumulator-over-contiguous-floats kernel. Rust-side SIMD here is done via
the `wide` crate (`forbid(unsafe_code)` rules out `std::simd` and
intrinsics).

## S-1 — `wide::f32x4` lane reduction with scalar tail

### Problem / assumption / detected issue

`pool_max_sum` accumulates `max` and `sum` over a contiguous slice of up
to thousands of `f32`s per output pixel. Scalar code does 1 compare + 1 add
per float; SIMD can do 4 at a time on aarch64 NEON without `unsafe`.

### Solution

```rust
let rows_lanes = src_rows & !3usize;  // round down to multiple of 4
let mut max_v = f32x4::ZERO;
let mut sum_v = f32x4::ZERO;
for src_col in src_x0..src_x1 {
    let col = &grid[col_offset + src_y0..col_offset + src_y1];
    let (head, tail) = col.split_at(rows_lanes);
    for chunk in head.chunks_exact(4) {
        let v = f32x4::from([chunk[0], chunk[1], chunk[2], chunk[3]]);
        max_v = max_v.max(v);
        sum_v += v;
    }
    for &v in tail {
        if v > max_tail { max_tail = v; }
        sum_tail += v;
    }
}
```

See `app/src/components/spectrogram_component.rs::pool_max_sum`.

### How it works

`wide::f32x4` compiles to 4-lane NEON on aarch64 and SSE2 on x86_64. The
inner `chunks_exact(4)` loop does one vector `max` and one vector `add`
per 4 floats. The tail (non-multiple-of-4 remainder) runs scalar — there
is no SIMD "cleanup lane" mechanism without `unsafe`, so the tail loop is
the cheapest safe way to handle it.

The `& !3usize` (round down to multiple of 4) uses bit manipulation
instead of `(n / 4) * 4` because the former is branchless and the compiler
often fails to recognize the latter as the same operation when `n` is
unsigned.

### When to reuse

Any reduction over a contiguous `&[f32]` with a simple accumulator (sum,
min, max, dot product). Critical constraint: the accumulator must be
**associative** enough that a lane-split + reduce is equivalent to the
scalar ordering. See [S-2](#s-2--pairwise-reduction-for-determinism) for
the determinism rule.

Bad fits: non-associative operations (e.g. running mean with a recurrence
on the previous sample — that is sequential by construction).

## S-2 — Pairwise reduction for determinism

### Problem / assumption / detected issue

After the `f32x4` loop, we have 4 `f32` lanes in `max_v` and `sum_v`. The
naive way to reduce is `max_arr[0].max(max_arr[1]).max(max_arr[2]).max(max_arr[3])`
— a left-associative chain. For `sum` this is `a + b + c + d` evaluated
left-to-right. But floating-point addition is not associative, so the
result depends on the order, and on some backends `wide` may hint the
compiler to reassociate into a pairwise reduce, while on others it does not.
Different hardware paths produced output that differed by 1 LUT index —
enough to break bit-exact regression tests.

### Solution

Always reduce pairwise, explicitly:

```rust
let max_lanes = max_arr[0].max(max_arr[1]).max(max_arr[2].max(max_arr[3]));
let sum_lanes = (sum_arr[0] + sum_arr[1]) + (sum_arr[2] + sum_arr[3]);
```

Parentheses force the compiler to emit exactly that instruction order. The
output is now independent of the runtime SIMD feature detection.

See `app/src/components/spectrogram_component.rs::pool_max_sum` tail.

### How it works

Pairwise reduction pairs up adjacent lanes first, then combines the pairs.
For `f32`, `(a + b) + (c + d)` has a well-defined rounding pattern under
IEEE-754 that does not depend on hardware. Any SIMD reduce intrinsic that
produces a different bit pattern is wrong from our contract's perspective,
and the explicit parentheses prevent the compiler from "helpfully"
reassociating.

**Invariant**: the bit-exact regression test
(`app/tests/spectrogram_downsample_regression.rs`) must continue to hold
against a naive scalar reference, modulo the ±1 LUT index bound. If a
future optimization changes the reduction order, the test must still
pass.

### When to reuse

Any time a SIMD reduction produces a float that drives a discrete output
(LUT index, bucket number, pixel color). If the consumer only uses the
float as an intermediate for another float computation, the determinism
requirement relaxes (the error will either be absorbed by subsequent
rounding or amplified — profile and decide). For all consumer-visible
outputs, use pairwise.

## S-3 — Min-row gate against SIMD

### Problem / assumption / detected issue

For very narrow strips (`src_rows < 4`), the SIMD setup overhead (slice
split, chunk head/tail split, lane-reduce tail) costs more than the
scalar version saves. The SIMD path was slower below some threshold.

### Solution

Gate on a minimum row count:

```rust
const SIMD_MIN_ROWS: usize = 4;
if src_rows < Self::SIMD_MIN_ROWS {
    // scalar fallback
    ...
    return (max_value, sum_value);
}
// SIMD path
```

See `app/src/components/spectrogram_component.rs::pool_max_sum`.

### How it works

SIMD has a fixed overhead per call (slice splitting, vector register
loads). Below the break-even point, that overhead exceeds the arithmetic
saved. The threshold is hardware-dependent — 4 is conservative for
aarch64 and x86_64. The measurement loop in
`spectrogram_downsample_regression` validates both paths produce
bit-identical output, so there is no correctness cost to the gate.

**Invariant**: the scalar fallback and the SIMD path must produce
bit-identical output for inputs that hit both paths. The regression test
covers this.

### When to reuse

Any SIMD kernel that may be called with small inputs. Pick the threshold
experimentally: find the smallest `N` at which the SIMD path is strictly
faster, then round up to the next power of 2 for safety margin.

## S-4 — Per-element SIMD transform (no cross-element dependency)

### Problem / assumption / detected issue

`BandAnalyzer::transform_spectrum_to_bin_energy` computed
`re * re + im * im * norm_factor` for each spectrum bin in a scalar loop.
With 256–2049 bins per band × 3 bands per hop, this loop runs millions
of times per second. The output at bin `k` is a pure function of
`spectrum[k]` alone — there is no accumulator shared across bins.

Because this is not a reduction, the patterns in
[S-1](#s-1--widef32x4-lane-reduction-with-scalar-tail) and
[S-2](#s-2--pairwise-reduction-for-determinism) (cross-lane reduction,
pairwise combine) do not apply. A simpler SIMD form is possible: load
4 independent (re, im) pairs into parallel lanes and compute per-lane.

### Solution

```rust
use wide::f32x4;
let norm = self.norm_factor;
let bins = self.spectrum.len();
let simd_end = bins - (bins % 4);
let norm_v = f32x4::splat(norm);

let mut i = 0;
while i < simd_end {
    let re = f32x4::from([
        self.spectrum[i].re,   self.spectrum[i + 1].re,
        self.spectrum[i + 2].re, self.spectrum[i + 3].re,
    ]);
    let im = f32x4::from([
        self.spectrum[i].im,   self.spectrum[i + 1].im,
        self.spectrum[i + 2].im, self.spectrum[i + 3].im,
    ]);
    let arr = ((re * re + im * im) * norm_v).to_array();
    self.bin_energy[i]     = arr[0];
    self.bin_energy[i + 1] = arr[1];
    self.bin_energy[i + 2] = arr[2];
    self.bin_energy[i + 3] = arr[3];
    i += 4;
}
for j in simd_end..bins {
    self.bin_energy[j] = self.spectrum[j].norm_sqr() * norm;
}
```

See `dsp/src/modules/spectrogram.rs::BandAnalyzer::transform_spectrum_to_bin_energy`.

### How it works

Four `Complex<f32>` values (8 floats: `re0 im0 re1 im1 re2 im2 re3 im3`)
are gathered into two `f32x4` vectors — one for all four `re` components,
one for all four `im` components. The per-lane computation `re*re + im*im`
then runs 4 outputs in parallel with no inter-lane dependency.

**Why this differs from S-1/S-2**: S-1 accumulates `max` and `sum` across
rows — a *cross-element* reduction where lane N affects the final scalar.
S-4 computes each output independently; there is no accumulator and no
combine step at the end. This means:
- No pairwise reduction (S-2) is needed.
- No min-row gate (S-3) is needed — every `bins % 4 == 0` case runs
  fully SIMD; the scalar tail handles the 0–3 residuals.
- The output is bit-identical to scalar by construction: each lane
  executes the same FP operations as the scalar path in the same order,
  with no reassociation.

The `while i < simd_end` form (rather than `for chunk in
spectrum.chunks_exact(4)`) avoids the `chunks_exact` adapter overhead and
lets the compiler see the scalar increment directly.

**No `bytemuck` required**: accessing `.re` and `.im` fields directly
avoids a dependency on `num_complex`'s optional `bytemuck` feature and
keeps the DSP crate's dependency footprint minimal.

### When to reuse

Any loop of the form `output[i] = f(input[i])` where `f` is a small
arithmetic expression over one or two floats — i.e. **no accumulator**
across iterations. Good candidates in this codebase:

- Spectrum `dB` conversion: `output[i] = (input[i] * scale).log10() * 20.0`
- Oscilloscope sample normalization: `output[i] = input[i] * inv_max`
- Any `Vec<Complex<f32>>` → `Vec<f32>` energy or phase extraction

Key signal that S-4 applies rather than S-1: when you write `for (dst, src)
in out.iter_mut().zip(inp.iter()) { *dst = f(*src); }` with no `let mut acc`
above it.

---

# Parallelism patterns

Parallelism is the pattern class most likely to increase total CPU-time
for a latency win. Apply sparingly, with a threshold, and with a
dedicated pool — never with the global rayon pool that egui and tokio
already contend on.

## P-1 — Dedicated named thread pool, not global rayon

### Problem / assumption / detected issue

Sharing rayon's global pool between the UI render fan-out, egui background
work, and tokio runtime causes contention: worker threads get pulled
between unrelated tasks, cache lines bounce, and priority inversion is
possible.

### Solution

Build a dedicated thread pool in the component's constructor:

```rust
const RENDER_THREADS: usize = 4;
let thread_pool = Arc::new(
    rayon::ThreadPoolBuilder::new()
        .num_threads(RENDER_THREADS)
        .thread_name(|idx| format!("spectrogram-render-{idx}"))
        .build()
        .expect("failed to build spectrogram render thread pool"),
);
```

Dispatch via `self.thread_pool.install(|| ...)` so `par_*` inside runs on
this pool, not the global one.

See `app/src/components/spectrogram_component.rs::new()` and
`::downsample_snapshot_span_to_buffer`.

### How it works

`rayon::ThreadPool::install` sets the thread-local current pool for the
closure's duration. Any `par_iter` / `par_chunks_mut` inside it uses the
component-owned workers. Threads outside the closure are unaffected.
Naming the threads (`spectrogram-render-{idx}`) surfaces them in
`powermetrics`, `htop`, Instruments, and crash logs — so a future
investigation can trivially attribute CPU to this module.

**Pool sizing**: 4 workers matches Apple Silicon's 4-wide performance
cluster. On other targets, `num_cpus::get_physical() / 2` or a
configurable default is reasonable.

**Invariant**: the pool must be `Arc`-wrapped so the component can be
cloned safely. It must not be rebuilt per frame (expensive). Pool
construction happens once at component creation.

### When to reuse

Any component that runs CPU-bound parallelism. Rule: if the parallelism
is inside a realtime hot path (UI thread, audio callback), it must be
dedicated. Global rayon is acceptable only for batch workloads like
bench harnesses or test setup.

## P-2 — Pixel-area threshold for parallel dispatch

### Problem / assumption / detected issue

`par_chunks_mut` has per-dispatch overhead (~1–5 µs on aarch64 for task
setup, work stealing, and join). For small viewports (e.g. 480×180 = 86k
pixels) the overhead exceeds the savings.

### Solution

Gate parallel dispatch on a pixel-area threshold:

```rust
let span_pixels = dst_x1.saturating_sub(dst_x0).saturating_mul(y_count);
let run_parallel = span_pixels >= Self::par_pixel_threshold(self.render_threads);

if run_parallel {
    self.thread_pool.install(|| {
        pixel_rows.par_chunks_mut(dst_w).zip(y_ranges.par_iter()).for_each(...);
    });
} else {
    for (row, &y_range) in pixel_rows.chunks_mut(dst_w).zip(y_ranges.iter()) {
        ...
    }
}
```

See `app/src/components/spectrogram_component.rs::downsample_snapshot_span_to_buffer`.

### How it works

Below the threshold, the serial loop shares the exact same kernel
(`fill_row`) — there is only one code body for the compiler to inline
and optimize. Above the threshold, rayon's work-stealing scheduler
outperforms the serial loop because the per-row work is independent and
roughly uniform. The 32K-pixel threshold is set conservatively; the correct
value depends on task dispatch cost, which scales with thread count and
platform.

**Invariant**: the two paths must produce bit-identical output. The
regression test enforces this.

### When to reuse

Any use of `par_iter` / `par_chunks_mut` in a render or realtime path.
Find the break-even experimentally: sweep the threshold across a
logarithmic grid (1k, 4k, 16k, 64k, 256k) and pick the smallest value at
which the parallel path is strictly faster. Err on the high side to
minimize dispatches — **each dispatch warms multiple cores, which is the
exact CPU cost we are trying to avoid**.

## P-3 — Row-disjoint `par_chunks_mut` fan-out

### Problem / assumption / detected issue

Pixel rows are independent of each other (no data dependency between row
`dy` and row `dy+1` in the downsample kernel). The original code iterated
rows serially.

### Solution

```rust
pixel_rows.par_chunks_mut(dst_w).zip(y_ranges.par_iter())
    .for_each(|(row, &y_range)| {
        Self::fill_row(row, grid, src_h, lut_u32, x_ranges, y_range, dst_x0);
    });
```

Each row is a `&mut [u32]` slice of width `dst_w`; rayon partitions these
across workers with no synchronization (disjoint mutable borrows are
automatic from the slicing).

See `app/src/components/spectrogram_component.rs::downsample_snapshot_span_to_buffer`.

### How it works

`par_chunks_mut(dst_w)` splits the destination buffer into `dst_h`
non-overlapping row slices. Rust's borrow checker proves they are disjoint
at compile time through the `chunks_mut` contract. Each worker writes to
its own rows without any lock, atomic, or false-sharing protection beyond
`dst_w * 4` bytes of cache-line alignment (which is automatic for
power-of-2 widths).

**Invariant**: the kernel must be a pure function of its inputs (no
shared mutable state across rows). `fill_row` takes immutable slices for
`grid`, `lut_u32`, `x_ranges`, and `y_range`, and writes only to the row
it owns. Any future kernel extension must preserve this.

### When to reuse

Any "fill a 2D buffer from a 2D input where rows are independent" kernel.
Pixel-grid downsamples, LUT-driven color maps, per-row FIR filters over
contiguous audio channels. Always combined with [P-2](#p-2--pixel-area-threshold-for-parallel-dispatch).

```mermaid
flowchart LR
  subgraph before["Serial row loop"]
    S1[dy=0] --> S2[dy=1] --> S3[dy=2] --> S4[...] --> S5[dy=dst_h-1]
  end
  subgraph after["Parallel row fan-out"]
    P1[dy=0 worker 1]
    P2[dy=1 worker 2]
    P3[dy=2 worker 3]
    P4[dy=3 worker 4]
    P5[dy=4 worker 1]
    P6[...] 
  end
```

---

# Allocation & handoff patterns

These patterns target allocations and deep clones on the per-frame path.
Allocations are both CPU cost and a source of jitter; both matter on a
realtime UI thread.

## A-1 — Rotating `Arc<T>` pool with `strong_count` discipline

### Problem / assumption / detected issue

The texture upload path called `texture.set(buffer.clone(), ...)` and
`Arc::new(self.patch_image.clone())`, both of which do a deep
`Vec<Color32>` copy per frame. At 1280×720 that is ~3.5 MB memcpy per
frame × N frames per second. Profile showed G5.1 at 45 µs mean, 362 µs p95,
588 µs total for 13 invocations on the hot scenario — a real cost.

egui's `ImageData::Color(Arc<ColorImage>)` variant will happily accept an
`Arc<ColorImage>` without cloning the underlying `Vec<Color32>`, if we can
guarantee the `Arc` is not mutated while egui holds it.

### Solution

A small rotating pool of `Arc<ColorImage>`:

```rust
struct ColorImageArcPool {
    slots: [Arc<ColorImage>; 3],
    next: usize,
    reserved_pixels: usize,
}
```

The pool's `acquire_with(width, height, write_fn)` method:

1. Walks the `next` cursor for up to `SLOTS` positions looking for a slot
   with `Arc::strong_count == 1` (only the pool owns it — egui has
   released last frame's clone).
2. When found, calls `Arc::get_mut` (guaranteed to succeed under
   `strong_count == 1`), resizes the pixel `Vec`, runs `write_fn` to
   stage new pixels, and returns `Arc::clone(slot)` for egui.
3. If every slot is still egui-held (rare, happens when egui hasn't
   drained the previous frame), falls back to a fresh `Arc::new` allocation.

See `app/src/components/spectrogram_component.rs::ColorImageArcPool`.
Spectrum and oscilloscope fills use the same ownership pattern through
`app/src/components/area_fill.rs::AreaFill`: three `Arc<Mesh>` slots, direct
`Arc::get_mut` gating, and independent temporary storage when all slots are
retained. Each fill clears vertex/index vectors directly and uses
`reserve_exact` to retain observed density without geometric capacity growth.
`Mesh::clear()` in epaint 0.34 discards vertex capacity. Steady-state fills
reuse all three allocations (Arc, vertices, indices); egui's tessellation copy
remains. Retention costs about 64 bytes per point per slot (up to 384 KiB
for the spectrum's 2048-point source limit).

### How it works

The round-trip is: pool keeps `Arc` at `strong_count == 1`, clones to
`strong_count == 2` for egui, egui drops its clone next frame →
`strong_count` returns to 1, pool detects this via
`Arc::strong_count(&self.slots[idx]) == 1` and reuses the slot. Only the
pool ever mutates; egui only reads. This is sound under `Arc`'s API
contract: `Arc::get_mut` returns `Some(&mut T)` exactly when
`strong_count == 1`, which is the exclusive-ownership condition.

Measured effect: G5.1 went from 45,247 ns mean → 62.5 ns mean (724×
faster); 588 µs total → 500 ns total on the hot scenario.

**Invariants**:

- **Each slot's `Arc` must be independently constructed.** If the pool
  were initialized with `[slot.clone(), slot.clone(), slot.clone()]`,
  every `strong_count` would be 3 and the fast path would never trigger.
  See `ColorImageArcPool::new()` explanatory comment.
- **Write inside the closure.** `acquire_with` takes `FnOnce(&mut
  ColorImage)`. The pool mutates via `Arc::get_mut` inside the method,
  then clones for the caller. Writing to the returned clone would observe
  `strong_count == 2` and `Arc::get_mut` would fail; using
  `Arc::make_mut` would silently deep-copy (defeating the purpose). The
  closure API makes this mistake impossible.
- **`SLOTS = 3` is a safety margin.** egui pipelines at most one frame of
  texture uploads in flight; 2 slots would suffice in steady state, 3
  absorbs the rare two-frame retention.

### When to reuse

Any handoff to a framework that takes an `Arc<T>` and holds it for a
bounded but non-deterministic number of frames. Examples:

- `Arc<Mesh>` for egui vertex buffers.
- `Arc<[f32]>` for audio buffers handed to an output callback.
- `Arc<Texture>` for any rendering framework where the renderer drops its
  reference by the next frame.

Apply only when a measurable clone cost shows up in the profile. A
zero-sized or small `Arc<T>` typically isn't worth pooling.

```mermaid
sequenceDiagram
  participant R as Renderer
  participant P as Pool
  participant E as egui
  Note over P: slots: [Arc#1, Arc#2, Arc#3] all strong_count=1
  R->>P: acquire_with(size, write_fn)
  P->>P: pick slots[0] (strong_count=1)
  P->>P: Arc::get_mut → write_fn(img)
  P->>P: clone slot → strong_count=2
  P-->>R: Arc clone
  R->>E: texture.set(ImageData::Color(Arc))
  Note over E: holds Arc for one frame (strong_count=2)
  Note over R,E: next frame
  E->>E: drop previous Arc → strong_count=1
  R->>P: acquire_with(size, write_fn)
  P->>P: advance cursor to slots[1] (strong_count=1)
  P->>P: reuse, not allocate
```

## A-2 — Reserve pixel capacity once per geometry change

### Problem / assumption / detected issue

The pool's `acquire_with` calls `img.pixels.resize(needed, TRANSPARENT)`
every frame. If `needed` exceeds current capacity, `resize` reallocates
— that is a hidden per-frame allocation.

### Solution

Call `pool.reserve(...)` whenever geometry changes (`rebuild_source_ranges`).
For the mirrored-atlas spectrogram renderer:
- `full_upload_pool.reserve(2 * target_w * target_h)`
- `patch_upload_pool.reserve(target_w * target_h)`

Core method:

```rust
fn reserve(&mut self, pixels: usize) {
    if pixels <= self.reserved_pixels { return; }
    for slot in self.slots.iter_mut() {
        if let Some(img) = Arc::get_mut(slot) {
            img.pixels.reserve(pixels.saturating_sub(img.pixels.len()));
        }
    }
    self.reserved_pixels = pixels;
}
```

See `app/src/components/spectrogram_component.rs::ColorImageArcPool::reserve`
and `::rebuild_source_ranges`.

### How it works

Once the `Vec` has capacity `>= needed`, `resize(needed, TRANSPARENT)`
runs as an O(1) length adjustment (plus a memset on grow) rather than a
reallocation. No new allocation means no allocator lock contention, no
heap fragmentation pressure, no chance of a GC-style stall.

The `reserve` method only grows slots the pool uniquely owns; slots
currently held by egui are grown on their next `acquire_with` when they
become idle. This is safe because `Arc::get_mut` skips shared slots.

**Invariant**: `reserved_pixels` is monotonically non-decreasing. Unit
test `reserve_is_monotonic` in `app/src/components/spectrogram_component.rs`
guards this.

### When to reuse

Any `Vec`-backed buffer that is `resize`d in a hot loop. Combined with
[A-1](#a-1--rotating-arct-pool-with-strong_count-discipline), this pattern
makes texture uploads fully allocation-free in steady state.

## A-3 — Resize-in-place instead of re-constructing buffers

### Problem / assumption / detected issue

When the viewport resized, the old code reconstructed `buffer` as a fresh
`ColorImage::filled([w, h], TRANSPARENT)`, which allocates a new
`Vec<Color32>` of the full size every time.

### Solution

Reuse the existing `Vec`'s capacity:

```rust
if size_changed {
    buffer.size = [target_w, target_h];
    buffer.pixels.resize(target_w * target_h, Color32::TRANSPARENT);
    buffer.pixels.fill(Color32::TRANSPARENT);
}
```

See `app/src/components/spectrogram_component.rs::render()` size-change
branch.

### How it works

`Vec::resize` reuses the existing allocation when new length is ≤
capacity. If the viewport only grows once to max size, all subsequent
resize-downs are O(1) length adjustments with no allocator interaction.
`fill` then resets contents without a reallocation.

**Trade-off**: the `Vec` keeps its high-water-mark capacity even after
the viewport shrinks. On a UI that only ever shrinks after a maximize →
restore sequence, this holds ~3.5 MB. Acceptable for a graphics
component; would be wrong for memory-sensitive contexts.

### When to reuse

Any per-frame or per-resize buffer that can be mutated in place. Works
for `Vec<f32>` audio scratch buffers, `Vec<Point>` polyline buffers in
the spectrum component, and `Vec<Vertex>` mesh buffers. Do not apply to
`String` — its `clear()` preserves capacity but its `fill` does not exist
in the obvious way.

## A-4 — Size scratch to the producer's maximum batch

### Problem / assumption / detected issue

A scratch vector sized for the usual callback is not allocation-free when its
producer can legally deliver a larger catch-up batch. `StreamProvider` can
drain `MAX_STREAM_DELTA_SAMPLES = 16_384` interleaved values
(`MAX_STREAM_DELTA_FRAMES = 8192` stereo frames) into one Analyzer pass after a
stall or backlog. The multiband vectorscope previously reserved only 8192
values per low/mid/high scratch band and 4096 clipped flags, so a valid maximum
drain grew all four vectors inside `process()`.

### Solution

Define the producer limit once in `dsp/src/data_bus.rs` and use it at both ends:

```rust
pub const MAX_STREAM_DELTA_SAMPLES: usize = 16_384;
pub const MAX_STREAM_DELTA_FRAMES: usize =
    MAX_STREAM_DELTA_SAMPLES / RING_CHANNELS;

scratch_low: Vec::with_capacity(MAX_STREAM_DELTA_SAMPLES),
scratch_mid: Vec::with_capacity(MAX_STREAM_DELTA_SAMPLES),
scratch_high: Vec::with_capacity(MAX_STREAM_DELTA_SAMPLES),
scratch_clipped: Vec::with_capacity(MAX_STREAM_DELTA_FRAMES),
```

`app/src/stream/stream_provider.rs` sizes its drain buffer from the same sample
constant. `dsp/src/modules/stereo_field_multiband.rs` has a
`maximum_provider_delta_reuses_all_multiband_scratch_capacity` regression that
processes the complete bound and asserts every capacity is unchanged.

### How it works

Each multiband input frame appends two `f32` values to each band scratch and one
`bool` clip flag. Matching sample capacity to sample capacity—and frame
capacity to frame capacity—makes the proof mechanical and keeps backlog
behavior identical to ordinary blocks. The three enlarged `f32` vectors add
96 KiB; the bit-packed clip vector brings the persistent increase to exactly
`102,400` bytes (about `100 KiB`) per Analyzer. That fixed memory cost buys
allocator-free execution for every batch the provider contract can produce.

The shared bound is load-bearing. Increasing provider drain capacity without
increasing dependent full-batch scratch capacities reopens the allocation; a
consumer that intentionally retains only a bounded tail should instead size to
that explicit retained bound.

### When to reuse

Use this pattern when a hot-path consumer appends every item from a producer
whose batch has a documented hard maximum: audio drains, packet bursts, event
queues, or render command staging. First establish and test the producer bound;
do not reserve against a guessed “typical” size or blindly pre-allocate for an
unbounded source.

## A-5 — Page-retaining global allocator for per-frame UI churn

### Problem / assumption / detected issue

egui is immediate-mode: epaint tessellates every frame into fresh output
meshes that grow by repeated `realloc` and are freed after painting. At 120 Hz,
`sample_busy.py --churn` attributed 24–30% of main-thread busy samples to
allocation and copying: path output growth, `Mesh::append_ref`, and macOS
xzone `realloc`/`memmove`/`madvise`. The system allocator returned freed pages
each frame and faulted them back in on the next. Application code cannot
pre-size epaint's output.

### Solution

`standalone/src/main.rs` declares mimalloc (`mimalloc = "0.1.52"`, default
features) as Rust's global allocator:

```rust
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;
```

No C `malloc` override is enabled; Apple frameworks keep the system allocator.

### How it works

mimalloc keeps freed pages in per-thread free lists for reuse instead of
returning them on every free. The steady per-frame grow/free cycle then reuses
warm memory without `madvise` and re-faulting. Results at focused 120 Hz on
replay (2 valid ABBA pairs, `audits/render-churn-gpu-baseline.md`):

- process cycles/frame −17 to −19%;
- instructions/frame −10%;
- CPU energy about −14%;
- main-thread churn 24–30% → 11–15% of busy time;
- system GPU utilization unchanged;
- footprint 237 → 266 MB (+29 MB, the retained pages).

In the user's live setup (live audio, PeakTrace on the built-in display, other
apps on a second display), Activity Monitor CPU% showed no visible change.

Costs:

- a whole-process native C dependency (see `docs/threat-model.md`);
- loss of xzone's allocation-type isolation for Rust memory;
- Rust heap memory invisible to Instruments Allocations and
  `MallocStackLogging`;
- higher resident memory.

### When to reuse

Use when stack samples show allocator internals (`realloc`, `madvise`,
`memmove` from growth) as a large share of a hot thread, and the churn lives
in code you cannot pre-size, such as a framework's per-frame buffers.
Application-owned buffers should be reused instead (A-1 to A-4). Measure
cycles/frame at matched cadence and footprint before keeping it; CPU% alone is
not evidence.

The 2026-11-22 cleanup was superseded by the user-requested exact restoration to `d790587`. The allocator remains part of that reference; its historical replay measurements do not establish a new full-layout improvement. See [the cleanup and restoration record](../audits/motion-regression-cleanup.md#restoration-to-the-requested-reference).

---

# Scheduling & state patterns

These patterns target *when* work happens, not *how much*. They typically
produce the largest savings because a frame not rendered costs zero,
whereas a frame rendered faster still costs something.

## SC-1 — Amortize cold rebuild into incremental fill

### Problem / assumption / detected issue

The first frame of a session (or after a DSP pipeline reset) required a
full downsample of the entire `src_w × src_h` ring buffer into the
viewport texture — 5–22 ms on the hot scenario, observed as a single
visible stall on startup. This outlier dominated `total_ns` and user
experience even though it happened only once per session.

### Solution

Distinguish four paths in `render()`:

- **Genuine resize** (`is_resize = !first_frame && (size_changed ||
  source_size_changed)`): still does the full parallel + SIMD rebuild.
  Users expect brief cost during window resize.
- **Presentation resync** (`presentation_resync`): a hidden → visible
  transition broadcasts one renderer-owned request. The spectrogram snaps its
  scroll/texture anchors to the current snapshot and uses the same rare full
  rebuild path as resize, so intentional hidden presentation debt is not
  replayed through the partial throttle.
- **Cold init** (`needs_cold_init = !needs_full_rebuild && (counter_reset ||
  first_frame)`): wipes the working buffer to TRANSPARENT, anchors
  `last_column_counter = snapshot.column_counter`, uploads the empty
  buffer once to initialize the `TextureHandle`, and returns.
- **Incremental partial** (everything else): draws only the newest
  `new_columns` columns of the ring.

After cold init, subsequent frames see `raw_new_columns = delta`. The current
realtime profile uses a 256-frame hop: at 48 kHz it generates about 187.5
internal columns/s, normally 1–2 columns per 120 Hz render cycle. The
1024-column texture fills left-to-right as real audio arrives.

See `app/src/components/spectrogram_component.rs::render()` — the
`is_resize` / `needs_full_rebuild` / `needs_cold_init` branching.

### How it works

The 22 ms stall is replaced by a ~200 µs cold-init frame plus a gradual
fill. At the current default cadence, filling all 1024 source columns takes
about `1024 / 187.5 ≈ 5.46 s`, equal to the configured visible-history span.
The total *work done* is actually *less*, because only columns produced after
initialization get drawn instead of back-filling the entire ring buffer with
empty columns. Total CPU-time goes down; visual latency of seeing the first real
audio goes up by at most one 120 Hz frame (~8.33 ms).

The user-visible change is the waterfall starting empty and filling from
the right — matching the convention of Audacity and Ableton's Live
spectrograms.

**Invariants**:

- Cold init anchors `last_column_counter = snapshot.column_counter` so
  the incremental path's delta starts at 0 instead of `column_counter`,
  which would otherwise force a full-width redraw on frame 1.
- `self.texture.is_none()` gates cold init, not `source_size_changed`,
  because the very first frame also trips `source_size_changed` from
  `last_source_size == [0, 0]`.

### When to reuse

Any component with a large "warm-up state" that can be derived
incrementally from streaming input. Good candidates:

- Loudness meters that integrate over a sliding window: don't pre-fill
  the window, let it fill from silence.
- Spectrum averagers with long integration: start empty.
- Oscilloscope with a large trigger history ring.

```mermaid
stateDiagram-v2
  [*] --> FirstFrame
  FirstFrame --> ColdInit: first_frame && !is_resize
  ColdInit --> Incremental: texture exists, counter anchored
  Incremental --> Incremental: new audio delta
  Incremental --> FullRebuild: window resize (is_resize)
  Incremental --> FullRebuild: visibility restore (presentation_resync)
  FullRebuild --> Incremental: full texture refreshed
  Incremental --> ColdInit: counter_reset (DSP pipeline restart)
```

## SC-2 — Drain-throttle cap on backlog columns

### Problem / assumption / detected issue

After a counter reset (DSP pipeline restart), `raw_new_columns` could be
up to `src_w` (e.g. 2048), which would force a 2048-column incremental
draw in one frame — re-introducing the cold-rebuild stall we just
eliminated. The throttle also bounds a genuine unexpected visible UI stall.
Intentional hidden keepalive is different: visibility restore uses the
one-shot presentation-resync full rebuild instead of presenting that backlog
through the throttle.

### Solution

Cap per-frame column processing:

```rust
const MAX_COLD_COLS_PER_FRAME: usize = 128;
let raw_new_columns = snapshot.column_counter
    .saturating_sub(self.last_column_counter)
    .min(snapshot.width as u64) as usize;
let new_columns = raw_new_columns.min(Self::MAX_COLD_COLS_PER_FRAME);
```

At the tail of the partial path:

```rust
self.last_column_counter = self.last_column_counter.saturating_add(new_columns as u64);
```

The saturating add (not `= snapshot.column_counter`) is load-bearing:
elided columns remain "new" for the next frame until the backlog is
drained.

See `app/src/components/spectrogram_component.rs::render()` incremental
path.

### How it works

A backlog of 2048 columns drains over 16 frames at 60 Hz (= 267 ms), each
frame under 200 µs. Steady-state audio produces ~5–15 columns per frame,
well below the cap, so the throttle is a no-op on the hot path. Total
work is unchanged; wall-clock work-per-frame is bounded.

**Invariant**: `last_column_counter += new_columns` preserves the
backlog. A previous iteration used `last_column_counter =
snapshot.column_counter`, which silently dropped capped columns and left
visible gaps in the waterfall.

### When to reuse

Any incremental / delta-driven render where the source can produce
bursts. General shape: `to_process = min(backlog, MAX_PER_FRAME)`, then
advance the watermark by `to_process`, not by "current snapshot
position". Applies to any streaming visualization, scroll catch-up
animations, or retry-on-backlog patterns.

## SC-3 — Distinguish genuine resize from cold init

### Problem / assumption / detected issue

`source_size_changed = self.last_source_size != [snapshot.width,
snapshot.height]`. On the very first frame ever, `last_source_size ==
[0, 0]` and `snapshot` has a real size, so `source_size_changed` is
`true`. If the render path used `source_size_changed` alone to trigger
the full-rebuild branch, the first frame would always pay the cold-stall
cost — defeating [SC-1](#sc-1--amortize-cold-rebuild-into-incremental-fill).

### Solution

Gate `is_resize` on `!first_frame`:

```rust
let first_frame = self.texture.is_none();
let is_resize = !first_frame && (size_changed || source_size_changed);
let needs_full_rebuild = is_resize || presentation_resync;
let needs_cold_init = !needs_full_rebuild && (counter_reset || first_frame);
```

See `app/src/components/spectrogram_component.rs::render()`.

### How it works

`self.texture.is_none()` is `true` exactly once per session (until a
counter reset drops the texture). By combining it with
`source_size_changed`, we get a clean four-way classification:

- `first_frame && source_size_changed` → cold init (session start)
- `first_frame && !source_size_changed` → impossible (first frame
  always changes size from [0, 0])
- `!first_frame && source_size_changed` → genuine resize
- `!first_frame && !source_size_changed && counter_reset` → cold init
  (pipeline restart)

**Invariant**: `first_frame` becomes `false` permanently once the
`TextureHandle` is installed. Any code that drops the texture
(`self.texture = None`) re-enables the cold-init branch.

### When to reuse

Every state-machine-driven render path with a "first frame" distinction.
The anti-pattern is using a single `dirty` flag for both "state changed"
and "never rendered" — they require different responses.

## SC-4 — `ViewComponent::update_config` is called every frame

### Problem / assumption / detected issue

The renderer calls `component.update_config(&theme, &audio_config)` on
every component every frame
(`app/src/renderer.rs::render` iteration). The spectrogram's
`update_config` was implemented as a full teardown: reset the texture,
pools, column counter, source ranges, and smooth scroll. Every frame
re-entered cold init, uploaded an empty texture, and drew no content.
**Result: completely blank waterfall.** The bug was invisible before
[SC-1](#sc-1--amortize-cold-rebuild-into-incremental-fill) because the
pre-cold-init code unconditionally did a full redraw on `first_frame`.

### Solution

Make `update_config` a pure value-copy method. If the component doesn't
derive state from `ThemeConfig` / `AudioConfig` (as the spectrogram
doesn't — the LUT is pre-baked), make it a no-op with a documentation
comment explaining why. If the component does (spectrum, oscilloscope),
copy only lightweight per-frame values (colors, flags) — do not drop
cached compute state.

Actual DSP-level invalidation (pipeline restart, window resize) is
already detected in `render()` via `counter_reset` and
`source_size_changed`; it does not need a separate `update_config`
pathway.

See `app/src/components/spectrogram_component.rs::update_config` and its
explanatory comment; compare with
`app/src/components/oscilloscope_component.rs::update_config` for the
correct shape.

### How it works

This is a **convention invariant**, not an algorithmic optimization. The
key fact: `update_config` is called every frame, so any state it mutates
is mutated every frame. That is fine for per-frame flags; it is not
fine for cached expensive state. The entire Phase-4/5 optimization
stack was invisible to the user because a single frame-level reset was
nuking it.

### When to reuse

Any component with a lifecycle trait method that is "called on
configuration change". Verify when it is actually called. Log it if
unsure. Bad defaults:

- "I'll reset my cache here, just in case" — it's every frame.
- "This should be cheap, it's only when the user changes the
  theme" — it's every frame.

The fix is always the same: move the reset to a condition that
genuinely only trips on relevant change, or detect the change by
comparing `&ThemeConfig` / `&AudioConfig` to a cached copy and only
resetting on a diff.

## SC-5 — Repaint-rate ceiling + pipeline idle-skip

### Problem / assumption / detected issue

`ctx.request_repaint()` in `PeakTraceApp::ui()` schedules an immediate
redraw for the next vsync, unconditionally every frame. With no cap, egui
redraws as fast as the host allows — 400–600 fps on an M-series MacBook
with nothing else running. Every repaint re-invokes
`analyzer.process_with_window_and_delta` + all component `render()` paths,
even when no new audio column has arrived and the texture content is
unchanged.

This is almost certainly the primary reason a free-running visualizer
consumes 3–6× more CPU than a competitor that only redraws when new audio
has actually arrived.

Two separate, complementary fixes address this:

1. **Rate ceiling**: cap how often `ui()` is called at all.
2. **Idle-skip**: once inside `ui()`, skip the heavy compute when the
   snapshot has not changed.

### Solution

**Rate ceiling** — `app/src/frame_clock.rs::FrameClock` and
`app/src/lib.rs::PeakTraceApp::{logic,ui}`:

```rust
let open_frame = frame_clock.open_frame(FrameClockMode::Visible);
// provider acquisition, DSP settlement, and rendering
let frame_end = frame_clock.end_frame_and_schedule(ctx, &mut report);
```

Visible cycles target exactly 120 Hz (`8,333,333 ns`); hidden keepalive cycles
target 60 Hz (`16,666,666 ns`). The clock opens before provider acquisition so
its work measurement covers the complete acquire → DSP → render handoff. At
close it passes the raw remaining budget to
`ctx.request_repaint_after(...)`. Do not add `predicted_dt`: egui already
accounts for predicted frame time internally, and adding it here caused an
observed regression to roughly 90 Hz on a 120 Hz display.

**Idle-skip** — `app/src/components/spectrogram_component.rs::render`:

```rust
let idle_skip = !needs_cold_init
    && !needs_full_rebuild
    && scroll_floor <= self.last_column_counter;

if !idle_skip && needs_full_rebuild {
    // full rebuild (G4.0)
} else if !idle_skip {
    // cold init + incremental partial (G4.1 / G4.2)
}
// G5 draw always runs (smooth_scroll + texture paint)
```

When `idle_skip` is true, the G4 downsample + G5.1 texture upload pipeline
is bypassed. The G5 draw section still executes so `smooth_scroll` can
converge and the existing GPU-side texture is repainted at the new
`oldest_u` without any CPU-side pixel work.

### How it works

The two fixes attack complementary aspects of unnecessary work:

- **Rate ceiling** reduces *invocation count* — the UI loop fires 3–5×
  less per second on a free-running machine. This is the larger savings in
  steady-state audio because `analyzer.process_with_window_and_delta` and
  every component's render boilerplate runs on every invocation, not just the
  spectrogram's pixel loop.
- **Idle-skip** reduces *work per invocation* — the G4 pipeline is
  already implicitly a no-op when `new_columns == 0` (the old code's
  `if new_columns > 0` guard), but the explicit `idle_skip` flag makes
  the intent clear and short-circuits before even computing `raw_new_columns`.

**Why the G5 draw still runs on idle**: `smooth_scroll` is an
exponential-chase toward `snapshot.column_counter` driven by wall-clock
`dt`. It converges over ~120 ms after the last column arrives. During
convergence `oldest_u` changes every frame, so the texture must be repainted
with the updated UV split even when no new pixels were written. Once
`smooth_scroll` has converged, the texture draw is a single `painter.image()`
call that submits a GPU draw command — essentially free.

**Invariants**:

- The hidden and visible paths share one `FrameClock`, which is the only
  periodic repaint scheduler. The raw remaining budget is passed to egui;
  neither path adds `predicted_dt`.
- Do not re-introduce unconditional `ctx.request_repaint()` in `ui()`; the
  one restore nudge after a hidden viewport becomes visible is event-driven,
  not a competing periodic scheduler. That nudge also queues the renderer's
  one-shot presentation resync; it does not alter analyzer or provider state.
- Realtime audio DSP (`Analyzer::process_into`) is on the same clock cadence as
  rendering or hidden keepalive. Capping the repaint rate therefore also caps
  how often the DSP drain runs. This is intentional:
  `ingest_into_ring_buffer` is on its own audio thread and does not depend on
  the UI drain rate.
- The idle-skip is guarded by `!needs_cold_init` and `!needs_full_rebuild` so
  it never fires during a genuine pipeline restart, window resize, or
  visibility resync.

### When to reuse

Every egui component and every `eframe::App::ui()` implementation. The
pattern has two independent levels of application:

1. **App level** (always): replace unconditional periodic
   `ctx.request_repaint()` calls with one clock that opens before the work,
   subtracts measured work from the target budget, and passes the raw remainder
   to egui. Pick the target period to match the intended visual cadence.

2. **Component level** (for stateful components with cached textures): add
   an `idle_skip` check before any expensive compute — if the component's
   input snapshot is unchanged AND no layout change happened, skip the
   compute and let the renderer submit the existing GPU resource.

```mermaid
flowchart TD
  start[ui called] --> rate{"new audio\ncolumns?\nor scroll\nmoving?"}
  rate -- yes --> compute[G4 downsample + G5.1 upload]
  rate -- no --> skip[idle_skip: bypass G4 + G5.1]
  compute --> draw[G5 draw texture]
  skip --> draw
  draw --> repaint["FrameClock: raw remaining budget"]
```

Bad signals that this pattern is missing:

- `ctx.request_repaint()` with no `_after` suffix anywhere in `ui()`.
- Component `render()` that unconditionally calls a buffer rebuild,
  even when the component's data source has not advanced.
- CPU profile showing the render thread hot even when the visualizer
  displays a static (non-scrolling) image.

---

# GPU-level patterns

These patterns target GPU utilization and compositor work measured with live
macOS evidence: Activity Monitor as a coarse symptom, plus `perf`
`macos-diagnostics` collectors for egui render stats, WindowServer CPU,
surface audit, powermetrics GPU residency, Core Animation traces, Metal System
Trace, and visibility deltas. They address compositing overhead, draw call
count, texture transfers, present/vsync behavior, and vertex submission volume
— the factors that actually move the GPU budget. CPU-only changes (thread
count, pipeline depth, memory allocation) do not belong here.

**Tracking**: detailed session-by-session measurements and verdicts are in
the Serena memory `gpu/opt_log`. This section documents the reusable patterns;
the log tracks the specific application and results.

## G-1 — Disable window transparency for opaque content

### Problem / assumption / detected issue

`standalone/src/main.rs` created the window with `with_transparent(true)`,
forcing macOS WindowServer into per-pixel alpha-blended compositing for every
frame. The app's actual background is fully opaque (`#141923`, alpha=255) and
covers the entire window — transparency is never visible. But WindowServer
cannot know this; it must composite the window against the desktop using the
alpha channel of every pixel, every frame.

Measured: WindowServer GPU jumped from 4.0% to 15.3% (+11.3%) and CPU from
13.1% to 26.4% (+13.3%) when the app ran. On a ~1500×600 window at 120 Hz,
that's ~108M pixels/sec with alpha blending instead of opaque blit.

### Solution

```rust
// standalone/src/main.rs
.with_transparent(false)
```

One line. The window content already fills the entire rect with an opaque
`CentralPanel::frame.fill`.

### How it works

macOS WindowServer classifies windows as opaque or transparent at creation.
Opaque windows use a fast blit path; transparent windows use per-pixel alpha
compositing (read destination, blend, write). For a full-screen-content window
at 120 Hz, the difference is the entire alpha-blend pipeline running on every
pixel every frame.

**Risk**: frameless windows (`with_decorations(false)`) with
`with_transparent(false)` may show a white flash on startup or sharp corners
instead of rounded. Test visually; if needed, set `NSWindow.backgroundColor`
via eframe's winit integration.

### When to reuse

Any eframe/winit application that uses `with_transparent(true)` for cosmetic
reasons (rounded corners, startup flash avoidance) but actually renders opaque
content. Check by verifying that the `CentralPanel` or equivalent fills the
entire window with an opaque color. If it does, transparency is pure overhead.

**Expected savings**: ~5-7% GPU and ~8-10% CPU on WindowServer for a
medium-sized window at 120 Hz on M1 Max.

**Status**: ⚠️ Implemented in Phase 1 of archived `plans/done/2026-04-27-gpu-resource-reduction.md`; Activity Monitor did not show the expected reliable WindowServer win, so do not count this as validated savings without a fresh Metal/System Trace.

## G-2 — Replace egui_plot with direct painter for fixed-viewport visualizers

### Problem / assumption / detected issue

The vectorscope and oscilloscope used `egui_plot::Plot` as a rendering backend.
`egui_plot` is designed for interactive data exploration (zoom, pan, hover
tooltips, axis formatting). PeakTrace uses it as a fixed-viewport renderer with
locked axes — all interactive features are disabled. But the infrastructure
still runs every frame:

- Creates `egui::Area` + `egui::Frame` + `egui::Response`
- `PlotMemory` persistence and bounds calculation
- Axis tessellation (even when hidden — egui_plot still allocates)
- Coordinate transform pipeline
- Hover/zoom/pan input handling for locked plots

Combined vertex output: ~40-50K vertices/frame (vectorscope ~32K + oscilloscope ~8K).

### Solution

Replace `Plot::show()` with `ui.allocate_exact_size()` + direct `egui::Painter`
calls. Inline the coordinate transform as a simple linear map:

```rust
fn data_to_screen(rect: Rect, bounds: [f64; 4], x: f64, y: f64) -> Pos2 {
    let sx = rect.left() + ((x - bounds[0]) / (bounds[2] - bounds[0])) as f32 * rect.width();
    let sy = rect.bottom() - ((y - bounds[1]) / (bounds[3] - bounds[1])) as f32 * rect.height();
    Pos2::new(sx, sy)
}
```

For polylines: `painter.add(Shape::line(points, stroke))`.
For line segments: `painter.line_segment([from, to], stroke)`.
For text labels: `painter.text(pos, anchor, text, font, color)`.

### How it works

egui_plot's overhead is O(1) per frame per plot (infrastructure setup) plus
O(N) per data series (tessellation). The O(1) is ~100-200µs even with all
features disabled. The O(N) tessellation creates egui shapes that egui then
re-tessellates into the GPU vertex buffer — double tessellation.

Direct painter calls skip the plot infrastructure entirely. The coordinate
transform is a two-line function instead of a `PlotTransform` struct with
bounds tracking, auto-range, and aspect-ratio enforcement.

**Risk**: Visual regression. The coordinate mapping must match egui_plot's
output. Test each component separately with visual verification checklists
(see plan Phase 2A-2C). Prior experience showed that egui_plot removals cause
regressions in colors, text positioning, line geometry, and coordinate mapping.

### When to reuse

Any `egui_plot::Plot` usage where:
- All interactive features are disabled (no zoom, no pan, no hover)
- Plot bounds are fixed (set explicitly, not auto-ranged)
- The visualizer is a real-time display, not a data exploration tool

If the user needs zoom/pan/hover, keep `egui_plot`.

**Expected savings**: ~1-2% GPU from reduced vertex submission and draw calls.

**Status**: ✅ Implemented in Phase 2A-2D of archived `plans/done/2026-04-27-gpu-resource-reduction.md`. The visualizer paths are direct painter/mesh based and `egui_plot` was removed from the app dependency surface.

## G-3 — Batched `epaint::Mesh` for point clouds

### Problem / assumption / detected issue

The vectorscope renders up to 8192 square markers via `egui_plot::Points` with
`MarkerShape::Square`. egui_plot tessellates each marker as a separate shape,
producing ~32K vertices and ~16K triangles per frame. These are sorted and
merged by egui's shape pipeline before GPU submission.

### Solution

Build a single `epaint::Mesh` with all point quads pre-tessellated:

```rust
let mut mesh = epaint::Mesh::default();
mesh.vertices.reserve(visible_count * 4);
mesh.indices.reserve(visible_count * 6);

for screen_pos in visible_points {
    let idx = mesh.vertices.len() as u32;
    let half = point_radius;
    let min = Pos2::new(screen_pos.x - half, screen_pos.y - half);
    let max = Pos2::new(screen_pos.x + half, screen_pos.y + half);
    mesh.vertices.push(Vertex { pos: min, uv: WHITE_UV, color });
    mesh.vertices.push(Vertex { pos: Pos2::new(max.x, min.y), uv: WHITE_UV, color });
    mesh.vertices.push(Vertex { pos: max, uv: WHITE_UV, color });
    mesh.vertices.push(Vertex { pos: Pos2::new(min.x, max.y), uv: WHITE_UV, color });
    mesh.indices.extend_from_slice(&[idx, idx+1, idx+2, idx, idx+2, idx+3]);
}
painter.add(Shape::mesh(mesh));
```

Reuse the mesh's vertex/index capacity with direct vector clears and an
exact reserve, and hand egui an `Arc` clone instead of a cloned `Mesh`. The
vectorscope keeps two `PointMeshes` pools: one for normal points, one for
clipped points. Each pool is a bounded set of `Arc<Mesh>` slots, capped at six.
Each band builds into the first slot egui no longer holds. egui releases a
frame's shapes before the next frame, so each band reuses the same slot and its
capacity on every steady frame. A slot that is still held is never modified;
when every slot is held, a temporary mesh preserves earlier frames. This
removes a full per-frame copy of every point vertex and index. epaint's own
`append_ref` copy into its tessellated output remains. The pooled `AreaFill`
owner below applies the same ownership rule to spectrum and oscilloscope fills.

### How it works

Instead of N individual `Shape::Rect` objects (each requiring sorting,
clipping, and tessellation by egui), a single `Shape::Mesh` passes through
egui's pipeline as one object. The GPU receives one draw call instead of N.
The CPU-side vertex data is identical — same quads, same colors — but the
submission path skips egui's per-shape overhead.

Before constructing those quads, vectorscope selection caps its backward ring
walk at the maximum possible lifespan. Every decay multiplier is clamped to
`[0, 1]`, so only `ceil(max(lookback × retention, scaled_minimum))` ages can
survive. The original `lookback` still drives each point's lifespan; it is not
replaced by the smaller walk count. At budget 8192 the Low/Mid/High scans visit
at most 4096/3072/2048 entries rather than 8192 each. The ceiling preserves
fractional expiry (a 2.25-point lifespan includes age 2). Two reversed slices
preserve circular newest-first ordering with one modulo per band, and clipped
points hidden by configuration skip decay/projection entirely. This removes
impossible work without decimation, approximation or fewer rendered points.
An independent full-ring reference checks exact normal/clipped coordinates and
order across all modes, retention curves, ring wraps and density boundaries.

### When to reuse

Any component rendering >100 identical or similar shapes (markers, dots, small
rects) per frame. If the shapes differ only in position and color, a batched
mesh is always better than individual painter calls. The spectrum component
already uses this pattern via the shared pooled `AreaFill` helper in
`app/src/components/area_fill.rs`, also used by the oscilloscope.

**Expected savings**: Depends on point count. At 8K markers: eliminates ~8K
shape objects from egui's pipeline, reducing both CPU tessellation and GPU
draw call overhead.

**Status**: ✅ Implemented in Phase 2C of archived `plans/done/2026-04-27-gpu-resource-reduction.md`. Vectorscope still emits one quad per visible point: the later bounded aggregation spike was a documented H1 no-go, so the direct mesh remains the sole production path (`plans/done/2026-08-06-vectorscope-mesh-aggregation-fused.md`).

---

## G-4 — Evaluate analytic coverage in a fragment shader

### Problem / assumption / detected issue

A visualizer can already use GPU mesh drawing while spending substantial CPU time constructing per-pixel antialiasing geometry. The waveform path is one such case: moving coverage and colour evaluation to a fragment shader reduces CPU geometry preparation. This is a placement-of-computation decision, not a Rust language limitation.

### Solution

Keep chronological presentation and bounded span preparation in Rust. The
waveform's egui-wgpu callback encodes a full packed texture copy from a
reusable staging slot in `prepare` and draws one WGSL coverage quad per lane
in `paint`. The CPU fallback submits a reusable egui mesh when slots are
busy or the shader is unavailable. The [GPU rendering architecture](gpu-rendering-architecture.md)
documents the wire format, physical viewport, handoff, and resource lifetime.

### How it works

One quad per lane replaces the CPU's boundary-row geometry. Preparation remains O(columns + spans), and each fragment visits at most three spans. The shader runs in its own wgpu pipeline rather than hooking egui's shader; actual shader execution tests are still required in addition to Rust codec tests. A shared physical grid, meaningful invalidation and explicit fallback decisions prevent optimization from changing waveform correctness.

### When to reuse

Use this pattern when profiling identifies CPU coverage/tessellation work with independent per-pixel math. Reuse context ownership and verification infrastructure only after another measured consumer needs it. Compare matched cadence, viewport and visibility; report GPU work alongside CPU savings. Backend migration and speculative LUTs are separate decisions.

A 2026-11-20 trial applied the pattern to oscilloscope strokes and fill: a
kernel that rebuilt epaint's stroke strips per pixel, with native pixel parity
(6 of 759,492 pixels). It was **reverted**. At focused 120 Hz it saved about
5% of process cycles per frame, about one CPU percentage point. Packing and
the ~160 KB per-frame texture upload through the GL driver consumed most of
the tessellation saving, and system GPU utilization rose about 8 points. A
distance-field stroke had also failed parity on dense min/max zigzags. See
`audits/render-churn-gpu-baseline.md`. Do not move cheap mesh geometry into a
per-pixel kernel for CPU% alone; measure GPU utilization and driver upload cost
first.

---

# Open investigation concerns

These are not proven optimization patterns yet. They are observations that
should shape the next profiling pass before more component-local work is
attempted.

## OI-1 — Feature isolation does not isolate GPU load

### Observation

User runtime testing on 2026-05-30 found that editing
`app/src/app_config.rs::default_features()` so only `FeatureKind::Spectrogram`
remains enabled still leaves high GPU usage. Leaving only `FeatureKind::Spectrum`
shows roughly the same GPU load, around 30-35%.

### Why it matters

This weakens the assumption that the remaining GPU problem is only inside the
spectrogram texture/downsample/render pipeline. If two different visual
features produce similar GPU load when isolated, the shared cost may be in the
stream provider, analyzer input/drain cadence, app-level repaint loop, egui
submission path, or macOS compositing behavior.

The finalized perf live recorder isolates component DSP/UI work by feature map
inside a native window and can run same-recording diagnostic sidecars. It still
does not prove causality by itself: compare profiles with identical window size,
provider, sample rate, visibility, and collector set before assigning GPU cost.

### Next investigation

1. Run the live recorder profiles documented in `docs/performance.md`:
   `cargo run -p perf --bin diagnostics -- --profile <profile>` for
   `spectrum_only`, `spectrogram_only`, and `default`. The no-argument command
   is the normal default-profile heavy capture.
2. Repeat the most suspicious profile with `--visibility hidden` to separate
   visible compositor work from common app/provider work.
3. Use `--collectors live-smoke` when only WindowServer CPU and surface evidence
   are needed, or keep the default heavy diagnostics when
   `powermetrics`/Instruments evidence is worth the permission and finalization
   cost.
4. Compare standalone process GPU%, WindowServer CPU evidence, FPS, analyzer
   calls/sec, texture/mesh submissions per second, surface count,
   transparent-surface count, and visible-hidden deltas for each configuration.
5. Use `perf` trap stages as CPU attribution, but pair them with
   `egui_render_stats`, `windowserver_cpu`, `surface_audit`,
   `powermetrics_gpu`, and Metal/System Trace before assigning the GPU budget
   to a specific renderer.

### Guardrail

Do not spend another optimization pass only on spectrogram `G4.*` or `G5.*`
unless the single-feature measurements prove that those stages move the live
GPU budget. A shared 30-35% GPU floor should be treated as a stream/analyzer/
frame-submission concern until disproven.

---

# Explicitly ineffective approaches

Patterns that were tried or analyzed and shown to not achieve their stated
goal. Documented so future work does not re-attempt them without new evidence.

## X-1 — CPU-only toggles do not reduce GPU

### What was tried

`FrameRateMode` enum with `Quality` (4 render threads, 48 pipeline slots) and
`Efficiency` (2 render threads, 16 pipeline slots), togglable via
`appconfig.json`. Implemented in `dsp/src/audio_config.rs`,
`app/src/components/spectrogram_component.rs` (thread pool rebuild),
`dsp/src/modules/spectrogram.rs` (pipeline depth), and full config plumbing.

### Why it was ineffective

Render threads (rayon pool) are CPU parallelism — they produce pixels on CPU
cores, not on GPU shader units. Pipeline depth (sync_channel slots) is a
memory/throughput parameter for the CPU-side column pipeline. Neither
parameter appears in any GPU command buffer, texture upload, or compositing
path.

Reducing render threads from 4 to 2 saves ~2 warm CPU cores (measurable in
`powermetrics` and Activity Monitor CPU%). Reducing pipeline depth from 48 to
16 saves ~32 × slot-size bytes of memory. Neither moves GPU% at all.

### Verdict

❌ Fully reverted. The entire `FrameRateMode` concept (enum, config field,
`appconfig.json` overlay, thread pool rebuild, pipeline depth toggle,
associated tests) was removed in Phase 3 of archived
`plans/done/2026-04-27-gpu-resource-reduction.md`. Constants restored to hardcoded: 8ms
repaint, 4 render threads, 48-slot pipeline.

### Lesson

Before labeling something a "GPU optimization," verify that the changed
parameter appears in the GPU command path. If it's a CPU-side parameter
(thread count, buffer size, scheduling interval), it can only reduce CPU/power
— never GPU. Activity Monitor's GPU% column counts shader execution time and
compositing, not CPU work that feeds the GPU.

---

# How to extend this document

When you apply one of these patterns or introduce a new one:

1. Add / update the entry with measured before/after numbers.
2. If the pattern is new, give it a prefix code (`M-`, `H-`, `S-`, `P-`,
   `A-`, `SC-`) and add it to the table of contents.
3. Include the code reference (`app/src/...::symbol`) so a future reader
   can diff against the current implementation.
4. Cross-reference from the `plans/*.md` entry that landed the change and
   from `.serena/memories/spectrogram/dev_journal.md` (or the analogous
   per-module journal).
5. Keep the four-section shape: problem → solution → mechanism → when to
   reuse.

Patterns that did *not* pay for themselves should be documented too,
in an "explicitly deferred" section per plan (see
`plans/done/2026-04-17-spectrogram_performance_overhaul.md` for the current example),
so the next agent does not re-try them without new evidence.
