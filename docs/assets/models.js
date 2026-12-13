(function () {
  'use strict';
  const TAU = Math.PI * 2;
  const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const line = (x1, y1, x2, y2, cls = 'axis') => `<line class="${cls}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`;
  const text = (x, y, value, cls = 'plot-label', extra = '') => `<text fill="var(--text)" class="${cls}" x="${x}" y="${y}" ${extra}>${esc(value)}</text>`;
  const rect = (x, y, w, h, cls, extra = '') => `<rect x="${x}" y="${y}" width="${Math.max(0, w)}" height="${Math.max(0, h)}" class="${cls}" ${extra}/>`;
  const path = (points, cls = 'signal') => `<path class="${cls}" d="${points.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join(' ')}"/>`;
  const circle = (x, y, r, cls) => `<circle cx="${x}" cy="${y}" r="${r}" class="${cls}"/>`;
  const svg = (label, body, height = 320) => `<svg class="demo-svg" viewBox="0 0 800 ${height}" role="img" aria-label="${esc(label)}">${body}</svg>`;
  const wrap = value => ((value % 1) + 1) % 1;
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
    let b = text(20, 27, '48 kHz · 1 dot = 1 CoreAudio buffer', 'plot-note');
    b += text(20, 81, 'Callbacks') + text(20, 157, 'App drains') + text(20, 228, 'FFT settles');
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
    b += text(760, 27, `${num(block, 0)}-frame buffer every ${num(block / 48, 3)} ms`, 'plot-label', 'text-anchor="end"');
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
    const written = Number(s.column), W = 16;
    const next = written % W, newest = written ? (written - 1) % W : null;
    const energy = (seq, r) => {
      const ridge = 4.5 + 3 * Math.sin(seq * 0.15);
      const body = Math.exp(-(((r - ridge) / 0.8) ** 2)) * 0.9 + Math.exp(-(((r - ridge - 5) / 1) ** 2)) * 0.45;
      const attack = seq % 11 === 0 ? 0.35 * (0.5 + r / 30) : 0;
      return Math.min(1, body + attack);
    };
    const heat = (seq, x, y, w, h) => {
      if (seq < 1) return rect(x, y, w, h, 'timing-held');
      let cells = '';
      for (let r = 0; r < 16; r++) cells += `<rect x="${x}" y="${(y + (15 - r) * h / 16).toFixed(2)}" width="${w}" height="${(h / 16 + 0.1).toFixed(2)}" fill="color-mix(in srgb, var(--inset), var(--accent) ${(energy(seq, r) * 100).toFixed(1)}%)"/>`;
      return cells;
    };
    const lastWritten = slot => written >= slot + 1 ? slot + 1 + W * Math.floor((written - slot - 1) / W) : 0;
    const screenX = d => 80 + d * 40, cellX = t => 80 + t * 20;
    let b = text(80, 24, 'Screen · oldest at left, newest at right', 'plot-note');
    b += text(720, 24, 'white outline = newest column', 'plot-label', 'text-anchor="end"');
    b += text(36, 48, 'high') + text(44, 146, 'low');
    for (let d = 0; d < W; d++) b += heat(written - W + d + 1, screenX(d), 36, 40, 112);
    if (written) b += rect(screenX(W - 1), 36, 40, 112, 'newest-frame');
    b += line(80, 150, cellX(next), 186, 'projection') + line(720, 150, cellX(next + W), 186, 'projection');
    for (let t = 0; t < 2 * W; t++) {
      const slot = t % W;
      b += heat(lastWritten(slot), cellX(t), 192, 20, 40);
      if (slot === newest) b += rect(cellX(t), 192, 20, 40, 'newest-frame');
      b += text(cellX(t) + 10, 252, slot, 'slot-label', 'text-anchor="middle"');
    }
    b += line(400, 184, 400, 240, 'copy-seam');
    b += rect(cellX(next) - 2, 188, W * 20 + 4, 48, 'window-frame');
    b += text(240, 274, 'texture copy 1 · slots 0–15', 'plot-label', 'text-anchor="middle"') + text(560, 274, 'copy 2 · the same slots', 'plot-label', 'text-anchor="middle"');
    const a = cellX(next), z = cellX(next + W);
    b += line(a, 292, z, 292, 'dimension') + line(a, 286, a, 298, 'dimension') + line(z, 286, z, 298, 'dimension');
    b += text((a + z) / 2, 314, 'the screen reads these 16 slots, oldest first', 'plot-note', 'text-anchor="middle"');
    const caption = written === 0
      ? 'Nothing is written yet. The window starts at slot 0, where the first column will go.'
      : written < W
        ? `${written === 1 ? 'Column 1 fills slot 0' : `Columns 1–${written} fill slots 0–${written - 1}`}, in both copies. The window starts at slot ${next}, so the unwritten slots show as empty history on the left.`
        : `Column ${written} overwrote slot ${newest}, the oldest column, in both copies. The window now starts at slot ${next} and reads across the copy seam in one piece. No other stored column moved.`;
    return output(svg('Waterfall on screen above a texture holding the ring twice, with the visible window starting at the oldest slot', b),
      [['Columns written', String(written)], ['Newest column', newest === null ? 'None yet' : `Slot ${newest}`], ['Next write · window start', `Slot ${next}`]], caption);
  };
  const pitch = s => {
    const frequency = Number(s.frequency), phase = Number(s.phase), rate = Number(s.rate ?? 48000), synced = (s.mode ?? 'sync') === 'sync', N = 4096;
    const T = rate / frequency, perRepaint = rate / 120, step = perRepaint / T;
    const crop = p => {
      if (!synced) return { start: 0, end: N, kind: 'window' };
      const start = N - (p + 1) * T;
      return start >= 0 ? { start, end: start + T, kind: 'previous' } : { start: 0, end: Math.min(T, N), kind: 'prefix', missing: -start };
    };
    const view = p => {
      const c = crop(p);
      return { ...c, startPhase: c.kind === 'previous' ? 0 : wrap(p - N / T), cycles: (c.end - c.start) / T };
    };
    const left = 62, right = 752, x = f => left + f / N * (right - left);
    const current = view(phase);
    let b = text(left, 20, 'Raw rolling window · 4,096 frames · ● = rising zero', 'plot-note');
    b += text(right, 20, `+${num(perRepaint, 0)} new frames per repaint`, 'plot-label', 'text-anchor="end"');
    b += rect(x(N - perRepaint), 32, x(N) - x(N - perRepaint), 100, 'fresh-band');
    b += rect(x(current.start), 32, x(current.end) - x(current.start), 100, current.kind === 'previous' ? 'crop' : 'crop-warning');
    b += line(left, 82, right, 82) + path(wave(left, right, 82, 38, N / T, TAU * (phase - N / T)));
    for (let k = 0; N - (phase + k) * T >= 0; k++) {
      const zx = x(N - (phase + k) * T);
      b += circle(zx, 82, 4.5, 'zero-dot');
    }
    for (const f of [0, 1024, 2048, 3072, 4096]) b += line(x(f), 132, x(f), 138) + text(x(f), 153, num(f, 0), 'plot-label', 'text-anchor="middle"');
    const a = x(current.start), z = x(current.end);
    const label = { previous: 'crop · the last full cycle', prefix: 'crop · window-start prefix, not aligned', window: 'crop · the whole window' }[current.kind];
    const half = label.length * 3.7, center = Math.min(Math.max((a + z) / 2, left + half), right - half);
    b += line(a, 166, z, 166, 'dimension') + line(a, 160, a, 172, 'dimension') + line(z, 160, z, 172, 'dimension');
    b += text(center, 188, label, 'plot-note', 'text-anchor="middle"');
    b += text(left, 214, 'Oscilloscope screen · the crop stretched to full width', 'plot-note');
    b += text(right, 214, 'faint = previous 4 repaints', 'plot-label', 'text-anchor="end"');
    b += rect(left, 224, right - left, 96, 'screen') + line(left, 272, right, 272);
    const trace = v => Array.from({ length: 241 }, (_, i) => [left + (right - left) * i / 240, 272 - 38 * Math.sin(TAU * (v.startPhase + v.cycles * i / 240))]);
    const earlier = [4, 3, 2, 1].map(k => view(wrap(phase - k * step)));
    for (const v of earlier) b += path(trace(v), 'ghost');
    b += path(trace(current));
    const gap = v => { const d = Math.abs(v.startPhase - current.startPhase); return Math.min(d, 1 - d); };
    const stable = earlier.every(v => v.kind === current.kind && Math.abs(v.cycles - current.cycles) < 1e-6 && gap(v) < 1e-6);
    b += text(right - 10, 242, stable ? '■ stable' : '▲ moving', stable ? 'state-ok' : 'state-risk', 'text-anchor="end"');
    const route = { previous: 'Previous cycle · aligned', prefix: 'Window-start prefix', window: 'Whole window · no sync' }[current.kind];
    const caption = current.kind === 'previous'
      ? `The crop ends on the latest rising zero, so the screen always begins a cycle at phase 0. ${stable ? 'The four earlier repaints sit exactly under this one.' : 'An earlier repaint fell back to the window edge, so the shape just jumped.'}`
      : current.kind === 'prefix'
        ? `At ${frequency} Hz the full cycle before the latest rising zero would start ${num(current.missing, 0)} frames before the window. The crop falls back to the oldest ${num(Math.min(T, N), 0)} frames, which begin at a new phase on every repaint.`
        : `Without a pitch phase the whole window is drawn. Each repaint shifts it by ${num(perRepaint, 0)} frames, so the waveform slides across the screen.`;
    return output(svg('A crop of the raw rolling window stretched onto the oscilloscope screen, with the previous repaints overlaid', b, 330),
      [['Cycle length', `${num(T, 0)} frames`], ['Window holds', `${num(N / T, 2)} cycles`], ['Crop route', route]], caption);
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
    const columns = Number(s.columns), route = s.route, gpuRoute = route === 'gpu';
    const shaderReady = route !== 'unavailable', slotFree = route === 'gpu';
    const bytesPerColumn = 40, capBytes = 8192 * bytesPerColumn;
    const uploadBytes = gpuRoute ? columns * bytesPerColumn : 0, meshVertices = (columns + 2) * 22;
    const edge = (on, d) => `<path d="${d}" class="${on ? 'flow-edge' : 'muted-edge'}"/>`;
    const node = (x, y, w, label, sub, state) => rect(x, y, w, 60, state === 'key' ? 'node-active' : state === 'off' ? 'node-off' : 'node')
      + text(x + 12, y + 25, label, state === 'off' ? 'plot-note off-text' : 'plot-note') + text(x + 12, y + 48, sub, state === 'off' ? 'plot-label off-text' : 'plot-label');
    const gate = (cx, question, reached, pass) => `<path d="M${cx} 62L${cx + 24} 86L${cx} 110L${cx - 24} 86Z" class="${!reached ? 'gate gate-off' : pass ? 'gate' : 'gate gate-fail'}"/>`
      + text(cx, 91, !reached ? '–' : pass ? '✓' : '✕', !reached ? 'plot-label off-text' : pass ? 'state-ok' : 'state-risk', 'text-anchor="middle"')
      + text(cx, 50, question, reached ? 'plot-label' : 'plot-label off-text', 'text-anchor="middle"');
    let b = text(20, 22, 'One waveform lane in one UI frame', 'plot-note');
    b += edge(true, 'M170 86H208');
    b += edge(shaderReady, 'M256 86H348') + text(302, 78, 'yes', 'plot-label', 'text-anchor="middle"');
    b += edge(gpuRoute, 'M396 86H450') + text(423, 78, 'yes', 'plot-label', 'text-anchor="middle"');
    b += edge(gpuRoute, 'M610 86H630') + edge(gpuRoute, 'M705 116V236') + text(715, 180, 'draws');
    b += edge(!shaderReady, 'M232 110V236') + text(242, 176, 'no');
    b += edge(shaderReady && !slotFree, 'M372 110V236') + text(382, 176, 'no');
    b += edge(!gpuRoute, 'M450 266H630') + text(540, 257, 'egui buffers', 'plot-label', 'text-anchor="middle"');
    if (!shaderReady) b += text(302, 96, '✕', 'state-risk', 'text-anchor="middle"');
    else if (!slotFree) b += text(423, 96, '✕', 'state-risk', 'text-anchor="middle"');
    b += node(20, 56, 150, 'Rust spans', '≤ 3 per column', 'on');
    b += gate(232, 'shader ready?', true, shaderReady) + gate(372, 'upload slot free?', shaderReady, slotFree);
    b += node(450, 56, 160, 'Pack + prepare', '40 B × columns', gpuRoute ? 'on' : 'off');
    b += node(630, 56, 150, 'Paint', '1 WGSL quad', gpuRoute ? 'key' : 'off');
    b += node(200, 236, 250, 'CPU coverage mesh', 'egui vertices + indices', gpuRoute ? 'off' : 'key');
    b += node(630, 236, 150, 'Render pass', 'submit → present', 'on');
    const slots = route === 'gpu' ? [['pack', 'slot-active'], ['remap', 'timing-held'], ['free', 'slot']]
      : route === 'pressure' ? [['busy', 'timing-held'], ['busy', 'timing-held'], ['busy', 'timing-held']]
        : [['none', 'node-off'], ['none', 'node-off'], ['none', 'node-off']];
    slots.forEach(([state, cls], i) => { b += rect(450 + i * 55, 134, 50, 28, cls) + text(475 + i * 55, 153, state, cls === 'node-off' ? 'slot-label off-text' : 'slot-label', 'text-anchor="middle"'); });
    b += text(450, 182, 'upload slots · 3 per lane');
    b += text(20, 318, 'packed upload') + rect(150, 306, 330, 16, 'budget-track') + rect(150, 306, uploadBytes / capBytes * 330, 16, 'bar-primary');
    b += text(495, 319, `${num(uploadBytes, 0)} B of ${num(capBytes, 0)} B cap`);
    const caption = gpuRoute
      ? `Both checks pass. Rust packs ${num(columns, 0)} columns × 40 B = ${num(uploadBytes, 0)} B into a free slot, prepare copies it to the lane texture, and paint draws one quad. The fragment shader computes each pixel’s coverage.`
      : route === 'pressure'
        ? 'The shader exists, but all three upload slots still wait for earlier GPU copies to finish and remap. The lane skips the upload and the CPU builds the coverage mesh. Both routes end in the same render pass.'
        : 'The WGSL pipeline was rejected at startup, so no upload slots exist. Every frame the CPU builds the coverage mesh and egui draws it.';
    return output(svg('Two checks route a waveform lane to a WGSL quad or a CPU coverage mesh; both reach one render pass', b, 330), [
      ['Route this frame', gpuRoute ? 'GPU · WGSL quad' : 'CPU · egui mesh'],
      ['Upload', `${num(uploadBytes, 0)} B`],
      ['Geometry the CPU builds', gpuRoute ? '1 quad · 4 vertices' : `Up to ${num(meshVertices, 0)} vertices`]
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
  const labMeasure = s => {
    const nested = s.scope !== 'disjoint';
    const x = ms => 190 + ms * 52;
    let b = text(20, 22, 'Illustrative frame · 6 ms downsample, then a 3 ms upload', 'plot-note');
    b += line(x(0), 196, x(10), 196);
    for (let ms = 0; ms <= 10; ms += 2) b += line(x(ms), 196, x(ms), 202) + text(x(ms), 218, `${ms} ms`, 'plot-label', 'text-anchor="middle"');
    b += line(x(9), 34, x(9), 190, 'guide-line');
    const bar = (y, from, to, label, cls) => rect(x(from), y, x(to) - x(from), 30, cls) + text(x(from) + 9, y + 20, label, 'bar-label');
    b += text(20, 59, 'code that ran', 'plot-note') + bar(40, 0, 6, 'downsample', 'bar-secondary') + bar(40, 6, 9, 'upload', 'bar-secondary');
    b += text(20, 115, nested ? 'G4 scope' : 'G4.0 scope', 'plot-note') + bar(96, 0, nested ? 9 : 6, nested ? 'G4 · 9 ms' : 'G4.0 · 6 ms', 'bar-primary');
    if (nested) b += rect(x(6), 96, x(9) - x(6), 30, 'overlap') + text(x(9) + 10, 116, 'counted twice', 'state-risk');
    b += text(20, 171, 'G5.1 scope', 'plot-note') + bar(152, 6, 9, 'G5.1 · 3 ms', 'bar-primary');
    b += text(x(9) + 8, 46, 'frame ends · 9 ms', 'plot-label');
    return output(svg('Stage scopes over one frame; a nested upload scope counts the same time twice', b, 230), [
      ['Wall time', '9 ms'], ['Stage times added', nested ? '12 ms' : '9 ms'], ['Shares added', nested ? '133 %' : '100 %']
    ], nested
      ? 'The upload scope opens inside G4, so its 3 ms count in both stages. The shares add up to 133% of the frame, and G4 looks larger than it is.'
      : 'Each scope wraps one code region. The stages add up to the 9 ms wall time, so each share is a true fraction of the frame.');
  };
  const labHot = s => {
    const [w, h] = String(s.viewport).split('x').map(Number), pixels = w * h, hoisted = s.placement === 'hoisted';
    const perPixel = hoisted ? 1 : 5, ops = perPixel * pixels;
    let b = rect(20, 30, 320, 120, 'node') + text(34, 56, 'Once per geometry change', 'plot-note') + text(34, 80, `rebuild ranges · ${num(w + h, 0)} of them`);
    b += text(34, 120, hoisted ? 'flag = (x1 − x0 == 1)' : '(no flags cached)', hoisted ? 'plot-label' : 'plot-label off-text');
    b += rect(440, 30, 340, 120, hoisted ? 'node' : 'node-active') + text(454, 56, `Every frame × ${num(pixels, 0)} pixels`, 'plot-note') + text(454, 80, 'fill_row inner loop');
    b += text(454, 120, hoisted ? 'if single_col && single_row' : 'if (x1−x0)==1 && (y1−y0)==1');
    b += `<path d="M440 112H340" class="${hoisted ? 'flow-edge' : 'muted-edge'}"/>` + text(390, 104, 'hoist', 'plot-label', 'text-anchor="middle"');
    b += text(20, 186, 'check operations per frame', 'plot-note');
    b += rect(250, 172, 480, 20, 'budget-track') + rect(250, 172, perPixel / 5 * 480, 20, 'bar-primary');
    b += text(250, 214, `${num(ops, 0)} ops · ${hoisted ? '1 AND' : '2 subtractions + 2 compares + 1 AND'} per pixel`);
    return output(svg('A per-pixel range check moved out of the loop into a per-geometry flag', b, 230), [
      ['Pixels per frame', num(pixels, 0)],
      ['Check operations per frame', num(ops, 0)],
      ['Saved per frame', hoisted ? num(4 * pixels, 0) : '0']
    ], hoisted
      ? `The flags are built once for ${num(w + h, 0)} ranges when the geometry changes. Each pixel only ANDs two booleans, which removes ${num(4 * pixels, 0)} operations per frame.`
      : `Every pixel of every frame recomputes two widths and compares them: 5 operations × ${num(pixels, 0)} pixels. The answer only changes when the geometry does.`);
  };
  const labSimd = s => {
    const rows = Number(s.rows), gated = rows < 4;
    const vector = gated ? 0 : Math.floor(rows / 4), tail = gated ? rows : rows % 4;
    let b = text(20, 22, `${rows} source rows reduced to one pixel's max and sum`, 'plot-note');
    for (let i = 0; i < rows; i++) b += rect(40 + i * 30, 50, 28, 34, i < vector * 4 ? 'slot-active' : 'slot');
    for (let c = 0; c < vector; c++) b += rect(38 + c * 120, 44, 118, 46, 'lane-group') + text(98 + c * 120, 108, `f32x4 #${c + 1}`, 'plot-label', 'text-anchor="middle"');
    if (tail) b += text(40 + vector * 120 + tail * 15, 108, 'scalar', 'plot-label', 'text-anchor="middle"');
    if (gated) {
      b += text(20, 150, 'Under 4 rows, SIMD setup costs more than it saves.', 'plot-note') + text(20, 176, 'The whole strip takes the scalar path.');
    } else {
      b += text(20, 140, 'after the loop: one fixed pairwise merge', 'plot-note');
      for (let i = 0; i < 4; i++) b += rect(40 + i * 62, 152, 54, 24, 'node') + text(67 + i * 62, 169, `lane ${i}`, 'slot-label', 'text-anchor="middle"');
      b += `<path d="M67 176V188H129V176M191 176V188H253V176M98 188V200H222V188M160 200V210" class="dimension" fill="none"/>`;
      b += text(160, 226, '(l0 + l1) + (l2 + l3)', 'plot-label', 'text-anchor="middle"');
    }
    const steps = vector + tail;
    b += text(430, 150, 'loop steps', 'plot-note');
    b += text(430, 182, 'scalar') + rect(540, 168, rows / 24 * 210, 18, 'bar-secondary') + text(548 + rows / 24 * 210, 182, String(rows));
    b += text(430, 212, gated ? 'gated' : 'SIMD') + rect(540, 198, steps / 24 * 210, 18, 'bar-primary') + text(548 + steps / 24 * 210, 212, String(steps));
    return output(svg('Rows grouped into four-lane SIMD steps with a scalar tail and a pairwise merge', b, 240), [
      ['f32x4 steps', String(vector)], ['Scalar steps', String(tail)], ['Path', gated ? 'Scalar · under the 4-row gate' : `${steps} steps, not ${rows}`]
    ], gated
      ? `${rows} row${rows === 1 ? '' : 's'} fall under SIMD_MIN_ROWS = 4, so the scalar loop runs. Both paths share one regression test.`
      : `${vector} vector step${vector === 1 ? '' : 's'} cover ${vector * 4} rows; ${tail ? `${tail} leftover row${tail === 1 ? '' : 's'} run scalar` : 'no rows are left over'}. The four lanes merge in a fixed pairwise order.`);
  };
  const labParallel = s => {
    const pixels = Number(s.pixels), threshold = 32768, nsPerPixel = 2, wakeUs = 3;
    const serial = pixels * nsPerPixel / 1000, parallel = wakeUs + serial / 4, cpu = 4 * wakeUs + serial;
    const chosen = pixels >= threshold, scale = 500 / Math.max(serial, parallel), x0 = 160;
    let b = text(20, 22, 'Invented costs · 2 ns per pixel, 3 µs to wake one worker', 'plot-note');
    b += text(20, 59, 'calling thread', 'plot-note') + rect(x0, 44, Math.max(2, serial * scale), 22, chosen ? 'bar-ghost' : 'bar-primary') + text(x0 + serial * scale + 8, 60, `${num(serial, 1)} µs`);
    for (let w = 0; w < 4; w++) {
      const y = 92 + w * 30;
      b += text(20, y + 16, `worker ${w + 1}`, 'plot-note');
      b += rect(x0, y, Math.max(2, wakeUs * scale), 22, chosen ? 'bar-dispatch' : 'bar-ghost');
      b += rect(x0 + wakeUs * scale, y, Math.max(2, serial / 4 * scale), 22, chosen ? 'bar-primary' : 'bar-ghost');
      if (w === 0) b += text(x0 + parallel * scale + 8, y + 16, `${num(parallel, 1)} µs`);
    }
    b += rect(x0, 220, 14, 12, 'bar-dispatch') + text(x0 + 20, 231, 'wake-up') + rect(x0 + 110, 220, 14, 12, 'bar-ghost') + text(x0 + 130, 231, 'path not taken');
    b += text(780, 231, chosen ? `${num(pixels, 0)} ≥ 32,768 px → parallel` : `${num(pixels, 0)} < 32,768 px → serial`, 'plot-note', 'text-anchor="end"');
    const caption = chosen
      ? `Each worker fills about a quarter of the rows. Elapsed time drops from ${num(serial, 1)} to ${num(parallel, 1)} µs; CPU time rises to ${num(cpu, 1)} µs with the wake-ups.`
      : parallel < serial
        ? `Four workers would finish in ${num(parallel, 1)} instead of ${num(serial, 1)} µs, but would spend ${num(cpu, 1)} µs of CPU time. The conservative gate keeps this strip serial.`
        : `Waking the workers costs more than the whole strip: ${num(parallel, 1)} µs parallel against ${num(serial, 1)} µs serial.`;
    return output(svg('Serial strip on the calling thread compared with four parallel workers and their wake-up cost', b, 240), [
      ['Gate decision', chosen ? 'Parallel · 4 workers' : 'Serial · calling thread'],
      ['Elapsed', `${num(chosen ? parallel : serial, 1)} µs`],
      ['CPU time', `${num(chosen ? cpu : serial, 1)} µs`]
    ], caption);
  };
  const labAlloc = s => {
    const reserve = s.policy === 'reserve';
    const batches = [400, 400, 400, 1200, 400, 400, 2800, 400, 400, 8192, 400, 400];
    let capacity = reserve ? 8192 : 512;
    const grows = [];
    const caps = batches.map((need, i) => { if (need > capacity) { capacity = Math.max(capacity * 2, need); grows.push(i); } return capacity; });
    const x = i => 130 + i * 54, y = v => 200 - v / 8192 * 150;
    let b = text(20, 22, 'Frames drained per app cycle · capacity line in orange', 'plot-note');
    b += line(110, 200, 780, 200) + text(20, 205, '0') + text(20, y(8192) + 5, '8,192') + line(70, y(8192), 780, y(8192), 'muted-edge');
    batches.forEach((need, i) => { b += rect(x(i), y(need), 30, 200 - y(need), 'bar-secondary') + text(x(i) + 15, 220, `C${i + 1}`, 'plot-label', 'text-anchor="middle"'); });
    b += `<path class="cap-line" d="${caps.map((cap, i) => `${i ? 'L' : 'M'}${x(i) - 12} ${y(cap).toFixed(1)}H${x(i) + 42}`).join('')}"/>`;
    for (const i of grows) b += text(x(i) + 15, y(caps[i]) - 10, '▲ alloc', 'state-risk', 'text-anchor="middle"');
    if (reserve) b += text(x(0) - 12, y(8192) - 10, '■ reserved at construction', 'state-ok');
    return output(svg('Scratch capacity against per-cycle batch size, growing on demand or reserved once', b, 230), [
      ['Allocations while running', String(grows.length)], ['Largest batch', '8,192 frames'], ['Capacity at start', `${num(reserve ? 8192 : 512, 0)} frames`]
    ], reserve
      ? 'Construction reserves 8,192 frames, the largest drain one cycle can deliver. Every later cycle, backlog included, reuses that capacity.'
      : `Scratch starts at 512 frames, enough for a normal cycle. Backlogs at ${grows.map(i => `C${i + 1}`).join(', ').replace(/, ([^,]+)$/, ' and $1')} each reallocate inside the running cycle.`);
  };
  const labSchedule = s => {
    const playing = s.audio !== 'paused', policy = s.policy, callHz = policy === 'ceiling' ? 120 : 500, skip = policy !== 'free';
    const columnsBefore = sec => playing ? Math.floor(sec * 187.5 + 1e-9) : 0;
    let calls = 0, heavy = 0;
    for (let k = 1; k <= 2 * callHz; k++) {
      calls++;
      if (!skip || columnsBefore(k / callHz) > columnsBefore((k - 1) / callHz)) heavy++;
    }
    calls /= 2; heavy /= 2;
    const x = ms => 150 + ms * 15;
    let b = text(20, 22, 'First 40 ms', 'plot-note');
    for (let ms = 0; ms <= 40; ms += 10) b += line(x(ms), 36, x(ms), 160) + text(x(ms), 184, `${ms} ms`, 'plot-label', 'text-anchor="middle"');
    b += text(20, 64, 'new column', 'plot-note');
    if (playing) for (let c = 1; c * 256 / 48 <= 40; c++) b += circle(x(c * 256 / 48), 60, 5, 'sample-dot');
    else b += text(x(20), 65, 'no audio arrives', 'plot-label off-text', 'text-anchor="middle"');
    b += text(20, 124, 'ui() call', 'plot-note');
    for (let k = 1; k * 1000 / callHz <= 40; k++) {
      const t = k * 1000 / callHz, full = !skip || columnsBefore(t / 1000) > columnsBefore((t - 1000 / callHz) / 1000);
      b += rect(x(t) - 4, 104, 8, 30, full ? 'bar-primary' : 'timing-held');
    }
    b += rect(150, 204, 12, 14, 'bar-primary') + text(170, 216, 'full pixel pass') + rect(330, 204, 12, 14, 'timing-held') + text(350, 216, 'idle-skip · texture redraw only');
    const caption = policy === 'free'
      ? `egui repaints as fast as the host allows. All ${calls} calls per second run the full pipeline${playing ? ', though only 187.5 new columns arrive' : ', with no new audio at all'}.`
      : policy === 'skip'
        ? `The call count stays at ${calls}/s, but only calls with a new column run the pixel pass: ${num(heavy, heavy % 1 ? 1 : 0)}/s.`
        : playing
          ? 'FrameClock caps calls at 120 Hz. At 187.5 columns/s every cycle receives a new column, so each one runs a full pass.'
          : 'FrameClock caps calls at 120 Hz, and with no new columns every pass is skipped. The texture still redraws so the scroll can settle.';
    return output(svg('Column arrivals above app calls, each a full pixel pass or an idle-skip', b, 230), [
      ['ui() calls', `${calls} /s`], ['Full pixel passes', `${num(heavy, heavy % 1 ? 1 : 0)} /s`], ['Skipped passes', `${num(calls - heavy, (calls - heavy) % 1 ? 1 : 0)} /s`]
    ], caption);
  };
  const labGpu = s => {
    const points = Number(s.points), batched = s.batching === 'mesh';
    let b = rect(20, 30, 170, 150, 'screen') + text(30, 200, 'vectorscope points', 'plot-label');
    for (let i = 0; i < 70; i++) {
      const a = i * 2.39996, r = 8 + 62 * Math.sqrt((i * 0.618034) % 1);
      b += rect(105 + r * Math.cos(a) - 2, 105 + r * Math.sin(a) * 0.95 - 2, 4, 4, 'bar-primary');
    }
    b += `<path d="M190 105H250" class="flow-edge"/>`;
    b += rect(250, 30, 300, 150, 'node') + text(264, 54, 'egui shape pipeline', 'plot-note') + text(264, 76, 'sort → clip → tessellate');
    if (batched) {
      b += rect(330, 100, 140, 50, 'node-active') + text(400, 130, '1 mesh', 'plot-note', 'text-anchor="middle"');
    } else {
      for (let i = 0; i < 40; i++) b += rect(266 + (i % 10) * 27, 96 + Math.floor(i / 10) * 18, 20, 12, 'slot-active');
      b += text(264, 172, `× ${num(points, 0)} shapes`, 'plot-label');
    }
    b += `<path d="M550 105H610" class="flow-edge"/>`;
    b += rect(610, 30, 170, 150, 'node') + text(624, 54, 'GPU buffers', 'plot-note') + text(624, 100, `${num(4 * points, 0)} vertices`) + text(624, 126, `${num(6 * points, 0)} indices`) + text(624, 164, 'same in both', 'plot-label off-text');
    return output(svg('Point quads pass through egui as one shape each or as one batched mesh, with the same vertex data', b, 220), [
      ['Shapes egui processes', batched ? '1' : num(points, 0)], ['Vertices', num(4 * points, 0)], ['Indices', num(6 * points, 0)]
    ], batched
      ? `All ${num(points, 0)} quads go through egui as one mesh, so sort, clip and tessellate run once. The vertex data is unchanged.`
      : `Each of ${num(points, 0)} points is its own shape, and egui sorts, clips and tessellates every one before it reaches the same vertex buffers.`);
  };
  const implementations = {
    'audio-render-cadence': cadence, spectrum, spectrogram, 'pitch-sync': pitch, 'low-end-coherence': coherence, 'true-peak': truePeak, 'gpu-rendering': gpu, optimizations, performance,
    'opt-measure': labMeasure, 'opt-hot': labHot, 'opt-simd': labSimd, 'opt-parallel': labParallel, 'opt-alloc': labAlloc, 'opt-schedule': labSchedule, 'opt-gpu': labGpu
  };
  globalThis.AtlasModels = { render: (topic, settings) => implementations[topic](settings), escape: esc, cadenceTimeline };
}());
