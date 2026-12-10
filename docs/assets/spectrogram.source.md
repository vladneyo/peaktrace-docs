# Spectrogram learning guide

**Created**: 2026-04-08

**Updated**: 2026-12-10

Current state matches the codebase as of **2026-12-10**.

One vertical column describes a moment in the audio. The worker centers three
different windows on that moment so a bass note and a drum hit share a time
coordinate. It combines their frequency evidence, maps energy to brightness,
and hands the completed column back to the analyzer. The renderer can receive
several columns in one update.

At 48 kHz the default hop is 256 stereo frames, or **5.33 ms per column**.
A 1,024-column ring therefore holds about **5.46 seconds** of uninterrupted
history. The focused app targets 120 frames/s, so 187.5 audio columns/s and a
smooth 120 Hz scroll can coexist. The worker, bus and renderer each count a
different event.

[Explore the waterfall and its ring](visual/spectrogram.html) ·
[Trace a worker handoff](#publishing-a-column) ·
[Diagnose a visible artifact](#artifact-guide) ·
[Look up a tuning value](#constants-reference)

## Table of contents

- [From stereo frames to a worker hop](#from-stereo-frames-to-a-worker-hop) · [Queue, ring and slot ownership](#queue-ring-and-slot-ownership) · [Gaps and epochs](#gaps-and-epochs)
- [Three windows share one center](#three-windows-share-one-center)
- [From a window to a frequency row](#from-a-window-to-a-frequency-row) · [Reassignment and peak selection](#reassignment-and-peak-selection) · [Body and attack confidence](#body-and-attack-confidence)
- [How the bands form one column](#how-the-bands-form-one-column) · [Depositing energy between rows](#depositing-energy-between-rows) · [Limiting the attack over a sustained tone](#limiting-the-attack-over-a-sustained-tone)
- [Mapping energy to brightness](#mapping-energy-to-brightness)
- [Publishing a column](#publishing-a-column) · [DSP performance stages](#dsp-performance-stage-mapping) · [Handoff latency](#measuring-handoff-latency)
- [Drawing the waterfall](#drawing-the-waterfall) · [Pooling](#pooling-rows-and-columns) · [Uploads](#uploading-and-scrolling) · [Painted counter and scroll](#why-the-painted-counter-follows-the-scroll) · [Frequency rows](#horizontal-motion-and-frequency-rows) · [Clipped-hop markers](#clipped-hop-markers) · [Renderer performance stages](#renderer-performance-stages)
- [Constants reference](#constants-reference)
- [Artifact guide](#artifact-guide)

## From stereo frames to a worker hop

`StreamProvider` supplies both a rolling window and a chronological `delta`.
The spectrogram consumes only the delta because its worker already keeps the
overlap needed for the next FFT. For each new L/R frame it stores two things
at the same position:

```text
Mid     = (L + R) / 2
clipped = abs(L) ≥ 1 or abs(R) ≥ 1
```

Equal, opposite channels can cancel completely in Mid and still clip on both
inputs. The raw clip flag therefore travels beside the Mid sample through
queue wrapping, trimming and reset. A marker also needs a usable spectral
peak to select its row.

`Spectrogram::process_with_stream_position_publish_observed` runs on the app's
analyzer thread. It bounds conversion to the newest queue-capacity frames,
passes the retained end position and epoch with the samples, notifies the
worker and drains ready slots. Scratch for Mid and clip flags is reserved at
construction. The compatibility `process` wrapper supplies a synthetic
epoch-0 position. The app supplies real provider coordinates.
[Worker and analyzer implementation](../dsp/src/modules/spectrogram.rs)

```mermaid
flowchart LR
    Q["App queues Mid + clip flags"] --> W["Worker aligns three windows"]
    W --> C["One ready slot per hop"]
    C --> A["Analyzer checks epoch and source head"]
    A --> G["Accepted column enters the display ring"]
    G --> R["Renderer uploads through the painted position"]
```

### Queue, ring and slot ownership

| Owner | What it stores | What makes it advance |
|---|---|---|
| `SampleQueue` | A bounded ring of Mid samples and clip flags under one mutex, with the retained source range | The analyzer pushes new frames. A worker waiting on the condition variable wakes on samples or shutdown. Overflow discards the oldest data. |
| `SpectrogramEngine` | Worker-local history, source cursor, pending hop flags, and per-band phase and confidence | Once the longest window fits, each additional hop makes another column due. |
| `SpectrogramWorker` | 48 reusable `ColumnSlot`s with pixel buffers, marker, source position and timings | The worker takes a free slot, computes one column and sends its index on the bounded ready channel. The analyzer returns the index after draining it. |
| `Spectrogram` | The display grid, marker ring and newest accepted source position | The analyzer copies accepted slots into successive physical columns. The renderer borrows the resulting snapshot. |

The queue and engine rings use `next_power_of_two(max_window + 128 × hop)`
frames at construction. With `max_window = 4096` and `hop = 256` that gives
65,536 frames. The analyzer's Mid scratch alone occupies 256 KiB. Queue
capacity and slot count are retained bounds. When slots run out the worker
can fall behind even while new input continues to arrive. Shutdown wakes the
blocked worker and joins its thread.

For `A` available frames, the worker can schedule zero hops until `A ≥ 4096`.
It can then schedule `1 + floor((A − 4096) / hop)`. It trims excess work to
`clamp(floor(4096 / hop), 8, 32)` pending hops, or 16 at the default hop.
Trimming advances both the ring cursor and source cursor by the skipped
frames and discards the corresponding hop flags.

### Gaps and epochs

A phase difference only describes adjacent windows. After an internal ring
overflow or backlog trim, the worker keeps the accepted audio and its clip
flags, but clears previous spectra, confidence, layers and display
persistence. The first surviving window starts with fresh phase history.
A change of epoch or a non-contiguous source range also resets the relevant
queue and engine chronology.

A reset can race a completed FFT. Before applying each ready slot, the analyzer
checks that the slot has the current epoch and its source head is no later
than the delivered head. It returns a rejected slot to the pool without
writing its pixels, marker or timing into the new snapshot. This check covers
work that had already left the queue when the epoch changed.

## Three windows share one center

Take a worker window starting at frame 0. Its center is at frame 2,048.
The ranges below are half open and refer to source frames. Each band tapers
its own range with a Hann window before the FFT.

| Band | Source range | Duration at 48 kHz | Bin spacing | Useful range at 48 kHz |
|---|---|---:|---:|---|
| Low | [0, 4096) | 85.33 ms | 11.71875 Hz | 10–650 Hz |
| Mid | [1536, 2560) | 21.33 ms | 46.875 Hz | 80–1,800 Hz |
| High | [1792, 2304) | 10.67 ms | 93.75 Hz | 10 Hz–Nyquist |

The Low band gets finer frequency spacing from its longer observation. The High
band responds over a shorter interval, and Mid spans their crossover. If all
three windows began at frame 0, the Low and High centers would be 1,792 frames
apart, about 37.3 ms at 48 kHz. A single broadband hit could appear at
different horizontal positions. `stage_schedule_frames` uses
`start = common_center − band_window/2` for each band.

The clip detector checks a hop-sized slice about that same center. With the
default hop the slice is `[1920, 2176)` in this example. The completed
column's **source stamp** identifies the newest sample covered by the longest
window. The **center** identifies the event the column depicts. They serve
different purposes when measuring latency or positioning a marker.

## From a window to a frequency row

`BandAnalyzer` reuses its window coefficients, planned real FFT, complex bins,
power array and previous spectrum. It copies at most two contiguous spans of
the circular input to form a window. The worker computes energy for four bins
at a time using `f32x4`, then handles the scalar tail. Reassignment and band
dispatch run on that same worker.

```text
bin_hz    = sample_rate / FFT_size
energy[k] = (re[k]² + im[k]²) × (2 / sum(Hann))²
```

The normalization lets different window lengths give comparable levels for
the same tone. The useful-bin scan skips DC, starts at the lower band bound,
and includes an upper guard bin within the spectrum. Separate presence curves
below decide how much that band contributes to the final display.

### Reassignment and peak selection

A 440 Hz tone lies between 421.875 and 468.75 Hz on the Mid band's 48 kHz
grid. Between adjacent hops, phase gives the analyzer evidence about its
position inside that spacing. Each bin starts at `f_base = k × bin_hz`:

```text
expected     = 2π × k × hop / FFT_size
residual     = wrap_to_pi(arg(current[k] × conj(previous[k])) − expected)
deviation_hz = residual × sample_rate / (2π × hop)
f_hat        = f_base + clamp(deviation_hz, −bin_hz/2, bin_hz/2)
```

The first hop after a gap uses the bin center for each single-bin estimate.
For a strict local peak, `interpolated_peak_frequency_hz` combines the
reassigned frequencies of the center and its two neighbors. Each weight is
bin energy times a fixed Gaussian weight (σ = 0.5 bin). An edge or negligible
total weight falls back to the center estimate. Valid frequencies map to
fractional display rows on the shared `ln(1 + f/50 Hz)` scale.

Peak weighting decides how much energy to keep. A strict interior maximum has
weight 1. For a non-peak, compare its energy to the larger neighbor. A ratio
at or below 0.65 contributes zero. Above 0.65 the weight rises linearly from
0.24 to 0.68. Empty neighborhoods and endpoint non-peaks contribute zero.
This keeps a broadband onset connected across adjacent bins while reducing
leakage ridges from a sustained tone.

On each hop, each band retains its strongest eligible deposited bin while
its current phase data and fractional row are still available. The score uses
peak-weighted energy and the effective layer weight. On a clipped hop,
`clip_marker` keeps a row only if its band score reaches `0.015848932 × strongest_score` (−18 dB in
power). A clip with no eligible row cannot produce a visible dot. The marker
is metadata alongside the heatmap.

### Body and attack confidence

Each bin has two estimates. **Body** describes energy that persists at a
stable frequency. **Attack** describes rising energy or motion. If `E` is
current power, `P` is previous power, and `total = E + P + 10⁻¹²`, the raw
estimates with the default tunables are:

```text
deviation  = clamp(abs(f_hat − f_base) / half_bin_hz, 0, 1)
rise       = max(0, E − P) / total
motion     = 0.20 × deviation × E / total
raw_attack = max(rise, motion)^0.95
raw_tonal  = (1 − deviation)^0.75 × (0.35 + 0.65 × P / total)
```

Without previous phase the deviation ratio starts at 0.5. A soft peak scales
both estimates by `0.80 + 0.20 × peak_weight`. Attack can rise immediately:
`attack = max(new_attack, previous_attack × attack_release)`. Tonal confidence
moves toward its new value with the band's `tonal_rise` or `tonal_fall`
coefficient. On an inactive bin the worker decays the two stored confidences.
A sustained off-center tone can have nonzero deviation even at constant Hz.

## How the bands form one column

`MergePolicy` decides the crossover at the estimated frequency. Its body and
attack presence curves have separate bounds so a short-window onset can
contribute where the long window still owns most sustained energy.

| Band parameter | Low | Mid | High |
|---|---|---|---|
| Body presence | Full to 220 Hz, fades by 420 | Rises 140–250 Hz, full to 1,000, fades by 1,500 | Rises 750–1,000 Hz, full above |
| Attack presence | Full to 300 Hz, fades by 440 | Rises 100–200 Hz, full to 1,600, fades by 1,800 | Rises 280–400 Hz, full above |
| Body bias | 0.82 | 0.58 | 0.36 |
| Attack overlay gain | 0.58 | 0.90 | 0.88 |
| Tonal rise / fall | 0.16 / 0.08 | 0.22 / 0.10 | 0.28 / 0.12 |
| Attack release | 0.74 | 0.68 | 0.42 |

Each presence curve has a smooth rise and fall. For body, blend each raw
membership `w` toward `w²` by 35%, then normalize the three weights when
their sum is positive. Attack uses its own normalized memberships. For one
band the effective weights are:

```text
body_weight   = body_membership × (bias + (1 − bias) × tonal)
preference    = max(attack, (1 − tonal) × 0.75)
attack_weight = attack_membership × overlay_gain × preference × (1 − 0.10 × tonal)
```

For the High band below 1 kHz, multiply the attack weight by
`1 + 0.75 × attack²`. This gives a kick more weight where the High attack
presence curve has already admitted it. It cannot turn a zero membership
into a new contributor.

### Depositing energy between rows

Each band clears its two row arrays at the start of a column. For a bin it
deposits `energy × peak_weight × layer_weight` into the appropriate array.
`accumulate_gaussian` rounds the fractional row to a center row and
looks up three weights at offsets −1, 0 and +1. There are 257 fractional
positions from −0.5 to +0.5 row, with σ = **0.9 row**:

```text
weight(offset) ∝ exp(−0.5 × ((offset − fractional_offset) / 0.9)²)
```

At an integer interior row the weights are approximately 0.26, 0.48 and
0.26. The weights sum to one. At the top or bottom, the worker renormalizes
the surviving weights so energy stays on the grid. The lookup table is built
once. This width controls the *drawn ridge*. The separate 0.5-bin Gaussian
above weights the *frequency estimate*.

### Limiting the attack over a sustained tone

For each row, sum the three body contributions into `B` and the three attack
contributions into `A`. When `B` is at or below the display floor energy, the
row receives `B + A`. Above the floor, the default mix is:

```text
ratio     = A / (B + max(floor_energy, 10⁻¹²))
interrupt = clamp(ratio − 1, 0, 1)
overlay   = min(0.62 × A, B × (1 + 0.50 × interrupt))
row       = B + overlay
```

At an attack/body ratio near two the overlay cap reaches 1.5 times the body.
This lets a strong onset interrupt a sustained bass note while limiting
parallel ridges when bands disagree slightly on placement. Shipping
construction uses `SpectrogramBypass::default()`. The private branches for
peak weighting, reassignment, confidence, merge, overlay and persistence all
use their normal production paths.

## Mapping energy to brightness

DSP converts each linear row to a `DisplayUnit` in [0, 1]. Energy at or
below −90 dB maps to zero. Above the floor, normalize the level between −90
and −20 dB, clamp it, fade in the first 8 dB, then apply exponent 0.85. For
example, power `10⁻⁶` gives −60 dB. It clears the fade region, so its display
value is `(30/70)^0.85 ≈ 0.49`. A 1,024-entry log-spaced lookup table
interpolates this curve over the ordinary range. The exact mapping handles
out-of-range values and unavailable table geometry.

Persistence acts **after** this mapping, using the previous display column.
It affects the new column at that row. The columns already written remain as
they were until the circular grid overwrites them.

```text
gate     = max(display(10 × floor_energy), 10⁻¹²)
strength = previous / (previous + gate)
decay    = 0.67 × (0.40 + 0.70 × strength)
pixel    = max(display(current_energy), previous × decay)
```

As strength ranges from zero toward one, the per-hop retention goes from
0.268 toward 0.737. Weak residuals fade sooner than strong ridges, while a
fresh attack can raise the pixel immediately.

## Publishing a column

The grid is column-major. For a ready slot that passes the epoch and head
checks, `drain_ready_columns` copies its display values and marker to
`grid_head`, saves its source position, increments `column_counter` and moves
`grid_head` to the next slot modulo width. Thus `snapshot.head_col` names the
**last written** column. In a full ring the next write replaces the oldest.
An epoch change clears pixels, markers, head, counter, timestamp and source
together. The renderer borrows both arrays without copying them.

| What arrived by drain time | Publication | What the consumer can infer |
|---|---|---|
| One or more accepted columns, even on an empty input delta | `Fresh(snapshot)` | One new bus generation. The counter advances by the number applied. The source stamp belongs to the newest accepted column. |
| New audio but no accepted column | `Held(GateNotReady)` | Input can still be waiting for enough history, a hop or a worker result. |
| Neither new input nor an accepted column | `Held(NoNewAudio)` | Source and generation stay at the prior values. After 250 ms of continuous empty input the bus can record `ProviderStarve`. |

The queued range, the column's source head and the app's `RenderFrameId` let
you tell an old-epoch result from a valid result that simply arrived late.
`WorkerPending` and `AwaitingWindowOrHop` are diagnostic subtypes. Both can
accompany the same held publication reason. The normal renderer policy for
this lane is `DropFrame`.

### DSP performance stage mapping

The bus charges the analyzer's enqueue/drain work plus the measured worker
cost of **accepted columns applied in this call**. Rejected slots add no worker
charge. The last worker hop also exposes its prepare, schedule, analyze,
compose and persist timings. Summing work on two threads cannot tell you
how long one column took to reach the screen.

| Stage | Trap | Scope |
|---|---|---|
| G0 | `dsp.spectrogram.analyzer_dispatch_handoff` | Analyzer-thread handoff |
| G1 | `dsp.spectrogram.spectrogram_process_total` | Mid/clip ingest and ready drain |
| G2 | `dsp.spectrogram.transform_reassignment_core` | Worker transform, reassignment and deposition |
| G3 | `dsp.spectrogram.column_emission_scroll_bookkeeping` | Apply one ready slot and update grid bookkeeping |

The fixed telemetry counters distinguish queue overflow, trimming, in-flight
work, ready-slot starvation and rejected results. Writers group related updates
under an active-writer count and publish completion before leaving. The reader
retries if writers overlap its read. The observed publish API samples these
coherent boundaries around the same normal ingest/drain. Over an interval:

```text
backlog_start + hops_due = hops_processed + dropped_ingest + trimmed + backlog_end
in_flight_start + hops_scheduled = hops_processed + in_flight_end
ready_start + ready_produced = ready_applied + rejected_epoch + rejected_future_source
                             + send_failed + ready_end
```

Backlog already includes the scheduled hop. Epoch discard is accounted for
separately from steady processing loss. Worker and apply source-age samples
belong to accepted results, including results produced between calls. A
pending worker alone is ordinary. The late-worker diagnostic requires either
slot starvation or p95 snapshot age above both the measured provider p95
interarrival and the frame budget.

### Measuring handoff latency

During an explicitly armed native perf recording, the bounded handoff probe
matches 2,048 enqueue ranges and 4,096 applied-column records by epoch and
source position. It follows one column through enqueue → worker start → ready
→ UI apply → first render. First render counts only when the submitted texture
has advanced through that column. Held draws do not duplicate samples.

`diagnostics/spectrogram_handoff_latency.json` reports nearest-rank p50, p95
and p99 in ns for queue wait, compute, ready-to-apply, enqueue-to-apply and
apply-to-first-render. Check unmatched and overwritten counts. A recording
with zero applied columns is partial. With the probe disarmed, normal DSP
and ordinary trap recordings skip its mutex. See
[the collector](../app/src/spectrogram_latency.rs) and
[performance diagnostics](performance.md).

## Drawing the waterfall

The default DSP grid holds 1,024 columns × 4,096 frequency rows. The display
usually has fewer pixels. The renderer pools **display units**, applies color
and scrolls the result. DSP has already decided the frequencies, crossover,
persistence and brightness. The same source values feed a partial update and
a full rebuild. [SpectrogramComponent](../app/src/components/spectrogram_component.rs)

### Pooling rows and columns

`ViewMapping` snaps the panel edges to physical pixels before choosing the
target dimensions, capped at the source dimensions. On a geometry change the
component caches the source span for each destination row and column. The
source scale starts at 10 Hz. The visible scale starts at 5 Hz, leaving an
empty range below the measured grid. Both use `ln(1 + f/50 Hz)` up to 20 kHz.
The hover readout uses the inverse of the *visible* scale.
[View mapping](../app/src/components/spectrogram_component/view.rs)

One source cell maps directly to one color. When several cells map to one
pixel, a mean alone can bury a thin, bright ridge. `pool_display_unit_block`
uses the block mean `m`, its maximum `p` and the number of collapsed columns:

```text
if m ≤ 0.03 and p ≤ 0.35 and p / (m + 0.0001) ≥ 8:
    p = m + 0.35 × (p − m)                    # suppress isolated dim speckles
collapse = source_columns − 1
lock     = max(collapse / (collapse + 1.25), p²)
pixel    = clamp(max(m, 0.55 × p, m + lock × (p − m)), 0, 1)
```

Collapsing four columns gives a width-based lock of about 0.71. A brighter
peak can raise the lock further. When reducing only rows, the width term is
zero but peak strength and the 0.55 floor still apply. The 1:1 shortcut
requires both a single source row and a single source column.

The hot loop writes packed `u32` colors. It reduces blocks of at least four
source rows with `f32x4` and handles the tail in scalar code. The SIMD sums
combine pairwise in a fixed order. The default tone exponent is one, so
`round(clamp(pixel, 0, 1) × 255)` selects the color. Large spans (at least
32,768 destination pixels) use the component's four-thread Rayon pool over
independent rows. Small strips stay on the calling thread. The downsample
regression checks final LUT buckets against scalar output on its fixtures.

### Uploading and scrolling

The CPU buffer holds one ring. The texture holds two identical rings side by
side so one continuous horizontal UV interval can cross the wrap. A dirty
source span becomes a destination strip. Across the wrap there are two strips
at **opposite** ends of the texture. Each uploads at `x` and `x + target_width`
so both copies agree. If the dirty ranges cover the whole width, the component
can upload the full mirrored image.

Patch and full uploads each have three rotating `Arc<ColorImage>` slots.
Geometry changes reserve up to `width × height` patch pixels and twice that
many for a full image. The component writes into a uniquely owned slot and
hands egui an immutable reference. If all slots are retained, it allocates an
independent image for that handoff. Ordinary partial updates still copy the
dirty pixels into staging.

| Condition | What the next draw does |
|---|---|
| First texture or counter rewind, without a full rebuild | Seed a transparent texture. Anchor at the current counter. Subsequent new columns fill the image, at up to 128 source columns per ordinary partial update. |
| Source or destination resize with an existing texture | Rebuild the current ring at the new geometry and reset the scroll and painted counters to it. |
| First usable snapshot after a hidden → visible resync | Rebuild the latest ring once. The app already processed hidden audio, so the display can resume at the current source position. |
| Normal draw with new whole columns eligible | Pool and upload only the changed strips. |
| Scroll has not passed the next whole column | Reuse the texture. Fractional motion, axes, hover and eligible markers can still draw. |

The app owns repaint timing. Focused cycles target 120 Hz, unfocused and hidden
cycles target 60 Hz. Hidden cycles have zero UI consumers. The clock subtracts
elapsed work from the budget. With budget left, background scheduling adds
back the prediction egui subtracts internally so the full idle delay survives.
Updating the component's guide color or clip-overlay flag leaves texture and
scroll state intact. [Audio and render cadence](audio_render_cadence_architecture.md)

### Why the painted counter follows the scroll

Suppose DSP has applied column 101 and the visible scroll has reached 100.6.
Painting column 101 immediately could overwrite an old ring slot while the
left edge still shows part of it. The renderer advances the scroll first and
uses its integer part to decide what to paint.

```text
blend         = 1 − exp(−40 × dt_seconds)          # dt capped at 0.1 s
smooth_scroll = previous + (column_counter − previous) × blend
last_column_counter ≤ floor(smooth_scroll) ≤ smooth_scroll ≤ column_counter
```

`advance_scroll` prevents backward movement and snaps to a stationary target
within `4 × f64::EPSILON × max(abs(target), 1)` columns. Otherwise floating
point rounding could strand the last column below the next integer. Ordinary
drawing combines the **last painted integer** with the **fraction of the
smooth scroll**. In the example the visible boundary is 100.6 if column 100
has been painted. The 40/s rate closes about 95% of a stationary gap in 75 ms.

The bus reports display debt in source frames as
`ceil(max(column_counter − smooth_scroll, 0)) × hop_size`. Source age compares
the provider head with the most recently applied worker source stamp. A
smooth scroll can owe frames even when the worker is up to date.

### Horizontal motion and frequency rows

In atlas coordinates the visible window starts at
`0.5 × rem_euclid(oldest_u, 1)` and spans half the texture. Where width
permits, both edges are inset by one atlas texel. The same snapped rectangle,
crop and projection place the heatmap and the clip markers.

The heatmap uses linear filtering across time columns. When each frequency
row is one physical pixel high, a single quad puts every pixel center at the
center of its texel. When the panel is taller, one strip per target row holds
`V = (row + 0.5)/target_height` at all four vertices. Horizontal movement can
therefore interpolate between two columns without blurring an adjacent note
into that row. Three reusable mesh slots retain geometry. A warmed strip
mesh updates U alone when its geometry stays fixed. The slots retain about
312 bytes for three quads or `312 × target_height` bytes for row strips,
before allocator overhead. [Row mesh](../app/src/components/spectrogram_component/row_mesh.rs)

### Clipped-hop markers

A marker belongs to a physical column and a frequency row. The renderer skips
columns outside painted history. For source column `c`, source width `S` and
target width `T`, integer bucket `((c + 1) × T − 1) / S` recovers the texel
that actually received the pooled column. Its center passes through the same
cropped UV range as the heatmap. A cropped marker stays clipped at that edge.

The strongest display unit among the row and its two neighbors selects one
of 256 precomputed glow/core color pairs (2,048 bytes). An opposing hue with
a warm-source adjustment and a 70% pull toward cyan keeps the marker visible
on a bright ridge. The core is an opaque 2 × 2 physical-pixel quad. The glow
uses 6 px and 4 px halos at opacities 0.16 and 0.42 plus ten soft grain
marks, with horizontal reach 3 px and vertical reach 2–16 px. Grain strength
controls radius (1.5–3 px) and opacity. These marks illustrate a clip event.
Their positions carry no measured sideband frequencies.

The first marked frame builds a 256 × 640 RGBA8 alpha atlas (0.625 MiB).
A fixed seed from column counter and row selects one of 256 variants, each
16 × 40 pixels with a transparent gutter. Nearest sampling and a fixed variant
keep the glyph stable while scrolling. All glow quads draw first, then all
pixel-aligned cores, so neighboring halos cannot cover a core. The overlay
skips cold initialization and can be toggled independently of DSP.

The overlay scans the marker ring and builds eight vertices and twelve indices
per drawn marker. Three reusable mesh pairs retain their vertex/index buffers.
At 3,072 markers the element storage is about 0.61 MiB per pair, or 1.83 MiB
across three warmed pairs. If all pairs are retained, a temporary pair keeps
earlier frames immutable. The clip tests check geometry, release/reuse, exact
colors, wrapped coordinates and the one-time upload. A separate barycentric
reference checks atlas alpha within one byte.

```sh
cargo test -p app --release --features perf-test-support --lib \
  benchmark_clip_marker_mesh_reuse -- --ignored --nocapture
```

This comparison holds all slots for its fresh-allocation control and releases
them normally for the pooled case. Both include paint preparation and egui
tessellation. For GPU execution or visible cadence, use native evidence.
[Clip-marker test workflow](../tests/README.md#app-clip-marker-mesh-mutations)

### Renderer performance stages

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

G4.0–G4.2 measure CPU preparation. G5.1 measures the upload API call. G5
covers UV preparation and is a sibling of the submission and overlay stages.
See [the fixed workload matrix](../perf/matrix/spectrogram.toml) and
[its harness](../app/tests/spectrogram_perf.rs) for warm-up and all-thread
snapshots. The harness can force steady upload pacing on its own component.
Real scroll timing and compositor costs need separate measurements.

## Constants Reference

Tuning values are grouped in structs near the top of
`dsp/src/modules/spectrogram.rs`. Window sizes and slot count are fixed constants. External constants are in `dsp/src/dsp_consts.rs`.

### Band Architecture

| Constant | Value | Purpose | Effect of changing it |
|----------|-------|---------|------------|
| `LOW_BAND_WINDOW_SIZE` | 4096 | Low band FFT/window size | Larger → better bass pitch, more temporal blur, more CPU |
| `MID_BAND_WINDOW_SIZE` | 1024 | Mid band FFT/window size | Affects crossover smoothness and mid-range detail |
| `HIGH_BAND_WINDOW_SIZE` | 512 | High band FFT/window size | Smaller → faster attacks but noisier pitch lines |
| `COLUMN_PIPELINE_DEPTH` | 48 | Pre-allocated worker→consumer slots | Larger → more memory/lag. Smaller → dropped columns under load |
| `DEPOSITION_GAUSSIAN_WINDOW_SIZE` | 3 | Fixed deposition kernel width (center ±1) | Wider kernels would alter ridge thickness behavior |
| `PEAK_INTERPOLATION_GAUSSIAN_WINDOW_SIZE` | 3 | Peak interpolation span (k-1, k, k+1) | Fixed at 3 in this architecture |

### Merge Tunables (`MergeTunables`)

| Field | Default | Purpose | Effect of changing it |
|-------|---------|---------|------------|
| `body_presence_sharpen_exponent` | `2` | Power to sharpen dominant body ownership | Higher → dominant band wins harder |
| `body_presence_sharpen_blend` | `0.35` | Blend from raw membership to sharpened profile | Higher → more aggressive ownership sharpening |
| `short_term_from_tonal_weight` | `0.75` | Attack preference when tonal confidence is low | Higher → more bins route energy to attack |
| `attack_weight_tonal_damping` | `0.10` | Attack dampening for strongly tonal bins | Higher → tonal bins lose more attack overlay |
| `high_attack_boost_max_freq_hz` | `1000.0` | Frequency limit for high-band low-frequency attack boost | Higher → boost affects more frequencies |
| `high_attack_boost_factor` | `0.75` | Strength of the high-band low-frequency attack boost | Higher → stronger kick attack lift |
| `transient_interrupt_attack_ratio` | `1.00` | Attack/body ratio where transient headroom starts | Lower → headroom triggers earlier |
| `transient_interrupt_max_headroom` | `0.50` | Max extra headroom above body cap | Higher → stronger attack punch-through |

### Confidence Tunables (`ConfidenceTunables`)

| Field | Default | Purpose | Effect of changing it |
|-------|---------|---------|------------|
| `reassignment_half_bin_span` | `0.5` | Max reassignment distance in bin widths | Larger → more ghosting risk, smaller → coarser localization |
| `no_history_deviation_ratio` | `0.5` | Fallback deviation ratio for the first frame | Affects startup confidence behavior |
| `attack_motion_floor` | `0.20` | Min attack from frequency motion | Higher → moving tones look more transient |
| `attack_curve_exponent` | `0.95` | Curve on raw attack confidence | <1 lifts moderate attacks; >1 suppresses |
| `tonal_deviation_curve_exponent` | `0.75` | Curve on frequency stability | Lower → more tolerant tonal tracking |
| `tonal_sustain_baseline` | `0.35` | Baseline tonal score | Higher → easier tonal buildup |
| `tonal_sustain_weight` | `0.65` | Weight of sustained-energy contribution | Higher → history dominates tonal scoring |

### Peak Tunables (`PeakTunables`)

| Field | Default | Purpose | Effect of changing it |
|-------|---------|---------|------------|
| `soft_peak_ratio_start` | `0.65` | Min neighbor ratio before soft-peak contribution starts | Higher → sharper but more fragmented transients |
| `soft_peak_min_weight` | `0.24` | Minimum soft-peak contribution | Higher → more near-peak energy preserved |
| `soft_peak_max_weight` | `0.68` | Maximum soft-peak contribution | Higher → broader lines/ghost risk |
| `soft_peak_confidence_blend_min` | `0.80` | Minimum confidence scaling for non-peak bins | Lower → non-peaks influence confidence less |

### Persistence Tunables (`PersistenceTunables`)

| Field | Default | Purpose | Effect of changing it |
|-------|---------|---------|------------|
| `temporal_decay_floor_gate_multiplier` | `10.0` | Floor-energy scale for persistence strength gating | Higher → weak signals fade faster |
| `temporal_decay_min_blend` | `0.40` | Minimum decay-shape blend for weak signals | Higher → weak residuals linger longer |
| `temporal_decay_strength_blend` | `0.70` | Additional decay-shape blend from signal strength | With min_blend defines weak/strong decay spread |

### Deposition Tunables (`DepositionTunables`)

| Field | Default | Purpose | Effect of changing it |
|-------|---------|---------|------------|
| `gaussian_window_size` | `3` | Expected deposition kernel width | The current architecture keeps this fixed at 3 taps |
| `gaussian_lut_size` | `257` | Sub-pixel precision of deposition LUT | Higher → finer placement, more init work |
| `gaussian_sigma_rows` | `0.9` | Gaussian row spread | Higher → thicker lines; lower → sparser lines |

### Display Tunables (`DisplayTunables`)

| Field | Default | Purpose | Effect of changing it |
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
| `DEVIATION_RATIO_DENOMINATOR_MIN_HZ` | `1e-6` | `spectrogram.rs` | Safety floor preventing divide-by-zero |
| `ENERGY_SUM_EPSILON` | `1e-12` | `spectrogram.rs` | Generic denominator floor for stable ratios |
| `PEAK_INTERPOLATION_GAUSSIAN_SIGMA_BINS` | `0.5` | `spectrogram.rs` | Peak interpolation Gaussian spread |
| `PEAK_INTERPOLATION_WEIGHT_EPSILON` | `1e-12` | `spectrogram.rs` | Weighted-average denominator safety floor |
| `CLIP_MARKER_BAND_SALIENCE_RATIO` | `0.015848932` | `spectrogram.rs` | `-18 dB` secondary-band clip-marker salience cutoff |

### Renderer Constants (in `spectrogram_component.rs`)

| Constant | Value | Purpose | Effect of changing it |
|----------|-------|---------|------------|
| `VISIBLE_FREQ_MIN_HZ` | 5.0 | Bottom of visible display (below DSP floor) | Lower → more empty space at bottom |
| `TONE_GAMMA` | 1.0 | Gamma applied to display unit before LUT lookup | < 1.0 lifts darks. > 1.0 crushes them |
| `LEGACY_PEAK_FLOOR_WEIGHT` | 0.55 | In pooling: `mean.max(weight × max)` keeps thin lines | Higher → thin lines survive better, harsher look |
| `PEAK_LOCK_SPAN` | 1.25 | Controls peak-lock response to horizontal collapse | Lower → peak lock activates with less collapse |
| `OUTLIER_CONTRAST_LIMIT` | 8.0 | Max/mean ratio before speckle guard activates | Lower → guard triggers more often |
| `OUTLIER_MEAN_CEIL` | 0.03 | Max mean value for speckle guard eligibility | Higher → guard considers brighter patches |
| `OUTLIER_MAX_CEIL` | 0.35 | Max peak value for speckle guard eligibility | Higher → guard applies to stronger outliers |
| `OUTLIER_MAX_BLEND` | 0.35 | Blend factor when clamping outlier max toward mean | Higher → less aggressive speckle suppression |
| `MEAN_EPSILON` | 1e-4 | Safety denominator for contrast calculation | Inactive during normal operation |

---

## Artifact Guide

| Symptom | Likely Owner | First Places to Inspect |
|---------|-------------|------------------------|
| Parallel ghost lines near one ridge | Crossover + deposition | `MergePolicy::weights_for()`, `accumulate_gaussian()`, band presence curves, `PeakTunables` soft-peak weights |
| Bass note looks unstable/fuzzy | Low-band ownership or chronology | Delta-only ingest contract (`process()`), low-band `body_presence`, alignment logic in `process_next_column()` schedule stage |
| Attacks missing entirely | Attack path too weak | `attack_presence` curves, `attack_overlay_gain`, `onset_attack_gain`, `attack_release` per band |
| Sustained tones flicker | Persistence too weak | `SPECTROGRAM_TEMPORAL_DECAY`, `PersistenceTunables`, and `tonal_fall` per band |
| Quiet haze everywhere | Display floor too low or weak residuals too sticky | `display_floor_db`, `PersistenceTunables.temporal_decay_min_blend`, `DisplayTunables.shadow_gamma` |
| Scroll feels jerky | Renderer scroll | `smooth_scroll` exponential chase (40 Hz convergence rate) in `render()`, [painted-column limit](#why-the-painted-counter-follows-the-scroll) |
| Left-edge column duplication | Scroll-texture desync | Verify scroll-paced rendering invariant: `last_column_counter <= floor(smooth_scroll)` and `oldest_u` derived from `last_column_counter + fract(smooth_scroll)` ([scroll timing](#why-the-painted-counter-follows-the-scroll)) |
| Persistent 1px line on left edge | Wrapped draw sampling | Check `atlas_window_uv_range()` + `draw_wrapped_texture()` UV window inset and mirrored atlas uploads ([wrapped upload](#uploading-and-scrolling)) |
| Vertical blur on resize | Renderer sampling | `ViewMapping::one_to_one_rows`, snapped target sizing, and constant-V upscaling strips in `RowMeshPool` |
| Pixel crawl while sliding | Horizontal sampling / projection | LINEAR heatmap sampling, shared UV crop/marker projection, and horizontal coverage-centroid tests ([row sampling](#horizontal-motion-and-frequency-rows)) |
| Frequency kink just after overload | DSP gap state | `reset_analysis_history()` at trim/overflow; correlate `hops_trimmed` / `hops_dropped_ingest` |
| Thin lines disappear when panel is narrow | Renderer pooling | `pool_display_unit_block()`, `LEGACY_PEAK_FLOOR_WEIGHT`, `PEAK_LOCK_SPAN` |
| Transient continuity broken (gaps in attack sweeps) | Peak gating too aggressive | `PeakTunables.soft_peak_*` fields |
| Kick drum invisible over sustained bass | Body cap too tight | `MergeTunables.transient_interrupt_*` and `MergeTunables.high_attack_boost_*` |
| Lines look doubled (companion artifact) | Deposition too wide | `DepositionTunables.gaussian_sigma_rows` — if increased, or regression to bilinear |
| Frequency readout wrong on hover | Renderer scale mismatch | `frequency_from_display_u()`, `VISIBLE_FREQ_MIN_HZ`, shared scale functions in `dsp_helper.rs` |
| Noise floor visible as hard edge | Display mapping | `soft_floor_db` (floor_db + 8.0, computed in `SpectrogramDisplayConfig::new()`) |
| Source age persists near one callback despite low worker CPU | Async handoff or UI scheduling | Native `diagnostics/spectrogram_handoff_latency.json`: compare `queue_to_worker_start`, `ready_to_apply`, and `apply_to_first_render`; do not infer it from `BusTelemetry` |

A steady sine isolates tonal persistence. A click train exposes attack timing.
A sweep crosses band boundaries. A quiet noise fixture exposes floor and
pooling artifacts. For past experiments and their observed outcomes, see the
[spectrogram journal](../.serena/memories/spectrogram/dev_journal.md).
