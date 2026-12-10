# DSP Logic & Algorithms

**Created**: 2025-12-22
**Updated**: 2026-11-28

This document outlines the signal processing models used in the `dsp` crate, focusing on accuracy and standards compliance.

**Module guides** (deep dives aligned to one analyzer/renderer path): [oscilloscope guide](../docs/oscilloscope_pitch_sync_development_learning_guide.md) (audio delta → pitch/phase → raw oscilloscope crop → UI), [Low-End Coherence guide](../docs/low_end_coherence_development_learning_guide.md) (stereo-aware F0, mono compatibility, cancellation, and Harmonic Share), [spectrogram guide](../docs/spectrogram_development_learning_guide.md) (spectrogram.rs / spectrogram UI), [spectrum guide](../docs/spectrum_development_learning_guide.md) (spectrum.rs / spectrum UI), [true-peak guide](../docs/true_peak_metering_learning_guide.md) (cardinal reconstruction grid → dBTP).

**Shared docs** (apply across multiple features — spectrum, spectrogram, and others as instrumentation grows): [audio/render cadence](../docs/audio_render_cadence_architecture.md) (callback ring → app cycle → bus → renderer), [`docs/performance.md`](../docs/performance.md) (`perf` harness, stage maps, artifacts), [`docs/optimizations.md`](../docs/optimizations.md) (measured patterns — SIMD, pooling, scroll pacing, stage layout, etc.). The [visual signal path](../docs/visual/index.html) illustrates the architecture and bundles this README as its source reference.

## Table of Contents

