(function () {
  'use strict';
  const root = document.documentElement;
  root.dataset.js = 'true';
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const motionButton = document.querySelector('[data-motion-toggle]');
  let motionEnabled = !reducedMotion.matches;
  let stopPlayback = () => {};
  try { motionEnabled = !reducedMotion.matches && localStorage.getItem('peaktrace-atlas-motion') !== 'off'; } catch {}
  function setMotion(value) {
    motionEnabled = value;
    root.dataset.motion = value ? 'on' : 'off';
    motionButton.textContent = `Motion ${value ? 'on' : 'off'}`;
    motionButton.setAttribute('aria-pressed', String(value));
    if (!value) {
      stopPlayback();
      document.querySelectorAll('.ve-steps [data-play]').forEach(button => {
        if (button.getAttribute('aria-pressed') === 'true' || /pause/i.test(button.textContent)) button.click();
      });
    }
  }
  setMotion(motionEnabled);
  motionButton.addEventListener('click', () => {
    setMotion(!motionEnabled);
    try { localStorage.setItem('peaktrace-atlas-motion', motionEnabled ? 'on' : 'off'); } catch {}
  });
  reducedMotion.addEventListener('change', event => { if (event.matches) setMotion(false); });
  const menu = document.querySelector('[data-menu-toggle]');
  menu.addEventListener('click', () => {
    const open = menu.getAttribute('aria-expanded') !== 'true';
    menu.setAttribute('aria-expanded', String(open));
    document.querySelector('.sidebar').dataset.open = String(open);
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
  const demo = document.querySelector('[data-demo]');
  if (demo) {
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
    let timer = null;
    const play = demo.querySelector('[data-demo-play]');
    stopPlayback = () => {
      if (timer) clearInterval(timer);
      timer = null;
      if (play) { play.textContent = play.dataset.label; play.setAttribute('aria-pressed', 'false'); }
    };
    if (play) {
      play.addEventListener('click', () => {
        if (timer) { stopPlayback(); return; }
        if (!motionEnabled) setMotion(true);
        const key = topic === 'pitch-sync' ? 'phase' : topic === 'spectrogram' ? 'column' : 'frame';
        const control = controls.find(item => item.dataset.setting === key);
        play.textContent = 'Pause animation';
        play.setAttribute('aria-pressed', 'true');
        timer = setInterval(() => {
          const next = Number(control.value) + Number(control.step);
          control.value = next > Number(control.max) ? control.min : next;
          render();
        }, topic === 'optimizations' ? 1100 : topic === 'spectrogram' ? 150 : 100);
      });
      controls.forEach(control => control.addEventListener('pointerdown', stopPlayback));
      document.addEventListener('visibilitychange', () => { if (document.hidden) stopPlayback(); });
      new IntersectionObserver(entries => { if (!entries[0].isIntersecting) stopPlayback(); }, { threshold: 0 }).observe(demo);
    }
  }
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
  document.addEventListener('click', event => {
    const button = event.target.closest('.ve-steps [data-play]');
    if (button && !motionEnabled) setMotion(true);
  });
}());
