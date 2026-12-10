# Oscilloscope pitch-sync learning guide

**Created**: 2026-07-26

**Updated**: 2026-12-10

**Current state matches the codebase as of 2026-12-10.**

The label can read **20 Hz** while the waveform still moves. At 48 kHz a cycle takes 2,400 frames. The default raw window holds 4,096. If the phase at its end is 0.80 cycles, the previous complete cycle would have to start **224 frames before the window**. The baseline crop falls back to the oldest 2,400 frames. At phase 0.50 it starts at frame 496 and fits. Same frequency, different picture. [Move the phase slider.](visual/pitch-sync.html)

[Trace pitch and phase](#7-evidence-classification-and-frequency-transfer) · [Calculate the crop](#10-oscilloscope-crop-geometry) · [Diagnose a moving waveform](#15-investigation-map)

## Table of contents

1. [From delivered audio to a displayed cycle](#1-from-delivered-audio-to-a-displayed-cycle)
2. [Code and ownership map](#2-code-and-ownership-map)
3. [Signal and coordinate ledger](#3-signal-and-coordinate-ledger) · [Mid and Side definitions](#mid-and-side-definitions)
4. [Provider and Analyzer chronology](#4-provider-and-analyzer-chronology)
5. [Pitch ingest and histories](#5-pitch-ingest-and-histories) · [Measurement cadence](#what-sets-the-measurement-cadence)
6. [Production F0 detection](#6-production-f0-detection) · [Spectral peaks](#61-spectral-peak-estimation) · [Candidates](#62-fundamental-candidates) · [Candidate gate and score](#63-candidate-gate-and-score) · [Low-band corroboration](#64-low-band-time-domain-corroboration) · [Winning frequency](#what-changes-the-winning-frequency) · [Replay sum and mean](#what-the-replays-sum-and-mean-measure)
7. [Evidence classification and frequency transfer](#7-evidence-classification-and-frequency-transfer)
8. [Phase prediction and crossing/polarity snap](#8-phase-prediction-and-crossingpolarity-snap) · [Crossing search](#crossing-search) · [Polarity gate](#current-polarity-gate)
9. [PitchResult and the explicit handoff contract](#9-pitchresult-and-the-explicit-handoff-contract)
10. [Oscilloscope crop geometry](#10-oscilloscope-crop-geometry) · [Low-frequency coverage](#low-frequency-coverage)
11. [Resampling, smoothing, and rendering](#11-resampling-smoothing-and-rendering)
12. [State and reset matrix](#12-state-and-reset-matrix)
13. [Effective, dormant, and unavailable tunables](#13-tunables-effective-dormant-and-unavailable)
14. [Diagnostics and what they prove](#14-diagnostics-and-what-they-prove)
15. [Investigation map](#15-investigation-map) · [Trace order for one problematic range](#recommended-trace-order-for-one-problematic-range)
16. [Complexity and allocation pressure](#16-complexity-and-allocation-pressure)

## 1. From delivered audio to a displayed cycle

| Question | Where to look |
| --- | --- |
| Where did this audio come from? | The provider’s `delta` carries newly delivered stereo frames. Its `window` holds the recent raw suffix. The source head counts delivered frames and the epoch marks a break in continuity. |
| Was F0 measured on this dispatch? | The always-on Pitch service ingests filtered Mid from `delta`. Its measurement state distinguishes a current estimate from a held PLL frequency. |
| Which crossing supplied phase? | The controller predicts and can snap phase on filtered Mid. The handoff identifies the PLL as phase owner. |
| Which samples were drawn? | The oscilloscope applies that phase to the raw Mid/Side window, chooses a crop and resamples it. Raw display lock remains `Unverified`. |

The render clock has its own identity. A cycle can draw with no new audio. Restoring a hidden window resyncs presentation while preserving the audio epoch and histories. The optional [Low-End Coherence](low_end_coherence_lg.md) analyzer owns the stereo evidence behind its own pitch readout. The scrolling Waveform lane retains raw extrema independently.

```mermaid
flowchart LR
    DRIVER["Audio backend<br/>interleaved L/R"]
    RING["StreamProvider ring"]
    DRAIN["get_samples"]
    DELTA["delta<br/>new chronological frames"]
    WINDOW["window<br/>latest rolling frames"]

    MATRIX["StereoFrame view<br/>L / R / M / S"]

    subgraph pitch["always-on PitchDetector facade"]
        subgraph estimator["FrequencyEstimator"]
            FILTER["Mid → 10 Hz high-pass<br/>→ 500 Hz low-pass"]
            HISTORY["bounded filtered-Mid histories"]
            F0["spectral peaks → FundamentalScorer<br/>low-confidence ≤60 Hz: filtered-Mid<br/>two-rise corroboration, or typed missing evidence"]
        end
        subgraph controller["OscilloscopePitchController"]
            PLL["commit or hold frequency<br/>+ phase advance"]
            CROSS["rising-crossing scan<br/>+ positive-half gate"]
            RESULT["PitchSyncSnapshot<br/>measurement + PLL owner<br/>unverified raw/display lock<br/>phase + source end"]
        end
    end

    LOWEND["optional Low-End Coherence<br/>separate L/R spectra → derived M/S F0<br/>never a PLL/crop source"]

    subgraph display["Oscilloscope"]
        RAW["raw L/R → Mid/Side"]
        CROP["phase-derived one-period crop<br/>cold gate → Template or P5A<br/>or prefix/full-window fallback"]
        SHAPE["2048-point resample<br/>Tukey taper + EMA"]
        UI["pixel-width min/max buckets<br/>fixed-scale drawing"]
    end

    DRIVER --> RING --> DRAIN
    DRAIN --> DELTA --> MATRIX --> FILTER --> HISTORY --> F0 --> PLL --> CROSS --> RESULT
    MATRIX -. "only while Low-End is enabled" .-> LOWEND
    DRAIN --> WINDOW --> RAW --> CROP --> SHAPE --> UI
    RESULT --> CROP

    FILTER -. "phase-reference domain" .-> CROSS
    RAW -. "rendered signal domain" .-> CROP
```

For a drifting display, inspect the measurement state, the selected crop interval and then the delivered waveform. A stable label only tells you the frequency the PLL supplied.

## 2. Code and ownership map

| Responsibility | Current owner |
|---|---|
| Audio ring, rolling window, chronological delta, source head/epoch | [`app/src/stream/stream_provider.rs`](../app/src/stream/stream_provider.rs) |
| Provider discontinuity generation shared with HAL/SCK | [`app/src/stream/stream_utils.rs`](../app/src/stream/stream_utils.rs) |
| App dispatch cadence and visible/hidden repaint ownership | [`app/src/frame_clock.rs`](../app/src/frame_clock.rs), [`app/src/lib.rs`](../app/src/lib.rs) |
| Fixed lane storage, render/source identity, freshness, settlement | [`dsp/src/data_bus.rs`](../dsp/src/data_bus.rs) |
| Module order and pitch-to-oscilloscope handoff | [`dsp/src/analyzer.rs`](../dsp/src/analyzer.rs) |
| Shared runtime audio configuration | [`dsp/src/audio_config.rs`](../dsp/src/audio_config.rs) |
| Pitch facade and stable oscilloscope-facing API | [`dsp/src/modules/pitch.rs`](../dsp/src/modules/pitch.rs) |
| Filtered-Mid histories, reassignment, and F0 scoring | [`dsp/src/modules/pitch/frequency_estimator.rs`](../dsp/src/modules/pitch/frequency_estimator.rs) |
| PLL, phase, crossing, polarity, and cached handoff | [`dsp/src/modules/pitch/oscilloscope_pitch_controller.rs`](../dsp/src/modules/pitch/oscilloscope_pitch_controller.rs) |
| Canonical allocation-free L/R/M/S frame equations | [`dsp/src/utils/stereo_matrix.rs`](../dsp/src/utils/stereo_matrix.rs) |
| Separate optional stereo-aware low-end evidence | [`dsp/src/modules/low_end_coherence.rs`](../dsp/src/modules/low_end_coherence.rs) |
| Spectral peak estimation | [`dsp/src/utils/spectral_reassignment.rs`](../dsp/src/utils/spectral_reassignment.rs) |
| Production F0 selection | [`dsp/src/utils/fundamental_scorer.rs`](../dsp/src/utils/fundamental_scorer.rs) |
| Passive sum/mean candidate evidence | [`dsp/src/utils/harmonic_candidates.rs`](../dsp/src/utils/harmonic_candidates.rs) |
| Frequency and phase accumulator | [`dsp/src/utils/pll.rs`](../dsp/src/utils/pll.rs) |
| Post-crossing positive-half validation | [`dsp/src/utils/polarity_scorer.rs`](../dsp/src/utils/polarity_scorer.rs) |
| Raw Mid/Side cycle extraction | [`dsp/src/modules/oscilloscope.rs`](../dsp/src/modules/oscilloscope.rs) |
| UI downsampling, fixed full-scale mapping, and drawing | [`app/src/components/oscilloscope_component.rs`](../app/src/components/oscilloscope_component.rs) |
| Scrolling L/R/M/S extrema and linear waveform presentation | [`dsp/src/modules/waveform.rs`](../dsp/src/modules/waveform.rs), [`app/src/components/waveform_component.rs`](../app/src/components/waveform_component.rs) |
| Typed passive observations | [`dsp/src/pitch_sync_diagnostics.rs`](../dsp/src/pitch_sync_diagnostics.rs) |
| Bounded live capture and replay support | [`app/src/pitch_sync_diagnostics.rs`](../app/src/pitch_sync_diagnostics.rs) |
| Missing-data policy and bus-health aggregation | [`app/src/data_policy.rs`](../app/src/data_policy.rs), [`app/src/bus_telemetry.rs`](../app/src/bus_telemetry.rs) |

`Analyzer` is the orchestration boundary. It runs pitch before the oscilloscope
and passes the same-cycle `Option<PitchSyncSnapshot>` directly to it. The
snapshot carries the legacy `PitchResult`, detector-local source end, PLL phase
ownership, current/missing measurement state, and explicitly unverified
raw-display/cycle-lock states. The oscilloscope consumes the displayed
phase/frequency for P5A geometry and uses the measurement/frequency pair only
for its bounded cold-acquisition Template gate; it does not claim a verified
raw-display lock. Analyzer places the scalar frequency in the same-cycle
`AnalysisResults::pitch_service_frequency_hz` metadata and publishes only the
waveform as an Oscilloscope bus lane. Pitch has no `FeatureKind`, public
payload, renderer consumer, or user toggle.

## 3. Signal and coordinate ledger

Before interpreting an index or phase, identify its domain.

| Value | Unit/domain | Meaning |
|---|---|---|
| `RenderFrameId` | app clock cycles | Monotonic identity minted once per visible/hidden cycle |
| provider `head_frame` | delivered stereo source frames | Monotonic count of PCM frames actually handed to the Analyzer; never resets across epochs |
| provider `epoch` | discontinuity generation | Changes when a committed provider session transition invalidates continuity |
| provider `window` | interleaved `f32` values | Contiguous raw L/R suffix, shorter than requested until enough real PCM arrives |
| provider `delta` | interleaved `f32` values | Newly drained raw L/R values in chronological order |
| provider `delta_frames` | stereo source frames | Exactly `delta.len() / 2`; incomplete stereo delivery is a debug-contract violation |
| lane `content_generation` | fresh publishes | Per-feature counter advanced only by `Fresh`; held/skipped lanes retain it |
| lane `source_head_frame` / `source_epoch` | delivered audio identity | Audio source associated with the lane's newest fresh payload |
| `PitchSyncSnapshot.source_end_frame` | detector-local source frames | End-exclusive count of complete frames ingested by Pitch within the current Analyzer epoch |
| `pitch_service_frequency_hz` | Hz, optional same-cycle metadata | Scalar label copied from the always-on Mid Pitch result; not a settled data-bus lane |
| `FrameReport::pitch_service_process_ns` | nanoseconds per Analyzer cycle | Disjoint cost of the always-on Pitch service; included in `total_dsp_ns` without creating a feature lane |
| `LowEndFundamentalSnapshot` | detector-local source frames plus provider epoch | Separate optional L/R-derived F0 and Mid/Side provenance; never an oscilloscope phase authority |
| `mid_buffer` | original-rate filtered Mid samples | Latest `pitch_window_size` frames |
| `decimated_buffer` | analysis-rate filtered Mid samples | Fixed `fft_len` F0 history; no decimation by default |
| PLL phase | radians in `[0, 2π)` | Predicted or snapped phase at the current detector source end |
| sticky crossing | detector-local source frame | Integer sample immediately before an accepted rising crossing |
| osc crop indices | raw rolling-window frames | Rounded bounds into the current unfiltered Mid/Side window |
| UI x coordinate | display bucket/pixel | Relative position in the delivered 2048-point waveform |

The detector-local cursor is an end-exclusive transport coordinate within an
Analyzer epoch, not an absolute raw-display crossing. The bus separately
exports provider source head/epoch. `PitchSyncSnapshot` makes this distinction
explicit: the phase owner is the PLL while raw-display anchoring and
display-cycle lock remain `Unverified`. A source stamp therefore proves input
chronology, not the correctness of a phase anchor.

### Mid and Side definitions

Pitch uses:

```text
Mid = 0.5 × (L + R)
```

It then applies stateful 10 Hz high-pass and 500 Hz low-pass biquads.

The oscilloscope converts the raw window with
`StereoMatrix::to_midside_weighted(L, R, 0.5)`. At the fixed equal weight, its
energy normalization reduces to the ordinary definitions while weighted energy
is above `1e-10`:

```text
Mid  = 0.5 × (L + R)
Side = 0.5 × (L - R)
```

Side does not participate in the always-on Pitch service's F0 selection,
crossing selection, or phase validation. A stereo bass that cancels in Mid can
therefore be weak to the oscilloscope detector while remaining visually strong
in Side. When Low-End Coherence is enabled, its independent L/R FFT bank can
report that fundamental as Side-dominant, but the result is frequency-only and
cannot affect Pitch PLL, polarity, crossing, or crop state.

Below the normalization floor, normalization is skipped and both equal-weight
outputs remain half-scale. This near-zero exception does not change their
polarity.

## 4. Provider and Analyzer chronology

`PeakTraceApp` opens a `FrameClock` cycle before provider acquisition. Focused
cycles target 120 Hz (`8.333 ms`); unfocused rendering and hidden keepalive
cycles target 60 Hz (`16.667 ms`). Each cycle processes and settles the enabled
lanes, including hidden cycles with zero UI consumers.
The clock closes after acquire → DSP → render (when visible), records interval
and work overrun state, and schedules the remaining budget through egui's
`request_repaint_after()`. Focused rendering passes the raw remainder;
unfocused/hidden scheduling adds back the prediction that egui subtracts,
so a missing display-present wait cannot turn background DSP into a busy loop.
Only confirmed hidden viewports omit UI consumers; focus loss alone retains
rendering at the background target. Unknown focus remains at 120 Hz.

`StreamProvider::get_samples(size)` checks the epoch, drains the ring, then checks the epoch again. An observed transition clears the rolling history. If a transition races the pop, the provider discards that batch before advancing the delivered head.

One drain accepts at most `MAX_STREAM_DELTA_SAMPLES = 16_384` interleaved values, or 8,192 stereo frames. The provider appends accepted values to the rolling window, trims the oldest excess and returns its contiguous suffix, the exact new `delta` and `StreamPosition { head_frame, delta_frames, epoch }`.

The app requests:

```text
frames  = AudioConfig::max_window_size()
samples = frames × 2 channels
```

The default requested window is 4096 frames because
`pitch_window_size = 4096` exceeds the default 2048-point FFT/spectrum window.

At startup, after an epoch, or immediately after a larger runtime request, the
rolling window is shorter than the request until enough real PCM has arrived.
The provider never inserts synthetic zero values. Thus every returned window is
an uninterrupted, contiguous suffix of the delivered PCM timeline; a resize
cannot create a `real PCM | zeros | real PCM` gap. Full-window consumers must
handle the documented short-window warm-up gate rather than infer unavailable
history from zero-valued samples.

`head_frame` counts only PCM frames actually delivered to `Analyzer` and stays
monotonic across epochs. HAL/SCK share an atomic `StreamEpoch` with the
provider. A committed active-session teardown/rebuild interval marks one
discontinuity before replacement starts; failed retries do not repeatedly
bump it. HAL and SCK take the existing producer mutex while publishing that
mark, so an old callback already pushing linearizes entirely before the mark
and a late callback fails its generation check afterward. This does not add
another lock to either steady callback path: callbacks already hold that
producer mutex while pushing. `StreamProvider` deliberately exposes no
provider-only epoch bump, because advancing it without backend quiescence
cannot establish this boundary.

HAL/SCK rebuild detection currently compares default-device identity and native
channel count. Same-device nominal-rate detection is deferred under the
no-new-unsafe/no-new-dependency constraint: querying that CoreAudio property
directly would require additional unsafe FFI, and no safe wrapper dependency
has been approved. A rate-only change therefore does not trigger a provider
epoch, update `Rc<Cell<AudioConfig>>`, or alter `StreamPosition` (which carries
no sample rate). SCK's `SCStreamConfiguration` remains explicitly requested at
the existing `AudioConfig.sample_rate`; rate reconciliation/resampling is not
implemented by this path.

Capture callbacks write the ring. An app dispatch drains it and runs the Analyzer. A dispatch can see no frames, part of the accumulated backlog or several callbacks’ worth of frames. A hidden app keeps draining. Restoring visibility lets the renderer resync to the latest snapshot.

`AnalysisDataBusState::begin()` combines the render and stream identities and
invalidates all lane generation/source history on an epoch change.
`Analyzer::process_into_impl()` observes that epoch before processing. On a
transition it reconstructs every stateful synchronous analyzer—pitch,
oscilloscope, spectrum, loudness, volume, Waveform, both stereo analyzers, and the
optional Low-End analyzer when enabled—so no
filter/history/EMA state bridges unrelated PCM timelines. The asynchronous
spectrogram resets its queue/engine in place when it receives the new epoch.
This is a rare discontinuity path that can allocate; steady-state publication
uses the existing module storage and fixed bus arrays.

Within the cycle, Analyzer runs pitch first on `delta`, then the oscilloscope
on the full raw `window` plus `delta` and the same `Option<PitchSyncSnapshot>`.
Service and publication behavior is explicit:

- Pitch runs before feature-lane settlement on every app dispatch. A non-empty
  delta updates its same-cycle service result; an empty delta returns cached
  state with `cycle_start = false` and does not mutate Pitch state;
- oscilloscope with empty delta is `Held(NoNewAudio)` and does not reprocess
  the window;
- oscilloscope with new delta and pitch is `Fresh`;
- oscilloscope with new delta but no pitch leaves its published buffer unchanged
  and publishes `Held(DependencyUnavailable)`.

Those are module publication semantics. `AnalysisDataBusState` separately owns
provider-starvation classification: while `delta_frames == 0`, it keeps an
empty-since timestamp and normalizes module `NoNewAudio` reasons to
`ProviderStarve` after `250 ms`. A non-empty delta or provider epoch change
clears the timer. The bus does not change the lane's `Held` freshness, cached
payload, source position, or generation when it changes the reason.

The bus stores the optional scalar frequency out of band in its same-cycle
`AnalysisResults` view. It does not set a lane bit, generation, lane process
time, or settlement obligation. `FrameReport::pitch_service_process_ns`
nevertheless keeps the always-on service observable, and `total_dsp_ns`
includes that cost before adding settled lane costs. The perf trap
`dsp.pitch.service_total` provides the corresponding p50/p95 stage evidence.
The full `PitchSyncSnapshot` remains the direct same-call dependency passed to
the oscilloscope and is never written to the bus.

## 5. Pitch ingest and histories

For each complete frame in a delta containing at least one stereo pair,
`FrequencyEstimator::ingest_interleaved_mid`, behind the `PitchDetector`
facade, performs:

```text
L/R → Mid → stateful high-pass → stateful low-pass
```

The stateful HP→LP pair is the shared `PitchBandFilter` type. Mid Pitch owns
one instance; enabled Low-End Coherence owns independent L and R instances of
the same type, preventing coefficient or filter-order drift without sharing
state across signal paths.

The work is partitioned into fixed 512-frame scratch chunks. Filter state and
the bounded histories make the sample ingest invariant to how a chronological
stream is partitioned across Analyzer dispatches.

The estimator maintains two histories:

- `mid_buffer`: newest original-rate filtered Mid samples, with capacity equal
  to runtime `AudioConfig.pitch_window_size`;
- `decimated_buffer`: newest `PitchConfig.fft_len` samples at the optional
  decimator output rate.

Default decimation is disabled, so both histories are effectively at the
source sample rate. The default `decimation_factor = 16` is dormant.

An empty delta does no pitch DSP and mutates no detector state. If a cached
result exists, it is returned with `cycle_start = false`; otherwise pitch
returns `None`.

### What sets the measurement cadence?

`PitchConfig.hop_len = 512` is stored by `SpectralReassignment`. The production Pitch service advances phase and scans crossings on each app dispatch that supplies a complete stereo frame. Once the history is warm it also runs two 4096-point FFTs and F0 scoring on each such dispatch. When investigating cost or changes of lock, count nonempty dispatches and inspect their delta sizes.

## 6. Production F0 detection

### 6.1 Spectral peak estimation

F0 analysis begins only after 4096 analysis samples have accumulated.
`FrequencyEstimator` calls the allocation-free
`SpectralReassignment::analyze_peaks_into` path, which then:

1. Applies a Hann window and its derivative window.
2. Runs two real 4096-point FFTs, with no zero padding.
3. Searches 20–500 Hz for strict local magnitude maxima above `1e-10`.
4. Reassigns each peak frequency from FFT phase-derivative information,
   rejecting it separately when squared magnitude is below `1e-10`—an
   effective magnitude floor of `1e-5` at this step.
5. Sorts by magnitude and keeps at most 12 peaks.

The nominal FFT-bin spacing is:

| Sample rate | Bin spacing |
|---:|---:|
| 48 kHz | 11.71875 Hz |
| 96 kHz | 23.4375 Hz |

Reassignment refines the reported peak frequency, but the next harmonic-scoring
stage still probes magnitudes at nominal FFT bins and their immediate
neighbors. At 20–40 Hz those neighborhoods overlap heavily, especially at
96 kHz.

### 6.2 Fundamental candidates

The default `FundamentalScorerConfig` is:

| Field | Default |
|---|---:|
| `max_peaks` | 12 |
| `max_subharmonic` | 1 |
| `num_harmonics` | 8 |
| `continuity_weight` | 0.4 |
| `min_score_threshold` | 0.5 |

Candidates are generated as:

```text
candidate = reassigned_peak_frequency / m
for m = 1 .. max_subharmonic
```

Because the production default is `max_subharmonic = 1`, only direct peaks are
candidates. The scorer cannot nominate a missing fundamental below a visible
second or third harmonic. Candidates within 1 Hz are deduplicated.

### 6.3 Candidate gate and score

For each candidate `f₀`:

1. Probe H1 near `f₀` and H2 near `2f₀`.
2. Reject the candidate when H1 is less than `0.3 × H2`. If H2 is weak or
   out of range, use the separate requirement `H1 > 1e-10`.
3. Compute the inverse-harmonic magnitude sum:

   ```text
   raw_score(f₀) = Σ from h=1 to 8 of magnitude(h × f₀) / h
   ```

4. Subtract a continuity term based on the current PLL frequency:

   ```text
   final_score = raw_score - 0.4 × |f₀ - previous_frequency_hz|
   ```

5. Choose the largest final score.
6. Reject the winner if it is below `0.5 × peak_magnitude`, where
   `peak_magnitude` is the largest accepted candidate H1 magnitude.

Confidence is derived from the best/second-best final-score ratio. A positive
winner without a positive runner-up receives `0.9`.

### 6.4 Low-band time-domain corroboration

A spectral winner at or below 60 Hz with confidence at or below 0.55 gets one extra check. The detector looks for two consecutive rising zero crossings in its existing 4,096-frame filtered-Mid history. Each must pass the same following-half-cycle polarity check used for a phase snap. The distance between their interpolated crossings gives a second frequency estimate.

If that estimate is in the configured F0 range and differs by at least 100 cents, it replaces the spectral frequency and retains the spectral confidence. A rejected spectral candidate cannot enter this check. `PitchScorerDiagnostics` records both values so replay can explain the replacement. The check reuses the bounded history.

### What changes the winning frequency?

The continuity penalty subtracts a cost in linear Hz from an unnormalized magnitude score. Turn the input down and the same frequency jump costs more relative to the available harmonic support. The initial prior is 20 Hz. A strong upper peak within the 20–500 Hz search range can displace a weak root. Above 500 Hz the pitch path sees filter leakage, transients or lower-band products, while the raw oscilloscope still sees the full signal.

Confidence accompanies the frequency chosen for the PLL. Outside the narrow corroboration gate above, it supplies no independent threshold for the PLL update, the crossing scan or a valid raw crop.

### What the replay’s sum and mean measure

`HarmonicCandidateExtractor` records two normalized support values in passive replay:

```text
sum  = matched peak magnitude / total input peak magnitude
mean = (matched peak magnitude / matched count) / strongest input peak magnitude
```

Many small matches can give broad support. A few strong matches can give a high mean. Read those as diagnostics. The live `FundamentalScorer` selects F0 with its inverse-harmonic sum and continuity penalty.

## 7. Evidence classification and frequency transfer

The detector converts the F0 attempt into three effective cases:

| Case | Trigger | Frequency action |
|---|---|---|
| Measurement present | scorer returns F0 | commit measurement |
| Missing evidence | warm-up, no peaks, or rejection while retained history has signal | hold previous frequency |
| Signal absence | no peaks/rejection and no retained sample exceeds `1e-5` | hold frequency and credit absence frames |

Missing evidence clears the current absence-frame run but preserves an already
armed re-lock. Signal absence credits:

```text
min(delta_frames, retained_history_length)
```

Missing evidence holds only frequency. With retained signal, phase still
advances and crossing/polarity still runs at that held, possibly stale period;
a new phase snap can therefore occur without a current F0 measurement.

The PLL starts at 20 Hz, phase zero, and “not initialized.” The first valid
measurement snaps frequency immediately.

With production defaults, `pll_silence_threshold = 0` selects a fixed transfer
policy whose alpha is `pll_relock_factor = 1`. Consequently every later valid
measurement is also copied directly:

```text
frequency_new = measurement
```

The configured `pll_smooth_factor = 0.8` is therefore inert in the production
default path. With a positive absence threshold, configured mode clamps normal
alpha to `0.01..0.5` and re-lock alpha to `0.1..1.0`.

A zero absence threshold means no grace, but at least one positively credited
absence frame is still required to arm re-lock. With default alpha 1, `Normal`
and `Relock` have identical frequency arithmetic even though diagnostics can
report different modes. A measurement resets the absence count and exits
re-lock immediately for fixed alpha 1, or in configured mode once the result is
within 1 Hz of the measurement.

## 8. Phase prediction and crossing/polarity snap

After the frequency action, the PLL advances phase for the complete new delta:

```text
phase_new =
    (phase_old + 2π × frequency_hz × delta_frames / sample_rate) mod 2π
```

The increment is calculated in `f64`, then stored as `f32`. Frequency is
updated before the advance, so the whole delta is advanced at the newly
selected frequency.

`advance_phase` reports a wrap only when normalized `phase_new < phase_old`.
It does not report how many cycles elapsed. After one or more wraps, its boolean
can even be false when the final modulo phase is not below the old phase.

The utility contract test
`pll_advances_multiple_cycles_and_reports_the_documented_modulo_order_flag`
in `dsp/tests/utils/pitch_helpers.rs` checks both the full phase advance and this
compatibility flag. Do not reinterpret the flag as an elapsed-cycle count;
Pitch's same-note large-correction deferral relies on the current behavior.

Warm-up or missing F0 does not stop this stage. Before the first valid
measurement, the PLL remains at its assumed 20 Hz, advances phase, and can snap
to a crossing using a 20 Hz period. That zero-confidence result can already
drive an apparently phase-aligned oscilloscope crop.

### Crossing search

When retained filtered Mid contains signal and the PLL period is at least four
samples, pitch:

1. Searches within roughly the latest two PLL periods.
2. Tries the previously accepted detector-local crossing frame first if it
   still maps into retained history.
3. Otherwise scans rising crossings newest-to-oldest:

   ```text
   sample[i] <= 0 and sample[i + 1] > 0
   ```

4. Accepts the first crossing whose following positive half passes the polarity
   gate.

This is a sticky crossing plus reverse scan, not a two-pointer cycle matcher.
Candidates are not ranked by full-cycle similarity or polarity score.
The controller rechecks the sticky crossing on each nonempty dispatch using the **current**
PLL-derived period and half-period window. The same physical crossing can
therefore remain sticky while its validation span and projected end phase
change after an F0 change.

### Current polarity gate

For approximately half a period after a candidate crossing, the scorer derives:

```text
abs_mean = mean(abs(window))
eps      = max(0.25 × abs_mean, 1e-5)
pos_ratio = count(sample > eps) / window_length
sum       = Σ sample
mean      = sum / window_length
peak      = max(sample)
```

The scorer accumulates the signed sum, absolute sum, and signed peak together
in sample order. Once epsilon is available, a second pass counts the samples
strictly above it. Both passes read the borrowed window directly.

All three conditions must pass:

```text
pos_ratio >= 0.80
mean      > 0.45 × eps
peak      > 1.00 × eps
```

At least `ceil(0.875 × requested_half_period)` samples must be available.

The computed sum is currently used only to derive mean. There is no independent
production sum threshold, negative-half test, complete-period repeatability
test, or tunable waveform-asymmetry rejection. The combined debug score is not
used to rank accepted candidates:

```text
accepted score =
    pos_ratio × min(mean / eps, 2) × min(peak / eps, 2)
rejected score = 0
```

On acceptance, linear interpolation estimates the fractional crossing. A
same-note candidate (successive accepted-snap measurements within 200 cents)
whose circular phase correction exceeds 0.49 cycles is explicitly deferred:
the predicted PLL phase and existing sticky coordinate remain authoritative for
that dispatch. All other accepted candidates overwrite the PLL phase with the
phase from that crossing to the current filtered-history end. The stored sticky
coordinate is the preceding integer source frame. A committed snap forces
`cycle_start` true; a deferred correction does not.

Without an accepted crossing, predicted phase is retained. `cycle_start` can
also be true after a natural PLL wrap, so it means “wrap or snap occurred,” not
“a newly verified display cycle is available.”

## 9. `PitchResult` and the explicit handoff contract

`PitchResult` contains:

```text
freq_hz
confidence
phase
cycle_start
```

`PitchSyncSnapshot` wraps the legacy result and adds:

```text
measurement                 = Current | Missing
phase_owner                 = Pll
raw_display_anchor          = Unverified
display_lock                = Unverified
displayed_anchor            = frequency + phase at detector source end
source_end_frame            = detector-local end-exclusive frame coordinate
```

The handoff currently behaves as follows:

| Consumer | Fields used |
|---|---|
| oscilloscope overlay label through `pitch_service_frequency_hz` | `freq_hz` |
| oscilloscope | `displayed_anchor.frequency_hz`, `displayed_anchor.phase_at_source_end_radians` |
| production lock policy | `display_lock` remains `Unverified`; two adjacent compatible `Current` measurements enable P5B Template after startup/reset |
| oscilloscope crop | P5A geometry always uses the displayed anchor; the cold gate suppresses only P5B Template, not the one-cycle PLL crop |

Every delta containing a complete stereo frame returns `Some(PitchResult)`,
including warm-up and missing evidence. During warm-up that can be the initial
20 Hz, zero-confidence PLL state. A nonempty dispatch with missing evidence resets confidence to zero. An empty dispatch returns the cached result with its confidence intact and clears `cycle_start`. Check the measurement state for freshness, the PLL for frequency and phase, and the raw crop for the displayed interval.

## 10. Oscilloscope crop geometry

The oscilloscope converts the full raw window to Mid/Side, then interprets the
pitch phase as phase at the window end.

Let:

```text
N = raw window length in frames
T = sample_rate / frequency_hz
φ = phase / 2π, normalized to [0, 1)
z = N - φT
```

`z` is treated as the latest phase-zero position. The code first asks whether a
full cycle starting at `z` fits:

```text
z + T <= N
```

Substituting `z` makes this require `φ >= 1`, which is impossible for normalized
`φ`. Therefore the current `Latest` phase-anchor branch is unreachable.

The phase-aligned path that actually runs starts at the previous crossing:

```text
start = N - (φ + 1)T
end   = start + T = z
```

It fits only when:

```text
N >= (φ + 1)T
```

If it does not fit, the code takes a buffer-start prefix
`[0, min(T, N)]`. Index zero is the moving oldest edge of the rolling window,
so this fallback is not phase aligned and can look like a running waveform.

### Low-frequency coverage

For a 4096-frame window:

| Sample rate | Frequency | Period | Window periods | Consequence |
|---:|---:|---:|---:|---|
| 48 kHz | 20 Hz | 2400 | 1.71 | prefix fallback for about 29% of phase positions |
| 48 kHz | 25 Hz | 1920 | 2.13 | previous-cycle crop fits for all phases |
| 48 kHz | 40 Hz | 1200 | 3.41 | previous-cycle crop fits |
| 96 kHz | 20 Hz | 4800 | 0.85 | no full cycle fits |
| 96 kHz | 25 Hz | 3840 | 1.07 | crop fits only near phase zero |
| 96 kHz | 40 Hz | 2400 | 1.71 | fallback remains phase-dependent |

The current worst-case all-phase threshold is:

```text
frequency >= 2 × sample_rate / window_length
```

The baseline can need almost two periods of history as the ending phase approaches one cycle. `PhaseAnchorAtWindowEnd` holds the unrounded zero position and period. `OscilloscopeCropGeometry` chooses the interval, then rounds the two bounds independently. The extracted length can differ by one frame from the rounded period.

P5A is the name used in the code and replay reports for that baseline geometry. It declares an anchor in window coordinates. Establishing phase lock on the raw signal requires further evidence.

P5B evaluates a pure raw displayed-Mid candidate from that frozen baseline
interval. It fits a DC + one-cycle cosine/sine template to the exact integer
source samples. It first proposes the nearest fitted rising zero:

```text
candidate_start = round(baseline_start + signed_phase_cycles × baseline_length)
candidate_end   = candidate_start + baseline_length
```

and considers it only when both the baseline and candidate intervals are
complete and coherent. If the nearest fitted shift is negative, P5B also tries
the equivalent next rising zero (`signed_phase_cycles + 1`) before falling back.
That forward alternative is not a polarity exception: it must meet the same
in-window, distinct-crop, `0.125`-cycle fitted-residual, and canonical
positive-first checks as the nearest candidate. Positive-first requires its
fitted polarity margin and both independently evaluated half-cycle sums and
means to agree. This runs on raw Mid only and does not modify F0, PLL phase, the
pitch polarity scorer, Side, resampling, Tukey, or EMA. At cold startup or
after the detector-local source cursor fails to advance, the oscilloscope first
requires two adjacent compatible `Current` F0 measurements (fixed 200-cent
compatibility) before it may select `Template`. Until then it renders the same
P5A one-cycle crop and records `AcquiringPhaseLock`; it neither retains a stale
display nor changes the crop scale. Once enabled, a missing or unconfirmed F0
change does not reset the gate: a future transition owner must provide that
explicit reset. When the Template guard passes, the runtime records `Template`;
otherwise `Latest` and `Previous` retain their P5A location meanings.

The replay shadow reconstructs both baseline and candidate DSP buffers with the same resampling, Tukey taper and prior-buffer EMA. It checks the baseline bit-for-bit, measures adjacent outputs with 64-point circular correlation, and records route flips and correction deltas. A candidate can improve fitted polarity and still increase visible jitter.

On the `Drown` replay (capture `000002`), 80 of 761 fresh baseline intervals were one frame shorter than the separately rounded period. Requiring period closure in the candidate gate increased route flips and final displacement. The shipped guard therefore checks the conditions above. Period closure remains a replay diagnostic.

Other routes are:

- direct legacy `process`/`process_observed` with pitch absent: use the full
  moving rolling window;
- invalid period: use the full window;
- input too short or empty extracted range: hold the previous display buffer.

The Analyzer-facing publication wrapper is stricter. With new delta but no
pitch it does not enter the direct full-window route or mutate the display
buffer; it publishes the prior content as `Held(DependencyUnavailable)`.

The UI-facing waveform contains no route metadata, so normal rendering cannot
distinguish a phase-aligned cycle from prefix or full-window fallback.

## 11. Resampling, smoothing, and rendering

For every non-empty extracted range, the DSP oscilloscope:

1. Linearly resamples Mid to 2048 points.
2. Linearly resamples Side to 2048 points.
3. Applies a Tukey taper with `alpha = 0.03` and `strength = 0.35` to Mid, and
   to Side only while Side display is enabled. Strength blends the Tukey weight
   with unity:

   ```text
   gain = (1 - strength) + strength × tukey
   ```

   The default therefore leaves an endpoint gain of `0.65`; it softens the
   seam without forcing both endpoints to zero.
4. Applies frame-to-frame EMA:

   ```text
   output = smoothing_factor × previous
          + (1 - smoothing_factor) × current
   ```

The app default smoothing factor is `0.4`. The EMA blends output sample
positions even when consecutive frames used different crop geometry. It can
reduce visible jitter, but it cannot make an invalid anchor correct.

Side conversion and resampling still run when Side display is disabled. The
hidden Side output decays toward zero through the same EMA.

The UI then:

- emits one point per DSP frame when the view is at least 2048 pixels wide;
  otherwise it makes min/max pairs for pixel-width buckets;
- clamps waveform samples to `[-1, 1]` and maps them directly to the fixed
  full-scale display range; it applies no peak-based vertical gain;
- draws Side stroke first (when visible);
- fills Mid only toward the true polarity zero (`data_y = 0` → plot midline),
  using shared `app/src/components/area_fill.rs::AreaFill` triangle strips and
  legacy fill alpha (`0.05`). Three `Arc<Mesh>` slots retain their vertex/index
  buffers; only `Arc::get_mut`-accessible slots are rewritten, with independent
  temporary storage if all are retained. Direct vector clears and exact
  reservation preserve capacity after warm-up. The fill remains O(N), with
  about 64 bytes per screen point per slot. Min/max buckets can emit two points
  per logical width point, so a 1512-point-wide view can retain up to about
  567 KiB across three slots (3024 screen points), subject to source density.
  egui still copies the mesh during tessellation;
- draws Mid stroke on top of that fill;
- shows only frequency and note as the lock label.

The fixed vertical scale keeps weak or fallback data visibly weak. It does not
create horizontal phase drift and preserves the delivered waveform's amplitude
relative to full scale.

## 12. State and reset matrix

| Event | Pitch state | Oscilloscope state |
|---|---|---|
| new `Analyzer` | fresh filters/histories; PLL 20 Hz/phase 0; no sticky crossing | zeroed previous output |
| empty delta | unchanged; cached result returned with `cycle_start=false`; same-cycle scalar metadata is refreshed without a Pitch lane | no processing; module publishes cached output `Held(NoNewAudio)`; its bus reason becomes `ProviderStarve` after 250 ms of consecutive empty provider cycles |
| provider epoch change | detector reconstructed before processing; histories/filters/PLL/crossing reset | analyzer reconstructed; previous EMA/output reset; bus lane history reset |
| sample-rate change | detector reconstructed; all pitch state reset | previous EMA buffer preserved |
| `pitch_window_size` change | detector reconstructed; all pitch state reset | previous EMA buffer preserved |
| smoothing change | pitch preserved | alpha changes; previous output preserved |
| Side visibility change | pitch preserved | UI hides Side immediately; hidden Side samples decay toward zero through EMA, so re-enable does not restore the old Side trace |
| any user module enabled/disabled | unchanged; every chronological delta is still ingested | follows only the Oscilloscope feature state |
| Low-End Coherence enabled/disabled | unchanged; Side/fused evidence cannot enter this owner | unchanged; optional L/R bank is constructed/dropped independently |
| no retained signal | sticky crossing cleared | no explicit reset |
| Pitch period below 4 samples or history shorter than 4 | sticky crossing cleared | independently treats periods of at least 2 samples as usable |
| sticky crossing rejected or outside current history/~2T range | sticky crossing cleared; newest-to-oldest fallback scan may establish another | no direct mutation |
| oscilloscope period below 2 samples or non-finite | no pitch mutation | uses `FullWindow::InvalidPeriod` |
| oscilloscope feature disabled/re-enabled | unchanged and still ingesting | previous EMA buffer preserved |

The asymmetric reset on sample-rate or pitch-window changes can briefly blend a
fresh pitch epoch with an old display buffer.

Pitch cannot be disabled through `FeatureMap`: there is no public Pitch lane or
toggle. This removes the former chronology fence and rebuild-on-re-enable path.
The service consumes every non-empty chronological delta exactly once even
when Oscilloscope and Low-End Coherence are both hidden. Low-End Coherence has
its own feature-transition allocation: disabling drops its complete L/R bank;
re-enabling constructs empty histories and never resurrects its prior F0.

A provider epoch transition is different: it reconstructs both synchronous
modules and resets data-bus generation/source history. Current provider epochs
cover committed restart/device/native-channel transitions. A same-device
nominal-rate change does not cause that reset; the modules continue using the
configured rate until a separate configuration path changes `AudioConfig`.

## 13. Tunables: effective, dormant, and unavailable

Production `Analyzer` always constructs Pitch with `PitchConfig::default()`.
Only sample rate and pitch_window_size affect the production Pitch detector.
If Low-End Coherence is enabled, those two settings also reconstruct its
separate L/R evidence and comparison histories.
AudioConfig.true_peak_quality is also a configuration field, but it selects
the separate loudness true-peak reconstruction and has no pitch or oscilloscope
effect.

| Setting | Current effect |
|---|---|
| `AudioConfig.sample_rate` | pitch/phase periods and window coverage; changing it reconstructs pitch |
| `AudioConfig.pitch_window_size` | original-rate phase/polarity history; contributes to provider size through `max(pitch_window_size, fft_size, spectrum_window_size)` but controls it only while largest; does not change 4096 pitch FFT length |
| `AudioConfig.smoothing_factor` | oscilloscope EMA; not pitch PLL smoothing |
| `AudioConfig.show_side_channel` | Side taper/output visibility; not F0 input |
| AudioConfig.true_peak_quality | no pitch/oscilloscope effect; reconstructs the loudness true-peak grid |
| `AudioConfig.waveform_mode`, Waveform grid/history fields | no pitch/oscilloscope effect; select a separately retained raw L/R/M/S extrema view |
| pitch 20–500 Hz range | effective, construction-only default |
| pitch 10/500 Hz filters | effective, construction-only default |
| pitch FFT length 4096 | effective, construction-only default |
| `hop_len = 512` | stored but does not schedule production analysis |
| decimation factor 16 | dormant because decimation is disabled |
| `pll_smooth_factor = 0.8` | inert with the default zero-threshold fixed transfer policy |
| `pll_relock_factor = 1.0` | effective as direct measurement transfer |
| scorer thresholds | effective but hardwired to `FundamentalScorerConfig::default()` by current `PitchDetector` wiring |
| polarity thresholds | effective but hardwired to `PolarityScorerConfig::default()` by current `PitchDetector` wiring |
| Tukey `alpha = 0.03`, `strength = 0.35` | effective; separate clamped setters exist but neither is an app setting |
| waveform-asymmetry rejection | not implemented |
| independent polarity sum threshold | not implemented |
| lock-validity/freshness threshold | not implemented |
| Low-End beta / harmonic count / comparison cutoff | private fixed constants; no runtime controls |

`PitchConfig` fields are construction-only in production. Scorer and polarity
configurations are not injected through it: changing those thresholds currently
requires code/wiring changes. None of these controls form an app runtime tuning
surface.

## 14. Diagnostics and what they prove

The existing opt-in bounded capture observes the Analyzer boundary. It records
the first available contiguous rolling window plus that boundary's delta, every later exact
delta, output identity, callback cadence, effective configuration, and typed
pitch-sync observations.

This recorder is in-memory and bounded, not a whole-session recorder. Defaults
are 600 callbacks and 64 MiB, with hard bounds of 10,000 callbacks and 128 MiB.
Capture schema v3 stores the first accepted boundary's `stream_epoch` in the
session manifest and records contiguous-only rolling-window reconstruction. A
later boundary with a different epoch stops the recorder with
`StreamDiscontinuity` before that boundary is copied, so the first available
window and later deltas always describe one PCM timeline. It also stops at its
bounds or before an `AudioConfig` change and writes only after capture ends.
The loader continues to accept schema-v1/v2 captures: v1 represents its
unknown epoch as `None`, while v1/v2 replay their historical zero-padding
window rule to retain stored hashes. The current writer emits only schema v3
and rejects attempts to re-emit older captures.

The separate app-level session recorder preserves whole normalized provider
callbacks in `artifacts/recordings/<session-id>/` without retaining the
session in RAM. Its bounded callback handoff streams PCM and event chunks to a
writer thread, records provider epochs plus app analyzer-input boundaries, and
restores the captured configuration and feature map for replay. Numbered names
are the recorder's default. The five Git-tracked phase-lock fixtures
(`Drown`, `WeirdOdd`, `Firestarter`, `Grown`, and `BackItUp`) live in
`artifacts/captured-sessions/`, where each capture has a strict replay gate.
The pitch-specific bounded capture retains richer pitch and oscilloscope
observation rows for analysis at the Analyzer boundary.

Important observations include:

- F0 present or a typed missing reason;
- PLL update/hold/absence action, phase before/after, and wrap;
- applied polarity snap source (`sticky` or fallback `scan`), or an explicit
  deferred large same-note correction with its circular correction size,
  fallback rising crossing/rejection counts, and only the first retained
  rejection detail;
- oscilloscope acquisition, phase-aligned, prefix, full-window, or hold route;
- coarse pitch and oscilloscope elapsed nanoseconds.

For the missing-pitch distinction specifically, the Analyzer publication path
records `OscilloscopeSyncOutcome::HeldPrevious` with
`OscilloscopeHoldReason::PitchMissing`. A direct legacy
`process_observed(..., None, ...)` call still records
`OscilloscopeSyncOutcome::FullWindow` with
`OscilloscopeFullWindowReason::PitchMissing`, because that API still performs
the full-window fallback.

`PEAKTRACE_PITCH_CAPTURE_EXPECTED_F0_HZ` is capture annotation only. It is not
fed into DSP and does not make the detector “expect” that frequency.

Per-candidate raw/final scorer traces and passive harmonic sum/mean evidence are
ephemeral outputs of attributed offline replay. The live capture writer does
not serialize them.

Separate bus health telemetry answers cadence and handoff questions, not pitch
correctness. Its one-/five-second fixed accumulators report actual/target render
Hz, per-lane fresh/held/skipped reasons, p50/p95 lane process time, settlement
and consumption misses, component drops, overruns, and maximum same-epoch
source staleness. Total DSP timing includes the out-of-band Pitch service;
stage-level Pitch p50/p95 comes from `dsp.pitch.service_total`, not a synthetic
lane. The overlay's `worst <lane> <%> budget` remains a user-facing lane's p95
divided by the whole frame budget. Its DSP/provider/render/mixed label is a
heuristic, not evidence that the chosen F0 or phase anchor is correct. Optional
aggregate JSONL output uses a bounded background writer; `timing drops N`
means writer records were dropped, not audio or Analyzer frames.

The offline rendered-cycle oracle can measure the delivered one-cycle waveform,
including coherence, separate half-cycle sums and means, and normalized seam
error. For a tapered buffer, seam error compares the nearest edge samples whose
known Tukey weight is safe to undo; it is not the trivial zero-to-zero value
introduced by the taper itself.

The ignored `oscilloscope_pitch_sync_replay` report has a P5A-A1
anchor-to-render correlation. For every typed phase-aligned or prefix crop it
reconstructs the exact raw weighted Mid/Side source range from the capture
window, fits it without a Tukey taper, and compares that fit with the
delivered-buffer fit. It reports:

- raw crop anchor displacement and raw-to-delivered phase displacement, each
  classified as aligned, quadrature, or inverted;
- raw/delivered one-cycle coherence, polarity disagreement, and normalized seam
  error;
- the nearest baseline-centred raw rising-crossing error around the declared
  crop start; and
- the longest stable problematic ranges keyed by replay callback ordinal and
  `source_end_frame`.

The same report also runs a test-owned P5B final-wave shadow. It first proves
the frozen P5A baseline buffer hash from exact crop → linear resample → Tukey →
EMA reconstruction. It then advances each candidate state through every
callback, including baseline fallback, and compares static phase/polarity with
the adjacent final-buffer displacement. The report itself never feeds a result
into DSP; the runtime's separately guarded route is recorded as `Template`,
`Latest`, or `Previous`. These reports separate a bad raw anchor from
deformation introduced later by resampling, tapering, and EMA; they do not
prove the musically correct F0 or long-term lock.

The rendered-cycle oracle and the P5A-A1 correlation do not prove:

- the musically correct F0;
- long-term temporal lock;
- the correctness of the raw phase anchor;
- provider frames lost before the Analyzer boundary.

Synthetic fixtures remain useful for deterministic math, codec, replay, and
invariant tests. They are insufficient as the product-correctness oracle for
real mixed music. The app-level whole-session recorder and a reviewed,
user-annotated corpus provide that missing evidence layer. The five named
captures above are the current CI corpus; additional terminal local captures
require an explicit deterministic assertion before the strict replay gate can
pass. Because this gate evaluates the delivered buffer, its current limits are
calibrated to both production Tukey defaults (`alpha = 0.03`, `strength =
0.35`). A taper change must be replayed and reviewed even when Pitch, PLL, and
crop behavior are bit-identical. See
[Agent Loop and Evidence Selection](agent_loop.md).

## 15. Investigation map

Primitive math contracts are also exercised by `dsp/tests/utils_contracts.rs` and
its `dsp/tests/utils/` modules: DC-aware display-cycle phase/coherence/polarity,
decimator sample selection and configuration-preserving reset, window and
interpolation oracles, explicit polarity thresholds, and reassigned peaks.
`dsp/src/utils/contract_tests.rs` checks private scorer/projection/PLL state
interfaces; adjacent solver and adapter tests cover pivoting and absolute
complex magnitudes. Boundary fixtures check unsaturated polarity scores,
relock completion strictly within one hertz, exact candidate storage capacity,
magnitude/error precedence between competing harmonic peaks, zero-score
confidence, the central display-frame half assignment, and spectral prefix/range
handling. Exact ties keep the lower F0, or the first equally supported harmonic
peak; note snapping chooses the higher equidistant note. Private display-cycle
helpers preserve the fit's amplitude floors and both rounded sum/mean checks.
The latter can disagree at half sizes 21 and 57, so neither is redundant.
These deterministic tests supplement the recorded-session
gate above and do not establish raw-display lock on mixed music.

Start with the visible symptom, then inspect the narrowest owning boundary.

| Symptom | Inspect first | Relevant facts |
|---|---|---|
| correct delivered frequency label, running waveform | measurement freshness, then osc route and crop indices | held versus measured F0, `PrefixFallback`/`FullWindow`, phase, period, window coverage |
| stable delivered label, sideways drift | measurement freshness, crossing snaps, then crop geometry | held versus measured F0, sticky/scan source, crossing index, phase before/after, crop start/length, EMA |
| waveform begins on wrong polarity | oscilloscope route plus replay-only raw-Mid template evidence | baseline crop versus candidate, fitted polarity, independent two-half sum/mean checks, and final-buffer continuity; the pitch crossing scorer remains a separate filtered-Mid input |
| weak/interfered bass selects badly | reassigned peaks and production scorer | Mid cancellation, top-12 truncation, H1/H2 gate, direct-peak-only candidates, gain-dependent continuity |
| bass disappears between notes | evidence classification and retained history | missing evidence versus signal absence, sticky clear, cached/held frequency |
| app feels laggy | frame-clock and one-second bus health, then delivered delta and work per stage | actual/target Hz, worst lane budget share, overruns, provider-empty cycles, FFT/scorer cadence, allocations |
| only one analyzer drops or desynchronizes | lane freshness/reason/source age, then provider accounting | distinguish gate/dependency/drop policy from shared upstream transport; Analyzer PCM cannot reconstruct dropped source audio |
| time scale looks wrong after a hardware rate change | check the configured sample rate and provider epoch | a committed restart starts a new epoch. A same-device nominal rate change alone can escape detection. |

Counts are evidence about branches and workload, not correctness by themselves.
For example, fewer F0 transitions do not prove a steadier rendered waveform.

### Recommended trace order for one problematic range

```mermaid
flowchart LR
    A["1. provider delta<br/>frames + cadence"]
    B["2. filtered-Mid signal<br/>and reassigned peaks"]
    C["3. attributed offline replay<br/>every F0 candidate + sum/mean"]
    D["4. selected/held frequency<br/>and evidence reason"]
    E["5. phase advance<br/>and crossing snap"]
    F["6. osc crop route<br/>start + length"]
    G["7. delivered waveform<br/>oracle + manual verdict"]

    A --> B --> C --> D --> E --> F --> G
```

Do not skip from an internal F0 metric directly to visual approval. The
Analyzer handoff, phase reference, crop route, and presentation can each
invalidate the expected display independently.

## 16. Complexity and allocation pressure

For `D` new frames, history capacity `H`, FFT length `F = 4096`, and selected
period `T`:

- filtering and ingest: `O(D)`, plus bounded original-rate history movement up
  to `O(H)`;
- once the FFT history is full, its append can shift `O(F)` samples once per
  512-frame ingest chunk (or overwrite directly for an input at least `F`);
- spectral reassignment: two `O(F log F)` FFTs per nonempty Analyzer dispatch
  after warm-up;
- peak finding/scoring: bounded frequency-bin scans, sorting, and candidate
  scoring;
- low-band corroboration: only after a selected `<=60 Hz`, `<=0.55`
  confidence spectral result; bounded reverse scan of the existing `H = 4096`
  filtered-Mid samples plus at most two existing half-cycle validations per
  plausible adjacent-rise pair;
- signal-presence check: `O(H)`;
- normal crossing search: bounded to roughly `2T`;
- rejected crossing validation can approach the number of rising candidates
  multiplied by a half-period scan;
- oscilloscope conversion and extraction: `O(N)`; the fixed weighted Mid/Side
  conversion normally performs an avoidable normalization square root per
  frame even though equal weights reduce algebraically to ordinary Mid/Side;
- two 2048-point resamples and EMA: `O(2048)`.

FrequencyEstimator histories, FFT buffers, spectrum magnitudes, local maxima,
and the Pitch-owned reassigned-peak output are allocated once at construction. The
last three add `O(F)` persistent scratch, then retain their addresses and
capacity across analysis calls. Peak and candidate ordering uses in-place
unstable sorts with deterministic tie/order rules matching the former stable
sort results. The production scorer bound (12 peaks × one divisor) uses a
fixed inline candidate array.

Two compatibility exceptions remain outside the production Pitch call path.
The public `SpectralReassignment::analyze_peaks` API must allocate its owned
`Vec`; Pitch calls `analyze_peaks_into` with its persistent buffer instead. A
directly constructed non-default `FundamentalScorer` whose attempted candidate
count exceeds 12 uses a heap-backed fallback so its public unbounded
configuration keeps the existing result semantics.

The oscilloscope allocates raw Mid/Side scratch and two fixed 2048-point
resample buffers at construction, then resamples into those buffers. The UI
downscales Side even when hidden, clones each visible screen-point vector for
egui line shapes, formats a new label string, and can grow its persistent point
buffers for wide views. `AnalysisDataBus` adds no per-cycle maps or payload
clones: lanes/reports are fixed arrays, and the `AnalysisResults` compatibility
view borrows the oscilloscope's previous-output buffer.

Pitch and oscilloscope run sequentially on Analyzer dispatch and take no
explicit lock. Their configured steady processing paths do not allocate after
construction, but the frame-clock thread is not the provider callback thread
and this is not automatically realtime-safe: cycle frequency, FFT work,
candidate rejection scans, and memory movement still determine cost. Provider
epoch/config transitions are rare-path exceptions that reconstruct stateful
analyzers and may allocate. The optional Low-End bank adds two reassignment
analyses (four FFT executions), bounded exact-frequency projections, and
reserved L/R histories only while its feature is enabled; its steady-state
buffers retain their construction-time capacities and take no lock.
