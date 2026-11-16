(() => {
  const stage = document.getElementById('stage');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const LOCK = reduced ? 150 : 1100;

  let scenes = [];
  let N = 0;
  let dots = [];

  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
  const baseLabel = (el) => el.dataset.label || (el.dataset.hash === 'top' ? 'Home' : cap(el.dataset.hash || ''));
  const labelOf = baseLabel;
  const indexOfHash = (h) => scenes.findIndex(s => s.dataset.hash === h);

  // ---- Featured bars ----
  const heights = [22,38,30,56,72,48,90,64,40,84,100,70,52,34,60,88,76,44,28,50,82,96,58,36,66,92,74,46,30,54,80,62,40,26,48,34];
  const bars = document.getElementById('bars');
  heights.forEach((h, k) => {
    const b = document.createElement('span');
    b.className = 'bar';
    b.style.cssText = `--d:${k};height:${h}%;background:${k % 6 === 2 ? '#F2A9F2' : (k % 9 === 4 ? '#A7DCD6' : '#FFFFFF')}`;
    bars.appendChild(b);
  });

  // ---- Rail ----
  const dotsEl = document.getElementById('dots');
  const railnum = document.getElementById('railnum');
  const railnext = document.getElementById('railnext');
  const prog = document.getElementById('prog');
  railnext.addEventListener('click', () => go(cur === N - 1 ? 0 : cur + 1));

  function buildRail() {
    dotsEl.innerHTML = '';
    dots = scenes.map((s, k) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'railbtn';
      b.setAttribute('aria-label', 'Go to ' + labelOf(s));
      b.innerHTML = '<span class="dotpill"></span>';
      b.addEventListener('click', () => go(k));
      dotsEl.appendChild(b);
      return b;
    });
  }

  // ---- State ----
  let cur = 0;
  let lockUntil = 0;

  function render() {
    scenes.forEach((s, k) => {
      s.dataset.state = k === cur ? 'active' : (k < cur ? 'past' : 'next');
      s.setAttribute('aria-hidden', k === cur ? 'false' : 'true');
      s.inert = k !== cur;
      s.querySelectorAll('video').forEach((v) => {
        if (k === cur && !reduced) { const p = v.play(); if (p) p.catch(() => {}); } else v.pause();
      });
    });
    dots.forEach((d, k) => d.setAttribute('aria-current', k === cur ? 'step' : 'false'));
    railnum.textContent = String(cur + 1).padStart(2, '0');
    prog.style.transform = `scaleX(${N > 1 ? cur / (N - 1) : 0})`;
    const last = cur === N - 1;
    railnext.classList.toggle('is-last', last);
    railnext.setAttribute('aria-label', last ? 'Back to start' : 'Next section');
  }

  function go(n, opts = {}) {
    n = Math.max(0, Math.min(N - 1, n));
    if (n === cur) return;
    const prev = cur;
    cur = n;
    lockUntil = Date.now() + LOCK;
    render();
    const sc = scenes[n].querySelector('.card');
    // Stepping back one section lands at its end; any jump starts at the top.
    if (sc) sc.scrollTop = prev - n === 1 ? sc.scrollHeight : 0;
    if (!opts.fromHash) {
      // Hash reflects the nearest named section at or before this scene.
      let h = '';
      for (let k = n; k >= 0; k--) { if (scenes[k].dataset.hash) { h = scenes[k].dataset.hash; break; } }
      history.replaceState(null, '', h && h !== 'top' ? '#' + h : location.pathname + location.search);
    }
  }

  function activeCard() { return scenes[cur].querySelector('.card'); }
  function canScroll(dy) {
    const sc = activeCard();
    if (!sc) return false;
    return dy > 0 ? sc.scrollTop + sc.clientHeight < sc.scrollHeight - 2 : sc.scrollTop > 2;
  }

  // ---- Wheel ----
  let acc = 0, accT;
  stage.addEventListener('wheel', (e) => {
    if (e.ctrlKey) return;
    const dy = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : 0;
    if (!dy) return;
    const now = Date.now();
    const locked = now < lockUntil;
    if (!locked && canScroll(dy)) return;
    e.preventDefault();
    if (locked) { lockUntil = Math.max(lockUntil, now + 160); return; }
    acc += dy;
    clearTimeout(accT);
    accT = setTimeout(() => { acc = 0; }, 180);
    if (Math.abs(acc) > 30) {
      const d = acc > 0 ? 1 : -1;
      acc = 0;
      go(cur + d);
    }
  }, { passive: false });

  // ---- Touch ----
  let tx = 0, ty = 0, tDown = false, tUp = false;
  stage.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    tx = t.clientX; ty = t.clientY;
    tDown = canScroll(1); tUp = canScroll(-1);
  }, { passive: true });
  stage.addEventListener('touchend', (e) => {
    const t = e.changedTouches[0];
    const dy = ty - t.clientY, dx = tx - t.clientX;
    if (Math.abs(dy) < 50 || Math.abs(dy) < Math.abs(dx)) return;
    const d = dy > 0 ? 1 : -1;
    if ((d > 0 && tDown) || (d < 0 && tUp)) return;
    go(cur + d);
  }, { passive: true });

  // ---- Keyboard ----
  document.addEventListener('keydown', (e) => {
    const tag = e.target && e.target.tagName;
    const busy = Date.now() < lockUntil - 400;
    const k = e.key;
    if (k === 'ArrowDown' || k === 'PageDown' || (k === ' ' && tag !== 'A' && tag !== 'BUTTON')) {
      if (!canScroll(1)) { e.preventDefault(); if (!busy) go(cur + 1); }
    } else if (k === 'ArrowUp' || k === 'PageUp') {
      if (!canScroll(-1)) { e.preventDefault(); if (!busy) go(cur - 1); }
    } else if (k === 'Home') { e.preventDefault(); go(0); }
    else if (k === 'End') { e.preventDefault(); go(N - 1); }
  });

  // ---- In-page links ----
  document.querySelectorAll('[data-go]').forEach((a) => {
    a.addEventListener('click', (e) => {
      const i = indexOfHash(a.dataset.go);
      if (i < 0) return;
      e.preventDefault();
      go(i);
    });
  });

  window.addEventListener('hashchange', () => {
    const i = indexOfHash(location.hash.slice(1));
    if (i >= 0) go(i, { fromHash: true });
  });

  // ---- Init ----
  scenes = Array.from(stage.querySelectorAll('.scene'));
  N = scenes.length;
  buildRail();
  cur = Math.max(0, indexOfHash(location.hash.slice(1)));
  render();
  stage.focus({ preventScroll: true });
})();
