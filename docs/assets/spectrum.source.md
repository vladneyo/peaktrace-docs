# Spectrum Development Learning Guide

**Created**: 2026-04-17
**Updated**: 2026-11-19

## Table Of Contents

- [Who This Is For](#who-this-is-for)
- [Maintenance Invariant](#maintenance-invariant)
- [Glossary](#glossary)
- [Pipeline At A Glance](#pipeline-at-a-glance)
- [Load-Bearing Rules](#load-bearing-rules)
- [Vocabulary](#vocabulary)
- [Module 1: DSP Input — Mid/Side Extraction And Windowing](#module-1-dsp-input--midside-extraction-and-windowing)
- [Module 2: Analysis Modes — FFT vs STFT Reassigned](#module-2-analysis-modes--fft-vs-stft-reassigned)
- [Module 3: Hop Scheduling](#module-3-hop-scheduling)
- [Module 4: FFT Pipeline And Squared-Magnitude Smoothing](#module-4-fft-pipeline-and-squared-magnitude-smoothing)
- [Module 5: STFT Reassignment Pipeline](#module-5-stft-reassignment-pipeline)
- [Module 6: Amplitude Gating And Output Conversion](#module-6-amplitude-gating-and-output-conversion)
- [Module 7: Plot Coordinate System](#module-7-plot-coordinate-system)
- [Module 8: Plot Cache — freq_grid And x_coords](#module-8-plot-cache--freq_grid-and-x_coords)
- [Module 9: Exact Bins Cache](#module-9-exact-bins-cache)
- [Module 10: LOD — Level Of Detail Decimation](#module-10-lod--level-of-detail-decimation)
- [Module 11: Cubic Interpolation](#module-11-cubic-interpolation)
- [Module 12: Screen Mapping](#module-12-screen-mapping)
- [Module 13: Stroke And Fill Decimation](#module-13-stroke-and-fill-decimation)
- [Module 14: Fill Mesh](#module-14-fill-mesh)
- [Module 15: Grid And Axes Cache](#module-15-grid-and-axes-cache)
- [Module 16: Hover Cursor](#module-16-hover-cursor)
- [Constants Reference](#constants-reference)
- [Buffer Ownership And Zero-Allocation](#buffer-ownership-and-zero-allocation)
- [Performance Instrumentation](#performance-instrumentation)
- [Code Reading Order](#code-reading-order)

---

## Who This Is For

A Rust-literate developer who is **not** a DSP specialist. The guide follows the signal path from audio input to the rendered spectrum curve, explaining each block's purpose, its code location, tuning knobs, and what breaks when you change it.

Source files described:

- DSP engine: `dsp/src/modules/spectrum.rs`
- Per-cycle publication, identity, and causal accounting:
  `dsp/src/data_bus.rs`, `dsp/src/analyzer.rs`,
  `app/src/bus_telemetry.rs`
- Perf trap ids: inline `::perf::trap!` call sites in `dsp/src/analyzer.rs`, `dsp/src/modules/spectrum.rs`, and `app/src/components/spectrum_component.rs`
- DSP constants: `dsp/src/audio_config.rs`, `dsp/src/dsp_consts.rs`
- Scale helpers: `dsp/src/utils/dsp_helper.rs`
- Renderer: `app/src/components/spectrum_component.rs`
- Shared fill storage and geometry: `app/src/components/area_fill.rs`
- UI constants: `app/src/ui_consts.rs`

> Current state matches the codebase as of **2026-11-19**.

---

## Maintenance Invariant

`docs/spectrum_development_learning_guide.md` is a **living reference** that must always reflect the current codebase — not a changelog.

**Required update trigger**: Any change to `dsp/src/modules/spectrum.rs` or `app/src/components/spectrum_component.rs` must include an update to this guide in the same session.

**How to update**: Edit the affected section(s) in-place so they describe the new behavior accurately. Update constants, formulas, code references, line numbers, descriptions, and the "Current state matches the codebase as of" date whenever they become stale.

**Never**: Append version changelogs, version-stamped notes, or "V*N* did X" entries. This document has no version history section; it is always current.

---

## Glossary

**Bin** — One output bucket of a DFT. Bin k corresponds to frequency `k × (sample_rate / fft_size)`.

**Catmull-Rom** — A cubic spline variant that passes through all control points. Used here to interpolate smoothly between adjacent FFT bins using the `Interpolator::cubic()` helper.

**dBFS** — Decibels relative to Full Scale. 0 dBFS is the maximum representable amplitude. Typical speech is −20 to −10 dBFS.

**EMA** — Exponential Moving Average. `y[n] = α × y[n-1] + (1-α) × x[n]`. α near 1 = slow decay (heavy smoothing); α near 0 = fast response (little smoothing).

**Hann window** — A raised-cosine window `w[k] = 0.5 × (1 − cos(2πk / N))`. First and last samples are 0, center is 1. Reduces spectral leakage from sharp edges.

**Instantaneous frequency** — The true frequency of a partial at a given moment, derived from the rate of phase change. Reassignment moves energy from the nominal bin center to this estimate.

**LOD** — Level Of Detail. The spectrum grid has 2048 points but a 600-pixel viewport only needs ~1500 points. LOD selects the exact right number to avoid wasted interpolation.

**Nyquist** — `sample_rate / 2`. The highest frequency representable without aliasing. Determines the X-axis right edge.

**ppp** — pixels_per_point; egui's display scale factor. Standard display: 1.0; 2× retina: 2.0.

**Reassignment** — Sharpening technique: instead of placing FFT energy at bin k, it is moved to `k + phase_deviation`, which more accurately reflects the true instantaneous frequency of the signal.

**Squared-magnitude domain** — Working with `|bin|²` instead of `|bin|`. The EMA runs in this domain to avoid a `sqrt()` call per bin per frame. `10 × log10(mag_sq) = 20 × log10(|bin|)` so the dB conversion still works correctly.

**Triangle strip** — A mesh topology where N points define N−1 quads using 2(N−1) triangles. Used for the spectrum fill area: odd-indexed vertices are on the curve, even-indexed are at the baseline.

---

## Pipeline At A Glance

```mermaid
flowchart TD
    A["Stereo audio input (interleaved f32)"] --> B["Mid/Side extraction + Hann window"]
    B --> C["Hop scheduler (pending_stereo_frames)"]
    C --> D{"Analysis mode?"}
    D -- "Fft2048" --> E["Single-shot FFT (fft_size bins)"]
    D -- "Stft1024Reassigned" --> F["STFT + phase-delta reassignment (1024-bin)"]
    E --> G["Smooth in squared-magnitude domain"]
    F --> G
    G --> H["Amplitude gate + dB conversion → mid_output / side_output"]
    H --> I["ModulePublish<br/>Fresh or Held(reason)"]
    I --> J["AnalysisDataBus Spectrum lane<br/>identity + generation + timing"]
    J --> K0["Renderer pop<br/>missing-data policy"]
    K0 --> J0["LOD index selection"]
    J0 --> K["Exact-bin cubic interpolation → spectrum_buffer"]
    K --> L["Map to screen pixels (log-freq × dB)"]
    L --> M["Stroke decimation → mid_stroke_points"]
    M --> N["Fill decimation → mid_fill_points_decimated"]
    N --> O["Write pooled fill mesh (triangle strip)"]
    O --> P["Draw fill → draw stroke → draw side → draw hover cursor"]
```

**Text summary:**

```
Stereo audio
  → Mid/Side extraction + Hann window
  → Hop scheduler
  → FFT (Fft2048) or STFT + reassignment (Stft1024Reassigned)
  → Squared-magnitude smoothing (EMA per-bin)
  → Amplitude gate + √+dB conversion → mid_output / side_output
  → ModulePublish: Fresh or Held(NoNewAudio / GateNotReady / InternalError)
  → AnalysisDataBus Spectrum lane (render/source identity + timing)
  → renderer pops once and applies the configured missing-data policy
  → LOD index selection (skip bins not needed for viewport width)
  → Exact-bin cubic interpolation → spectrum_buffer ([log10(freq), dB] pairs)
  → Map to screen pixels (log-freq axis, linear dB axis)
  → Stroke decimation (Ramer-Douglas-Peucker style)
  → Fill decimation (coarser version of stroke points)
  → Fill mesh (triangle strip to plot bottom)
  → Draw fill → draw stroke → draw side channel → draw hover cursor
```

---

## Load-Bearing Rules

1. **Reuse steady-state storage.** DSP `process()` must remain allocation-free. Renderer point/cache buffers are pre-allocated at construction and reused with `Vec::clear()` + `push()`/`extend_from_slice()`. Shared fill slots grow during density warm-up and reuse storage thereafter; retention of all slots deliberately allocates independent fallback storage. Stroke submission still copies points into egui-owned `PathShape` vectors, and text/layout work may allocate.

2. **Smoothing is in squared-magnitude domain.** The EMA runs on `|bin|²`, not `|bin|` or dB. The sqrt and `20*log10` happen once at output conversion. Doing EMA in dB or linear magnitude produces a perceptually wrong decay curve.

3. **Exact-bin interpolation, not nearest-bin lookup.** The renderer computes a floating-point bin index for each plot point and runs Catmull-Rom cubic interpolation across four surrounding bins. Switching to `round()` or `floor()` introduces audible staircase artifacts in the curve.

4. **LOD before interpolation, not after.** The `lod_indices` array selects a subset of the 2048-point `freq_grid` *before* doing the expensive interpolation loop. Decimating after interpolation throws away the work; doing full-res interpolation every frame at high ppp is too slow.

5. **The density threshold guards decimation.** If the viewport already has fewer than `STROKE_DECIMATION_DENSITY_THRESHOLD` (3.0) points per pixel, all decimation is bypassed and points are copied verbatim. Bypassing this guard re-introduces angular artifacts in normal-sized viewports.

6. **Fill uses stroke points as input.** The fill decimation runs on `mid_stroke_points`, not on `mid_screen_points`. This guarantees fill and stroke share the same endpoints so there are no stray triangles at the edges.

7. **Legacy fill alpha.** The fill color goes through `legacy_fill_color()` which replicates egui 0.29's gamma-encode behavior on premultiplied-linear values. Using the naïve `Color32::from_rgba_unmultiplied` path produces visibly darker fills in egui 0.34+.

8. **Publication must describe the gate truthfully.**
   `process_with_delta_publish()` returns `Fresh` only when the FFT/STFT body
   ran. Empty audio is `Held(NoNewAudio)`; an undersized window or an
   unfulfilled hop is `Held(GateNotReady)`; a transform backend failure is
   `Held(InternalError)` with the unchanged cached output. Do not treat the
   cached output slice as proof of fresh analysis, and do not log from the
   transform hot path.

---

## Vocabulary

| Term | Meaning |
|------|---------|
| **Mid** | 0.5 × (L + R) — the mono sum channel |
| **Side** | 0.5 × (L − R) — the stereo difference channel |
| **Bin** | One FFT output bucket; bin k represents frequency k × (sample_rate / fft_size) |
| **exact_bin** | A floating-point bin index for a plot point, computed as freq / bin_width |
| **Hann window** | Smooth tapering applied before FFT to reduce spectral leakage |
| **EMA** | Exponential moving average (one-pole IIR). Smoothing factor α: `new = α*prev + (1-α)*new` |
| **Squared-magnitude domain** | Smoothing on `|bin|²` avoids per-bin sqrt in the hot loop |
| **Reassignment** | Phase-delta trick that sharpens frequency peaks by moving energy to the true instantaneous frequency |
| **LOD** | Level Of Detail — only interpolate as many bins as the viewport can display |
| **ppp** | pixels_per_point — egui's display scaling factor (retina = 2.0) |
| **Decimation** | Post-screen-mapping point reduction: drops points that fall within tolerance of the line between their neighbors |
| **Triangle strip** | Fill mesh topology: pairs of (curve point, baseline point) connected as quads via two triangles each |
| **db_range** | The floor of the dB axis (e.g. −96 dB). Signals below this are gated to `NEG_INFINITY`. |

---

## Module 1: DSP Input — Mid/Side Extraction And Windowing

**File:** `dsp/src/modules/spectrum.rs` → `extract_windowed_mid_side()`

Input is interleaved stereo `f32` samples: `[L0, R0, L1, R1, …]`. The function:

1. Reads `fft_size` frames (or `SPECTRUM_STFT_REASSIGNED_FFT_SIZE` frames for STFT mode) from the *most recent* end of the ring buffer using a frame offset calculation.
2. Computes Mid = `StereoMatrix::mid(l, r)` = (L + R) × 0.5 × √2 and Side = `StereoMatrix::side(l, r)` = (L − R) × 0.5 × √2.
3. Multiplies each sample by the Hann window coefficient.
4. Writes to `mid_input_buffer` / `side_input_buffer`. Side is skipped if `side_channel_enabled == false`.

**Why "most recent end"**: `frame_offset = available_frames - fft_size` ensures the FFT always analyzes the freshest window rather than the oldest buffered data.

**The Hann window** is created once in `new()` via `crate::utils::window::Window::create_hann(fft_size)` and reused every frame.

---

## Module 2: Analysis Modes — FFT vs STFT Reassigned

**File:** `dsp/src/audio_config.rs` → `SpectrumAnalysisMode`

| Mode | Enum variant | FFT size | Frequency resolution | Update rate |
|------|--------------|----------|---------------------|-------------|
| Standard | `Fft2048` | configurable (default 2048) | `sample_rate / fft_size` Hz/bin | Every 512 new source frames |
| High-res reassigned | `Stft1024Reassigned` | `SPECTRUM_STFT_REASSIGNED_FFT_SIZE = 1024` | sharpened by reassignment | Every `spectrum_hop_size` frames |

**Fft2048** analyzes the newest full FFT window every fixed
`SPECTRUM_FFT_HOP_SIZE = 512` source frames. At 48 kHz this permits up to
93.75 publications/s, normally one per 512-frame HAL delivery. The 2,048-frame
window and its frequency resolution do not change; adjacent spectra overlap by
75% at the default size. A larger provider delivery can cross several nominal
hops, but the analyzer intentionally computes and publishes only the newest
window once for that app cycle.

**Stft1024Reassigned** uses a fixed 1024-sample window and a configurable hop size (default `SPECTRUM_STFT_DEFAULT_HOP_SIZE = 256`). Phase differences between successive hops are used to sharpen frequency peaks — bins that are not at a pure partial get their energy scattered to the nearest integer bin. This produces visually sharper formant peaks at the cost of needing two consecutive frames before reassignment activates.

**Switching modes** via `set_analysis_mode()` calls `reset_runtime_state_for_mode()` which zeroes all internal buffers and resets the hop accumulator.

---

## Module 3: Hop Scheduling

**File:** `dsp/src/modules/spectrum.rs` →
`process_with_delta_publish()`

The spectrum analyzer is called once per app clock cycle when enabled. It does
not recompute on every call—only when new chronological frames satisfy its hop
gate.

```
pending_stereo_frames += delta_input.len() / 2
if delta_input is empty:
    return Held(last outputs, NoNewAudio)
if window_input is shorter than the active FFT window:
    return Held(last outputs, GateNotReady)
if pending_stereo_frames < effective_hop_size:
    return Held(last outputs, GateNotReady)
pending_stereo_frames %= effective_hop_size
if FFT/STFT succeeds:
    return Fresh(new outputs)
return Held(last outputs, InternalError)
```

`effective_hop_size()`:
- `Fft2048`: returns fixed `SPECTRUM_FFT_HOP_SIZE = 512`, clamped to a smaller configured FFT window
- `Stft1024Reassigned`: returns `spectrum_hop_size.clamp(1, 1024)`

The **window input** (`window_input`) is the provider's latest rolling window.
The **delta input** (`delta_input`) contains only new samples since the last
cycle and drives the hop accumulator. The analyzer maps the result into the
fixed Spectrum bus lane:

- `Fresh` increments `content_generation` and stamps the cycle's
  `StreamPosition`;
- `Held` preserves the previous generation/source while carrying the borrowed
  cached output for `HoldLast`;
- `Held(InternalError)` also preserves generation/source and cached output,
  so a failed backend call cannot masquerade as new spectral content;
- disabled Spectrum settles as `Skipped(Disabled)` with no payload.

`NoNewAudio` above is the module's publication reason. The bus tracks
consecutive provider-empty time across all lanes and, at `250 ms`, normalizes
that reason to `ProviderStarve` before storing the slot. New audio or an epoch
change resets the timer. This shared normalization changes only the reason:
Spectrum remains `Held` with the same cached slices, source position, and
`content_generation`.

On a provider epoch change, `AnalysisDataBusState` invalidates prior lane
history and `Analyzer` reconstructs `SpectrumAnalyzer`, clearing its hop,
FFT/reassignment, and smoothing state. That discontinuity-only reset may
allocate; the steady-state publish path does not.

The default renderer policy is `DropFrame`, so a held lane is counted by reason
and not redrawn. This makes the visible update rate match the spectrum's actual
algorithmic cadence rather than the app's 120 Hz clock rate.

`Analyzer` calls `process_with_delta_publish_observed()`. It returns the same
borrowed `ModulePublish` as the compatibility method plus a fixed
`SpectrumCycleTelemetry` record. The record mirrors work already performed:
input frames, active window/hop, pending frames and due transforms before and
after, transforms due/retired/executed/failed/coalesced, Fresh generations, and
the exact gate state. It neither changes the accumulator nor adds a transform.
The one-/five-second bus aggregate checks:

```text
pending_due_start + transforms_due
  = transforms_retired + pending_due_end

transforms_retired
  = transforms_executed + transforms_failed + transforms_coalesced
```

A `GateNotReady` presentation drop is an expected Spectrum gate when these
identities close and no due work remains. The aggregate retains whether
`pending_due_end` is blocked by the final cycle's `WindowNotReady` state; an
earlier startup wait does not excuse later pending work. A nonzero
due/retirement residual or unblocked pending due work is
`SpectrumWorkOverdue`. This is why
the status row reports `xf<executed>/<due>c<coalesced>` and a named suspect
instead of dividing the frame budget equally among unrelated analyzers.

---

## Module 4: FFT Pipeline And Squared-Magnitude Smoothing

**File:** `dsp/src/modules/spectrum.rs` → `run_fft_pipeline()`,
`run_stft_reassigned_pipeline()`

```
FFT(mid_input_buffer) → spectrum_scratch   // in-place real→complex
if transform failed: return false          // caller publishes Held(InternalError)
for each bin k:
    mag_sq = |spectrum_scratch[k]|² × amplitude_scale_sq
    mid_smooth_sq[k] = mid_smooth_sq[k] * α + mag_sq * (1 - α)
return true
```

`amplitude_scale_sq = (2 / window_sum)²`. The factor of 2 accounts for the one-sided spectrum (negative frequencies are folded in), and `window_sum` normalizes for the Hann window gain.

For `Fft2048`, the saved smoothing factor is historical retention over one full
FFT window. Before each transform it is normalized to the elapsed source frames
since the preceding successful FFT:

```text
alpha_effective = alpha_reference ^ (elapsed_frames / fft_window_frames)
```

For example, four 512-frame transforms retain exactly the same total prior
energy weight as one 2,048-frame transform. Empty UI cycles do not advance the
EMA, and a failed transform keeps the elapsed interval pending for its eventual
successful replacement. STFT reassignment retains its existing per-hop EMA
semantics until its separate multi-hop scheduling work is complete.

**Why smooth in squared-magnitude domain**: Squaring before smoothing means the EMA operates in energy units. After smoothing, a single `10 * log10(mag_sq)` converts to dBFS. This avoids calling `sqrt()` or `log10()` per bin per frame during the smooth step.

**Amplitude scaling**: The `amplitude_scale_sq` is baked into the smooth buffer; it is not applied during output conversion.

Both transform helpers return a boolean success result. On backend shape or
execution failure they return immediately before smoothing/output conversion;
`process_with_delta_publish()` then returns the existing borrowed outputs as
`Held(InternalError)`. There is no `eprintln!` or other file/terminal I/O in
that path. Because the bus increments `content_generation` only for `Fresh`,
the failure cannot advance generation or source provenance.

---

## Module 5: STFT Reassignment Pipeline

**File:** `dsp/src/modules/spectrum.rs` → `run_stft_reassigned_pipeline()`

Reassignment uses **phase differences between two consecutive STFT frames** to estimate the true instantaneous frequency of each bin. The algorithm:

1. Compute FFT → `spectrum_scratch` (current frame)
2. For each bin k with `|bin|² >= phase_reassign_energy_floor` (−90 dB):
   - Cross-multiply current × conj(prev): `cross = current * prev.conj()`
   - Phase delta = `atan2(cross.im, cross.re)` (or `fast_atan2` in Fast mode)
   - Deviation from expected = `wrap_to_pi(phase_delta - expected_phase_delta[k])`
   - `target_bin = k + deviation × deviation_bin_scale`
   - Clamp to `[k - 0.5, k + 0.5]` (half-bin span)
   - Linearly split energy between `floor(target_bin)` and `ceil(target_bin)`
3. Copy `spectrum_scratch → prev_spectrum`
4. Run EMA smoothing on the reassigned squared-magnitude buffer

**Expected phase delta**: `expected_phase_delta[k] = 2π × hop × k / fft_size`. A stationary sine at bin k produces exactly this phase advance per hop, so the deviation is zero and energy stays at bin k.

**Quality modes** (`SpectrumReassignmentQuality`):
- `Accurate`: uses `atan2()` (stdlib, ~4 ns/call)
- `Fast`: uses `fast_atan2()` (polynomial approximation, ~1.5 ns/call, ≤0.5° error)
- `Off`: skips reassignment entirely; energy stays at bin k

**First frame**: `stft_has_prev_mid` is `false` until the first frame runs. On the first call, `can_reassign == false` so energy is deposited without shifting. This avoids a stale-zero `prev_spectrum` producing garbage on startup.

---

## Module 6: Amplitude Gating And Output Conversion

**File:** `dsp/src/modules/spectrum.rs` → `convert_and_gate_outputs()`, `convert_and_gate_channel()`

After smoothing, `mid_smooth_sq` holds per-bin smoothed squared energy. Conversion:

```
for each bin k:
    if mid_smooth_sq[k] < threshold_energy:
        mid_output[k] = NEG_INFINITY   // pre-gate: skip sqrt+log entirely
        continue
    db = 10 * log10(mid_smooth_sq[k])  // magnitude_squared_to_db_f32
    mid_output[k] = if db < threshold_db { NEG_INFINITY } else { db }
```

`threshold_energy = 10^(db_range / 10)`. The pre-gate short-circuits the expensive `log10` for the common silence case.

The result is a slice of dBFS values. Bins that are below the floor or silent carry `NEG_INFINITY`, which the renderer maps to the bottom of the plot.

---

## Module 7: Plot Coordinate System

**File:** `app/src/components/spectrum_component.rs` → `plot_bounds()`, `value_to_screen_x/y()`

The plot uses a **log-log** coordinate system:

| Axis | Domain | Screen |
|------|--------|--------|
| X | `log10(freq)` in `[LOG_FREQ_MIN=1.0, log10(nyquist)]` | Left → right |
| Y | dB in `[db_range, 12.0]` | Bottom → top |

`freq_to_plot(freq) = freq.clamp(FREQ_MIN, FREQ_MAX).log10()` is the canonical converter. `FREQ_MIN = 10.0 Hz`, so `LOG_FREQ_MIN = log10(10) = 1.0`.

Screen mapping:
```
screen_x = rect.left  + rect.width  × (plot_x - x_min) / (x_max - x_min)
screen_y = rect.bottom - rect.height × (plot_y - y_min) / (y_max - y_min)
```

Y is flipped because screen coordinates increase downward while dB increases upward.

**Margins** are computed by `axis_left_margin()` (measures the widest amplitude label text via egui's layout engine; result is cached by ppp) and `axis_bottom_margin()` (constant 18 pt with labels, 3 pt without).

---

## Module 8: Plot Cache — freq_grid And x_coords

**File:** `app/src/components/spectrum_component.rs` → `rebuild_plot_cache()`

`SPECTRUM_PLOT_RESOLUTION = 2048` evenly-log-spaced frequencies from `FREQ_MIN` to `nyquist` are computed once and stored:

```
freq_grid[i] = 10^(log_min + i × step)    // Hz
x_coords[i]  = freq_to_plot(freq_grid[i]) // log10(Hz) = plot-space X
```

**Invalidation**: The cache is rebuilt when `sample_rate` or `fft_size` changes (i.e., when nyquist changes). The cache key is `(sample_rate, fft_size, resolution)`.

**Why pre-cache**: `freq_to_plot()` calls `.log10()` 2048 times. Doing this every frame at 60 fps would waste ~120k float operations for no reason — the frequency grid never changes unless the sample rate does.

---

## Module 9: Exact Bins Cache

**File:** `app/src/components/spectrum_component.rs` → `rebuild_exact_bins_cache()`

For each `freq_grid[i]` entry, the renderer needs to know which FFT bin it falls into as a floating-point index:

```
bin_width = sample_rate / (2 × (spectrum_len - 1))
exact_bins[i] = freq_grid[i] / bin_width
```

`spectrum_len` is `fft_size / 2 + 1` (the one-sided FFT output length). The cache is rebuilt when `spectrum_len` changes. It feeds directly into `interpolate_at_exact_bin()`.

---

## Module 10: LOD — Level Of Detail Decimation

**File:** `app/src/components/spectrum_component.rs` → `lod_target_points()`, `rebuild_lod_indices_if_needed()`

The full `SPECTRUM_PLOT_RESOLUTION = 2048` frequency grid has far more resolution than most viewports need. LOD selects a subset of indices to interpolate:

```
width_px = available_width_points × pixels_per_point
requested = ceil(width_px × LOD_OVERSAMPLE_PER_PIXEL)   // = width_px × 2.5
target = clamp(requested, max(source_len, LOD_MIN_POINTS), source_len)
```

`LOD_MIN_POINTS = 512` ensures a minimum number of interpolated points even for very small viewports. `LOD_OVERSAMPLE_PER_PIXEL = 2.5` provides enough oversampling that no detail is lost even at 2× retina.

`lod_indices` is a monotonically increasing array of indices into `freq_grid`. Caching is keyed on `(source_len, target_points)` — the indices are recomputed only when the viewport width or source length changes.

---

## Module 11: Cubic Interpolation

**File:** `app/src/components/spectrum_component.rs` → `interpolate_at_exact_bin()`

For each LOD point, the dB value is sampled from the FFT output using **Catmull-Rom cubic interpolation** across bins `[k-1, k, k+1, k+2]` where `k = floor(exact_bin)`:

```
y0 = spectrum[k-1]   (clamped to boundary)
y1 = spectrum[k]
y2 = spectrum[k+1]
y3 = spectrum[k+2]   (clamped to boundary)
t  = exact_bin - k   (fractional offset, 0..1)

result = Interpolator::cubic(y0, y1, y2, y3, t)
```

`NEG_INFINITY` bins are replaced with `db_floor` before interpolation to avoid NaN/Inf propagation.

**Why cubic and not linear**: Between adjacent FFT bins, the true spectral envelope is curved (especially near peaks). Linear interpolation produces visible flat segments between narrow bins. Catmull-Rom produces a smooth, physically plausible curve.

---

## Module 12: Screen Mapping

**File:** `app/src/components/spectrum_component.rs` → `map_points_to_screen()`

`spectrum_buffer` (a `Vec<[f64; 2]>` of `[plot_x, dB]` pairs) is mapped to `Vec<Pos2>` screen coordinates. Any point with non-finite x or y is dropped. Result is stored in `mid_screen_points` (and `side_screen_points` if side channel is enabled).

The mapping calls `value_to_screen_x` and `value_to_screen_y` for each point. Both functions clamp `t` to `[0, 1]`, so any out-of-range dB value maps to the plot edge rather than outside the visible area.

---

## Module 13: Stroke And Fill Decimation

**File:** `app/src/components/spectrum_component.rs` → `decimate_points()`, `adaptive_decimation_tolerance_points()`

The screen-mapped points may be denser than necessary, especially on Retina displays with 2× ppp. Two rounds of decimation reduce the polyline complexity:

### Density guard

```
points_per_px = point_count / (plot_width_points × ppp)
if points_per_px <= STROKE_DECIMATION_DENSITY_THRESHOLD (3.0):
    copy all points verbatim  // skip decimation entirely
else:
    run decimate_points()
```

At typical viewports (~1200 pt, ppp=2), 2048 LOD points → 0.85 pts/px — below the threshold, so the full LOD set passes through untouched and the curve is smooth.

### decimate_points algorithm

For each interior point:
1. If it is a local extremum (above both neighbors or below both), always keep it.
2. Otherwise, compute the expected Y at this X by linearly interpolating between the last-added point and the next point. If the actual Y deviates by more than `tolerance`, keep the point.

This is a simplified Ramer-Douglas-Peucker that preserves all peaks and troughs unconditionally.

### Adaptive tolerance

```
points_per_px = point_count / (plot_width_px)
density_boost = sqrt(max(0, points_per_px - 1))
tolerance_px  = clamp(base + density_boost × 0.45, base, max)
tolerance     = tolerance_px / ppp
```

Tolerance grows with density, so very dense signals (e.g., wide viewport + high resolution) still decimate efficiently while sparse signals use a tight tolerance that preserves detail.

### Three decimation passes

| Pass | Input | Tolerance constants | Output |
|------|-------|---------------------|--------|
| Stroke | `mid_screen_points` | BASE=0.15 px, MAX=0.40 px | `mid_stroke_points` |
| Fill | `mid_stroke_points` | BASE=0.35 px, MAX=0.90 px | `mid_fill_points_decimated` |
| Side | `side_screen_points` | BASE=0.20 px, MAX=0.55 px | `side_stroke_points_decimated` |

Fill uses a coarser tolerance than stroke because triangle mesh rendering is less sensitive to extra points than the anti-aliased stroke. Both always share the same first and last point.

---

## Module 14: Fill Mesh

**File:** `app/src/components/area_fill.rs` → `AreaFill::shape()`, `write_fill_strip()`, `legacy_fill_color()`

The filled area under the spectrum curve is a **triangle strip mesh** from decimated fill points to the plot bottom (`plot_rect.bottom()`):

```
for each point P:
    vertex 0: (P.x, P.y)             // curve point
    vertex 1: (P.x, base_y)          // baseline point

quads: vertex pairs form quads split into 2 triangles each
    triangle A: [2i, 2i+1, 2i+2]
    triangle B: [2i+1, 2i+3, 2i+2]
```

`SpectrumComponent` owns an `AreaFill` with three independently allocated
`Arc<Mesh>` slots, shared as an implementation with the oscilloscope. Each call
selects a slot through `Arc::get_mut`, clears its vertex/index vectors directly
(`Mesh::clear()` discards vertex capacity in epaint 0.34), reserves exactly the
needed storage, and hands an immutable Arc clone to egui. Once density stabilizes
and egui releases frames normally, fill storage is reused without allocation.
If all three slots remain retained, independent temporary storage preserves those
frames. Fewer than two points return no shape and leave the pool untouched.

The strip uses `2N` vertices and `6(N−1)` indices: O(N) writes per draw, with
about 64 bytes per point per slot. At the 2048-point source limit, the pool
retains up to about 384 KiB. egui still copies the mesh during tessellation.
Stroke point clones remain because `PathShape` owns its point vector; the
component keeps its source vectors for subsequent frames.

### Legacy fill color

The fill color goes through `legacy_fill_color()` which replicates egui 0.29's premultiplied-linear gamma encoding:

```
rgba = Rgba::from(color).to_opaque().multiply(LEGACY_FILL_ALPHA = 0.05)
Color32::from_rgba_premultiplied(
    gamma_u8_from_linear_f32(rgba.r()),
    gamma_u8_from_linear_f32(rgba.g()),
    gamma_u8_from_linear_f32(rgba.b()),
    linear_u8_from_linear_f32(rgba.a()),
)
```

egui 0.34 changed the `Color32::from(Rgba)` conversion to un-premultiply before gamma-encoding, producing noticeably darker fills than 0.29. The manual encoding path restores the visual baseline. Do **not** simplify this to `Color32::from_rgba_unmultiplied`.

---

## Module 15: Grid And Axes Cache

**File:** `app/src/components/spectrum_component.rs` → `rebuild_grid_cache_if_needed()`, `draw_grid_and_axes()`

Grid lines, tick marks, and axis labels are pre-computed into cached `Vec` buffers whenever `plot_rect`, `x_min`, `x_max`, `y_min`, or `y_max` changes:

| Cached buffer | Content |
|---------------|---------|
| `cached_grid_major_lines` | Vertical lines at `FREQ_MAJOR_TICKS = [30, 100, 300, 1k, 3k, 10k, 20k]` Hz |
| `cached_grid_amp_lines` | Horizontal lines at `AMP_TICKS = [0, -6, -12, -24, -48, -72, -96]` dB |
| `cached_freq_labels` | Text positions + strings from `FREQ_LABELS` |
| `cached_amp_labels` | Text positions + strings from `AMP_LABELS` |

The left margin is separately cached by `axis_left_margin()` — it measures the widest label string via egui's text layout and caches the result keyed by `pixels_per_point`. The cache is invalidated whenever `show_axes_labels` toggles.

---

## Module 16: Hover Cursor

**File:** `app/src/components/spectrum_component.rs` (in `render()`)

When the pointer is inside `plot_rect` and the response is hovered, the cursor coordinates are converted from screen back to plot space:

```
plot_x = screen_to_value_x(pointer.x, plot_rect, x_min, x_max)
plot_y = screen_to_value_y(pointer.y, plot_rect, y_min, y_max)
```

`plot_x` is `log10(freq)`, so the displayed frequency is `10^plot_x`, clamped to `[FREQ_MIN, nyquist]`. The tooltip is drawn as an overlay label in the top-right corner:

```
x:   1000 Hz
y:   -24.0 dB
```

The overlay uses `OverlayLabel::new(OverlayPosition::TopRight)` from `crate::components::overlay_label`.

---

## Constants Reference

### DSP (`dsp/src/audio_config.rs`)

| Constant | Value | Meaning |
|----------|-------|---------|
| `SPECTRUM_STFT_REASSIGNED_FFT_SIZE` | 1024 | FFT size for STFT mode |
| `SPECTRUM_STFT_DEFAULT_HOP_SIZE` | 256 | Default hop size for STFT mode |

### DSP (`dsp/src/dsp_consts.rs`)

| Constant | Value | Meaning |
|----------|-------|---------|
| `FREQ_MIN` | 10.0 Hz | Minimum displayable frequency |
| `LOG_FREQ_MIN` | 1.0 | `log10(FREQ_MIN)` = plot X axis minimum |

### STFT reassignment internals (`dsp/src/modules/spectrum.rs`)

| Constant | Value | Meaning |
|----------|-------|---------|
| `STFT_REASSIGN_HALF_BIN_SPAN` | 0.5 | Maximum bin shift allowed during reassignment |
| `STFT_REASSIGN_PHASE_ENERGY_FLOOR_DB` | −90.0 dB | Bins below this are not reassigned (energy floor to avoid atan2 noise) |

### Renderer (`app/src/components/spectrum_component.rs`)

| Constant | Value | Meaning |
|----------|-------|---------|
| `LOD_OVERSAMPLE_PER_PIXEL` | 2.5 | LOD target = viewport_px × this; ensures smooth curves at any ppp |
| `LOD_MIN_POINTS` | 512 | Floor for LOD target even in small viewports |
| `STROKE_DECIMATION_BASE_TOLERANCE_PX` | 0.15 px | Min tolerance for stroke decimation (tight → smooth) |
| `STROKE_DECIMATION_MAX_TOLERANCE_PX` | 0.40 px | Max tolerance for stroke decimation at high density |
| `FILL_DECIMATION_BASE_TOLERANCE_PX` | 0.35 px | Min tolerance for fill decimation (coarser than stroke) |
| `FILL_DECIMATION_MAX_TOLERANCE_PX` | 0.90 px | Max tolerance for fill decimation at high density |
| `SIDE_DECIMATION_BASE_TOLERANCE_PX` | 0.20 px | Min tolerance for side channel decimation |
| `SIDE_DECIMATION_MAX_TOLERANCE_PX` | 0.55 px | Max tolerance for side channel decimation at high density |
| `STROKE_DECIMATION_DENSITY_THRESHOLD` | 3.0 pts/px | Bypass threshold: if density ≤ this, skip decimation entirely |
| `LEGACY_FILL_ALPHA` (`area_fill.rs`) | 0.05 | Opacity multiplier for the fill area (5% of line color) |

### UI (`app/src/ui_consts.rs`)

| Constant | Value | Meaning |
|----------|-------|---------|
| `SPECTRUM_PLOT_RESOLUTION` | 2048 | Number of log-spaced frequency points in the plot grid |

---

## Buffer Ownership And Zero-Allocation

`SpectrumComponent` owns all rendering buffers. They are pre-allocated in `new()` with `Vec::with_capacity(SPECTRUM_PLOT_RESOLUTION)` and never resized after construction:

| Buffer | Owner | Purpose |
|--------|-------|---------|
| `spectrum_buffer` | `SpectrumComponent` | `[log10(freq), dB]` pairs after LOD interpolation |
| `side_buffer` | `SpectrumComponent` | Same for side channel |
| `mid_screen_points` | `SpectrumComponent` | Screen-mapped mid points |
| `side_screen_points` | `SpectrumComponent` | Screen-mapped side points |
| `mid_stroke_points` | `SpectrumComponent` | After stroke decimation (or verbatim copy) |
| `mid_fill_points_decimated` | `SpectrumComponent` | After fill decimation (or verbatim copy) |
| `area_fill` | `SpectrumComponent` | Three pooled immutable `Arc<Mesh>` handoff slots |
| `side_stroke_points_decimated` | `SpectrumComponent` | After side decimation |
| `lod_indices` | `SpectrumComponent` | Selected indices into `freq_grid` |
| `freq_grid` | `SpectrumComponent` | Hz values at each resolution step |
| `x_coords` | `SpectrumComponent` | `freq_to_plot(freq)` for each step |
| `exact_bins` | `SpectrumComponent` | `freq / bin_width` for each step |

`SpectrumAnalyzer` (DSP crate) owns:

| Buffer | Purpose |
|--------|---------|
| `mid_input_buffer` / `side_input_buffer` | Windowed PCM for FFT mode |
| `stft_mid_input_buffer` / `stft_side_input_buffer` | Windowed PCM for STFT mode |
| `spectrum_scratch` / `stft_spectrum_scratch` | Complex FFT output |
| `mid_smooth_sq` / `side_smooth_sq` | EMA state in squared-magnitude domain |
| `mid_output` / `side_output` | Final dBFS output (borrowed as `&[f32]` by renderer) |
| `stft_prev_mid_spectrum` / `stft_prev_side_spectrum` | Previous-frame complex spectrum for reassignment |
| `stft_reassigned_sq_scratch` | Per-frame reassigned energy accumulator |

`AnalysisDataBus` does not take ownership of these buffers. Its fixed Spectrum
lane contains borrowed slices plus `DataSlotMeta` for the current render cycle.
Lane/report storage is a fixed array keyed by `FeatureKind`; no per-cycle map,
payload clone, or heap growth is introduced by publication. The compatibility
`AnalysisResults` view borrows the same slices.

---

## Performance Instrumentation

The current spectrum harness records each measured body with a `::perf::trap!("...", { ... })` block using a stable dotted id:

| Historical stage | `perf` trap id | Code region |
|--------------|----------------|-------------|
| `S0 analyzer_dispatch_handoff` | `dsp.spectrum.analyzer_dispatch_handoff` | `Analyzer::process_into_impl()` spectrum dispatch |
| `S1 spectrum_process_total` | `dsp.spectrum.spectrum_process_total` | `SpectrumAnalyzer::process_with_delta_publish()` after hop gating |
| `S2 transform_block` | `dsp.spectrum.transform_block` | FFT or STFT reassigned transform body |
| `S3 output_conversion_gating` | `dsp.spectrum.output_conversion_gating` | dB conversion and side-channel gating |
| `S4 ui_prep` | `ui.spectrum.ui_prep` | LOD interpolation into render buffers |
| `S5 ui_draw_submission` | `ui.spectrum.ui_draw_submission` | egui frame / plot draw submission |
| `S5.1 grid_axes_drawing` | `ui.spectrum.grid_axes_drawing` | grid and axes draw |
| `S5.2 value_screen_mapping` | `ui.spectrum.value_screen_mapping` | screen mapping and decimation prep |
| `S5.3 fill_mesh_build_submit` | `ui.spectrum.fill_mesh_build_submit` | pooled fill strip write and immutable mesh submission |
| `S5.4 stroke_side_line_submit` | `ui.spectrum.stroke_side_line_submit` | mid and side line submit |
| `S5.5 hover_overlay_formatting_draw` | `ui.spectrum.hover_overlay_formatting_draw` | hover guide formatting and overlay draw |

`app/tests/spectrum_perf.rs` binds the TOML matrix into typed scenarios and uses `perf::scenario::run` for warm-up, measured iterations, all-thread snapshotting, and throughput calculation. The smoke test asserts representative `perf` trap ids are recorded in the snapshot.

Shared numerical correctness is covered separately by `dsp/tests/utils_contracts.rs`
and its `dsp/tests/utils/` modules: known amplitude/power dB levels and exact floors,
frequency-axis clamping, window coefficients/derivatives and interior Tukey
taper gains at partial strength, curved interpolation,
complete non-affine resampling output, and gate thresholds. These utility
contracts supplement the analyzer tests and keep the numerical checks separate
from renderer performance measurements.

Artifact generation uses the `perf` harness modules. Deterministic fixtures and rolling-window helpers live in `perf/src/fixture.rs`; manifest expansion and capture input live in `perf/src/config.rs` and `perf/src/artifact.rs`; the bounded run contract lives in `perf/src/artifact_contract.rs`. The spectrum matrix is declared in `perf/matrix/spectrum.toml` and bound into typed scenarios by `app/tests/spectrum_perf.rs`. Ignored benchmark runs write compact comparison-complete artifacts by default (`summary.json`, `report.md`, `metrics.json`, `metadata.json`, then terminal `run.json`); full detail additionally writes `detail/matrix.csv`, `detail/folded.stacks`, and `detail/spans.json`.

---

## Code Reading Order

For a new contributor, read files in this order:

1. **`dsp/src/dsp_consts.rs`** — 10 lines, the numeric foundation
2. **`dsp/src/utils/dsp_helper.rs`** — `freq_to_plot()`, `magnitude_squared_to_db_f32()`
3. **`dsp/src/audio_config.rs`** — `SpectrumAnalysisMode`, `SpectrumReassignmentQuality`, relevant fields in `AudioConfig`
4. **`dsp/src/modules/spectrum.rs`** — The DSP engine top-to-bottom
5. **`dsp/src/data_bus.rs`** — Spectrum lane freshness, identity, generation,
   and single-consumer settlement
6. **`app/src/ui_consts.rs`** — `SPECTRUM_PLOT_RESOLUTION`, `FREQ_*` arrays, `AMP_*` arrays
7. **`app/src/components/spectrum_component.rs`** — Read in field declaration order: constants → `new()` → `rebuild_plot_cache` → `rebuild_exact_bins_cache` → `lod_target_points` → `interpolate_at_exact_bin` → `map_points_to_screen` → decimation functions → shared `area_fill::AreaFill::shape` → `render()`
