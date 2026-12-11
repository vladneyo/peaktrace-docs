(function () {
  'use strict';
  const TAU = Math.PI * 2;
  const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const line = (x1, y1, x2, y2, cls = 'axis') => `<line class="${cls}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`;
  const text = (x, y, value, cls = 'plot-label', extra = '') => `<text fill="var(--text)" class="${cls}" x="${x}" y="${y}" ${extra}>${esc(value)}</text>`;
  const rect = (x, y, w, h, cls, extra = '') => `<rect x="${x}" y="${y}" width="${Math.max(0, w)}" height="${Math.max(0, h)}" class="${cls}" ${extra}/>`;
  const path = (points, cls = 'signal') => `<path class="${cls}" d="${points.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join(' ')}"/>`;
  const circle = (x, y, r, cls) => `<circle cx="${x}" cy="${y}" r="${r}" class="${cls}"/>`;
  const svg = (label, body) => `<svg class="demo-svg" viewBox="0 0 800 320" role="img" aria-label="${esc(label)}">${body}</svg>`;
  const wave = (left, right, center, amplitude, cycles, phase = 0, samples = 300) => Array.from({ length: samples + 1 }, (_, i) => [left + (right - left) * i / samples, center - amplitude * Math.sin(TAU * cycles * i / samples + phase)]);
  const output = (drawing, stats, caption) => ({ drawing, stats, caption });
  const num = (n, digits = 1) => Number(n).toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits });
  const cadenceTimeline = s => {
    const block = Number(s.block), hz = Number(s.hz), rate = 48000, hop = 512;
    let head = 0, pending = 0, generation = 1, source = 0;
    return Array.from({ length: 12 }, (_, index) => {
      const timeMs = (index + 1) * 1000 / hz;
      const nextHead = Math.floor((index + 1) * rate / (hz * block)) * block;
      const delta = nextHead - head;
      pending += delta;
      const retired = delta > 0 ? Math.floor(pending / hop) : 0;
      const fresh = retired > 0;
      if (fresh) { generation++; source = nextHead; pending %= hop; }
      head = nextHead;
      return { renderId: index + 1, timeMs, delta, head, source, generation, fresh, pending, retired };
    });
  };
  const cadence = s => {
    const block = Number(s.block), hz = Number(s.hz), selected = Number(s.frame);
    const cycles = cadenceTimeline(s), current = cycles[selected - 1];
    const x = ms => 160 + ms / (12000 / hz) * 600;
    let b = text(20, 27, '48 kHz · fixed blocks / exact app intervals', 'plot-note');
    b += text(20, 81, 'HAL writes') + text(20, 157, 'App drains') + text(20, 228, 'FFT settles');
    for (const y of [80, 150, 223]) b += line(160, y, 760, y);
    for (let callback = 1; callback <= Math.floor(12 * 48000 / (hz * block)); callback++) {
      const px = x(callback * block * 1000 / 48000);
      b += line(px, 63, px, 95, 'sample-stem') + circle(px, 80, 3, 'sample-dot');
    }
    for (const c of cycles) {
      const px = x(c.timeMs), active = c.renderId === selected;
      b += rect(px - 23, 119, 46, 135, active ? 'crop' : 'timing-cell');
      b += line(px, 150, px, 150 - Math.min(c.delta, 1024) / 1024 * 28, c.delta ? 'signal' : 'muted-edge');
      b += text(px, 179, c.delta, 'plot-label', 'text-anchor="middle"');
      b += rect(px - 19, 205, 38, 30, c.fresh ? 'node-active' : 'timing-held');
      b += text(px, 225, `${c.fresh ? 'F' : 'H'}${c.generation}`, 'slot-label', 'text-anchor="middle"');
      b += text(px, 272, `R${c.renderId}`, 'plot-label', 'text-anchor="middle"');
    }
    const firstX = x(cycles[0].timeMs), secondX = x(cycles[1].timeMs);
    b += line(firstX, 290, secondX, 290, 'dimension') + line(firstX, 285, firstX, 295, 'dimension') + line(secondX, 285, secondX, 295, 'dimension');
    b += text(160, 316, `${num(1000 / hz, 3)} ms / app cycle · F = Fresh, H = Held; number = generation`);
    b += text(535, 27, `${block} frames / callback · ${num(block / 48, 3)} ms`);
    const reason = current.fresh ? `Fresh G${current.generation}${current.retired > 1 ? `; ${current.retired} due hops coalesce` : ''}` : current.delta ? 'Held · hop not due' : 'Held · no new audio';
    return output(svg('Independent callback arrivals above app drains and spectrum generations', b), [['Selected drain', `R${selected} · ${current.delta} frames`], ['Spectrum lane', reason], ['Delivered / source head', `${num(current.head, 0)} / ${num(current.source, 0)} frames`]], `At R${selected}, the app drains ${current.delta} stereo frames. ${current.fresh ? 'One newest-window transform advances the lane generation.' : 'The render ID advances while the lane generation stays unchanged.'}`);
  };
  const spectrum = s => {
    const rate = 48000;
    const reassigned = s.mode === 'reassigned';
    const windowFrames = reassigned ? 1024 : 2048;
    const hop = reassigned ? 256 : 512;
    const spacing = rate / windowFrames;
    const frequency = Number(s.frequency);
    const bin = frequency / spacing;
    const nearest = Math.round(bin);
    const frameX = frame => 132 + frame * 610 / 2560;

    let b = text(40, 30, 'Two windows one hop apart at 48 kHz', 'plot-note');
    for (const [label, start, y] of [['Previous', 0, 52], ['Newest', hop, 95]]) {
      b += text(40, y + 20, label);
      b += rect(frameX(start), y, frameX(windowFrames) - frameX(0), 29, 'crop');
      b += text(frameX(start) + 10, y + 20, `[${start}, ${start + windowFrames}) frames`);
    }
    b += line(frameX(0), 141, frameX(hop), 141, 'dimension');
    for (const end of [0, hop]) b += line(frameX(end), 135, frameX(end), 147, 'dimension');
    b += text(frameX(hop) + 10, 146, `one hop = ${hop} frames`, 'plot-note');

    const first = Math.max(0, nearest - 2);
    const binX = k => 95 + (k - first) * 148;
    b += text(40, 189, 'Raw bin centers around the selected tone', 'plot-note');
    b += line(binX(first), 244, binX(first + 4), 244);
    for (let k = first; k <= first + 4; k++) {
      const px = binX(k);
      b += line(px, 238, px, 250, 'sample-stem') + circle(px, 244, 4, 'sample-dot');
      b += text(px, 269, `bin ${k}`, 'plot-label', 'text-anchor="middle"');
      b += text(px, 290, `${num(k * spacing, 2)} Hz`, 'plot-label', 'text-anchor="middle"');
    }
    const toneX = binX(bin);
    b += line(toneX, 214, toneX, 244, 'guide-line') + circle(toneX, 244, 4, 'grid-dot');
    b += text(toneX, 210, `${frequency} Hz`, 'plot-note', 'text-anchor="middle"');
    return output(svg('Two overlapping source windows and the tone position between nominal FFT bins', b),
      [['Window', `${windowFrames} frames`], ['Hop', `${hop} frames`], ['Raw bin spacing', `${spacing} Hz`]],
      `${frequency} Hz lands at bin ${num(bin, 2)}. The nearest center is bin ${nearest} at ${num(nearest * spacing, 2)} Hz. With these defaults a hop is due every ${num(1000 * hop / rate, 2)} ms.`);
  };
  const spectrogram = s => {
    const columns = Number(s.column);
    const slots = 24;
    const next = columns % slots;
    const newest = columns ? (columns - 1) % slots : null;
    let b = text(74, 28, 'Display order · oldest at left, newest at right', 'plot-note');
    b += text(22, 65, 'high') + text(24, 199, 'low');
    for (let c = 0; c < slots; c++) {
      const sequence = columns - slots + c + 1;
      const x = 74 + c * 28;
      if (sequence < 1) {
        b += rect(x, 47, 28, 156, 'timing-held');
        continue;
      }
      const ridge = 8 + 4 * Math.sin(sequence * 0.12);
      for (let r = 0; r < 24; r++) {
        const body = Math.exp(-(((r - ridge) / 0.95) ** 2)) * 0.9 + Math.exp(-(((r - ridge - 6) / 1.2) ** 2)) * 0.44;
        const attack = sequence % 13 < 2 ? 0.6 * (0.4 + r / 40) : 0;
        const energy = Math.min(1, s.layer === 'body' ? body : s.layer === 'attack' ? attack : body + Math.min(attack, 0.35));
        const strength = (energy * 100).toFixed(1);
        b += `<rect x="${x}" y="${47 + (23 - r) * 6.5}" width="28" height="6.6" fill="color-mix(in srgb, var(--inset), var(--accent) ${strength}%)"/>`;
      }
    }
    b += text(74, 230, 'Physical slots · 24 in this example', 'plot-note');
    for (let i = 0; i < slots; i++) {
      const style = i === newest ? 'slot-active' : i < columns ? 'slot' : 'timing-held';
      b += rect(74 + i * 28, 244, 25, 30, style);
      b += text(86.5 + i * 28, 265, i, 'slot-label', 'text-anchor="middle"');
    }
    const pointerX = 86.5 + next * 28;
    b += line(pointerX, 276, pointerX, 291, 'dimension') + circle(pointerX, 278, 3, 'sample-dot');
    b += text(pointerX, 312, 'next write', 'plot-note', 'text-anchor="middle"');
    const caption = columns === 0
      ? 'The ring is empty. The first column will go into slot 0.'
      : `The display shows column${columns === 1 ? '' : 's'} ${columns === 1 ? '1' : `${Math.max(1, columns - slots + 1)}–${columns}`}. Column ${columns} is in slot ${newest}. The next column goes into slot ${next}.`;
    return output(svg('Waterfall in time order above physical ring slots and the next write position', b),
      [['Applied columns', String(columns)], ['Newest slot', newest === null ? 'Empty' : String(newest)], ['Next write slot', String(next)]], caption);
  };
  const pitch = s => {
    const frequency = Number(s.frequency), phase = Number(s.phase), rate = Number(s.rate), N = 4096;
    const T = rate / frequency, z = N - phase * T, start = N - (phase + 1) * T, fits = start >= 0;
    const left = 62, right = 752, x = f => left + f / N * (right - left);
    const cropStart = fits ? start : 0, cropEnd = fits ? z : Math.min(T, N);
    let b = text(62, 28, 'raw rolling window · 4096 source frames') + line(left, 148, right, 148);
    b += rect(x(cropStart), 63, x(cropEnd) - x(cropStart), 170, fits ? 'crop' : 'crop-warning');
    b += path(wave(left, right, 148, 55, N / T, TAU * (phase - N / T)));
    for (const f of [0, 1024, 2048, 3072, 4096]) b += line(x(f), 236, x(f), 243) + text(x(f), 266, f, 'plot-label', 'text-anchor="middle"');
    if (z >= 0) b += line(x(z), 52, x(z), 234, 'guide-line') + text(Math.min(x(z) + 8, 650), 48, 'phase zero z', 'plot-note');
    b += line(x(cropStart), 290, x(cropEnd), 290, 'dimension') + line(x(cropStart), 284, x(cropStart), 296, 'dimension') + line(x(cropEnd), 284, x(cropEnd), 296, 'dimension');
    b += text((x(cropStart) + x(cropEnd)) / 2, 316, fits ? 'previous full period' : 'window-start prefix · not phase aligned', 'plot-note', 'text-anchor="middle"');
    return output(svg('A period crop inside the raw rolling waveform', b), [['Period T', `${num(T, 0)} frames`], ['Window length', `${num(N / T, 2)} periods`], ['Baseline route', fits ? 'Previous cycle' : 'Prefix fallback']], fits ? `The previous cycle fits between source frames ${num(start, 0)} and ${num(z, 0)} (rounded).` : `The previous cycle would start ${num(-start, 0)} frames before the window. The baseline uses the prefix [0, ${Math.round(cropEnd)}) instead.`);
  };
  const coherence = s => {
    const angle = Number(s.phase) * Math.PI / 180, gain = Number(s.gain);
    const M = Math.sqrt(1 + gain * gain + 2 * gain * Math.cos(angle)) / 2;
    const S = Math.sqrt(1 + gain * gain - 2 * gain * Math.cos(angle)) / 2;
    const correlation = gain > 0.00001 ? Math.cos(angle) : null;
    const cancellation = correlation === null ? null : 200 * gain * (1 - correlation) / (1 + gain) ** 2;
    let b = '';
    for (const [i, label, amplitude, offset, cls] of [[0, 'L', 1, 0, 'signal'], [1, 'R', gain, -angle, 'signal-alt']]) {
      const center = 69 + i * 90;
      b += text(26, center + 5, label, 'plot-note') + line(62, center, 495, center) + path(wave(62, 495, center, amplitude * 30, 2, offset), cls);
    }
    b += text(62, 222, 'M = (L + R)/2 · mono result', 'plot-note') + path(Array.from({ length: 301 }, (_, i) => [62 + i * 433 / 300, 270 - (Math.sin(TAU * i / 150) + gain * Math.sin(TAU * i / 150 - angle)) / 2 * 30]));
    b += text(550, 34, 'relative amplitude') + line(570, 272, 752, 272);
    b += rect(580, 272 - M * 185, 56, M * 185, 'bar-primary') + rect(680, 272 - S * 185, 56, S * 185, 'bar-secondary');
    b += text(608, 300, `Mid ${num(M, 2)}`, 'plot-label', 'text-anchor="middle"') + text(708, 300, `Side ${num(S, 2)}`, 'plot-label', 'text-anchor="middle"');
    return output(svg('Left and right tones combine into Mid and Side', b), [
      ['Correlation r', correlation === null ? 'Unavailable' : num(correlation, 2)],
      ['Mono compatibility', correlation === null ? 'Unavailable' : `${num(50 * (correlation + 1), 0)} %`],
      ['Cancellation risk', cancellation === null ? 'Unavailable' : `${num(cancellation, 1)} %`]
    ], gain === 0 ? 'With R silent, Mid and Side have equal amplitude. Both two-channel readouts are unavailable.' : `Mid retains ${num(M, 2)} of the left-channel amplitude. The stereo sum loses ${num(cancellation, 1)}% of the power it would have if the two tones were aligned.`);
  };
  const truePeak = s => {
    const M = Number(s.quality), phase = Number(s.phase) * Math.PI / 180;
    const value = t => Math.sin(TAU * 0.25 * t + phase), x = t => 65 + t * 82;
    const points = Array.from({ length: 501 }, (_, i) => [x(i * 8 / 500), 158 - value(i * 8 / 500) * 90]);
    let b = line(65, 158, 721, 158) + text(65, 28, 'analytic sine · grid-density illustration');
    for (const v of [-1, 1]) b += line(65, 158 - v * 90, 721, 158 - v * 90) + text(20, 163 - v * 90, `${v > 0 ? '+' : '−'}1`);
    b += path(points, 'reconstruction');
    let sp = 0, tp = 0;
    for (let n = 0; n <= 8; n++) {
      const y = value(n); sp = Math.max(sp, Math.abs(y));
      b += line(x(n), 158, x(n), 158 - y * 90, 'sample-stem') + circle(x(n), 158 - y * 90, 5, 'sample-dot');
      b += text(x(n), 282, n, 'plot-label', 'text-anchor="middle"');
    }
    for (let p = 0; p <= 8 * M; p++) {
      tp = Math.max(tp, Math.abs(value(p / M)));
      if (p % M !== 0) b += circle(x(p / M), 158 - value(p / M) * 90, M === 16 ? 2 : 3, 'grid-dot');
    }
    b += circle(70, 309, 5, 'sample-dot') + text(83, 314, 'captured PCM', 'plot-note');
    b += circle(245, 309, 3, 'grid-dot') + text(257, 314, 'fractional grid point', 'plot-note');
    return output(svg('Captured sample positions and a denser reconstruction grid', b), [['Source sample peak', `${num(20 * Math.log10(sp), 2)} dBFS`], ['Analytic grid peak', `${num(20 * Math.log10(tp), 2)} dB`], ['Production FIR work', `${2 * 29 * (M - 1)} multiplies/frame`]], `The captured samples reach ${num(sp, 3)} of full scale. At X${M} the largest value sampled on this grid is ${num(tp, 3)}. The work count is for the production FIR.`);
  };
  const gpu = s => {
    const columns = Number(s.columns), gpuRoute = s.route === 'gpu';
    const bytesPerColumn = 10 * 4;
    const capBytes = 8192 * bytesPerColumn;
    const uploadBytes = gpuRoute ? columns * bytesPerColumn : 0;
    const gpuEdge = gpuRoute ? 'flow-edge' : 'muted-edge';
    const cpuEdge = gpuRoute ? 'muted-edge' : 'flow-edge';
    const nodes = [
      [25, 58, 'Rust spans', 'physical columns', false],
      [297, 58, 'Callback prepare', 'copy from mapped slot', false],
      [569, 58, 'Callback paint', 'WGSL lane quad', gpuRoute],
      [25, 181, 'CPU coverage mesh', 'egui vertices + indices', !gpuRoute],
      [569, 181, 'Shared render pass', 'submit → present', false]
    ];
    let b = text(25, 31, 'App prepares the lane', 'plot-note') + text(297, 31, 'egui-wgpu encodes and submits the frame', 'plot-note');
    b += line(231, 91, 297, 91, gpuEdge) + text(240, 82, 'packs');
    b += line(503, 91, 569, 91, gpuEdge) + text(515, 82, 'binds');
    b += line(672, 124, 672, 181, gpuEdge) + text(685, 154, 'draws');
    b += line(128, 124, 128, 181, cpuEdge) + text(141, 154, 'builds mesh');
    b += line(231, 214, 569, 214, cpuEdge) + text(313, 205, 'stages mesh buffers');
    for (const [x, y, label, sub, active] of nodes) {
      b += rect(x, y, 206, 66, active ? 'node-active' : 'node');
      b += text(x + 12, y + 26, label, 'plot-note') + text(x + 12, y + 50, sub);
    }
    b += text(25, 275, 'Packed waveform data staged per lane', 'plot-note');
    b += rect(25, 286, 470, 18, 'budget-track') + rect(25, 286, uploadBytes / capBytes * 470, 18, 'bar-primary');
    b += text(512, 300, `${num(uploadBytes, 0)} B / ${num(capBytes, 0)} B cap`);
    const caption = gpuRoute
      ? 'Prepare encodes the texture and draw-uniform copies. Paint draws one WGSL quad in egui-wgpu’s render pass.'
      : s.route === 'pressure'
        ? 'All upload slots are busy, so the CPU coverage mesh goes through egui’s normal buffers.'
        : 'The waveform pipeline is unavailable, so the CPU coverage mesh goes through egui’s normal buffers.';
    return output(svg('Waveform upload and CPU fallback converge in the egui-wgpu render pass', b), [
      ['Per packed column', `${bytesPerColumn} B`],
      ['Waveform upload', `${num(uploadBytes, 0)} B`],
      ['Draw outcome', gpuRoute ? 'WGSL quad' : 'CPU coverage mesh']
    ], caption);
  };
  const optimizations = s => {
    const frame = Number(s.frame), retained = s.retained === 'retained';
    const used = frame % 3, busy = retained ? Math.min(frame, 3) : frame > 0 ? 1 : 0, exhausted = retained && frame >= 3;
    let b = text(35, 30, 'producer-owned rotating pool') + text(545, 30, 'consumer / egui');
    for (let i = 0; i < 3; i++) {
      const held = retained ? i < busy : frame > 0 && i === (frame - 1) % 3;
      b += rect(35, 57 + i * 68, 285, 54, held ? 'node-held' : 'node');
      b += text(50, 82 + i * 68, `slot ${String.fromCharCode(65 + i)}`, 'plot-note') + text(145, 82 + i * 68, held ? 'retained · refs ≥ 2' : 'free · refs = 1');
      if (!exhausted && i === used) b += text(50, 103 + i * 68, held ? 'skip: still shared' : 'next candidate', 'plot-label');
    }
    const y = 84 + used * 68;
    b += `<path d="M320 ${y}H415V110H535" class="${exhausted ? 'muted-edge' : 'flow-edge'}"/>` + text(355, 77, 'hands off');
    b += rect(535, 70, 225, 80, 'node-held') + text(550, 101, retained ? `${busy} pool images retained` : frame ? 'previous image retained' : 'no pool image held', 'plot-note') + text(550, 130, 'immutable while shared');
    b += `<path d="M535 174H415V242H320" class="${retained ? 'muted-edge' : 'flow-edge'}"/>` + text(405, 270, retained ? 'release withheld' : 'releases previous reference');
    b += text(35, 309, exhausted ? 'Pool exhausted → allocate independent fallback storage' : 'Write only a free slot; never overwrite a consumer-held image', 'plot-note');
    return output(svg('Rotating image pool with retained and reusable slots', b), [['Pool slots', '3 illustrative'], ['Retained slots', String(busy)], ['At this step', exhausted ? 'Fallback allocation' : 'Seek unique slot']], exhausted ? 'Every pool image is retained. The general catalog pool allocates a separate fallback instead of corrupting shared data.' : 'Only a slot with one owner is safe to mutate. Consumer release makes that storage reusable.');
  };
  const performance = s => {
    const inclusive = s.scope === 'inclusive', cold = s.tier === 'cold';
    const own = cold ? 4 : 2, transform = cold ? 7 : 4, convert = cold ? 3 : 2, total = own + transform + convert;
    let b = text(35, 29, 'invented single-thread timings · milliseconds');
    const x = n => 210 + n * 35;
    for (let n = 0; n <= 14; n += 2) b += line(x(n), 43, x(n), 260) + text(x(n), 287, n, 'plot-label', 'text-anchor="middle"');
    const rows = inclusive ? [['S1 parent', 0, total, 'bar-primary'], ['transform child', own, transform, 'bar-secondary'], ['conversion child', own + transform, convert, 'bar-secondary']] : [['parent own', 0, own, 'bar-primary'], ['transform', own, transform, 'bar-secondary'], ['conversion', own + transform, convert, 'bar-secondary']];
    for (let i = 0; i < rows.length; i++) {
      const [label, start, duration, cls] = rows[i], y = 65 + i * 65;
      b += text(35, y + 23, label, 'plot-note') + rect(x(start), y, duration * 35, 36, cls) + text(x(start) + 9, y + 24, `${duration} ms`, 'bar-label');
    }
    b += text(35, 317, inclusive ? `Adding rows gives ${total + transform + convert} ms, but elapsed time is ${total} ms.` : `Disjoint work sums to the ${total} ms elapsed envelope.`, 'plot-note');
    return output(svg('Inclusive parent span compared with exclusive disjoint attribution', b), [['Elapsed envelope', `${total} ms`], ['Sum of displayed rows', `${inclusive ? total + transform + convert : total} ms`], ['Scenario tier', cold ? 'Cold · 0 warm-up' : 'Warm · 16 warm-up']], inclusive ? 'The parent contains its children. Their sum double-counts part of the same elapsed interval.' : 'Exclusive parent work and its child stages partition this illustrative single-thread envelope.');
  };
  const implementations = { 'audio-render-cadence': cadence, spectrum, spectrogram, 'pitch-sync': pitch, 'low-end-coherence': coherence, 'true-peak': truePeak, 'gpu-rendering': gpu, optimizations, performance };
  globalThis.AtlasModels = { render: (topic, settings) => implementations[topic](settings), escape: esc, cadenceTimeline };
}());
