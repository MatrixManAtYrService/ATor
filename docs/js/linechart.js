/* ATor multi-line chart: plain SVG, no dependencies. For a handful of series
 * (up to 8, one hue each) on a shared time axis.
 *
 * lineChart(el, {
 *   title,                      // optional
 *   series: [{ key, label, color, points: [{ t: ms, v: number }] }],
 *   domain: [fromMs, toMs],
 *   fmt: n => string,           // value formatter (default: rounded number)
 *   bucketMs: number,           // points summarize buckets this long, centred on t (0: instants)
 *   onBrush: (fromMs, toMs) => void,   // drag across the plot to choose a range
 *   onReset: () => void,        // double-click the plot
 * })
 *
 * A legend names each series (identity never rests on color alone); hovering
 * shows a crosshair and every series' value at the nearest sample time.
 */
(function () {
  const NS = 'http://www.w3.org/2000/svg';
  const M = { top: 8, right: 10, bottom: 20, left: 36 };
  const HOUR = 36e5, DAY = 24 * HOUR;

  const svg = (tag, attrs, parent) => {
    const n = document.createElementNS(NS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  };
  const el = (tag, cls, parent, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    if (parent) parent.appendChild(n);
    return n;
  };
  const niceMax = v => {
    if (v <= 5) return Math.max(1, Math.ceil(v));
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    const f = v / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  };
  function ticks(t0, t1, max) {
    const span = t1 - t0;
    if (span / (14 * DAY) > max) {  // months, every k
      const k = [1, 2, 3, 6, 12].find(m => span / (30.4 * DAY) / m <= max) || 12;
      const d = new Date(t0); d.setHours(0, 0, 0, 0); d.setDate(1);
      const out = [];
      for (; d.getTime() <= t1; d.setMonth(d.getMonth() + 1))
        if (d.getTime() >= t0 && d.getMonth() % k === 0)
          out.push([d.getTime(), d.toLocaleDateString(undefined, d.getMonth() === 0 ? { month: 'short', year: 'numeric' } : { month: 'short' })]);
      return out;
    }
    const steps = [HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY, 61 * DAY, 91 * DAY];
    const step = steps.find(s => span / s <= max) || 182 * DAY;
    const d = new Date(t0); d.setMinutes(0, 0, 0);
    if (step >= DAY) d.setHours(0); else d.setHours(Math.ceil(d.getHours() / (step / HOUR)) * (step / HOUR));
    const out = [];
    for (let t = d.getTime(); t <= t1; t += step) if (t >= t0) out.push(t);
    const label = t => step >= DAY
      ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
      : new Date(t).toLocaleTimeString(undefined, { hour: 'numeric' });
    return out.map(t => [t, label(t)]);
  }

  window.lineChart = function (root, opts) {
    const { title, series, domain: [t0, t1] } = opts;
    const fmt = opts.fmt || (n => (Math.round(n * 10) / 10).toLocaleString());
    root.textContent = '';
    if (title) el('div', 'sa-title', el('div', 'sa-head', root), title);  // optional: the host may title it
    const legend = el('div', 'sa-legend lc-legend', root);
    for (const s of series) {
      const item = el('span', 'sa-legend-item', legend);
      const key = el('span', 'lc-key', item); key.style.background = s.color;
      el('span', 'sa-legend-label', item, s.label).title = s.label;
    }
    const plot = el('div', 'sa-plot lc-plot', root);
    const tip = el('div', 'sa-tip', plot); tip.hidden = true;

    const all = series.flatMap(s => s.points.map(p => p.v)).filter(v => v != null);
    if (!all.length) { el('div', 'sa-empty', plot, 'No history for these torrents in this range.'); return; }
    const yMax = niceMax(Math.max(...all));
    const times = [...new Set(series.flatMap(s => s.points.map(p => p.t)))].sort((a, b) => a - b);

    // A sample's time as a reader should see it: a day, a bucket, or an instant.
    const b = opts.bucketMs || 0;
    const when = t => {
      const a = new Date(t - b / 2), z = new Date(t + b / 2);
      if (!b || t === t1) return new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      if (b >= DAY) return a.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) + ' (average)';
      return a.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric' }) + '–' +
        z.toLocaleTimeString(undefined, { hour: 'numeric' }) + ' (average)';
    };

    let svgEl, W;
    function draw() {
      W = plot.clientWidth; const H = plot.clientHeight || 180;
      if (!W) return;
      if (svgEl) svgEl.remove();
      svgEl = svg('svg', { width: W, height: H, role: 'img', 'aria-label': title + ': ' + series.map(s => s.label).join(', ') });
      plot.insertBefore(svgEl, tip);
      const iw = W - M.left - M.right, ih = H - M.top - M.bottom;
      const x = t => M.left + ((t - t0) / (t1 - t0)) * iw;
      const y = v => M.top + ih - (v / yMax) * ih;

      const g = svg('g', { class: 'sa-axis' }, svgEl);
      for (const v of [0, yMax / 2, yMax]) {
        svg('line', { x1: M.left, x2: M.left + iw, y1: y(v), y2: y(v), class: 'sa-grid' }, g);
        svg('text', { x: M.left - 6, y: y(v) + 3.5, 'text-anchor': 'end' }, g).textContent = fmt(v);
      }
      for (const [t, label] of ticks(t0, t1, Math.max(2, Math.floor(iw / 80))))
        svg('text', { x: x(t), y: H - 5, 'text-anchor': 'middle' }, g).textContent = label;

      const clipId = 'lc-clip-' + Math.random().toString(36).slice(2);
      svg('rect', { x: M.left, y: 0, width: iw, height: H }, svg('clipPath', { id: clipId }, svg('defs', {}, svgEl)));
      const lines = svg('g', { 'clip-path': `url(#${clipId})` }, svgEl);
      for (const s of series) {
        const pts = s.points.filter(p => p.v != null);
        if (!pts.length) continue;
        svg('polyline', { points: pts.map(p => `${x(p.t)},${y(p.v)}`).join(' '), fill: 'none', stroke: s.color,
          'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, lines);
        if (pts.length === 1) svg('circle', { cx: x(pts[0].t), cy: y(pts[0].v), r: 3, fill: s.color }, lines);
      }

      const cross = svg('line', { y1: M.top, y2: M.top + ih, class: 'sa-cross', visibility: 'hidden' }, svgEl);
      const dots = series.map(s => svg('circle', { r: 4, fill: s.color, stroke: 'var(--bg2)', 'stroke-width': 2, visibility: 'hidden' }, svgEl));
      const brush = svg('rect', { y: M.top, height: ih, class: 'sa-brush', visibility: 'hidden' }, svgEl);
      const hit = svg('rect', { x: M.left, y: M.top, width: iw, height: ih, fill: 'transparent', class: 'sa-hit' }, svgEl);
      const inView = times.filter(t => t >= t0 && t <= t1);
      const clampPx = e => Math.max(M.left, Math.min(M.left + iw, e.clientX - svgEl.getBoundingClientRect().left));
      const tAt = px => t0 + ((px - M.left) / iw) * (t1 - t0);
      const hideHover = () => {
        cross.setAttribute('visibility', 'hidden'); tip.hidden = true;
        for (const d of dots) d.setAttribute('visibility', 'hidden');
      };
      let dragFrom = null;
      hit.addEventListener('pointerdown', e => {
        if (!opts.onBrush || e.button !== 0) return;
        dragFrom = clampPx(e);
        hit.setPointerCapture(e.pointerId);
      });
      hit.addEventListener('pointerup', e => {
        if (dragFrom === null) return;
        const a = dragFrom, b2 = clampPx(e);
        dragFrom = null;
        brush.setAttribute('visibility', 'hidden');
        if (Math.abs(b2 - a) >= 8) opts.onBrush(tAt(Math.min(a, b2)), tAt(Math.max(a, b2)));
      });
      hit.addEventListener('pointercancel', () => { dragFrom = null; brush.setAttribute('visibility', 'hidden'); });
      hit.addEventListener('dblclick', () => opts.onReset && opts.onReset());
      hit.addEventListener('pointermove', e => {
        if (dragFrom !== null) {
          const at = clampPx(e);
          hideHover();
          brush.setAttribute('x', Math.min(dragFrom, at));
          brush.setAttribute('width', Math.abs(at - dragFrom));
          brush.setAttribute('visibility', 'visible');
          return;
        }
        if (!inView.length) return;
        const px = e.clientX - svgEl.getBoundingClientRect().left;
        let best = inView[0];
        for (const t of inView) if (Math.abs(x(t) - px) < Math.abs(x(best) - px)) best = t;
        cross.setAttribute('x1', x(best)); cross.setAttribute('x2', x(best)); cross.setAttribute('visibility', 'visible');
        tip.textContent = '';
        el('div', 'sa-tip-time', tip, when(best));
        const rows = series.map((s, i) => [s, i, (s.points.find(p => p.t === best) || {}).v]);
        rows.sort((a, b) => (b[2] ?? -1) - (a[2] ?? -1));
        for (const [s, i, v] of rows) {
          const dot = dots[i];
          if (v == null) { dot.setAttribute('visibility', 'hidden'); continue; }
          dot.setAttribute('cx', x(best)); dot.setAttribute('cy', y(v)); dot.setAttribute('visibility', 'visible');
          const row = el('div', 'sa-tip-row', tip);
          el('span', 'sa-tip-key', row).style.background = s.color;
          el('strong', null, row, fmt(v));
          el('span', 'sa-tip-label', row, s.label);
        }
        tip.hidden = false;
        const tw = tip.offsetWidth;
        tip.style.left = (x(best) + 12 + tw > W ? x(best) - 12 - tw : x(best) + 12) + 'px';
        tip.style.top = M.top + 'px';
      });
      hit.addEventListener('pointerleave', () => { if (dragFrom === null) hideHover(); });
    }
    draw();
    new ResizeObserver(() => { if (plot.clientWidth !== W) draw(); }).observe(plot);
  };
})();
