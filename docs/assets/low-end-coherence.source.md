# Low-End Coherence learning guide

**Created**: 2026-08-12

**Updated**: 2026-12-10

**Current state matches the codebase as of 2026-12-10.**

Feed both channels a steady 80 Hz sine. Invert the right channel and turn it down to half the left. The mono rail settles at **0%** because the channels move in opposite directions. Cancellation reads **88.9%** because the louder channel leaves a residual when you sum them. Both readings are correct. Raise the right channel to full level and only cancellation changes, to 100%. [Try the phase and level controls.](visual/low-end-coherence.html)

[Trace cancellation](#12-harmonic-cancellation-risk) · [Read the harmonic bars](#13-harmonic-share-and-root-support) · [Find an unavailable reading](#14-validity-is-part-of-every-result)

## Table of contents

1. [Follow one stereo delta](#1-follow-one-stereo-delta)
2. [Who owns the pitch estimate?](#2-who-owns-the-pitch-estimate)
3. [Code and ownership map](#3-code-and-ownership-map)
4. [Signal and coordinate ledger](#4-signal-and-coordinate-ledger) · [L/R/M/S definitions](#41-lrms-definitions) · [Window and delta](#42-window-versus-delta) · [Source coordinates](#43-three-different-source-coordinates)
5. [Construction and default geometry](#5-construction-and-default-geometry)
6. [One process_publish call, step by step](#6-one-process_publish-call-step-by-step)
7. [Ingest and bounded-history mechanics](#7-ingest-and-bounded-history-mechanics) · [Frequency-evidence histories](#71-frequency-evidence-histories) · [Comparison histories and EMA](#72-comparison-histories-and-ema) · [Oversized deltas](#73-oversized-deltas)
8. [Stereo-aware F0 evidence](#8-stereo-aware-f0-evidence) · [L/R analysis](#81-why-two-lr-analyses-are-enough) · [Fused magnitude](#82-mid-primary-fused-magnitude) · [View selection](#83-local-maxima-and-view-selection) · [Reassignment](#84-why-fused-magnitude-cannot-be-reassigned-directly) · [Candidate ranking](#85-candidate-ranking-and-fundamentalscorer) · [F0 provenance](#86-final-provenance)
9. [Phase correlation and mono compatibility](#9-phase-correlation-and-mono-compatibility)
10. [Exact-frequency complex projection for cancellation](#10-exact-frequency-complex-projection-for-cancellation)
11. [Relative phase from complex coefficients](#11-relative-phase-from-complex-coefficients)
12. [Harmonic cancellation risk](#12-harmonic-cancellation-risk)
13. [Harmonic Share and root support](#13-harmonic-share-and-root-support)
14. [Validity is part of every result](#14-validity-is-part-of-every-result) · [Fundamental validity](#141-fundamental-validity) · [Scalar metric validity](#142-scalar-metric-validity)
15. [Worked ideal-signal expectations](#15-worked-ideal-signal-expectations)
16. [Analyzer dispatch and Pitch isolation](#16-analyzer-dispatch-and-pitch-isolation)
17. [Data-bus and UI presentation boundary](#17-data-bus-and-ui-presentation-boundary)
18. [State and reset matrix](#18-state-and-reset-matrix)
19. [Complexity, allocation pressure, and timing](#19-complexity-allocation-pressure-and-timing)
20. [Current tunables and non-tunables](#20-current-tunables-and-non-tunables)
21. [What changes the reading?](#21-what-changes-the-reading)
22. [Test map and investigation order](#22-test-map-and-investigation-order)

## 1. Follow one stereo delta

The analyzer filters each new L/R frame along two paths. The pitch-band path finds a fundamental (F0) even when the bass largely disappears in Mid. The comparison path measures broad low-band correlation and, given a current F0, estimates how much power the stereo sum loses at that note and its harmonics.

| Panel readout | What it uses |
| --- | --- |
| Low-End pitch and source | The strongest supported F0 and its winning Mid or Side spectral view |
| Mono compatibility | L/R correlation below the 200 Hz comparison cutoff. Can update before there is an F0. |
| Cancellation | L/R level and relative phase at F0 and its harmonics through 200 Hz |
| Harmonic Share | Higher-harmonic power through 450 Hz relative to the measured root plus its harmonics. Five slots show H2–H6. |

```mermaid
flowchart LR
    DELTA["chronological delta<br/>interleaved L / R"]

    subgraph f0["frequency-evidence branch"]
        LR_FILTER["independent L and R<br/>10 Hz HP → 500 Hz LP"]
        LR_FFT["L: Hann + derivative FFT<br/>R: Hann + derivative FFT"]
        MS_SPEC["derive genuine complex<br/>M and S spectra by linearity"]
        FUSED["A_fused = sqrt(P_M + 0.5 P_S)<br/>local maxima + harmonic scorer"]
        LE_F0["LowEndFundamentalSnapshot<br/>Hz + confidence + Mid/Side source"]
    end

    subgraph compare["comparison branch"]
        LR_LP["independent L and R<br/>200 Hz low-pass"]
        EMA["300 ms EMA<br/>L² / R² / LR"]
        PROJ["two-cycle exact-frequency<br/>complex projections"]
        MONO["mono compatibility<br/>50(r + 1)"]
        RISK["harmonic cancellation<br/>L/R amplitude and phase"]
    end

    SHARE["Hann on the evidence tail<br/>root support + harmonic share"]
    SNAP["LowEndCoherenceSnapshot"]

    DELTA --> LR_FILTER --> LR_FFT --> MS_SPEC --> FUSED --> LE_F0
    DELTA --> LR_LP --> EMA --> MONO
    LR_LP --> PROJ --> RISK
    LE_F0 --> PROJ
    LR_FILTER --> SHARE
    LE_F0 --> SHARE
    LE_F0 --> SNAP
    MONO --> SNAP
    RISK --> SNAP
    SHARE --> SNAP
```

## 2. Who owns the pitch estimate?

| Owner | Input | State and consumer |
| --- | --- | --- |
| Always-on `PitchDetector` | Filtered Mid | Estimates F0 and owns the PLL, crossing and phase handed to the oscilloscope |
| Optional `LowEndCoherenceAnalyzer` | Independently filtered L and R | Derives Mid/Side spectra, tracks its own F0 and publishes the Low-End readouts |

Both use `PitchConfig`, `PitchBandFilter`, `SpectralReassignment`, `FundamentalScorer` and `StereoMatrix`. Each channel keeps its own filter and history. Linearity gives Low-End the two complex Mid/Side spectra from its L/R transforms. In the 80 Hz example, `M = 0.25L` and `S = 0.75L`. Side supplies the stronger evidence. The oscilloscope continues to use its own Mid estimate. [Oscilloscope pitch sync](oscilloscope_pitch_sync_lg.md)

## 3. Code and ownership map

Line numbers refer to the current source as of 2026-11-29.

| Responsibility | Current owner |
|---|---|
| Public snapshot, validity, and provenance contracts | [`low_end_coherence.rs:28–148`](../dsp/src/modules/low_end_coherence.rs#L28-L148) |
| L/R spectral histories, reassignment, fused power, candidate scoring | [`StereoFrequencyEvidenceBank`](../dsp/src/modules/low_end_coherence.rs#L180) |
| Comparison histories, EMA state, source cursor, last snapshot | [`LowEndCoherenceAnalyzer`](../dsp/src/modules/low_end_coherence.rs#L418) |
| Per-delta orchestration | [`process_publish`](../dsp/src/modules/low_end_coherence.rs#L475) |
| Sample ingest and both filter branches | [`ingest`](../dsp/src/modules/low_end_coherence.rs#L523) |
| Low-band correlation remapped to mono compatibility | [`mono_compatibility`](../dsp/src/modules/low_end_coherence.rs#L565) |
| Rectangular L/R projections and cancellation | [`cancellation_risk`](../dsp/src/modules/low_end_coherence.rs#L602) |
| Root support and gain-compensated harmonic power share | [`harmonic_share`](../dsp/src/modules/low_end_coherence.rs#L649) |
| Canonical sample-domain L/R/M/S matrix | [`stereo_matrix.rs`](../dsp/src/utils/stereo_matrix.rs) |
| Shared Pitch-band filter and power response | [`PitchBandFilter`](../dsp/src/modules/pitch/frequency_estimator.rs#L18), [`Biquad::power_gain`](../dsp/src/utils/filters.rs#L51) |
| Genuine complex FFT frames and reassignment equation | [`spectral_reassignment.rs:308–415`](../dsp/src/utils/spectral_reassignment.rs#L308-L415) |
| Harmonic candidate scoring | [`fundamental_scorer.rs:364–678`](../dsp/src/utils/fundamental_scorer.rs#L364-L678) |
| Exact-frequency complex projection and Goertzel power recurrence | [`goertzel.rs`](../dsp/src/utils/goertzel.rs) |
| Optional owner lifecycle and bus dispatch | [`analyzer.rs:117–250`](../dsp/src/analyzer.rs#L117-L250), [`analyzer.rs:410–699`](../dsp/src/analyzer.rs#L410-L699) |
| Feature lane and snapshot access | [`features.rs`](../dsp/src/features.rs), [`data_bus.rs`](../dsp/src/data_bus.rs) |
| Hold-last policy | [`app/src/data_policy.rs:56–95`](../app/src/data_policy.rs#L56-L95) |
| UI-only target sampling, smoothing, and rendering | [`low_end_coherence_component.rs`](../app/src/components/low_end_coherence_component.rs) |

`Analyzer` is an orchestrator. It decides whether the optional owner exists and
passes the chronological delta into it, but it does not implement any Low-End
sample loop.

## 4. Signal and coordinate ledger

### 4.1 L/R/M/S definitions

For every complete stereo frame:

```text
L = left input sample
R = right input sample
M = (L + R) / 2
S = (L - R) / 2
```

`StereoMatrix::frame` is allocation-free and owns these definitions. The
division by two matters: Mid and Side are not unscaled sum/difference signals.

Useful ideal cases are:

```text
dual mono:       R =  L  → M = L, S = 0
equal anti-phase:R = -L  → M = 0, S = L
left only:       R =  0  → M = L/2, S = L/2
right only:      L =  0  → M = R/2, S = -R/2
```

### 4.2 `window` versus `delta`

The app obtains two buffers from `StreamProvider`:

- `window`: the latest rolling analysis window;
- `delta`: only the newly drained chronological stereo frames.

The Analyzer parameter still named `spectrogram_input` is the chronological
`delta`. Low-End Coherence consumes that delta, not the rolling window. This
prevents repeatedly feeding old samples into its IIR filters, EMA, histories,
and local source cursor.

### 4.3 Three different source coordinates

Do not collapse these identities:

| Coordinate | Meaning |
|---|---|
| `StreamPosition.head_frame` | Provider-global end-exclusive delivered frame count |
| `StreamPosition.epoch` | Provider discontinuity identity |
| `fundamental.source_end_frame` | Low-End-owner-local end-exclusive count since construction/reset |

`source_end_frame` returns to zero when the optional analyzer is reconstructed.
The snapshot carries `source_epoch` alongside it, so the pair is sufficient for
the UI's monotonicity/reset checks. The data bus separately stamps provider
head/epoch metadata on the feature lane.

## 5. Construction and default geometry

Enabling the feature constructs a `LowEndCoherenceAnalyzer` with `PitchConfig::default()`, the current sample rate and `pitch_window_size`. Disabling it drops the L/R histories and FFT plans. The always-on Mid service keeps its own storage.

| Setting | Current value | Role |
|---|---:|---|
| F0 minimum | 20 Hz | Candidate range and cancellation-history length |
| F0 maximum | 500 Hz | Candidate range |
| Pitch-band high-pass | 10 Hz | Removes subsonic/DC energy before F0 analysis |
| Pitch-band low-pass | 500 Hz | Restricts pitch and harmonic evidence to the bass/low-mid region |
| Pitch-band Q | 0.707 | Both high-pass and low-pass biquads |
| FFT length | 4096 | Hann/derivative transform length |
| Reassignment pad factor | 1 | No zero-padding; 4096-point FFT |
| Stored hop length | 512 | Part of shared geometry, but not a Low-End scheduling gate |
| Decimation | disabled | Low-End asserts source-rate processing |
| Side power weight `beta` | 0.5 | Makes candidate evidence Mid-primary |
| Comparison low-pass | 200 Hz, Q 0.707 | Mono compatibility and cancellation input |
| Correlation EMA time constant | 300 ms | Broad low-band temporal smoothing |
| Correlation minimum | 64 frames | Earliest validity gate, not full EMA settling |
| Cancellation span | 2 F0 cycles | Rectangular observation in the comparison branch |
| Harmonic Share span | 2–4 whole F0 cycles | Periodic Hann over the newest evidence samples |
| Harmonic Share upper frequency | 450 Hz | Includes harmonics at or below the ceiling and below Nyquist |
| Harmonic Share root support | 5% | Minimum share of the filtered window's power |
| Maximum harmonic | H6 | Count limit for cancellation and Harmonic Share |

At 48 kHz a 4,096-frame FFT gives `48,000 / 4,096 = 11.71875 Hz` between bin centers and needs 85.3 ms of real audio to warm up. Two cycles at 20 Hz take longer, 100 ms, so the cancellation branch reserves 4,800 comparison frames per channel. The evidence branch can refine peak frequencies between its FFT bins.

Once warm, the bank analyzes each nonempty dispatch. The UI samples numeric targets at up to 12 Hz and eases the mono rail each render. A 512-frame `hop_len` in the shared configuration does not pace either operation.

## 6. One `process_publish` call, step by step

1. **Count and ingest.** The stereo slice must contain complete L/R pairs (debug assertion). Advance local `source_end_frame` by `delta.len() / 2` with checked arithmetic, then filter every new frame through both branches.
2. **Measure.** Select an F0 from the L/R evidence histories and read the continuously updated correlation. If F0 and history pass their gates, project comparison L/R for cancellation and measure root support and harmonic power from the evidence tail.
3. **Publish.** Store the complete snapshot as `last_snapshot` and publish it `Fresh`. With an empty delta, return `Held(last_snapshot, NoNewAudio)`. The source cursor, filters, histories and EMA stay at the previous frame.

## 7. Ingest and bounded-history mechanics

### 7.1 Frequency-evidence histories

L and R each pass through their own `PitchBandFilter` instance:

```text
input → 10 Hz high-pass → 500 Hz low-pass → bounded history
```

The instances have equal coefficients/order but independent delay state. This
is essential: sharing one mutable biquad between channels would cross-couple
their sample histories.

### 7.2 Comparison histories and EMA

Raw L and R also pass through separate 200 Hz low-pass biquads. Their outputs:

- enter bounded histories used by exact-frequency projection; and
- update the three EMA accumulators `E_L`, `E_R`, and `C_LR`.

There is no 10 Hz high-pass in this comparison branch. Consequently very slow
offset/drift inside the low-pass response can affect correlation even though it
is suppressed in F0 detection.

### 7.3 Oversized deltas

History preparation retains only the newest samples that fit the fixed
capacity. Even when a delta is larger than a history:

- every frame is still processed through each IIR filter and the correlation
  EMA, preserving causal state; but
- only the newest capacity-sized tail is written into each bounded history.

The histories use `copy_within`, `truncate`, and already-reserved `resize`.
Steady-state capacity and pointers are tested not to change.

## 8. Stereo-aware F0 evidence

### 8.1 Why two L/R analyses are enough

Filtering, window multiplication, differentiation-window multiplication, and
the FFT are linear operations. For a matched operator `T`:

```text
T(M) = T((L + R)/2) = (T(L) + T(R))/2
T(S) = T((L - R)/2) = (T(L) - T(R))/2
```

Therefore two scalar L/R analysis paths provide all four complex spectra:

```text
Xh_M = (Xh_L + Xh_R) / 2      Xd_M = (Xd_L + Xd_R) / 2
Xh_S = (Xh_L - Xh_R) / 2      Xd_S = (Xd_L - Xd_R) / 2
```

`Xh` is the Hann-window spectrum and `Xd` is the derivative-window spectrum.
This saves separate Mid and Side transforms. It also avoids treating L, R, M,
and S as four independent energy sources even though they are linearly related.

Each L/R `analyze_frequency_frame` call executes two FFTs, one for `Xh` and one
for `Xd`. The enabled Low-End bank therefore adds four FFT executions per
post-warm-up non-empty analysis cycle—not four Pitch detectors.

### 8.2 Mid-primary fused magnitude

For each bin `k`:

```text
P_M[k] = |Xh_M[k]|²
P_S[k] = |Xh_S[k]|²

A_fused[k] = sqrt(P_M[k] + beta P_S[k])
beta = 0.5
```

This array is a **detection view**, not literal stereo energy. With the current
beta:

```text
P_fused = 3/8 (|Xh_L|² + |Xh_R|²) + 1/4 Re(Xh_L · conj(Xh_R))
```

It deliberately favors coherent Mid evidence while retaining a Side-only
fundamental. For equal-amplitude material:

- in-phase content receives full Mid weight;
- anti-phase content remains detectable at half the power weight; and
- L-only/R-only content has equal raw Mid and Side powers but stronger weighted
  Mid contribution.

### 8.3 Local maxima and view selection

The module searches strict local maxima of `A_fused` within the configured
20–500 Hz bins. A maximum must exceed both immediate neighbors and the
`1e-10` magnitude floor.

For each maximum, the source view is selected as:

```text
Mid  if P_M >= beta P_S
Side if P_M <  beta P_S
```

With `beta = 0.5`, Side must have more than twice Mid's power before it supplies
the candidate's reassignment pair. Equivalently, its magnitude must exceed
Mid by more than `sqrt(2)`.

### 8.4 Why fused magnitude cannot be reassigned directly

Frequency reassignment needs a genuine complex window/derivative pair from one
linear signal path:

```text
omega_bin = 2πk / FFT_len
correction = Im(Xd · conj(Xh)) / |Xh|²
omega_reassigned = omega_bin - correction
f_reassigned = omega_reassigned · sample_rate / 2π
```

`A_fused` has magnitude only. It has no meaningful complex phase or derivative
spectrum. Fabricating a real-only complex spectrum would erase the correction.

The implementation instead chooses the genuine Mid or Side `(Xh, Xd)` pair at
the local maximum, reassigns that pair, and attaches the fused magnitude only
for ranking/scoring. Reassigned candidates outside 20–500 Hz are discarded.

### 8.5 Candidate ranking and `FundamentalScorer`

Reassigned peaks are sorted by fused magnitude, with lower bin as the stable
tie-break, and truncated to the scorer's current `max_peaks = 12`.

The shared scorer defaults are:

```text
max_subharmonic       = 1
num_harmonics         = 8
continuity_weight     = 0.4
min_score_threshold   = 0.5
```

The current `max_subharmonic = 1` means candidate F0 values come directly from
the reassigned local peaks; the scorer does not currently invent `peak/2` or
`peak/3` candidates. It still decides which candidate best explains a harmonic
series.

For every candidate `f0`:

1. Sample `h=1` magnitude from the fused spectrum, averaging the target bin
   with its immediate neighbors.
2. Sample `h=2` the same way when it is in range.
3. Reject the candidate if `A(f0) < 0.3 A(2f0)`, unless the second harmonic is
   below the floor or out of range under the scorer's explicit rules.
4. Compute the harmonic score:

   ```text
   raw_score(f0) = sum from h=1 to 8 of A(h f0) / h
   ```

5. Apply the Low-End-owned continuity penalty:

   ```text
   score = raw_score - 0.4 · |f0 - previous_f0|
   ```

6. Require the best score to clear `0.5 × peak_magnitude`, where
   `peak_magnitude` is the largest neighbor-averaged `h=1` magnitude among
   accepted candidates.
7. Derive confidence from best-versus-second-best score. If there is no
   positive second candidate, confidence is `0.9`.

`previous_frequency_hz` starts at zero, updates only after a successful
selection, and is not cleared by an ordinary missing result. It is one Low-End
continuity anchor shared across Mid- and Side-sourced candidates, but it is
completely independent of the Oscilloscope Pitch continuity/PLL.

### 8.6 Final provenance

After F0 selection, `dominant_view_for` matches the chosen frequency back to
the retained reassigned peaks within 1 Hz, including the scorer's configured
subharmonic divisors. A matching Mid peak wins over a matching Side peak;
otherwise a Side match is reported. The public field is optional, so a current
F0 can defensively render `UNKNOWN` if no match is found.

The final fundamental contract contains:

```text
frequency_hz
confidence
validity: Current | Warmup | Missing
dominant_view: Mid | Side | None
source_end_frame
source_epoch
```

It contains no phase accumulator or crop authority.

## 9. Phase correlation and mono compatibility

For every low-passed L/R sample, the module updates three exponential moving
averages:

```text
d = exp(-1 / (tau · sample_rate))
u = 1 - d
tau = 0.300 seconds

E_L[t]  = d E_L[t-1]  + u L[t]²
E_R[t]  = d E_R[t-1]  + u R[t]²
C_LR[t] = d C_LR[t-1] + u L[t]R[t]
```

After at least 64 ingested frames and sufficient energy:

```text
r = clamp(C_LR / sqrt(E_L E_R), -1, 1)
mono_compatibility_percent = 100 · (r + 1) / 2
```

Interpretation:

| Correlation `r` | Mono compatibility | Idealized meaning |
|---:|---:|---|
| `+1` | 100% | same polarity/shape |
| `0` | 50% | uncorrelated or quadrature-dominant |
| `-1` | 0% | opposite polarity/shape |

The 64-frame gate only prevents an immediate startup value. It does not mean
the 300 ms EMA has fully settled after 64 samples.

Correlation is broad-band within the 200 Hz comparison low-pass and does not
require F0. It can remain current while F0-dependent metrics are warming up or
missing.

The snapshot publishes the percentage. The mono rail uses that percentage
for its fill and inverts the mapping to show `r` on hover. Normalization makes
the percentage insensitive to unequal L/R level. Use cancellation risk for an
amplitude-aware estimate at the detected note and its harmonics.

## 10. Exact-frequency complex projection for cancellation

A current F0 sets the observation length. Read the newest `ceil(2 × sample_rate / F0)` frames from each 200 Hz low-passed comparison history. At 48 kHz, an 80 Hz note needs 1,200 frames.

`exact_frequency_projection` evaluates a negative-angle, DFT-like coefficient
at the requested frequency:

```text
angle = -2π f / sample_rate
rotation = exp(j · angle)
C(f) = (2/N) · sum from n=0 to N-1 of x[n] · rotation^n
```

The direct complex-oscillator projection is `O(N)` and preserves relative
channel phase. It uses no scratch allocation.

The projection uses a rectangular observation; it does not apply the Hann
window used by F0 reassignment. Two nominal F0 cycles reduce instability, but
other nearby tones can still leak into the coefficient.

## 11. Relative phase from complex coefficients

For cancellation, each usable harmonic supplies complex coefficients `C_L`
and `C_R`. Their magnitudes and relative phase describe the potential loss on
summing:

```text
delta_LR = arg(C_L · conj(C_R))
```

Under the negative-angle projection convention, a positive `delta_LR` means
L leads R. Cancellation uses its cosine, so the phase direction produces the
same loss for equal absolute angles.

## 12. Harmonic cancellation risk

Cancellation is evaluated at F0 and then at harmonics up to `h = 6`, stopping
before the first harmonic above the 200 Hz comparison cutoff.

For one usable harmonic:

```text
A_L = |C_L|
A_R = |C_R|
delta = arg(C_L · conj(C_R))

loss = 2 A_L A_R (1 - cos(delta)) / (A_L + A_R)²
```

This is the fraction of the maximum aligned summed power lost to destructive
interference. It is clamped to `[0, 1]`.

For the opening example, `A_L = 1`, `A_R = 0.5` and `cos(π) = −1`. Aligned, the sum would have amplitude 1.5. In opposition it has amplitude 0.5. The lost fraction is `1 − (0.5 / 1.5)² = 8/9`. Correlation stays at −1 for either channel level. The table in section 15 gives the in-phase, quadrature and one-channel cases.

Each harmonic contributes with weight:

```text
w_h = A_L,h · A_R,h
```

Products below `1e-10` are skipped. The final readout is:

```text
cancellation_risk_percent = 100 · sum(w_h loss_h) / sum(w_h)
```

This weighting makes harmonics strong in both channels matter most. A
one-sided harmonic has no cancellation partner and does not produce a numeric
risk contribution.

## 13. Harmonic Share and root support

`harmonic_share` reads the newest L/R samples already stored after the 10 Hz
high-pass and 500 Hz low-pass. The selected F0 sets the observation span:

```text
cycles = min(4, floor(evidence_frames · F0 / sample_rate))
span = cycles · sample_rate / F0
w[n] = 0.5 · (1 − cos(2πn / span)),  0 ≤ n < ceil(span)
```

At least two whole cycles must fit. With a 4096-frame history at 48 kHz, two
cycles first fit at 23.4375 Hz and four at 46.875 Hz. The Hann uses the
fractional span, and the analyzer rounds only the number of samples read.
This keeps its frequency spacing tied to F0.

The analyzer applies the same Hann to Mid and Side. A real Goertzel recurrence
accumulates power at each exact frequency `h · F0`. The largest admitted
harmonic `k` is at most six, at or below 450 Hz, and below Nyquist. A reading
requires H2 in that range. At the 450 Hz limit, H2 fits for F0 of exactly
225 Hz.

For each harmonic, `M_h` and `S_h` are the projected peak amplitudes in the
filtered signal after normalizing for the Hann's coherent gain. The root
must account for at least 5% of the Hann-weighted mean-square power of that
same window. This check uses all of the window's filtered signal, including
tones that fall between harmonics.

```text
E_window = (2 / span) · sum(w[n] · (Mid[n]² + 0.5 · Side[n]²))
E_root = 0.5 · (|M_1|² + 0.5 · |S_1|²)
E_root ≥ 0.05 · E_window
```

The analyzer uses the actual coefficients of both biquads to correct each
admitted harmonic's power. The compensated root must also clear its absolute
power floor. The final percent is the share carried by H2 through Hk.

```text
G_h = |H_HP(h · F0)|² · |H_LP(h · F0)|²
P_h = (|M_h|² + 0.5 · |S_h|²) / G_h
P1 = P_1
PH = sum from h=2 to k of P_h
harmonic_share_percent = 100 · PH / (P1 + PH)
contribution_percent[h] = 100 · P_h / (P1 + PH)
```

| Computation | Harmonics | Weighting |
|---|---|---|
| F0 scorer | 1–8 | magnitude divided by harmonic number |
| Cancellation risk | 1–6, at or below 200 Hz | `A_L · A_R` |
| Harmonic Share | 1–6, at or below 450 Hz and below Nyquist | Compensated Mid + 0.5·Side power |

The result is bounded by 0% and 100%. At 50%, the measured harmonic power
equals the fundamental power. Natural instrument overtones and other notes
near `h · F0` contribute to the share. The payload includes the highest
admitted harmonic and five contribution slots ordered H2 through H6.
The contributions use the same denominator as the total and add up to it
within floating-point rounding. Slots above the admitted range carry zero.

## 14. Validity is part of every result

A measured 0% is a result. An unavailable metric carries a reason, which tells the UI whether to clear, dim or wait.

### 14.1 Fundamental validity

| State | Condition |
|---|---|
| `Warmup` | L/R Pitch-band history has fewer than 4096 frames |
| `Missing` | History is ready, but analysis failed or no candidate passed |
| `Current` | This non-empty delta produced a selected F0 |

### 14.2 Scalar metric validity

| State | Meaning |
|---|---|
| `Current` | A finite value is valid for the current snapshot |
| `Warmup` | Required history or startup count is not ready |
| `MissingFundamental` | The metric requires current Low-End F0, but none exists |
| `InsufficientSignal` | Required channel or fundamental energy is below its gate |
| `NoHarmonicsInBand` | H2 is above 450 Hz or reaches Nyquist |
| `InsufficientHistory` | Two F0 cycles cannot fit in the configured evidence history |
| `WeakFundamental` | F0 contributes less than 5% of the filtered power in the harmonic window |

The metric-specific routing is:

| Metric | Warmup | Missing F0 | Low energy |
|---|---|---|---|
| Mono compatibility | fewer than 64 frames | independent of F0 | `InsufficientSignal` when `E_L E_R <= 1e-12` |
| Cancellation | F0 warmup or fewer than two F0 cycles | `MissingFundamental` | no usable two-channel harmonic weight |
| Harmonic Share | F0 warmup or two cycles can fit but have not arrived | `MissingFundamental` | compensated root power at/below `1e-12` or insufficient share of the filtered window |

An unavailable Harmonic Share carries an empty value and range and five zero
contributions. Each metric settles independently, so mono compatibility can be current during warmup
or while a projection is unavailable.

## 15. Worked ideal-signal expectations

The following table assumes the filters and EMA have settled and the tone lies
inside the analysis range.

| Input | F0 source | Mono compatibility | Cancellation risk |
|---|---|---:|---:|
| Equal dual mono | Mid | 100% | 0% |
| Equal anti-phase | Side | 0% | 100% |
| Equal quadrature | Mid | about 50% | 50% |
| Left only | Mid | unavailable | unavailable |
| Unequal 1.0/0.5 anti-phase | Side | 0% | 88.9% |

Normalized correlation gives both anti-phase pairs 0% mono compatibility.
Cancellation risk reflects the residual from the louder channel in the unequal
pair. A left-only tone can still supply F0 through Mid.

## 16. Analyzer dispatch and Pitch isolation

Each Analyzer cycle currently runs in this relevant order:

```text
1. synchronize config, optional feature owner, and stream epoch
2. always-on Mid Pitch service
3. Oscilloscope, receiving only the Mid PitchSyncSnapshot
4. other feature lanes
5. optional Low-End Coherence, receiving the same chronological stereo delta
```

`Analyzer::process_into_impl` passes only the Mid service’s `PitchSyncSnapshot` to the oscilloscope. Low-End publishes on its own `FeatureKind::LowEndCoherence` lane. Disabling Low-End drops that analyzer and its L/R history. The Mid service keeps running.

## 17. Data-bus and UI presentation boundary

DSP publishes a fresh snapshot for every non-empty delta and a held snapshot
for an empty delta. Low-End's default missing-data policy is `HoldLast` because
analysis arrivals can be slower than the visible 120 Hz render clock.

Hold-last is bounded by stream identity:

- the data bus clears lane history when `StreamPosition.epoch` changes;
- before the first fresh payload in a new epoch there is nothing safe to hold;
- provider starvation does not locally blank the Low-End component; and
- the DSP snapshot itself does not change while held.

The component then applies UI-only continuity:

| Presentation behavior | Current value |
|---|---:|
| Target sampling for pitch and comparison metrics, and numeric readout updates | Up to 12 Hz |
| F0 and confidence smoothing | 110 ms time constant within a stable note, source, and range. F0 uses the positive log domain |
| Cancellation and Harmonic Share smoothing | 160 ms time constant. The share and contributions interpolate together within a stable note, source, and range |
| Mono rail smoothing | 160 ms time constant at the render cadence. The percentage samples the fill at each readout update |
| Dimmed cancellation hold | 1 second after the target becomes `MissingFundamental` |

When a current cancellation value loses its F0, the UI dims the last finite value for up to one second. Repeated `MissingFundamental` updates keep the original deadline. AccessKit labels the value `held`. Recovery snaps to the new value. Warmup, low signal, an epoch change, a regressing local frame or a presentation resync clears the hold. Other fresh unavailable readings clear immediately, and their reason updates on the next readout tick.

A tuning fork marks the `LOW-END PITCH` header. The pitch card shows hertz,
the nearest note, and a `SRC MID` or `SRC SIDE` badge for the winning spectral
view. The renderer borrows the note label from the static MIDI table. Lock
dots encode scorer confidence with thresholds at 0.55, 0.70, and 0.85. With
no current pitch it shows `SRC UNKNOWN` and zero lit dots.

The mono rail fills left to right with a 50% tick. A fresh unavailable mono
result clears the fill and percentage immediately. When mono becomes available
again, both return at the next readout tick. Mono danger starts below 50% and
warning starts below 70%. Cancellation warns above 35% and uses the
danger color above 60%. `HARMONIC SHARE` uses the cancellation caption's
font style. Both percentages start at the left edge of their columns. Five
fixed slots follow the space reserved for Harmonic Share and share its
baseline. From left to right the bars show H2 through H6 on a common
percentage-point scale.
A contribution at or below 1% uses a floor-level dot. A note, source, or
measured range change adopts the pitch, total, and contributions together.
Unavailable values show a dimmed `0%` and five floor dots. The tooltip gives
the measured contributions, or the validity reason when unavailable.
`WEAK F0` identifies a root below the support threshold.

Within an 18 px inset, five rows share a content scale capped at `3.0`.
Their title, pitch card, mono label, rail, and bottom comparison row total
89 design units. The height budget reserves all four gaps plus a bottom margin
at the default 156 px Strip height. Narrow cells use `MONO`,
`CANCELLATION`, and `HARMONICS`. Below a 4 pt caption size, comparison
glyphs carry the captions and the full names remain available to AccessKit.
The note sits under the frequency in narrow cells. Fullscreen tiles use the
same geometry.

## 18. State and reset matrix

| Event | Low-End owner | Histories/filters/EMA | F0 continuity | Last snapshot / UI hold |
|---|---|---|---|---|
| Module disabled at startup | absent | absent | absent | no lane payload |
| Enable | newly constructed | empty | zero | warmup begins |
| Disable | dropped | dropped | dropped | lane becomes `Skipped(Disabled)` |
| Re-enable | newly constructed | empty | zero | no old DSP state is reused |
| Non-empty delta | retained | advance | update only on selected F0 | publish fresh |
| Empty delta | retained | unchanged | unchanged | publish held last snapshot |
| Sample-rate change | reconstructed | reset | zero | fresh warmup required |
| Pitch-window-size change | reconstructed | reset | zero | fresh warmup required |
| Provider epoch change | reconstructed | reset | zero | bus invalidates prior epoch |
| UI presentation resync | DSP unchanged | DSP unchanged | DSP unchanged | component smoothing state clears |

Construction/reconstruction may allocate. These are transition paths, not the
steady-state processing path.

## 19. Complexity, allocation pressure, and timing

Let:

```text
D = new stereo frames in this delta
F = FFT length, currently 4096
Nc = two-cycle cancellation window, at most 4800 with current defaults
Nh = two- to four-cycle harmonic window, at most 4096 with current defaults
H = usable harmonic count, at most 6
```

Per non-empty post-warm-up call:

- filtering and correlation visit all `D` new frames. Bounded histories can also move the retained suffix with `copy_within`, up to their capacity per update;
- L and R each run window and derivative FFTs: four total `O(F log F)`
  executions;
- fused spectrum construction and local-maximum scanning are `O(F)`;
- scorer work is bounded by at most 12 peaks and 8 harmonics;
- cancellation reads each channel at up to six frequencies for `O(H·Nc)`
  work; and
- Harmonic Share reads the evidence tail once. It advances one Hann cosine
  recurrence, accumulates energy for the root gate, and updates two
  Goertzel states per admitted harmonic for `O(H·Nh)` work.

Before F0 history warm-up, the FFT and projection stages are skipped.

The owner constructs and reserves:

- independent L/R Pitch-band histories;
- independent L/R comparison histories;
- two `SpectralReassignment` objects with FFT plans, windows, input buffers,
  complex output/scratch buffers, and local-maxima storage;
- fused magnitude plus Mid/Side power arrays; and
- ranked-peak/provenance arrays.

Harmonic Share uses fixed stack storage for at most six projections and
reuses the evidence buffers. It derives the five contribution values from
the same accumulated powers. Steady-state tests verify that history and
peak-list capacities and pointers remain stable. Disabling the feature
drops the optional owner and its work. The always-on Mid Pitch service remains.

Timing is measured separately:

```text
dsp.pitch.service_total
dsp.low_end_coherence.process_total
```

Use the `low_end_coherence_only` native performance profile when evaluating
this bank rather than attributing the permanent Pitch-service cost to it.

## 20. Current tunables and non-tunables

| Quantity | Current ownership | Runtime control? |
|---|---|---|
| Sample rate | `AudioConfig` | yes, through stream/config rebuild |
| Pitch window/history capacity | `AudioConfig.pitch_window_size` | configuration-driven rebuild |
| 20–500 Hz range, HP/LP, FFT 4096 | `PitchConfig::default()` | no Low-End-specific UI control |
| Side beta 0.5 | private Low-End constant | no |
| Comparison cutoff 200 Hz | private Low-End constant | no |
| EMA tau 300 ms | private Low-End constant | no |
| Two cancellation cycles | private Low-End constant | no |
| Harmonic Share through 450 Hz over 2–4 whole cycles | Low-End constants | no |
| Minimum root support of 5% | private Low-End constant | no |
| Six metric harmonics | private Low-End constant | no |
| Scorer defaults | `FundamentalScorerConfig::default()` | no Low-End-specific UI control |
| UI target/smoothing time constants | component constants | no |

Low-End currently rejects `PitchConfig.enable_decimation = true` at
construction. Its frequency geometry and source-frame coordinates assume
source-rate analysis.

## 21. What changes the reading?

- **Layered bass.** Harmonic Share measures energy near multiples of the selected F0. A second instrument can raise the percentage. A two-cycle Hann also admits nearby energy.
- **Higher notes.** All six harmonics fit through 75 Hz. Above 225 Hz even H2 exceeds the 450 Hz ceiling. A higher sample rate fits fewer periods in the same frame capacity.
- **Larger evidence histories.** `analyze_frequency_frame` takes the first 4096 retained samples. With the default capacity of 4096 that is the newest full block. Increasing the configured pitch window makes that block trail the tail by the excess frames.
- **Different update rates.** A warm bank runs once per nonempty Analyzer dispatch. The configured pitch `hop_len` does not pace it. Use the local frame with its epoch, or the bus head for a provider-global position.

## 22. Test map and investigation order

The deterministic module tests in
[`low_end_coherence.rs`](../dsp/src/modules/low_end_coherence.rs) cover:

- dual mono versus equal anti-phase for source, mono compatibility, and cancellation;
- quadrature and the 50% midpoint for mono compatibility and cancellation;
- unequal-amplitude closed-form cancellation;
- empty-delta hold without source advancement;
- L-only and R-only F0 behavior and two-channel validity gates;
- cancellation from a known channel delay;
- Side-dominant movement after a prior Mid continuity anchor;
- Harmonic Share with a known second harmonic on either side of the
  200 Hz cancellation cutoff;
- silence validity states;
- rejection of unimplemented decimated geometry; and
- stable steady-state buffer capacities/pointers.

The [harmonic fixtures](../dsp/src/modules/low_end_coherence/harmonic_tests.rs) cover
steady sinusoids, soft-clipped tones, saw partials, and known gain ratios
at 35–150 Hz. They also check 30–300 ms releases, F0 error of ±1%, other
sample rates, the two-cycle and H2 boundaries, and Side weighting. A fading
bass root paired with sustained higher tones checks the `WeakFundamental`
transition. A fixture with energy between harmonics checks the support gate.

Component tests cover Strip row gaps, smoothing cadence, hold expiry, and
source resets. The UI tests exercise pitch source and lock labels, continuous
mono rail movement between numeric readouts, harmonic slot heights and baseline
alignment, pitch and harmonic adoption in the same frame, weak-root and other
unavailable states, the cancellation hold, and presentation resync through the
mounted lane.

Analyzer-level tests in [`analyzer.rs`](../dsp/src/analyzer.rs) additionally
prove that:

- the optional owner follows feature enable/disable lifecycle;
- a Side F0 cannot change Mid Pitch or Oscilloscope output;
- Pitch remains always-on across user feature-map changes;
- empty deltas hold without advancing; and
- stream-epoch and configuration changes reset chronology-sensitive state.

Shared utility contracts are additionally checked by
`dsp/src/utils/contract_tests.rs` and `dsp/tests/utils_contracts.rs`: absolute
complex projection amplitude/phase, invalid projection geometry, genuine
window/derivative reassignment, magnitude-only scorer input, stereo energy
weighting (including its exact energy floor), harmonic evidence masks and
competing-peak selection, exact H2/scorer floors, three-bin maxima,
oversized-frame prefix handling, and filter impulse/frequency response.
Equal final scorer scores keep the lower frequency; harmonic peak matches with
equal magnitude and cents error keep the first input peak. Scratch-capacity
tests enforce the complete hypothesis and strict spectral-peak bounds.
These isolate shared math failures from Low-End ownership and validity routing.

For a wrong Low-End reading, inspect in this order:

1. Confirm the module is enabled and the Analyzer owns `Some(...)`.
2. Confirm the input is the chronological stereo delta, with a stable epoch.
3. Check fundamental validity: warmup, missing, or current.
4. Check `P_M`, `P_S`, fused local maxima, and the candidate's selected view.
5. Check scorer rejection, continuity penalty, and selected confidence.
6. For correlation problems, inspect comparison-filter output and EMA energy
   products.
7. For cancellation, inspect the two-cycle comparison tail and both channel
   projections through 200 Hz. For Harmonic Share, check the fitted cycles,
   H2–Hk range, filtered root support, and compensated harmonic powers.
8. Only after DSP is correct, inspect bus freshness, epoch, HoldLast, and UI
   target interpolation.

For the original design decisions, see the [Low-End comparison](../plans/done/2026-08-12-low_end_coherence_concilium.md) and [implementation plan](../plans/done/2026-08-11-low_end_coherence.md).
