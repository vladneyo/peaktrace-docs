# Audio delivery, analysis bus, and render cadence

Created: 2026-11-21
Updated: 2026-11-28

Current state matches the codebase as of 2026-11-28.

This is a developer architecture reference, traced from
[`data_bus.rs`](../dsp/src/data_bus.rs) upstream to native capture and downstream
to presentation. Open the [interactive visual guide](visual/audio-render-cadence.html)
to compare callback block sizes and visual cadences. The examples below are
calculated illustrations, not measurements of a running device.

## The two external cadences meet in an app cycle

CoreAudio delivers blocks on its own schedule. PeakTrace requests visual app
cycles at 120 Hz while focused. The callback writes audio into a bounded ring;
the app cycle drains that ring, runs analysis, publishes borrowed results,
renders mounted components, and requests its next repaint.

Most DSP therefore runs on the app thread at the app-cycle cadence. Capture
continues independently between those cycles. Spectrogram analysis has an
additional worker, and individual analyzers have audio-driven hop gates. There
are several meaningful rates even though capture and display are the two
external pacing domains.

```text
CoreAudio callback thread           App / UI thread                  Worker
────────────────────────           ───────────────                  ──────
validate + normalize stereo
          │ writes
          ▼
     bounded PCM ring ── drains ──> StreamSamples
                                   window + delta + position
                                            │ attaches to FrameClockOpen
                                            ▼
                                   FrameClockSnapshot
                                            │ begins
                                            ▼
                                   AnalysisDataBus
                                            │ Analyzer processes delta
                                            ├──── queues Mid + source ──> spectrogram
                                            │ <── applies ready columns ─ worker
                                            │ publishes each lane
                                            ▼
                                   Renderer pops mounted lanes
                                            │ submits shapes / textures
                                            ▼
                                   bus.finish() → FrameReport
                                            │ closes / schedules
                                            ▼
                                   eframe tessellates egui shapes
                                            │ stages / encodes
                                            ▼
                                   egui-wgpu submits and presents
```

The bus is a synchronous, per-cycle exchange on the app thread. It is separate
from both the capture ring and the spectrogram worker queues. `FrameClock`
pairs the app's cycle identity with audio position; it does not clock the audio
device or make callback boundaries line up with repaint boundaries.

## Capture writes blocks; acquisition drains chronological audio

