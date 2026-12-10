# Spectrogram Development Learning Guide

**Created**: 2026-04-08
**Updated**: 2026-11-22

## Table Of Contents

- [Who This Is For](#who-this-is-for)
- [Glossary](#glossary)
- [Mental Model](#mental-model)
- [Pipeline At A Glance](#pipeline-at-a-glance)
- [Load-Bearing Rules](#load-bearing-rules)
- [Module 1: Input — Mid Extraction And Delta-Only Ingest](#module-1-input--mid-extraction-and-delta-only-ingest)
- [Module 2: Worker Thread And Sample Queue](#module-2-worker-thread-and-sample-queue)
- [Module 3: Ring Buffer, Hop Scheduling, Backlog](#module-3-ring-buffer-hop-scheduling-backlog)
- [Module 4: Common-Center Alignment](#module-4-common-center-alignment)
- [Module 5: Three-Band Architecture](#module-5-three-band-architecture)
- [Module 6: Windowing, FFT, Useful Bins](#module-6-windowing-fft-useful-bins)
- [Module 7: Reassignment](#module-7-reassignment)
- [Module 8: Peak Selection And Soft-Peak Weighting](#module-8-peak-selection-and-soft-peak-weighting)
- [Module 9: Tonal And Attack Confidence](#module-9-tonal-and-attack-confidence)
- [Module 10: Presence Curves And Merge Weights](#module-10-presence-curves-and-merge-weights)
- [Module 11: Body And Attack Layers](#module-11-body-and-attack-layers)
- [Module 12: Gaussian Deposition](#module-12-gaussian-deposition)
- [Module 13: Composing Body + Attack](#module-13-composing-body--attack)
- [Module 14: Temporal Decay](#module-14-temporal-decay)
- [Module 15: Display Mapping](#module-15-display-mapping)
- [Module 16: Circular Grid, Snapshot, Telemetry](#module-16-circular-grid-snapshot-telemetry)
- [Module 17: Renderer — Downsample, Color, Upload, Scroll](#module-17-renderer--downsample-color-upload-scroll)
- [Constants Reference](#constants-reference)
- [Artifact Guide](#artifact-guide)
- [Code Reading Order](#code-reading-order)
- [Final Practical Advice](#final-practical-advice)

---

## Who This Is For

A Rust-literate developer who is **not** a DSP specialist. The guide follows the signal path from audio input to visible waterfall, explaining each block's purpose, its code location, tuning knobs, and what breaks when you change it.

Source files described:

- DSP engine: `dsp/src/modules/spectrogram.rs`
- Per-cycle publication and identity: `dsp/src/data_bus.rs`,
  `dsp/src/analyzer.rs`
- Perf trap ids: inline `::perf::trap!` call sites in `dsp/src/analyzer.rs`, `dsp/src/modules/spectrogram.rs`, and `app/src/components/spectrogram_component.rs`
- DSP constants: `dsp/src/dsp_consts.rs`
- Scale helpers: `dsp/src/utils/dsp_helper.rs`
- Renderer: `app/src/components/spectrogram_component.rs`
- App frame pacing: `app/src/frame_clock.rs`, `app/src/lib.rs`

> Current state matches the codebase as of **2026-11-22**. The current path is
> a three-band worker pipeline with DSP-owned display mapping, a borrowed
> circular-grid snapshot, source provenance carried through the asynchronous
> queue, center-aligned hop-scoped raw-stereo clip provenance and an index-aligned
> marker side-channel, a consumer-side epoch fence for ready/in-flight slots,
> queue-bounded allocation-free Mid ingest, applied-worker timing and fixed-size
> causal queue/hop/ready accounting in the data bus, and a separate bounded,
> perf-recording-only correlated handoff probe, a default `256`-frame hop
> (`~187.5` internal columns/s
> at 48 kHz), provider-paced bus publication, scroll-paced partial texture
> updates, and app-owned 120 Hz focused / 60 Hz background frame pacing.

---

## Glossary

Line numbers refer to `dsp/src/modules/spectrogram.rs` unless a different file is named.

| Term | Definition | Code location |
|------|------------|---------------|
| Attack | Freshly rising energy — note starts, hits, clicks, rapid spectral motion | `BandColumnLayers.attack`; summed in `MergePolicy::compose_layers` |
| Attack confidence | Per-bin belief in "this is a fresh onset" (0..1) | `BandAnalyzer.attack_confidence` |
| Bilinear deposition | V12 method: 2-row split. Replaced by Gaussian in V14 C3 due to companion line artifact | — (removed; current path is `accumulate_gaussian`) |
| Body | Stable sustained energy forming the main ridge of a held sound | `BandColumnLayers.body` |
| Body cap | Limiting attack overlay relative to body to prevent ghost ridges | `MergePolicy::compose_layers` sustain cap / overlay |
| Column | One vertical time-slice of the spectrogram | `SpectrogramEngine::process_next_column` |
| Column counter | Monotonic u64 tracking columns written in the current stream epoch | `Spectrogram.column_counter`; incremented by `drain_ready_columns()`, reset with the grid on epoch change, and exposed on `SpectrogramSnapshot` |
| Clip marker | Optional low/mid/high display rows for a column whose `common_center`-aligned raw-stereo hop clipped | `SpectrogramColumnClipMarker`; `Spectrogram.clip_markers` |
| Common center | Temporal alignment point shared by all band windows | `FrameSchedule.common_center`; computed by `stage_schedule_frames()` |
| Crossover | Region where multiple bands could plausibly represent the same frequency | `MergePolicy::weights_for` presence + membership blend |
| Display unit | Renderer-facing normalized 0..1 value after DSP mapping | `SpectrogramGridDomain::DisplayUnit`; `get_snapshot()` sets `grid_domain` |
| FFT | Fast Fourier Transform — time-domain → frequency-domain | — |
| FFT bin | One frequency bucket from the Fourier transform | index `k` in `BandAnalyzer` (`spectrum`, `bin_energy`, `process_bin`) |
| Gaussian deposition | V14 C3: 3-row bell-curve kernel for sub-pixel frequency placement | `accumulate_gaussian` |
| Hop | Time step between successive spectrogram columns (in samples) | `SpectrogramRuntime.hop_size`; `Spectrogram.hop_size`; snapshot `hop_size` |
| Instantaneous frequency | Refined per-bin frequency estimate via phase analysis (`f_hat`) | `BinFrequencyState.f_hat`, computed by `bin_frequency_state()` |
| Peak lock | Width-aware renderer pooling that preserves thin bright lines during horizontal collapse | `pool_display_unit_block` in `app/src/components/spectrogram_component.rs` |
| Presence curve | Smooth rule defining how much a band is allowed to contribute at a given frequency | `PresenceCurve::weight` |
| Reassignment | Using phase motion to place energy closer to its true frequency | `BandAnalyzer::reassigned_frequency_hz` |
| Render frame | One visible or hidden app clock cycle, identified by `RenderFrameId` | `FrameClockSnapshot.render_id` in `dsp/src/data_bus.rs` |
| Ring buffer | Circular buffer for history without shifting arrays | `SpectrogramEngine.ring_buffer` |
| Sample | One audio value at one time step | mono `f32` samples in `SampleQueue` / written into `ring_buffer` |
| Source position | Audio-domain provenance: monotonic `head_frame`, per-cycle `delta_frames`, and discontinuity `epoch` | `StreamPosition` in `dsp/src/data_bus.rs` |
| Soft peak | Near-peak neighbor bin that gets reduced (not zero) deposition weight | `BandAnalyzer::soft_peak_weight` |
| Tonal confidence | Per-bin belief in "this is stable sustained content" (0..1) | `BandAnalyzer.tonal_confidence` |
| Transient interrupt | V16 bounded headroom above body cap for strong onsets | `MergeTunables.transient_interrupt_*`; applied in `compose_layers()` |

---

## Mental Model

The spectrogram is a **three-lens camera** photographing a river of audio:

1. **Three lenses** (bands) capture the same moment from different perspectives — low (steady, high-resolution), mid (bridging), high (fast-moving).
2. Each lens's photograph is **sharpened** (reassignment moves blurred lines to their true positions) and **filtered** (only peaks and near-peaks are kept, rejecting leakage noise).
3. A **director** (MergePolicy) decides which lens's contribution to use at each frequency, with smooth handoffs at the boundaries.
4. The photographs are painted onto two transparent layers — **body** (the stable image) and **attack** (the action highlights). Attack is capped relative to body to prevent double-exposure.
5. The **developer** (display mapping) converts the raw exposure to a viewable print — logarithmic scaling, noise-floor cleanup, shadow lifting.
6. Old prints **fade** (temporal decay) — brightly exposed prints last longer than faint ones.
7. The prints are placed on a **circular carousel** (ring buffer grid) and viewed through a **window** (renderer) that scrolls smoothly.

When debugging: identify which stage of this pipeline is misbehaving. Ghost lines? Check the director (merge) and the paint (deposition). Missing attacks? Check the highlights (attack overlay) and the filter (peak gating). Haze? Check the developer (display mapping) and the fade (decay).

---

## Pipeline At A Glance

```mermaid
flowchart TD
    A["Stereo delta + StreamPosition"] --> B["Mid extraction (mono)"]
    B --> C["SampleQueue<br/>samples + clip flags + provenance"]
    C --> D["spectrogram-worker thread"]
    D --> E["Ring buffer + hop scheduler"]
    E --> F["Common-center alignment"]
    F --> G["3 bands: Low 4096 / Mid 1024 / High 512"]
    G --> H["Window + FFT + energy"]
    H --> I["Reassignment (phase sharpening)"]
    I --> J["Peak gating + soft-peak weighting"]
    J --> K["Tonal & attack confidence"]
    K --> L["MergePolicy weights"]
    L --> M["Gaussian deposition → body/attack layers"]
    M --> N["Compose body + attack (capped overlay)"]
    N --> O["Display mapping + temporal decay (display-domain)"]
    O --> P["Circular grid + borrowed snapshot<br/>column source position"]
    P --> P2["ModulePublish → AnalysisDataBus<br/>freshness + source + timing"]
    P2 --> Q["Renderer pop + missing-data policy<br/>downsample, color, upload, scroll"]
    Q --> R["Visible waterfall"]
```

**Text summary** (for environments that don't render Mermaid):

```
Stereo delta + StreamPosition
  → Mid extraction (mono)
  → SampleQueue carries samples + hop clip flags + source provenance → worker thread
  → Ring buffer → hop scheduler
  → Common-center alignment
  → 3 bands (Low 4096 / Mid 1024 / High 512)
      → Window + FFT + energy
      → Reassignment (phase-based frequency sharpening)
      → Peak gating + soft-peak weighting
      → Tonal & attack confidence
      → MergePolicy weights
      → Gaussian deposition into body/attack layers
  → Compose body + attack (with body-capped overlay)
  → Display mapping + temporal decay (display-domain, energy-dependent)
  → Circular grid + borrowed snapshot carrying newest-column provenance
  → AnalysisDataBus Spectrogram lane: freshness, source, generation, timing
  → renderer pops once, applies missing-data policy, then downsample/color/upload/scroll
  → Visible waterfall
```

---

## Load-Bearing Rules

These are constraints learned from failed approaches (V6–V11). Violating them has been tried and caused regressions. They are **not** style preferences — they are structural invariants.

1. **Delta-only ingest.** The worker expects chronological new samples. Do not re-feed overlapped windows. The `StreamSamples { window, delta }` provider split exists for this reason — the spectrogram path uses `delta`.
2. **Crossover in `MergePolicy` only.** FFT/deposition code measures; merge code decides ownership. Inlining crossover decisions into per-band analysis caused flicker and ownership fights.
3. **Display mapping in DSP.** The renderer must not convert pixels from energy to dB. DSP owns signal semantics; the renderer owns presentation. Moving mapping to the UI created inconsistency across upload paths.
4. **Three-band architecture is structural.** Low 4096 / Mid 1024 / High 512. Single-band and dual-band variants lost either bass stability or transient clarity (V6–V8).
5. **Attack capped when body present.** Uncapped cross-band attack sums create parallel ridges during sweeps (V11). The cap is in `compose_layers()`.
6. **Peak-only deposition.** Non-peak bins go through soft-peak weighting, not raw deposition. Without peak gating, FFT leakage side-lobes deposit energy at their own reassigned positions, creating ghost ridges (V14 A3).
7. **Preserve source provenance through the worker.** A completed column can
   lag behind the render cycle that drains it. Its bus slot must use the
   column's `StreamPosition`, not the current ingest head. An epoch or
   non-contiguous source head flushes queued chronology before new samples are
   accepted. The consumer also rejects already-ready or late-completing slots
   whose epoch differs from the current cycle; queue reset alone cannot fence
   in-flight work.
8. **Frame pacing is app-owned.** Spectrogram code never requests repaint.
   `FrameClock` opens before provider acquisition and schedules the remainder
   of the 120 Hz focused or 60 Hz unfocused/hidden budget. Focused rendering
   passes the raw remainder to egui. Background scheduling adds back egui's
   prediction before the API subtracts it, preserving the complete idle wait
   even when no presentation/vsync wait occurs.
9. **Bound analyzer-thread ingest storage.** `ingest_scratch` is reserved to
   the worker queue capacity when the worker is built. Oversized input retains
   only the newest queue-capacity frames, matching the queue's bounded
   chronology contract; routine processing never grows this vector.

---

## Stage 4 Algorithm Construction

The private `SpectrogramBypass` shape still documents the isolated Stage 4
algorithm branches, but shipping `Spectrogram::new()` constructs it with
`SpectrogramBypass::default()`. No environment variable or other process-global
input can alter the DSP path. A future Stage 4 experiment must use reviewed,
explicit configuration and deterministic fixtures under a separate plan; it
must not restore a process-global bypass.

---

## Module 1: Input — Mid Extraction And Delta-Only Ingest

### What Problem This Block Solves

The spectrogram needs a single-channel signal that represents the "shared" audio content. It also needs exactly the new samples that arrived since the last call — no overlap, no replay.

### Plain-Language View

Think of a newspaper printing press. The paper (audio) feeds in continuously, and the camera (spectrogram) photographs each new section exactly once. If you rewind the paper and re-photograph, you get duplicated lines. If you try to photograph two lanes (stereo) simultaneously, you need two cameras, doubling cost.

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Functions**: `Spectrogram::process_with_stream_position_publish_timed()`,
`Spectrogram::sync_stream_epoch()`, `Spectrogram::drain_ready_columns()`

### What The Code Is Doing

```rust
pub(crate) fn process_with_stream_position_publish_timed(
    &mut self,
    input: &[f32],
    position: StreamPosition,
) -> TimedSpectrogramPublish<'_> {
    self.sync_stream_epoch(position.epoch);
    let applied_columns = ::perf::trap!("dsp.spectrogram.spectrogram_process_total", {
        let input_frames = input.len() / 2;
        let retained_frames = input_frames.min(self.ingest_scratch.capacity());
        let retained_sample_offset = (input_frames - retained_frames) * 2;
        self.ingest_scratch.resize(retained_frames, 0.0);
        for (dst, frame) in self.ingest_scratch.iter_mut()
            .zip(input[retained_sample_offset..].chunks_exact(2))
        {
            *dst = StereoMatrix::mid(frame[0], frame[1]);
        }
        let retained_position =
            StreamPosition::new(position.head_frame, retained_frames as u32, position.epoch);
        self.worker.push_samples(&self.ingest_scratch, retained_position);
        self.drain_ready_columns(position)
    });

    // Fresh uses the newest accepted column's source position. The returned
    // worker_process_ns sums only columns copied into this snapshot.
    // ...
}
```

1. `sync_stream_epoch()` runs even when the delta is empty. A changed epoch
   clears the grid, head, epoch-local column counter, last-apply timestamp, and
   source provenance in place.
2. Stereo interleaved input is folded to mono Mid via `chunks_exact(2)` and
   `StereoMatrix::mid(L, R)`. Scratch capacity is fixed to the worker queue;
   an oversized delta retains the newest bounded tail.
3. Debug assertions require complete stereo frames and
   `position.delta_frames == input.len() / 2`.
4. Only newly arrived samples and their source position are pushed to the
   worker—no overlap, replay, or render-clock-derived identity.
5. Completed slots are accepted only when their epoch matches the current
   cycle and their source head does not lead the current ingest head. Rejected
   slots are returned to the fixed free-slot pool without modifying the grid
   or contributing timing.
6. `applied_columns.count > 0` publishes `Fresh(snapshot)` with the newest
   accepted column's provenance. `worker_process_ns` is the saturating sum of
   the accepted slots' measured hop costs.
7. No accepted column publishes a held borrowed snapshot:
   `Held(NoNewAudio)` when the input delta is empty, otherwise
   `Held(GateNotReady)`.

Those are facade/module outcomes. When provider input remains empty, the shared
bus normalizes `NoNewAudio` to `ProviderStarve` after `250 ms`; new audio or a
stream-epoch change resets that timer. The normalization does not alter the
held snapshot, generation, or source provenance.

The legacy `Spectrogram::process()` wrapper synthesizes an epoch-0 monotonic
position for tests and compatibility callers. Production uses the explicit
timed API through `Analyzer::process_into_impl()`. The public positioned
wrapper returns only `ModulePublish`; Analyzer additionally adds its measured
enqueue/drain handoff CPU cost to the applied worker cost for the bus
`process_ns`. The existing handoff perf trap remains separately visible, so
worker and analyzer-thread measurements are not silently conflated.

### Why We Chose This

- **Mid (not L or R):** A spectrogram is frequency-over-time. Mid captures the shared tonal content without doubling the pipeline. Side content (differences between L and R) is usually spatial ambience, not useful for frequency analysis.
- **Delta-only:** The worker owns temporal history in its ring buffer. Re-feeding overlap duplicates time content, distorting hop chronology. The dev journal (V7) marks this as a hard constraint after attempts to overlap caused bass smearing.
- **Positioned ingest:** render cadence and audio chronology are independent.
  Carrying `StreamPosition` lets the worker report which source frame actually
  produced a column, even when that column is drained in a later render cycle.
- **Consumer-side epoch fence:** queue and engine reset protect future work,
  but cannot retract a slot that was already ready or whose old-epoch FFT was
  in flight. Filtering every drained slot closes that race deterministically.
- **Pre-sized Mid scratch:** the queue is bounded already, so retaining its
  newest-capacity tail before Mid conversion preserves the same chronology
  without first-frame or catch-up reallocation.

### If You Change This

- **Feeding overlap instead of delta** → duplicated bass lines, smeared attacks, dishonest time axis. The ring buffer would see the same samples twice, creating temporal artifacts.
- **Switching from mid to L or R** → doubled processing cost if you do both channels, or asymmetric representation if you pick only one. Instruments panned hard left would disappear from a right-only spectrogram.
- **Switching from mid to sum (L+R)** → 6 dB louder, changes display calibration. Mid is `(L+R)/2`, keeping the level neutral.
- **Stamping fresh output with the current render ingest head** → understates
  asynchronous backlog and makes staleness telemetry dishonest.
- **Applying a ready slot without checking its epoch** → an old provider
  session can repopulate a freshly reset grid and publish `Fresh` with invalid
  provenance.
- **Growing `ingest_scratch` to arbitrary deltas** → reintroduces allocation
  on the analyzer hot path even though the downstream queue will discard the
  excess.

### Terms To Remember

- **Mid**: `(L + R) / 2` — the center image of a stereo signal.
- **Delta-only ingest**: Only the samples that are genuinely new since the last call.
- **Positioned publish**: A `Fresh` column carries the worker column's audio
  source position rather than the render cycle that happened to drain it.

---

## Module 2: Worker Thread And Sample Queue

### What Problem This Block Solves

FFT + reassignment + merge is computationally heavier than meter updates or
oscilloscope rendering. The app invokes `Analyzer` on its frame-clock thread,
not inside the provider's audio callback; running the complete column pipeline
there would consume the render budget and stall the UI.

### Plain-Language View

Imagine a factory with a conveyor belt (the sample queue) and a specialized workstation (the worker thread). The main assembly line (DSP thread) drops raw materials onto the belt and keeps moving. The workstation picks items off the belt at its own pace, builds the product (a spectrogram column), and places it on an output shelf (the channel of `ColumnSlot`s).

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Types**: `SampleQueue`, `SampleQueueState`, `SpectrogramWorker`,
`ColumnSlot`
**Functions**: `SampleQueue::push()`, `SampleQueue::pop_into()`,
`SpectrogramWorker::new()`
**Config**: `COLUMN_PIPELINE_DEPTH = 48` reusable output slots.

### What The Code Is Doing

```mermaid
sequenceDiagram
    participant DSP as DSP Thread
    participant SQ as SampleQueue
    participant W as Worker Thread
    participant CH as ColumnSlot Channel
    participant Main as Main Thread

    DSP->>SQ: push(mono_samples, clip_flags, StreamPosition)
    W->>SQ: pop_into(sample_scratch, clip_scratch) → source range
    W->>W: ingest samples + clip flags + source range
    W->>W: process_next_column() + take hop clip flag
    W->>CH: send(slot_idx + column provenance)
    Main->>CH: try_recv() → drain_ready_columns()
```

1. **SampleQueue**: A `Mutex`+`Condvar` circular queue. `push()` writes new
   mono samples and same-index raw-stereo clip flags together with their
   first/next source-head coordinates. It
   retains only the newest capacity when one input is too large and advances
   `read_source_head_frame` when overflow discards old samples. Its audio and
   clip rings share the same mutex, wrap copies, overflow discard, and epoch
   reset. `pop_into()` blocks until samples arrive or shutdown, then returns
   both parallel scratch slices, the copied count, and exact `StreamPosition`
   of that copied range.

2. **Discontinuity handling**: If a queue receives a different epoch, it
   discards queued chronology even when the new cycle contains no samples.
   A non-empty non-contiguous range is also discarded before the new range is
   written. This prevents a future worker FFT window from straddling a
   provider discontinuity. The main-thread drain independently rejects
   old-epoch ready slots because queued-state reset cannot cancel work that
   already left the queue.

3. **SpectrogramWorker**: Owns the queue, its immutable cached sample capacity,
   fixed output slots, telemetry, and thread handle. The capacity is computed
   once beside `SampleQueue::new()` and later read from the worker field, so
   per-cycle telemetry does not lock the queue merely to report its bound. It
   spawns a named `spectrogram-worker` that loops:

   - Pop samples plus provenance from the queue
   - Ingest both into the engine's parallel audio/clip rings
   - Trim backlog if falling behind
   - Process columns as long as hops are available and free slots exist
   - Take the column's center-aligned hop clip flag and, when true, select the
     salient per-band peak rows already captured during pre-commit band
     analysis before sending its slot index through a bounded `sync_channel`

4. **ColumnSlot**: Pre-allocated `Vec<f32>` of grid height plus
   backlog/process telemetry and `source_position`. `SpectrogramWorker`
   constructs a fixed 48-slot pipeline.

5. **Applied-column timing**: `ColumnSlot.process_ns` is the worker's complete
   hop cost. The drain sums that field only for accepted current-epoch slots;
   stale slots contribute neither content nor bus timing.

6. **Causal ledger**: `SpectrogramTelemetryAtomic` keeps cumulative fixed
   counters for input/accepted/discarded frames, hops
   due/scheduled/processed/dropped/trimmed, slot starvation, ready results
   produced/applied/rejected/send-failed/queued, backlog, and in-flight work.
   Related mutations are grouped by a non-blocking publication protocol:
   `begin_causal_write()` increments an active-writer count, the writer updates
   its counters with relaxed atomics, and the guard's `Drop` advances an
   acquire/release completion counter before releasing the active count.
   Writers never wait for one another. The completion RMW chain publishes
   overlapping writers through the last writer to leave, while the reader
   retries if any writer is active or the completion count changes around its
   relaxed field loads. Thus each accepted boundary is coherent without adding
   a mutex or spin loop to worker-side accounting.
   `process_with_stream_position_publish_observed()` takes coherent snapshots
   before and after the normal ingest/drain path and returns their cycle
   boundary without changing queue or worker scheduling.

7. **Shutdown**: Setting the `shutdown` atomic and notifying the condvar causes
   the worker to exit. The `Drop` implementation joins the thread.

### Why We Chose This

- **Dedicated thread** keeps column FFT/merge work out of the app's
  acquire/analyze/render clock cycle. Provider callbacks independently write
  their audio ring and never run this worker pipeline.
- **Pre-allocated slots** (`ColumnSlot::new(grid_h)`) avoid per-column heap allocation in the hot path, honoring the zero-allocation constraint.
- **`sync_channel`** provides bounded backpressure. If all mode-selected slots are in flight and none are free, the worker simply stops processing until the consumer drains.
- **`Mutex+Condvar` over lock-free**: For a single-producer single-consumer audio queue, the condvar wake-up pattern is simple and correct. The lock is held only briefly.
- **Parallel provenance storage** adds fixed scalar state, not a per-sample
  object allocation. Queue and engine positions advance with the same copies
  and overflow arithmetic as the audio.
- **Two epoch fences are required**: the queue/engine fence prevents new mixed
  windows, while the ready-slot fence prevents already-produced or in-flight
  old columns from crossing into the new display epoch.

### If You Change This

- **Removing backlog trimming** → spectrogram falls further and further behind live audio. Old columns pile up; the display shows stale history.
- **Increasing `COLUMN_PIPELINE_DEPTH`** → more memory usage, longer worst-case lag between worker producing a column and consumer displaying it. But more resilience to temporary consumer stalls.
- **Decreasing `COLUMN_PIPELINE_DEPTH`** → columns dropped under load when the consumer can't drain fast enough. Visual stuttering.
- **Removing the worker thread** → FFT processing happens in the DSP callback, causing audio glitches when the spectrogram falls behind.
- **Using `mpsc::channel` instead of `sync_channel`** → unbounded queue, potential memory growth during sustained load.
- **Keeping queued samples across an epoch/head discontinuity** → one FFT
  window can combine unrelated provider sessions and receive a false timestamp.
- **Filtering only the queue, not ready slots** → a completed old-epoch column
  can still mutate the cleared grid or trip the data-bus provenance assertion.

### Terms To Remember

- **SampleQueue**: Thread-safe circular buffer carrying mono samples plus same-index raw-stereo clip flags from DSP to worker.
- **ColumnSlot**: Pre-allocated pixel buffer that circulates between worker and consumer.
- **Pipeline depth**: How many columns can be in-flight simultaneously.
- **Source epoch**: Discontinuity generation that prevents positions from
  different provider sessions being treated as one continuous timeline.

---

## Module 3: Ring Buffer, Hop Scheduling, Backlog

### What Problem This Block Solves

The worker needs to remember enough audio history to fill the largest FFT window (4096 samples for the low band), and it needs to decide when the next time-slice is ready.

### Plain-Language View

Think of a circular tape loop. New audio writes onto the tape at the write head. When enough tape has passed since the read head, the system says "we have enough for one more FFT frame." If the write head races ahead, the system fast-forwards the read head to stay close to real time.

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Type**: `SpectrogramEngine`
**Functions**: `ingest_mono_samples()`, `available_hops()`,
`trim_backlog()`, `next_column_source_position()`
**Helper**: `spectrogram_ring_capacity()` —
`(max_window + hop*128).next_power_of_two()`

### What The Code Is Doing

```rust
// spectrogram_ring_capacity()
fn spectrogram_ring_capacity(max_window_size: usize, hop_size: usize) -> usize {
    (max_window_size + hop_size * 128).next_power_of_two()
}
```

The capacity must be a power of two for efficient `& mask` wrapping instead of `% capacity`.
`ingest_mono_samples()` writes incoming audio into the ring with two block copies (tail + wrapped segment) and applies overflow adjustment once after the write.

```rust
// available_hops()
fn available_hops(&self) -> usize {
    let available = self.available_samples();
    let window_size = self.runtime.max_window_size();
    if available < window_size { 0 }
    else { 1 + (available - window_size) / self.runtime.hop_size }
}
```

One hop becomes available once `max_window_size` samples exist. Each additional `hop_size` samples adds one more.

The current `RealtimeDefault` profile uses a `1024`-column grid and normalizes
`hop_size` to `256` frames. At 48 kHz:

```text
internal columns/s = 48_000 / 256 = 187.5
visible history    = 1024 × 256 / 48_000 ≈ 5.46 s
```

`spectrogram_ring_capacity(4096, 256)` rounds to `65,536` mono `f32` values.
The facade sizes its Mid ingest scratch to that queue capacity, adding
`256 KiB` in the default profile. A `2 MiB` facade scratch corresponds to a
`2048`-frame hop (`524,288` values), not the current realtime default.

This is the worker's internal column cadence, not the Spectrogram lane's bus
fresh rate. One Analyzer/provider cycle can drain and apply multiple ready
columns but publishes only one lane result. Under steady continuous audio,
internal production is faster than the app's 120 Hz polling cadence, so bus
`Fresh` is normally provider-paced at no more than one publish per cycle.

```rust
// trim_backlog()
fn trim_backlog(&mut self) -> usize {
    let available_hops = self.available_hops();
    let max_backlog_hops = self.max_backlog_hops();  // clamped 8..32
    if available_hops <= max_backlog_hops { return 0; }
    let dropped = available_hops - max_backlog_hops;
    self.read_pos = advance_ring_pos(
        self.read_pos, dropped * self.runtime.hop_size, self.ring_mask);
    self.read_source_head_frame = self.read_source_head_frame
        .saturating_add((dropped * self.runtime.hop_size) as u64);
    self.reset_analysis_history();
    for _ in 0..dropped { self.pending_hop_clip_flags.pop_front(); }
    dropped
}
```

`max_backlog_hops()` returns
`(max_window_size / hop_size).clamp(8, 32)`. If more hops are pending than
this limit, the oldest are dropped so the display stays close to real time.

Both trimming and internal ring overflow invalidate analysis history through
`reset_analysis_history()`. Previous spectra, energy/confidence, peak evidence,
band layers and display persistence refer to adjacent hops; they must not cross
skipped audio. The reset retains queued samples, source/epoch cursors and
surviving clip flags. Its first retained frame uses the established no-history
frequency fallback; the next contiguous frame resumes phase reassignment.
`gap_tests.rs` checks fresh-engine bit identity at both frames for deterministic
41.2/100/440 Hz tones, multiple trim sizes and rates, overflow, and no-op trims.

The engine advances source coordinates with the ring pointers. For the next
available column:

```text
column_source_head =
    read_source_head_frame + max_window_size - 1
column_source_delta = hop_size
column_source_epoch = current engine epoch
```

`read_source_head_frame` advances by every overflow drop, backlog-trimmed hop,
and processed hop. A changed epoch or non-contiguous first source head calls
`reset_stream_state()` before ingest, resetting the ring cursors and every
band's phase/history state so reassignment never crosses that boundary.

### Why We Chose This

- **Power-of-two ring** — bitwise masking is faster than modular division in the inner loop.
- **Backlog cap** — prevents unbounded drift. Without it, a slow consumer would display audio from seconds ago.
- **Clamp 8..32** — 8 minimum prevents premature drops during brief CPU spikes. 32 maximum prevents excessive latency.
- **Coordinate/ring lockstep** — backlog drops intentionally advance source
  position with the read cursor, so the later column reports its real age
  instead of pretending dropped hops were processed.

### If You Change This

- **Smaller `hop_size`** → more columns per second, smoother time motion, more CPU, more backlog risk. The current default hop of 256 at 48 kHz is 187.5 internal columns/second; halving it to 128 would produce 375.
- **Larger `hop_size`** → fewer columns, stepped/coarse time motion, attacks look blockier.
- **Shrinking ring capacity** → not enough history for the low-band 4096-sample window, corrupt FFT results.
- **Changing backlog clamp range** → too low drops normal processing; too high allows unacceptable display delay.
- **Advancing a ring cursor without its source cursor** → corrupted staleness,
  false continuity, and wrong epoch attribution.

### Terms To Remember

- **Ring buffer**: Circular array where `write_pos` and `read_pos` chase each other.
- **Hop**: Number of samples the read position advances per column.
- **Backlog trim**: Safety valve that drops old hops to keep the display current.
- **Column provenance**: The source head/epoch of the newest sample covered by
  the largest aligned analysis window for that column.

---

## Module 4: Common-Center Alignment

### What Problem This Block Solves

The three bands have different window sizes (4096, 1024, 512). If each band starts its window at the same `read_pos`, their temporal centers differ, causing the same transient to appear at different times in different bands.

### Plain-Language View

Imagine three photographers with different lens lengths standing in a line. The one with the longest lens (low band, 4096) looks farther back in time. If they all point straight ahead from the same position, they're photographing different moments. Common-center alignment says: "Everyone look at the same moment. Shorter lens, step forward. Longer lens, step back."

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Function**: `SpectrogramEngine::stage_schedule_frames()`, invoked by
`process_next_column()`

### What The Code Is Doing

```rust
// stage_schedule_frames()
let common_center = advance_ring_pos(
    self.read_pos,
    self.runtime.max_window_size() / 2,    // 4096/2 = 2048
    self.ring_mask,
);
let frame_start_by_band = std::array::from_fn(|band_index| {
    retreat_ring_pos(
        common_center,
        self.bands[band_index].spec.window_size / 2, // 4096/2, 1024/2, 512/2
        self.ring_mask,
    )
});
FrameSchedule {
    common_center,
    frame_start_by_band,
}
```

**Step by step:**
1. Compute `common_center` at `read_pos + max_window/2` — this is the temporal midpoint of the longest window.
2. For each band, compute `frame_start = common_center - band_window/2`.
3. This guarantees that every band's Hann window is centered on the same sample.

```
Without alignment (V8 bug — all windows start at read_pos):

        read_pos                          write_pos
             ↓                                 ↓
  Low  4096: [================|================]
  Mid  1024: [====|====]
  High  512: [==|==]
             ↑       ↑                ↑
             Low     Mid              Low
             start   center           center
                     sample 512       sample 2048

  Offset Low↔High center: (4096-512)/2 = 1792 samples ≈ 37 ms at 48 kHz
  Offset Low↔Mid  center: (4096-1024)/2 = 1536 samples ≈ 32 ms at 48 kHz


With alignment (all centers share common_center = read_pos + 2048):

         read_pos      common_center        write_pos
             ↓                ↓                ↓
  Low  4096: [================|================]
  Mid  1024:             [====|====]
  High  512:               [==|==]
                              ↑
                        All three band
                        centers aligned
                        at same sample
```

### Why We Chose This

Without alignment, the low band's center lags the high band's center by `(4096-512)/2 = 1792` samples. At 48 kHz, that's ~37 ms. A kick drum (which has energy in all three bands) appears as three separate streaks instead of one coherent curve. This was first observed in V8 and fixing it was a turning point for visual coherence.

### If You Change This

- **Removing alignment** → sweeps split into broken fragments per band. Onsets appear as separate events. Merge policy tries to combine energy from different moments of the same event, creating temporal smear.
- **Aligning to `read_pos` instead of center** → same problem; windows of different sizes will have different centers.
- **Using a different reference point** → any consistent center works, but `max_window/2` from `read_pos` is the most natural since it's the midpoint of the longest window and all shorter windows can be centered within it.

### Terms To Remember

- **Common center**: The single sample index that all band windows are symmetrically placed around.
- **Temporal alignment**: Ensuring all bands "look at" the same moment in the audio.

---

## Module 5: Three-Band Architecture

### What Problem This Block Solves

A single FFT window cannot simultaneously provide good frequency resolution (needs large window) and good temporal resolution (needs small window). Three specialized bands solve this by dividing the frequency range into regions that each get the right trade-off.

### Plain-Language View

Three camera lenses:
- **Low band (4096)**: Telephoto lens for bass detail. Sees narrow frequency ranges very precisely, but blurs fast events.
- **High band (512)**: Action camera for fast transients. Catches quick events clearly, but frequency resolution is coarser.
- **Mid band (1024)**: Standard lens bridging the two, so the handoff between low and high isn't abrupt.

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Types**: `BandRole`, `BandSpec`
**Setup**: `SpectrogramRuntime::new()` — band-spec initialization

### What The Code Is Doing

```rust
// BandRole
enum BandRole { Low, Mid, High }

// BandSpec
struct BandSpec {
    role: BandRole,
    window_size: usize,        // FFT window length
    fft_size: usize,           // same as window_size in current setup
    useful_hz_min: f32,        // skip bins below this
    useful_hz_max: f32,        // skip bins above this
    body_presence: PresenceCurve,    // where this band may contribute body
    attack_presence: PresenceCurve,  // where this band may contribute attack
    body_bias: f32,            // how strongly body is preferred
    attack_overlay_gain: f32,  // attack contribution strength
    tonal_rise: f32,           // how fast tonal confidence rises
    tonal_fall: f32,           // how fast tonal confidence decays
    attack_release: f32,       // how fast attack confidence decays
}
```

The three bands are initialized in `SpectrogramRuntime::new()`:

| Band | Window | Useful Hz | Main Job | Bin resolution at 48 kHz |
|------|--------|-----------|----------|--------------------------|
| Low | 4096 | 10–650 | Bass fundamentals, sustained pitch stability | ~11.7 Hz/bin |
| Mid | 1024 | 80–1800 | Crossover bridge, mid-range detail | ~46.9 Hz/bin |
| High | 512 | 10–Nyquist | Fast transients, upper-frequency clarity | ~93.8 Hz/bin |

**Why these window sizes?** They are powers of two (required by FFT efficiency). 4096 at 48 kHz gives ~11.7 Hz resolution — enough to separate adjacent bass notes (e.g., A1=55 Hz and Bb1=58.3 Hz, 3.3 Hz apart). 512 gives ~93.8 Hz resolution — coarse for pitch, but 10.7 ms temporal resolution catches individual drum hits.

### Current Band Parameters

| Parameter | Low | Mid | High |
|-----------|-----|-----|------|
| `window_size` | 4096 | 1024 | 512 |
| `useful_hz_min` | 10.0 | 80.0 | 10.0 |
| `useful_hz_max` | 650.0 | 1800.0 | Nyquist |
| Body presence (full) | 10–220 Hz, fades by 420 | ramp 140→250, full 250–1000, fade by 1500 | ramp 750→1000, full above |
| Attack presence (full) | 10–300 Hz, fades by 440 | ramp 100→200, full 200–1600, fade by 1800 | ramp 280→400, full above |
| `body_bias` | 0.82 | 0.58 | 0.36 |
| `attack_overlay_gain` | 0.58 | 0.90 | 0.98 |
| `tonal_rise` | 0.16 | 0.22 | 0.28 |
| `tonal_fall` | 0.08 | 0.10 | 0.12 |
| `attack_release` | 0.74 | 0.68 | 0.42 |

**Reading the table**: Low band has `body_bias = 0.82` (strongly favors body), `attack_overlay_gain = 0.58` (moderate attack contribution), and `attack_release = 0.74` (slow attack decay — bass onsets linger). High band has `body_bias = 0.36` (weak body bias — it mostly contributes attacks), `attack_overlay_gain = 0.98` (near-full attack strength), and `attack_release = 0.42` (fast decay — transients are sharp and brief).

### Why We Chose This

- **V6** tried a single 4096-window spectrogram. Bass looked great, but attacks were smeared because 4096 samples = 85 ms temporal blur.
- **V7** tried a single 512-window. Transients were crisp, but bass notes were unresolvable blobs.
- **V8** tried two bands (4096 + 512). Better, but the crossover region (200–1000 Hz) had visible seams.
- **V10** added the mid 1024-window band. The three-band architecture has been stable since.

### If You Change This

- **Enlarging low window (e.g., 8192)** → better bass pitch resolution but more temporal blur (170 ms) and doubled CPU for the low band's FFT.
- **Shrinking high window (e.g., 256)** → even faster onset response (5.3 ms) but very coarse frequency resolution (~187 Hz/bin), making pitch lines noisy.
- **Removing mid band** → abrupt crossover between low (650 Hz max) and high, causing ownership fights in the 200–1000 Hz region. V8 tried this.
- **Adding a fourth band** → more CPU, more complex merge policy, more crossover overlap to manage. Diminishing returns.
- **Changing `useful_hz_max` for low band** → if raised, low band processes more bins (wasted CPU, merge must reject more). If lowered, gap between low and mid coverage.

### Terms To Remember

- **Window size**: Length of the audio snippet the FFT analyzes. Larger = better frequency resolution, worse time resolution.
- **Useful Hz range**: Subset of bins each band actually processes. Bins outside this range are skipped to save CPU.
- **Bin resolution**: `sample_rate / fft_size` Hz per bin. Determines how finely frequencies can be separated.

---

## Module 6: Windowing, FFT, Useful Bins

### What Problem This Block Solves

Raw audio snippets have discontinuities at the edges that create spectral leakage (energy smearing across bins). Windowing tapers the edges. The FFT then decomposes the windowed snippet into frequency bins with per-bin energy.

### Plain-Language View

Imagine photographing a section of a scrolling ticker tape through a window with frosted edges. Without the frosted edges (rectangular window), the camera sees sharp cuts at both ends, which create visual artifacts in the photo. The Hann window is like frosted glass that smoothly fades to zero at both edges — no sharp cuts, no artifacts.

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Functions**: `BandAnalyzer::new()`, `prepare_frame()`,
`transform_spectrum_to_bin_energy()`, `analyze_into_layers()`

### What The Code Is Doing

**Setup (once, in `BandAnalyzer::new()`):**

```rust
let window = crate::utils::window::Window::create_hann(spec.window_size);
let window_sum: f32 = window.iter().sum();
let norm_factor = if window_sum > 0.0 {
    (2.0 / window_sum).powi(2)          // compensates for Hann amplitude loss
} else { 1.0 };

// Bin range — skip DC, keep guard bin above useful_hz_max
let bin_start = ((spec.useful_hz_min / bin_hz).floor() as usize).max(1);
let bin_end = ((spec.useful_hz_max / bin_hz).ceil() as usize + 1)
    .min(spectrum_len - 1).max(bin_start);
```

**Per-frame (`prepare_frame()`):**

```rust
// Extract audio from ring buffer and multiply by Hann window
for (dst, (&sample, &window)) in self.windowed[..first_len].iter_mut().zip(
    ring_buffer[frame_start..frame_start + first_len].iter()
        .zip(self.window[..first_len].iter()),
) {
    *dst = sample * window;
}
```

**FFT + energy (inside `transform_spectrum_to_bin_energy()`):**

```rust
let _ = self.fft.process(&mut self.windowed, &mut self.spectrum);

use wide::f32x4;
let norm = self.norm_factor;
let bins = self.spectrum.len();
let simd_end = bins - (bins % 4);
let norm_v = f32x4::splat(norm);

let mut i = 0;
while i < simd_end {
    let re = f32x4::from([
        self.spectrum[i].re,
        self.spectrum[i + 1].re,
        self.spectrum[i + 2].re,
        self.spectrum[i + 3].re,
    ]);
    let im = f32x4::from([
        self.spectrum[i].im,
        self.spectrum[i + 1].im,
        self.spectrum[i + 2].im,
        self.spectrum[i + 3].im,
    ]);
    let arr = ((re * re + im * im) * norm_v).to_array();
    self.bin_energy[i] = arr[0];
    self.bin_energy[i + 1] = arr[1];
    self.bin_energy[i + 2] = arr[2];
    self.bin_energy[i + 3] = arr[3];
    i += 4;
}
for j in simd_end..bins {
    self.bin_energy[j] = self.spectrum[j].norm_sqr() * norm;
}
```

- `spectrum_bin.norm_sqr()` = `re² + im²` = power in that bin.
- Multiplying by `norm_factor = (2/window_sum)²` compensates for the energy lost by the Hann window's tapering.
- Phase 7 keeps this stage single-threaded on the worker and only SIMD-accelerates the `re² + im²` kernel. Reassignment, phase unwrapping, and the per-band orchestration remain scalar immediately afterwards, so the worker does less work per core without waking extra cores or changing phase chronology.

**Useful bin range:** `bin_start` skips DC (k=0) which has no frequency content. `bin_end` includes one guard bin above `useful_hz_max` so that reassignment at the edge can still land inside the valid range without being clipped.

### Why We Chose This

- **Hann window**: Good compromise between frequency resolution and leakage suppression. More exotic windows (Blackman-Harris) suppress leakage further but widen the main lobe, reducing ability to separate nearby frequencies.
- **`norm_factor = (2/window_sum)²`**: Without normalization, different window sizes would produce different energy levels for the same input signal, making cross-band comparison impossible.
- **SIMD-only Phase 7**: The `norm_sqr` kernel is worth vectorizing because it is pure lane-local arithmetic. The broader band-analysis stage is deliberately not parallelized: it is a small fraction of total work, and waking more threads would increase total CPU burn without improving correctness.
- **Guard bin**: Without it, bins at the edge of `useful_hz_max` whose reassigned frequency lands one bin higher would be clipped, causing energy loss at the band boundary.

### If You Change This

- **Changing window function** → different leakage characteristics. Lines look broader (more leakage) or narrower (less leakage). Also affects reassignment accuracy because phase behavior differs.
- **Scanning all bins in every band** → wasted CPU processing bins outside the band's useful range. Merge policy would need to reject more, increasing processing cost with no visual benefit.
- **Removing norm_factor** → low band (4096 samples) would appear much louder than high band (512 samples) because it sums more energy.
- **Parallelizing bands without a new measurement** → more warmed cores and scheduler overhead for a stage that is intentionally kept single-threaded after Phase 7. Re-open only if the worker demonstrably falls behind realtime audio.
- **Removing guard bin** → energy at band edges gets lost, creating thin dark lines at crossover boundaries.

### Terms To Remember

- **Hann window**: `0.5 * (1 - cos(2π * n / N))` — smooth bell-shaped taper.
- **norm_factor**: Energy-compensating scalar that accounts for windowing loss.
- **bin_start / bin_end**: The subset of FFT bins each band actually processes.

---

## Module 7: Reassignment

### What Problem This Block Solves

An FFT reports energy "in bin k" — but the true frequency might be anywhere within that bin's range. Without reassignment, a pure 440 Hz sine at 48 kHz with 1024-point FFT sits in bin 9 (center: 421.9 Hz) and bin 10 (center: 468.8 Hz), smearing the line across two positions. Reassignment uses phase analysis to estimate the true frequency within the bin.

### Plain-Language View

A standard FFT is like measuring "the ball is somewhere between yard line 40 and 50." Reassignment looks at how the ball moved between two snapshots (previous and current hop) to say "the ball is specifically at yard line 43.7."

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Functions**: `reassigned_frequency_hz()`,
`interpolated_peak_frequency_hz()`
**Tunables**: `ConfidenceTunables.reassignment_half_bin_span = 0.5` (default in `ConfidenceTunables`)

### What The Code Is Doing

**Basic reassignment (`reassigned_frequency_hz()`):**

```rust
fn reassigned_frequency_hz(&self, k: usize, current: Complex<f32>, f_base: f32) -> f32 {
    if !self.has_prev { return f_base; }

    let cross = current * self.prev_spectrum[k].conj();      // phase advance
    let delta_phi = wrap_to_pi(cross.im.atan2(cross.re) - self.expected_phase_delta[k]);
    let deviation_hz = delta_phi * self.deviation_hz_scale;
    let half_bin_hz = self.confidence_tunables.reassignment_half_bin_span * self.bin_hz;
    (f_base + deviation_hz).clamp(f_base - half_bin_hz, f_base + half_bin_hz)
}
```

**Step by step:**
1. `cross = current * conj(previous)` — isolates the phase advance between two consecutive hops for bin k.
2. `delta_phi` — subtracts the expected phase advance (what we'd see if the frequency were exactly at bin center), leaving the residual phase error.
3. `deviation_hz = delta_phi * deviation_hz_scale` — converts phase error to Hz. `deviation_hz_scale = sample_rate / (2π * hop_size)`.
4. Clamp to `±reassignment_half_bin_span * bin_hz` (default ±0.5 bins) — prevents implausible reassignment.

**Peak interpolation (`interpolated_peak_frequency_hz()`):**

For peak bins (local maxima), a refined estimate Gaussian-weights the reassigned frequencies of bins `k-1, k, k+1`:

```rust
fn interpolated_peak_frequency_hz(&self, k: usize) -> f32 {
    let f_base = k as f32 * self.bin_hz;
    let center_frequency = self.reassigned_frequency_hz(k, self.spectrum[k], f_base);
    // ...
    let mut weighted_frequency_sum = 0.0;
    let mut weight_sum = 0.0;
    for (offset, gaussian_weight) in [-1, 0, 1].iter()
        .zip(self.peak_interpolation_weights.iter())
    {
        let bin = (k as isize + offset) as usize;
        let energy = self.bin_energy[bin];
        let reassigned = self.reassigned_frequency_hz(bin, self.spectrum[bin], bin_base);
        let weight = energy * gaussian_weight;
        weighted_frequency_sum += reassigned * weight;
        weight_sum += weight;
    }
    weighted_frequency_sum / weight_sum
}
```

The Gaussian weights are precomputed with
`PEAK_INTERPOLATION_GAUSSIAN_SIGMA_BINS = 0.5`. This produces smoother peak
positions than using the center bin alone.

**Stage 4 bypass point:** in `bin_frequency_state()`, when
`skip_reassignment` is enabled, `f_hat` is forced to `f_base` (bin-center
frequency), bypassing both reassignment and peak interpolation.

### Why We Chose This

- **Half-bin clamping** prevents a bin from depositing energy implausibly far from its center. Without the clamp, noise in the phase estimate can send energy to wrong rows, creating ghosting.
- **Gaussian interpolation for peaks** smooths the frequency estimate by incorporating neighboring bins' opinions, weighted by their energy and spatial proximity. This reduces "jitter" in sustained tones.
- **Only peaks get interpolation** because non-peak bins are near side-lobes where interpolation would pull toward the wrong center.

### If You Change This

- **Removing reassignment entirely** → stair-stepped sweeps (frequency jumps between discrete bins), wider lines (energy stays at bin center instead of being placed precisely).
- **Widening `ConfidenceTunables.reassignment_half_bin_span` (e.g., 1.0)** → bins deposit at positions further from their center, allowing energy to "jump" an entire bin width. Risk of ghosting and double-depositing.
- **Narrowing it (e.g., 0.25)** → coarser frequency estimates, but safer. Lines look wider.
- **Changing `PEAK_INTERPOLATION_GAUSSIAN_SIGMA_BINS`** → larger sigma smooths more (might oversmooth), smaller sigma makes estimates sharper but noisier.
- **Removing the first-frame fallback (`if !self.has_prev`)** → would attempt to use uninitialized previous spectrum, producing garbage on the first hop.

### Terms To Remember

- **Reassignment**: Using inter-hop phase change to estimate true frequency within a bin.
- **Instantaneous frequency (`f_hat`)**: The reassigned frequency estimate for a bin.
- **Half-bin clamp**: Safety limit preventing reassignment from moving energy too far.
- **Peak interpolation**: Gaussian-weighted average of neighboring reassigned frequencies for peak bins.

---

## Module 8: Peak Selection And Soft-Peak Weighting

### What Problem This Block Solves

An FFT distributes energy across many bins due to spectral leakage — even a pure sine tone lights up several bins around the true frequency. Without filtering, each bin would deposit energy at its own reassigned position, creating a cloud of ghost ridges alongside the true frequency line.

### Plain-Language View

Imagine shining a flashlight at a wall through a prism. The bright center spot is the real frequency (the peak). The dimmer rainbow around it is spectral leakage (non-peak bins). Peak selection says: "Only the bright center gets to draw on the wall." Soft-peak weighting adds: "Bins very close to the bright center can also draw, but with a dimmer pen, because they carry real transient energy that helps continuity."

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Functions**: `is_local_peak_bin()`, `soft_peak_weight()`
**Tunables**: `PeakTunables` defaults:
`soft_peak_ratio_start = 0.65`, `soft_peak_min_weight = 0.24`,
`soft_peak_max_weight = 0.68`,
`soft_peak_confidence_blend_min = 0.80`

### What The Code Is Doing

**Peak test (`is_local_peak_bin()`):**

```rust
fn is_local_peak_bin(&self, k: usize) -> bool {
    if k == 0 || k + 1 >= self.bin_energy.len() { return false; }
    let energy = self.bin_energy[k];
    energy > self.bin_energy[k - 1] && energy > self.bin_energy[k + 1]
}
```

A bin is a peak if its energy exceeds both immediate neighbors. Simple, O(1).

**Soft-peak weight (`soft_peak_weight()`):**

```rust
fn soft_peak_weight(&self, k: usize, is_peak: bool) -> f32 {
    if is_peak { return 1.0; }
    // ...
    let energy = self.bin_energy[k];
    let neighbor_max = self.bin_energy[k - 1].max(self.bin_energy[k + 1]);
    let ratio = (energy / (neighbor_max + ENERGY_SUM_EPSILON)).clamp(0.0, 1.0);

    if ratio <= self.peak_tunables.soft_peak_ratio_start { return 0.0; }
    let continuity = (ratio - self.peak_tunables.soft_peak_ratio_start)
        / (1.0 - self.peak_tunables.soft_peak_ratio_start);
    self.peak_tunables.soft_peak_min_weight
        + (self.peak_tunables.soft_peak_max_weight - self.peak_tunables.soft_peak_min_weight) * continuity
}
```

```
Peak selection decision tree:

  Is energy > both neighbors?
    YES → peak_weight = 1.0 (full deposition)
    NO  → What's the ratio to the stronger neighbor?
           ratio ≤ 0.65  → peak_weight = 0.0 (rejected)
           ratio > 0.65  → peak_weight = 0.24..0.68 (soft peak, linear ramp)
```

**How soft-peak weight feeds into the staged bin loop (`process_bin()` +
helpers):**

```rust
let energy_state = self.bin_energy_state(k); // includes is_peak + peak_weight

if !energy_state.is_active(floor_energy) {
    // Skip this bin entirely — no deposition, just decay confidence
    self.decay_inactive_bin(energy_state);
    continue;
}

// Peaks use Gaussian-interpolated frequency; non-peaks use basic reassignment
let Some(frequency_state) = self.bin_frequency_state(energy_state, scale) else {
    self.prev_energy[k] = energy_state.energy;
    continue;
};
let confidence_state = self.bin_confidence_state(energy_state, frequency_state);
self.apply_bin_confidence_state(k, confidence_state);

// Confidence updates are dampened for non-peak bins
// via confidence_state.confidence_blend.
// Energy deposited is scaled by peak_weight
self.deposit_bin_layers(layers, frequency_state, energy_state.weighted_energy(), weights);
```

**Stage 4 bypass point:** in `bin_energy_state()`, `skip_peak_weighting` forces
`peak_weight = 1.0` for all active bins.

### Clip Marker Peak Row

During `BandAnalyzer::process_bins()` (before `commit_spectrum_history()` swaps
`spectrum` and `prev_spectrum`), each band tracks its highest active
heatmap-contributing bin (`energy > floor_energy`, `peak_weight > 0.0`, and
non-zero `MergePolicy` body/attack weight) scored by `weighted_energy *
effective_weight`, storing `(last_peak_score, last_peak_row)`. Because this
runs inside `process_bin()`, it reuses the exact unswapped reassigned/interpolated
`row_f` already computed for heatmap deposition and skips sub-crossover bins
where `MergePolicy` assigns zero weight.

When a column's `common_center`-aligned `hop_size` slice (`[common_center -
hop_size / 2 .. +hop_size)`) contains a raw stereo clip,
`SpectrogramEngine::clip_marker()` filters those three pre-commit band candidates
against `max_score * CLIP_MARKER_BAND_SALIENCE_RATIO` (`-18 dB`, `0.015848932`),
suppressing stray dots on quiet upper bands during single-band (e.g., sub-bass)
clips. The resulting `SpectrogramColumnClipMarker.band_rows` has one optional
row per band and is never written into `grid_data`.

### Why We Chose This

- **V14 A3** introduced peak-only deposition, which eliminated ghost ridges from side-lobe energy. But it was too aggressive — transient continuity broke because attack energy genuinely spans multiple adjacent bins (a drum hit is broadband, lighting up many bins).
- **V16** added soft-peak weighting: near-peak neighbors (energy ratio > 0.65 of the strongest neighbor) get reduced-weight deposition (0.24–0.68). This preserves attack continuity while keeping the sharp profile for tonal content.
- **`peak_tunables.soft_peak_confidence_blend_min = 0.80`** dampens confidence updates for non-peak bins, preventing side-lobe energy from falsely inflating tonal or attack confidence.

### If You Change This

- **Raising `PeakTunables.soft_peak_ratio_start` (e.g., 0.80)** → fewer neighbor bins qualify, sharper tonal lines but potentially fragmented transients.
- **Lowering `PeakTunables.soft_peak_ratio_start` (e.g., 0.40)** → more neighbors contribute, broader lines, risk of returning the ghost ridge problem.
- **Raising `PeakTunables.soft_peak_max_weight` (e.g., 0.80)** → near-peak bins deposit almost as much energy as peaks, blurring the distinction.
- **Lowering `PeakTunables.soft_peak_min_weight` (e.g., 0.05)** → barely-qualifying bins contribute nearly nothing, close to pure peak-only.
- **Lowering `PeakTunables.soft_peak_confidence_blend_min`** → confidence updates even more dampened for non-peaks, making side-lobe bins invisible to the confidence system.
- **Removing peak gating entirely** → returns to pre-V14 behavior with ghost ridges alongside every frequency line.

### Terms To Remember

- **Local peak**: A bin whose energy exceeds both immediate neighbors.
- **Soft peak**: A non-peak bin close enough in energy to a neighbor peak to still contribute.
- **Peak weight**: Scaling factor (0.0, 0.24–0.68, or 1.0) applied to both deposition and confidence.

---

## Module 9: Tonal And Attack Confidence

### What Problem This Block Solves

The merge system needs to know: "Is this bin a sustained tone (body) or a fresh onset (attack)?" Two per-bin beliefs answer this, updated every hop.

### Plain-Language View

Two internal meters per bin:
- **Attack meter**: "How much is the energy freshly rising right now?" Jumps up instantly when energy increases, then decays at `attack_release` rate.
- **Tonal meter**: "How steady and sustained is this bin?" Rises slowly when the bin stays at the same frequency with persistent energy. Falls slowly when conditions change.

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Functions**: `raw_confidence_estimates()`, `update_confidence_state()`
**Tunables**: `ConfidenceTunables.attack_motion_floor = 0.20`, `attack_curve_exponent = 0.95`, `tonal_deviation_curve_exponent = 0.75`, `tonal_sustain_baseline = 0.35`, `tonal_sustain_weight = 0.65`

### What The Code Is Doing

**Raw estimates (`raw_confidence_estimates()`):**

```rust
// Attack: "how much is energy freshly rising?"
let energy_sum = energy + prev_energy + ENERGY_SUM_EPSILON;
let base_attack = ((energy - prev_energy).max(0.0) / energy_sum).clamp(0.0, 1.0);
// Motion attack: catches moving tones (frequency shift without energy jump)
let motion_attack = self.confidence_tunables.attack_motion_floor * deviation_ratio * (energy / energy_sum);
let raw_attack = base_attack
    .max(motion_attack)
    .powf(self.confidence_tunables.attack_curve_exponent);

// Tonal: "how steady and sustained is this bin?"
let tonal_stability = (1.0 - deviation_ratio)
    .powf(self.confidence_tunables.tonal_deviation_curve_exponent);
let tonal_sustain = self.confidence_tunables.tonal_sustain_baseline
    + self.confidence_tunables.tonal_sustain_weight * sustained_ratio;
let raw_tonal = tonal_stability * tonal_sustain;
```

Where:
- `deviation_ratio` = how far the reassigned frequency is from bin center, normalized 0–1.
- `sustained_ratio` = `prev_energy / (energy + prev_energy)` — high when energy persists.

```
Attack confidence logic:
  base_attack: (energy_rise / total_energy)
    → High when new energy dominates previous
    → Zero when energy is falling or constant

  motion_attack: confidence_tunables.attack_motion_floor * deviation * (energy_share)
    → Catches tones that drift in frequency (vibrato, sweep)
    → Even without energy rise, frequency motion triggers attack

  raw_attack = max(base, motion)^0.95
    → Exponent < 1.0 lifts moderate attacks, compressing the range

Tonal confidence logic:
  tonal_stability: (1 - deviation)^0.75
    → High when frequency is stable (near bin center)
    → Exponent < 1.0 makes it tolerant of small deviations

  tonal_sustain: 0.35 + 0.65 * sustained_ratio
    → Always at least 0.35 (baseline even with zero history)
    → Reaches 1.0 when all energy is sustained from previous hop

  raw_tonal = stability * sustain
    → Both stability AND sustain must be high for strong tonal confidence
```

**Smoothing (`update_confidence_state()`):**

```rust
fn update_confidence_state(&mut self, k: usize, raw_attack: f32, raw_tonal: f32) {
    // Attack: instant rise, exponential decay
    self.attack_confidence[k] =
        raw_attack.max(self.attack_confidence[k] * self.spec.attack_release);

    // Tonal: asymmetric EMA — rises at tonal_rise, falls at tonal_fall
    let tonal_prev = self.tonal_confidence[k];
    let tonal_alpha = if raw_tonal > tonal_prev {
        self.spec.tonal_rise       // slow rise
    } else {
        self.spec.tonal_fall       // even slower fall
    };
    self.tonal_confidence[k] = tonal_prev + (raw_tonal - tonal_prev) * tonal_alpha;
}
```

Attack jumps to `raw_attack` immediately if it's higher, otherwise decays by `attack_release` each hop. This is a **peak-hold with exponential decay**. Tonal uses an asymmetric EMA with different rates for rising and falling.

**Stage 4 bypass point:** in `apply_bin_confidence_state()`,
`skip_confidence_tracking` bypasses temporal smoothing and writes
instantaneous confidence values directly. Inactive bins are hard-zeroed in
`decay_inactive_bin()`.

### Why We Chose This

- **Two-belief system** separates onset rendering from sustained rendering. Without it, every bin would be treated the same — either too "attack-y" (flickering body) or too "tonal" (missing onsets).
- **Motion attack** catches vibrato and frequency sweeps that don't have a big energy jump but are clearly "active."
- **Asymmetric tonal smoothing** prevents a brief noise burst from destroying tonal confidence that took many hops to build.
- **`ConfidenceTunables.attack_curve_exponent = 0.95`** (slightly < 1.0): lifts moderate attacks so they're visible, while keeping very strong attacks from saturating.

### If You Change This

- **Higher `attack_release`** → longer onset glow, attacks persist longer. Risk of halos around transients that don't decay.
- **Lower `attack_release`** → attacks vanish too quickly, percussive events look thin.
- **Higher `tonal_rise`** → faster body lock-in, but possible false positives where brief steady content is promoted to body too quickly.
- **Lower `tonal_fall`** → stickier body ownership after signal has changed, creating "stale body" that lingers.
- **Higher `ConfidenceTunables.attack_motion_floor`** → moving tones register stronger attack (vibrato glows more).
- **Higher `ConfidenceTunables.tonal_sustain_baseline`** → even zero-history bins start with some tonal confidence, biasing toward body.
- **`ConfidenceTunables.attack_curve_exponent` > 1.0** → suppresses moderate attacks, only strong onsets are visible. < 1.0 (current) → lifts moderate attacks.

### Terms To Remember

- **Attack confidence**: Per-bin belief in "this is a fresh onset."
- **Tonal confidence**: Per-bin belief in "this is stable sustained content."
- **Deviation ratio**: Normalized measure of how far reassigned frequency is from bin center.
- **Asymmetric smoothing**: Different smoothing rates for rising vs. falling values.

---

## Module 10: Presence Curves And Merge Weights

### What Problem This Block Solves

Three bands overlap in frequency coverage. Without a merge system, the same frequency would receive energy from multiple bands, creating ghost ridges and doubling artifacts. Presence curves define each band's "permission to contribute" at each frequency, and `MergePolicy` computes the final weights.

### Plain-Language View

Think of three overlapping spotlights on a stage. Each spotlight has a smooth dimmer at its edges (the presence curve). Where two spotlights overlap, the merge system adjusts their brightness so the total light at any point is controlled — no hotspots from doubling, no dark gaps.

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Types**: `PresenceCurve`, `MergePolicy`
**Functions**: `PresenceCurve::weight()`, `MergePolicy::weights_for()`
**Tunables**: `MergeTunables` defaults:
`body_presence_sharpen_exponent = 2`,
`body_presence_sharpen_blend = 0.35`,
`short_term_from_tonal_weight = 0.75`,
`attack_weight_tonal_damping = 0.10`,
`high_attack_boost_max_freq_hz = 1000.0`,
`high_attack_boost_factor = 0.75`

### What The Code Is Doing

**Presence curves (`PresenceCurve::weight()`):**

```rust
fn weight(&self, freq_hz: f32) -> f32 {
    if freq_hz < self.start_hz || freq_hz > self.end_hz { return 0.0; }
    let rise = smoothstep(self.start_hz, self.full_start_hz, freq_hz);
    let fall = 1.0 - smoothstep(self.full_end_hz, self.end_hz, freq_hz);
    rise.min(fall).clamp(0.0, 1.0)
}
```

Each curve has four frequency points defining a smooth trapezoid:

```
  1.0  ┌─────────────────────────┐
       │  ╱                   ╲  │
  0.0  │╱                       ╲│
       start  full_start  full_end  end
```

**Body weight computation (`weights_for()`):**

```rust
// Step 1: Evaluate raw body presence for all three bands
let raw_body = self.band_specs.map(|spec| spec.body_presence.weight(freq_hz));

// Step 2: Sharpen to concentrate body in the dominant band
let blended_body = std::array::from_fn(|index| {
    let weight = raw_body[index];
    let sharpened = weight.powi(self.tunables.body_presence_sharpen_exponent);
    weight + (sharpened - weight) * self.tunables.body_presence_sharpen_blend
});

// Step 3: Normalize so all bands sum to 1.0
let body_presence = normalize_membership(blended_body);
```

**Stage 4 bypass point:** in `process_bin()`, `skip_merge_policy` bypasses
`weights_for()` and forces
`MergeWeights { body: 1.0, attack: 0.0 }`.

**Why sharpen?** Squaring the presence values amplifies the dominant band and suppresses weaker ones. The 35% blend keeps some crossover continuity — fully sharpened would create hard edges.

**Attack weight computation:**

```rust
let attack_presence = normalize_membership(
    self.band_specs.map(|spec| spec.attack_presence.weight(freq_hz)));

let short_term_preference = attack.max((1.0 - tonal) * self.tunables.short_term_from_tonal_weight);

let mut attack_weight = attack_presence[role.index()]
    * spec.attack_overlay_gain
    * short_term_preference
    * (1.0 - self.tunables.attack_weight_tonal_damping * tonal);

// High-band low-frequency boost: kick onsets
if role == BandRole::High && freq_hz < self.tunables.high_attack_boost_max_freq_hz {
    attack_weight *= 1.0 + self.tunables.high_attack_boost_factor * attack.powi(2);
}
```

**Final body weight:**

```rust
body: body_presence[role.index()] * (spec.body_bias + (1.0 - spec.body_bias) * tonal),
```

Body weight scales with tonal confidence: highly tonal bins get the full body_bias + remaining range; non-tonal bins only get body_bias fraction.

```mermaid
flowchart LR
    subgraph "Per-band per-bin"
        A[freq_hz] --> B[PresenceCurve]
        B --> C{Body or Attack?}
        C -->|Body| D["Sharpen → Normalize → × body_bias_scaled_by_tonal"]
        C -->|Attack| E["Normalize → × overlay_gain × preference × damping"]
        E --> F{"High band < 1 kHz?"}
        F -->|Yes| G["× (1 + 0.75 × attack²)"]
    end
```

### Why We Chose This

- **Smoothstep** (not linear ramp) prevents hard edges that cause visible seams at crossover boundaries.
- **Body sharpening** prevents "shared body" where two bands both deposit body at the same frequency, creating double ridges.
- **Tonal damping on attack** prevents sustained tones from showing perpetual attack overlay. When tonal confidence is high, the bin is clearly sustained content — it doesn't need attack highlighting.
- **High-band low-frequency boost** (V16): Kick drum transients have energy extending down below 1 kHz, where the high band normally has weak presence. The quadratic boost (`attack²`) only activates during strong attacks, maintaining clean body during sustained bass.

### If You Change This

- **Wider presence overlap between bands** → more double-deposition at shared frequencies, ghost ridges. Merge has to work harder.
- **Stronger body sharpening (exponent > 2)** → more abrupt crossover, visible edge between bands.
- **Weaker sharpening (exponent = 1, blend = 0)** → fuzzy body ownership, multiple bands contributing body at the same frequency.
- **Increasing `MergeTunables.attack_weight_tonal_damping`** → attack overlay heavily suppressed during sustained tones. Even legitimate note transitions might lose their onset highlight.
- **Increasing `MergeTunables.high_attack_boost_factor`** → kick visibility improves but risk of attack doubling in the low-mid crossover zone.
- **Raising `MergeTunables.high_attack_boost_max_freq_hz`** → the boost affects more frequencies, increasing high-band attack dominance.
- **Wider attack presence for low band** → low-frequency onset stacking, bass attacks appear doubled.

### Terms To Remember

- **Presence curve**: Smooth "permission" function — how much a band may contribute at a given frequency.
- **Body sharpening**: Squaring + blending to concentrate body in the dominant band.
- **Tonal damping**: Reducing attack overlay when tonal confidence is high.
- **Short-term preference**: How strongly the merge favors attack over body for this bin.

---

## Module 11: Body And Attack Layers

### What Problem This Block Solves

Energy must be deposited into two separate rasters per band — body and attack — so that the composition step can cap attack independently without losing the ability to emphasize it.

### Plain-Language View

Two transparent overlays: one for the "permanent" image (body — sustained tones), one for the "highlight" layer (attack — onsets). You paint on each separately, then stack them with rules about how bright the highlight can get.

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Type**: `BandColumnLayers`
**Usage**: `process_bin()` + `deposit_bin_layers()`

### What The Code Is Doing

```rust
// BandColumnLayers
struct BandColumnLayers {
    body: Vec<f32>,    // grid_h elements
    attack: Vec<f32>,  // grid_h elements
}
```

Each band has its own `BandColumnLayers`. At the start of each column, both
vectors are cleared to zero in `stage_prepare_column()`. During the analysis
loop, energy is deposited via Gaussian deposition:

```rust
// Inside deposit_bin_layers()
let weighted_energy = energy * peak_weight;

if weights.body > 0.0 {
    accumulate_gaussian(
        &mut layers.body, row_f,
        weighted_energy * weights.body,
        &self.deposition_weights_lut,
    );
}
if weights.attack > 0.0 {
    accumulate_gaussian(
        &mut layers.attack, row_f,
        weighted_energy * weights.attack,
        &self.deposition_weights_lut,
    );
}
```

Note that `weighted_energy` already includes the peak weight (1.0 for peaks, 0.24–0.68 for soft peaks, 0.0 for rejected bins). The merge weights (`weights.body`, `weights.attack`) further scale what goes into each layer.

### Why We Chose This

- **Separation enables controlled composition.** Without separate layers, you can't cap attack relative to body — you'd either have too much onset energy (ghost ridges during sweeps, V11 regression) or too little (missing transients).
- **Per-band layers** (not global) allow the composition step to sum contributions from all three bands before applying the cap. This is necessary because the cap compares total body vs. total attack across all bands.

### If You Change This

- **Mixing body and attack into one layer** → no ability to cap attack separately. Returns to V11 problem of uncapped attack creating parallel ridges.
- **Using global layers instead of per-band** → would need to interleave deposition from different bands, complicating the analysis loop. Current design lets each band work independently.

### Terms To Remember

- **Body layer**: Accumulates energy for sustained, tonal content.
- **Attack layer**: Accumulates energy for onset, transient content.
- **Layer separation**: The architectural decision to keep body and attack as separate rasters until composition.

---

## Module 12: Gaussian Deposition

### What Problem This Block Solves

A frequency maps to a fractional row position (e.g., row 147.3), but pixels are integers. Energy must be distributed across adjacent rows. The distribution shape matters: too sharp looks dotted, too broad creates ghost companion lines.

### Plain-Language View

Imagine dropping a ball of paint onto a grid. Bilinear deposition (V12) split the paint 50/50 between two rows, creating a visible double line. Gaussian deposition (V14 C3) shapes the paint into a narrow bell curve across 3 rows, with most paint on the center row and tapered amounts on the neighbors.

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Functions**: `accumulate_gaussian()`,
`build_deposition_gaussian_lut()`
**Tunables**: `DepositionTunables` defaults:
`gaussian_window_size = 3`, `gaussian_lut_size = 257`,
`gaussian_sigma_rows = 0.3`

### What The Code Is Doing

**LUT construction (`build_deposition_gaussian_lut()`):**

```rust
fn build_deposition_gaussian_lut(tunables: DepositionTunables) -> Vec<[f32; 3]> {
    let lut_size = tunables.gaussian_lut_size.max(2);
    let mut lut = Vec::with_capacity(lut_size);
    for i in 0..lut_size {
        let delta = i as f32 / (lut_size - 1) as f32 - 0.5;
        let mut weights = [0.0; 3];
        for (idx, offset) in [-1.0, 0.0, 1.0].iter().enumerate() {
            let normalized = (offset - delta) / tunables.gaussian_sigma_rows.max(1e-6);
            weights[idx] = (-0.5 * normalized * normalized).exp();
        }
        // Normalize so weights sum to 1.0
        let sum = weights.iter().sum::<f32>();
        for w in &mut weights { *w /= sum; }
        lut.push(weights);
    }
    lut
}
```

For each possible fractional offset (257 entries covering -0.5 to +0.5), the LUT stores three weights for rows `center-1`, `center`, `center+1`. With sigma=0.3:

```
Fractional offset = 0.0 (perfectly centered):
  row-1: ~0.04, row: ~0.92, row+1: ~0.04

Fractional offset = 0.3 (shifted right):
  row-1: ~0.01, row: ~0.63, row+1: ~0.36

Fractional offset = 0.5 (halfway between rows):
  row-1: ~0.00, row: ~0.41, row+1: ~0.59
```

**Deposition (`accumulate_gaussian()`):**

```rust
fn accumulate_gaussian(column: &mut [f32], row_f: f32, energy: f32,
                       lut: &[[f32; 3]]) {
    let clamped = row_f.clamp(0.0, max_row);
    let center = clamped.round() as isize;
    let center_delta = (clamped - center as f32).clamp(-0.5, 0.5);
    let lut_index = ((center_delta + 0.5) * 256.0).round() as usize;
    let weights = &lut[lut_index];

    // Normalize to in-bounds rows only
    let mut in_bounds_sum = 0.0;
    for (idx, offset) in [-1, 0, 1].iter().enumerate() {
        let row = center + offset;
        if (0..column.len() as isize).contains(&row) {
            in_bounds_sum += weights[idx];
        }
    }

    // Deposit energy proportionally
    for (idx, offset) in [-1, 0, 1].iter().enumerate() {
        let row = center + offset;
        if (0..column.len() as isize).contains(&row) {
            column[row as usize] += energy * (weights[idx] / in_bounds_sum);
        }
    }
}
```

**Key detail**: When a row is out of bounds (e.g., at the top or bottom edge), the energy that would go there is redistributed to the remaining in-bounds rows. This prevents energy loss at grid boundaries.
For non-edge rows (the common case), the function uses a direct 3-tap fast path with pre-normalized LUT weights and skips boundary renormalization.

### Why We Chose This

- **V12** used bilinear deposition (2 rows, energy split proportionally by fractional offset). This created a "companion line" artifact: when the fractional offset was near 0.5, energy split 50/50 between two rows, making every line look doubled.
- **V14 C3** replaced bilinear with 3-row Gaussian (sigma=0.3). The narrow sigma concentrates most energy on the center row while providing smooth sub-pixel positioning. The companion line disappeared.
- **LUT** avoids `exp()` calls in the inner loop. Each deposit is just a table lookup + 3 multiply-adds — fast enough for the hot path.

### If You Change This

- **Increasing `DepositionTunables.gaussian_sigma_rows` (e.g., 0.6)** → thicker lines, more energy spread to neighbors. Offset deposits from different bands become visible as duplicates. Ghost ridges may re-emerge.
- **Decreasing sigma (e.g., 0.15)** → lines look sparse or dotted at low grid heights where sub-pixel precision matters more.
- **Changing window size from 3 to 5** → wider spread, more CPU per deposit, risk of overlapping deposits from adjacent bins.
- **Changing LUT size** → precision of sub-pixel positioning. 257 entries give ~0.004 row resolution, which is more than enough.
- **Reverting to bilinear** → companion line artifact returns (V12 regression).

### Terms To Remember

- **Gaussian deposition**: Distributing energy across 3 rows using a bell-curve kernel.
- **Sigma (σ)**: Controls the width of the Gaussian. σ=0.3 rows means most energy stays within ±0.3 rows of center.
- **LUT**: Lookup table mapping fractional offset to pre-normalized 3-element weight arrays.
- **Companion line**: Artifact from bilinear deposition where lines appeared doubled.

---

## Module 13: Composing Body + Attack

### What Problem This Block Solves

After all three bands have deposited into their body and attack layers, these six layers must be combined into a single column. The composition must preserve body stability while allowing attack to add visible onset accents — but attack must be **capped** when body is present, to prevent ghost ridges from cross-band attack stacking.

### Plain-Language View

Body is the "base coat" of paint. Attack is the "highlight" applied on top. The rule is: when there's already a thick base coat, the highlight pen can only draw up to a certain brightness above the base. When there's no base coat, the highlight can draw at full strength (this is a pure onset with no sustained content beneath it).

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Function**: `MergePolicy::compose_layers()` (L1704)
**Tunables**: `MergeTunables.transient_interrupt_attack_ratio = 1.00`, `MergeTunables.transient_interrupt_max_headroom = 0.50`
**Constant**: `ENERGY_SUM_EPSILON = 1e-12` (L26)
**Per-policy values**: `sustain_attack_gain = 0.62`, `onset_attack_gain = 1.0` (L1857–1858)

### What The Code Is Doing

```rust
fn compose_layers(self, band_layers: &[BandColumnLayers; 3],
                  display: SpectrogramDisplayConfig,
                  attack_overlay_enabled: bool,
                  linear_out: &mut [f32]) {
    for (row, out) in linear_out.iter_mut().enumerate() {
        // Sum body and attack across all three bands
        let mut body = 0.0;
        let mut attack = 0.0;
        for layers in band_layers {
            body += layers.body[row];
            attack += layers.attack[row];
        }

        if !attack_overlay_enabled {
            *out = body;
            continue;
        }

        let scaled_attack = if body > display.floor_energy {
            // Body present → capped attack overlay
            let sustain_scaled = attack * self.sustain_attack_gain;  // × 0.62
            let attack_to_body = attack / (body + display.floor_energy.max(ENERGY_SUM_EPSILON));
            let transient_interrupt = ((attack_to_body - self.tunables.transient_interrupt_attack_ratio)
                / self.tunables.transient_interrupt_attack_ratio).clamp(0.0, 1.0);
            let sustain_cap = body
                * (1.0 + self.tunables.transient_interrupt_max_headroom * transient_interrupt);
            sustain_scaled.min(sustain_cap)
        } else {
            // No body → full onset gain
            attack * self.onset_attack_gain  // × 1.0
        };
        *out = body + scaled_attack;
    }
}
```

```
Composition decision tree per row:

  Is body > floor_energy?
    YES (sustained content):
      1. Scale attack by sustain_attack_gain (0.62)
      2. Check attack-to-body ratio:
         ratio ≤ 1.0 → transient_interrupt = 0.0 (no extra headroom)
         ratio > 1.0 → transient_interrupt ramps 0→1
      3. Sustain cap = body × (1.0 + 0.50 × transient_interrupt)
      4. Final attack = min(sustain_scaled, sustain_cap)
      5. Output = body + capped_attack

    NO (pure onset):
      1. Scale attack by onset_attack_gain (1.0)
      2. Output = 0 + full_attack
```

**Private default-disabled branch:** in `stage_compose_layers()` (L2965),
`skip_attack_overlay` would pass `attack_overlay_enabled = false`, so
composition would write body-only. Shipping construction leaves this false.

**Transient interrupt headroom (V16):** When attack clearly dominates body (ratio > 1.0), the cap is allowed to exceed body by up to 50%. This lets kick drum onsets punch through sustained bass without returning to the uncapped doubling problem.

### Why We Chose This

- **V11** had uncapped attack, causing parallel ridges during frequency sweeps where multiple bands contributed attack at slightly different positions.
- **V14** introduced body-capped overlay, which fixed the ridges but made kick drums invisible when played over sustained bass.
- **V16** added transient interrupt headroom: when attack/body ratio exceeds 1.0, the cap expands by up to 50%, letting strong transients punch through.

### If You Change This

- **Higher `sustain_attack_gain` (e.g., 0.80)** → body regions bloom brighter overall. All onsets over sustained content get more prominent, not just strong ones.
- **Lower `sustain_attack_gain` (e.g., 0.40)** → sustained lines lose onset detail, especially for moderate attacks.
- **Removing the body cap** → ghost ridges return during sweeps (V11 regression).
- **Higher `MergeTunables.transient_interrupt_max_headroom` (e.g., 0.80)** → louder transient punches but risk of visible doubling at the onset-body boundary.
- **Lower `MergeTunables.transient_interrupt_max_headroom` (e.g., 0.20)** → kicks barely visible over sustained bass.
- **Higher `MergeTunables.transient_interrupt_attack_ratio` (e.g., 1.50)** → headroom requires stronger attack dominance to activate. Only very loud kicks get through.
- **Lower `MergeTunables.transient_interrupt_attack_ratio` (e.g., 0.50)** → headroom activates easily, more attacks punch through, risk of excess overlay.
- **Higher `onset_attack_gain`** → pure onsets (no body) get even brighter. Usually not needed since they're already at 1.0.

### Terms To Remember

- **Body-capped overlay**: Attack is capped relative to body energy to prevent doubling.
- **Transient interrupt**: Bounded headroom above the cap for strong onset transients.
- **Sustain attack gain**: Scaling factor for attack when body is present (0.62 = 62% of raw attack).
- **Onset attack gain**: Scaling factor for attack when no body exists (1.0 = full strength).

---

## Module 14: Temporal Decay

### What Problem This Block Solves

Without decay, the spectrogram would show only instantaneous energy — previous columns would be black. Temporal decay makes energy trails persist, creating the "waterfall" effect. But uniform decay creates ghost trails: near-floor residuals linger as visible haze.

### Plain-Language View

Think of phosphorescent paint that glows after being illuminated. Strong illumination leaves a long-lasting glow (strong ridges persist). Weak illumination fades almost immediately (prevents background haze). The "glow" happens on the already-processed display value, not on raw energy.

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Location**: `stage_apply_persistence_and_display()` (L2977), called by `process_next_column()` (L3041)
**Tunables**: `PersistenceTunables` defaults (L100–114): `temporal_decay_floor_gate_multiplier = 10.0`, `temporal_decay_min_blend = 0.40`, `temporal_decay_strength_blend = 0.70`
**External**: `SPECTROGRAM_TEMPORAL_DECAY = 0.67` (in `dsp/src/dsp_consts.rs`)

### What The Code Is Doing

```rust
// stage_apply_persistence_and_display() — L2977–3038
let floor_gate_display = self.runtime.display
    .energy_to_display_unit(
        self.runtime.display.floor_energy
            * self.runtime.tunables.persistence.temporal_decay_floor_gate_multiplier,
        self.runtime.tunables.display,
        &self.display_lut,
        self.display_lut_practical_max_energy,
        self.display_lut_log_range_inv,
    ).max(ENERGY_SUM_EPSILON);

for ((dst, &energy), previous) in column.iter_mut()
    .zip(self.linear_column.iter())
    .zip(self.prev_display_column.iter())
{
    let current = self.runtime.display.energy_to_display_unit(
        energy,
        self.runtime.tunables.display,
        &self.display_lut,
        self.display_lut_practical_max_energy,
        self.display_lut_log_range_inv,
    );
    let prev = *previous;
    let strength = prev / (prev + floor_gate_display);
    let decay_shape = self.runtime.tunables.persistence.temporal_decay_min_blend
        + self.runtime.tunables.persistence.temporal_decay_strength_blend * strength;
    let decay = SPECTROGRAM_TEMPORAL_DECAY * decay_shape;
    *dst = current.max(prev * decay);
}
self.prev_display_column.copy_from_slice(column);
```

**Private default-disabled branch:** in
`stage_apply_persistence_and_display()` (L2981),
`skip_temporal_persistence` would write `dst = current` directly (no
`max(current, prev * decay)` branch). Shipping construction leaves this false.

**Step by step:**

1. Convert current linear energy to display unit (0..1) via `energy_to_display_unit()`.
2. Compute `strength` — how strong the previous display value was relative to the floor gate. Strong → strength near 1.0. Weak → near 0.0.
3. `decay_shape = 0.40 + 0.60 × strength`:
   - Strong signals: decay_shape ≈ 1.0 → effective decay ≈ 0.67
   - Near-floor signals: decay_shape ≈ 0.40 → effective decay ≈ 0.27
4. `*dst = max(current, prev × decay)` — keep whichever is larger: fresh energy or decayed trail.
5. Store result in `prev_display_column` for next hop's decay computation.

```
Effective decay rates:
  Strong ridge: 0.67 × 1.00 = 0.67 per hop (persistent, ~3 hop half-life)
  Medium signal: 0.67 × 0.70 = 0.47 per hop
  Near-floor:    0.67 × 0.40 = 0.27 per hop (fades fast, ~1 hop half-life)
```

### Why We Chose This

- **Display-domain decay (V14 B2)**: Before V14, decay happened in linear energy domain, then converted to display. This made visual persistence non-uniform — very loud signals had absurdly long trails because the dB compression hadn't been applied yet. Decaying after display mapping makes visual persistence uniform.
- **Strength-dependent shape**: Without it, near-floor residuals from Gaussian deposition tails and leakage persist at the same rate as real signal, creating visible haze. The floor gate makes weak residuals decay ~2.5× faster.
- **`prev * decay` vs. exponential**: This is a simple exponential decay with variable rate. The `max(current, decayed)` ensures new energy always appears immediately, never suppressed by a decaying trail.

### If You Change This

- **Higher `SPECTROGRAM_TEMPORAL_DECAY` (e.g., 0.85)** → more persistent trails, smoother waterfall, but ghost-prone. Old ridges take longer to disappear.
- **Lower (e.g., 0.50)** → more flicker, drier feel. Trails disappear in 1–2 hops. Moving tones look dotted.
- **Higher `PersistenceTunables.temporal_decay_min_blend` (e.g., 0.60)** → weak residuals linger longer, more haze. The "ghost cleanup" is less aggressive.
- **Lower (e.g., 0.20)** → very aggressive cleanup of weak signals. Low-level detail disappears quickly, cleaner but potentially harsh.
- **Higher `PersistenceTunables.temporal_decay_floor_gate_multiplier` (e.g., 20.0)** → the threshold for "weak signal" rises, more signals are treated as "near-floor" and fade fast.
- **Lower (e.g., 5.0)** → only truly silent residuals get fast decay. More mid-level haze survives.

### Terms To Remember

- **Display-domain decay**: Decay applied after energy→display mapping, not before.
- **Strength-dependent decay**: Weaker signals decay faster to prevent haze accumulation.
- **Floor gate**: Threshold that separates "real signal" (slow decay) from "residual" (fast decay).

---

## Module 15: Display Mapping

### What Problem This Block Solves

Linear energy values have enormous dynamic range (quiet sounds may be 1/1,000,000th the energy of loud sounds). The renderer needs values in 0..1 with a perceptually balanced distribution. This mapping must happen in the DSP, not the renderer, to maintain the display contract.

### Plain-Language View

Think of a brightness control on a TV with five stages:
1. Below the noise floor → black (0.0)
2. For normal in-range energy, use a precomputed log-spaced LUT to avoid per-row `log10`/`powf`
3. Out-of-range values fall back to the exact dB + soft-floor + gamma mapping
4. Soft-floor fade: first 8 dB above floor are gradually introduced (prevents harsh noise-floor edge)
5. Shadow gamma: lift quiet detail (gamma < 1.0 compresses the bright end, expanding the dark end)

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Type**: `SpectrogramDisplayConfig` (L1548)
**Function**: `energy_to_display_unit()` (L1565)
**Helper**: `build_display_energy_lut()` (L2057)
**Tunables/constants**: `DisplayTunables.shadow_gamma = 0.85` (L143), `DisplayTunables.display_energy_lut_size = 1024` (L144), `SPECTROGRAM_DISPLAY_FLOOR_DB = -90.0`, and `SPECTROGRAM_DISPLAY_CEILING_DB = -20.0` (in `dsp_consts.rs`)

### What The Code Is Doing

```rust
// SpectrogramDisplayConfig — L1548
struct SpectrogramDisplayConfig {
    floor_db: f32,          // fixed -90 dB floor from SPECTROGRAM_DISPLAY_FLOOR_DB
    ceiling_db: f32,        // -20 dB (SPECTROGRAM_DISPLAY_CEILING_DB)
    floor_energy: f32,      // db_to_energy(floor_db) — precomputed
    soft_floor_db: f32,     // floor_db + 8.0 — fading zone
}

// energy_to_display_unit() — L1565 (LUT-backed fast path + exact fallback)
fn energy_to_display_unit(
    self,
    energy: f32,
    display_tunables: DisplayTunables,
    lut: &[f32],
    practical_max_energy: f32,
    log_range_inv: f32,
) -> f32 {
    if energy <= self.floor_energy { return 0.0; }
    if lut.is_empty() || log_range_inv <= 0.0 || energy > practical_max_energy {
        return self.energy_to_display_unit_exact(energy, display_tunables); // dB + soft-floor + gamma
    }
    let normalized = ((energy / self.floor_energy).ln() * log_range_inv).clamp(0.0, 1.0);
    let pos = normalized * (lut.len().saturating_sub(1)) as f32;
    let i0 = pos.floor() as usize;
    let i1 = (i0 + 1).min(lut.len().saturating_sub(1));
    let t = pos - i0 as f32;
    lut[i0] + (lut[i1] - lut[i0]) * t
}
```

**Mapping chain:**

```
Linear energy: 0.000001
  → Below floor_energy? No (floor is e.g., 1e-9)
  → dB: 10 × log10(0.000001) = -60 dB
  → Normalize: (-60 - (-90)) / (-20 - (-90)) = 30/70 ≈ 0.43
  → Soft floor: -60 > soft_floor (-82), so no dimming
  → Gamma: 0.43^0.85 ≈ 0.49
  → Display unit: 0.49

Linear energy: 1e-9 (at floor)
  → Below floor_energy? Yes → 0.0

Linear energy: 1e-8.5 (just above floor, in soft zone)
  → dB: -85
  → Normalize: (-85 - (-90)) / 70 ≈ 0.07
  → Soft floor: -85 < -82, so t = (-85 - (-90))/8 = 0.625, unit *= 0.625 → 0.044
  → Gamma: 0.044^0.85 ≈ 0.07
  → Display unit: 0.07 (very dim, soft introduction)
```

### Why We Chose This

- **Logarithmic (dB) scale**: Matches human hearing perception. A 10× energy increase is perceived as "twice as loud," which is a 10 dB change.
- **LUT fast path**: The curve is precomputed once (1024 log-spaced samples), so hot-path mapping is mostly lookup + interpolation with only one `ln()`.
- **Observed impact**: This LUT path reduced per-cell transcendentals without visual regression, but manual end-to-end telemetry may still read as neutral depending on total pipeline cost.
- **Soft floor**: Without it, the noise floor creates a hard visible edge — everything below floor_db is black, everything just above is suddenly visible. The 8 dB fade-in zone smooths this transition.
- **Shadow gamma (0.85 < 1.0)**: Expands the dark end of the range, making quiet detail more visible without washing out bright content. Think of it as "lifting the shadows" in photo editing.
- **DSP-owned mapping** (Load-Bearing Rule #3): If the renderer did this conversion, partial texture uploads and full rebuilds could produce different results if the mapping parameters drifted.

### If You Change This

- **Lower `display_floor_db` (e.g., -100)** → more low-level detail visible, but noisier image. Pickup noise, quantization, and FFT leakage become visible.
- **Higher `display_floor_db` (e.g., -70)** → cleaner image but quiet content (room ambience, quiet instruments) disappears.
- **Lower `ceiling_db` (e.g., -30)** → strong signals saturate earlier, more of the display range devoted to quiet content.
- **Higher `ceiling_db` (e.g., -10)** → more headroom for loud signals, but quiet content gets compressed into a smaller range.
- **Higher `DisplayTunables.shadow_gamma` (e.g., 0.95)** → less shadow lifting, more contrast between loud and quiet. Quiet detail harder to see.
- **Lower gamma (e.g., 0.45)** → more shadow lifting, quiet content brighter. Risk of washing out the image.
- **Removing soft floor** → hard noise-floor edge visible as a discontinuity in the waterfall.
- **Reducing `DISPLAY_ENERGY_LUT_SIZE` too far** → quantization/banding risk in the darkest range.

### Terms To Remember

- **Display unit**: The 0..1 value the renderer receives. Already dB-compressed, gamma-adjusted, and soft-floored.
- **Soft floor**: 8 dB fade-in zone above the noise floor.
- **Shadow gamma**: Power curve that lifts quiet detail (γ < 1.0 expands dark values).
- **Practical max energy**: LUT upper bound (`db_to_energy(ceiling_db)`); above this, mapping uses exact fallback.
- **Display contract**: The agreement that DSP produces display units and the renderer must not re-map them.

---

## Module 16: Circular Grid, Snapshot, Telemetry

### What Problem This Block Solves

The spectrogram image grows infinitely over time, but we only display a fixed-width history window. A circular buffer avoids shifting the entire grid on every new column. A same-index marker ring keeps clip metadata aligned with those columns, and the snapshot provides zero-copy borrowed views for the renderer.

### Plain-Language View

Think of a vinyl record: the groove wraps around in a circle, and the needle follows. The spectrogram grid is similar — new columns overwrite old ones at the "head" position, which wraps around. The `column_counter` (like a revolution counter) tells the renderer how far the record has spun in total.

### Implementation Mapping

**File**: `dsp/src/modules/spectrogram.rs`
**Types**: `Spectrogram`, `SpectrogramSnapshot`, `ColumnSlot`
**Functions**: `drain_ready_columns()`, `get_snapshot()`,
`process_with_stream_position_publish()`

### What The Code Is Doing

**Grid storage (inside `Spectrogram`):**

```rust
pub struct Spectrogram {
    grid_data: Vec<f32>,    // grid_w × grid_h flat array
    clip_markers: Vec<Option<SpectrogramColumnClipMarker>>, // one entry per grid column
    grid_head: usize,       // next column to write
    column_counter: u64,    // monotonic columns in this stream epoch
    grid_w: usize,          // number of columns in circular buffer
    grid_h: usize,          // number of rows (frequency resolution)
    latest_source_position: Option<StreamPosition>,
    stream_epoch: Option<u32>,
    // ...
}
```

**Draining completed columns (`drain_ready_columns()`):**

```rust
fn drain_ready_columns(&mut self, current: StreamPosition) -> AppliedColumns {
    let mut applied = AppliedColumns::default();
    while let Ok(slot_idx) = self.worker.ready_rx.try_recv() {
        ::perf::trap!("dsp.spectrogram.column_emission_scroll_bookkeeping", {
            let slot = self.worker.slots[slot_idx].lock().unwrap();
            if slot.source_position.epoch == current.epoch
                && slot.source_position.head_frame <= current.head_frame
            {
                let start = self.grid_head * self.grid_h;
                let end = start + self.grid_h;
                self.grid_data[start..end].copy_from_slice(&slot.pixels);
                self.clip_markers[self.grid_head] = slot.clip_marker;
                self.latest_source_position = Some(slot.source_position);
                self.grid_head = (self.grid_head + 1) % self.grid_w;
                self.column_counter = self.column_counter.saturating_add(1);
                applied.count += 1;
                applied.worker_process_ns += slot.process_ns;
            }
            let _ = self.worker.free_tx.send(slot_idx);
        });
    }
    applied
}
```

**Snapshot (`get_snapshot()`):**

```rust
pub fn get_snapshot(&self) -> SpectrogramSnapshot<'_> {
    SpectrogramSnapshot {
        grid: self.grid_data.as_slice(),       // zero-copy borrow
        clip_markers: self.clip_markers.as_slice(), // zero-copy, grid-index aligned
        grid_domain: SpectrogramGridDomain::DisplayUnit,
        width: self.grid_w,
        height: self.grid_h,
        head_col: (self.grid_head + self.grid_w - 1) % self.grid_w,
        column_counter: self.column_counter,
        hop_size: self.hop_size,
        columns_per_second: self.sample_rate / self.hop_size as f32,
        visible_history_seconds: (self.grid_w * self.hop_size) as f32 / self.sample_rate,
        display_floor_db: self.display_floor_db,
        display_ceiling_db: self.display_ceiling_db,
        telemetry: self.worker.telemetry.snapshot(snapshot_age_ms),
        source_position: self.latest_source_position,
    }
}
```

**Key fields the renderer uses:**
- `grid` — the flat f32 array (display units, 0..1)
- `clip_markers` — an optional low/mid/high peak-row marker per physical grid
  column; reset, wrapped, and written in lockstep with `grid`
- `grid_domain = DisplayUnit` — tells renderer not to re-map
- `width`, `height` — grid dimensions
- `head_col` — the most recently written column (renderer draws starting from `head_col + 1`, wrapping around)
- `column_counter` — monotonic within one stream epoch, drives scroll position;
  resetting it with a cleared epoch makes the renderer cold-initialize rather
  than leave old texture columns visible
- `columns_per_second`, `visible_history_seconds` — for scroll timing and axis labels
- `telemetry` — diagnostic counters for hops processed/dropped/backlog, plus `process_ns` and per-stage timings (`prepare_ns`, `schedule_ns`, `analyze_ns`, `compose_ns`, `persist_ns`)
- `source_position` — the newest applied worker column's source head, hop-sized
  delta, and epoch
- `record_first_render_through()` — a snapshot-private perf hook called only
  after the renderer has submitted texture/draw work. It records every newly
  painted current-epoch column in that range, de-duplicates prior ranges, and
  is inert outside a perf recording
- `dsp.spectrogram.column_emission_scroll_bookkeeping` `perf` trap — isolates column emission + head/counter bookkeeping in the main thread

`sync_stream_epoch()` clears both `grid_data` and `clip_markers`; full
`update_config()` reconstruction provisions both rings at the new width. A
marker therefore can never survive after the heatmap column it describes has
been invalidated or overwritten.

After the drain, `process_with_stream_position_publish()` maps
`applied_columns` to the data-bus contract:

| Outcome | Condition | Bus source/generation effect |
|---|---|---|
| `Fresh(snapshot)` | One or more columns were applied | Uses `snapshot.source_position`; increments Spectrogram `content_generation` |
| `Held(NoNewAudio)` | No column applied and ingest delta was empty; this is the module outcome before bus normalization | Retains prior lane source/generation |
| `Held(GateNotReady)` | Delta arrived but no completed column was ready | Retains prior lane source/generation |

The render identity is always the current `FrameClockSnapshot.render_id`; it is
not substituted for column provenance.

`Held(GateNotReady)` is the only non-empty-delta no-column **publish reason**.
It is deliberately separate from the diagnostic
`SpectrogramGateState::{WorkerPending, AwaitingWindowOrHop}` classification:
`WorkerPending` identifies queued, in-flight, or ready worker work, while
`AwaitingWindowOrHop` identifies a non-empty input that has not yet made a hop
due. Neither diagnostic state changes the held reason or substitutes for the
other.

At the current default `256`-frame hop, the worker produces about `187.5`
internal columns/s at 48 kHz. The bus cannot publish each one separately: a
single provider/analyzer cycle applies every ready column and produces one
`Fresh(snapshot)`. Consequently the steady lane fresh rate is provider-paced,
while `column_counter` and `columns_per_second` retain the true internal column
cadence. After `250 ms` of consecutive empty provider cycles, the bus stores
the held reason as `ProviderStarve`; audio arrival or an epoch transition resets
that classification timer.

When the provider epoch changes, `AnalysisDataBusState::begin()` clears prior
lane generation/source history. Unlike synchronous analyzers, Spectrogram is
not reconstructed: `Spectrogram::sync_stream_epoch()` clears display storage,
head/counter/timestamp, and latest provenance in place before enqueue/drain.
The queue observes the epoch even on an empty first cycle; the engine resets
ring/band phase state when it next ingests that epoch. Every ready slot is
still checked against the current epoch, so an already-ready or late
old-epoch worker result is discarded rather than applied; the ready-slot fence
records this as `ready.rejected_epoch`.

For a fresh publication, the Spectrogram lane's exact CPU attribution is
`analyzer_handoff_ns + sum(ColumnSlot.process_ns for accepted current-epoch
columns applied in this call)`. Rejected slots are not charged; this is not
cross-thread wall-clock latency. The
`dsp.spectrogram.analyzer_dispatch_handoff` trap continues to expose the
analyzer-thread wall cost independently, while `SpectrogramTelemetrySnapshot`
continues to expose the last worker hop and its stage breakdown.

`AnalyzerCycleTelemetry` separately hands the fixed
`SpectrogramCycleTelemetry` boundary to `BusTelemetry`. The aggregate retains
the declared hop, sample-queue capacity, ready-slot capacity, gate subtype,
handoff time, applied worker time, worker/apply source age, snapshot age, and
cumulative start/end counters. It closes three compatible-unit equations:

Worker and apply source-age distributions are sampled when a ready result is
actually applied. A worker can publish between analyzer invocations, so
same-cycle `ready_produced` is not a valid sampling gate for the applied
result's worker age.

```text
backlog_start + hops_due
  = processed + dropped_ingest + trimmed
    + backlog_end

in_flight_start + hops_scheduled
  = hops_processed + in_flight_end

ready_queued_start + ready_produced
  = ready_applied + rejected_epoch + rejected_future_source
    + send_failed + ready_queued_end
```

The backlog gauge includes a currently scheduled hop; `in_flight` is therefore
used only by the schedule/processed identity and is not added to the hop
backlog identity.

The aggregate names `awaiting_hop`, worker wait, worker backlog, processing
loss, and contract residuals independently. Epoch-discarded queue/ready work is
recorded but is not treated as steady-state processing loss; facade/queue
tail/chronology/overflow loss, ingest/trimmed hops, slot starvation,
future-source rejection, and send failure are.

Worker-pending cycles alone are an expected asynchronous handoff. They become
`spectrogram_worker_late` only when p95 snapshot age exceeds the larger of the
measured provider p95 interarrival and frame budget, or when the fixed ready
slot pool is starved.

### Perf-Only Correlated Handoff Latency

`SpectrogramHandoffLatencyProbe` is intentionally **not** part of
`AnalysisDataBus`, `AnalyzerCycleTelemetry`, or console bus telemetry. The app
prepares its bounded storage immediately before `perf::set_enabled(true)` for
an explicit native recording. When perf is disabled, every recorder returns before taking
the probe mutex; normal processing therefore performs no probe allocation or
locking. The probe is also explicitly armed by native recording setup, so
ordinary deterministic `perf` trap scenarios do not take its mutex either.

During a recording, the probe keeps a fixed 2,048-entry source-range enqueue
history and a fixed 4,096-entry applied-column sample ring. A worker column is
matched by stream epoch and source head against the enqueue range that contains
it. The applied sample keeps that epoch with its epoch-local column counter, so
a counter reset cannot cross-match an old rendered sample. An accepted slot then
records these monotonic timestamps:

```text
enqueue → worker start → worker ready → UI apply → first render
```

The renderer records the final edge only when its texture has actually advanced
through a newly painted column range ending at `last_column_counter`, not merely
when it sees a new borrowed snapshot. This means `apply_to_first_render`
includes intentional scroll chasing, downsample/upload work, and normal
UI-frame waiting. Repeated held frames do not duplicate a sample. Epoch-rejected
and future-source slots do not enter the aggregate.

At perf finalization, `PeakTraceApp` snapshots the probe and writes the optional
in-process `spectrogram_handoff_latency` collector alongside the normal native
diagnostics. Its JSON sidecar is
`diagnostics/spectrogram_handoff_latency.json`; it carries nearest-rank
p50/p95/p99 (nanoseconds) for `queue_to_worker_start`, `worker_compute`,
`ready_to_apply`, `enqueue_to_apply`, and `apply_to_first_render`, plus counts
for unmatched/overwritten correlation records. A zero applied-column run is
marked partial rather than being mistaken for a healthy latency measurement.

The normal analyzer path and the generic perf-harness finalizer are the only
settlement mechanisms used by production and tests. There is deliberately no
spectrogram-specific worker wait, join, receive-with-timeout, or DSP test seam.

### Why We Chose This

- **Circular buffer** avoids shifting `grid_w × grid_h` floats on every column (which would be O(grid_w × grid_h) per hop — unacceptable).
- **Zero-copy snapshot** (borrowed slice) avoids cloning the entire grid per frame.
- **Epoch-local monotonic `column_counter`** gives the renderer a reliable
  scroll position while one PCM timeline is continuous. Its deliberate reset
  accompanies a completely cleared grid and forces renderer cold
  initialization at a discontinuity.
- **`grid_domain = DisplayUnit`** enforces the display contract: the renderer must NOT apply dB conversion, gamma, or any other transformation.
- **Separate render/source identities** expose worker backlog honestly: a
  column can be fresh in the current render cycle while its source head is
  several audio frames behind the current provider head.

### If You Change This

- **Changing `grid_domain`** → renderer would need to guess or hardcode the mapping, breaking the display contract.
- **Non-monotonic `column_counter` within an epoch** → scroll logic fails (it
  uses the counter to compute `oldest_u` for wrapped drawing). Reset it only
  with a complete epoch/grid reset.
- **Replacing circular buffer with shifting** → O(N) per column, visible performance impact at high columns_per_second.
- **Cloning grid_data into snapshot** → per-frame allocation of grid_w × grid_h × 4 bytes, violating zero-allocation constraint.
- **Dropping `source_position` in a worker slot** → the bus would have to stamp
  asynchronous output with the current ingest head, hiding actual latency.
- **Keeping grid/counter state across an epoch** → old pixels remain visually
  mixed with a new coordinate domain, even if lane generation was reset.
- **Charging all drained slots** → discarded stale work would inflate the
  current epoch's bus timing; only applied current-epoch columns count.

### Terms To Remember

- **Circular grid**: Fixed-size column buffer where the head wraps around.
- **Column counter**: Monotonic number of columns written in the current stream
  epoch; resets together with a cleared grid.
- **Snapshot**: Zero-copy borrowed view of the grid for the renderer.
- **Display contract**: DSP produces display units; renderer must not re-map.
- **Content generation**: Per-lane counter advanced only when at least one new
  column is applied.

---

### DSP Performance Stage Mapping

The DSP side records the historical `G0`-`G3` stage boundaries with `perf` trap ids:

| Historical stage | `perf` trap id | Code region |
|--------------|----------------|-------------|
| `G0 analyzer_dispatch_handoff` | `dsp.spectrogram.analyzer_dispatch_handoff` | `Analyzer::process_into_impl()` spectrogram dispatch |
| `G1 spectrogram_process_total` | `dsp.spectrogram.spectrogram_process_total` | `Spectrogram::process_with_stream_position_publish()` ingest and ready-column drain |
| `G2 transform_reassignment_core` | `dsp.spectrogram.transform_reassignment_core` | worker-thread band FFT/reassignment/deposition |
| `G3 column_emission_scroll_bookkeeping` | `dsp.spectrogram.column_emission_scroll_bookkeeping` | main-thread ready-column copy, head update, counter increment |

The correlated handoff probe does not create `perf::trap!` spans: trap spans are
per-thread CPU work, whereas these timestamps cross worker and UI threads and
are wall-clock latency stages. Read the dedicated diagnostic sidecar instead of
summing CPU traps to estimate end-to-end delay.

---

## Module 17: Renderer — Downsample, Color, Upload, Scroll

### What Problem This Block Solves

The realtime DSP grid is `1024` columns × `4096` rows, while the display panel
can be any size. The renderer must: downsample/upsample to panel dimensions,
map display units to colors, upload to GPU texture efficiently, and scroll
smoothly.

### Implementation Mapping

**File**: `app/src/components/spectrogram_component.rs`

Renderer instrumentation records the historical spectrogram `G*` stage boundaries with `perf` trap ids. `G4` is split into three disjoint sub-stages, and `G5.1` is un-nested so texture upload time is no longer double-counted inside the full-rebuild path. `G5` (`ui_draw_uv_prep`) and `G5.2` through `G5.5` are **sibling** scopes (no outer `G5` wrapping `G5.2`), so summed stage times do not double-count wrapped-texture wall time. The ignored artifact harness, compiled with `perf-test-support`, enables steady pacing on its own component instance so `smooth_scroll` tracks `column_counter` and partial uploads record every iteration; normal builds compile out that field and branch. See `docs/performance.md`.

| Historical stage | `perf` trap id | Code region |
|--------------|----------------|-------------|
| `G4.0 ui_prep_downsample_full` | `ui.spectrogram.ui_prep_downsample_full` | full-rebuild downsample + pool + LUT write; cold-init clear path |
| `G4.1 ui_prep_downsample_partial` | `ui.spectrogram.ui_prep_downsample_partial` | dirty-span downsample, wide partial or per-span |
| `G4.2 ui_prep_patch_staging` | `ui.spectrogram.ui_prep_patch_staging` | `patch_image_for_span` copy into the staging buffer |
| `G5 ui_draw_uv_prep` | `ui.spectrogram.ui_draw_uv_prep` | UV / wrap-phase prep before painting |
| `G5.1 texture_upload_dirty_rect` | `ui.spectrogram.texture_upload_dirty_rect` | `texture.set`, `load_texture`, and `set_partial` upload |
| `G5.2 image_submission` | `ui.spectrogram.image_submission` | wrapped texture submission through `draw_wrapped_texture` |
| `G5.3 axes_grid_legend` | `ui.spectrogram.axes_grid_legend` | axes/grid/legend overlay stage |
| `G5.4 hover_overlay_crosshair` | `ui.spectrogram.hover_overlay_crosshair` | hover + crosshair overlay |
| `G5.5 clip_marker_overlay` | `ui.spectrogram.clip_marker_overlay` | optional clipped-hop marker overlay |

`app/tests/spectrogram_perf.rs` uses `perf::scenario::run` for warm-up, measured iterations, all-thread snapshotting, and throughput calculation. The smoke test asserts representative `perf` trap ids are recorded in the snapshot.

Shared math correctness is covered separately by `dsp/tests/utils_contracts.rs`:
known hybrid-scale anchors, amplitude/power dB floors, Gaussian and
Blackman-Harris windows, independent window derivatives, and time-ramp
centering. Crate-private utility tests exercise complex frequency correction,
three-bin local-maxima boundaries, weak-signal rejection, oversized-frame
prefix handling, and confidence. Tukey tests additionally pin the interior
cosine taper at partial strength. The peak-hold display helper treats
zero step as unit stride; normal positive-step processing is unchanged. Spectral
scratch-capacity tests pin the maximum number of alternating strict interior
peaks without excess reservation. These
checks do not alter waterfall merge/deposition or renderer state and do not
replace live visual verification for changes to those paths.

Artifact generation is owned by the `perf` crate. The spectrogram matrix is declared in `perf/matrix/spectrogram.toml` and bound into typed scenarios by `app/tests/spectrogram_perf.rs`, while deterministic fixtures/rolling windows come from `perf/src/fixture.rs`. Ignored benchmark runs write compact comparison-complete artifacts by default (`summary.json`, `report.md`, `metrics.json`, `metadata.json`, then terminal `run.json`); full detail adds `detail/matrix.csv`, `detail/folded.stacks`, and one streamed `detail/spans.json`. This matters for spectrogram because worker-thread `G2` and UI-thread `G5.*` remain separate timelines in exact metrics and full span detail instead of being merged into a fake single-thread wall-clock path.

---

### 17.1 Size Mapping And Cached Ranges

**Functions**: `ViewMapping::new()` / `at_phase()` in
`app/src/components/spectrogram_component/view.rs`, and `rebuild_source_ranges()`.

The rectangle is snapped to device-pixel edges **before** calculating target
width/height. Those dimensions are capped by source size. The same rectangle
owns image geometry, clipping and overlay projection, avoiding a 512-pixel
texture stretched across independently rounded 513-pixel draw edges.

When source grid size or panel size changes, the renderer precomputes per-destination-pixel source ranges: which source columns/rows map to each output pixel. These are cached in `source_x_ranges` (column mapping + `peak_lock` strength + cached `is_single_col` flag) and `source_y_ranges` (row mapping + cached `is_single_row` flag). The cached flags let the hot pixel loop enter the 1:1 fast path with a single `is_single_col & is_single_row` AND instead of two subtractions.

The Y-axis mapping uses a **visible floor of 5 Hz** (`VISIBLE_FREQ_MIN_HZ`, L239) even though DSP data starts at `FREQ_MIN = 10 Hz`. This adds visual breathing room at the bottom, preventing the lowest bass frequencies from being cramped against the panel edge.

The source-to-display scale mapping converts between two different scale ranges:
- Source: `spectrogram_scale(10 Hz)` to `spectrogram_scale(20000 Hz)` (DSP grid)
- Display: `spectrogram_scale(5 Hz)` to `spectrogram_scale(20000 Hz)` (visual range)

This means the bottom ~5% of the display shows empty space below the DSP's lowest data point.

### 17.1.1 Clipped-Hop Marker Overlay

After cold initialization, `draw_clip_marker_overlay()` iterates the borrowed
`snapshot.clip_markers` ring after the normal texture and axis passes. It maps
the physical source column to its pooled destination texel center, then through
the heatmap's actual wrapped UV crop using `ViewMapping::source_column_x()`.
For source column `c`, source width `S` and target width `T`, its bucket is
`((c + 1) * T - 1) / S`, the inverse of the integer-rounded source ranges.
The horizontal one-texel crop on each side is included; cropped marker centers
stay outside the shared painter clip rather than wrapping onto the other edge.
Phase, crop and points-per-texel are cached once per view. Each marker column
uses the bounded one-ring offset to wrap with a single conditional addition.
The overlay maps each source row through the source/display frequency
scales used by `rebuild_source_ranges()`.
`clip_marker_neighborhood_display_unit()` takes the max display unit across the
3-row Gaussian neighborhood `[row - 1 ..= row + 1]`. The same rounded display
index used by the heatmap selects a pair from `clip_marker_color_lut`: exact
glow/core colors derived once from each of the 256 heatmap colors at construction.
The frame loop performs no HSV conversion. The pair table occupies 2048 bytes,
replacing the runtime 1024-byte Color32 table; the net retained increase is
1024 bytes, with no new per-frame allocation. The packed `u32` heatmap LUT is
unchanged. The old scalar color mapping remains a test reference, and a real
overlay test checks exact bytes across all display buckets and changing pixels
at fixed chronology. Both marker
layers share `ui_consts::spectrogram_clip_hue()`: the source HSV hue is rotated
to the opposite side of the wheel, a small warm-source bias protects the
orange/yellow complement, and a strong 70% pull toward cyan (`180°`) makes
markers read as neon cyan — warm ridges land near `192–195°`, pink near `167°` —
while keeping slight hue variation instead of one flat color.

Each marker is a neon "hot core + colored bloom" built by
`push_clip_marker_quads_with_colors()`:

- **Core**: construction-time `ui_consts::spectrogram_clip_color()` — at least `0.96` saturation,
  full (`1.0`) HSV value, then a 30% lightness lift — painted as an opaque,
  device-aligned 2×2 physical-pixel square (`CLIP_MARKER_EDGE_PIXELS`).
- **Glow**: construction-time `ui_consts::spectrogram_clip_glow_color()` — the same hue at full
  saturation and value with no white lift — baked into an alpha glyph as two concentric
  translucent halos, `CLIP_MARKER_GLOW_LAYERS = [(6 px, 0.16), (4 px, 0.42)]`
  (edge in physical pixels, opacity via premultiplied `gamma_multiply`).
- **Grain** (`push_clip_marker_grain()`): a blurry outer "intermodulation"
  glow of `CLIP_MARKER_GRAIN_COUNT = 10` soft blobs in the glow hue, scattered
  mostly along the frequency axis to hint that clipping distortion smears
  energy into sidebands above and below the clipped component. Each blob picks
  above/below at random, a vertical distance between
  `CLIP_MARKER_GRAIN_INNER_Y_PIXELS = 2` and `CLIP_MARKER_GRAIN_REACH_Y_PIXELS =
  16` with a squared bias toward the core, and horizontal jitter up to
  `CLIP_MARKER_GRAIN_REACH_X_PIXELS = 3`. One random strength `s` sets both the
  radius, `CLIP_MARKER_GRAIN_RADIUS_PIXELS = 1.5–3 px`, and the center opacity,
  `CLIP_MARKER_GRAIN_MAX_OPACITY (0.6) × (1 − distance / reach) × (0.5 + 0.5 s)`,
  so larger blobs are brighter. `push_soft_blob()` draws each blob as a
  hexagonal triangle fan (`CLIP_MARKER_GRAIN_RIM`) with the color on the center
  vertex and `TRANSPARENT` rim vertices. `clip_marker_glow_atlas()` samples
  the same hexagonal cone weight at physical-pixel centers, composites the
  grain followed by both halos, and stores neutral premultiplied alpha.
  All construction happens once at the first clipped frame; steady frames
  only draw a tinted texture quad.
  Blob centers are not pixel-snapped (they are soft), but they are offset from
  the snapped core center, so the pattern moves rigidly with its marker. The
  pattern is selected by `clip_marker_grain_seed(column_counter, row) % 256`.
  Each atlas variant is generated with SplitMix64 from its own fixed seed.
  A marker keeps the same variant every frame while scrolling (no shimmer);
  variants may repeat across different markers. This preserves the grain
  distribution rather than the former unique per-marker pattern.

`clip_marker_rect()` centers every quad on the mapped `(x, y)` coordinate
before physical-pixel snapping. Each 16×40 physical-pixel glyph stays
concentric with the core; its transparent gutter and nearest filtering keep
neighboring atlas cells separate at every display scale. The 256×640 atlas is
immutable and consumes 0.625 MiB of RGBA8 texels. Geometry accumulates into
two `egui::Mesh` layers submitted once per frame — all tinted glow glyphs first,
then all cores — so in a dense clipped run neighboring glow never smears over
earlier cores and the run reads as a glowing line inside a blurry, grainy
sideband haze. `ClipMarkerMeshPool` retains three pairs of `Arc<Mesh>` values.
Each frame selects a pair whose glow and core both permit `Arc::get_mut`,
clears their vertex/index vectors without discarding capacity, and rebuilds
the same geometry. The painter receives only `Arc` clones, leaving the buffers
immutable until egui releases them. Clearing the vectors directly matters:
epaint 0.34.1's `Mesh::clear()` replaces its vertex vector. If all three pairs
remain retained, the pass builds an independent temporary pair without
overwriting earlier frames or growing the pool.

Capacity grows from the observed marker count
(`CLIP_MARKER_GLOW_VERTICES` / `CLIP_MARKER_GLOW_TRIANGLES`) and is retained
when clipping becomes sparser. After density warm-up, ordinary frame handoffs
reuse the same two Arc allocations and all four vector buffers. The pass
returns before acquiring a pair when no marker is present. Cost remains
linear in marker count: a 4-vertex glow plus a 4-vertex core and 12 indices
per marker. At 3,072 markers, freshly sized buffers occupy 0.609375 MiB per
pair (1.828125 MiB across three warmed slots); sparse histories need less, and
vector growth can retain additional capacity. This trades retained storage
for eliminating those recurring per-frame buffer allocations. The smaller geometry also reduces egui tessellation and GPU mesh uploads;
the atlas itself is never rebuilt or uploaded during steady rendering.

The normal tests protect both buffer identities after density changes,
retained-frame immutability, pool-exhaustion recovery, and exact mesh geometry
through real egui frame/tessellation handoffs. Cold dense-frame construction
also preserves the prepared capacities, while independent position/color and
partially filled-ring assertions protect wrapped coordinates and visibility
gates. A separate barycentric reference checks every atlas texel against
the original triangle-fan blur (one alpha-byte tolerance for raster rounding),
including halo order, neutral premultiplication, unique variants and empty
gutters. Repeated real egui handoffs assert that the atlas is uploaded once.
The [app-only mutation workflow](../tests/README.md#app-clip-marker-mesh-mutations)
and [scoped mutation audit](../audits/clip-marker-pool-mutations.md) document
verification of these contracts; they do not imply whole-spectrogram coverage.
Reproduce the dense 1,024- and
2,048-column CPU comparison with:

```sh
cargo test -p app --release --features perf-test-support --lib \
  benchmark_clip_marker_mesh_reuse -- --ignored --nocapture
```

The fresh-buffer control holds every pool slot so the same overlay builder
uses its independent allocation path; the pooled case releases frames
normally. Both include paint preparation and egui tessellation, use identical
deterministic clipped histories, and report p50/p95 without timing assertions.
They do not measure native compositing or GPU rendering.

Meshes deliberately replace `rect_filled()`: epaint tessellates a
rect no wider than twice its 1-physical-pixel feathering as an anti-aliased
line segment, which blended the 2-px marker's edges into the ridge and blurred
it. Raw mesh quads stay pixel-exact. Orange/yellow ridges become a pale cyan
core (≈ RGB `84, 215, 255`) with a saturated cyan glow (≈ `0, 195, 255`); pink
sources become a pale green-cyan core with a saturated aqua glow. The heatmap
itself stays unchanged.

When the setting is disabled, the complete `G5.5` loop and paint pass are
skipped. The toggle does not alter the DSP worker, texture, LUT, pooling,
outlier guard, or upload path; changing it therefore takes effect without a
worker respawn or waterfall reset. Markers are skipped during cold init because
that frame intentionally presents an empty texture.

### 17.2 Downsampling And Pooling

**Functions**: `downsample_snapshot_span_to_buffer()` (method on `&SpectrogramComponent`), `fill_row()`, `pool_max_sum()`, `pool_display_unit_block()`
**Constants/config**: `TONE_GAMMA = 1.0`, `LEGACY_PEAK_FLOOR_WEIGHT = 0.55`, `PEAK_LOCK_SPAN = 1.25`, `OUTLIER_CONTRAST_LIMIT = 8.0`, `OUTLIER_MEAN_CEIL = 0.03`, `OUTLIER_MAX_CEIL = 0.35`, `OUTLIER_MAX_BLEND = 0.35`, `RENDER_THREADS = 4`, `PAR_PIXEL_THRESHOLD = 32 * 1024`, `SIMD_MIN_ROWS = 4`

The pixel hot loop:
- Writes through `bytemuck::cast_slice_mut::<Color32, u32>(&mut buffer.pixels)` so stores go through a plain `u32` slice that the optimizer can vectorize more aggressively. The 256-entry color LUT is kept pre-cast as `color_lut_u32: Vec<u32>` so no per-lookup conversion is needed.
- Uses the precomputed `is_single_col` / `is_single_row` flags to enter the 1:1 fast path with one bool AND instead of two subtractions.
- `display_unit_to_lut_index` is branch-free: `((u.clamp(0,1) * 255 + 0.5) as u32) as usize`. The `TONE_GAMMA` tone-curve branch is a compile-time `if TONE_GAMMA != 1.0` and is dead-code eliminated while `TONE_GAMMA == 1.0`.
- `pool_display_unit_block` is `#[inline(always)]`; the peak-strength term uses an explicit `effective_max * effective_max` instead of `powi(2)`.
- `pool_max_sum` is the inner reduction. When `src_rows >= SIMD_MIN_ROWS (4)` it loads each source column's rows through `wide::f32x4` chunks of 4, accumulating `max_v = max_v.max(v)` and `sum_v += v` in 4 lanes, then tails anything below a multiple of 4 with scalars. The 4 SIMD lanes are collapsed pairwise (`max(a,b).max(max(c,d))`, `(a+b)+(c+d)`) so the result is reproducible run-to-run regardless of the SIMD backend `wide` picks, and is bit-exact against the naive scalar reduction on `TONE_GAMMA == 1.0` after the 256-bucket LUT quantization (see `app/tests/spectrogram_downsample_regression.rs`).
- Destination-row fan-out is parallelized via rayon `par_chunks_mut(dst_w)` over `buffer.pixels` viewed as `&mut [u32]`, zipped with `source_y_ranges`, executed on a dedicated 4-worker `rayon::ThreadPool` owned by `SpectrogramComponent`. Spans with at least `PAR_PIXEL_THRESHOLD = 32 * 1024` pixels use the pool; smaller spans stay sequential to avoid dispatch overhead. Both the full-rebuild branch (`G4.0`) and the wide-partial / narrow-partial branches (`G4.1`) share the same parallel core via `downsample_snapshot_span_to_buffer`.

**1:1 fast path**: When one source pixel maps to one destination pixel, the value is copied directly through the color LUT.

**Multi-pixel pooling**: When multiple source pixels collapse into one destination pixel:

```rust
fn pool_display_unit_block(mean_value: f32, max_value: f32, peak_lock: f32) -> f32 {
    let mut effective_max = max_value;

    // Outlier speckle guard (skips very bright peaks or high-mean blocks)
    if mean_value <= 0.03 && effective_max <= 0.35 {
        let contrast = effective_max / (mean_value + 1.0e-4);
        if contrast >= 8.0 {
            effective_max = mean_value + (effective_max - mean_value) * 0.35;
        }
    }

    // Dynamic peak-lock pooling: strong signals (e.g. 1.0 white/yellow) enforce their own lock
    let peak_strength = effective_max * effective_max;
    let dynamic_peak_lock = peak_lock.max(peak_strength); 

    let legacy = mean_value.max(0.55 * effective_max);         // legacy floor
    let peak_locked = mean_value + dynamic_peak_lock * (effective_max - mean_value);
    
    peak_locked.max(legacy).clamp(0.0, 1.0)
}
```

**Peak lock** is computed per column group:

```rust
fn peak_lock_for_src_cols(src_cols: usize) -> f32 {
    let collapse_x = src_cols.saturating_sub(1) as f32;
    collapse_x / (collapse_x + PEAK_LOCK_SPAN)   // asymptotic: 0→0, ∞→1
}
```

This is an asymptotic curve: at low collapse (wide panel), peak_lock ≈ 0 (pure mean). At high collapse (narrow panel), peak_lock → 1.0 (pure max). The `PEAK_LOCK_SPAN = 1.25` controls how quickly the curve rises.

```
Peak lock behavior:
  1 source col → collapse=0, peak_lock=0.0 (mean only, 1:1 fast path)
  2 source cols → collapse=1, peak_lock=0.44 (blend)
  4 source cols → collapse=3, peak_lock=0.71 (mostly peak)
  10 source cols → collapse=9, peak_lock=0.88 (strongly peak)
```

**Outlier speckle guard**: Isolated bright pixels in a dark field (random noise speckle) would survive peak-lock pooling. The guard detects this pattern (low mean, low max, but high contrast) and blends the max down toward the mean.

### Why We Chose This

- **V15** introduced peak-lock pooling to replace pure-mean downsampling. Mean downsampling destroyed thin bright lines (single-pixel sustained tones) when the panel was narrower than the grid. Peak-lock preserves these lines by biasing toward the maximum.
- **Legacy floor (`LEGACY_PEAK_FLOOR_WEIGHT = 0.55`)**: A simpler peak-preservation rule from V14 that still catches cases peak-lock misses at very low collapse.
- **Outlier guard**: Without it, random noise speckles would appear as bright dots in quiet regions.

### If You Change This

- **Higher `LEGACY_PEAK_FLOOR_WEIGHT`** → thin lines brighter even at low collapse, but image looks harsher.
- **Lower `PEAK_LOCK_SPAN`** → peak lock activates sooner (at less collapse). Even moderately wide panels get peak-biased pooling.
- **Higher `OUTLIER_CONTRAST_LIMIT`** → speckle guard activates less often, more noise dots visible.
- **Lower `OUTLIER_MEAN_CEIL`** → guard only activates in very dark regions. Moderately dim regions keep their speckles.

---

### 17.3 Color LUT

**Function**: `SpectrogramComponent::new()` (L273)

A 256-entry color table maps display unit → RGBA:

| Display Range | Color Transition | Alpha |
|---------------|-----------------|-------|
| 0.0 | Fully transparent | 0 |
| 0.0–0.3 | Dark purple → magenta | Premultiplied, ramping 0→0.6 |
| 0.3–0.5 | Magenta → orange-red | Premultiplied, ramping 0.6→1.0 |
| 0.5–0.6 | Orange-red → orange | Opaque |
| 0.6–0.7 | Orange → yellow-orange | Opaque |
| 0.7–0.8 | Yellow-orange → bright yellow | Opaque |
| 0.8–0.9 | Bright yellow → light yellow | Opaque |
| 0.9–1.0 | Light yellow → white | Opaque |

The low end uses **premultiplied alpha** so the spectrogram blends naturally with the dark background without visible harsh edges at the transparency boundary.

---

### 17.4 Partial Texture Upload

**Functions**: `patch_image_for_span()`, `full_upload_image_mirrored_atlas()`, dirty span logic in `render()`; rotating pool primitive `ColorImageArcPool`.

When only a few new columns arrived since the last frame:

1. Compute the source-ring span(s) that the new columns occupy. If `new_columns` straddles the ring wrap boundary, two source spans are emitted — `(first_dirty_col, src_w)` and `(0, newest_col + 1)` — otherwise a single span `(first_dirty_col, newest_col + 1)`.
2. Map each source span → destination-column span via `dst_x_range_for_source_span()`. Each emitted source span is pushed into `dirty_dst_spans` independently; **no merging is performed**. In the wrap case the two dst ranges sit at opposite ends of the texture (`(high_x, dst_w)` and `(0, low_x)`) and are never adjacent, so merging would silently collapse the `(0, low_x)` range into the first entry and leave those dst columns stale across every subsequent frame — the root cause of the ghost-strip / "duplicated starting frames" artifacts fixed in April 2026.
3. Downsample only the dirty spans into the pixel buffer (one call to `downsample_snapshot_span_to_buffer` per dst span).
4. `patch_image_for_span()` acquires an idle slot from `patch_upload_pool` (a 3-slot rotating `Arc<ColorImage>` pool) and copies the dirty span into it *inside* the pool's `acquire_with` closure — the pool mutates the slot while it is still uniquely owned by the pool, then hands an `Arc::clone` to egui.
5. Call mirrored partial uploads — `texture.set_partial([dst_x0, 0], patch_arc, LINEAR)` and `texture.set_partial([dst_x0 + target_w, 0], patch_arc, LINEAR)` — so both atlas halves (`[ring | ring]`) stay identical. `ImageData::from(Arc<ColorImage>)` accepts the `Arc` directly, so no `ColorImage::clone` and no pixel-`Vec` allocation happens on the hot path. Vertical texel-center sampling is enforced by draw geometry (§17.7).

When the sum of dst-span widths ≥ `target_w` (i.e. the dirty region covers the full width, typically because `new_columns` has been throttled to `src_w`), fall back to a single full texture upload through `full_upload_pool` (same rotating-pool primitive, sized to `2 * target_w * target_h` for the mirrored atlas).

### Rotating `Arc<ColorImage>` Pool — `ColorImageArcPool`

The pool is the Phase 4 replacement for per-frame `buffer.clone()` / `Arc::new(patch_image.clone())`:

- Each pool holds `SLOTS = 3` `Arc<ColorImage>` entries and a round-robin cursor.
- `reserve(pixels)` is called from `rebuild_source_ranges` with per-pool worst-case sizes: `2 * target_w * target_h` for `full_upload_pool` (mirrored atlas) and `target_w * target_h` for `patch_upload_pool`.
- `acquire_with(width, height, write_fn)` walks the cursor, returning the first slot whose `Arc::strong_count == 1` (i.e. egui has released last frame's clone). It uses `Arc::get_mut` to mutate the slot's `ColorImage` in place via `write_fn`, then returns `Arc::clone(slot)` for handoff. Because the mutation happens while the caller still has no reference, `get_mut` always succeeds inside this method.
- If every slot is still referenced by egui (rare, only happens on extreme stalls), the method allocates a fresh `Arc<ColorImage>` and runs `write_fn` against it. The fresh `Arc` is *not* installed into the pool — that would leave the pool at `SLOTS + 1` entries and break the idle-slot accounting. The fresh allocation is the explicit fallback called out in `plans/done/2026-04-17-spectrogram_performance_overhaul.md` Phase 4 risks, and shows up as a spike in `G5.1` only when it happens.

Regression coverage lives in the `pool_tests` module at the bottom of `app/src/components/spectrogram_component.rs`:

- `slot_is_reused_across_round_robin_cycle` — a released slot is recycled within one cursor cycle and its pixel contents reflect the latest `write_fn`.
- `allocates_fresh_when_all_slots_retained` — when all `SLOTS` are still live, `acquire_with` returns a uniquely-owned `Arc` that does not alias any retained slot.
- `retained_slot_contents_are_stable` — pixel data in a still-held `Arc` is never mutated by a later acquire, even after cycling the cursor past its index.
- `reserve_is_monotonic` — capacity grows monotonically; a smaller follow-up request does not shrink the stored capacity.

### Why We Chose This

- Full texture re-upload every frame wastes GPU bandwidth — most of the image hasn't changed.
- The rotating pool keeps each `ColorImage`'s pixel `Vec` alive across frames, so `resize` stays within the pre-reserved capacity and never reallocates.
- `ImageData::from(Arc<ColorImage>)` hands ownership to egui without cloning the `Vec`, replacing the pre-Phase-4 `buffer.clone()` (full pixel `Vec` memcpy + allocation) with a single pointer copy and a clone of an in-place-written slot.
- The `set_partial()` API uploads only the changed rectangle, which is typically 5–30 columns out of 512.

---

### 17.5 Cold-Fill Startup Policy

**Location**: `Renderer::request_presentation_resync()`,
`SpectrogramComponent::apply_presentation_resync()`, and `render()` branching
on `needs_full_rebuild` / `needs_cold_init` / `raw_new_columns`; constant
`MAX_COLD_COLS_PER_FRAME = 128`.

Each frame the renderer picks one of four branches:

- **Resize**: full parallel + SIMD rebuild of every destination pixel (`G4.0`), followed by a `full_upload_image` handoff. Triggered only when the panel size or DSP grid geometry changed *after* the session already had a texture — i.e. a genuine mid-session window resize or DSP reconfiguration. This is the only branch that can dominate a frame; it is the expected cost for the user action that triggered it.
- **Presentation resync**: `PeakTraceApp::logic()` detects `viewport_was_hidden` on the first visible cycle and asks `Renderer` for a one-shot resync. Before that cycle renders its components, `Renderer` broadcasts the request; `SpectrogramComponent` retains it until a non-empty snapshot is available. It sets `smooth_scroll` and `last_column_counter` to the snapshot's current `column_counter`, resets `last_frame_time`, clears reported display debt, and runs the same full downsample/upload path from the **current** ring. The perf-only handoff anchor advances no earlier than the current ring's oldest column, so it does not attribute aged-out hidden columns to this rebuild. This is neither cold init nor analyzer catch-up: the texture immediately shows current history, while stale unpainted columns are deliberately not replayed over later frames.
- **Cold init**: `first_frame` (`self.texture.is_none()`) or `counter_reset` (`snapshot.column_counter < self.last_column_counter`). Wipes `buffer.pixels` to transparent, anchors `self.last_column_counter` at the current snapshot counter, uploads the empty `ColorImage` exactly once to create the `TextureHandle`, then falls through to the partial path for this frame with `raw_new_columns = 0` — so the first frame of the session renders in under 200 µs and the waterfall starts empty, filling left-to-right as real audio arrives. This replaces the pre-Phase-5 one-shot 5–22 ms full rebuild outlier.
- **Partial**: the default steady-state path. `raw_new_columns = scroll_floor - self.last_column_counter`, clamped to `snapshot.width`, then capped at `MAX_COLD_COLS_PER_FRAME` (128) so a genuine visible UI-stall backlog is drained over multiple sub-200 µs frames instead of one stall. The realtime default produces about `187.5` internal columns/s at 48 kHz (`hop_size = 256`), or roughly 1–2 columns per 120 Hz render cycle in steady state, well below the cap. `scroll_floor = floor(smooth_scroll)` is the gate — the texture only paints columns the scroll has already passed (scroll-paced rendering). After drawing, `self.last_column_counter += new_columns` (not `= snapshot.column_counter`) so any columns elided by the cap remain "new" for the next frame.

The `G4.0 UiPrepDownsampleFull` scope still wraps the cold-init clear + empty upload path so artifacts show cold-fill events. The full current-ring rebuild is now paid only for genuine resizes and rare visibility restores, never as a multi-frame drain of intentional hidden presentation debt.

### Why We Chose This

- The pre-Phase-5 profile showed `G4` at 91.5% of pipeline total, almost all from a single 5–22 ms cold-rebuild outlier per scenario (first frame, worker restart). Amortizing that cost into ≤ 128-column increments per frame removes the outlier entirely without sacrificing visual fidelity — the fill-in is imperceptible at the fixed ~120 Hz cadence and matches the Audacity / Ableton convention of an empty initial waterfall.
- Anchoring `last_column_counter` at `snapshot.column_counter` (rather than `counter - src_w`) means we never "backfill" old ring contents onto the texture. The texture populates naturally as new audio flows in, which keeps the partial-span math simple (`newest_col = (last_column_counter + new_columns - 1) % src_w`, `first_dirty_col = (newest_col + src_w + 1 - new_columns) % src_w`) and avoids the sequencing ambiguity of "draw the ring newest-first vs oldest-first".
- Tracking `self.texture.is_none()` as "first frame" (vs `source_size_changed` as "genuine resize") is necessary because `last_source_size` is initialized to `[0, 0]` and would otherwise trip `source_size_changed` on the real first frame. The current code uses `let is_resize = !first_frame && (size_changed || source_size_changed)` for exactly this reason.
- Hidden keepalive advances DSP and the ring without painting. Restore therefore needs a distinct presentation policy: a rare full rebuild of current content is preferable to replaying as many as 128 stale columns per visible frame, which reads as a fast-forwarding waterfall.

### If You Change This

- **Raising `MAX_COLD_COLS_PER_FRAME`** drains cold-fill faster but risks reintroducing a visible frame-time bump under counter-reset bursts. 128 drains a `src_w = 2048` ring in 16 frames, which is comfortably under one second at the fixed ~120 Hz cadence.
- **Lowering `MAX_COLD_COLS_PER_FRAME`** keeps individual frames even cheaper but stretches the fill-in animation. Values below ~32 make the visual fill perceptibly slow.
- **Removing the cap altogether** re-introduces the 5–22 ms startup outlier and the per-counter-reset stall; it is worth doing only if an unrelated change makes the full-width downsample costless (which Phase 2/3 did not — parallel + SIMD only reduces it to ~3–5 ms).
- **Changing the cold-init anchor** (e.g. `last_column_counter = column_counter - src_w`) re-introduces a full-width redraw on frame 1 and defeats the policy. Keep the anchor at `snapshot.column_counter` unless explicitly moving to a backfill model.
- **Routing hidden restore through the partial throttle** reintroduces the visible scrub this policy prevents. A restore must retain the one-shot signal through the renderer, snap both presentation anchors, and rebuild from the current snapshot before returning to partial updates.

---

### 17.6 Frame Pacing, Idle Skip, And State Invalidation

**Locations**: `FrameClock` in `app/src/frame_clock.rs`, visible/hidden cycle
integration in `PeakTraceApp::ui()` / `logic()` in `app/src/lib.rs`,
render-branch selection in `SpectrogramComponent::render()`, and config
invalidation in `SpectrogramComponent::update_config()`.

The CPU-saving work lives one layer above the downsample kernel:

- `FrameClock::open_frame()` runs **before** provider acquisition, so measured
  work covers acquire → analyze/publish → render/consume. Focused mode targets
  exactly 120 Hz (`1e9 / 120 = 8,333,333 ns`); hidden keepalive targets 60 Hz
  (`16,666,666 ns`) and follows the same bus settlement contract with no
  expected UI consumers. Merely unfocused windows retain rendering/consumers
  at a 60 Hz target, bounding work when macOS misses an occlusion notification.
  Unknown focus keeps 120 Hz; regaining focus restores the foreground clock.
- At close, the clock computes
  `repaint_delay = budget_ns.saturating_sub(work_ns)` and passes that duration
  to `ctx.request_repaint_after()`. Focused rendering passes the raw duration:
  egui subtracts its predicted frame time internally, and global compensation
  previously caused a near-90 Hz regression on a 120 Hz display. Unfocused
  and hidden modes add that prediction before the API subtracts it, preserving
  the complete idle budget instead of relying on a display-present wait.
  Work that exhausted the budget still schedules immediately.
- A visibility-mode transition resets rolling interval health for the new
  target. Restoring visibility requests one immediate repaint and sets the
  renderer's one-shot presentation-resync signal; normal visible clock pacing
  resumes with no analyzer catch-up burst. The renderer broadcasts the signal
  before component rendering, and the spectrogram consumes it only when a
  non-empty snapshot is available.
- Inside `render()`, `idle_skip = !needs_cold_init && !needs_full_rebuild && scroll_floor <= self.last_column_counter` short-circuits the whole G4 downsample + G5.1 upload pipeline when the scroll has not advanced past the last painted column. A resync explicitly defeats the skip for one current-snapshot full rebuild. The already-uploaded texture is otherwise painted with the latest sub-pixel `oldest_u`, but no CPU is spent rebuilding identical pixels.
- `update_config()` intentionally avoids visual-state invalidation. The renderer calls it every frame, so it must not discard the texture, upload pools, `last_column_counter`, or smooth-scroll anchor. It only refreshes the guide color.

### Why We Chose This

- One clock owner prevents component-specific repaint requests from creating
  competing schedules and makes cadence/overrun telemetry refer to the complete
  cycle.
- Redrawing pixel data faster than new columns arrive is pure waste. The spectrogram's smooth-scroll path already interpolates between arrivals, so the user still sees continuous motion at the fixed cadence.
- The idle-skip guard turns the common \"audio has not advanced since last UI tick\" case into a near-zero-cost repaint instead of re-running downsample + upload for identical input.
- Keeping visual invalidation out of `update_config()` centralizes all legitimate texture/reset decisions inside `render()` where the resize/presentation-resync/cold-init/counter-reset branches already exist. Render-thread pool changes are isolated from those visual anchors.

### If You Change This

- **Requesting repaint from this component** creates a second pacer and makes
  frame-clock health ambiguous.
- **Adding `predicted_dt` to the remaining budget** double-compensates egui and
  can reduce observed cadence.
- **Making `update_config()` rebuild visual state** will blank the spectrogram under the cold-fill policy unless you also redesign the initialization contract.
- **Extending `idle_skip` to skip the draw itself** risks freezing smooth-scroll convergence and hover/overlay painting. The current design skips only CPU-heavy pixel generation and upload.

---

### 17.7 Horizontal Reconstruction And Frequency-Row Isolation

The heatmap uses `TextureOptions::LINEAR` with geometry that preserves vertical
texel-center sampling. Fractional horizontal U movement reconstructs adjacent
time columns, avoiding the hold/jump raster steps of nearest-neighbor motion.
The existing scalar display pooling and LUT remain unchanged.

`RowMeshPool` in `spectrogram_component/row_mesh.rs` selects geometry from
`ViewMapping::one_to_one_rows`:

- With one image row per snapped physical pixel, one quad suffices. Each device
  pixel center lands on its corresponding V texel center, so horizontal
  interpolation does not blend adjacent frequency rows.
- When physical height exceeds source height, draw one strip per target row,
  with V fixed at `(row + 0.5) / target_height` on all four vertices. Strip edges
  preserve the former nearest vertical footprints even during upscaling.

Three rotating `Arc<Mesh>` slots retain storage. A uniquely owned warmed strip
mesh updates only U; positions/V/colors/indices remain intact. Shared slots are
never mutated; exceptional retention uses independent fallback storage.
Ordinary one-quad elements occupy 312 bytes across the three slots. Stretched
row geometry retains about `312 × target_height` bytes, excluding allocator
rounding/headers; high-water capacity can persist after shrinking. egui's
tessellation copy remains. No shader, unsafe code or dependency is needed.

Tests cover physical-pixel row centers, constant-V upscaling, bright/transparent
neighbor-row separation, sampling-mode transitions, horizontal coverage
centroids, retained meshes, storage stability and actual egui handoffs. The
glow glyph atlas retains its independent NEAREST policy. A native frame
comparison is still necessary for perceptual motion acceptance.

---

### 17.8 Smooth Scroll and Scroll-Paced Rendering

**Location**: `render()` — smooth_scroll update is near the top of the render body (after `needs_cold_init`, before `idle_skip`).

```rust
let scroll_target = snapshot.column_counter as f64;
let scroll_prev = self.smooth_scroll;
self.smooth_scroll = advance_scroll(scroll_prev, scroll_target, dt);

let scroll_floor = (self.smooth_scroll.floor() as u64).min(snapshot.column_counter);
```

**Exponential convergence** at 40 Hz reduces steady-state presentation debt to
roughly 25 ms at the default 187.5 columns/s while still filtering callback
cadence jitter. The monotonic guard prevents backwards scrolling, which looks
broken.

`advance_scroll()` keeps that 40 Hz equation and monotonic guard. It snaps to
the target only within `4 * f64::EPSILON * max(abs(target), 1)` columns. Without
this precision-scale settlement, a constant target can stall one ulp below an
integer forever and its final upload column never passes `floor()`. This is
not the rejected lower-clamp to `last_column_counter`; ordinary callback-paced
motion remains bit-identical to the original filter.

After the chase update, the component records diagnostic display-head debt
without changing the scroll:

```text
display_debt_frames
  = ceil(max(column_counter - smooth_scroll, 0)) * hop_size
```

`ViewComponent::display_debt_frames()` exposes that scalar only after rendering,
and `BusTelemetry` aggregates its p50/p95/p99/max separately from lane
`source_age_frames`. Source age measures newest applied audio provenance
against the provider head; display debt measures how far the visible smooth
scroll intentionally trails the applied column counter. Neither is a
cross-module alignment metric.

**Scroll-paced rendering**: `smooth_scroll` is advanced *before* the texture update, and `scroll_floor = floor(smooth_scroll)` gates how many columns are painted into the texture. This inverts the old dependency where the texture eagerly painted all available columns and `smooth_scroll` chased the texture — a design that caused left-edge duplication because the UV split (`oldest_u`) always lagged behind the texture boundary.

**Invariant** after the texture update each frame:
```
last_column_counter  <=  floor(smooth_scroll)  <=  smooth_scroll  <=  column_counter
```

For drawing, `oldest_u` is derived from `last_column_counter + fract(smooth_scroll)`, which anchors the integer position to the actual texture boundary while preserving sub-pixel smooth scrolling via the fractional part. The column at `last_column_counter + 1` in the ring is valid old data from the previous wrap, so the sub-pixel offset never shows newly-written columns at the wrong edge.

**Why 40 Hz?** At this rate, ~95% of a gap is closed within 75 ms. It is the
current responsiveness trial: faster convergence reduces intentional display
debt, but very high rates (for example 100 Hz) could amplify uneven callback
or frame timing into visible scroll jitter.

**Do not clamp `smooth_scroll` from below by `last_column_counter`** (tried 2026-04-19, reverted same session). It makes the filter collapse to the raw per-frame column arrival rate, reintroducing the stutter the exp chase was introduced to eliminate. The scroll-paced rendering approach solves the left-edge duplication without touching `smooth_scroll` — it changes what drives the texture update and the `oldest_u` derivation instead.

---

### 17.9 Wrapped Drawing

**Functions**: `atlas_window_uv_range()` + `draw_wrapped_texture()` in `app/src/components/spectrogram_component.rs`.

The circular ring is rendered through a duplicated horizontal atlas:

```
Atlas texture:     [ring | ring]
Display window:      [----- one ring -----]
                      start = oldest_u * 0.5
```

`oldest_u` still comes from scroll-paced rendering (`last_column_counter + fract(smooth_scroll)`), but draw is now a single continuous UV window (no seam split, no MIN_QUAD clamp/widen path).

Current model:

1. Keep the CPU downsample buffer at ring width `target_w`.
2. Upload full frames as `[ring | ring]` (atlas width `2 * target_w`).
3. Mirror each dirty partial upload into both halves (`x` and `x + target_w`) to keep halves identical.
4. Compute a UV window of width `0.5` in atlas space:
   - `start = rem_euclid(oldest_u, 1.0) * 0.5`
   - window is `[start + du, start + 0.5 - du]` when atlas is wide enough (`du = 1 / atlas_w`)
5. Draw a single-quad mesh at one-to-one vertical pixel scale, or constant-V row
   strips for vertical upscaling, using that same continuous U range.

This retains the accepted seam crop and removes seam-edge branch
discontinuities. Texture and overlay share the same cropped projection.

---

### 17.10 Hover Readout

**Function**: `frequency_from_display_u()` (L473)

Maps mouse Y → display unit (0..1) → scale value → Hz:

```rust
fn frequency_from_display_u(display_u: f32) -> f32 {
    let scale_min = spectrogram_scale(VISIBLE_FREQ_MIN_HZ);  // 5 Hz, not 10 Hz
    let scale_max = spectrogram_scale(FREQ_MAX as f32);
    let scale = scale_min + display_u * (scale_max - scale_min);
    spectrogram_frequency_from_scale(scale)
}
```

Uses the renderer's visible floor (5 Hz), not the DSP floor (10 Hz), so the mapping matches what the user sees. The crosshair (`hline`) and frequency label are drawn at the hover position.

---

## Constants Reference

Tuning values are grouped in structs near the top of
`dsp/src/modules/spectrogram.rs` (L18–178). Hard architecture constants remain
flat. External constants are in `dsp/src/dsp_consts.rs`.

### Band Architecture

| Constant | Value | Line | Purpose | Blast Zone |
|----------|-------|------|---------|------------|
| `LOW_BAND_WINDOW_SIZE` | 4096 | L18 | Low band FFT/window size | Larger → better bass pitch, more temporal blur, more CPU |
| `MID_BAND_WINDOW_SIZE` | 1024 | L19 | Mid band FFT/window size | Affects crossover smoothness and mid-range detail |
| `HIGH_BAND_WINDOW_SIZE` | 512 | L20 | High band FFT/window size | Smaller → faster attacks but noisier pitch lines |
| `COLUMN_PIPELINE_DEPTH` | 48 | `dsp/src/modules/spectrogram.rs` | Pre-allocated worker→consumer slots | Larger → more memory/lag. Smaller → dropped columns under load |
| `DEPOSITION_GAUSSIAN_WINDOW_SIZE` | 3 | L21 | Fixed deposition kernel width (center ±1) | Wider kernels would alter ridge thickness behavior |
| `PEAK_INTERPOLATION_GAUSSIAN_WINDOW_SIZE` | 3 | L22 | Peak interpolation span (k-1, k, k+1) | Fixed at 3 in this architecture |

### Merge Tunables (`MergeTunables`, L30–53)

| Field | Default | Purpose | Blast Zone |
|-------|---------|---------|------------|
| `body_presence_sharpen_exponent` | `2` | Power to sharpen dominant body ownership | Higher → dominant band wins harder |
| `body_presence_sharpen_blend` | `0.35` | Blend from raw membership to sharpened profile | Higher → more aggressive ownership sharpening |
| `short_term_from_tonal_weight` | `0.75` | Attack preference when tonal confidence is low | Higher → more bins route energy to attack |
| `attack_weight_tonal_damping` | `0.10` | Attack dampening for strongly tonal bins | Higher → tonal bins lose more attack overlay |
| `high_attack_boost_max_freq_hz` | `1000.0` | Frequency limit for high-band low-frequency attack boost | Higher → boost affects more frequencies |
| `high_attack_boost_factor` | `0.75` | Strength of the high-band low-frequency attack boost | Higher → stronger kick attack lift |
| `transient_interrupt_attack_ratio` | `1.00` | Attack/body ratio where transient headroom starts | Lower → headroom triggers earlier |
| `transient_interrupt_max_headroom` | `0.50` | Max extra headroom above body cap | Higher → stronger attack punch-through |

### Confidence Tunables (`ConfidenceTunables`, L57–79)

| Field | Default | Purpose | Blast Zone |
|-------|---------|---------|------------|
| `reassignment_half_bin_span` | `0.5` | Max reassignment distance in bin widths | Larger → more ghosting risk, smaller → coarser localization |
| `no_history_deviation_ratio` | `0.5` | Fallback deviation ratio for the first frame | Affects startup confidence behavior |
| `attack_motion_floor` | `0.20` | Min attack from frequency motion | Higher → moving tones look more transient |
| `attack_curve_exponent` | `0.95` | Curve on raw attack confidence | <1 lifts moderate attacks; >1 suppresses |
| `tonal_deviation_curve_exponent` | `0.75` | Curve on frequency stability | Lower → more tolerant tonal tracking |
| `tonal_sustain_baseline` | `0.35` | Baseline tonal score | Higher → easier tonal buildup |
| `tonal_sustain_weight` | `0.65` | Weight of sustained-energy contribution | Higher → history dominates tonal scoring |

### Peak Tunables (`PeakTunables`, L82–98)

| Field | Default | Purpose | Blast Zone |
|-------|---------|---------|------------|
| `soft_peak_ratio_start` | `0.65` | Min neighbor ratio before soft-peak contribution starts | Higher → sharper but more fragmented transients |
| `soft_peak_min_weight` | `0.24` | Minimum soft-peak contribution | Higher → more near-peak energy preserved |
| `soft_peak_max_weight` | `0.68` | Maximum soft-peak contribution | Higher → broader lines/ghost risk |
| `soft_peak_confidence_blend_min` | `0.80` | Minimum confidence scaling for non-peak bins | Lower → non-peaks influence confidence less |

### Persistence Tunables (`PersistenceTunables`, L101–115)

| Field | Default | Purpose | Blast Zone |
|-------|---------|---------|------------|
| `temporal_decay_floor_gate_multiplier` | `10.0` | Floor-energy scale for persistence strength gating | Higher → weak signals fade faster |
| `temporal_decay_min_blend` | `0.40` | Minimum decay-shape blend for weak signals | Higher → weak residuals linger longer |
| `temporal_decay_strength_blend` | `0.70` | Additional decay-shape blend from signal strength | With min_blend defines weak/strong decay spread |

### Deposition Tunables (`DepositionTunables`, L118–132)

| Field | Default | Purpose | Blast Zone |
|-------|---------|---------|------------|
| `gaussian_window_size` | `3` | Expected deposition kernel width | The current architecture keeps this fixed at 3 taps |
| `gaussian_lut_size` | `257` | Sub-pixel precision of deposition LUT | Higher → finer placement, more init work |
| `gaussian_sigma_rows` | `0.9` | Gaussian row spread | Higher → thicker lines; lower → sparser lines |

### Display Tunables (`DisplayTunables`, L135–147)

| Field | Default | Purpose | Blast Zone |
|-------|---------|---------|------------|
| `shadow_gamma` | `0.85` | Gamma curve applied to final display unit | Lower lifts dark details; higher increases contrast |
| `display_energy_lut_size` | `1024` | LUT size for energy→display mapping | Lower risks quantization; higher increases init memory |

### Shared/External Constants

| Constant | Value | Location | Purpose |
|----------|-------|----------|---------|
| `SPECTROGRAM_TEMPORAL_DECAY` | `0.67` | `dsp/src/dsp_consts.rs` | Base persistence multiplier before tunable shaping |
| `SPECTROGRAM_DISPLAY_FLOOR_DB` | `-90.0` | `dsp/src/dsp_consts.rs` | Default display floor for the DSP mapping range |
| `SPECTROGRAM_DISPLAY_CEILING_DB` | `-20.0` | `dsp/src/dsp_consts.rs` | Default display ceiling for the DSP mapping range |
| `SPECTROGRAM_SCALE_CORNER_HZ` | `50.0` | `dsp/src/dsp_consts.rs` | Hybrid frequency-scale corner |
| `FREQ_MIN` / `FREQ_MAX` | `10.0` / `20000.0` | `dsp/src/dsp_consts.rs` | DSP frequency bounds |
| `DEVIATION_RATIO_DENOMINATOR_MIN_HZ` | `1e-6` | `spectrogram.rs` L25 | Safety floor preventing divide-by-zero |
| `ENERGY_SUM_EPSILON` | `1e-12` | `spectrogram.rs` L26 | Generic denominator floor for stable ratios |
| `PEAK_INTERPOLATION_GAUSSIAN_SIGMA_BINS` | `0.5` | `spectrogram.rs` L24 | Peak interpolation Gaussian spread |
| `PEAK_INTERPOLATION_WEIGHT_EPSILON` | `1e-12` | `spectrogram.rs` L27 | Weighted-average denominator safety floor |
| `CLIP_MARKER_BAND_SALIENCE_RATIO` | `0.015848932` | `spectrogram.rs` L31 | `-18 dB` secondary-band clip-marker salience cutoff |

### Renderer Constants (in `spectrogram_component.rs`)

| Constant | Value | Line | Purpose | Blast Zone |
|----------|-------|------|---------|------------|
| `VISIBLE_FREQ_MIN_HZ` | 5.0 | L239 | Bottom of visible display (below DSP floor) | Lower → more empty space at bottom |
| `TONE_GAMMA` | 1.0 | L228 | Gamma applied to display unit before LUT lookup | < 1.0 lifts darks. > 1.0 crushes them |
| `LEGACY_PEAK_FLOOR_WEIGHT` | 0.55 | L230 | In pooling: `mean.max(weight × max)` keeps thin lines | Higher → thin lines survive better, harsher look |
| `PEAK_LOCK_SPAN` | 1.25 | L232 | Controls peak-lock response to horizontal collapse | Lower → peak lock activates with less collapse |
| `OUTLIER_CONTRAST_LIMIT` | 8.0 | L234 | Max/mean ratio before speckle guard activates | Lower → guard triggers more often |
| `OUTLIER_MEAN_CEIL` | 0.03 | L235 | Max mean value for speckle guard eligibility | Higher → guard considers brighter patches |
| `OUTLIER_MAX_CEIL` | 0.35 | L236 | Max peak value for speckle guard eligibility | Higher → guard applies to stronger outliers |
| `OUTLIER_MAX_BLEND` | 0.35 | L237 | Blend factor when clamping outlier max toward mean | Higher → less aggressive speckle suppression |
| `MEAN_EPSILON` | 1e-4 | L238 | Safety denominator for contrast calculation | Inactive during normal operation |

---

## Artifact Guide

| Symptom | Likely Owner | First Places to Inspect |
|---------|-------------|------------------------|
| Parallel ghost lines near one ridge | Crossover + deposition | `MergePolicy::weights_for()`, `accumulate_gaussian()`, band presence curves, `PeakTunables` soft-peak weights |
| Bass note looks unstable/fuzzy | Low-band ownership or chronology | Delta-only ingest contract (`process()`), low-band `body_presence`, alignment logic in `process_next_column()` schedule stage |
| Attacks missing entirely | Attack path too weak | `attack_presence` curves, `attack_overlay_gain`, `onset_attack_gain`, `attack_release` per band |
| Sustained tones flicker | Persistence too weak | `SPECTROGRAM_TEMPORAL_DECAY`, `PersistenceTunables`, and `tonal_fall` per band |
| Quiet haze everywhere | Display floor too low or weak residuals too sticky | `display_floor_db`, `PersistenceTunables.temporal_decay_min_blend`, `DisplayTunables.shadow_gamma` |
| Scroll feels jerky | Renderer scroll | `smooth_scroll` exponential chase (40 Hz convergence rate) in `render()`, scroll-paced rendering invariant in §17.8 |
| Left-edge column duplication | Scroll-texture desync | Verify scroll-paced rendering invariant: `last_column_counter <= floor(smooth_scroll)` and `oldest_u` derived from `last_column_counter + fract(smooth_scroll)` (§17.8) |
| Persistent 1px line on left edge | Wrapped draw sampling | Check `atlas_window_uv_range()` + `draw_wrapped_texture()` UV window inset and mirrored atlas uploads (§17.9) |
| Vertical blur on resize | Renderer sampling | `ViewMapping::one_to_one_rows`, snapped target sizing, and constant-V upscaling strips in `RowMeshPool` |
| Pixel crawl while sliding | Horizontal sampling / projection | LINEAR heatmap sampling, shared UV crop/marker projection, and horizontal coverage-centroid tests (§17.7) |
| Frequency kink just after overload | DSP gap state | `reset_analysis_history()` at trim/overflow; correlate `hops_trimmed` / `hops_dropped_ingest` |
| Thin lines disappear when panel is narrow | Renderer pooling | `pool_display_unit_block()` L440, `LEGACY_PEAK_FLOOR_WEIGHT`, `PEAK_LOCK_SPAN` |
| Transient continuity broken (gaps in attack sweeps) | Peak gating too aggressive | `PeakTunables.soft_peak_*` fields |
| Kick drum invisible over sustained bass | Body cap too tight | `MergeTunables.transient_interrupt_*` and `MergeTunables.high_attack_boost_*` |
| Lines look doubled (companion artifact) | Deposition too wide | `DepositionTunables.gaussian_sigma_rows` — if increased, or regression to bilinear |
| Frequency readout wrong on hover | Renderer scale mismatch | `frequency_from_display_u()` L473, `VISIBLE_FREQ_MIN_HZ` L239, shared scale functions in `dsp_helper.rs` |
| Noise floor visible as hard edge | Display mapping | `soft_floor_db` (floor_db + 8.0, computed in `SpectrogramDisplayConfig::new()`) |
| Source age persists near one callback despite low worker CPU | Async handoff or UI scheduling | Native `diagnostics/spectrogram_handoff_latency.json`: compare `queue_to_worker_start`, `ready_to_apply`, and `apply_to_first_render`; do not infer it from `BusTelemetry` |

---

## Code Reading Order

### Pass 1: Runtime Skeleton

Follow the data path from audio input to visible output. This pass covers the "plumbing."

1. `StreamProvider::get_samples()` in `app/src/stream/stream_provider.rs` —
   window/delta split and positioned audio chronology
2. `Analyzer::process_into_impl()` in `dsp/src/analyzer.rs` — per-cycle dispatch
   and Spectrogram lane publication
3. `Spectrogram::process_with_stream_position_publish()` — Mid extraction,
   positioned worker push, drain, and freshness classification
4. `SampleQueue::push()` / `pop_into()` — bounded samples plus source
   provenance across the thread boundary
5. `SpectrogramWorker::new()` — thread spawn and fixed channel/slot setup
6. `SpectrogramEngine::ingest_mono_samples()` — ring write, continuity reset,
   and source cursor
7. `SpectrogramEngine::process_next_column()` — staged
   prepare/schedule/analyze/compose/persist orchestration
8. `Spectrogram::drain_ready_columns()` — pull worker slots, copy to the
   circular grid, retain newest column provenance
9. `Spectrogram::get_snapshot()` — zero-copy grid borrow and metadata
10. `app/src/spectrogram_latency.rs` — perf-only collector serialization for
    the correlated worker-to-render handoff evidence
11. `AnalysisDataBus::push()` / `pop()` in `dsp/src/data_bus.rs` — generation,
    staleness metadata, and single-consumer handoff

### Pass 2: Per-Band Analysis Math

Drill into what happens inside each band during `process_next_column()`.

1. `SpectrogramRuntime::new()` — L1765 — band specs, display config, merge policy
2. `BandAnalyzer::new()` — L2165 — FFT planner, window, bin bounds, LUTs
3. `BandAnalyzer::analyze_into_layers()` — L2238 — stage orchestrator for one band
4. `process_bin()` — L2318, with `BinEnergyState`/`BinFrequencyState`/`BinConfidenceState` — staged per-bin flow and pre-commit clip peak capture
5. `is_local_peak_bin()` — L2524, `soft_peak_weight()` — L2533 — peak selection
6. `reassigned_frequency_hz()` — L2509, `interpolated_peak_frequency_hz()` — L2559 — frequency sharpening
7. `raw_confidence_estimates()` — L2594, `update_confidence_state()` — L2634 — confidence math and smoothing
8. `PresenceCurve::weight()` — L1524 — band permission at a frequency
9. `MergePolicy::weights_for()` — L1663 — final body/attack weights
10. `MergePolicy::compose_layers()` — L1708 — body-capped overlay
11. `accumulate_gaussian()` — L2096 — 3-row Gaussian deposition

### Pass 3: Display Contract And Renderer

How DSP values become visible pixels.

1. `FrameClock` — `app/src/frame_clock.rs` — visible/hidden target, full-cycle
   work measurement, health, and repaint scheduling
2. `PeakTraceApp::ui()` — `app/src/lib.rs` — visible
   acquire/process/render/finish cycle
3. `SpectrogramDisplayConfig::energy_to_display_unit()` — the core mapping
4. `SpectrogramScale::row_for_frequency()` — frequency → row position
5. `SpectrogramComponent::update_config()` — guide color refresh while
   preserving renderer state
6. `SpectrogramComponent::render()` — full render loop with
   resize/cold/idle branches
7. `rebuild_source_ranges()` — cached size mapping
8. `downsample_snapshot_span_to_buffer()` — parallel outer fan-out over
   destination rows
9. `fill_row()` — per-row span, 1:1 fast path + pooled write
10. `pool_max_sum()` — SIMD pairwise reduction of max + sum per pool block
11. `pool_display_unit_block()` — peak-lock pooling
12. `draw_wrapped_texture()` — circular buffer to seamless display

### Pass 4: Helpers And Utilities

Supporting functions used throughout.

1. `wrap_to_pi()` — L1990 — phase wrapping for reassignment
2. `energy_to_db()` — L2002 — `10 * log10(energy)`
3. `db_to_energy()` — L2007 — inverse: `10^(db/10)`
4. `smoothstep()` — L2012 — smooth interpolation for presence curves
5. `normalize_membership()` — L2021 — normalize 3-element arrays to sum to 1.0
6. `build_deposition_gaussian_lut()` — L2030 — precompute Gaussian weights
7. `spectrogram_scale()` — `dsp_helper.rs` L67 — `ln(1 + f/50)`
8. `spectrogram_frequency_from_scale()` — `dsp_helper.rs` L72 — inverse

---

## Final Practical Advice

1. **Read `process_next_column()` first.** It is the analysis spine; read
   `process_with_stream_position_publish()` immediately before it to understand
   the worker and publication boundaries.

2. **Use the Artifact Guide.** When you see a visual problem, match it to the table. Most issues have 1–3 constants that control them.

3. **Change one constant at a time.** The system has many interacting parameters. Changing two simultaneously makes it impossible to attribute the result.

4. **Test with reference signals.** A sustained sine tests tonal behavior. A click train tests attack. A sweep tests crossover continuity. White noise tests floor/haze behavior.

5. **The dev journal (`.serena/memories/spectrogram/dev_journal.md`) is your history book.** Before trying an approach, check whether it was already tried. The journal tracks what changed, what was expected, what actually happened, and the verdict.

6. **Respect the load-bearing rules.** They exist because alternatives were tried and failed. If you think a rule can be relaxed, read the journal entry for the version that established it first.

7. **The Constants Reference tables are your tuning map.** Every constant lists its blast zone. Read the blast zone before adjusting.

8. **DSP owns meaning, renderer owns presentation.** If you're tempted to add a `powf()` or `log10()` in the renderer, stop — it probably belongs in the DSP's display mapping.
