# Performance Testing

**Created**: 2026-04-15
**Updated**: 2026-11-29

This document describes the current performance framework for PeakTrace visual components, with spectrum, spectrogram, and vectorscope TOML matrices as reference implementations. Scenario timing, trap snapshots, scenario matrices, artifacts, baselines, managed macOS tools, and diagnostic collectors are owned by the workspace `perf` crate.

The goal of the harness is not just to answer "is it faster?" but to answer four separate questions deterministically:

1. What is the end-to-end scenario throughput on a fixed machine?
2. Which DSP or UI stages dominate the measured work?
3. Is a regression in the cold path, the warmed steady-state path, or both?
4. Can a human or an agent reproduce the run and compare it against a prior artifact set without reverse-engineering the test code?

## Table of contents

- [1. Framework Overview](#1-framework-overview)
  - [RAII stage timing](#raii-stage-timing)
  - [Snapshot semantics](#snapshot-semantics)
  - [What changed recently and matters for interpretation](#what-changed-recently-and-matters-for-interpretation)
- [2. Harness Abstractions](#2-harness-abstractions)
  - [Common run flow](#common-run-flow)
  - [Deterministic fixture generation](#deterministic-fixture-generation)
  - [Rolling window contract](#rolling-window-contract)
  - [Declarative manifests](#declarative-manifests)
  - [Gates and automatic best selection](#gates-and-automatic-best-selection)
  - [Component isolation](#component-isolation)
  - [`egui` context normalization](#egui-context-normalization)
  - [Adding a new component to the harness](#adding-a-new-component-to-the-harness)
- [3. Artifact Schema](#3-artifact-schema)
  - [Compact front door](#compact-front-door)
  - [Full detail and collector payloads](#full-detail-and-collector-payloads)
  - [Rolling state, evidence, and retention](#rolling-state-evidence-and-retention)
  - [Reading a result](#reading-a-result)
- [4. Component Stage Maps](#4-component-stage-maps)
  - [Spectrum (`S*`)](#spectrum-s)
  - [Spectrogram (`G*`)](#spectrogram-g)
  - [Vectorscope (`V*`)](#vectorscope-v)
- [5. Collecting a measurement](#5-collecting-a-measurement)
- [6. Comparison Rules](#6-comparison-rules)
  - [CPU% claims and hardware-counter attribution](#cpu-claims-and-hardware-counter-attribution)
- [7. macOS Diagnostics and GPU Workflow](#7-macos-diagnostics-and-gpu-workflow)
- [8. Computational and Algorithmic Work Accounting](#8-computational-and-algorithmic-work-accounting)

## 1. Framework Overview

The harness measures two timing layers at the same time:

1. Scenario wall-clock timing via an `Instant` envelope around the measured loop. This produces end-to-end throughput as `updates_per_second` and the stored `scenario_total_ns`.
2. Full span attribution via the workspace `perf` crate. `::perf::trap!("...", { ... })` scopes record parent ids, child time, exclusive time, thread ids, and complete samples. Artifacts are written from these snapshots.

### RAII stage timing

Each instrumented stage opens a `perf` trap at the natural seam of the code under test:

```rust
::perf::trap!("dsp.spectrum.transform_block", {
    // ... stage work ...
});
```

When traps are disabled, `perf::trap!` returns a disabled guard after the global
enabled check. When enabled, the guard records a completed span on drop. Compact
aggregate artifacts are written from the resulting snapshot; the exact span
graph is serialized only in full detail mode.

### Snapshot semantics

`perf::snapshot()` drains completed spans from all threads and keeps enough data to compute:

- `count` as the number of recorded trap drops for that stage.
- inclusive, child, and exclusive nanosecond totals.
- `mean_ns` is `total_ns / count`.
- `p50_ns`, `p95_ns`, and `p99_ns` come from the sorted sample list using a ceil-rank percentile rule.
- per-thread and per-scenario share percentages.

Active spans live in thread-local storage. Each thread caches the completed-sample sink for its thread id, and completed samples are pushed into that per-thread sample buffer through the cached sink mutex. `snapshot()` drains the registered per-thread sample buffers at snapshot time. Historical measurement (2026-06-14): the ignored overhead test recorded `18 ns/span` disabled, `862 ns/span` single-thread enabled, and `612-933 ns/span` across four enabled threads on that local debug build. Remeasure before using those values for a current refactor decision. Memory use still grows with completed span count until `snapshot()` or reset drains storage.

Important interpretation rule: `pipeline_total_ns` is an attribution total, not an end-to-end wall-clock total.

Parent stages are intentionally inclusive in spectrum only:

- Spectrum `S1` includes the transform and output-conversion work beneath it.
- Spectrum `S5` includes its `S5.1` to `S5.5` UI sub-stages (nested scopes; `S5` wall time overlaps its children).

Spectrogram UI stages are **non-overlapping** in wall time: `G5` (`ui_draw_uv_prep`) measures only UV-window preparation (`oldest_u`, atlas UV range), then `G5.2` (`image_submission`), `G5.3` (`axes_grid_legend`), and `G5.4` (`hover_overlay_crosshair`) are opened **sequentially** without an outer parent scope wrapping them. `G5.1` remains outside the `G4.*` scopes. Because spectrogram UI scopes `G5`–`G5.4` and `G5.1` are sequential siblings (and `G4.0` / `G4.1` / `G4.2` are separate buckets), the summed `pipeline_total_ns` for spectrogram is much closer to “sum of disjoint UI work + DSP buckets” than it was when `G5` wrapped `G5.2`.

Aggregate stage time can still exceed `scenario_total_ns` when inclusive parents are included or work spans multiple threads; do not treat summed stage attribution as a single-thread wall-clock duplicate of the outer `Instant`.

### What changed recently and matters for interpretation

The current harness behavior includes several changes that older artifacts and older docs did not capture:

- The `perf` crate owns deterministic fixtures, the generic scenario runner,
  run metadata, exact aggregate `metrics.json`, bounded summaries/reports, full
  detail streaming, terminal run markers, rolling state, and retention.
- `perf::baseline` builds exact comparable rows and evaluates run gates;
  `perf::best` independently manages identity-keyed last/candidate/best state.
  Routine runs do not require manual baseline promotion.
- `perf::config` parses and expands the TOML matrices in the scenario definitions; app tests bind expanded string axes into component-specific typed scenarios.
- The app perf tests now use `perf::scenario::run` directly and hand the resulting snapshots to `perf::artifact::run_artifact_pipeline(...)`, so manifest baseline mode affects artifact runs.
- native performance recorder can run a native PeakTrace window with `PEAKTRACE_PERF_RECORD=1`, warm up, enable `perf` traps for a fixed duration, optionally start macOS diagnostic sidecars for the same recording window, write live artifacts, and close the viewport.
- The `macos-diagnostics` feature now provides manifest-driven collectors for egui render logs, WindowServer CPU, Quartz surfaces, powermetrics GPU data, Core Animation traces, Metal System Trace, and visibility deltas. The current spectrum, spectrogram, and vectorscope matrices keep `collectors = []`, so their ignored artifact tests remain CPU/trap-only unless the manifest is changed.
- `perf::snapshot()` drains completed spans from all threads, which is required for spectrogram `G2` because FFT/reassignment work runs on the worker thread.
- Spectrogram warm-up is explicit and configurable via `Scenario::warmup_iters()`.
- `DEFAULT_WARMUP_ITERS` is `16` for warmed scenarios.
- Spectrogram now has a dedicated `tier_cold` with `warmup_iters = 0` and `iterations = 1` to keep first-frame / cold-start cost measurable.
- Spectrogram `G4` is no longer a single bucket. It is split into `G4.0`, `G4.1`, and `G4.2`.
- Spectrogram `G5.1` texture upload is no longer nested inside `G4`, so `G4` and `G5.1` no longer double-count the same full-rebuild wall time.
- Spectrogram `G5` vs `G5.2`–`G5.4` are sibling scopes (no `G5` wrapping `G5.2`); the stage label for `G5` is `ui_draw_uv_prep` (older artifacts used `ui_draw_total` when `G5` was an inclusive parent).
- `benchmark_spectrogram_perf_artifacts`, compiled only with `--features perf-test-support`, enables steady upload pacing on each harness-owned `SpectrogramComponent`. This pins `smooth_scroll` to `column_counter` only for those ignored artifact scenarios, so scroll-paced gating does not suppress partial downsample and `G4.1` / `G4.2` accumulate meaningful samples. Default builds compile out both the field and the render branch.

## 2. Harness Abstractions

`perf::scenario::Scenario` defines the shared scenario contract used by the app perf tests.

- `Scenario::name()` defines the stable scenario name used by artifacts.
- `Scenario::tier()` groups scenarios into comparison buckets.
- `Scenario::iterations()` defines measured iterations.
- `Scenario::warmup_iters()` defines unmeasured warm-up iterations. Default: `16`.
- `Scenario::axes()` publishes scenario dimensions for JSON and CSV output.
- `Scenario::fixture_config()` defines deterministic signal generation.
- `Scenario::build_context()` constructs the analyzer, component, and `egui::Context`.
- `Scenario::step()` performs one measured DSP + UI iteration.
- `Scenario::finalize()` runs while recording remains enabled, after measured
  iterations and outside `scenario_total_ns`; async scenarios may drain their
  normal production path there without a special worker wait API.

### Common run flow

For every scenario, the runner performs the same sequence:

1. Build the deterministic fixture configuration.
2. Build a fresh runtime context for the component under test.
3. Allocate a rolling stereo window sized from `fixture_config.rolling_window_len`.
4. Run `warmup_iters()` unmeasured iterations with the `perf` runtime disabled.
5. Reset all-thread `perf` storage.
6. Enable the `perf` runtime.
7. Run the measured loop.
8. Disable the runtime.
9. Snapshot the new `perf` spans.
10. Compute `updates_per_second` from `iterations / scenario_total_ns`.

This flow is the same for spectrum, spectrogram, and vectorscope. The only differences are the scenario matrix, the enabled feature, and the component-specific `step()` implementation.

### Deterministic fixture generation

Fixtures are generated in fixture generator, not loaded from audio files. This keeps the harness deterministic, self-contained, and fast to run repeatedly. The app perf tests use the same helper as the generic `perf::scenario` runner, so fixture math and rolling-window behavior cannot drift between harnesses.

Supported generators include:

- `silence`
- `sine_1k`
- `dual_tone`
- `log_sweep`
- `burst`
- `dense_harmonic_stack`
- `white_noise`
- `mono_sine`
- `hard_left_sine`
- `hard_right_sine`
- `antiphase_sine`

The current performance matrices use:

- Spectrum: `white_noise`, `burst`
- Spectrogram: `white_noise`, `burst`, `log_sweep`
- Vectorscope: `mono_sine`, `hard_left_sine`, `hard_right_sine`, `antiphase_sine`, `white_noise`, `burst`, `silence`

The vectorscope sine fixtures define exact channel relationships: mono uses
`L = R`, hard-left uses `R = 0`, hard-right uses `L = 0`, and antiphase uses
`R = -L`. They are generated from the same deterministic 1 kHz source.

Stereo blocks are generated from the mono block. When `side_enabled == true`, the right channel is synthesized as:

```text
right = clamp(left * 0.85 + sin(2π * 37 Hz * t) * 0.15)
```

That gives a deterministic side-channel difference without introducing random stereo decorrelation.

### Rolling window contract

Every measured iteration produces a stereo `delta` block and appends it into a rolling window via `roll_window(...)`. The window is rotated left and the newest `delta` samples are copied into the tail.

All three harnesses call `Analyzer::process_with_window_and_delta(window, delta)`, so the DSP path sees the same "full rolling context + latest delta" shape it expects in production. Disabled features are still disabled by the per-harness `FeatureMap`, so only the target component does work.

### Declarative manifests

Spectrum, Spectrogram and Vectorscope each define a scenario grid.

`perf::config::parse_manifest(...)` parses the harness-owned TOML subset into a `PerfManifest`, and `PerfManifest::expand()` produces stable `ExpandedScenario` rows. Arrays expand as cartesian products in declaration order, while each scenario may set `axis_order` to preserve the published CSV schema. This is required because some legacy golden matrices use one order for row expansion and another order for axis columns.

Each manifest scenario declares:

- `id` and `tier`
- optional `fixture`, `iterations`, and `warmup_iters` overrides
- optional `expanded_id` template for legacy-stable scenario names
- `[scenario.axes]` values that the component binder converts into typed Rust enums, booleans, sizes, sample rates, and viewport dimensions

The `[diagnostics]` section supports both the compact form and expanded collector tables:

```toml
[diagnostics]
collectors = ["surface_audit"]

[[diagnostics.collector]]
id = "windowserver_cpu"
requirement = "required"
duration = 10.0
timeout = 20.0
target_mode = "live_app"

[[diagnostics.collector]]
id = "powermetrics_gpu"
requirement = "optional"
overhead = "medium"
```

Compact entries are optional live-app collectors by default. Expanded entries can mark a collector `required`, declare expected overhead (`light`, `medium`, or `heavy`), and override the per-collector run duration or timeout. `perf::artifact::run_artifact_pipeline(...)` runs manifest diagnostics when this list is non-empty and the `macos-diagnostics` feature is enabled.

The app tests prove equivalence by expanding the TOML, binding typed scenarios, and comparing the generated matrix CSV against the Phase 0 golden fixtures in the reference matrix. Invalid manifests return `ManifestError` with a line number when parse context is known and a message naming the failing table, key, scenario, or axis.

### Gates and automatic best selection

baseline comparison derives sorted exact comparison rows from the same
`RunArtifactInput` used by finalization. Baseline modes remain run-verdict
controls: `Compare` reports changes, while `Gate` applies explicit metric rules.
The shared workflow maps legacy `GateAndPromote` to `Gate`; the direct legacy
helper remains compatibility-only. Routine best replacement is owned by the
independent manifest `[best]` policy.

Gate and guard rules declare `lower_is_better` or `higher_is_better`. Stage
metric IDs use `<stage-id>.<statistic>`, for example
`ui.spectrogram.texture_upload_dirty_rect.p95_exclusive_ns`; scenario metrics
include `scenario.scenario_total_ns` and `scenario.updates_per_second`. Missing
baseline/current coverage is explicit, and only matching configured gate rules
can make missing coverage fail a gate.

An optional `[best]` section names one exact expanded scenario and primary
metric, its direction, required relative and absolute improvement margins, and
`confirmation_runs` (normally 2). `[[best.guards]]` accepts maximum-regression
rules only. Both primary margins and every guard must pass; `MetricRule`'s
legacy `min_improvement_pct` gate semantics are not reused for best selection.
Keep `[best]` absent until repeated clean runs under one comparison identity
establish the primary row's normal spread; set both margins above that observed
noise floor and choose guards from similarly repeated rows.

Best selection is strict and identity-keyed:

- The first clean, eligible, verified run initializes an empty identity epoch.
- Later improvements require distinct qualifying run IDs from the same source
  commit and identity. The default two-run confirmation prevents one unusually
  quiet measurement from replacing best.
- Tiny wins, dirty/unknown source state, failed terminal verification, required
  collector failures, missing primary rows, guard regressions, and identity
  mismatches cannot win. A validated diff containing only the managed tracked
  best pair is treated as evidence rather than unrelated source dirt.
- A workload, build, hardware, provider, display, or collector identity change
  starts a new epoch rather than producing a cross-environment verdict.
- Gate status and best status are orthogonal: a valid non-winning run still
  updates rolling `last`.

Finite numeric collector outputs are represented as exact
`diagnostic.<collector>.<metric>` rows under a synthetic `diagnostics`
scenario. The live parent supports the same calibrated policy and post-marker
state transitions as headless runs. Current checked-in component manifests and
live profiles declare no such policy, so they refresh `last` without claiming
an automatic best; collector availability alone is never a performance verdict.

### Component isolation

The harnesses isolate the tested component at the feature-map level:

- spectrum harness enables only `FeatureKind::Spectrum`.
- spectrogram harness enables only `FeatureKind::Spectrogram`.
- vectorscope harness enables only `FeatureKind::StereoField` for Polar and
  Lissajous scenarios, or only `FeatureKind::MultiBandStereoField` for
  Multiband scenarios.

This is important for comparison: the measured scenario should not include unrelated component work.

### `egui` context normalization

Each scenario builds a fresh `egui::Context::default()` and installs `egui::FontDefinitions::empty()`. That removes font-atlas and font-config churn from the perf signal and makes runs easier to compare across sessions.

### Spectrogram artifact steady-upload pacing

The ignored `benchmark_spectrogram_perf_artifacts` test is available only with
`--features perf-test-support`. It sets steady upload pacing directly on each
harness-owned `SpectrogramComponent` immediately after construction; it does
not read or write process environment.

That setting forces `smooth_scroll = column_counter` after the usual exp filter
for that instance only. It restores **one partial texture update per measured
iteration** in the synthetic harness: without it, scroll-paced `idle_skip` and
`floor(smooth_scroll)` gating can leave `G4.1` / `G4.2` at zero ticks for most
frames even though the analyzer still advances columns, which makes aggregate
stage totals hard to compare to pre-scroll-paced baselines.

Compare those artifacts only with other feature-enabled artifact runs. Normal
and production components retain scroll-paced presentation.

The spectrogram's horizontal reconstruction keeps a single-quad path for
one-to-one physical rows and uses pooled constant-V strips only for vertical
upscaling. The matrix measures normal component preparation/submission, not
native GPU rendering or its tessellation copy. A separate bounded comparison
includes real egui frame handling and tessellation, reporting one-quad reference
versus pooled sampling at both vertical scales.

Keep native replay/window/DPI/focus/collector conditions fixed for the final
before/after comparison. CPU preparation and coverage-model tests alone do not
establish GPU cost or user-visible smoothness.

Use separate Cargo target directories for baseline worktrees and the candidate.
Before accepting reused build artifacts, inspect the tested binary's `--list`
output to confirm that the new regressions are present in the workspace feature
variant. Matching source hashes and a successful cached build do not by
themselves prove that an executable contains those source changes.

### Adding a new component to the harness

The current framework is intentionally extensible. To add another visual component, the required pattern is:

1. Choose stable dotted `perf` trap ids for the component's real stage boundaries.
2. Add `::perf::trap!("component.stage", { ... })` block scopes at those boundaries.
3. Define the scenario grid.
4. Bind its settings to the component under test.
5. Implement the typed manifest binder plus `perf::scenario::Scenario` for the new component.
6. Call `perf::artifact::run_artifact_pipeline(...)` for manifest gates,
   finalization, rolling state, and retention. Use the generated run-local and
   rolling reports; routine runs must not rewrite tracked documentation.

Component-specific code supplies only the manifest and `Scenario` binder; the
shared `perf` finalizer owns the output contract.

## 3. Artifact Schema

Each completed run has an immutable result. A rolling record points to the latest result, and a bounded pair of reports preserves the best eligible measurement for each comparison identity.

`series` identifies a stable workload/profile storage stream. Comparison
identity is stricter; incompatible workload, build, hardware, provider,
display, or collector conditions create a separate identity epoch within the
same series.

```text
capture -> exact metrics + diagnostic classes -> terminal verification
        -> bounded summary/report + run marker -> last
        -> optional candidate/best/tracked evidence -> retention
```

### Compact front door

The default compact record includes a summary, report, exact metrics, metadata and terminal verification. Requested collectors add diagnostics.

`summary.json` (at most 64 KiB) is a bounded, deterministic digest of identity,
terminal verification, eligibility, collector status/health, coverage, totals,
top changes/hotspots, captured class bytes, and best decision. Bounded arrays,
including issue lists, have stable ordering and explicit total/emitted/omitted
counts. `report.md` (at most 32 KiB) renders the same typed
result rather than recomputing rankings. Navigation repeats the series/run ID,
provides the portable fixed run root, and keeps members class-relative so a
summary copied under rolling state still resolves to its source run.

`metrics.json` is the versioned, exact aggregate comparison database. It
round-trips sorted finite `BaselineData` row values and the full canonical
comparison identity with Rust's shortest lossless `f64` formatting. Readers
recompute the 32-hex identity ID from those typed identity fields; malformed or
same-shaped substitute IDs fail closed. The file is lossless for
gates/diffs/best selection, but intentionally omits per-sample spans and raw
collector streams. `metadata.json` keeps complete local capture metadata;
portable tracked evidence omits PIDs and absolute/local paths.

Finalization writes payloads and a non-terminal `pending.json`, performs
terminal artifact/collector verification, rewrites the pending file with the
exact terminal marker bytes, then atomically renames it to `run.json` as the
final run-directory mutation. The rename is retryable if interrupted. Without a
valid marker a directory is incomplete: it cannot update last/best or be
automatically deleted.

An aborted atomic reservation is therefore retained as an incomplete directory
for manual forensic review, even if no payload was written.

An exact retry also accepts an already committed canonical marker without
rewriting it. This lets the parent recover rolling last/best state after a
process interruption immediately following the terminal rename.

Normal headless and live entry points reconcile newer tokenized terminal runs
before allocating or launching another run. Run IDs use atomic directory
reservation, while a per-series filesystem lease serializes reconciliation,
terminal completion, and rolling-state mutation. The workflow advances a single
atomic replay watermark only after `active.json`; the
receipt is bound to the exact `run.json` and replay token. Recovery uses the
identity and source recorded by the artifact, follows the causal predecessor
chain, and requires the same declared best policy when the token names one.
Incomplete, legacy, and unknown layouts are skipped untouched, while malformed
current replay or a corrupt or ahead receipt fails closed before new work starts.

The token also binds recorded prior state and exact target member IDs. Replay
accepts only prior-or-target best/projection members, completes an interrupted
transition, and rejects unrelated content or an authoritative state marker
paired with mixed members.
Retention may remove the entire detailed timing data or raw collector output class without
invalidating compact replay. Any retained class, plus compact and normalized
diagnostics, remains strict against `run.json`.

### Full detail and collector payloads

Full detail adds the scenario matrix, folded stacks and a stream of individual spans.

`matrix.csv` is the per-scenario/thread/stage rollup, `folded.stacks` preserves
exclusive parent chains for flamegraph tooling, and `spans.json` is one streamed
PeakTrace internal span graph. It is not documented as Chrome Trace Event JSON.
Canonical finalizer runs do not emit legacy `raw.json` or a second top-level
trace copy; direct legacy writer helpers remain compatibility-only.

Finalization is post-measurement: compact work is proportional to comparison
rows, while full detail is proportional to captured spans and uses buffered
streaming to avoid a second complete span-JSON allocation.

Detail mode and diagnostics intensity are independent. Normalized collector
JSON and `diagnostics_report.md` live in normalized diagnostic results; stdout/stderr, logs,
tool staging, TOC XML, and `.trace` bundles live in raw collector output. A compact
heavy run may therefore be large even though it has no detailed timing data.

### Rolling state, evidence, and retention

Each completed run becomes the latest result, including failed and ineligible runs. Best selection compares runs that share an identity. A confirmed improvement updates the bounded JSON and Markdown evidence pair. Both reports carry the same content ID and have size limits of 64 KiB and 32 KiB respectively.

For an exact comparison, subtract the baseline metric from the new metric. A mismatch in identity or eligibility rules out that comparison. Reporting the difference does not promote the new result to best.

Default retention keeps the newest 20 compact runs per series, detail for the
newest 3 full runs, and raw collector payloads for the newest heavy run. Global
soft byte targets are 256 MiB compact, 512 MiB detail, and 3 GiB raw. `.keep`
pins a whole run. Retention is deterministic by captured time/series/run ID and
fails closed for incomplete, legacy, unknown-layout, or symlinked content.
Finalization reports action count, post-pass retained bytes, and deduplicated
reclaimed bytes.

### Reading a result

Start with the active workload identity and the latest run summary. Check the report for the baseline it used and the decisions it made. Consult exact aggregate metrics to compare individual rows. Open a trace or individual spans when a timing difference still needs an explanation.

## 4. Component Stage Maps

### Spectrum (`S*`)

[Spectrum instrumentation](../spectrum.html#ref-performance-instrumentation) lists the stage IDs.

| ID | Label | Meaning |
|---|---|---|
| `S0` | `analyzer_dispatch_handoff` | Analyzer-side handoff into spectrum processing. |
| `S1` | `spectrum_process_total` | Inclusive parent scope for the spectrum DSP process path. |
| `S2` | `transform_block` | FFT or STFT-reassignment transform work. |
| `S3` | `output_conversion_gating` | Output conversion, smoothing/gating, and output-buffer publication. |
| `S4` | `ui_prep` | Spectrum data interpolation into plot buffers before drawing. |
| `S5` | `ui_draw_submission` | Inclusive parent scope for egui drawing. |
| `S5.1` | `grid_axes_drawing` | Grid and axis rendering. |
| `S5.2` | `value_screen_mapping` | Mapping dB/frequency values into screen coordinates. |
| `S5.3` | `fill_mesh_build_submit` | Filled-spectrum mesh build and submission. |
| `S5.4` | `stroke_side_line_submit` | Side-channel line stroke submission. |
| `S5.5` | `hover_overlay_formatting_draw` | Hover overlay formatting and drawing. Usually zero in the headless harness. |

Current scenario matrix: spectrum scenario matrix, bound by spectrum harness

Current spectrum matrix totals 38 scenarios:

- `tier_a` FFT baseline: `Fft2048`, `quality = Off`, fixed internal hop `512`, `fixture = white_noise`, `side_enabled = true/false`, `sample_rate = 48 kHz`, `block_size = 64`, `iterations = 96`.
- `tier_a` STFT sweep: `Stft1024Reassigned`, `quality = Accurate/Fast/Off`, `hop_size = 64/128/256/512`, `side_enabled = true/false`, `fixture = white_noise`, `sample_rate = 48 kHz`, `block_size = 64`, `iterations = 96`.
- `tier_b` throughput sweep: `fixture = burst`, `quality = Accurate`, `hop_size = 64`, `side_enabled = true`, `sample_rate = 44.1/48/96 kHz`, `block_size = 64/128/256/512`, `iterations = 128`.

Warm-up policy:

- All spectrum scenarios use the default warm-up of `16` iterations.

Interpretation notes:

- `S1` is inclusive; do not add `S1 + S2 + S3`.
- `S5` is inclusive; compare `S5.1` to `S5.5` as siblings, or compare `S5` against other top-level parents.
- `S5.5` is usually zero unless hover input is injected into the UI context.

### Spectrogram (`G*`)

The spectrogram guide lists the [worker and handoff stages](../spectrogram.html#ref-dsp-performance-stage-mapping) and [renderer stages](../spectrogram.html#ref-renderer-performance-stages).

| ID | Label | Meaning |
|---|---|---|
| `G0` | `analyzer_dispatch_handoff` | Analyzer-side handoff into spectrogram processing. |
| `G1` | `spectrogram_process_total` | Inclusive spectrogram ingest/process path in `Spectrogram::process(...)`. |
| `G2` | `transform_reassignment_core` | Worker-side transform/reassignment core. |
| `G3` | `column_emission_scroll_bookkeeping` | Ready-column drain, ring-buffer copy, and column counter advancement. |
| `G4.0` | `ui_prep_downsample_full` | Full downsample/rebuild path, including cold-init clear or genuine resize rebuild. |
| `G4.1` | `ui_prep_downsample_partial` | Partial downsample path for dirty destination spans. |
| `G4.2` | `ui_prep_patch_staging` | Patch image staging before partial texture upload. |
| `G5` | `ui_draw_uv_prep` | UV window prep (`oldest_u`, `atlas_window_uv_range`) before painting. Sibling to `G5.2`–`G5.4`, not an inclusive parent. |
| `G5.1` | `texture_upload_dirty_rect` | Full or partial texture upload into egui. |
| `G5.2` | `image_submission` | Wrapped texture draw (`draw_wrapped_texture` single-rect atlas window). |
| `G5.3` | `axes_grid_legend` | Axes/grid/legend overlay stage (placeholder scope today). |
| `G5.4` | `hover_overlay_crosshair` | Hover crosshair and frequency label. Usually zero in automated runs. |

Current scenario matrix: spectrogram scenario matrix, bound by spectrogram harness

Current spectrogram matrix totals 40 scenarios:

- `tier_a` profile and hop sweep: `profile = RealtimeDefault/DenseExperimental`, `hop_size = 64/128/256/512`, `side_enabled = true/false`, `fixture = white_noise`, `sample_rate = 48 kHz`, `block_size = 64`, `viewport = 1280x720`, `iterations = 128`.
- `tier_a` grid sizing follows the selected profile:
  - `RealtimeDefault`: `grid_width = 1024`, `grid_height = 2048`
  - `DenseExperimental`: `grid_width = 2048`, `grid_height = 2048`
- `tier_b` UI stress sweep: `fixture = burst/log_sweep`, `hop_size = 64/1024`, `viewport = 480x180 or 1920x900`, `profile = RealtimeDefault`, `sample_rate = 48 kHz`, `block_size = 64`, `iterations = 128`.
- `tier_c` throughput sweep: `fixture = white_noise`, `profile = RealtimeDefault`, `hop_size = 64`, `side_enabled = true`, `sample_rate = 44.1/48/96 kHz`, `block_size = 64/128/256/512`, `viewport = 1280x720`, `iterations = 128`.
- `tier_cold` cold-start coverage: `fixture = white_noise`, `profile = RealtimeDefault/DenseExperimental`, `viewport = 1280x720 or 1920x900`, `sample_rate = 48 kHz`, `block_size = 64`, `hop_size = 64`, `iterations = 1`.

Warm-up policy:

- `tier_a`, `tier_b`, and `tier_c` use `DEFAULT_WARMUP_ITERS = 16`.
- `tier_cold` uses `warmup_iters = 0`.

Interpretation notes:

- `G4` is no longer a single stage. Full rebuild, partial downsample, and patch staging are separate buckets.
- `G5.1` texture upload is deliberately outside the `G4.*` scopes.
- `G5` does **not** wrap `G5.2`; do not treat `G5 + G5.2` as parent/child double-counting for spectrogram (contrast spectrum `S5` above).
- Artifacts from before the `G5` / `PEAKTRACE_*` harness change may list `G5` as `ui_draw_total` with inclusive timing; re-run the harness for apples-to-apples totals.
- `tier_cold` should not be compared directly against warmed tiers for steady-state conclusions.
- `G2` is worker-thread transform work, while `G5.*` is UI-thread work. They contribute to the same aggregate artifacts, but not to the same single-thread critical path.
- `G5.4` is usually zero unless hover input is injected.

### Vectorscope (`V*`)

| ID | Label | Meaning |
|---|---|---|
| `V0` | `analyzer_dispatch_handoff` | Inclusive analyzer call and feature handoff for the enabled single-band or multiband vectorscope path. |
| `V1` | `stereo_field_process_total` | Single-band stereo-field DSP processing. |
| `V1.1` | `multiband_process_total` | Multiband filtering, decimation, and ring-buffer publication. |
| `V2` | `point_walk_project_decay_cull` | Ring-buffer walk, projection, silence filtering, and lifespan/decay culling. |
| `V3` | `mesh_build_normal_points` | Quad mesh construction and submission for normal visible points. |
| `V3.1` | `mesh_build_clipped_points` | Quad mesh construction and submission for clipped samples. |
| `V4` | `grid_labels_draw` | Arc, crosshair, safe lines, labels, and dashed decorations. |
| `V5` | `ui_draw_total` | Inclusive vectorscope UI wrapper. |

The exact stage ids are `dsp.vectorscope.*` and `ui.vectorscope.*`, matching
the labels above. Current scenario matrix: vectorscope scenario matrix, bound
by vectorscope harness.

The vectorscope matrix contains 189 scenarios: three modes (`Polar`,
`Lissajous`, `Multiband`) × three point-density grades (6, 8, 10) × seven
fixtures × three viewports (`default`, `narrow`, `large`). All scenarios use a
48 kHz sample rate, block size 64, 16 warm-up iterations, 96 measured
iterations, and clipped-sample rendering enabled.

Interpretation notes:

- `V0` is inclusive of `V1` or `V1.1`; do not add the child to `V0` when
  calculating analyzer wall time.
- `V5` is inclusive of `V2`, `V3`, `V3.1`, and `V4`. Compare its children as
  sibling attribution or compare `V5` against other top-level stages.
- Multiband rendering invokes `V2`, `V3`, and `V3.1` once for each low, mid,
  and high snapshot per frame.
- `V3.1` records the existing clipped-mesh branch even when a fixture produces
  no clipped points; use its exclusive time and fixture context when
  interpreting it.
- These traps measure CPU-side DSP and egui mesh preparation. Use the live
  `vectorscope_only` heavy diagnostics profile for Metal, WindowServer,
  powermetrics, and present/vsync evidence.

## 5. Collecting a measurement

For a headless run, select one component, fixture and tier. Keep the warm-up outside the measured interval. Record wall time and stage spans from the same interval. Read the compact report first. Retain individual spans when aggregate timing leaves a question open.

For a native run, match the audio, capture backend, display, window geometry, visibility and focus. Record the observed cadence alongside CPU measurements. Add GPU command or presentation traces only when the question concerns GPU execution or frames reaching the display.

## 6. Comparison Rules

For meaningful comparisons, keep the following fixed unless the change under test explicitly targets one of them:

- Machine / CPU model
- OS version
- Build profile
- Cargo feature flags
- Feature profile
- Stream provider profile and provider type
- Sample rate
- Window size, display scale, display identifier, and visibility
- Collector set when diagnostics are part of the comparison
- Scenario tier
- Fixture
- Scenario axes
- Iteration count
- Warm-up policy

Use the metrics as follows:

- Use `updates_per_second` and `scenario_total_ns` for end-to-end throughput.
- Use `p95_inclusive_ns`, `p99_inclusive_ns`, `p95_exclusive_ns`, and `p99_exclusive_ns` to identify local stage regressions.
- Use `exclusive_ns` when ranking aggregate bottlenecks across an entire matrix.
- Use `share_of_thread_exclusive` and `share_of_scenario_wall` only within the context of the current run. For **spectrum**, account for inclusive parents (`S1`, `S5`). For **spectrogram**, `G5` is not inclusive of `G5.2` (sibling scopes).
- Use `MetricDirection::LowerIsBetter` for nanosecond metrics and `MetricDirection::HigherIsBetter` for `scenario.updates_per_second` baseline gates.

Do not make these mistakes:

- Do not compare `tier_cold` against warmed tiers and call that a steady-state regression.
- Do not add **spectrum** inclusive parent stages (`S1`, `S5`) to their child stages as if the buckets were disjoint.
- Do not compare scenarios with different axis values and assume the delta is code-only.
- Do not treat a stage with `count == 0` as missing instrumentation; it may simply be a condition that did not occur in that scenario.
- Do not compare spectrogram artifact runs with and without `perf-test-support` steady upload pacing — without it, `G4.1` may not accumulate in the headless harness.

Recommended interpretation discipline:

1. First compare `scenario_total_ns` and `updates_per_second` to decide whether there is a real end-to-end regression.
2. Then compare inclusive/exclusive stage totals and percentiles within the same tier and axis set.
3. For spectrogram, separate cold-path conclusions (`tier_cold`, `G4.0`) from warmed-path conclusions (`tier_a` to `tier_c`, `G4.1`, `G4.2`).
4. When a **spectrum** top-level inclusive stage changes, check whether the child stages moved with it before concluding where the regression lives.

If you update the scenario matrix, stage map, artifact schema, warm-up policy, or report outputs, update this document in the same change so the documentation remains a usable operating reference rather than a stale summary.

### CPU% claims and hardware-counter attribution

Process CPU% (Activity Monitor, `top`, the diagnostics `process CPU` collector) is CPU *time* ÷ wall time. On Apple Silicon, constant work reads different percentages as the OS changes the cluster clock, P/E-core placement, or cycles lost to contention. One PeakTrace binary on one replay input read 20.3% at 2.93 GHz and 25.1% at 2.18 GHz. A user-reported ~30% episode retired the same instructions per second as its 17% intervals (audit).

Compare cycles and retired instructions per frame at the same observed cadence. On Apple Silicon, also record P-core time, effective clock and energy. These distinguish a change in work from a change in clock speed or core placement.

## 7. macOS Diagnostics and GPU Workflow

The `perf` crate separates CPU trap attribution from run-level OS/GPU diagnostics.

`trap!` answers: which PeakTrace code scopes consumed CPU time while traps were enabled?

Collectors answer: what did the app runtime, egui, PeakTrace process,
WindowServer, Core Animation, Metal, or GPU power counters report while the
workload was running?

Collectors are never attached to individual scopes. Headless matrix manifests do
not enable collectors unless their `[diagnostics]` section names them. The native diagnostics runner uses heavy diagnostics by default and requests every currently useful live
collector. Collectors run as sidecars around a workload through
`perf::collectors::run_collectors(...)` or the manifest bridge
`perf::collectors::run_manifest_diagnostics(...)`, then
`perf::collectors::write_diagnostics_artifacts(...)` writes normalized evidence
for the run. Unknown, unsupported, or unavailable
manifest collectors are reported as structured missing evidence instead of
being silently skipped.

### Custom GPU (WGSL) renderer validation

The native shader check opens its own window, uses no audio/config, emits a JSON pixel/resource report and exits. Keep this separate from CPU performance measurement.

The [GPU rendering architecture](../gpu-rendering.html) defines the
waveform's packed format, physical viewport, source-generation fences, CPU
fallback, and resource lifetime. Use the `waveform_*` fields in raw render
stats for encoded custom-lane uploads and draws. `waveform_bytes` counts
40 payload bytes per packed column. A failed surface acquisition can drop
an encoded upload. The count excludes row padding and the draw uniform.
Egui's texture counters cover its own texture deltas. Its vertex and index
counts describe ordinary meshes.

Validate Rust geometry/submission contracts and the actual assembled shader separately. A headless codec test or successful shader compilation does not prove the GPU output. Compare real render/readback fixtures with an independent reference, report unavailable graphics contexts explicitly, and keep readbacks out of steady-state production rendering. For performance comparisons record achieved cadence, viewport/DPI, source, enabled modules, visibility and hardware; do not attribute lower CPU solely to GPU efficiency if the frame rate changed.

### Native frame measurement

Use app-runtime or bus telemetry for app work and cycle cadence. Eframe
tessellation, egui-wgpu upload staging, surface acquisition, and queue
submission run later on the UI thread. Thread counters include both app
work and the native paint path. Stacks can identify sampled call sites.
Use Metal command intervals for GPU execution and display events for frames
on screen. Preserve each collector's sampling window and scope in the report.

Current collectors behind the `macos-diagnostics` feature:

| Collector | Overhead | Evidence |
|---|---|---|
| `app_runtime` | light | Required in-process live-run evidence: frame intervals/hitches, callback duration/inter-arrival/output-frame distributions, layouts, transport/loss counters, ring capacity/high-water, oversize/growth events, and callback lock misses. Raw fixed histograms remain objects while finite scalars become `diagnostic.app_runtime.*` comparison rows. |
| `egui_render_stats` | light | Parses the egui render-stats log for FPS, shapes, primitives, vertices, indices, texture uploads, texture bytes, and spectrogram render nanoseconds. The diagnostics CLI enables the producer and points `PEAKTRACE_EGUI_RENDER_STATS_LOG` at the live artifact root. |
| `windowserver_cpu` | light | Starts a managed `top` sampler and reports WindowServer CPU samples, p50, p95, and max. |
| `process_cpu` | light | Starts a managed PID-filtered `top` sampler for the live PeakTrace process and reports CPU samples, p50, p95, and max. |
| `surface_audit` | light | Uses native CoreGraphics window-list APIs and reports surface count, onscreen count, transparent count, and memory bytes. |
| `visibility_delta` | light | Consumes visible and hidden `top` logs and reports visible-hidden WindowServer CPU delta. This requires an explicit two-pass protocol; it is not part of single-pass `light` or `live-smoke`. |
| `powermetrics_gpu` | medium | Runs `powermetrics --samplers gpu_power` and reports GPU active residency, frequency, process GPU row count, normalized process rows, and focused `standalone` / `WindowServer` rows when available. |
| `core_animation_trace` | heavy | Runs `xctrace` with the Core Animation template, stores the raw `.trace`, exports TOC XML, and marks manual extraction when schema-specific parsing is incomplete. |
| `metal_system_trace` | heavy | Runs all-processes `xctrace` with a live-only `min(record_secs, 5)` sampling window, stores the raw `.trace`, reports `requested_capture_secs`, exports TOC XML, and writes `metal_trace_summary.json` / `.md` with discovered schemas, likely GPU/command-buffer/present tables, manual inspection steps, and conservative classification. |

Diagnostic status is structured:

- `succeeded` means normalized metrics were produced.
- `partial_output` means raw evidence exists but parsing or schema coverage was incomplete.
- `unavailable_missing_tool`, `unavailable_permission`, `unavailable_platform`, and `unavailable_template` are expected outcomes in locked-down or non-macOS environments.
- `timed_out` and `failed_exit` preserve stdout/stderr artifacts and should be treated as run evidence, not silent absence.

Required collectors affect exact gate/best eligibility.
`BaselineData::from_run_with_diagnostics(...)` marks a run ineligible if a
required collector is missing, fails, times out, or returns partial output.
Optional collectors can be missing without invalidating trap metrics.

Each collector produces normalized readings. The raw capture is available for questions that need individual events.

Only registered collectors produce JSON files. Trace bundles can be large;
Markdown reports refer to them instead of copying their contents.

### Diagnostic Workflow

Use this order when investigating live GPU load:

1. Run the CPU/trap harness first and confirm whether scenario wall time or exclusive stage totals changed. This prevents GPU work from being blamed for a CPU regression.
2. Capture app-side egui render stats if available. High shape, vertex, index, texture-upload, or texture-byte counts tell you what the app submitted.
3. Run `windowserver_cpu` to determine whether visible PeakTrace windows increase compositor CPU while idle. Use `visibility_delta` only with a documented two-pass visible/hidden log capture.
4. Run `surface_audit` to check surface count, transparent surfaces, onscreen state, and surface memory.
5. Run `powermetrics_gpu` for coarse GPU residency, frequency, and process GPU rows. A permission failure leaves that measurement unavailable.
6. Run `core_animation_trace` when the question is compositor/layer behavior.
7. Run `metal_system_trace` when you need pipeline evidence: transfer/upload pressure, vertex/tiler pressure, fragment/renderer pressure, command-buffer timing, or present/vsync gaps. Start with the Metal trace summary; open the `.trace` only when the summary says manual extraction is required.

### What to Inspect First

1. Rolling the latest summary, then the latest report.
2. the diagnostic report for collector status and classifications.
3. The specific normalized collector JSON named by the report.
4. the Metal trace summary for Metal attribution.
5. Raw `.trace` bundles under raw collector output only when the summary requires
   manual extraction.

The current classifier in `perf::aggregate` emits evidence codes such as:

- `windowserver_cpu_high` when WindowServer p95 CPU is above 15%.
- `gpu_residency_high` when GPU active residency is above 50%.
- `transparent_surfaces_present` when Quartz reports one or more transparent surfaces.
- `egui_submission_heavy` when the latest egui render stats exceed 100,000 tessellated vertices.
- `visibility_delta_high` when visible-hidden WindowServer CPU delta is above 5 percentage points.
- `manual_trace_extraction_required` when `xctrace` produced useful raw traces but schema-specific parsing was incomplete. The Metal summary keeps this conservative unless schema-backed numeric fields support a more specific classification.

For Metal System Trace, `manual_extraction_required=true` can accompany a
structurally successful collector: the trace and TOC are complete, but the
installed Xcode schema does not expose normalized timing rows and the bundle
must be interpreted in Instruments. TOC/export failure remains a separate
`partial_output` condition.

These classifications are advisory. They identify the strongest available evidence and the missing evidence; they do not prove causality by themselves. Activity Monitor GPU percentages and powermetrics residency are coarse counters, so treat them as symptoms until egui stats, WindowServer deltas, surface audit, and traces agree.

### Interpreting the Feature-Isolation GPU Concern

User testing on 2026-05-30 showed that enabling only spectrogram or only spectrum can still leave PeakTrace around 30-35% GPU load. That means the next GPU investigation must include shared systems, not only component-local render stages:

- stream provider and analyzer input/drain cadence,
- `Analyzer::process_with_window_and_delta(...)` and feature-map gating,
- app-level repaint scheduling,
- common egui submission and texture/mesh upload paths,
- WindowServer and Metal present/compositor behavior.

Use single-feature live recorder runs (`spectrum_only`, `spectrogram_only`,
`vectorscope_only`, `pitch_oscilloscope_only`, `low_end_coherence_only`, then
`default`) as the outer protocol. Keep window size,
display scale, visibility, provider profile/type, sample rate, duration, and
collector set fixed, then pair the live `perf` CPU traps with the macOS
collectors above before assigning the GPU budget to a specific visualizer. For
vectorscope conclusions, compare the live evidence with the deterministic
vectorscope matrix rather than inferring component cost from the default profile.

For visibility isolation, repeat the most suspicious visible profile with the
same CLI-owned configuration:

Hidden mode minimizes the viewport after warm-up and still advances the recorder timeout, so it can produce a comparable artifact directory even when the visible UI path is mostly bypassed. Compare hidden and visible runs only when feature profile, provider, sample rate, duration, and collector set match.

## 8. Computational and Algorithmic Work Accounting

Stage timing answers how long a path took. Work accounting answers what arrived,
what work ran, and why an item was accepted, rejected, held, skipped, reset, or
truncated. A correctness rule answers whether the delivered result was right.
Keep these evidence classes separate, then correlate them in reports.

The current `app_runtime` telemetry is the reference for realtime mechanics:
fixed histograms, saturating counters, a cheap disabled gate, and post-capture
serialization. Its transport facts already reconcile converted, requested,
pushed, and dropped sample values. The contract below governs new module and
whole-session accounting; it does not imply that every proposed metric is
implemented yet.

### Metric contract

Every metric must declare:

| Field | Requirement |
|---|---|
| Stable ID | Use `work.<module>.<stage>.<event>`; rename only with a schema change |
| Owner | One natural seam records the event; downstream consumers do not recount it |
| Domain and unit | For example callbacks, stereo frames, interleaved sample values, peaks, candidates, crossings, or decisions |
| Coverage | State whether the producer was enabled and which callbacks/items it observed |
| Lifetime | Declare start, reset, epoch, and finalization semantics |
| Representation | Use fixed histograms or saturating integer counters; new exact counters must expose saturation |
| Denominator | Name the exact qualifying set for every derived ratio |
| Interpretation | State what the metric supports and what it cannot prove |

Reason buckets are typed and mutually exclusive. When an item encounters
several checks, count the first terminal reason so totals reconcile. Do not use
one overloaded `dropped` bucket for provider loss, candidate-cap truncation,
policy rejection, and an intentionally skipped output.

Store exact integer counts as authority. Percentages and rates are derived
offline and must name their numerator and denominator. Never compare counts
from different domains—for example raw peaks, generated hypotheses, unique
candidates, and serialized diagnostic rows—as if they were one population.

### Metric families and invariants

The following local equations are templates. Apply them only when the listed
states are exhaustive at one owning seam and share one unit.

| Family | Required facts | Reconciliation |
|---|---|---|
| Input layout and transport | callback layouts; requested, converted, pushed, and provider-dropped sample values; ring occupancy/loss | Current healthy conversion requires `converted = requested`; always require `requested = pushed + dropped` |
| Analyzer chronology | advancing, empty, and invalid boundaries; input, ingested, and explicitly discarded stereo frames | `input = ingested + explicitly_discarded` |
| Bounded computational work | items entering, forwarded, rejected by first terminal reason, and truncated at a cap | `entered = forwarded + rejected + truncated` |
| Decisions and state | attempts, fresh commits, held outputs, skipped outputs, resets/relocks by typed reason | `attempts = committed + held + skipped` when exhaustive |
| Diagnostic capture | produced, recorded, and lost blocks/events/frames; queue high-water; writer failures | `produced = recorded + lost` |

Callback layout accounting keeps its own exhaustive partition, such as planar,
interleaved, mono, empty, unsupported, and unclassified callbacks. Frame and
sample-value units must not be mixed: interleaved stereo has two sample values
per stereo frame.

Capture reports must bind every invariant to a coverage interval or source
epoch. Any unknown coverage, unexplained difference, counter saturation, or
capture loss invalidates the affected evidence domain. Input-capture loss
invalidates exact PCM replay; optional accounting failure does not invalidate
otherwise complete PCM. A failed domain must not be converted into a warning
while retaining a green result for that same domain.

### Realtime rules

- Disabled instrumentation performs at most the existing cheap enable check.
- Active audio-callback instrumentation uses only preallocated/fixed storage,
  atomics, and bounded histogram updates. The instrumentation performs no
  allocation, lock acquisition, filesystem I/O, formatting/logging, or
  unbounded string work.
- Clock reads belong only to an explicitly timed metric and use the existing
  pre-created monotonic epoch where applicable.
- Analyzer-boundary observations may carry richer fixed-size values, but remain
  bounded and passive. Production decisions never consume diagnostics.
- Aggregate, derive ratios, format, and serialize after the measured boundary
  or on a background writer.
- New exact-accounting counters expose a saturation flag. Exact reports fail
  closed when saturation would make a total ambiguous.
- One owner records each event. Avoid a second telemetry session that resets or
  races the existing measurement owner.

### Interpretation limits

Counts are causal clues, not ground truth:

- fewer F0 transitions, phase resets, polarity scans, or rejected candidates do
  not prove a steadier or correctly rotated waveform;
- exact replay proves reproducibility of captured input and deterministic
  output, not correctness of the algorithm;
- synthetic and real-audio coverage are not truth labels without separately
  declared analytic expectations or user-authored range annotations;
- `count == 0` can mean a covered event did not occur, so enabled/coverage state
  must be explicit;
- timing correlation does not establish that one counted branch caused a
  latency or correctness change.

The reviewed phase-lock replay corpus provides deterministic correctness inputs. Each session has its own acceptance rule. A replay used for timing comparisons also needs matched workload, build and display conditions.