The HAL [`audio_input_callback`](../app/src/stream/hal_stream_provider.rs#L856)
validates native buffers, normalizes supported layouts to interleaved stereo,
and pushes converted chunks. HAL uses unity gain. Callback scratch storage is
reused; optional recording and telemetry observe this transport. The callback
does not call `Analyzer` or request an egui repaint.

The callback's producer and scratch are protected by mutexes. The transport
uses `ringbuf::HeapRb` with split producer/consumer ownership, but describing
the whole callback as lock-free would be inaccurate.

[`StreamProvider::new_with_session_recorder`](../app/src/stream/stream_provider.rs#L305)
allocates `sample_rate × 4` floating-point sample slots. With two samples per
stereo frame, this is about two seconds of audio: 96,000 frames at 48 kHz.
It also allocates a persistent 16,384-sample acquisition scratch buffer.

[`get_samples()`](../app/src/stream/stream_provider.rs#L508) performs one bounded
`pop_slice` per app cycle. It drains up to 16,384 samples / 8,192 stereo frames,
not necessarily the entire ring. Anything beyond that remains queued. It then
appends the drained samples to the rolling window and trims its oldest prefix
to the requested history size.

| `StreamSamples` field | Meaning and ownership |
| --- | --- |
| `window` | Borrowed contiguous rolling stereo history, up to `AudioConfig::max_window_size() × 2` samples. Supplies context for windowed analysis. |
| `delta` | Borrowed scratch slice containing only this drain's new chronological stereo frames. Can be empty, smaller than, or larger than `window`. |
| `position.head_frame` | Cumulative count of frames delivered to the app. Advances by `delta.len() / 2`; it is an exclusive delivered head. |
| `position.delta_frames` | Number of stereo frames in this acquisition. |
| `position.epoch` | Identity of the current continuous stream mapping. |
| `provider` | Boundary accounting for transport, delivered/discarded frames, and ring occupancy. |

`head_frame` is not the hardware sample timestamp or total callback production.
Queued and dropped audio are accounted for separately. The rolling window is
short during warm-up, after an epoch change, or while a larger requested history
fills. The provider does not synthesize zero padding.

Stateful analyzers must ingest `delta` exactly once. Re-ingesting `window`
would repeatedly count its overlapping prefix, corrupting loudness, pitch,
waveform history, and spectrogram chronology. Windowed algorithms can inspect
the latest context while using `delta` to advance their scheduling.

## A visible cycle freezes routing before publishing

[`PeakTraceApp::ui()`](../app/src/lib.rs#L1146) establishes this order:

1. Open `FrameClock` before acquisition. This allocates a new `RenderFrameId`
   and records the opening timestamp, mode, and budget.
2. Run `Renderer::prepare_frame()` to apply file-backed configuration. Freeze
   the audio config, enabled features, mounted consumers, and presentation policy
   for this pass.
3. Acquire `StreamSamples`, then attach its position with
   `FrameClockOpen::snapshot(position)`.
4. Call `AnalysisDataBusState::begin(frame, enabled_mask, expected_consumer_mask)`.
5. Run `Analyzer::process_into()` with `window` and `delta`. Each feature lane
   publishes once, including `Skipped(Disabled)` for disabled features.
6. `Renderer::render_from()` pops the lane for each mounted component, resolves
   its missing-data policy, and records the presentation outcome.
7. `bus.finish()` creates a `FrameReport`. Apply resulting feature changes for
   subsequent processing, perform app housekeeping, then close and pace the frame.
8. Record the completed report and provider/analyzer telemetry. Eframe's
   later tessellation and wgpu submission are outside the measured app span.

Settings can change during rendering, but they do not retroactively change
the bus masks frozen for the current pass. `RenderFrameId` identifies an app
processing cycle, including hidden cycles; it is not a display swap identifier.

## Three identities keep different kinds of progress separate

The structures in [`data_bus.rs`](../dsp/src/data_bus.rs#L20) carry three
independent identities:

| Identity | Advances when | Can stay unchanged while |
| --- | --- | --- |
| `RenderFrameId` | A visible, unfocused, or hidden app cycle opens. | Audio callbacks arrive between app cycles. |
| `StreamPosition { head_frame, epoch }` | A drain delivers frames; the epoch changes on a discontinuity. | Render cycles continue without new audio. |
| Per-lane `content_generation` and source | A lane publishes `Fresh`. Its generation increments once. | Other lanes publish, more audio arrives, or the UI redraws held content. |

`FrameClockSnapshot` combines cycle ID, stream position, `target_hz`, monotonic
`opened_at_ns`, and `budget_ns`. `DataSlotMeta` adds freshness, a hold/skip reason,
generation, source head/epoch, and module processing time.

A `Fresh` publication normally takes the current delivered head. A worker may
use `ModulePublish::fresh_from()` to name an earlier source head in the current
epoch. `push()` asserts that this source belongs to the current epoch and does
not lead the delivered head. Freshness means newly published content, not zero
latency to the newest acquired sample.

Held and skipped publications preserve the previous generation and source.
They receive the current render ID because they still settle this cycle's lane.
An epoch transition resets lane history to generation zero before publication.

## A lane settles once and a mounted consumer pops once

`AnalysisDataBusState` persists only small lane histories, the last stream
epoch, and the start of a consecutive empty-provider interval. Each `begin()`
creates fixed-size lane/report storage and an `AnalysisResults` compatibility
view for one cycle. Large payloads remain in their analyzer-owned buffers.

| Publication | Payload | Generation/source | Typical reason |
| --- | --- | --- | --- |
| `Fresh` | Required. | Increment generation; stamp current or explicit valid source. | No hold reason. |
| `Held` | Optional borrowed/current snapshot. | Retain previous generation and source. | `NoNewAudio`, `GateNotReady`. |
| `Skipped` | None. | Retain previous generation and source. | `Disabled`. |

Reasons also include `ProviderStarve`, `BudgetExceeded`,
`DependencyUnavailable`, and `InternalError`. Their presence in the enum does
not create an automatic scheduler that skips DSP when the frame budget expires.
`FrameClock` measures an overrun after processing; it does not preempt modules.

`push(kind, publish, process_ns)` rejects a duplicate push or a mismatched
payload kind. Disabled lanes must publish `Skipped(Disabled)` without a payload.
`pop(kind)` marks a pushed lane consumed, including a held or skipped lane.
A second pop asserts. A pop before publication returns `None` without consuming
the lane.

`finish()` calculates:

```text
unsettled_mask = enabled_mask & !pushed_mask
unconsumed_mask = expected_consumer_mask & pushed_mask & !popped_mask
```

An unsettled enabled lane triggers a debug assertion. Unconsumed expected lanes
are reported for telemetry; `finish()` does not assert that mask is zero.
Disabled lanes settle by analyzer convention even though the unsettled mask
only checks enabled lanes. Mounted routing selects the active vectorscope
variant, rather than requiring consumers for every enabled internal lane.

The always-on Mid Pitch service runs first and supplies same-cycle evidence to
Oscilloscope. It contributes out-of-band pitch metadata and processing time;
there is no Pitch `FeatureKind` lane or separate Pitch consumer. Low-End
Coherence owns its independent L/R evidence bank. The full dispatch is in
[`Analyzer::process_into_impl()`](../dsp/src/analyzer.rs#L428).

## Hop gates make publication cadence different from render cadence

For an illustrative fixed callback block of `B` stereo frames and sample rate
`F`, the callback interval is `B / F` seconds. At 48 kHz:

| Callback block | Illustrative callback interval | Illustrative callback rate |
| --- | --- | --- |
| 128 frames | 2.667 ms | 375 callbacks/s |
| 256 frames | 5.333 ms | 187.5 callbacks/s |
| 512 frames | 10.667 ms | 93.75 callbacks/s |
| 1,024 frames | 21.333 ms | 46.875 callbacks/s |

The source code does not promise any of these native block sizes. Devices and
backends can deliver different sizes and timing. At 120 app cycles/s, 48 kHz
audio averages 400 new stereo frames per cycle; actual drains follow callback
arrival and can contain zero, one, or several blocks.

For a warm default FFT spectrum, the 512-frame hop allows at most 93.75
transforms/s at 48 kHz. A UI cycle can arrive before the next hop, producing
`Held(GateNotReady)`. An empty drain produces `Held(NoNewAudio)`.
[`SpectrumAnalyzer::process_with_delta_publish_observed()`](../dsp/src/modules/spectrum.rs#L300)
coalesces several due hops into one transform of the newest window and retains
the hop remainder. It does not replay every missed spectrum image after a stall.

This example starts with a full window, pending hop count zero, and generation
1 from earlier audio. Fixed 512-frame callbacks start at 10.667 ms; visual cycles
start at 8.333 ms. Values are rounded for display.

| Cycle | Open time | Newly drained frames | Delivered head | Spectrum publication |
| --- | --- | --- | --- | --- |
| R1 | 8.333 ms | 0 | 0 | Held, generation 1, source 0. |
| R2 | 16.667 ms | 512 | 512 | Fresh, generation 2, source 512. |
| R3 | 25.000 ms | 512 | 1,024 | Fresh, generation 3, source 1,024. |
| R4 | 33.333 ms | 512 | 1,536 | Fresh, generation 4, source 1,536. |
| R5 | 41.667 ms | 0 | 1,536 | Held, generation 4, source 1,536. |

The fifth render cycle remains valid even though audio and content did not
advance. With smaller blocks, a nonempty delta can still leave the hop unmet.
These are ordinary cadence mismatches, not by themselves evidence of loss.

## Spectrogram adds a worker cadence and explicit source provenance

The spectrogram facade converts the chronological delta to Mid, attaches raw
stereo clip flags and source position, and queues bounded work. Its default
256-frame hop represents 187.5 internal columns/s at 48 kHz. The worker can
produce multiple columns between app cycles; the facade can apply multiple
ready columns while publishing one bus generation.

[`process_with_stream_position_publish_observed()`](../dsp/src/modules/spectrogram.rs#L3256)
both enqueues input and drains ready columns. It can publish `Fresh` with an
empty delta if earlier worker work completes. New input can instead yield
`Held(GateNotReady)` when no column is ready. No blanket rule equates an empty
provider drain with held output from every asynchronous module.

[`drain_ready_columns()`](../dsp/src/modules/spectrogram.rs#L3416) rejects old-epoch
and future-head outputs, copies accepted columns into the DSP display ring,
and returns worker slots for reuse. `fresh_from()` stamps the newest accepted
column's source, which can lag the current delivered head.

Worker input, ready-slot capacity, and backlog trimming bound the work and
memory. They are separate from capture-ring headroom. Overload can discard
audio/work and invalidate nonconsecutive spectral history; a smooth UI alone
does not prove that every source frame was analyzed. See the
[spectrogram guide](spectrogram_development_learning_guide.md) for queue,
continuity, and scroll-paced upload contracts.

## Presentation policy decides whether a held payload is drawn

[`Renderer::render_from()`](../app/src/renderer.rs#L2473) pops each mounted lane
and calls [`ViewComponent::render_from_slot()`](../app/src/components/view_component.rs#L66).
Consumption and drawing are separate: a dropped or skipped draw still counts
as a consumed bus lane.

| Policy | Fresh | Held | Skipped/missing |
| --- | --- | --- | --- |
| `DropFrame` | Render. | Drop this component draw. | Drop this component draw. |
| `HoldLast` | Render. | Render only with a payload and generation greater than zero. | Skip. |
| `Blank` | Render. | Draw the “No data” state. | Draw the “No data” state. |

Defaults in [`data_policy.rs`](../app/src/data_policy.rs#L68) use `HoldLast` for
Waveform and Low-End Coherence, and `DropFrame` for the other components.
`DropFrame` does not replay a cached panel image. `HoldLast` relies on the module
supplying its retained payload again; the bus does not own a cross-frame payload
cache. Generation zero after an epoch change prevents drawing an uninitialized
held snapshot. Components may opt to blank held content during provider starvation.

Waveform has a fractional presentation cursor and can advance its presentation
between callback deliveries using a current-epoch held snapshot. Spectrogram
chases its column counter with its own scroll state and scroll-paced texture
uploads when its render path runs; its default `DropFrame` policy still applies
on held bus cycles. `FrameClock` itself does not interpolate audio, spectra, or
scroll coordinates. Restore requests a one-shot presentation resynchronization
instead of animating an entire hidden interval.

## FrameClock budgets work and requests the next app cycle

[`FrameClockMode`](../app/src/frame_clock.rs#L9) selects:

| Mode | Selection | Target | Integer nanosecond budget | Renderer consumers |
| --- | --- | --- | --- | --- |
| `Visible` | Visible viewport; focus true or unknown. | 120 Hz | 8,333,333 ns | Mounted components. |
| `Unfocused` | Visible viewport; focus explicitly false. | 60 Hz | 16,666,666 ns | Mounted components. |
| `Hidden` | Hidden logic path. | 60 Hz | 16,666,666 ns | None; expected mask zero. |

[`PeakTraceApp::logic()`](../app/src/lib.rs#L1034) runs the hidden acquire →
analyze → finish path without calling the renderer. Audio acquisition and DSP
continue. The visible logic path does not run another analysis pass before
`ui()`. On a mode change, the clock resets its prior-open timestamp and rolling
health so a hidden interval does not become the first visible frame interval.

The accounting in [`FrameClock::end_frame_at()`](../app/src/frame_clock.rs#L324) is:

```text
budget_ns       = floor(1,000,000,000 / target_hz)
interval_ns     = this_open - previous_open       (0 for first cycle in a mode)
work_ns         = close - this_open
remaining_ns    = max(0, budget_ns - work_ns)
work_overrun    = work_ns > budget_ns
interval_overrun = interval_ns > floor(budget_ns × 105 / 100)
overrun         = work_overrun OR interval_overrun
```

For a focused cycle with 3 ms of measured work, the nominal remaining budget
is about 5.333 ms. `work_ns` includes acquisition, config preparation, analysis,
render preparation, and housekeeping before close. It excludes downstream egui
tessellation/GPU painting/presentation and telemetry work after close.
`interval_ns` includes the time between openings, exposing delays outside that
work span too. Neither field alone is GPU time or input-to-photon latency.

### Foreground prediction and background idle use different requests

Egui 0.34.1 subtracts `predicted_dt` internally from a delayed repaint request.
PeakTrace's [`schedule_repaint()`](../app/src/frame_clock.rs#L406) accounts for that:

```text
focused:             request_repaint_after(remaining)
unfocused / hidden:  request_repaint_after(remaining + predicted_dt)
                     when remaining > 0
exhausted budget:    request_repaint_after(0)
```

Focused frames retain egui prediction because the later presentation/vsync wait
lies outside app work. Background frames may have no presentation wait; adding
the prediction there lets egui subtract it once while preserving the intended
idle budget. Applying that compensation to focused frames would change their
pacing. Deterministic tests protect the different requests.

This is repaint scheduling through egui/eframe, not a hard real-time 120 Hz
timer or a guarantee of 120 presented frames/s. Input, other repaint requests,
display refresh, OS scheduling, and expensive work can change actual cadence.
See [egui's repaint API](https://docs.rs/egui/0.34.1/egui/struct.Context.html#method.request_repaint_after)
and the [pinned implementation](https://github.com/emilk/egui/blob/0.34.1/crates/egui/src/context.rs).

## eframe submits and presents after app work

Once the app pass returns, stock eframe tessellates its shapes. egui-wgpu
stages mesh buffers and the waveform callback encodes full lane copies
from its reusable staging pool. Egui-wgpu acquires a surface texture,
encodes the render pass, submits it, and calls `present`. On macOS wgpu
uses Metal.
See the [GPU rendering architecture](gpu-rendering-architecture.md).

Use `work_ns` for work up to `FrameClock` close and `interval_ns` for app
cycle cadence. GPU command intervals and display events come from native
traces. Presentation events show when a submitted frame reached the display.
See the [wgpu attribution
audit](../audits/wgpu-cpu-attribution.md#display-and-direct-gpu-measurements).

## Discontinuity, starvation, and overload describe different events

- **Discontinuity:** the provider detects a new epoch before and after draining.
  It clears queued/window data from the old mapping; a raced drain is discarded
  without advancing the delivered head. The cumulative head remains monotonic
  across epochs. Analyzer chronology-dependent state is reconstructed, bus
  history resets, and spectrogram rejects old worker outputs.
- **Empty drain:** no new audio was available for this acquisition. This can be
  normal between callbacks. Actual zero-valued PCM is still new audio and
  advances the head; it is not an empty drain.
- **Provider starvation:** after 250 ms of consecutive empty acquisitions,
  the bus relabels `NoNewAudio` reasons as `ProviderStarve`. New audio or an epoch
  change clears this interval. Other reasons, such as `GateNotReady`, retain
  their meaning.
- **UI stall or sustained overload:** capture can keep filling the ring. Later
  drains are bounded to 8,192 frames per cycle; sufficiently long stalls cause
  short pushes/drops. Spectrum coalescing and spectrogram backlog handling are
  separate policies downstream of that transport.

Source age in `FrameReport::max_staleness_frames` is the maximum difference
between delivered head and valid enabled-lane source head. Divide by sample
rate for its audio-time equivalent. It excludes disabled lanes and generation
zero. If input stops, both heads can stop, so sample staleness alone does not
detect wall-clock starvation. It also excludes time still queued upstream of
the delivered head. Presentation debt measures a further, separate distance
between available DSP history and a component's displayed cursor.

## Ownership and performance boundaries

The bus has fixed-size arrays and small copyable metadata. It borrows slices or
snapshots from modules and builds an `AnalysisResults` view without cloning DSP
buffers. Its mutable analyzer borrow prevents overwriting those buffers while
the current cycle's payloads are in use. Payloads do not move to a render worker
or survive as bus-owned history.

This boundary avoids a result-buffer copy; it does not make the entire pipeline
zero-copy or allocation-free. Capture normalization, ring drains, rolling-window
storage, spectrogram queues/columns, texture uploads, and egui geometry have
their own copies and ownership rules. Window growth, feature/config changes,
epoch reconstruction, and UI work may allocate. Steady DSP storage is reused;
native callback synchronization and downstream renderer allocations must be
assessed in their own scopes.

`FrameReport::total_dsp_ns` includes pitch-service time and lane processing
attribution. Spectrogram includes applied worker processing time as well as its
app-thread handoff cost. Worker execution can overlap app execution, so this
sum is not the app-thread critical path and need not equal `work_ns`.

`FrameClock` health uses an approximately one-second, fixed-capacity rolling
sample set. `actual_hz = interval_count × 1e9 / interval_sum_ns`, with first-mode
intervals excluded. `BusTelemetry` joins reports, component outcomes, and
provider/analyzer accounting. Use these together to distinguish pacing,
publication gates, processing loss, source age, and display lag; 120 Hz alone
does not establish fresh analysis or lossless transport.

## Source map and verification

| Start here | Follow for |
| --- | --- |
| [`dsp/src/data_bus.rs`](../dsp/src/data_bus.rs) | Identities, publication metadata, lane history, push/pop/finish contracts. |
| [`app/src/frame_clock.rs`](../app/src/frame_clock.rs) | Mode selection, frame timing, repaint requests, rolling health. |
| [`app/src/lib.rs`](../app/src/lib.rs#L1034) | Hidden/visible orchestration and telemetry boundaries. |
| [`app/src/stream/hal_stream_provider.rs`](../app/src/stream/hal_stream_provider.rs#L856) | CoreAudio callback and normalized producer transport. |
| [`app/src/stream/stream_provider.rs`](../app/src/stream/stream_provider.rs#L508) | Bounded drain, window/delta, delivered position, epoch synchronization. |
| [`dsp/src/analyzer.rs`](../dsp/src/analyzer.rs#L428) | Dispatch, always-on Pitch, disabled settlement, epoch reset. |
| [`app/src/renderer.rs`](../app/src/renderer.rs#L2473) | Mounted consumers and component outcome reporting. |
| [`app/src/components/view_component.rs`](../app/src/components/view_component.rs#L66) and [`app/src/data_policy.rs`](../app/src/data_policy.rs) | Held/drop/blank behavior and defaults. |
| [`app/src/bus_telemetry.rs`](../app/src/bus_telemetry.rs) | Frame/module/transport health aggregation. |

Existing deterministic coverage checks these contracts:

```sh
cargo test -p dsp --lib data_bus::tests
cargo test -p app --lib frame_clock::tests
cargo test -p app --lib stream::stream_provider::tests
cargo test -p app --lib data_policy::tests
cargo test -p app --lib components::view_component::tests
cargo test --test data_render_sync
cd docs/visual
npm run check
```

The tests cover settlement, source validation, generation retention, epoch
invalidation, bounded-provider chronology, routing policy, mode transitions,
timing boundaries, and repaint prediction. They do not measure native callback
jitter or prove 120 Hz presentation on a particular monitor. Live timing claims
need separately identified runtime evidence under the repository's performance
and live-test workflows.
