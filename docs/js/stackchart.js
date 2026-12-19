/* ATor stacked-area chart: plain SVG, no dependencies.
 *
 * stackedArea(el, {
 *   title,                      // shown above the chart, names what is stacked (text or a DOM node)
 *   series: [{ key, label, color, divider, info }],   // bottom of the stack first; divider: false
 *                               // info: hover text for an (i) icon after the legend label
 *                               // hidden: true keeps it in the legend but out of the plot
 *                               // control: a Node appended to its legend item (e.g. a checkbox)
 *                               // blend: true fades this band into the one above (no crisp edge)
 *   bandLabels: false,          // leave the band names off the plot (the legend still has them)
 *   legendBottomFirst: true,    // legend in stack order from the bottom band (default: top first)
 *   legendFilter: s => bool,    // which series get a legend item (default: all)
 *   legendExtra: Node,          // appended to the legend (e.g. a key for the series left out)
 *   legendRows: true,           // one legend item per row
 *   legendGroups: [{ label, keys, badge }],   // rows of items under a name, as a grid (colors line up);
 *                               // badge: shown as that '.badge-<badge>' badge rather than plain text
 *                               // items use s.short for their label when given, as a
 *                               // '.badge-<s.badge>' badge if s.badge is set
 *   dividerWidth: px,           // the lines between bands (default 2)
 *   tipSkipZero: true,          // leave bands at 0 out of the hover tooltip
 *   selected: key,              // this band at full color, the others faded
 *   onPick: key | null => void, // a click (not a drag) on a band; null above the stack
 *                               // drops the line between this band and the one above
 *   points: [{ t: Date, v: { key: number }, span? }],   // any spacing; x is real time;
 *                               // span (ms): the point summarizes a bucket that long, centred on t
 *   domain: [fromMs, toMs],     // x range (default: the points' extent); points outside are clipped
 *   onBrush: (fromMs, toMs) => void,   // drag across the plot to choose a range
 *   onReset: () => void,        // double-click the plot
 *   onHover: (ms | null) => void,      // the hovered sample's time; null on leave
 *   onBrushMove: (fromMs, toMs) | (null) => void,   // a drag in progress; null when it ends
 * })
 * returns { hoverAt(ms), hoverEnd(), brushAt(fromMs, toMs), brushEnd() } so two
 * charts on the same time axis can mirror each other's crosshair and selection.
 *   latest: { key: number },  // legend values (default: the last point)
 *   fmt: n => string,           // value formatter for legend, tooltip, table (default: full number)
 *   axisFmt: n => string,       // y-axis tick formatter (default: compact, 12K)
 *
 * Bands are separated by a 2px surface-colored line (unless a series opts out); labels inside a band only
 * when they fit; hover anywhere in the plot for a crosshair readout of every
 * band at the nearest sample; drag to select a time range, double-click to
 * step back out; "Table" toggles a table of the same numbers.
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
  // A point's time as a reader should see it: a day, a bucket, or an instant.
  function pointTime(p) {
    const t = p.t.getTime();
    if (!p.span) return fullTime(t);
    const a = new Date(t - p.span / 2), b = new Date(t + p.span / 2);
    if (p.span >= DAY) return a.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) + ' (average)';
    return a.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric' }) + ' – ' +
      b.toLocaleTimeString(undefined, { hour: 'numeric' }) + ' (average)';
  }
  let clipSeq = 0;
  // '#rrggbb' a toward b by f (0..1).
  function mix(a, b, f) {
    const p = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
    if (!/^#[0-9a-f]{6}$/i.test(a) || !/^#[0-9a-f]{6}$/i.test(b)) return a;
    const x = p(a), y = p(b);
    return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * f).toString(16).padStart(2, '0')).join('');
  }

  window.stackedArea = function (root, opts) {
    // Mirroring hooks; each draw() points them at its own elements.
    const link = { hoverAt() {}, hoverEnd() {}, brushAt() {}, brushEnd() {} };
    const emit = (name, ...args) => opts[name] && opts[name](...args);
    const { title, fmt = n => n.toLocaleString(undefined, { maximumFractionDigits: 0 }), axisFmt = compact } = opts;
    const legendSeries = opts.series, series = opts.series.filter(s => !s.hidden);
    const points = opts.points.slice().sort((a, b) => a.t - b.t);
    root.textContent = '';
    root.classList.add('sa');

    const head = el('div', 'sa-head', root);
    const titleEl = el('div', 'sa-title', head);
    if (title instanceof Node) titleEl.appendChild(title); else titleEl.textContent = title;
    const tableBtn = el('button', 'sa-table-btn', head, 'Table');
    tableBtn.type = 'button';
    tableBtn.setAttribute('aria-expanded', 'false');

    // Legend: one entry per band, with its current value (top of stack first).
    const last = points[points.length - 1];
    const now = opts.latest || (last && last.v);
    const legend = el('div', 'sa-legend', root);
    if (opts.legendRows) legend.classList.add('sa-legend-rows');
    if (opts.legendGroups) {
      legend.classList.add('sa-legend-groups');
      legend.style.gridTemplateColumns = 'auto repeat(' + Math.max(...opts.legendGroups.map(g => g.keys.length)) + ', auto auto auto) 1fr';
      for (const g of opts.legendGroups) {
        const name = el('span', 'sa-legend-group', legend);
        if (g.badge) el('span', 'badge badge-' + g.badge, name, g.label); else name.textContent = g.label;
        for (const key of g.keys) {
          const s = legendSeries.find(x => x.key === key);
          if (!s) continue;
          const sw = el('span', 'sa-swatch', legend); sw.style.background = s.color;
          el('strong', null, legend, now ? fmt(now[s.key] || 0) : '—');
          const lab = el('span', 'sa-legend-label', legend);
          if (s.badge) el('span', 'badge badge-' + s.badge, lab, s.short ?? s.label); else lab.textContent = s.short ?? s.label;
          if (s.info) {
            const i = el('span', 'icon icon-info sa-info', lab);
            i.title = s.info;
            i.setAttribute('aria-label', s.info);
            i.setAttribute('role', 'img');
          }
        }
      }
    }
    if (!opts.legendGroups) for (const s of opts.legendBottomFirst ? legendSeries : legendSeries.slice().reverse()) {
      if (opts.legendFilter && !opts.legendFilter(s)) continue;
      const item = el('span', 'sa-legend-item', legend);
      const sw = el('span', 'sa-swatch', item); sw.style.background = s.color;
      el('strong', null, item, now ? fmt(now[s.key] || 0) : '—');
      el('span', 'sa-legend-label', item, s.label);
      if (s.info) {
        const i = el('span', 'icon icon-info sa-info', item);
        i.title = s.info;
        i.setAttribute('aria-label', s.info);
        i.setAttribute('role', 'img');
      }
      if (s.hidden) item.classList.add('sa-legend-hidden');
      if (s.control) item.appendChild(s.control);
    }

    if (opts.legendExtra) legend.appendChild(opts.legendExtra);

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
        el('td', null, r, pointTime(p));
        for (const s of series.slice().reverse()) el('td', null, r, fmt(p.v[s.key] || 0));
      }
    }

    if (points.length < 2) {
      el('div', 'sa-empty', plotWrap, 'Not enough history yet to draw a trend.');
      return link;
    }

    const stackOf = p => {
      let acc = 0;
      return series.map(s => { const y0 = acc; acc += p.v[s.key] || 0; return [y0, acc]; });
    };
    const [t0, t1] = opts.domain || [points[0].t.getTime(), last.t.getTime()];
    const yMaxRaw = Math.max(...points.map(p => series.reduce((a, s) => a + (p.v[s.key] || 0), 0)));
    const yStep = niceStep(yMaxRaw, 3);
    const yMax = Math.ceil(yMaxRaw / yStep) * yStep;

    let svgEl, W, H;
    function draw() {
      W = plotWrap.clientWidth; H = plotWrap.clientHeight || 150;
      if (!W) return;
      if (svgEl) svgEl.remove();
      svgEl = svg('svg', { width: W, height: H, role: 'img',
        'aria-label': (typeof title === 'string' ? title : root.querySelector('.sa-title').textContent) + ': ' + series.map(s => s.label + ' ' + fmt(now[s.key] || 0)).join(', ') });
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

      // Bands, bottom first; then a 2px surface line on each band's top edge, where wanted.
      // Clipped to the plot, so points just outside the domain carry the bands to its edges.
      const clipId = 'sa-clip-' + (++clipSeq);
      svg('rect', { x: M.left, y: 0, width: iw, height: M.top + ih },
        svg('clipPath', { id: clipId }, svg('defs', {}, svgEl)));
      const bands = svg('g', { 'clip-path': `url(#${clipId})` }, svgEl);
      const xs = dp.map(p => x(p.t.getTime()));
      // Each band is painted from its top edge down to the baseline, top band
      // first, so each lower band covers the one above. Abutting shapes would
      // leave an anti-aliased seam of background between them.
      const base = `${xs[xs.length - 1]},${y(0)} ${xs[0]},${y(0)}`;
      const topEdge = i => xs.map((xx, j) => `${xx},${y(stacks[j][i][1])}`).join(' ');
      // A run of bands joined by blend is painted as usual (its top band
      // stretched up to the plot's top), blurred vertically so neighbours fade
      // into each other, then clipped back to the run's real top edge. Below the
      // run, the lower bands cover the blur as they cover everything else.
      let blendGroup = null;
      // With a band selected the others are faded toward the surface (not made
      // transparent: each band is painted over the ones above it).
      const fillOf = s => opts.selected == null || s.key === opts.selected ? s.color : mix(s.color, SURFACE, 0.7);
      series.slice().reverse().forEach(s => {
        const i = series.indexOf(s);
        const inRun = s.blend || (i > 0 && series[i - 1].blend);
        if (!inRun) { blendGroup = null; return svg('polygon', { points: topEdge(i) + ' ' + base, fill: fillOf(s) }, bands); }
        if (!blendGroup) {  // the run's top band
          const fid = 'sa-blend-' + (++clipSeq), cid = 'sa-blendclip-' + clipSeq;
          const defs = svg('defs', {}, bands);
          const f = svg('filter', { id: fid, filterUnits: 'userSpaceOnUse', x: 0, y: -H, width: W, height: 3 * H }, defs);
          svg('feGaussianBlur', { stdDeviation: `0 ${Math.max(4, ih * 0.08)}` }, f);
          svg('polygon', { points: topEdge(i) + ' ' + base }, svg('clipPath', { id: cid }, defs));
          blendGroup = svg('g', { filter: `url(#${fid})` }, svg('g', { 'clip-path': `url(#${cid})` }, bands));
          svg('rect', { x: 0, y: -H, width: W, height: H + y(0), fill: s.color }, blendGroup);
        } else {
          svg('polygon', { points: topEdge(i) + ' ' + base, fill: s.color }, blendGroup);
        }
      });
      series.slice(0, -1).forEach((s, i) => {
        if (s.divider === false) return;
        svg('polyline', { points: xs.map((xx, j) => `${xx},${y(stacks[j][i][1])}`).join(' '),
          fill: 'none', stroke: SURFACE, 'stroke-width': opts.dividerWidth || 2, 'stroke-linejoin': 'round' }, bands);
      });

      // Only points inside the plot answer hover and carry the end labels.
      const inside = xs.map((xx, j) => j).filter(j => xs[j] >= M.left - 0.5 && xs[j] <= M.left + iw + 0.5);
      if (!inside.length) return;  // nothing to hover: link keeps its last (or no-op) hooks

      // Labels inside each band at its right end, only where they fit. The bands
      // stop at the last point unless one lies past the edge, and a label's ink
      // is chosen for its band, so it must not run onto the background.
      const li = inside[inside.length - 1];
      const lastSt = stacks[li];
      const bandRight = li < xs.length - 1 ? M.left + iw : xs[li];
      if (opts.bandLabels !== false) series.forEach((s, i) => {
        const [a, b] = lastSt[i];
        const hpx = y(a) - y(b);
        if (hpx < 15) return;
        const lab = svg('text', { x: bandRight - 6, y: (y(a) + y(b)) / 2 + 4, 'text-anchor': 'end',
          class: 'sa-band-label', fill: inkFor(s.color) }, svgEl);
        lab.textContent = s.label;
        if (lab.getComputedTextLength() > bandRight - M.left - 12) lab.remove();
      });

      // Crosshair, brush, and the hit area that drives both.
      const cross = svg('line', { y1: M.top, y2: M.top + ih, class: 'sa-cross', visibility: 'hidden' }, svgEl);
      const brush = svg('rect', { y: M.top, height: ih, class: 'sa-brush', visibility: 'hidden' }, svgEl);
      const hit = svg('rect', { x: M.left, y: M.top, width: iw, height: ih, fill: 'transparent', class: 'sa-hit' }, svgEl);
      const nearest = px => {
        let bi = inside[0], bd = Infinity;
        for (const j of inside) { const d = Math.abs(xs[j] - px); if (d < bd) { bd = d; bi = j; } }
        return bi;
      };
      const show = j => {
        cross.setAttribute('x1', xs[j]); cross.setAttribute('x2', xs[j]);
        cross.setAttribute('visibility', 'visible');
        tip.textContent = '';
        el('div', 'sa-tip-time', tip, pointTime(dp[j]));
        for (const s of series.slice().reverse()) {
          if (opts.tipSkipZero && !dp[j].v[s.key]) continue;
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
      const px = e => Math.max(M.left, Math.min(M.left + iw, e.clientX - svgEl.getBoundingClientRect().left));
      const tAt = xx => t0 + ((xx - M.left) / iw) * (t1 - t0);
      const clampX = t => Math.max(M.left, Math.min(M.left + iw, x(t)));
      const setBrush = (a, b) => {
        brush.setAttribute('x', Math.min(a, b));
        brush.setAttribute('width', Math.abs(b - a));
        brush.setAttribute('visibility', 'visible');
      };
      const endBrush = () => brush.setAttribute('visibility', 'hidden');
      Object.assign(link, {
        hoverAt: t => show(nearest(x(t))),
        hoverEnd: hide,
        brushAt: (a, b) => { hide(); setBrush(clampX(a), clampX(b)); },
        brushEnd: endBrush,
      });

      let dragFrom = null;
      hit.addEventListener('pointerdown', e => {
        if (!opts.onBrush || e.button !== 0) return;
        dragFrom = px(e);
        hit.setPointerCapture(e.pointerId);
      });
      hit.addEventListener('pointermove', e => {
        const at = px(e);
        if (dragFrom === null) {
          const j = nearest(at);
          show(j);
          return emit('onHover', dp[j].t.getTime());
        }
        hide();
        setBrush(dragFrom, at);
        emit('onBrushMove', tAt(Math.min(dragFrom, at)), tAt(Math.max(dragFrom, at)));
      });
      hit.addEventListener('pointerup', e => {
        if (dragFrom === null) return;
        const a = dragFrom, b = px(e);
        dragFrom = null;
        endBrush();
        emit('onBrushMove', null);
        if (Math.abs(b - a) >= 8) return opts.onBrush(tAt(Math.min(a, b)), tAt(Math.max(a, b)));
        if (opts.onPick) {  // a click: the band under the pointer at the nearest sample
          const j = nearest(b);
          const v = (M.top + ih - (e.clientY - svgEl.getBoundingClientRect().top)) / ih * yMax;
          const i = stacks[j].findIndex(([lo, hi]) => hi > lo && v >= lo && v < hi);
          opts.onPick(i < 0 ? null : series[i].key);
        }
      });
      hit.addEventListener('pointercancel', () => { dragFrom = null; endBrush(); emit('onBrushMove', null); });
      hit.addEventListener('pointerleave', () => { if (dragFrom === null) { hide(); emit('onHover', null); } });
      hit.addEventListener('dblclick', () => emit('onReset'));
    }

    draw();
    new ResizeObserver(() => { if (plotWrap.clientWidth !== W) draw(); }).observe(plotWrap);
    return link;
  };
})();
