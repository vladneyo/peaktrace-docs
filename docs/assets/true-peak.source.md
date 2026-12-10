# True-peak metering learning guide

**Created**: 2026-08-09

**Updated**: 2026-12-10

**Current state matches the codebase as of 2026-12-10.**

A 12 kHz sine at 48 kHz gives the sampler four points per cycle. Start it at 45° and the four values are +0.707, +0.707, −0.707, −0.707. The sample meter reads **−3.01 dBFS**. Halfway between those first two samples the sine reaches **1.0**. That is the peak a denser grid can see. Move the phase to 0° and a source sample lands on the crest itself. [Try both phases in the visual guide.](visual/true-peak.html)

## Table of contents

- [What each meter measures](#what-each-meter-measures)
- [One grid, including the original samples](#one-grid-including-the-original-samples)
- [What X4, X8 and X16 change](#what-x4-x8-and-x16-change)
- [What the detector does per sample](#what-the-detector-does-per-sample)
- [From detector emissions to meter labels](#from-detector-emissions-to-meter-labels)
- [Verification](#verification)
- [Performance and replay](#performance-and-replay)
- [References](#references)

## What each meter measures

| Readout | Input and operation | Unit |
| --- | --- | --- |
| Sample peak | Largest absolute L or R sample in the delivered audio | dBFS |
| True peak | Largest absolute point emitted by either channel’s reconstruction grid | dBTP |
| Loudness | K-weight each channel, then integrate energy over the loudness windows | LUFS |

The example uses a known sine. With recorded PCM we have only the samples, so PeakTrace estimates the intervening waveform with a fixed windowed-sinc filter. Each channel has its own history. The detector compares magnitudes across channels after reconstruction. [Detector](../dsp/src/utils/true_peak.rs) · [Loudness analyzer](../dsp/src/modules/loudness.rs)

## One grid, including the original samples

Take source frame `n` and a delay of `D = 14` frames. The first point on the grid is the original `f32` sample at `n − D`, read bit-for-bit from the ring. The other points estimate fractional positions in the same interval. For quality factor `M` the computation per channel is

```text
y[0] = x[n − D]
y[p] = Σₖ h[16p/M][k] · x[n − k]       p = 1 … M−1, k = 0 … 28
peak at this interval = maxₚ abs(y[p])
```

A source sample can win on its own interval. Comparing the newest input directly with these fractional points would mix two source times. The first 14 input frames produce no emission. At 48 kHz that delay is about 0.29 ms, so the two live labels can peak on different updates.

## What X4, X8 and X16 change

Settings → Loudness → True Peak OS selects the grid. X4 is the default. All three qualities select phases from one 16-phase design. Phase zero costs a ring read. Every fractional point uses 29 coefficient/sample products per channel.

| Quality | Fractional positions in sixteenths of a frame | Products per emitted stereo frame | Tested passband error limit |
| --- | --- | ---: | ---: |
| X4 | 4, 8, 12 | 174 | 0.05 dB |
| X8 | 2, 4, …, 14 | 406 | 0.02 dB |
| X16 | 1, 2, …, 15 | 870 | 0.01 dB |

Each fractional branch is a sinc shifted by its phase, tapered by a Kaiser window (β = 5.5) and normalized to unity DC gain. The coefficients are designed offline in `f64` and stored as `f32`. Alternating sidelobes help place the fractional estimate and can ring around a clip edge, sudden onset or padded end. [Coefficient bank](../dsp/src/utils/true_peak_coeffs.rs)

The passband test covers 128 frequencies from DC through 45% of **source Nyquist**, with 256 input phases. A separate 48 kHz test checks 18, 21.6, 23.4 and 23.95 kHz. A pass at those points establishes a property of this finite filter on those signals. The original analogue crest remains unknown.

## What the detector does per sample

1. Write the channel sample into its 29-value ring. Once the delay is covered, read phase zero.
2. Walk the ring once. Each selected fractional phase accumulates its own 29 taps in order.
3. Return the largest absolute phase value. The loudness analyzer combines the emissions from L and R.

X4 has three scalar accumulators. X8 adds one group of four SIMD phases and X16 adds three such groups. SIMD works across independent phases. Each lane keeps the scalar order and separate multiply/add rounding. The transposed coefficients add 1,856 bytes of shared read-only storage. The steady path uses fixed storage and takes no locks. A scalar oracle checks output bits at every ring position.

## From detector emissions to meter labels

| Boundary | What advances |
| --- | --- |
| Nonempty live delta | Sample peak takes the maximum of the new raw samples. True peak takes the maximum of the grid points emitted during this delta. During startup its value is `-inf` until the first emission. |
| Empty live delta | The bus holds the metrics. The rings stay at the same source frame. |
| Infinite peak | The affected path reports `-inf` during its invalid interval. Sample peak counts one second of input frames from its latest infinity. True peak counts reconstruction emissions, including an explicit tail drain. |
| UI label refresh | Two independent maximum latches collect incoming sample and true peaks. The UI presents both every 0.125 s at most, so a short burst survives a quiet update. The peak EMA blend is zero. LUFS has its own smoothing. |
| Session `MAX` | The selected path retains its maximum until reset or the configured continuous-silence timeout. A quality change starts fresh true-peak history, validity and maximum for the new grid. |
| End of offline input | `finalize_true_peak` feeds the 28-frame zero tail once so the last real samples can contribute. A repeated finalize leaves the result in place. Subsequent real input starts new detector history. |

The 14-frame delay belongs to the filter. The 125 ms interval belongs to the UI. To compare a recording across block sizes, feed all real frames and finalize once after the last block.

## Verification

| Test | What it verifies |
| --- | --- |
| cardinal_integer_phase_is_bit_exact_at_documented_delay | phase zero is an exact delayed input bit pattern |
| fractional_reconstruction_matches_scalar_bits_for_every_ring_position | optimized phase accumulation matches an independent scalar ring/convolution reference bit for bit |
| coefficient_table_matches_reproducible_f64_generator | committed f32 bank matches the documented f64 Kaiser-sinc design |
| analytical_frequency_and_phase_sweep_meets_passband_error_targets | 128 frequencies x 256 phases satisfy each quality's passband bound |
| ebu_tech_3341_signals_15_through_19_pass_each_quality | published EBU true-peak vectors remain inside tolerance |
| high_frequency_precision_does_not_collapse_before_nyquist | 18, 21.6, 23.4, and 23.95 kHz regression coverage at 48 kHz |
| block_partitioning_and_tail_flush_are_invariant | chunking cannot change a final reconstructed maximum |
| stereo_histories_are_independent | left and right state cannot leak |
| current_peaks_return_to_silence_while_session_maxima_stay_latched | current peaks reach `-inf` after the FIR tail drains and the session maxima retain the earlier burst at each quality |
| nonfinite_peak_expires_after_one_second_of_stereo_frames | an infinite sample peak expires at the exact stereo frame boundary |
| current_sample_peak_includes_the_start_of_an_oversized_delta | current sample peaks include the entire delta regardless of its length |
| peak_labels_latch_window_maxima_at_eight_hz_without_ema | both primary peak labels present the separate maximums accumulated over 0.125 s, including a burst followed by silence, then update exactly at the eight-Hz boundary with EMA blend zero |
| each_quality_executes_its_exact_fixed_fir_work_budget | each selected grid executes exactly 174, 406, or 870 fractional FIR multiplies per emitted stereo frame; no higher-quality phases run |
| quality_tokens_are_stable_and_bijective | X4/X8/X16 configuration, standalone replay, and diagnostic identities use only the stable `x4`, `x8`, and `x16` tokens |
| rolling_loudness_windows_reuse_construction_time_capacity | momentary and short-term energy windows retain their construction-time capacity at all three qualities |
| captured_firestarter_material_has_positive_true_peak_for_each_quality | the first 1.37 seconds of checked-in lossless Firestarter PCM pins a -0.110256 dBFS sample peak and X4/X8/X16 true peaks of -0.080120/-0.057815/-0.049069 dBTP (±0.00001 dB) |
| true_peak_perf_smoke_records_every_quality_on_every_measured_update | the CI perf manifest executes deterministic X4/X8/X16 white-noise blocks and records exactly one loudness stage sample per measured update |

## Performance and replay

The work bound is `2 × 29 × (M − 1)` products per emitted stereo frame. CI checks the chosen phases, fixed storage and one timing sample per measured update. Wall time needs a matched build, fixture, machine and workload.

For a comparable native measurement, replay the exact checked-in Firestarter
session once for each quality:

```bash
.agents/skills/perf-test/scripts/run_perf_test.sh \
  --case default --diagnostics light --visibility visible --debug-console open \
  --replay artifacts/captured-sessions/Firestarter --true-peak-quality x4
```

Replace `x4` with `x8` and `x16`. The runner records the choice in both
`diagnostic_run_mode` (`light-tp-xN`) and the comparison identity, so a result
from one reconstruction grid cannot become another grid's baseline.

Three interleaved release-matrix repetitions per source at 48 kHz, 128-frame
blocks and 256 measured updates after 16 warm-ups gave these median summed
loudness-stage exclusive times:

| Quality | Scalar control | Current kernel | Change |
| --- | ---: | ---: | ---: |
| X4 | 4.323 ms | 3.203 ms | -25.9% |
| X8 | 6.039 ms | 3.488 ms | -42.2% |
| X16 | 9.874 ms | 4.049 ms | -59.0% |

Each total is exclusive time for the complete loudness stage across the fixed matrix. The control is `f1bd0d3`;
identity is `5ad2282240d3651451a5f9a48236d6dd`. Commands, exact artifacts and
matched native evidence are recorded in the [CPU review](../audits/spectrogram-cpu25-review.md).

Replay restores the recorded audio configuration. Explicitly pass the intended
quality when comparing with live settings. A recording made before
quality persistence can restore default X4 despite a saved X16 preference.
Keep geometry, source, quality, focus/target cadence and diagnostics fixed, and
reject a background 60 Hz capture as evidence for a focused 120 Hz target.

When changing the coefficient bank, regenerate from the `f64` design and repeat the sweep, EBU vectors, near-Nyquist cases and tail tests. For a kernel change, compare the emitted bits and fixed-work counts first, then repeat the same replay at each quality.

## References

- [ITU-R BS.1770-4](https://www.itu.int/dms_pubrec/itu-r/rec/bs/R-REC-BS.1770-4-201510-S!!PDF-E.pdf), Annex 2: reference 4x true-peak metering model and oversampling context.
- [EBU Tech 3341 v4.0](https://tech.ebu.ch/files/live/sites/tech/files/shared/tech/tech3341v4_0.pdf), Table 1: true-peak test signals and tolerance.
