(function () {
  'use strict';
  const root = document.documentElement;
  root.dataset.js = 'true';
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const motionButton = document.querySelector('[data-motion-toggle]');
  const playback = new Set();
  let preference;
  try { preference = localStorage.getItem('peaktrace-atlas-motion'); } catch {}
  let motionEnabled;
  function setMotion(value) {
    motionEnabled = value;
    root.dataset.motion = value ? 'on' : 'off';
    motionButton.textContent = `Motion ${value ? 'on' : 'off'}`;
    motionButton.setAttribute('aria-pressed', String(value));
    playback.forEach(sync => sync());
  }
  setMotion(!reducedMotion.matches && preference !== 'off');
  motionButton.addEventListener('click', () => {
    setMotion(!motionEnabled);
    preference = motionEnabled ? 'on' : 'off';
    try { localStorage.setItem('peaktrace-atlas-motion', preference); } catch {}
  });
  reducedMotion.addEventListener('change', () => setMotion(!reducedMotion.matches && preference !== 'off'));
  document.addEventListener('visibilitychange', () => playback.forEach(sync => sync()));

  function connectPlayback(figure, button, interval, advance, onStart, onStop) {
    const idleText = button.textContent;
    let visible = false, paused = false, timer = null;
    function sync() {
      const playing = motionEnabled && visible && !document.hidden && !paused;
      if (playing === (timer !== null)) return;
      if (playing) {
        onStart?.();
        timer = setInterval(advance, interval);
      } else {
        clearInterval(timer);
        timer = null;
        onStop?.();
      }
      button.textContent = playing ? 'Pause' : idleText;
      button.setAttribute('aria-pressed', String(playing));
    }
    playback.add(sync);
    new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync(); }).observe(figure);
    button.addEventListener('click', () => {
      paused = timer !== null;
      if (!paused && !motionEnabled) setMotion(true);
      sync();
    });
    return () => { paused = true; sync(); };
  }

  function connectSequence(figure) {
    const range = figure.querySelector('input[type="range"]');
    const captions = [...figure.querySelectorAll('.ve-cap li')];
    const parts = [...figure.querySelectorAll('[data-s]')];
    const edges = new Map([...figure.querySelectorAll('line.ve-e')].map(line => [Number(line.dataset.s), {
      line, x1: line.x1.baseVal.value, y1: line.y1.baseVal.value, x2: line.x2.baseVal.value, y2: line.y2.baseVal.value,
    }]));
    let current = captions.length, frame = 0, firstPlay = true;
    function drawEdge(edge, progress) {
      edge.line.setAttribute('x2', edge.x1 + (edge.x2 - edge.x1) * progress);
      edge.line.setAttribute('y2', edge.y1 + (edge.y2 - edge.y1) * progress);
    }
    function finishEdge() {
      cancelAnimationFrame(frame);
      if (edges.has(current)) drawEdge(edges.get(current), 1);
    }
    function show(step, animate) {
      finishEdge();
      current = step;
      range.value = step;
      parts.forEach(part => {
        const n = Number(part.dataset.s);
        part.dataset.stage = n > step ? 'future' : n === step ? 'current' : 'past';
      });
      captions.forEach((caption, i) => caption.toggleAttribute('data-current', i + 1 === step));
      const edge = edges.get(step);
      if (!animate || !edge || !motionEnabled) return;
      // The SVG marker follows the actual endpoint, including on leftward and vertical edges.
      drawEdge(edge, 0);
      const started = performance.now();
      function draw(now) {
        if (!motionEnabled || document.hidden) { finishEdge(); return; }
        const progress = Math.min(1, (now - started) / 240);
        drawEdge(edge, progress);
        if (progress < 1) frame = requestAnimationFrame(draw);
      }
      frame = requestAnimationFrame(draw);
    }
    if (motionEnabled) show(1, false);
    const advance = () => show(current % captions.length + 1, true);
    const pause = connectPlayback(figure, figure.querySelector('[data-scene-play]'), 1500, advance, () => {
      if (firstPlay) show(1, false);
      firstPlay = false;
    }, finishEdge);
    range.addEventListener('input', () => { pause(); firstPlay = false; show(Number(range.value), false); });
    figure.querySelectorAll('[data-go]').forEach(button => button.addEventListener('click', () => {
      pause(); firstPlay = false;
      show(Math.max(1, Math.min(captions.length, current + Number(button.dataset.go))), true);
    }));
  }
  document.querySelectorAll('.atlas-sequence').forEach(connectSequence);
  const menu = document.querySelector('[data-menu-toggle]');
  const sidebar = document.querySelector('.sidebar');
  function setMenu(open) {
    menu.setAttribute('aria-expanded', String(open));
    sidebar.dataset.open = String(open);
  }
  menu.addEventListener('click', () => setMenu(menu.getAttribute('aria-expanded') !== 'true'));
  sidebar.addEventListener('keydown', event => {
    if (event.key === 'Escape' && menu.getAttribute('aria-expanded') === 'true') {
      setMenu(false);
      menu.focus();
    }
  });
  const navSearch = document.querySelector('[data-nav-search]');
  navSearch.addEventListener('input', () => {
    const query = navSearch.value.trim().toLowerCase();
    let visible = 0;
    document.querySelectorAll('.nav-list a').forEach(link => {
      const match = link.textContent.toLowerCase().includes(query);
      link.hidden = !match;
      if (match) visible++;
    });
    document.querySelector('.nav-empty').hidden = visible > 0;
  });
  function connectDemo(demo) {
    const topic = demo.dataset.demo;
    const controls = [...demo.querySelectorAll('[data-setting]')];
    const plot = demo.querySelector('[data-plot]');
    const stats = demo.querySelector('[data-readouts]');
    const caption = demo.querySelector('[data-caption]');
    const render = () => {
      const settings = Object.fromEntries(controls.map(control => [control.dataset.setting, control.value]));
      const result = AtlasModels.render(topic, settings);
      plot.innerHTML = result.drawing;
      stats.innerHTML = result.stats.map(([label, value]) => `<div class="readout"><dt>${AtlasModels.escape(label)}</dt><dd>${AtlasModels.escape(value)}</dd></div>`).join('');
      caption.textContent = result.caption;
      controls.forEach(control => {
        const output = demo.querySelector(`[data-value="${control.dataset.setting}"]`);
        if (output) output.textContent = `${control.value} ${control.dataset.unit || ''}`.trim();
      });
    };
    controls.forEach(control => control.addEventListener('input', render));
    const play = demo.querySelector('[data-demo-play]');
    const control = controls.find(item => item.dataset.setting === demo.dataset.playKey);
    if (play && control) {
      const pause = connectPlayback(demo, play, Number(demo.dataset.playInterval), () => {
        const next = Number(control.value) + Number(control.step);
        control.value = next > Number(control.max) ? control.min : next;
        render();
      });
      controls.forEach(item => {
        item.addEventListener('pointerdown', pause);
        item.addEventListener('input', pause);
      });
    }
  }
  document.querySelectorAll('[data-demo]').forEach(connectDemo);
  document.querySelectorAll('[data-lab-tabs]').forEach(list => {
    const tabs = [...list.querySelectorAll('[role="tab"]')];
    function select(tab, focus) {
      for (const item of tabs) {
        const selected = item === tab;
        item.setAttribute('aria-selected', String(selected));
        item.tabIndex = selected ? 0 : -1;
        document.getElementById(item.getAttribute('aria-controls')).hidden = !selected;
      }
      if (focus) tab.focus();
    }
    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => select(tab, false));
      tab.addEventListener('keydown', event => {
        const target = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
        if (target === undefined) return;
        event.preventDefault();
        select(tabs[(target + tabs.length) % tabs.length], true);
      });
    });
    select(tabs.find(tab => tab.getAttribute('aria-selected') === 'true') ?? tabs[0], false);
  });
  const reference = document.querySelector('[data-reference]');
  const preview = document.querySelector('.diagram-preview');
  if (preview && typeof preview.showModal === 'function') {
    const canvas = preview.querySelector('.diagram-canvas');
    const drawing = preview.querySelector('.diagram-drawing');
    const zoomOut = preview.querySelector('[data-zoom="out"]');
    const zoomIn = preview.querySelector('[data-zoom="in"]');
    const zoomLevel = preview.querySelector('output');
    let diagram, opener, zoom, fitted;
    function fitScale() {
      const { width, height } = diagram.viewBox.baseVal;
      return Math.min(4, canvas.clientWidth / width, canvas.clientHeight / height);
    }
    function setZoom(value) {
      const { width, height } = diagram.viewBox.baseVal;
      const min = Math.min(1, fitScale());
      const centerX = (canvas.scrollLeft + canvas.clientWidth / 2) / canvas.scrollWidth;
      const centerY = (canvas.scrollTop + canvas.clientHeight / 2) / canvas.scrollHeight;
      zoom = Math.max(min, Math.min(4, value));
      diagram.style.width = `${width * zoom}px`;
      diagram.style.height = `${height * zoom}px`;
      canvas.scrollLeft = centerX * canvas.scrollWidth - canvas.clientWidth / 2;
      canvas.scrollTop = centerY * canvas.scrollHeight - canvas.clientHeight / 2;
      zoomLevel.value = `${Math.round(zoom * 100)}%`;
      zoomOut.disabled = zoom <= min;
      zoomIn.disabled = zoom >= 4;
    }
    function fit() {
      fitted = true;
      setZoom(fitScale());
    }
    for (const button of reference.querySelectorAll('.diagram-open')) {
      button.hidden = false;
      button.addEventListener('click', () => {
        const visible = [...button.parentElement.querySelectorAll('.ve-mermaid svg')].find(svg => svg.getBoundingClientRect().width > 0);
        if (!visible) return;
        opener = button;
        diagram = visible.cloneNode(true);
        diagram.classList.remove('is-wide', 'is-narrow');
        diagram.style.minWidth = '0';
        diagram.style.maxWidth = 'none';
        drawing.replaceChildren(diagram);
        preview.querySelector('h2').textContent = diagram.getAttribute('aria-label');
        preview.showModal();
        fit();
      });
    }
    for (const button of [zoomOut, zoomIn]) {
      button.addEventListener('click', () => {
        fitted = false;
        setZoom(zoom * (button === zoomIn ? 1.5 : 1 / 1.5));
      });
    }
    preview.querySelector('[data-fit]').addEventListener('click', fit);
    preview.querySelector('[data-close]').addEventListener('click', () => preview.close());
    preview.addEventListener('close', () => {
      drawing.replaceChildren();
      opener.focus({ preventScroll: true });
    });
    window.addEventListener('resize', () => { if (preview.open && fitted) fit(); });
  }
  if (reference) {
    const details = [...reference.querySelectorAll('.source-section')];
    const search = reference.querySelector('[data-source-search]');
    const count = reference.querySelector('[data-source-count]');
    const index = new Map(details.map(detail => {
      const title = detail.querySelector(':scope > summary').textContent.toLowerCase();
      const body = detail.querySelector(':scope > .source-body')?.textContent ?? '';
      return [detail, { title, text: `${title}\n${body.toLowerCase()}`, parent: detail.parentElement.closest('.source-section') }];
    }));
    function openPath(detail) {
      for (let section = detail; section; section = index.get(section).parent) {
        section.hidden = false;
        section.open = true;
      }
    }
    function filterSections() {
      const query = search.value.trim().toLowerCase();
      const matchingBranches = new Set();
      for (const [detail, { title, text, parent }] of index) {
        if (query && (title.includes(query) || matchingBranches.has(parent))) matchingBranches.add(detail);
        detail.hidden = !matchingBranches.has(detail) && !text.includes(query);
        if (query && !detail.hidden) openPath(parent);
      }
      const visible = details.filter(detail => !detail.hidden).length;
      count.textContent = `${visible} of ${details.length} sections`;
    }
    search.addEventListener('input', filterSections);
    reference.querySelector('[data-collapse]').addEventListener('click', () => details.forEach(detail => { detail.open = false; }));
    reference.querySelector('[data-expand]').addEventListener('click', () => details.filter(detail => !detail.hidden).forEach(detail => { detail.open = true; }));
    const reveal = () => {
      const id = decodeURIComponent(location.hash.slice(1));
      const target = document.getElementById(id);
      const detail = target?.closest('.source-section');
      if (detail) {
        if (target.closest('.source-section[hidden]')) { search.value = ''; filterSections(); }
        openPath(detail);
        requestAnimationFrame(() => target.scrollIntoView({ block: 'start' }));
      }
    };
    window.addEventListener('hashchange', reveal);
    document.addEventListener('click', event => {
      const link = event.target.closest('a[href^="#ref-"]');
      if (link && link.hash === location.hash) reveal();
    });
    reveal();
  }
}());
