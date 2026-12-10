# True-Peak Metering Learning Guide

**Created**: 2026-08-09
**Updated**: 2026-11-26

**Current state matches the codebase as of:** 2026-11-26
**Implementation:** [true_peak.rs](../dsp/src/utils/true_peak.rs), [true_peak_coeffs.rs](../dsp/src/utils/true_peak_coeffs.rs), and [loudness.rs](../dsp/src/modules/loudness.rs)

This guide describes the meter PeakTrace actually ships: a causal cardinal
reconstruction grid. It is deliberately not a post-hoc maximum of a raw sample
meter and an unrelated interpolation filter.

## 1. What true peak means here

Sample peak asks only for the largest captured PCM number:

    SP = max |x[n]|

True peak asks for the largest point on a denser, explicitly defined
reconstruction grid. Its answer can be larger because a smooth waveform can
reach its maximum between captured PCM positions.

    input PCM -> cardinal interpolation grid -> absolute value -> maximum -> dBTP

No finite meter can determine an arbitrary analogue waveform without an
assumption. PeakTrace's assumption is the fixed, windowed-sinc reconstruction
documented below. dBTP is therefore an estimate relative to that model.

## 2. The two paths are independent

| Meter | Signal path | Output |
| --- | --- | --- |
| Sample peak | raw normalized PCM, absolute value, maximum | dBFS |
| True peak | raw normalized PCM, cardinal reconstruction, absolute value, maximum | dBTP |
| Loudness | raw PCM, K-weighting shelf plus high-pass, energy windows | LUFS |

K-weighting is a loudness filter. It is never used for true peak. The
true-peak detector runs separately on the same chronological interleaved
stereo frames.

    L0 R0, L1 R1, ...
           |
           +- raw absolute value ----------------------------> sample peak
           +- per-channel cardinal reconstruction -----------> true peak
           +- per-channel K-weighting, energy windows -------> LUFS

Left and right have separate rings. They are combined only by taking the
larger reconstructed-frame magnitude.

## 3. Quality modes and filter shape

AudioConfig chooses exactly one TruePeakQuality mode for a stream. The default
is X4. Settings > Loudness exposes the mutually exclusive True Peak OS choices
X4, X8, and X16; changing the choice persists through the audio-config
snapshot and starts a fresh true-peak reconstruction history.

| Quality | Grid points per source interval | Fractional FIR phases evaluated | Multiplications per stereo frame |
| --- | ---: | ---: | ---: |
| X4 | 4 | 3 | 174 |
| X8 | 8 | 7 | 406 |
| X16 | 16 | 15 | 870 |

All qualities use selected phases from one committed 16x design, so lower
qualities do not run discarded phases. The fractional branches are:

- 29 source-rate taps, with 14 source-frame group delay;
- fractional-delay sinc kernels at p/16, p = 1 through 15;
- Kaiser window, beta = 5.5;
- each branch normalized to unity DC gain;
- stored as fixed f32 coefficients after offline f64 design.

The multiplication counts are an enforced logical coefficient/sample-product
contract, including all SIMD lanes. The CI test counts 174/406/870 products per
emitted stereo frame and rejects evaluation of another quality's phases. They
are not CPU instruction counts: X8/X16 calculate independent phases together.
X4 remains the default; X8 and X16 run only when selected.

The time-domain shape is a central sinc lobe surrounded by alternating,
decaying sidelobes. That is expected interpolation behaviour: the sidelobes
improve fractional placement but can ring around an abrupt start, clip edge,
or forced end-of-stream zero padding. The main lobe is centred near the
delayed source sample; it is not a smoothing or loudness curve.

The frequency response is intentionally close to a fractional delay throughout
the tested passband, not a broad fixed gain boost. The deterministic sweep
checks 128 frequencies through 45% of source Nyquist and 256 input phases:

| Quality | Maximum allowed passband error |
| --- | ---: |
| X4 | 0.05 dB |
| X8 | 0.02 dB |
| X16 | 0.01 dB |

Very close to Nyquist, no finite interpolation meter has a unique analogue
answer for all possible source phases. PeakTrace consequently treats its
output as a specified reconstruction estimate, tests 18 kHz through 23.95 kHz
at 48 kHz, and does not promise exact continuous-time recovery.

## 4. Why phase zero fixes the old semantic error

For a factor M, input frame n, group delay D = 14, and fractional phase p:

    y0[n - D]     = x[n - D]                         exact source-grid phase
    yp[n - D]     = sum h[p][k] x[n - k], p = 1..M-1
    TP[n - D]     = maxp |yp[n - D]|

Phase zero is read from the same ring as the FIR phases and is bit-identical
to the delayed input f32 sample. It is not inserted into a later maximum as a
separate sample-peak result. A source sample can therefore win the true-peak
maximum, but only as a legitimate point on the selected reconstruction grid.

    old, rejected: maximum(raw sample peak, unrelated FIR peak)
    current:       maximum(exact cardinal phase zero, fractional phases of that grid)

Because the FIR needs future context to produce a causal result, the detector
does not emit for the first 14 source frames. The UI true-peak reading can
therefore lag the sample-peak reading by 14 frames, about 0.29 ms at 48 kHz.
That delay preserves one coherent waveform rather than claiming the current
raw sample belongs to a reconstruction centred in the past.

## 5. What process_sample does

TruePeakDetector processes one channel sample at a time and returns either no
emission during startup or a delayed TruePeakEmission:

    write x[channel][n] into its 29-value ring
    if n < 14: return no emission

    phase_zero = x[channel][n - 14]                 exact
    for each selected fractional phase:
        value = sum coefficient[k] * ring[n - k]

    return maximum(absolute phase_zero, absolute each value)

