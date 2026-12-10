# GPU rendering architecture with wgpu and WGSL

Created: 2026-11-19
Updated: 2026-11-28

## Scope and implementation status

PeakTrace's standalone uses stock eframe and egui-wgpu 0.34.1 with wgpu 29.0.1
from [Cargo.lock](../Cargo.lock). On macOS, wgpu renders and presents through
Metal. The waveform uses a WGSL fragment shader to compute pixel coverage and
color. Rust prepares the chronological waveform spans and supplies a CPU mesh
fallback. The [interactive guide](visual/gpu-rendering.html) shows both routes.

Commit `65fb657` replaced the native Glow/OpenGL renderer, its GLSL waveform
shader, and the vendored pacing fork. The [three-way replay
comparison](../audits/async-glow-cpu-investigation.md#three-way-replay-comparison-with-wgpu-2026-11-24)
records the migration evidence. The [wgpu CPU
attribution audit](../audits/wgpu-cpu-attribution.md) records the later live
HAL and replay measurements with the original wgpu upload path.

## Native frame and surface ownership

The [standalone launcher](../standalone/src/main.rs) selects
`eframe::Renderer::Wgpu` and inherits egui-wgpu's `AutoVsync` present mode.
It creates an alpha-capable surface at startup so Strip and Fullscreen
background opacity can change at runtime. On Metal, egui-wgpu uses the
surface's postmultiplied alpha mode for the transparent window.

PeakTrace's UI thread drains audio, runs synchronous DSP, prepares egui shapes
and waveform packets, and closes the app's [frame clock](audio_render_cadence_architecture.md).
On a drawable frame, eframe then tessellates the shapes. egui-wgpu applies
egui texture deltas, stages the vertex and index data, and runs the
waveform callback's `prepare` before acquiring the surface texture. It
encodes the draw calls, including the waveform's `paint` callback, then
submits the command buffer and calls `present`. The native paint loop owns
this sequence. The callback supplies commands and data to that loop on the
UI thread.

## Why custom GPU coverage

Ordinary egui meshes need CPU geometry preparation and GPU rasterization.
For dense waveforms, the analytic mesh builds geometry for each column and
boundary row. The custom fragment shader computes pixel coverage and color
composition on the GPU, using bounded column data and one quad per lane.

WGSL is wgpu's shading language. wgpu translates it through Naga for the
selected graphics backend. [`gpu.rs`](../app/src/components/waveform_component/gpu.rs)
owns encoding, the image handoff, pipeline creation, callbacks, upload and
teardown. [`coverage.wgsl`](../app/src/components/waveform_component/coverage.wgsl)
evaluates independent fragment coverage.

## Processing flow

```mermaid
flowchart LR
    A[Borrowed WaveformSnapshot] --> B[Rust chronological presentation]
    V[Physical viewport and DPI] --> B
    B --> C[Coverage spans and colour intent]
    C --> D{Pipeline ready and packet accepted?}
    D -->|accepted| E[Newest packed RGBA8 packet]
    E --> F[prepare encodes reusable buffer copies]
    F --> G[paint encodes WGSL quad]
    D -->|fallback| H[Reusable CPU coverage mesh]
    G --> I[egui-wgpu render pass]
    H --> I
    I --> J[wgpu submits and presents]
```

DSP remains in `dsp/`; no GPU operation enters an audio callback. Waveform presentation in `app/src/components/waveform_component.rs` owns ring chronology, source discontinuities, fractional scrolling, aggregation and colour intent. Backend encoding is private to `waveform_component/gpu.rs`. The renderer consumes its data-bus lane once; choosing a GPU or CPU draw must not request another analysis payload.

## Physical coordinate contract

egui rectangles are in logical points; texture columns and box coverage are in physical pixels. A validated viewport must supply the actual positive finite pixels-per-point, snapped rectangle and bounded physical grid to presentation, GPU packing and CPU fallback. Presentation density must not exceed that packing grid. The current resource cap is 8,192 columns; larger surfaces deliberately use coarser sampling rather than unbounded storage.

`WaveformViewport` validates and snaps the actual scale once, including scales below 1. Lane viewports preserve the same horizontal grid. Packing returns a typed error on invalid geometry or excessive span count before publishing an image; CPU mesh construction also rejects an overflowing layout instead of publishing partial coverage. A CPU fallback cannot repair already-invalid shared geometry merely by selecting another renderer.

## Wire format and shader math

Each packed column occupies 10 RGBA8 texels, or 40 bytes. The column records
stay consecutive in CPU memory. The upload folds that stream into 64-texel,
256-byte texture rows. This meets wgpu's copy pitch without padding each
column. Only the last row can contain padding. The shader uses the actual
column count and a linear texel index to read the records across row
boundaries. At most three spans contribute to a column.

| Texel | RGB | Alpha byte |
| --- | --- | --- |
| Top | Normalized top coordinate encoded as unsigned 24-bit, big endian | High byte of horizontal weight |
| Bottom | Normalized bottom coordinate encoded as unsigned 24-bit, big endian | Low byte of horizontal weight |
| Colour | sRGB channel bytes | Theme/style opacity |

Texel 9 stores the span count in its red byte. Horizontal weight is unsigned 16-bit normalized coverage. Coordinate normalization uses `2^24 - 1`; weight normalization uses `2^16 - 1`. Raw data requires nonsRGB RGBA8 storage, nearest integer texel fetches and no colour conversion on upload. `Color32` is currently the byte container, not proof that the payload is ordinary display colour.

For each fragment the shader fetches the column count and visits at most three spans. It intersects each normalized vertical interval with the fragment's one-pixel footprint, weights the area horizontally, decodes sRGB to linear light, and accumulates coverage and opacity-weighted colour. It then applies the existing square-root coverage alpha transfer, converts the mixed colour to sRGB, and returns premultiplied output for egui composition. Zero opacity/coverage returns transparent black.

The 24-bit integer is exactly representable in float32, but normalization and coverage arithmetic are rounded. Packed-coordinate quantization and shader arithmetic need separate error bounds, especially for tall lanes. Tests must not assume a tolerance established on a small lane proves arbitrary-height accuracy.

Rust defines the wire-layout constants and prepends namespaced WGSL `const` declarations once at pipeline creation. Shader strings must not be rebuilt in the frame loop.

## Shader integration and compatibility

The waveform owns a private wgpu render pipeline in egui-wgpu's callback
resources. It reads packed bytes from a non-filterable `Rgba8Unorm` data
texture with integer `textureLoad` coordinates. A four-vertex strip covers
the original lane. The pipeline uses egui's premultiplied blend state.
It outputs gamma-encoded RGB on non-sRGB attachments and linearizes the
premultiplied RGB for sRGB attachments, which encode the result on write.
It uses a sample count of one and omits the depth buffer to match the
standalone's `NativeOptions`.

The callback computes the full lane's clip-space rectangle from the drawable
size and pixels-per-point. `paint` uses the full drawable viewport and
keeps egui's scissor. Attachment clipping crops the projected quad, so
surviving fragments keep their column and vertical coverage coordinates
when the lane extends beyond an edge.

Pipeline creation runs inside a wgpu validation error scope. A rejected shader logs a warning and leaves the backend unregistered, so lanes draw CPU meshes instead of panicking. Compilation success alone still does not prove correct output; test the production pipeline by rendering reference fixtures on a real device. Device loss is not recovered, and the egui backend must still function for CPU meshes to appear.

## Submission, backpressure and freshness

egui-wgpu calls `prepare` and `paint` on the UI thread for the current list
of paint primitives. Each lane reuses one CPU image, one newest-packet slot,
and three fixed-size mapped upload buffers. The callback looks up its lane
through a weak UI-thread reference. The producer selects a writable upload
slot before packing the next image. `prepare` copies the image and a draw
uniform into that slot, unmaps it, and encodes the texture and uniform
copies in egui's command encoder.

On the next UI pass, the lane requests remapping for slots encoded in the
previous pass. Eframe has submitted or dropped that encoder by then. Wgpu
waits for any GPU copies that use the source buffer and publishes readiness
through the map-completion callback. A surface acquisition failure can
therefore drop the copies and still return the slot on a later pass. The
slot is eligible for reuse after a successful map callback. A failed map
leaves that slot unavailable until the lane is rebuilt.

The lane builds its paint callback `Arc` once and every frame's shape clones it, so steady-state submission does not allocate.

Content generation fences source resets, presentation resynchronization and meaningful visual changes. `WaveformPresentation::update` reports whether it discarded chronology; the component uses that result to discard any unrendered packet before painting. Explicit presentation resynchronization also invalidates immediately. Viewport compatibility fences retained drawing after resize/DPI changes. Context identity/epoch must separately fence GPU resource lifetime. Repeated delivery of identical configuration must not count as a new content generation.

`DrawOutcome` reports an accepted packet or a reason for CPU fallback. If
the pool has no mapped slot, the lane clears the pending packet and submits
the analytic CPU mesh through egui. `paint` draws only after the current
`prepare` encoded a packet for that live lane and viewport. An accepted
packet, an encoded upload, a draw call, and a displayed frame are distinct
events.

Backend capabilities must be known before custom callbacks are registered. The egui context is marked only after the pipeline is installed, so CPU-only and headless runs never submit callbacks. Keep scheduling under the existing `FrameClock`; the GPU adapter does not add a repaint timer.

## Resource ownership and lifecycle

`CreationContext::wgpu_render_state` installs one `WaveformPipeline` into the
renderer's callback resources and marks the egui context with a backend
epoch. The first `prepare` allocates the lane's staging pool and destination
resources. The destination is recreated when the packed texture extent
changes. The pool stays fixed across resizes. `prepare` prunes destination
resources for lanes dropped by component removal or a backend epoch change.

`close` stops submissions. Renderer teardown drops the pipeline and every
texture. The native validation tool calls `release_resources` explicitly to
check that all objects were released. Each `Send + Sync` callback carries a
lane ID and a weak lifetime token. Dropping the lane removes its UI-thread
registration and releases its staging handles.

Each lane also owns two CPU fallback mesh slots. A fallback resets that lane's GPU submission streak. After 120 consecutive submitted GPU frames (about one second at 120 Hz), uniquely owned slots drop their vertex/index buffers. Slots retained by egui remain untouched and are retried on later GPU frames. Bootstrap and short backpressure bursts therefore retain reusable storage, while sustained GPU drawing releases it without allocating. A later fallback re-reserves the unchanged worst-case mesh budget as a fallback-episode cost.

## Cost and evidence

Preparation is O(columns + intersecting spans). A full lane has 40 payload
bytes per column, up to 327,680 bytes at 8,192 columns. The upload adds a
32-byte draw uniform and rounds the last texture row up to 256 bytes. Each
lane reserves three 327,712-byte staging slots. The pool replaces per-upload
staging buffer creation. Wgpu still tracks map requests and submitted
commands. Fragment work scales with the lane's physical area, with at most
three spans visited per fragment. Account for CPU scratch, staging, egui
meshes, and GPU resources when comparing memory.

A populated CPU mesh slot reserves `(columns + 2) × 22` vertices and `(columns + 1) × 21 × 6` indices. With 20-byte vertices and 4-byte indices, that is about 2.9 MB per slot at 3,024 columns, or 7.7 MB at the 8,192-column cap. The usual one-slot-per-lane bootstrap storage is about 5.7 MB or 15.5 MB for two lanes, respectively; retained frames can populate both slots per lane. Sustained GPU submissions release every available populated slot after the grace period. These are buffer-capacity bounds, not a measured resident-memory reduction.

Compare runs at matched source, modules, physical dimensions, achieved
cadence, visibility, and hardware. Report app processing cadence and
displayed cadence separately. Use process counters and main-thread samples
for host work, and Metal command intervals and display events for GPU
execution and presentation. The [wgpu CPU attribution
audit](../audits/wgpu-cpu-attribution.md) documents those measurements and
their sampling windows.

Useful bounded diagnostics are upload bytes/count, submission/reuse, fallback reason, column-cap/coarsening and live pipeline/texture counts. egui's own texture statistics omit callback uploads and draws. Keep counters in existing diagnostics and avoid per-frame logging.

### Sampled diagnostic fields

The existing `egui_render_stats` line includes `waveform_uploads`, `waveform_bytes`, `waveform_draws`, `waveform_fallbacks`, `waveform_bootstrap`, `waveform_backpressure`, `waveform_invalid_layout`, `waveform_unavailable`, `waveform_rejected`, `waveform_coarsened`, `waveform_pipelines` and `waveform_textures`. Totals are cumulative per UI thread. Pipeline and texture counts are live gauges. Upload totals count encoded copies and unpadded payload bytes. Surface acquisition can drop an encoded upload. `waveform_bootstrap` and `waveform_rejected` are kept for log compatibility and stay zero on wgpu. The collector preserves these keys in raw frame maps.

## Verification and platform boundaries

The opt-in native shader check is built from existing dependencies:

```sh
cargo run -p app --example waveform_gpu_check --features perf-test-support
```

The original wgpu path's recorded Metal run checked 264,544 pixels with zero
byte error, one pipeline, two textures, and a maximum actual height of
1,023 pixels.

It opens a temporary visible window, renders 21 scale/height cases through the production callbacks, reads actual framebuffer pixels using eframe's safe screenshot event, and compares them with a decoded-wire f64 reference. It also checks one pipeline/two textures and zero resources after shutdown. Its JSON report includes tested pixel count, maximum byte error and actual maximum height; screen/window limits can reduce requested height. A three-byte output tolerance covers framebuffer rounding and f32 shader arithmetic for these fixtures; it is not an arbitrary-height guarantee. An unavailable context, early close, mismatch or timeout returns an error. No audio or working app configuration is used.

- Deterministic Rust tests cover scale, clipped-lane projection, packed row
  bounds, shader validation for both output encodings, unchanged settings,
  source resets, and upload-slot readiness. The native diagnostic checks
  framebuffer parity on the selected attachment.
- Real GPU output is compared with an independent f64 reference built from decoded wire data; separately check quantization against original geometry. Exercise transparency, overlap, colour/opacity, clipping and tall lanes. Unsupported environments report unavailable/skip, not GPU success.
- Native evidence verifies visible/hidden pacing, resize/DPI, shutdown and reopen. Readback is test/diagnostic work; no per-frame production readback. A once-per-context production probe remains optional and requires a safe offscreen target and justified cost.
- Run focused contract tests before and after presentation or ownership refactors, then full local CI and optional-feature clippy before the mandatory Rust review. The native shader check supplements those gates. No remote workflows or pushes are authorized by this document.

`plugin/` is a placeholder. A future editor using egui-wgpu could install the
pipeline through an egui-wgpu `RenderState`. Embedded windows, DPI,
hide/show, and multi-instance lifecycle need separate validation. Native
shader evidence currently covers Metal on macOS. DX12 and Vulkan each need
a native check for output parity.

Generalize only when a second profiled consumer needs the service. Share resource lifetime, bounded submission and verification infrastructure; keep each visualizer's math/kernel local. Do not copy this adapter into every component or build a universal shader framework before evidence identifies another bottleneck.