- [1. Analyzer API](#1-analyzer-api)
- [2. Data Flow & Performance](#2-data-flow--performance)
- [3. Pitch Detection & Phase Sync](#3-pitch-detection--phase-sync)
- [3.1 Low-End Coherence](#31-low-end-coherence)
- [4. Oscilloscope Visualization](#4-oscilloscope-visualization)
- [5. FFT Spectrum Analysis](#5-fft-spectrum-analysis)
- [6. Loudness (EBU R128 / ITU-R BS.1770-4)](#6-loudness-ebu-r128--itu-r-bs17704)
- [7. Volume Metering](#7-volume-metering)
- [8. Stereo Field Analysis](#8-stereo-field-analysis)
- [9. Multi-Band Stereo Analysis](#9-multi-band-stereo-analysis)
- [10. Spectrogram Analysis](#10-spectrogram-analysis)
- [11. Waveform Frequency Energy](#11-waveform-frequency-energy)
- [References](#references)

---

## 1. Analyzer API

The `Analyzer` uses a **Feature Extraction** pattern to separate expensive DSP logic from UI rendering.

### Contract
*   **Input**: Raw audio samples (`&[f32]`).
    *   **Length**: Should be large enough to support the requested features (typically **2048 - 8192** samples).
    *   **Continuous**: The implementation assumes a sliding window or continuous stream for stateful filters (Loudness, Smoothing).
    *   **Format**: Normalized float samples (`-1.0` to `1.0`).

### System Audio & DRM
The `Analyzer` accepts normalized PCM from any source. PeakTrace uses CoreAudio
HAL device taps for its preferred audio-only capture path. ScreenCaptureKit is
the fallback. See the [capture architecture](../app/src/stream/README.md).

### Usage

```rust
// 1. Initialization
let mut analyzer = Analyzer::new(
    features,      // FeatureMap (enable/disable user-facing modules)
    audio_config,  // Rc<Cell<AudioConfig>> shared with UI
);

// 2. Compatibility processing path
// Analyzer::process() internally syncs module config from the shared AudioConfig.
let results: AnalysisResults = analyzer.process(samples);

// 3. Extracting Results
if let Some((mid, side)) = results.get_spectrum() {
    // Draw spectrum...
}

if let Some(spec) = results.get_spectrogram() {
    // Draw spectrogram using spec.grid/spec.head_col...
}
```

`Analyzer::process()` and `process_with_window_and_delta()` remain thin
compatibility wrappers for tests and non-app callers. The desktop app uses
`Analyzer::process_into()` / `process_into_observed()` and supplies an
`AnalysisDataBus` for the current clock cycle. That path preserves borrowed
payloads while adding frame identity, source identity, freshness, timing, and
single-consumer settlement checks.

### Configuration (`AudioConfig`)
The `AudioConfig` struct defines the global pipeline parameters to ensure consistency across all analyzers:
- **`sample_rate`**: Input sample rate in Hz (e.g., 44100.0, 48000.0).
- **`true_peak_quality`**: Cardinal true-peak reconstruction grid: `X4`
  (default), `X8`, or `X16`. A quality change starts a fresh true-peak
  detector history and session true-peak maximum so unlike reconstruction
  models are never combined.
- **`fft_size`**: Base FFT window size for the Spectrum analyzer (e.g., 2048, 4096).
- **Spectrum FFT cadence**: `Fft2048` keeps the configured FFT window and
  frequency-bin resolution, but publishes the newest window every fixed
  512-frame hop. Its EMA coefficient is normalized to elapsed source frames,
  so four 512-frame updates have the same retention as one historical
  full-window update.
- **`pitch_window_size`**: Buffer size used for fundamental pitch detection (usually 4096+ for bass resolution).
- **`smoothing_factor`**: Global exponential moving average (EMA) factor applied to visualizations (0.0 to 0.99).
- **`stereo_mode`**: Visualization mode for the Vectorscope (`Polar`, `Lissajous`, `Multiband`).
- **`low_xover_hz` / `high_xover_hz`**: Crossover frequencies for the Multiband Vectorscope (default: 200Hz, 4000Hz).
- **`multiband_q`**: Q-factor for the Multiband parallel Biquad filters.
- **`point_size`**: Rendering size (radius) for scatter-plot points in the Vectorscope.
- **`point_density`**: Density grade (1–10, default 5) controlling the per-block decimation budget for the Vectorscope. Mapped to a concrete budget via `density_grade_to_budget()`. Higher grades produce denser, more saturated scatter; lower grades are sparser and lighter on CPU.
- **`show_side_channel`**: Toggles the mid/side secondary rendering in the Oscilloscope.
- **`show_clipped_samples`**: Toggles clipped-point rendering in the Vectorscope (single-band uses red; multiband uses per-band saturated clip colors).
- **`spectrogram_show_clipped_samples`**: Toggles compact renderer-only markers for clipped spectrogram hops. Each marker uses a bright hue-opposite transform of its underlying heatmap LUT color (warm peaks become blue/purple); detection and marker calculation remain active while hidden, so changing this setting does not reset the worker or grid.
- **`spectrogram_window_size` / `_fft_size` / `_hop_size`**: Spectrogram timing anchor. The runtime uses fixed triple-band analysis sizes `4096 / 1024 / 512` (low / mid / high); `window_size` and `_fft_size` track the low-band default (`4096`) while `hop_size` controls column density and visible history. `RealtimeDefault` normalizes the hop to `256` frames, which produces about `187.5` internal columns/s at 48 kHz.
- **`spectrogram_grid_width` / `_grid_height`**: Dimensions of the time-frequency circular buffer.
- **`db_range`**: Minimum amplitude floor in dBFS for Spectrum. The spectrogram uses fixed DSP-owned display floor/ceiling constants.
- **`stereo_field_buffer_size`**: Ring buffer capacity for the Vectorscope history tail.
- **`mb_clip_threshold`**: Amplitude threshold for marking samples as overloads in the Multiband view.

### Dependency Chain

Production passes two buffers to `Analyzer::process_into()`:

- `input`: the full rolling interleaved-stereo window;
- `spectrogram_input`: the exact chronological delta drained in this cycle.

`Analyzer::process_into_impl()` first runs one internal service, then settles
the fixed user-facing feature lanes in this order:

1. **Always-on Mid Pitch service** — consumes `delta` regardless of feature
   flags. Analyzer stores its optional scalar frequency as out-of-band
   same-cycle `AnalysisResults` metadata and keeps the full result locally for
   the oscilloscope dependency. Pitch is not a `FeatureKind` or bus lane.
2. **Oscilloscope lane** — consumes the full `window`, `delta`, and same-cycle pitch
   result.
3. **Spectrum lane** — consumes the full `window`; `delta` advances its 512-frame
   FFT hop gate or the configured STFT hop gate.
4. **Loudness lane** — consumes `delta`.
5. **Low-End Coherence lane** — when enabled, consumes `delta` through its own
   L/R evidence bank; when disabled the analyzer object is absent.
6. **Volume lane** — consumes `delta`.
7. **Waveform lane** — consumes `delta` to build chronological extrema and band-energy columns.
8. **Stereo Field lane** — consumes `delta`.
9. **Multi-Band Stereo Field lane** — consumes `delta`.
10. **Spectrogram lane** — converts `delta` to Mid, enqueues it on the worker, drains
   completed columns, and publishes a borrowed grid snapshot.

Only **Pitch → Oscilloscope** is a cross-module DSP dependency. The other
ordering is deterministic dispatch, not a mathematical pipeline. The
spectrogram is dispatched last because its worker can publish a completed
column whose source position predates the current ingest head.

---

## 2. Data Flow & Performance

The app uses a strict per-cycle **pull → push → pop** architecture. Module state
is persistent; `AnalysisDataBus` and its `AnalysisResults` compatibility view
borrow module-owned outputs for one cycle.

Instrumented timings for spectrum and spectrogram use the shared `perf` harness described in [`docs/performance.md`](../docs/performance.md). It documents stage interpretation and the explicit `perf-test-support` artifact-only component setting; the pattern catalog in [`docs/optimizations.md`](../docs/optimizations.md) explains which optimizations were measured and how.

### Per-Cycle Data-Bus Contract

The identity and bus types live in [`dsp/src/data_bus.rs`](src/data_bus.rs); the
egui pacer lives in `app/src/frame_clock.rs`.

1. `FrameClock::open_frame()` creates one monotonic `RenderFrameId` and records
   the cycle budget before provider acquisition. Focused or unknown-focus
   visible cycles target 120 Hz (`8.333 ms`); explicitly unfocused and hidden
   keepalive cycles target 60 Hz (`16.667 ms`).
2. `StreamProvider::get_samples()` returns the rolling `window`, chronological
   `delta`, one `StreamPosition`, and a coherent provider-boundary snapshot.
   HAL/SCK callbacks update a fixed atomic ledger for callback/output/transport
   counts; the consumer boundary adds delivered/discarded frames, ring
   occupancy, and conservation residuals without allocating or logging.
3. `FrameClockOpen::snapshot(position)` attaches the acquired stream identity.
   `AnalysisDataBusState::begin()` receives this `FrameClockSnapshot`, the
   enabled feature mask, and the mounted-consumer mask.
4. `Analyzer::process_into()` pulls every module and pushes every one of the
   nine `FeatureKind` lanes exactly once. Disabled lanes settle as
   `Skipped(Disabled)`.
5. The renderer pops each mounted component lane once. The Oscilloscope label
   reads Pitch's out-of-band same-cycle scalar metadata, so there is no second
   lane or settlement obligation to pop.
6. `AnalysisDataBus::finish()` reports enabled/expected/visible masks,
   unsettled and expected-but-unconsumed masks, per-lane timing/freshness,
   the separate always-on Pitch service time, total DSP time including that
   service, and maximum same-epoch staleness.
   `FrameClock::end_frame_and_schedule()` separately attaches frame-work and
   presentation-interval overruns and owns repaint scheduling.

The two identities answer different questions:

| Identity | Meaning |
|---|---|
| `RenderFrameId` | Which app render/keepalive cycle produced this slot. It increments once per clock open, even when no audio arrived. |
| `StreamPosition { head_frame, delta_frames, epoch }` | Which audio chronology fed the cycle. `head_frame` is the cumulative count of delivered stereo frames, `delta_frames` is the new count for this cycle, and `epoch` changes at a committed provider discontinuity. |

`head_frame` remains monotonic across epochs. HAL/SCK mark an epoch transition
once for a committed active-session teardown/rebuild interval. Both backends
take the existing ring-producer mutex while publishing the mark: an old callback
already pushing finishes before the boundary, while a late callback fails its
generation check afterward. On observing a new epoch, the provider clears the
consumer backlog and rolling window without shrinking their capacity, and
discards any in-flight old pop. A same-call post-transition delta is valid if
replacement-session PCM is already available; otherwise the new-epoch cycle
reports `delta_frames = 0`.

Each lane also carries a monotonic `content_generation`. It advances only on
`Fresh`; `Held` and `Skipped` retain the previous generation and source
position within an epoch. `AnalysisDataBusState::begin()` clears every lane's
generation/source history when the epoch changes. `Analyzer` reconstructs all
stateful synchronous modules at that boundary. Spectrogram instead clears its
display grid/counter/provenance in place, makes the queue observe even an
empty first cycle in the new epoch, and filters every ready slot by current
epoch/head so already-ready or late old work cannot cross the boundary. Its
engine resets ring/band phase state when it ingests the new epoch. Module
reconstruction/configuration may allocate; steady-state bus settlement and
spectrogram ingest do not.

Pitch has no feature gate. It consumes every non-empty chronological delta even
when Oscilloscope and Low-End Coherence are both disabled; empty deltas return
its cached service result without advancing state. Low-End Coherence is the
optional allocation boundary: disabling it drops the L/R histories and FFT
bank, and re-enabling constructs empty state from the current configuration.

Modules continue to report an empty delta as `Held(NoNewAudio)`. The bus owns
the cross-module provider-health policy: after `250 ms` of consecutive empty
provider cycles it normalizes that reason to `ProviderStarve` while preserving
the module's freshness and payload. Any non-empty delta or stream-epoch change
resets the timer, so isolated provider gaps remain `NoNewAudio` and a
discontinuity never inherits starvation time from the previous PCM timeline.

A synchronous fresh result inherits the cycle's `StreamPosition`. The
asynchronous spectrogram overrides it with the exact source position of the
newest current-epoch worker column applied in that cycle. The Spectrogram
lane is a bounded asynchronous settlement exception: an invocation enqueues
chronological `delta` and drains already-ready worker columns, so it settles
the publication for that cycle without promising that newly enqueued worker
work has finished. With non-empty `delta` and no applied column it publishes
`Held(GateNotReady)`. That publish reason is distinct from the diagnostic
`SpectrogramGateState::{WorkerPending, AwaitingWindowOrHop}` classification;
neither diagnostic state is a publish reason or a substitute for the other.

For a fresh publication, lane timing is exactly:

```text
analyzer_handoff_ns
  + sum(ColumnSlot.process_ns for accepted current-epoch columns applied in this call)
```

It is CPU attribution, not cross-thread wall-clock latency; rejected slots are
not charged. The handoff perf trap and worker-health telemetry remain
independently inspectable. On an epoch change, the grid/provenance clear in
place, queue/engine observe the new epoch, and the ready-slot fence rejects
late old results; `ready.rejected_epoch` makes that rejection observable.
The handoff probe is armed only for explicit perf recording, and the causal
telemetry schema is unchanged. Production and tests use the normal process
path plus the generic harness finalizer; there is no spectrogram worker wait or
receive API. The [spectrogram learning guide](../docs/spectrogram_development_learning_guide.md#module-16-circular-grid-snapshot-telemetry)
contains the detailed state, fence, probe, and telemetry accounting.

Staleness is therefore:

```text
current_stream.head_frame - lane.source_head_frame
```

and is meaningful only when `lane.source_epoch == current_stream.epoch`.

HAL/SCK session identity currently includes the default device and native
channel count. A committed restart caused by either changing bumps the epoch
and resets continuity. Same-device nominal-rate detection is deferred: a
direct CoreAudio property query would add new unsafe FFI, and no safe wrapper
dependency has been approved. A rate-only change therefore does not currently
bump the epoch or update `AudioConfig`; `StreamPosition` intentionally carries
no sample rate. SCK continues requesting the existing configured rate.

Most components default to `DropFrame`: `Fresh` draws, whereas `Held`/`Skipped`
are counted by reason and not redrawn. Waveform and Low-End Coherence default
to `HoldLast`, which redraws a supplied held payload only after a valid
current-epoch generation exists. Configurable `Blank` draws the explicit
empty state. Presentation policy does not alter DSP state or publication identity.

### Reading Bus Health

The debug overlay renders the latest coherent five-second window as two compact
rows. A representative first row is:

```text
HAL 5s#2/r1173 | 118.2/120Hz | cb93.8/s×512f | gap22% loss0 back95 0f/0.0ms | late26% w0%/s26% | SCHED
```

- `actual/target Hz` is render cadence. `cb...` is the independent provider
  callback rate and output-frame distribution.
- `gap`, `loss`, and `back95` distinguish no-new-audio render cycles from
  transport loss and queued provider work. Provider accepted/delivered/
  discarded/ring equations must close before the boundary is considered
  coherent.
- `late` is the presentation-interval overrun rate. `w` is critical-path work
  overrun and `s` is scheduling/presentation overrun; asynchronous worker time
  is not charged to `w`.
- The final roster contains only serialized causal failures. `Healthy` is
  explicit, a single failure is named directly, and `Mixed` is used only when
  two or more independent failure causes are active. Expected provider gaps,
  Spectrum gate waits, and Spectrogram worker handoff waits do not by
  themselves produce `Mixed`.

The second row reports each visible module's Fresh/drop rates, immediate reason
counts, named source-age evidence, module conservation identity, and leading
suspect. `src95` is the newest-source-edge age:

```text
current_stream.head_frame - lane.source_head_frame
```

It is not represented/display time. Spectrogram therefore reports worker
source age, apply age, and display debt separately. Spectrum reports
input/pending/due/executed/coalesced/retired transforms; Spectrogram reports
accepted frames, scheduled/processed/dropped hops, ready-slot production and
application; Vectorscope reports nonempty input calls, generations, candidate
points, rejections, and written points. Every contract exports an explicit
residual, and cited runs require all unexplained residuals to be zero.

Telemetry aggregation uses fixed feature arrays, counters, and histograms over
one- and five-second windows. File output is optional and asynchronous through
a bounded channel, so the per-cycle path never performs file I/O.

### Runtime Allocation Profile
-   **Module Buffers**: Core analyzers keep reusable internal buffers (FFT/work/ring/history buffers).
-   **Bus / Result Container**: Lanes and reports are fixed arrays keyed by `FeatureKind`; `AnalysisResults` remains a fixed optional-field compatibility view, not a `HashMap`.
-   **Borrowed vs Owned Outputs**: Waveform, spectrum, vectorscope, and spectrogram grid outputs borrow module-owned storage. Scalar/meter snapshots are copied.
-   **Maximum Provider Delta**: `MAX_STREAM_DELTA_SAMPLES = 16_384` and `MAX_STREAM_DELTA_FRAMES = 8192` bound one interleaved-stereo Analyzer pass. The multiband vectorscope pre-allocates all three interleaved `f32` scratch bands to the sample bound and its clipped flags to the frame bound. This removes backlog-path growth at a persistent-memory cost of exactly `+102,400` bytes (about `100 KiB`) per analyzer.
-   **Spectrogram Facade Scratch**: `spectrogram_ring_capacity(4096, 256)` is `65,536` `f32` values for `RealtimeDefault`, so the queue-sized facade Mid scratch adds `256 KiB`. It reaches `2 MiB` only for a `2048`-frame hop, not for the current default.
-   **Clock / Bus Health**: The fixed FrameClock history and both bus-telemetry windows retain roughly `45 KiB`; their storage does not grow per cycle.
-   **Causal Ledgers**: Provider and module ledgers use fixed atomics, arrays, counters, and histogram buckets. They add bounded resident state but no callback-time allocation, blocking I/O, or per-cycle growth.
-   **Critical Path Focus**: Heavy DSP loops (FFT/filter/reassignment) stay in tight pre-allocated paths.

```mermaid
flowchart TB
    subgraph buffers["Inputs each app cycle"]
        direction LR
        IN["StreamSamples::window<br/>input: overlapping stereo context"]
        DEL["StreamSamples::delta<br/>spectrogram_input: new chronological frames"]
    end

    B["Analyzer process_into"]

    IN --> B
    DEL --> B

    SG["Spectrogram worker ingest<br/>+ ready-column snapshot"]

    subgraph pitch_osc["Pitch to oscilloscope"]
        direction LR
        PD["Always-on Mid Pitch service"]
        OSC["Oscilloscope"]
        PD -->|PitchSyncSnapshot direct handoff| OSC
    end

    subgraph same_input["Independent feature lanes"]
        direction LR
        SP["Spectrum"]
        LD["Loudness"]
        LE["Optional Low-End Coherence<br/>separate L/R bank"]
        VM["Volume"]
        WF["Waveform"]
        SF["Stereo field"]
        MB["Multiband stereo"]
    end

    B --> PD
    B --> OSC
    B --> SP
    B --> LD
    B -. "enabled only" .-> LE
    B --> VM
    B --> WF
    B --> SF
    B --> MB
    B --> SG

    BUS["AnalysisDataBus lanes<br/>payload + freshness + source + timing"]
    AR["Borrowed AnalysisResults<br/>compatibility view"]
    UI["Renderer pop + missing-data policy"]

    PD -. "scalar service metadata" .-> AR
    OSC --> BUS
    SP --> BUS
    LD --> BUS
    LE --> BUS
    VM --> BUS
    WF --> BUS
    SF --> BUS
    MB --> BUS
    SG --> BUS
    BUS --> AR
    BUS --> UI
```

- **Buffers:** the legacy `process` wrapper forwards the same slice as window
  and delta. Production passes the full overlapped **`window`** plus exact
  chronological **`delta`**. Always-on Pitch, optional Low-End Coherence,
  loudness, volume, waveform, both stereo analyzers, and spectrogram ingest delta;
  oscilloscope consumes window + delta; spectrum consumes window while delta
  advances its hop gate.
- **Spectrogram:** `process_with_stream_position_publish()` consumes the delta, attaches source provenance through the worker, drains ready columns, and publishes the borrowed snapshot once.
- **Cross-module data path:** only **Pitch → Oscilloscope** (phase sync). **Spectrum** takes **`process_with_delta_publish(input, spectrogram_input)`** — same two buffers, not another module’s output.
- **Independence:** **Low-End Coherence, spectrum, loudness, volume, stereo,
  multiband** are not fed by spectrum/oscilloscope/etc. outputs. Low-End uses
  the same canonical L/R input, not the Mid Pitch result.
- **Call order in `analyzer.rs`:** ① always-on Pitch service → ② oscilloscope
  → ③ spectrum → ④ loudness → ⑤ Low-End Coherence → ⑥ volume → ⑦ waveform
  → ⑧ stereo field → ⑨ multiband → ⑩ spectrogram. Every user-facing lane settles even
  when disabled or gated; only ①→② is a direct DSP handoff.

### Feature Extraction Overview
Internal signal path **inside** each module (orthogonal to the dispatch order above):

- **Pitch service**: Stereo Mid → HP/LP → decimation → spectral reassignment /
  peaks → harmonic scoring → PLL → polarity-validated rising-crossing snap with
  minimum post-window length + sticky crossing reuse. `FrequencyEstimator`
  owns frequency evidence; `OscilloscopePitchController` owns PLL/phase/
  crossing/polarity state. Same-note (≤200-cent) snaps larger than 0.49 cycles
  retain PLL prediction for that callback.
- **Low-End Coherence** uses two matched L/R reassignment analyses with
  derived complex M/S spectra to select F0. A Hann over the evidence history
  measures harmonic content through 450 Hz. The 200 Hz comparison branch
  supplies EMA correlation and exact-frequency harmonic cancellation risk.
- **Oscilloscope**: Stereo → PLL-aligned zero-crossing → resample cycle → Tukey window → smoothing.
- **Spectrum**: Windowing [5] → mid/side → real FFT [3] → magnitude → smoothing [8].
- **Spectrogram**: Mid → delta ingest → aligned 3-band STFT (`4096/1024/512`) → phase-delta reassignment → soft peaks → Gaussian deposition → merge → display mapping → grid snapshot.
- **Loudness**: K-weighting [1][2] → mean square → sliding windows → LUFS.
- **Volume**: Peak hold → attack/release smoothing [8] → dBFS.
- **Stereo Field**: Mid/side → decimate to budget → ring buffer snapshot.
- **Multi-Band Stereo Field**: Three-band biquads → peak-hold decimation → per-band snapshots.

### Modular DSP Components
The DSP crate includes reusable, well-tested primitives for common signal processing operations:

#### Interpolator ([`dsp/src/utils/interpolator.rs`](src/utils/interpolator.rs))
- **`Interpolator::linear(y0, y1, t)`**: Linear interpolation for resampling
- **`Interpolator::cubic(y0, y1, y2, y3, t)`**: Catmull-Rom spline for smooth curve generation
- **`Interpolator::parabolic_peak(prev, curr, next)`**: Parabolic peak refinement for sub-bin frequency accuracy
- **`Interpolator::resample_linear(input, output_len)`**: Full array resampling
- **Tests**: module tests plus `dsp/tests/utils/interpolation.rs` verify signed and non-affine inputs, cubic curvature, near-flat parabolic peaks, complete resampled output, and caller-owned storage.

#### Window ([`dsp/src/utils/window.rs`](src/utils/window.rs))
- **`Window::create_hann(size)`**: Hann window generation for FFT spectral leakage reduction [5]
- **`Window::apply_tukey(buffer, alpha)`**: Tukey window (cosine-tapered rectangle) for edge tapering
- **`Window::apply_tukey_with_strength(buffer, alpha, strength)`**: same taper width, with `gain = (1 - strength) + strength * tukey` so ends can approximate toward zero instead of landing on it
- **`Window::create_tukey(size, alpha)`**: Pre-generated Tukey window
- **Tests**: module tests plus `dsp/tests/utils/windows.rs` verify Blackman-Harris anchors and an independent numerical derivative, Gaussian width/centering, time ramps, finite differences, and Tukey strength/clamping.

#### Decimator ([`dsp/src/utils/decimator.rs`](src/utils/decimator.rs))
- **`Decimator::process(input, output)`**: Filter each chronological mono sample and emit every Nth sample; counter/filter history persists across calls. Output storage must be sufficient for the selected samples. Disabled mode and factors normalized to one preserve input values.
- **`Decimator::reset()`**: Clear sampling phase and existing filter history while preserving the construction-time sample rate, cutoff, and coefficients.
- **`Decimator::output_rate(input_rate)`**: Report the configured effective sample rate.
- **`dsp_helper::decimation_step(frame_len, point_budget)`**: Compute a minimum-one display step. `peak_hold_decimate` independently treats zero step as unit stride, so an invalid budget cannot stall its window loop.
- **Tests**: module tests and `dsp/tests/utils/preprocessing.rs` compare fixed independently evaluated filtered samples, variable partitions, exact output capacity, passthrough values, and reset-versus-fresh responses across sample rates/cutoffs.

#### Utility contract tests

`dsp/tests/utils_contracts.rs` groups the public contracts under `dsp/tests/utils/`:
amplitude/power units and floors, frequency mappings, ring and peak-hold
selection, filter impulse/frequency responses, signal-generator continuity,
windowing, interpolation, note names, stereo weighting, harmonic evidence,
polarity, PLL phase, and reassigned spectral peaks. Private math/transport
contracts are tested in `dsp/src/utils/contract_tests.rs` and adjacent module
test sections, including exact complex projection, scorer magnitude adapters,
the 3x3 solver, and true-peak reset/finalization. Boundary fixtures also cover
unsaturated polarity scores, strict PLL relock completion, the exact stereo
energy floor, harmonic peak competition and full storage, zero-score scorer
confidence, three-bin spectral maxima, oversized-frame prefix semantics, and
the finite 28-frame true-peak tail. Mutation results and residual numerical
cases are recorded in [the survivor follow-up](../audits/utils-mutation-survivors.md).

Exact ties are deterministic: note snapping chooses the higher note, equal
fundamental scores keep the lower frequency, and harmonic matches with equal
magnitude and cents error keep the first input peak. Scratch-capacity tests
pin the complete 12-peak direct/pair hypothesis bound and the alternating-bin
maximum for strict spectral peaks, protecting their construction-time budgets.
Private display-cycle decision tests include exact amplitude floors and f64
rounding cases where sum and mean support disagree; both checks are retained.
Mutation policy and reviewed exclusions are documented in
[the policy audit](../audits/utils-mutation-policy.md).

`NoteQuantizer` includes the lowest MIDI table note when snapping. Nonfinite
frequencies return no note (`0.0` for snapping and `"---"` for names); finite
frequencies above the table clamp to its highest entry when snapping. These
guards add no allocation to the snapping path. Note-name formatting retains
its existing returned `String` allocation.

---

## 3. Pitch Detection & Phase Sync

For the current algorithms, signal/coordinate domains, state ownership, reset
matrix, effective versus dormant tunables, failure boundaries, and an
investigation workflow, see the
[`Oscilloscope Pitch-Sync Development Learning Guide`](../docs/oscilloscope_pitch_sync_development_learning_guide.md).

### Complete pitch-to-oscilloscope flow

`Analyzer::process_into` has two app-cycle inputs:

- `input` is the full overlapping interleaved-stereo analysis window;
- `spectrogram_input` is the newly arrived chronological delta.

Pitch consumes `spectrogram_input` itself. Each complete delta frame crosses the
stateful filters and FFT ingest once, including catch-up deltas larger than the
rolling window. `input` remains the raw source for oscilloscope extraction.
An empty delta performs no pitch DSP and returns the last pitch snapshot, when
one exists, with the one-shot `cycle_start` edge cleared.
The evidence-to-frequency transition is explicit below; phase advance,
crossing/polarity handling, Analyzer handoff, and oscilloscope rendering remain
the existing flow.

```mermaid
flowchart TB
    W["input<br/>full overlapping stereo window"]
    D["spectrogram_input<br/>chronological delta"]

    subgraph pitch["always-on PitchDetector facade"]
        NEW{"Complete delta<br/>frames present?"}
        CACHED["Return cached snapshot<br/>cycle_start = false<br/>no state mutation"]
        PM["Each new L/R frame → Mid<br/>(L + R) / 2"]
        PF["Stateful 10 Hz HP → 500 Hz LP<br/>each frame exactly once"]
        HISTORY["Append bounded filtered-Mid history<br/>advance local end-exclusive frame cursor"]
        FFT["Optional decimation<br/>batch-append bounded 4096-sample FFT history"]
        REASSIGN["Spectral reassignment<br/>up to 12 source peaks"]
        CANDIDATES["Attributed replay only<br/>fixed candidate evidence set<br/>no winner or DSP feedback"]
        SCORE["FundamentalScorer<br/>peak / m candidates; default m = 1<br/>inverse-harmonic magnitude sum<br/>h1/h2 gate − linear-Hz continuity penalty"]
        LOW_TDE["Selected ≤60 Hz and confidence ≤0.55 only:<br/>two polarity-validated filtered-Mid rises;<br/>replace only when ≥100 cents apart"]
        EVIDENCE{"Typed F0 evidence"}
        HISTORY_SIGNAL{"For no-peaks / rejected:<br/>retained filtered history has signal?"}
        PRESENT["Present(F0)<br/>authoritative measurement"]
        HOLD["Warm-up or active missing evidence<br/>hold frequency; reset absence-frame counter<br/>preserve an already armed re-lock"]
        ABSENCE["Qualified signal absence<br/>credit min(delta, retained history)<br/>in source frames"]
        POLICY["Pitch transfer policy fixed at construction<br/>threshold = 0 → fixed P2A re-lock alpha<br/>app default α = 1 (direct)<br/>threshold &gt; 0 → configured"]
        UPDATE["PLL::commit_pitch_frequency(F0, policy)"]
        MODE["Initialize / Normal / causal Re-lock<br/>re-lock requires prior positive absence credit"]
        ADVANCE["PLL::advance_phase(actual delta frames)"]
        SIGNAL{"Retained filtered history<br/>has signal?"}
        SCAN["Search last ≈2T of filtered Mid<br/>resolve prior absolute crossing frame first<br/>then scan newest rising crossings"]
        POLARITY["Validate ≈T/2 after crossing<br/>positive occupancy + mean + peak"]
        ACCEPT{"Crossing accepted?"}
        SNAP["PLL::set_phase()<br/>crossing → phase at current source end"]
        PREDICT["Keep predicted PLL phase"]
        PRESULT["PitchResult<br/>PLL frequency<br/>latest measurement confidence<br/>phase at source end<br/>cycle_start"]
        SNAPSHOT["PitchSyncSnapshot<br/>measurement + PLL owner<br/>unverified raw/display lock<br/>detector source end"]
    end

    D --> NEW
    NEW -- no --> CACHED
    NEW -- yes --> PM --> PF --> HISTORY --> FFT --> REASSIGN --> SCORE --> LOW_TDE --> EVIDENCE
    REASSIGN -. offline diagnostics .-> CANDIDATES
    EVIDENCE -- Present --> PRESENT --> UPDATE --> MODE --> ADVANCE
    EVIDENCE -- Warm-up --> HOLD --> ADVANCE
    EVIDENCE -- No peaks / rejected --> HISTORY_SIGNAL
    HISTORY_SIGNAL -- yes --> HOLD
    HISTORY_SIGNAL -- no --> ABSENCE --> ADVANCE
    POLICY -. fixed for detector lifetime .-> UPDATE
    ABSENCE -. may arm the next Present .-> UPDATE
    ADVANCE --> SIGNAL
    HISTORY -. filtered history .-> SIGNAL
    SIGNAL -- no --> PREDICT
    SIGNAL -- yes --> SCAN --> POLARITY --> ACCEPT
    ACCEPT -- yes --> SNAP --> PRESULT --> SNAPSHOT
    ACCEPT -- no --> PREDICT --> PRESULT

    subgraph handoff["Analyzer / data-bus handoff"]
        LABEL["Out-of-band AnalysisResults metadata<br/>optional frequency label"]
        DIRECT["Same Option&lt;PitchSyncSnapshot&gt;<br/>passed to oscilloscope"]
    end

    PRESULT --> LABEL
    SNAPSHOT --> DIRECT
    CACHED --> LABEL
    CACHED --> DIRECT

    subgraph osc["OscilloscopeAnalyzer::process"]
        OMS["Same full window L/R →<br/>unfiltered weighted Mid/Side"]
        VALID{"PitchSyncSnapshot present<br/>and period usable?"}
        ANCHOR["T = sample rate / PLL frequency<br/>window-end phase → declared<br/>sub-sample crossing position"]
        CROP["P5A baseline crop → guarded<br/>raw-Mid Template crop;<br/>then round bounds to integer samples"]
        FULL["Use full rolling window"]
        RESAMPLE["Linear resample<br/>2048 points per channel"]
        TUKEY["Tukey edge taper"]
        EMA["Frame-to-frame EMA"]
        WAVE["Borrowed interleaved<br/>Mid/Side waveform"]
    end

    W --> OMS --> VALID
    DIRECT --> VALID
    VALID -- yes --> ANCHOR --> CROP --> RESAMPLE
    VALID -- no --> FULL --> RESAMPLE
    RESAMPLE --> TUKEY --> EMA --> WAVE

    subgraph diagnostics["Opt-in observation only"]
        EVENTS["Typed branch facts<br/>F0 evidence / PLL hold, absence, mode+wrap<br/>polarity snap / osc route"]
        TIMES["Pitch and oscilloscope<br/>dispatch elapsed ns"]
        SIDECAR["observations.json<br/>writer v5; reader v1/v3/v4/v5<br/>exact capture binding"]
        ATTR["Attributed replay API only<br/>fixed 12-candidate scorer trace<br/>not serialized"]
        EVENTS --> SIDECAR
        TIMES --> SIDECAR
    end

    EVIDENCE -.-> EVENTS
    SCORE -.-> ATTR
    HOLD -.-> EVENTS
    ABSENCE -.-> EVENTS
    MODE -.-> EVENTS
    ADVANCE -.-> EVENTS
    SNAP -.-> EVENTS
    PREDICT -.-> EVENTS
    CACHED -.-> EVENTS
    CROP -.-> EVENTS
    FULL -.-> EVENTS

    DOMAIN["Signal-domain boundary<br/>phase is observed on filtered Mid;<br/>display is extracted from unfiltered Mid/Side"]
    HISTORY -.-> DOMAIN
    DOMAIN -.-> OMS

    classDef boundary fill:#fff3cd,stroke:#9a6700,color:#222;
    class DOMAIN boundary;
```

P6A wraps the legacy result in a same-cycle `PitchSyncSnapshot` before the
oscilloscope handoff. It identifies the detector-local source end, current or
missing F0 measurement, PLL phase owner, and explicitly unverified raw-display
anchor/cycle-lock state. The oscilloscope always consumes the legacy displayed
frequency/phase for P5A geometry; at cold startup or a detector source-cursor
reset, it also requires two compatible `Current` measurements before enabling
the P5B raw-Mid `Template` correction. That gate leaves the P5A crop, display
scale, and `Unverified` lock claim intact. The P5A anchor-to-render adapter remains geometry-only: it carries the
unrounded window-relative crossing and period into a source crop before the
existing rounding boundary without modifying the pitch phase. The current P5B
route may replace that crop with a guarded raw-Mid `Template` interval. It only
does so when the baseline and replacement are complete/coherent and the
replacement is template-aligned within 0.125 cycles and independently
positive-first; otherwise it retains the P5A `Latest` or `Previous` interval.
F0, PLL state, the pitch polarity scorer, Side, and the raw candidate fit remain
separate. The replay shadow runs the chosen crop through the production linear
resampling, Tukey, and EMA formula and requires an exact final-buffer hash
match. This proves runtime/model equivalence, not that the selected phase is
musically or temporally correct.

`FundamentalScorer` remains the F0 selector. A selected spectral value at or
below 60 Hz with confidence at or below 0.55 has one bounded corroboration
route: two consecutive filtered-Mid rises must each pass the existing
following-positive-half gate, and their interpolated period may replace the
spectral frequency only when it differs by at least 100 cents. The spectral
confidence is retained. This uses the existing history and scalar locals only;
it does not run for rejected evidence, change PLL or crossing policy, allocate,
or transfer filtered-Mid evidence into the raw-display domain. Attributed
replay marks this intentional replacement separately from the scorer winner.

For the raw-Mid P5B template candidate, a negative nearest-rising phase shift
also permits one equivalent next-rising attempt one period forward. The attempt
is accepted only if it passes the unchanged in-window, distinct-crop,
coherence, residual, and canonical-positive-first gates. This avoids rejecting
an otherwise valid canonical cycle solely because the mathematically nearest
rising zero lies before the rolling-window boundary.

### Analyzer-boundary diagnostics

The app has an optional, diagnostics-only capture at every production Analyzer
call, including hidden keepalive cycles. Visibility restore requests an
immediate repaint but does not run a separate catch-up burst. Capture is
disabled unless `PEAKTRACE_PITCH_CAPTURE_DIR` is set and does not alter pitch,
PLL, phase, or oscilloscope decisions. A separate attributed replay API exposes
the kept scorer's already-computed candidate evidence in a fixed-size value for
offline analysis. It does not change the ordinary observed API or observation
sidecar and is not used by the live capture writer.

An enabled capture records:

- the first available contiguous interleaved-stereo Analyzer window once, then
  each exact delta;
- the first accepted boundary's provider `stream_epoch`, which fixes the capture
  to one PCM timeline;
- callback order, cadence, window hashes, exact delta offsets/lengths/samples,
  and a local end-exclusive frame count since capture start;
- the effective `AudioConfig`, enabled features, backend, optional build ID and
  external expected-F0 annotation;
- delivered pitch bits plus oscilloscope length/hash after each Analyzer call;
- one fixed-size typed observation per completed callback: F0 present/missing
  reason, ingested delta-frame count, PLL measurement update or
  missing-evidence hold / signal-absence credit, phase advance/wrap, polarity
  attempt/snap outcome, and oscilloscope extraction/fallback outcome;
- separate coarse elapsed times around pitch dispatch and oscilloscope dispatch.

The recorder reserves its bounded PCM and metadata storage before processing
(64 MiB and 600 callbacks by default). Its boundary methods copy the delta and
hash the full Analyzer window and delivered oscilloscope output; they do not
grow capacity or write files. A later boundary from a different epoch stops
before copying that boundary with
`PitchCaptureStopReason::StreamDiscontinuity`, so replay never joins unrelated
PCM timelines. When capture stops—at a bound, configuration change, stream
discontinuity, or invalid boundary—the app creates a writer thread from the UI
update, and that worker writes `manifest.json` and `samples.f32le`. Thread
creation and worker contention are enabled-capture costs, and an incomplete
capture is written synchronously during shutdown. The diagnostics knobs are
environment only—never app settings or DSP scoring parameters:

```text
PEAKTRACE_PITCH_CAPTURE_DIR           required activation/output directory
PEAKTRACE_PITCH_CAPTURE_MAX_CALLBACKS default 600
PEAKTRACE_PITCH_CAPTURE_MAX_BYTES     default 67108864
PEAKTRACE_PITCH_CAPTURE_EXPECTED_F0_HZ optional external annotation
PEAKTRACE_PITCH_CAPTURE_BUILD_ID      optional source/patch identity
```

Capture-disabled processing continues through `Analyzer::process_into` and
performs no diagnostics clock reads, event storage, or file work. Only a
boundary accepted by the recorder uses `Analyzer::process_into_observed`; this
calls the same DSP implementation and copies decisions already made into a
passive observation.
The standard and observed paths are required to produce bit-identical pitch and
oscilloscope output.

The PCM plus `manifest.json` writer uses capture schema v3. A non-empty v2/v3
capture must store `session.stream_epoch`; the loader rejects a recorded v2/v3
capture without it. The loader retains schema-v1/v2 replay compatibility: v1
has no recorded epoch, and v1/v2 retain their historical zero-padded window
reconstruction to preserve window hashes. Legacy captures cannot be re-emitted
by the current schema-v3 writer. Typed rows are
stored in the separately versioned, optional
`observations.json`, bound to the exact manifest bytes, PCM float bits, and
frame count. The current writer emits observation-sidecar schema v5. That
sidecar reader accepts legacy v1, prior v3/v4, and current v5, and explicitly
rejects the incompatible experimental sidecar v2. Schema v4 adds the
oscilloscope `Template` route; v5 adds the one-cycle `AcquiringPhaseLock`
route. Its row count is capped at 10,000 and its encoded
size at 32 MiB. Base `PitchCapture::load` deliberately ignores this file;
callers must explicitly request optional or required observation loading.
PCM and manifest are flushed first, so a missing, corrupt, or unwritable
sidecar cannot prevent that base capture from loading and replaying.

Offline replay restores the captured initial contiguous window, then appends
each exact delta and drops the oldest values only when the result exceeds that
frame's recorded window length; it verifies every stored window hash before
calling a fresh `Analyzer`. Its presentation oracle uses only the
delivered Mid waveform: a Tukey-aware one-cycle fit reports signed phase,
explained energy, and a continuous polarity margin. Only coherent one-cycle
snapshots enter phase/polarity aggregates; multi-cycle buffers with no one-cycle
component are invalid evidence, while mathematically valid noise or
transient-like buffers are reported separately as low coherence.
Signed half sums integrate the delivered tapered halves, while half means
estimate directional bias after undoing the known taper where stable, so they
remain separate evidence. Side contributes an energy statistic only and cannot
affect the phase/polarity verdict.

Exact v3 and v4 replay compare every deterministic observation field. Legacy
v1 replay compares a projection that
normalizes the PLL frequency action because v1 cannot express the later
missing-evidence versus signal-absence distinction. In all exact cases, replay
requires production pitch bits and oscilloscope length/hash to match the
capture; the projection applies only to the legacy diagnostic row.

Capture manifest schema v2 is a fixed-config, single-stream-epoch session. A
configuration or epoch change stops the recorder before the changed callback
and marks the capture truncated (`ConfigChanged` or `StreamDiscontinuity`);
start a new capture rather than silently replaying mixed settings or PCM
timelines.

This output-only oracle classifies one snapshot; coherence does not prove
temporal lock. It also cannot prove the real F0, physical source anchor,
untapered seam, or current-hop correctness behind EMA. The typed sidecar exposes
which existing branch ran, but it is not an independent truth label and cannot
establish that the selected F0 or crossing was correct. Its two elapsed fields
measure pitch and oscilloscope dispatch separately; replay also reports the
whole Analyzer call. Neither includes capture hashing/copying, writer startup,
or rendering. Generated signals test codec/replay/oracle and exact-equivalence
mechanics only; real captures and live observation remain the product and
enabled-overhead gate.

### Stage behavior and ownership

1. **Chronological ingest:** Pitch starts with empty state and converts each
   complete frame of the authoritative delta to Mid. Stateful 10 Hz high-pass
   and 500 Hz low-pass filters see each frame exactly once. A local `u64`
   end-exclusive source cursor advances by the full delta length without
   clamping to retained history.
2. **Bounded histories:** Filtered Mid retains at most
   `AudioConfig::pitch_window_size` original-rate frames. Optional decimation
   feeds a fixed 4096-sample FFT history. Both histories evict in batches; no
   per-sample full-vector rotation or hot-path capacity growth remains.
3. **F0 evidence:** Spectral reassignment returns up to 12 peaks in the configured
   20–500 Hz range. `FundamentalScorer` generates `peak / m` candidates, but the
   default `max_subharmonic` is `1`, so the default path evaluates direct peaks
   only. It uses the raw inverse-harmonic magnitude sum, rejects a candidate when
   its first harmonic is below 30% of its second, subtracts a linear-Hz
   continuity penalty relative to PLL frequency, and returns one measurement.
   The opt-in attributed replay path also derives a fixed set of at most 24
   direct-peak and distinct-H2+H3 hypotheses. Each entry records origin,
   contributing peak/harmonic masks, normalized support sum and mean, and fit
   error. It declares no winner and never feeds the production scorer or PLL.
4. **Typed evidence, PLL frequency, and elapsed phase:** `Present(F0)` is always
   authoritative and commits a measurement, even if the retained-history signal
   gate is false. Warm-up is missing evidence. No reassigned peaks and rejected
   fundamentals are missing evidence while retained filtered history still has
   signal; they become signal absence only when that retained history has no
   signal. Missing evidence holds frequency and resets the current absence-frame
   counter without consuming an already armed re-lock. Signal absence
   holds frequency and credits source frames, limited per callback to
   `min(delta_frames, retained_history_frames)` because an oversized delta can
   prove absence only in its retained tail. Phase then advances by the full
   actual delta frame count in every case.
5. **Crossing and polarity:** When retained filtered history has signal, pitch
   searches roughly the last two PLL periods. It first maps the previously
   accepted absolute source frame into the current history, then scans newest to
   oldest for a rising crossing. Only the approximately positive half-cycle after
   the crossing is validated; a complete positive/negative cycle is not proved.
6. **Phase mutation:** An accepted crossing sets PLL phase directly and sets
   `cycle_start = true`. `cycle_start` can therefore mean either natural PLL wrap
   or an applied crossing snap.
7. **Handoff:** Every non-empty delta produces `Some(PitchResult)`, including FFT
   warm-up and missing measurements. Empty delta returns the cached result, when
   available, without running measurement/PLL/polarity and with `cycle_start`
   cleared. `PitchSyncSnapshot` carries that result to the oscilloscope together
   with detector-local source end, current/missing measurement state, PLL phase
   ownership, and explicit `Unverified` raw-display/cycle-lock states; it still
   exports no verified absolute raw-display anchor or committed cycle.
8. **Rendering:** Analyzer stores the optional PLL frequency in the same-cycle
   out-of-band `AnalysisResults` metadata and passes the same full
   `PitchSyncSnapshot` directly to the oscilloscope. The oscilloscope reconstructs a
   crossing relative to its current raw window, rounds extraction indices to
   integer samples, resamples Mid and Side, applies a Tukey taper, then blends
   with the previous output using EMA.

Pitch state is rebuilt as a new local epoch when sample rate or
`pitch_window_size` changes; unrelated `AudioConfig` changes preserve it. A
provider `StreamPosition.epoch` transition reconstructs Pitch and the other
stateful synchronous analyzers before processing the new chronology. Pitch has
no feature gate or re-enable transition: it ingests all chronological deltas.

### Important inference boundaries

- **Two coordinate layers:** pitch owns correct delta chronology and a
  detector-local frame cursor. `PitchSyncSnapshot` carries that end-exclusive
  cursor, while the data bus exports provider lane source head/epoch. Neither
  proves an absolute raw-display crossing or committed-cycle validity.
- **Two signal domains:** the crossing is measured on filtered Mid; the rendered
  cycle is unfiltered weighted Mid/Side. No filter-delay or signal-domain mapping
  crosses the module boundary.
- **Explicitly unverified lock:** `Some(PitchSyncSnapshot)` makes the raw-display
  anchor and display-cycle lock `Unverified`. The oscilloscope keeps P5A
  extraction during cold acquisition and only enables P5B `Template` after two
  compatible current measurements; this is an admission gate, not a raw-cycle
  lock or a phase correction.
- **Static Pitch transfer policy:** the policy is selected once when
  `PitchDetector` is constructed. A zero `pll_silence_threshold` uses the
  pre-existing fixed re-lock alpha; the app defaults to
  `pll_relock_factor = 1.0`, so every valid measurement is transferred directly
  and bit-equivalently to the kept path. A positive threshold uses the
  configured normal/re-lock factors. This is an explicit compatibility policy,
  not a smoothing-tuning change.
- **Causal re-lock:** a zero threshold means no grace period, but a positive
  source-frame absence credit is still required to arm re-lock. A valid
  measurement reports re-lock only after such evidence; initialization remains
  initialization, and an active missing estimate cannot arm re-lock.
- **Internal crossing identity:** sticky crossing reuse now follows the same
  local absolute audio frame while it remains in retained history. That identity
  is not yet part of `PitchResult`.
- **Callback cadence remains policy cadence:** filtering, decimation, histories,
  and cursor are partition-invariant. F0/PLL/polarity decisions still run once
  per non-empty Analyzer callback; no fixed-hop controller is implied.
- **Partial polarity evidence:** the positive half-cycle check does not validate
  the negative lobe, following boundary, period consistency, or waveform
  asymmetry.
- **Rendered precision:** detector crossing interpolation is fractional, but the
  consumer rounds crop bounds to integer indices. Rendered alignment is not
  sub-sample exact.
- **Broadband limitation:** Side is not part of oscilloscope Pitch tracking,
  and unrelated non-harmonic content cannot be stationary at the bass period
  even when the bass anchor is correct. The separate Low-End analyzer may
  report a Side-dominant frequency, but never routes it into this phase owner.
- **Reset/relock attribution:** the production `PitchResult` still conflates
  natural wrap and crossing snap and has no lock-validity state. Opt-in
  diagnostics distinguish F0 missing reason, missing-evidence hold, credited
  signal absence, PLL initialize/normal/relock update, legacy wrap, polarity
  snap, and consumer fallback, but these events do not feed back into DSP.
- **Candidate evidence is not selection:** the attributed replay candidate set
  exposes per-frame alternatives and ambiguity only. It does not claim the kept
  frequency is ground truth and does not implement the future P4
  replacement/continuity owner.

### Complexity, allocations, and constraints

- Pitch filtering is `O(D)` for `D` newly arrived frames; empty delta is `O(1)`
  and performs no pitch DSP.
- Original-rate history eviction is one bounded `O(H)` copy. Decimated history
  shifts at most once per fixed ingest chunk, replacing the former per-sample
  `O(D * Nfft)` rotation.
- After the 4096-sample warm-up, spectral reassignment and FFT run once per
  callback containing at least one complete stereo frame. Magnitude, local-
  maximum, and reassigned-peak storage is allocated at construction and reused;
  the production scorer uses a fixed inline candidate array.
- The opt-in candidate extractor is bounded by
  `O(12² + 24 × 12 × 8)`, uses fixed arrays, and adds no allocation, lock,
  clock read, serialization, or live writer call. Normal production does not
  invoke it.
- Typed evidence mapping and absence accounting are `O(1)` and reuse the
  existing retained-history signal scan. They add no scan, allocation, lock, or
  clock read to normal DSP processing.
- Crossing candidates are drawn from approximately two current PLL periods
  within the filtered window. Each rejected candidate can add a half-period
  polarity-window scan.
- Oscilloscope Mid/Side scratch and its two output-sized resample buffers are
  reused, so the production resample path does not allocate per display frame.
- The path is single-threaded at analyzer dispatch and does not take an explicit
  lock in these modules.
- Pitch histories, FFT/peak scratch, and fixed 512-frame ingest scratch are
  allocated at construction and do not grow in the production hot path. The
  public owned peak API and a non-default scorer configured above the production
  12-candidate bound retain heap-backed compatibility paths. Diagnostics
  pre-reserve one fixed observation row per bounded capture callback. Normal
  processing does not allocate or read a clock for observations; sidecar
  serialization and its temporary owned copy occur only on the writer thread
  after capture.

### Modular Components

#### PLL ([`dsp/src/utils/pll.rs`](src/utils/pll.rs))
- **`Pll::new(initial_freq, smooth_factor, relock_factor, absence_threshold_frames)`**: Create a PLL whose absence threshold is measured in source frames
- **`Pll::update_freq(measured_freq)`**: Use the general configured smoothing/re-lock policy
- **Pitch integration**: `PitchDetector` uses crate-private `commit_pitch_frequency` with a transfer policy fixed at construction
- **`Pll::advance_phase(sample_count, sample_rate)`**: Advance the full delta in f64 and report whether the final modulo phase is below its old phase. This compatibility flag is not an elapsed-cycle counter and can be false after multiple complete cycles.
- **`Pll::record_absence(elapsed_frames)`**: Credit caller-classified signal-absence source frames; `record_silence()` remains a one-frame compatibility wrapper
- **`Pll::set_phase(phase)`**: Overwrite phase after an accepted filtered-Mid crossing
- **Tests**: 15 tests covering initialization, configured/fixed transfer, causal re-lock, source-frame accounting, saturation, phase, and clamping

#### FundamentalScorer ([`dsp/src/utils/fundamental_scorer.rs`](src/utils/fundamental_scorer.rs))
- **`FundamentalScorer::score_fundamental(peaks, spectrum, ...)`**: Score and select best F0
- **`harmonic_score(f0, spectrum, bin_resolution)`**: Weighted harmonic magnitude sum
- **H1/H2 gate**: Reject a candidate when its fundamental-bin magnitude is less than 30% of its second-harmonic-bin magnitude
- **Default candidate scope**: `max_subharmonic = 1`, so only direct-peak candidates are generated
- **Attributed replay**: A crate-private call shares the exact production scoring implementation and copies candidate frequency, the exact H1/H2 rejection branch, raw score, continuity penalty, final score, threshold result, and winner into a fixed 12-candidate trace. The trace value is passive, allocation-free, and not persisted.
- **Tests**: 12 tests covering empty inputs, single peaks, averaging, H1/H2 rejection branches, terminal outcomes, continuity ranking, result-bit identity, the production candidate bound, and bounded attribution

#### HarmonicCandidateExtractor ([`dsp/src/utils/harmonic_candidates.rs`](src/utils/harmonic_candidates.rs))
- **Scope**: Hidden attributed replay only; production F0 remains `FundamentalScorer`
- **Contract**: Up to 12 reassigned peaks produce at most 24 recorded direct-H1 and explicit distinct-H2+H3 candidates, deduplicated with cents tolerances
- **Evidence**: Frequency, origin flags, distinct peak/harmonic masks, H1/H2/H3 indices, gain-invariant normalized support sum and mean, and mean cents error
- **Ownership**: No threshold, winner, previous F0, continuity, PLL, phase, polarity, or renderer input
- **Tests**: 6 tests covering anti-halving, missing-F0 mechanics, origin merging, gain invariance, distinct masks, and fixed-capacity reporting

#### PolarityScorer ([`dsp/src/utils/polarity_scorer.rs`](src/utils/polarity_scorer.rs))
- **`PolarityScorer::evaluate_half_cycle(win, min_linear)`**: Score sustained positive polarity in `win` (samples **after** a candidate rising crossing).
- **Pitch integration**: `pitch.rs` passes a window of length ≈ **period/2** (half-cycle, at least 2 samples), requires `win.len() >= ceil(0.875 * look)`, and maps `last_polarity_cross_frame` into retained history before reverse-scan fallback.
- Thresholds (`pos_ratio_min`, `mean_pos_factor`, `peak_factor`, `eps_scale` in `PolarityScorerConfig`) are scaled from the window’s absolute mean, so the gate behaves across levels.
- One window pass accumulates signed sum, absolute sum, and signed peak in
  sample order. A second pass counts samples strictly above the resulting
  epsilon. Both passes use the borrowed window and allocate no storage.
- **Diagnostics**: `PITCH_POLARITY` debug logs report source (`sticky` vs `scan`), index, `win/ look`, metrics (`pos_ratio`, `mean`, `eps`, `peak`), and first reject reason (`short_window`, `pos_ratio`, `mean`, `peak`, etc.).
- Rejects spurious crossings from wavefolding/distortion on hot bass signals.
- **Tests**: 9 comprehensive tests (clean/noisy windows, edge cases, thresholds)

## 3.1 Low-End Coherence

Low-End Coherence is a user-toggleable stereo analysis lane implemented in
[`dsp/src/modules/low_end_coherence.rs`](src/modules/low_end_coherence.rs). It
does not reuse `PitchDetector` as a stateful four-channel object. Instead, the
allocation-free [`StereoMatrix`](src/utils/stereo_matrix.rs) frame view owns the
canonical equations, and the module owns a separate stereo evidence bank:

For the complete step-by-step processing path, equations, validity routing,
reset matrix, and worked signal examples, see the
[`Low-End Coherence Development Learning Guide`](../docs/low_end_coherence_development_learning_guide.md).

```text
L/R chronological delta
  ├─ shared PitchBandFilter HP→LP topology on L and R
  │    ├─ reassignment frame for L: Xh_L, Xd_L
  │    ├─ reassignment frame for R: Xh_R, Xd_R
  │    ├─ derive Xh/Xd Mid and Side exactly by sum/difference
  │    ├─ fused magnitude ranking → frequency-only LowEndFundamentalSnapshot
  │    └─ Hann over 2–4 whole F0 cycles → root support and harmonic share
  └─ matched 200 Hz low-pass on L and R
       ├─ 300 ms EMA correlation → mono compatibility
       └─ exact-frequency projections → harmonic cancellation risk
```

### Frequency evidence and provenance

The two matched L/R FFT paths are sufficient because linear filtering,
windowing, and FFT all commute with the Mid/Side matrix:

```text
Xh_M = (Xh_L + Xh_R) / 2      Xd_M = (Xd_L + Xd_R) / 2
Xh_S = (Xh_L - Xh_R) / 2      Xd_S = (Xd_L - Xd_R) / 2
```

`PitchBandFilter` is the single coefficient/order owner for the Mid Pitch path
and both Low-End channel paths. Each channel has independent state, but a later
Pitch-band topology change cannot silently diverge between the services.

Candidate ranking uses the private weighted detection view
`sqrt(|Xh_M|² + 0.5 |Xh_S|²)`. That is deliberately Mid-primary and is not a
claim of literal stereo energy. Local maxima may be ranked on this
magnitude-only array, but their reassigned Hz is always computed from the
winning genuine Mid or Side `(Xh, Xd)` pair. Mid wins equal-power provenance;
Side is selected when its half-weighted power exceeds Mid power. The reused
`FundamentalScorer` has a Low-End-owned previous-frequency anchor and cannot
read the oscilloscope PLL.

`LowEndFundamentalSnapshot` reports optional Hz, confidence,
`Current | Warmup | Missing`, `Mid | Side` provenance, detector-local
end-exclusive source frame, and provider epoch. It is frequency-only: it owns
no phase accumulator, crossing, polarity, raw-display anchor, or crop authority.

### Metrics and validity

`LowEndCoherenceSnapshot` carries each scalar as `LowEndMetric { value,
validity }`. Harmonic Share includes the highest admitted harmonic and five
fixed positions for contributions from H2 through H6. A finite zero with
`Current` validity is a measurement. When F0 goes missing, the renderer shows
the unavailable Harmonic Share as a dimmed zero with five empty slots and can
keep the previous cancellation value dimmed for one second.

- **Mono compatibility** maps `r` to `100 × (r + 1) / 2`. The 300 ms EMA of
  low-passed `L²`, `R²`, and `LR` supplies `r = LR / sqrt(L²R²)`, clamped to
  `[-1, 1]`.
- **Cancellation risk** uses two F0 cycles of the comparison history. For each
  usable harmonic through 200 Hz, it computes
  `2 A_L A_R (1-cos Δφ) / (A_L+A_R)²` and averages with `A_L A_R` weights.
  A 1.0-versus-0.5 anti-phase pair yields `8/9`.
- **Harmonic Share** is `100 × PH / (P_1 + PH)`, where `PH` sums H2 through
  Hk. The analyzer applies a Hann to up to four whole cycles of the evidence
  history. It divides each admitted `|M_h|² + 0.5|S_h|²` by the evidence
  filters' power gain. Harmonic centers through H6, at or below 450 Hz and
  below Nyquist, contribute to the share. Each bar gets `100 × P_h / (P_1 + PH)`
  percentage points. The analyzer publishes zero for excluded harmonics.
  Natural overtones and coincident notes both contribute.

Projection metrics require a current Low-End F0 and enough retained samples for
two cycles. Harmonic Share reports `NoHarmonicsInBand` if H2 is excluded and
`InsufficientHistory` if the evidence history cannot fit two cycles. It
reports `WeakFundamental` when F0 carries less than 5% of the total filtered
Mid-primary power in that same window. Correlation needs 64 low-band frames
and usable energy in both channels.

### Lifecycle, allocation, and cost

`Analyzer` stores this analyzer as `Option<LowEndCoherenceAnalyzer>`. The value
is absent when the module is disabled, so disabled processing performs no L/R
filtering, history write, FFT, projection, or Low-End publish. Enabling creates
empty state; disabling drops it; sample-rate, pitch-window, and provider-epoch
transitions reconstruct it. Empty deltas hold its last snapshot without
advancing source coordinates or state.

All histories, complex spectra, magnitude arrays, peak lists, and FFT scratch
are sized at construction and retain their addresses/capacities in
steady-state tests. For `D` new frames and FFT length `F`, ingest is `O(D)`,
each post-warm-up publish runs four `O(F log F)` FFT executions (window and
derivative for L and R). Cancellation projects each comparison channel at up
to six exact frequencies. Harmonic Share reads the existing evidence tail once,
updates fixed-stack Mid/Side Goertzel states at up to six frequencies, and
accumulates window energy for the root gate. It derives the five contributions
from those powers after projection. Both
projection costs scale linearly with their window lengths. Production uses
`PitchConfig::default()` with decimation disabled; the Low-End bank currently
operates at source rate and does not expose non-default Pitch configuration as
a runtime contract. Native performance artifacts can separate
`dsp.pitch.service_total` from `dsp.low_end_coherence.process_total`; Pitch is
also exposed as `FrameReport::pitch_service_process_ns`, while the Low-End cost
belongs to its ordinary feature-lane report.


## 4. Oscilloscope Visualization

### Data Flow
- **Input**: Full interleaved-stereo rolling window plus `Option<PitchSyncSnapshot>`.
- **Process**:
    1. **Stereo Matrix**: Convert raw L/R to weighted Mid/Side.
    2. **Scalar sync reconstruction**: If pitch is present, derive period from PLL
       frequency and reconstruct the latest phase-zero position from phase at the
       window end.
    3. **Integer cycle extraction**: With normalized phase, the current formula's
       “latest” branch cannot be reached; choose the previous completed period
       when it fits, otherwise use a bounded buffer-start slice. Without pitch,
       use the full rolling window.
    4. **Resampling**: Linearly resample each channel to 2048 points.
    5. **Windowing and smoothing**: Apply the Tukey edge taper and frame-to-frame
       EMA.
- **Output**: borrowed interleaved Mid/Side display slice.

### Technical Details
- **Implementation**: `dsp/src/modules/oscilloscope.rs`.
- **State:** the oscilloscope owns the previous smoothed display buffer plus
  reusable Mid/Side conversion and resample scratch. It also owns a fixed
  two-measurement cold-acquisition gate for P5B `Template` admission; this is
  not a verified pitch-lock or hold state.
- **Precision:** fractional phase is used to compute the ideal crop, but crop
  bounds are rounded to integer samples before resampling.
- **Fallback visibility:** the output API contains no synchronization-mode or
  fallback metadata; the consumer cannot distinguish a valid cycle, a bounded
  buffer-start slice, and a full-window fallback from the waveform alone.
- **Allocation:** production calls `Interpolator::resample_linear_into` with
  two construction-time output buffers; the owned `resample_linear` API remains
  available for compatibility callers.

## 5. FFT Spectrum Analysis

### Data Flow
- **Input**: `Vec<f32>` (Real samples), typically 2048 or 4096 size.
- **Process**:
    1.  **Mid/Side Separation**: Input is split into Mid (L+R) and Side (L-R) channels.
    2.  **Windowing**: Hann Window applied to reduce spectral leakage [5].
    3.  **FFT**: Real-to-Complex Fast Fourier Transform [3].
    4.  **Magnitude**: Calculation of complex norm.
    5.  **Smoothing**: EMA smoothing over time [8].
- **Output**: `(Vec<f32>, Vec<f32>)` (Mid and Side frequency bin magnitudes in dB).

### Technical Details
-   **Backend**: Uses `realfft` [3] for optimized Real-to-Complex performance.
-   **Magnitude**: $|z| = \sqrt{re^2 + im^2}$, where $re$ is the real component and $im$ is the imaginary component.
-   **Decibels**: $dB = 20 \cdot \log_{10}(|z|)$.
-   **Optimization**: Writes directly to pre-allocated buffers to avoid allocation loop.
-   **Failure publication**: A `realfft` backend failure returns the unchanged
    cached output as `Held(InternalError)`. It does not advance bus content
    generation/source and does not write to stderr from the transform path.

## 6. Loudness (EBU R128 / ITU-R BS.1770-4)

We implement an EBU R128 / ITU-R BS.1770-4-aligned loudness meter with
variable sample-rate support. True peak is a documented cardinal
reconstruction estimate; see the linked guide for its model and limits.

### Data Flow
- **Input**: Raw audio samples (interleaved stereo).
- **Process**:
    1.  **K-Weighting**: A pre-filter (High Shelf) and RLB-filter (High Pass) approximate human perceived loudness [2].
    2.  **Mean Square**: Power summation of channels ($L^2 + R^2$).
    3.  **Sliding Window**:
        -   **Momentary**: 400ms sliding average.
        -   **Short-term**: 3000ms sliding average.
    4.  **Log Transform**: Conversion to LUFS units ($L_K$).
- **Output**: `LoudnessMetrics` (Momentary, Short-term, Sample Peak, True Peak / dBTP, and historical Maximums).

### Technical Details
-   **Dynamic Coefficients**: K-Weighting coefficients are generated at runtime using the Bilinear Transform to support any sample rate (e.g., 44.1k, 48k, 96k) while maintaining <0.1dB deviation from the reference [2].
-   **Stereo Compensation**: We effectively handle stereo summing ($+3dB$) and apply the required $-0.691$ dB offset as per [2].
-   **Current peaks and persistent maximums**: `sample_peak_dbfs` is the raw
    maximum in the current chronological delta. `true_peak_dbfs` is the
    maximum of the selected reconstruction-grid emissions produced by that
    delta. Their separate session `MAX` values retain the highest readings and
    reset after five seconds of continuous digital silence.
-   **Auto-Reset Mechanism**: Historical maximums automatically reset to $-\infty$ after **5 seconds** of consistent silence (signal level below -100 dBFS), ensuring the UI stays relevant to the current playback session.
-   **Infinite peaks**: An infinite value makes the current reading absent and
    keeps it absent until one second of stereo frames has elapsed on its path.
    Sample peak counts input frames and true peak counts detector emissions.
    One countdown per path preserves this behavior. Finite peaks are reduced
    directly into the current delta maximum without allocating peak history.
-   **True Peak**: `TruePeakDetector` (`dsp/src/utils/true_peak.rs`) evaluates
    one selected cardinal reconstruction grid (`X4` default, `X8`, or `X16`)
    independently of the K-weighted loudness path. Its 29-tap fixed
    fractional-delay FIR has an exact source-sample phase delayed by 14 source
    frames (about 0.29 ms at 48 kHz), so a sample can win only as part of that
    reconstruction, never through a raw-sample fallback. The hot path is
    allocation-free and uses no locks, I/O, or runtime coefficient design.
    All selected phases share one chronological ring walk. X8/X16 group four
    independent phases per SIMD vector, retaining scalar tap order and rounding;
    X4 and the final three phases use scalar accumulators. The logical per-frame
    work remains 174/406/870 coefficient/sample products. Two compile-time packed
    coefficient banks add 1856 shared read-only bytes, with no new detector fields.
    CI covers coefficient provenance, EBU Tech 3341 signals 15–19, a
    128-frequency × 256-phase passband sweep, upper-band regression,
    partition invariance, tail draining, the X4/X8/X16 fixed-work budget,
    captured-recording positive inter-sample peaks, and the typed per-quality
    performance matrix. See the [true-peak metering learning guide](../docs/true_peak_metering_learning_guide.md) for filter shape, timing, and verification details.
## 7. Volume Metering

### Data Flow
- **Input**: Stereo interleaved samples.
- **Process**:
    1.  **Peak Detection**: Scans chunks for absolute maximum amplitude.
    2.  **Smoothing**:
        -   **Attack**: Instant ($new > current$).
        -   **Release**: EMA smoothing ($current \cdot k + new \cdot (1-k)$) [8].
    3.  **Conversion**: Linear amplitude to dBFS.
- **Output**: Stereo dB levels (Left, Right).

### Technical Details
-   **Performance**: Extremely lightweight (scalar comparisons), computed every frame.
-   **Floor**: Clamped to -100dB (approx. `1e-5` linear peak) to avoid $\log(0)$ errors.

## 8. Stereo Field Analysis

### Data Flow
- **Input**: Stereo interleaved samples.
- **Process**:
    1.  **Mid/Side Transform**:
        -   $Mid = 0.5 \cdot (L + R)$
        -   $Side = 0.5 \cdot (L - R)$
    2.  **Decimation**: Samples are decimated to fit a per-block `point_budget` derived from the density grade (1–10) via `density_grade_to_budget()`. The actual number of points rendered is dynamically controlled by the **Smoothing Factor** (Persistence), allowing for adjustable trail lengths.
    3.  **Clipping Detection**: Points are marked as clipped if $|L| \ge 1.0$ or $|R| \ge 1.0$.
    4.  **Ring Buffer**: Raw $(L, R)$ samples are stored in a pre-allocated ring buffer (default 8192 points) for historical visualization and persistence control.
- **Output**: `StereoFieldSnapshot` containing raw `(L, R, clipped)` points and write index.

### Technical Details
-   **Zero Allocation**: Uses a pre-allocated buffer; snapshots are exposed as references to the internal state.
-   **Channel Fidelity**: Analyzer stores channels independently (no stereo folding in DSP).
-   **UI Polar Mapping Note**: Polar projection is performed in the app layer. To avoid left/right mirroring during lower-half folding, the current logic uses:
    -   $x = -Scale \cdot Side$
    -   $y = Mid$
    -   If $y < 0$: $(x, y) \leftarrow (-x, -y)$
-   **Regression Coverage**: `tests/stereo_channel_distribution.rs` uses `tests/audio/Sine L channel -12dbfs.wav` + metadata to assert right-channel silence across `VolumeMeter`, `StereoFieldAnalyzer`, and `MultiBandStereoFieldAnalyzer`.

## 9. Multi-Band Stereo Analysis

Splits the stereo audio into three frequency bands (Low, Mid, High) and provides independent spatial snapshots for each.

### Data Flow
- **Input**: Stereo interleaved samples.
- **Process**:
    1.  **Filtering**: Parallel 2nd-order Biquad filters (Low-Pass, Band-Pass cascade, High-Pass) at fixed crossovers (Default: 200Hz, 4000Hz).
    2.  **Uniform Peak-Hold Decimation**: Samples are decimated using a peak-hold sliding window to guarantee transients are never skipped. The point budget is allocated evenly in a **1:1:1** ratio across all three bands. This standardizes the temporal span of the generated points, ensuring that the UI lookback window represents the exact same amount of time natively across all frequencies without visual latency skew.
    3.  **Storage**: Three independent ring buffers (Low, Mid, High) track spatial distribution over time.
- **Output**: `MultiBandStereoFieldSnapshot` containing three sets of points.

### Technical Details
-   **Stability**: Filters process every sample to maintain correct phase and frequency response, even when output is decimated.
-   **Zero Allocation**: All buffers are pre-allocated at initialization.
-   **Visualization**: Supports overlaid rendering of all three bands on the same plot for comparative spacial analysis.
-   **Clipped Samples (UI)**: In Multiband mode, clipped points use a dedicated saturated clip palette per band (low/mid/high) to preserve band identity under overload.

## 10. Spectrogram Analysis

Worker-backed **three-band** STFT on a rolling grid: **one column per hop**, bands **4096 / 1024 / 512** samples with **common-center alignment** to the same frame end. Bin energy is **reassigned** from phase deltas, **merged** into body/attack layers with tunable weights, deposited with **`accumulate_gaussian`**, then **mapped to display units** with temporal hold. For line-level detail, constants, and renderer behavior, see the [learning guide](../docs/spectrogram_development_learning_guide.md).

### Data Flow
- **Input**: Interleaved stereo audio blocks (`&[f32]`).
- **Process**:
    1.  **Mid Extraction + Incremental Ingest**: Each stereo frame is converted to Mid (`(L + R) / 2`) and pushed into the spectrogram worker using only newly-arrived sequential samples. In parallel, the raw pre-downmix frame records a clip bit when `|L| >= 1.0 || |R| >= 1.0`, so a one-channel clip cannot be hidden by downmixing. Both scratch vectors are reserved to the bounded worker queue at construction; an oversized delta retains its newest queue-capacity tail without growing either scratch.
    2.  **Hop Scheduling**: While enough samples are available for the largest window (`4096`), one aligned frame is processed and `read_pos` advances by `hop_size`.
    3.  **Frame Alignment**: All three bands are anchored to the same frame end, so the `1024` and `512` views describe the current onset rather than an earlier subsection of the long frame.
    4.  **Band Analysis**: Three FFT bands run in parallel:
        - low: `4096` for stable bass tone/body below roughly `250 Hz`,
        - mid: `1024` as the bridge band from roughly `250-1000 Hz`,
        - high: `512` for upper-band precision and for attack overlays, including low-end onset visibility.
    5.  **Windowing + Reassignment**: Each band applies a Hann window, performs an FFT, and estimates instantaneous frequency from the phase delta using one complex cross-product per bin.
    6.  **Soft Peak Weighting**: True local peaks are deposited at full weight; near-peak neighbors are attenuated instead of hard-rejected, preserving transient continuity while keeping leakage suppression.
    7.  **Confidence Tracking**: Each band tracks per-bin tonal confidence and attack confidence with asymmetric smoothing so ownership does not flicker from hop to hop.
    8.  **Intelligent Merge**: Reassigned bins are split into `body` and `attack` layers. Body membership uses a softened sharpened-presence blend; attack overlays stay short-window biased and bounded to avoid gain inflation.
    9.  **Display Mapping + Temporal Hold (display-domain)**: The merged linear-energy column is converted in DSP to display units using fixed `display_floor_db` and `display_ceiling_db`, then combined with previous display values using a fast-rise / decayed-release rule.
    10. **Clip Marker Side-Channel**: During pre-commit bin analysis (`BandAnalyzer::process_bins`), each band records the rounded display row of its strongest active `MergePolicy`-weighted contribution using the same unswapped reassigned/interpolated frequency as heatmap deposition. For a column whose `common_center`-aligned `hop_size` slice clipped, `SpectrogramEngine::clip_marker()` retains band rows within `CLIP_MARKER_BAND_SALIENCE_RATIO` (`-18 dB`) of the column's dominant band score. The three optional rows travel beside, never inside, the heatmap column.
- **Output**: `SpectrogramSnapshot { grid, clip_markers, grid_domain, width, height, head_col, ... }`, where `grid` stores display-ready normalized values (`0.0..1.0`), `clip_markers` mirrors its circular-column index, and `grid_domain = DisplayUnit`.

### Architecture (`spectrogram.rs`)
- **Implementation**: `dsp/src/modules/spectrogram.rs` (see also tuning structs and constants in the [learning guide](../docs/spectrogram_development_learning_guide.md#constants-reference)).
- **Facade**: `Spectrogram` owns the circular display grid, its index-aligned clip-marker ring, stereo-to-mid/clip ingest scratch, worker lifecycle, and snapshot metadata.
- **Worker Transport**: `SpectrogramWorker` isolates the blocking ingest queue and ready-slot handoff from the DSP engine. The ready/free slot depth is fixed at 48 slots.
- **Epoch Fence**: On a changed `StreamPosition.epoch`, the facade clears its
  display grid/head/counter/provenance before enqueue/drain. Queue/engine reset
  protects future windows; ready-slot epoch/head filtering separately rejects
  old results already produced or still in flight; `ready.rejected_epoch`
  reports that fence firing.
- **Engine / Scheduler**: `SpectrogramEngine` owns ring-buffer chronology, hop trimming, aligned frame extraction, and one-column-at-a-time processing.
- **Internal audio gaps**: Backlog trimming and ring overflow call
  `reset_analysis_history()` after advancing the source cursor. This clears
  nonconsecutive phase/energy/confidence evidence, band layers and display
  persistence while retaining accepted ring samples, epoch/cursors, and the
  surviving clip flags. The first retained frame uses the no-history bin-center
  fallback; its successor resumes normal phase reassignment. Ordinary no-drop
  processing retains its previous bit-for-bit behavior. Clearing reuses existing
  buffers and runs only on a gap; stream-epoch/chronology reset additionally
  clears transport state as before.
- **Cadence**: The realtime profile uses a `256`-frame hop, so the worker can
  produce about `187.5` columns/s at 48 kHz. The bus still publishes at most one
  Spectrogram lane result per provider/analyzer cycle, applying all ready
  columns in that result; under continuous audio its `Fresh` cadence is
  therefore provider-paced rather than `187.5` independent bus publishes/s.
- **Band Analyzers**: Each `BandAnalyzer` owns exactly one FFT band: window, FFT scratch, previous spectrum, previous energy, and smoothed tonal/attack confidence.
- **Merge Policy**: `MergePolicy` is the single place that decides how low/mid/high bands contribute to `body` and `attack` layers. FFT code does not contain crossover rules.
- **Display Contract**: Columns accumulate linear energy in DSP; the finalized column is mapped to display units before the snapshot reaches the UI.
- **Clip Contract**: Clip bits use raw stereo `|sample| >= 1.0` semantics and are reduced per column over the disjoint `hop_size` slice centered on `common_center`. Marker rows are captured inside pre-commit `process_bins` using `MergePolicy`-weighted active contributions and filtered by cross-band salience (`-18 dB`). The UI setting gates only compact hue-opposite neon overlay paint (an opaque 2×2 physical-pixel core over a translucent saturated glow and a deterministic blurry, grainy, frequency-axis "intermodulation" haze of soft triangle-fan blobs); it neither changes worker work nor writes into the color-LUT texture.

### Band Table

| Band | Window / FFT | Primary Ownership | Secondary Role |
| --- | --- | --- | --- |
| Low | `4096 / 4096` | Stable fundamentals and bass sustain below `~250 Hz` | Mild attack contribution and low-frequency anchoring |
| Mid | `1024 / 1024` | Bridge ownership from `~250-1000 Hz` | Softens the low/high handoffs and carries mid-band attacks |
| High | `512 / 512` | Fast transients and content above `~1000 Hz` | Adds bounded attack overlays, including low-end onsets |

### Crossover, merge, and layers

- **Frequency membership** uses reassigned frequency `f_hat`, not the bin center alone.
- **`MergePolicy::weights_for`**: per-band **body** and **attack** weights come from smoothed presence curves (`body_presence`, `attack_presence` in `BandSpec`), **tonal** and **attack** confidence, and tunables in `MergeTunables`. Body membership blends a sharpened profile (see `body_presence_sharpen_exponent` / `body_presence_sharpen_blend`) back toward raw weights so crossovers stay continuous. For **`BandRole::High`** below `high_attack_boost_max_freq_hz`, attack weight is scaled by an extra `1.0 + high_attack_boost_factor * attack_confidence²`.
- **`MergePolicy::compose_layers`**: sums body and attack from all bands. If **`body > display.floor_energy`**, attack is scaled by `sustain_attack_gain` and **capped** (with **transient interrupt headroom** via `transient_interrupt_*` in `MergeTunables` when attack dominates body); otherwise the onset path scales attack by `onset_attack_gain`. If attack overlay is disabled, output is body only.
- **Band roles** (table above): low band favors sustained bass; high band favors transients and attack overlays; mid band bridges the two.

### Deposition and soft peaks

- **Rasterization**: reassigned energy is written with **`accumulate_gaussian`** (fixed width, sub-pixel placement via LUT; `DepositionTunables`, `DEPOSITION_GAUSSIAN_WINDOW_SIZE` in `spectrogram.rs`).
- **Soft peaks**: strict local peaks use full weight; near-peak bins get a reduced weight band (`PeakTunables`: `soft_peak_ratio_start`, `soft_peak_min_weight`, `soft_peak_max_weight`, etc.) so broadband transients stay continuous without depositing raw leakage bins.

### Display pipeline

- **Linear column** energy is converted to display units using `SpectrogramDisplayConfig` and constants such as `SPECTROGRAM_DISPLAY_FLOOR_DB` / `SPECTROGRAM_DISPLAY_CEILING_DB` in `dsp_consts.rs` (LUT-backed mapping in the column path).
- **Temporal hold** (display domain): `max(current, previous * decay)` with `decay = SPECTROGRAM_TEMPORAL_DECAY * decay_shape`, where `decay_shape` comes from `PersistenceTunables` (`temporal_decay_*` fields) — see `spectrogram.rs` near column finalize.
- **Snapshot**: `SpectrogramSnapshot` exposes display-ready `grid` values in **`DisplayUnit`**; UI uses them for downsample, color, and upload ([learning guide](../docs/spectrogram_development_learning_guide.md#module-17-renderer--downsample-color-upload-scroll) for renderer).

### Performance (DSP)

- Three band-limited FFTs (`4096` / `1024` / `512`) instead of a single oversized analysis.
- Each `BandAnalyzer` restricts work to **useful bin ranges** for its role.
- **Phase-delta reassignment**: one complex multiply and `atan2` per active bin.
- Fresh lane timing is `analyzer_handoff_ns + sum(ColumnSlot.process_ns)` for
  accepted current-epoch columns applied in that call. It is CPU attribution,
  not cross-thread wall-clock latency; rejected slots are not charged.
- Short-band windows are taken from the **newest** segment of the aligned long frame. End-to-end profiling and UI-stage naming: [`docs/performance.md`](../docs/performance.md); optimization patterns: [`docs/optimizations.md`](../docs/optimizations.md).

### `StreamSamples`: `window` vs `delta`

Ingest passes **`delta`** (new samples only) into the spectrogram worker so hop timing stays chronological. The full **`window`** is used elsewhere in the analyzer. Feeding overlapped or repeated samples as **`delta`** would break hop alignment and must not be done without changing ingest design.


### Mermaid Diagram

```mermaid
flowchart LR
    A[Stereo Input] --> B[Mid Extraction]
    B --> C[Incremental Sample Queue]
    C --> D[Worker / Hop Scheduler]
    D --> E[Aligned 4096 Frame]
    D --> F[Aligned 1024 Frame]
    D --> G[Aligned 512 Frame]
    E --> H[Low Band Analyzer]
    F --> I[Mid Band Analyzer]
    G --> J[High Band Analyzer]
    H --> K[Body Layer]
    I --> K
    J --> K
    H --> L[Attack Layer]
    I --> L
    J --> L
    K --> M[Merge Policy]
    L --> M
    M --> N["Display Mapping + Temporal Hold (display-domain)"]
    N --> P["Display-Unit Grid Snapshot"]
```

### Module boundaries

- Crossover policy lives in `MergePolicy`, not inside FFT execution code.
- Each `BandAnalyzer` owns its own FFT state and confidence history; there is no shared long/short special casing.
- The snapshot grid has one explicit domain (`DisplayUnit`), so the UI contract is not ambiguous.
- Worker transport, scheduling, band measurement, merge policy, and display mapping are separated by responsibility.

---

## 11. Waveform Frequency Energy

The waveform analyzer retains raw L/R/M/S min/max columns and four summed
band-power values for each column. It filters only Mid and Side through two
independent fourth-order Linkwitz-Riley crossover banks at 150 Hz, 2 kHz, and
6 kHz, then derives Left/Right by linear reconstruction (`L = M + S`,
`R = M - S`). The bands are low, mid, high-mid, and high. Power is accumulated
as `sample²` over the configured waveform hop and stored without normalization;
the app may combine adjacent source columns by component-wise sum before it
normalizes for display. All buffers and 24 biquads are constructed with the
analyzer, so processing an audio delta performs no allocation or locking.

## References

1.  **EBU R 128**. *Loudness normalisation and permitted maximum level of audio signals*. European Broadcasting Union. [Link](https://tech.ebu.ch/loudness)
2.  **ITU-R BS.1770-4**. *Algorithms to measure audio programme loudness and true-peak audio level*. International Telecommunication Union. [Link](https://www.itu.int/rec/R-REC-BS.1770)
3.  **RealFFT**. *Real-to-Complex FFT implementation for Rust*. [Crate](https://crates.io/crates/realfft)
4.  **RBJ Audio-EQ-Cookbook**. *Standard formulae for Biquad filter coefficients (Low Pass, High Pass, Shelf)*. [Link](https://www.w3.org/2011/audio/audio-eq-cookbook.html)
5.  **Spectral Leakage**. *Why we use Window Functions (Hann) before FFT*. [DSPGuide Ch. 9](https://www.dspguide.com/ch9.htm)
6.  **Decimation & Aliasing**. *Downsampling theory used in our Pitch Detector*. [DSPGuide Ch. 3](https://www.dspguide.com/ch3.htm)
7.  **Zero Crossing**. *Period Estimation basics*. [CCRMA](https://ccrma.stanford.edu/~jos/pasp/Zero_Crossings.html)
8.  **Recursive Filters**. *Exponential Moving Average (EMA) and IIR basics*. [DSPGuide Ch. 19](https://www.dspguide.com/ch19.htm)
9.  **Auger & Flandrin (1995)**. *Improving the readability of time-frequency and time-scale representations by the reassignment method*. IEEE Trans. Signal Processing. [DOI](https://doi.org/10.1109/78.382394)
10. **Fulop & Fitz (2006)**. *A spectrogram for the twenty-first century*. Acoustics Today. [Link](https://acousticstoday.org/a-spectrogram-for-the-twenty-first-century-sean-a-fulop-and-kelly-fitz/)
11. **Phase-Locked Loops**. *PLL fundamentals for frequency tracking*. [CCRMA](https://ccrma.stanford.edu/~jos/pasp/Phase_Locked_Loops.html)
12. **Gardner (2005)**. *Phaselock Techniques*. Wiley-Interscience, 3rd Edition. ISBN: 978-0471430636
