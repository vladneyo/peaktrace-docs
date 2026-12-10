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
  if (reference) {
    const details = [...reference.querySelectorAll('.source-section')];
    const search = reference.querySelector('[data-source-search]');
    const count = reference.querySelector('[data-source-count]');
    const searchable = details.map(detail => detail.textContent.toLowerCase());
    search.addEventListener('input', () => {
      const query = search.value.trim().toLowerCase();
      let visible = 0;
      details.forEach((detail, index) => {
        const match = searchable[index].includes(query);
        detail.hidden = !match;
        if (match) visible++;
      });
      count.textContent = `${visible} of ${details.length} sections`;
    });
    reference.querySelector('[data-collapse]').addEventListener('click', () => details.forEach(detail => { detail.open = false; }));
    reference.querySelector('[data-expand]').addEventListener('click', () => details.filter(detail => !detail.hidden).forEach(detail => { detail.open = true; }));
    const reveal = () => {
      const id = decodeURIComponent(location.hash.slice(1));
      const target = document.getElementById(id);
      const detail = target?.closest('.source-section');
      if (detail) {
        if (detail.hidden) { search.value = ''; search.dispatchEvent(new Event('input')); }
        detail.open = true;
        requestAnimationFrame(() => target.scrollIntoView({ block: 'start' }));
      }
    };
    window.addEventListener('hashchange', reveal);
    document.querySelectorAll('.source-jump').forEach(link => link.addEventListener('click', () => setTimeout(reveal, 0)));
    reveal();
  }
  document.addEventListener('click', event => {
    const button = event.target.closest('.ve-steps [data-play]');
    if (button && !motionEnabled) setMotion(true);
  });
}());