The kernel walks the chronological 29-value ring once and updates independent
phase accumulators. Four selected phases share each `f32x4` group; X8 uses one
group, X16 uses three, and every quality has three remaining scalar phases.
X4 uses only those three scalar accumulators. Compile-time transposed banks add
1856 bytes of shared read-only coefficients, not per-detector storage. Each lane
keeps the original 29-tap accumulation order with separate multiply and add;
there is no fused operation or reduction across tap positions. A scalar reference
checks exact output bits across every ring position, impulses, finite noise,
subnormal magnitudes, and non-finite inputs. Phase selection, coefficients,
startup delay, cardinal phase zero and explicit finalization are unchanged.

The detector has no allocation, lock, logging, I/O, runtime coefficient
design, or channel mixing in its steady audio path. The ring is fixed at
29 f32 values per channel. The configuration field changes the selected
quality only at Analyzer configuration synchronization. A quality change starts
fresh detector history, validity state, and true-peak session maximum for the
selected grid.

## 6. Current readings, infinite peaks, maxima, empty deltas, and the tail

`sample_peak_dbfs` and `true_peak_dbfs` are **current-delta** values. Every
nonempty chronological delta is processed once, and the primary label receives
the maximum from only that delta:

    current sample peak = max raw |PCM| in this delta
    current true peak   = max emitted reconstruction-grid |value| in this delta

This makes the values supplied to the UI update with the AnalysisDataBus frame
clock rather than following a one-second DSP peak hold. True peak remains
causally delayed by the detector's 14 source frames (about 0.29 ms at 48 kHz);
that is reconstruction latency, not visual smoothing. If a very short initial
delta has no detector emission yet, its current true-peak value is `-inf`
until the first delayed grid point exists.

An infinite peak makes the current reading `-inf`. Each path keeps a scalar
countdown for one second of frames after its latest infinite peak. Sample peak
counts input stereo frames, and true peak counts stereo reconstruction emissions,
including the finite FIR tail. Finite peaks need only the maximum of the
current delta. Peak tracking uses constant storage with no heap allocation.

`MAX` is the separate session maximum of the selected sample or true-peak
path. It resets on request or after the configured continuous-silence timeout.

The UI retains its former peak EMA code behind
`PEAK_SMOOTHING_BLEND = 0.0`; its effective alpha is exactly `1.0`. A shared
UI-only maximum latch accumulates Sample Peak and True Peak separately from
every incoming metrics frame, then presents the pair together no more often
than every 0.125 seconds (8 Hz). A short burst is therefore not lost between
refreshes. This is for readability only: it does not slow DSP publication,
alter the selected reconstruction, or throttle `MAX`. LUFS readings retain
their independent EMA smoothing.

An empty live delta is a no-op:

    process_publish([]) -> held metrics; no PCM, no FIR advance, no zero padding

For offline/end-of-stream use, LoudnessAnalyzer::finalize_true_peak explicitly
feeds the finite FIR tail with zero stereo frames. It can be called only once;
a later real sample begins a fresh detector history. The normal live Analyzer
does not call it for an ordinary empty dispatch, because an empty dispatch is
not evidence that audio ended.

## 7. Verification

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

Use deterministic tones, phases, impulses, finite bursts, and published
vectors. Random noise is useful as supplementary stress coverage but cannot
prove fractional phase placement or a known dBTP value.

## 8. Performance contract and replay evidence

CI protects the non-flaky portions of the realtime contract: the selected
phase count, fixed FIR work, stable quality matrix, steady-state hold capacity,
and the existence of a loudness-stage measurement on every deterministic
fixture update. It intentionally does not gate an absolute nanosecond number:
that number varies with the CI machine, compiler, thermal state, and concurrent
load, and would create false failures instead of a useful regression signal.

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

These totals measure the complete loudness stage on that fixed matrix, not a
native CPU percentage or combined stage percentile. The control is `f1bd0d3`;
identity is `5ad2282240d3651451a5f9a48236d6dd`. Commands, exact artifacts and
matched native evidence are recorded in the [CPU review](../audits/spectrogram-cpu25-review.md).

Replay restores the recorded audio configuration. Explicitly pass the intended
quality when comparing with a user's live settings; a recording made before
quality persistence can restore default X4 despite a saved X16 preference.
Keep geometry, source, quality, focus/target cadence and diagnostics fixed, and
reject a background 60 Hz capture as evidence for a focused 120 Hz target.

## 9. Maintenance rules

1. Never reintroduce a raw-sample maximum at the loudness-meter boundary.
2. Keep phase zero exact and delayed with the fractional phases; do not inject
   the current input sample early.
3. Treat coefficient changes as DSP design changes: regenerate, compare with
   the f64 generator, run the complete sweep, EBU vectors, and high-frequency
   tests.
4. Preserve per-channel chronological state and the no-op meaning of empty
   live deltas.
5. Keep end-of-stream draining explicit and test it separately from live
   dispatch behaviour.
6. When changing true-peak hot-path work, update the fixed-work test and quality
   matrix together, then repeat the same per-quality replay diagnostic before
   making a performance claim.

## References

- [ITU-R BS.1770-4](https://www.itu.int/dms_pubrec/itu-r/rec/bs/R-REC-BS.1770-4-201510-S!!PDF-E.pdf), Annex 2: reference 4x true-peak metering model and oversampling context.
- [EBU Tech 3341 v4.0](https://tech.ebu.ch/files/live/sites/tech/files/shared/tech/tech3341v4_0.pdf), Table 1: true-peak test signals and tolerance.
