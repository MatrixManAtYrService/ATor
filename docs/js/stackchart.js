/* ATor stacked-area chart: plain SVG, no dependencies.
 *
 * stackedArea(el, {
 *   title,                      // shown above the chart, names what is stacked
 *   series: [{ key, label, color }],   // bottom of the stack first
 *   points: [{ t: Date, v: { key: number } }],   // any spacing; x is real time
 *   latest: { key: number },  // legend values (default: the last point)
 *   fmt: n => string,           // value formatter for legend, tooltip, table (default: full number)
 *   axisFmt: n => string,       // y-axis tick formatter (default: compact, 12K)
 * })
 *
 * Bands are separated by a 2px surface-colored gap; labels inside a band only
 * when they fit; hover anywhere in the plot for a crosshair readout of every
 * band at the nearest sample; "Table" toggles a table of the same numbers.
 */
(function () {
  const NS = 'http://www.w3.org/2000/svg';
  const SURFACE = getComputedStyle(document.documentElement).getPropertyValue('--bg2').trim() || '#161b22';
  const M = { top: 6, right: 8, bottom: 20, left: 40 };

  function svg(tag, attrs, parent) {
    const n = document.createElementNS(NS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  }
  function el(tag, cls, parent, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    if (parent) parent.appendChild(n);
    return n;
  }

  // Text inside a fill: white or near-black by the fill's luminance.
  function inkFor(hex) {
    const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map(v => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
    const L = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    return (1.05 / (L + 0.05)) >= ((L + 0.05) / 0.05) ? '#ffffff' : '#111418';
  }

  function niceStep(span, target) {
    const raw = span / Math.max(1, target);
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const f = raw / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
  }
  function compact(n) {
    if (n >= 10000) return (n / 1000).toLocaleString(undefined, { maximumFractionDigits: 0 }) + 'K';
    return n.toLocaleString(undefined, { maximumFractionDigits: 0 });
  }

  const HOUR = 3600e3, DAY = 24 * HOUR;
  function timeTicks(t0, t1, maxTicks) {
    const span = t1 - t0;
    if (span / (14 * DAY) > maxTicks) {
      // Months: first of the month, every k months.
      const months = span / (30.4 * DAY);
      const k = [1, 2, 3, 6, 12].find(m => months / m <= maxTicks) || 12;
      const d = new Date(t0); d.setHours(0, 0, 0, 0); d.setDate(1);
      const ticks = [];
      while (d.getTime() <= t1) {
        if (d.getTime() >= t0 && d.getMonth() % k === 0) ticks.push(d.getTime());
        d.setMonth(d.getMonth() + 1);
      }
      return { ticks, step: 30 * DAY };
    }
    const steps = [HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY];
    const step = steps.find(s => span / s <= maxTicks) || 60 * DAY;
    // Align to local midnight-based boundaries.
    const start = new Date(t0); start.setMinutes(0, 0, 0);
    if (step >= DAY) start.setHours(0);
    else start.setHours(Math.ceil(start.getHours() / (step / HOUR)) * (step / HOUR));
    const ticks = [];
    for (let t = start.getTime(); t <= t1; t += step) if (t >= t0) ticks.push(t);
    return { ticks, step };
  }
  function tickLabel(t, step) {
    const d = new Date(t);
    if (step >= 30 * DAY)
      return d.getMonth() === 0
        ? d.toLocaleDateString(undefined, { month: 'short', year: 'numeric' })
        : d.toLocaleDateString(undefined, { month: 'short' });
    if (step >= DAY || (d.getHours() === 0 && d.getMinutes() === 0))
      return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    return d.toLocaleTimeString(undefined, { hour: 'numeric' });
  }
  function fullTime(t) {
    return new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  window.stackedArea = function (root, opts) {
    const { title, series, fmt = n => n.toLocaleString(undefined, { maximumFractionDigits: 0 }), axisFmt = compact } = opts;
    const points = opts.points.slice().sort((a, b) => a.t - b.t);
    root.textContent = '';
    root.classList.add('sa');

    const head = el('div', 'sa-head', root);
    el('div', 'sa-title', head, title);
    const tableBtn = el('button', 'sa-table-btn', head, 'Table');
    tableBtn.type = 'button';
    tableBtn.setAttribute('aria-expanded', 'false');

    // Legend: one entry per band, with its current value (top of stack first).
    const last = points[points.length - 1];
    const now = opts.latest || (last && last.v);
    const legend = el('div', 'sa-legend', root);
    for (const s of series.slice().reverse()) {
      const item = el('span', 'sa-legend-item', legend);
      const sw = el('span', 'sa-swatch', item); sw.style.background = s.color;
      el('strong', null, item, now ? fmt(now[s.key] || 0) : '—');
      el('span', 'sa-legend-label', item, s.label);
    }

    const plotWrap = el('div', 'sa-plot', root);
    const tip = el('div', 'sa-tip', plotWrap); tip.hidden = true;
    const table = el('div', 'sa-table', root); table.hidden = true;

    tableBtn.addEventListener('click', () => {
      const open = table.hidden;
      table.hidden = !open; plotWrap.hidden = open;
      tableBtn.textContent = open ? 'Chart' : 'Table';
      tableBtn.setAttribute('aria-expanded', String(open));
      if (open && !table.firstChild) buildTable();
    });

    function buildTable() {
      const t = el('table', null, table);
      const hr = el('tr', null, el('thead', null, t));
      el('th', null, hr, 'Scraped');
      for (const s of series.slice().reverse()) el('th', null, hr, s.label);
      const tb = el('tbody', null, t);
      for (const p of points.slice().reverse()) {
        const r = el('tr', null, tb);
        el('td', null, r, fullTime(p.t));
        for (const s of series.slice().reverse()) el('td', null, r, fmt(p.v[s.key] || 0));
      }
    }

    if (points.length < 2) {
      el('div', 'sa-empty', plotWrap, 'Not enough history yet to draw a trend.');
      return;
    }

    const stackOf = p => {
      let acc = 0;
      return series.map(s => { const y0 = acc; acc += p.v[s.key] || 0; return [y0, acc]; });
    };
    const t0 = points[0].t.getTime(), t1 = last.t.getTime();
    const yMaxRaw = Math.max(...points.map(p => series.reduce((a, s) => a + (p.v[s.key] || 0), 0)));
    const yStep = niceStep(yMaxRaw, 3);
    const yMax = Math.ceil(yMaxRaw / yStep) * yStep;

    let svgEl, W, H;
    function draw() {
      W = plotWrap.clientWidth; H = plotWrap.clientHeight || 150;
      if (!W) return;
      if (svgEl) svgEl.remove();
      svgEl = svg('svg', { width: W, height: H, role: 'img',
        'aria-label': title + ': ' + series.map(s => s.label + ' ' + fmt(now[s.key] || 0)).join(', ') });
      plotWrap.insertBefore(svgEl, tip);
      const iw = W - M.left - M.right, ih = H - M.top - M.bottom;
      const x = t => M.left + ((t - t0) / (t1 - t0)) * iw;
      const y = v => M.top + ih - (v / yMax) * ih;

      // Grid + y axis (recessive).
      const g = svg('g', { class: 'sa-axis' }, svgEl);
      for (let v = 0; v <= yMax + 1e-9; v += yStep) {
        svg('line', { x1: M.left, x2: M.left + iw, y1: y(v), y2: y(v), class: 'sa-grid' }, g);
        svg('text', { x: M.left - 6, y: y(v) + 3.5, 'text-anchor': 'end' }, g).textContent = axisFmt(v);
      }
      const { ticks, step } = timeTicks(t0, t1, Math.max(2, Math.floor(iw / 70)));
      for (const t of ticks) {
        svg('text', { x: x(t), y: H - 5, 'text-anchor': 'middle' }, g).textContent = tickLabel(t, step);
      }

      // At most one sample per pixel column (the latest in it); first and last kept.
      const dp = [];
      let col = -1;
      points.forEach((p, j) => {
        const c = Math.floor(x(p.t.getTime()));
        if (c === col) dp[dp.length - 1] = p;
        else { dp.push(p); col = c; }
      });
      if (dp[0] !== points[0]) dp.unshift(points[0]);
      const stacks = dp.map(stackOf);

      // Bands, bottom first; then a 2px surface line on each band's top edge as the gap.
      const xs = dp.map(p => x(p.t.getTime()));
      series.forEach((s, i) => {
        const top = xs.map((xx, j) => `${xx},${y(stacks[j][i][1])}`);
        const bot = xs.map((xx, j) => `${xx},${y(stacks[j][i][0])}`).reverse();
        svg('polygon', { points: top.concat(bot).join(' '), fill: s.color }, svgEl);
      });
      series.slice(0, -1).forEach((s, i) => {
        svg('polyline', { points: xs.map((xx, j) => `${xx},${y(stacks[j][i][1])}`).join(' '),
          fill: 'none', stroke: SURFACE, 'stroke-width': 2, 'stroke-linejoin': 'round' }, svgEl);
      });

      // Labels inside each band at the right end, only where they fit.
      const lastSt = stacks[stacks.length - 1];
      series.forEach((s, i) => {
        const [a, b] = lastSt[i];
        const hpx = y(a) - y(b);
        if (hpx < 15) return;
        const lab = svg('text', { x: M.left + iw - 6, y: (y(a) + y(b)) / 2 + 4, 'text-anchor': 'end',
          class: 'sa-band-label', fill: inkFor(s.color) }, svgEl);
        lab.textContent = s.label;
      });

      // Crosshair.
      const cross = svg('line', { y1: M.top, y2: M.top + ih, class: 'sa-cross', visibility: 'hidden' }, svgEl);
      const hit = svg('rect', { x: M.left, y: M.top, width: iw, height: ih, fill: 'transparent' }, svgEl);
      const nearest = px => {
        let bi = 0, bd = Infinity;
        xs.forEach((xx, j) => { const d = Math.abs(xx - px); if (d < bd) { bd = d; bi = j; } });
        return bi;
      };
      const show = j => {
        cross.setAttribute('x1', xs[j]); cross.setAttribute('x2', xs[j]);
        cross.setAttribute('visibility', 'visible');
        tip.textContent = '';
        el('div', 'sa-tip-time', tip, fullTime(dp[j].t));
        for (const s of series.slice().reverse()) {
          const row = el('div', 'sa-tip-row', tip);
          const key = el('span', 'sa-tip-key', row); key.style.background = s.color;
          el('strong', null, row, fmt(dp[j].v[s.key] || 0));
          el('span', 'sa-tip-label', row, s.label);
        }
        tip.hidden = false;
        const tw = tip.offsetWidth;
        tip.style.left = (xs[j] + 12 + tw > W ? xs[j] - 12 - tw : xs[j] + 12) + 'px';
        tip.style.top = M.top + 'px';
      };
      const hide = () => { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; };
      hit.addEventListener('pointermove', e => show(nearest(e.clientX - svgEl.getBoundingClientRect().left)));
      hit.addEventListener('pointerleave', hide);
    }

    draw();
    new ResizeObserver(() => { if (plotWrap.clientWidth !== W) draw(); }).observe(plotWrap);
  };
})();
