# Spectrum learning guide

**Created**: 2026-04-17

**Updated**: 2026-12-10

Current state matches the codebase as of **2026-12-10**.

At 48 kHz, the default Spectrum curve covers the newest 2,048 stereo frames
(42.67 ms), but it can change after just 512 new frames (10.67 ms). The
**window** determines the spacing between frequency bins. The **hop**
determines when the analyzer can publish another curve. Widening the plot
changes how many points the renderer draws from that same result.

[Explore the window, hop and frequency bins](visual/spectrum.html) ·
[Trace a held frame](#when-the-spectrum-publishes) ·
[Find a performance counter](#performance-instrumentation)

## Table of contents

- [Window and hop](#window-and-hop)
- [When the spectrum publishes](#when-the-spectrum-publishes)
- [From complex bins to dBFS](#from-complex-bins-to-dbfs) · [Where reassignment places energy](#where-reassignment-places-energy)
- [From bins to screen coordinates](#from-bins-to-screen-coordinates) · [Stroke and fill](#stroke-and-fill) · [Axes and cursor](#axes-and-cursor)
- [Constants reference](#constants-reference)
- [Buffer ownership](#buffer-ownership)
- [Performance instrumentation](#performance-instrumentation)

## Window and hop

The provider supplies overlapping context in `window` and counts newly
delivered stereo frames in `delta`. Once the gate opens, Spectrum takes the
last `N` frames of the window. It computes `Mid = (L + R)/2` and, if Side is
enabled, `Side = (L − R)/2`. A centered signal with `L = R` therefore appears
at its original amplitude in Mid and vanishes in Side.

Each channel uses the same precomputed Hann taper. For `N > 1` its coefficient
at sample `n` is `0.5 × (1 − cos(2πn/(N−1)))`. Tapering the ends limits
leakage when the sample block cuts a tone between periods. A real transform
returns `N/2 + 1` complex bins from DC through Nyquist.

| Mode | Window and hop in stereo frames | At 48 kHz | What changes |
|---|---|---|---|
| `Fft2048` (default) | Configurable window, default 2,048. Fixed hop of 512, capped at the window length. | 23.4375 Hz/bin and up to 93.75 hops/s at defaults | Adjacent nominal windows overlap by 75%. |
| `Stft1024Reassigned` | Fixed 1,024. Configurable hop clamped to 1–1,024, default 256. | 46.875 Hz/bin and 187.5 nominal hops/s at defaults | Phase change between transforms refines where a bin contributes energy. |

For a 440 Hz tone the default FFT's fractional bin index is
`440 / 23.4375 ≈ 18.77`. Bin 19 is centered at 445.3125 Hz. The tone can
contribute to several bins because the analyzer observes only a finite
window. Interpolating the drawn curve later cannot improve that measurement.

## When the spectrum publishes

A full window and a due hop are both required. Once warm, a 1,024-frame
delivery with zero pending frames retires two 512-frame hops in one app cycle.
Spectrum transforms the newest window once. The bus advances the lane by one
generation. A subsequent repaint with an empty delta keeps that generation.

| First applicable condition | Module result | Effect |
|---|---|---|
| Feature disabled | `Skipped(Disabled)` | The fixed lane settles without a payload. |
| Empty delta | `Held(NoNewAudio)` | Cached output keeps its source and generation. After 250 ms of continuous empty input the bus records `ProviderStarve`. Audio or an epoch change resets the timer. |
| Too little window history or fewer than one hop pending | `Held(GateNotReady)` | Accumulate new frames for the next call. |
| Full window and at least one hop due | `Fresh` on success | Retire all due hops, retain the remainder, and stamp the current source position. |
| Transform fails after the gate opens | `Held(InternalError)` | The published slices, source and generation retain their last values. |

`process_with_delta_publish_observed` returns the borrowed payload and the
counters for work already performed. Over a reporting interval the counts must
balance:

```text
pending_due_start + transforms_due = transforms_retired + pending_due_end
transforms_retired = transforms_executed + transforms_failed + transforms_coalesced
```

An outstanding due hop can legitimately be waiting for a full window at the
**end** of the interval. An unexplained residual or unblocked pending work is
reported as `SpectrumWorkOverdue`. The status field `xf<executed>/<due>c<coalesced>`
helps distinguish coalescing from a failure. The default UI policy,
`DropFrame`, consumes held Spectrum lanes and skips their draw. The app clock
can run at 120 Hz while the curve updates at the slower audio cadence.

A mode change resets cadence, smoothing, prior STFT spectra and output buffers.
A stream epoch change also invalidates the bus's previous source and
reconstructs the analyzer. The steady transform reuses its buffers.

## From complex bins to dBFS

The FFT gives a complex value `X[k]` for each bin. Spectrum scales its squared
magnitude by `(2 / sum(Hann))²`. This accounts for the one-sided amplitude
scale and the gain of the window. Both modes smooth power before converting it
to decibels:

```text
P[k] = α × previous_power[k] + (1 − α) × current_power[k]
dB   = 10 × log10(P[k])
```

In FFT mode the configured retention applies over a full window. For a
successful transform, `α = retention^(elapsed_source_frames / window_frames)`.
Four successful 512-frame steps therefore retain the same fraction of the
starting power as one 2,048-frame step. Empty calls leave the EMA in place. A
failed transform keeps the elapsed-frame count for the next success. STFT
applies its configured retention per executed transform.

The energy gate skips the logarithm when `P[k] < 10^(db_range/10)`. The dB
helper also has a minimum magnitude floor, and the final check applies the
configured dB threshold. A gated bin carries `NEG_INFINITY`. The renderer
substitutes the plot floor before interpolation. See
[SpectrumAnalyzer](../dsp/src/modules/spectrum.rs) and the
[dB conversion helper](../dsp/src/utils/dsp_helper.rs).

### Where reassignment places energy

For bin `k`, a tone at the bin center advances by `2π × hop × k/N` radians per
nominal hop. The complex product `current × conj(previous)` gives the observed
phase change. Subtract the expected advance and wrap to `[−π, π]`. This
residual gives a displacement in bins:

```text
offset = wrapped_residual × N / (2π × hop)
target = k + clamp(offset, −0.5, 0.5)
```

For an interior target of `k + 0.25` the bin contributes 75% of its power to
`k` and 25% to `k + 1` before smoothing. Only destinations inside the output
array receive contributions. On the first transform, with quality `Off`, or
below the −90 dB phase-energy floor, the bin stays at its nominal position.
`Accurate` uses `atan2` and `Fast` uses its approximation. The expected phase
uses the configured hop, so coalescing several due hops does not reconstruct
the intermediate phase observations.

## From bins to screen coordinates

FFT bins are uniformly spaced in Hz. The plot is logarithmic in frequency and
linear in dB. The renderer caches 2,048 frequencies spaced evenly in
`log10(Hz)` from 10 Hz to Nyquist at normal audio rates. Its shared
`freq_to_plot` helper clamps plotted frequencies to 10–20,000 Hz. The plot's
right bound is `log10(Nyquist)`, so these two upper bounds differ at 48 kHz.
The vertical range runs from the configured dB floor to +12 dB.

1. **Cache the coordinates.** The plot key holds sample rate, FFT size and
   grid resolution. A rebuild also invalidates the level-of-detail (LOD) and
   fractional-bin caches. For a one-sided spectrum of length `B > 1`,
   `bin_width = sample_rate / (2 × (B−1))`. The display frequency `f` samples
   the spectrum at `f / bin_width`. A change in output length rebuilds that map.
2. **Choose display points before sampling.** For a grid of more than one
   point, the renderer rounds physical width up, asks for 2.5 points per pixel,
   and clamps the count to `[min(source_len, 512), source_len]`. For a 600 px
   plot and the full grid, that gives 1,500 interpolations per visible channel.
   It reuses the indices while the grid length and target count stay the same.
3. **Interpolate in dB.** For `k = floor(exact_bin)`, Catmull–Rom interpolation
   uses bins `k−1, k, k+1, k+2` and the fractional offset. At an array edge
   the sampler repeats the nearest endpoint. Non-finite values take the dB
   floor. This gives a smooth display between measured bins.
4. **Map to the panel.** Normalize log frequency and dB to `[0, 1]`, then map
   to `left + width × x` and `bottom − height × y`. Screen Y increases
   downward. The renderer skips non-finite screen inputs.

### Stroke and fill

At or below three input points per physical pixel, the stroke uses all
points. Above the threshold, a single pass keeps the endpoints and strict
local extrema. It also keeps an interior point if its vertical distance from
the line between the last retained point and the next input point exceeds
the tolerance. The fill starts from the retained Mid stroke, so both share
their endpoints.

| Pass | Input | Base to maximum tolerance |
|---|---|---|
| Mid stroke | Mid screen points | 0.15–0.40 px |
| Mid fill | Mid stroke points | 0.35–0.90 px |
| Side stroke | Side screen points | 0.20–0.55 px |

In physical pixels, tolerance is `clamp(base + 0.45 × sqrt(max(0, density−1)), base, max)`.
Divide by pixels per point to compare egui coordinates. At 1,200 logical
points and 2 pixels/point, even 2,048 input points give only 0.85 points/px.

`AreaFill::shape` connects each Mid point to the plot bottom. With `N ≥ 2`
points this takes `2N` vertices and `6(N−1)` indices. It clears and reuses a
uniquely owned slot in a three-slot `Arc<Mesh>` pool. If egui still holds all
three, the draw gets a temporary mesh so the older frames keep their geometry.
At 2,048 points the three slots retain about 384 KiB. egui still copies the mesh
during tessellation, and each `PathShape` owns its stroke vector. See
[area_fill.rs](../app/src/components/area_fill.rs).

`legacy_fill_color` applies the 0.05 alpha multiplier in linear premultiplied
space, gamma-encodes RGB and encodes alpha linearly. This preserves the fill
brightness established with egui 0.29.

### Axes and cursor

Grid lines, ticks and labels are cached against the plot rectangle and axis
bounds. Major frequency ticks run through 30, 100, 300, 1k, 3k, 10k and 20k Hz.
Amplitude ticks are 0, −6, −12, −24, −48, −72 and −96 dB. The left margin
uses the widest amplitude label at the current pixel scale. The bottom
margin is 18 pt with labels and 3 pt without. The hover overlay inverts the
coordinate map to report the frequency and dB **under the pointer**. See
[SpectrumComponent](../app/src/components/spectrum_component.rs).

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

## Buffer ownership

The component retains these vectors between draws. Their lengths change with the data. A stable plot density reuses capacity. Fill slots can grow on warm-up, and egui owns the submitted stroke vectors.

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

## Performance instrumentation

Use the trap ID to distinguish DSP work from drawing. S1 and S5 include child stages, so adding a parent to its children counts time twice.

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

[The spectrum matrix](../perf/matrix/spectrum.toml) fixes each workload, and
[the harness](../app/tests/spectrum_perf.rs) binds it to the measured stages.
Use [the DSP utility contracts](../dsp/tests/utils_contracts.rs) for numerical
boundaries such as dB floors, frequency clamping and interpolation. For run
identity, warm-up, compact and full output, see [performance evidence](performance.md).
