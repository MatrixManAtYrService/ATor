/* ATor dashboard logic */

let allRows = [], filtered = [], sortCol = 'live_seeders', sortDir = 'asc';
let currentTab = 'states';  // 'states' | 'transitions'

/* Page state in the URL fragment, so views can be linked:
   chart range (range | from,to), every filter, the sort, the tab, auto-refresh (ar). */
function urlParams() { return new URLSearchParams(location.hash.slice(1)); }
function setUrlParams(changes) {
  const q = urlParams();
  for (const [k, v] of Object.entries(changes)) {
    if (v === null || v === undefined || v === '' || v === false) q.delete(k); else q.set(k, v === true ? '1' : v);
  }
  const hash = q.toString().replace(/%3A/gi, ':').replace(/%2C/gi, ',');
  if (('#' + hash) !== (location.hash || '#'))
    history.replaceState(null, '', location.pathname + location.search + (hash ? '#' + hash : ''));
}
// URL key -> filter control
const FILTER_KEYS = { q: 'f-search', danger: 'f-danger', source: 'f-source', type: 'f-type',
  min: 'f-min', max: 'f-max', smin: 'f-anna-min', smax: 'f-anna-max' };
function filtersFromUrl() {
  const q = urlParams();
  for (const [k, id] of Object.entries(FILTER_KEYS)) document.getElementById(id).value = q.get(k) || '';
  const [col, dir] = (q.get('sort') || '').split(':');
  if (col) { sortCol = col; sortDir = dir === 'desc' ? 'desc' : 'asc'; }
  else { sortCol = 'live_seeders'; sortDir = 'asc'; }
  const sel = document.getElementById('f-sort');
  const opt = { live_seeders: 'seeders', anna_score: 'anna', data_size_gb: 'size', change: 'change' }[sortCol];
  if (opt && [...sel.options].some(o => o.value === opt + '_' + sortDir)) sel.value = opt + '_' + sortDir;
  currentTab = (q.get('tab') === 'transitions' || q.get('tr') === '1') ? 'transitions' : 'states';
  setBank('f-old', q.get('old'));
  setBank('f-new', q.get('new'));
  applyTab();
  document.getElementById('f-autorefresh').checked = q.get('ar') !== '0';
}
// Banks of status checkboxes (Transitions tab). In the URL: absent = all on,
// otherwise the ones that are on, comma separated ('none' when none are).
const bankBoxes = id => [...document.querySelectorAll('#' + id + ' input')];
const bankValues = id => new Set(bankBoxes(id).filter(b => b.checked).map(b => b.value));
function setBank(id, param) {
  const on = param ? new Set(param.split(',')) : null;
  for (const b of bankBoxes(id)) b.checked = !on || on.has(b.value);
}
function bankToUrl(id) {
  const on = bankBoxes(id).filter(b => b.checked).map(b => b.value);
  return on.length === bankBoxes(id).length ? null : on.length ? on.join(',') : 'none';
}

function filtersToUrl() {
  const changes = {};
  for (const [k, id] of Object.entries(FILTER_KEYS)) changes[k] = document.getElementById(id).value;
  changes.sort = (sortCol === 'live_seeders' && sortDir === 'asc') ? null : sortCol + ':' + sortDir;
  changes.tab = currentTab === 'transitions' ? 'transitions' : null;
  changes.old = bankToUrl('f-old');
  changes.new = bankToUrl('f-new');
  changes.tr = null;
  changes.ar = document.getElementById('f-autorefresh').checked ? null : '0';
  setUrlParams(changes);
}
const PAGE = 300;
let shown = 0;
let bulkSelected = [];

function prepRows(rows) {
  return rows.map(r => {
    if (r.live_seeders <= 0 && r.live_leechers > 0) r.swarm_state = 'fragment';
    else if (r.live_seeders > 0 && r.live_leechers > r.live_seeders) r.swarm_state = 'supply-limited';
    else if (r.live_seeders > 0) r.swarm_state = 'stable';
    else r.swarm_state = 'gone';
    return r;
  });
}

let currentStats = null;
function showSnapshot(d) {
  allRows = prepRows(d.rows);
  currentStats = d.stats;
  document.getElementById('h-total').textContent = d.stats.total.toLocaleString();
  document.getElementById('h-time').textContent = timeAgo(d.stats.scrape_time);
  showAsOf(d.stats.scrape_time, d.source);
  renderTrendCharts(d.stats);
}

async function init() {
  try {
    const d = await loadSwarmData();
    showSnapshot(d);

    const sources = [...new Set(allRows.map(r => r.source))].sort();
    const sel = document.getElementById('f-source');
    sources.forEach(src => { const o = document.createElement('option'); o.value = src; o.textContent = src; sel.appendChild(o); });

    filtersFromUrl();
    window.addEventListener('hashchange', () => { filtersFromUrl(); onTransitionsToggle(); onAutoRefreshToggle(); });
    onAutoRefreshToggle();

    document.getElementById('loading').style.display = 'none';
    document.getElementById('table-wrap').style.display = '';
    render();
  } catch (e) {
    document.getElementById('loading').innerHTML =
      '<div style="color:var(--red)">Failed to load data: ' + e.message +
      '</div><div style="margin-top:8px">Make sure swarm_triage.json is in the same directory.</div>';
  }
}

function render() {
  const danger = document.getElementById('f-danger').value;
  const source = document.getElementById('f-source').value;
  const type = document.getElementById('f-type').value;
  const minGB = parseFloat(document.getElementById('f-min').value) || 0;
  const maxGB = parseFloat(document.getElementById('f-max').value) || Infinity;
  const annaMin = parseFloat(document.getElementById('f-anna-min').value);
  const annaMax = parseFloat(document.getElementById('f-anna-max').value);
  const hasAnnaMin = !isNaN(annaMin);
  const hasAnnaMax = !isNaN(annaMax);
  const search = document.getElementById('f-search').value.toLowerCase();

  const tr = transitionsActive();
  const trTab = currentTab === 'transitions';
  const oldPick = bankValues('f-old');
  const newPick = bankValues('f-new');
  filtered = allRows.filter(r => {
    if (trTab) {
      // The Transitions tab has its own two filters and ignores the States ones.
      const t = tr && transitions.map.get(r.btih);
      return !!t && t.old !== t.new && oldPick.has(t.old) && newPick.has(t.new);
    }
    if (danger && r.danger !== danger) return false;
    if (source && r.source !== source) return false;
    if (type === 'content' && r.is_metadata) return false;
    if (type === 'metadata' && !r.is_metadata) return false;
    if (r.data_size_gb < minGB || r.data_size_gb > maxGB) return false;
    if (hasAnnaMin && (r.anna_score < 0 || r.anna_score < annaMin)) return false;
    if (hasAnnaMax && (r.anna_score < 0 || r.anna_score > annaMax)) return false;
    if (search && !r.name.toLowerCase().includes(search)) return false;
    return true;
  });

  const dOrder = { dead: 0, critical: 1, endangered: 2, healthy: 3, unknown: 4 };
  filtered.sort((a, b) => {
    let va, vb;
    switch (sortCol) {
      case 'danger':
        if (tr) { va = dOrder[transitions.map.get(a.btih).new] ?? 4; vb = dOrder[transitions.map.get(b.btih).new] ?? 4; break; }
        va = dOrder[a.danger] ?? 4; vb = dOrder[b.danger] ?? 4; break;
      case 'old_danger':
        if (!tr) { va = vb = 0; break; }
        va = dOrder[transitions.map.get(a.btih).old] ?? 4; vb = dOrder[transitions.map.get(b.btih).old] ?? 4; break;
      case 'change':
        va = a.live_seeders >= 0 ? a.live_seeders - (a.prev_seeders !== undefined ? a.prev_seeders : a.live_seeders) : -1e9;
        vb = b.live_seeders >= 0 ? b.live_seeders - (b.prev_seeders !== undefined ? b.prev_seeders : b.live_seeders) : -1e9;
        break;
      case 'source': case 'name':
        va = a[sortCol]; vb = b[sortCol];
        return sortDir === 'asc' ? va.localeCompare(vb) : vb.localeCompare(va);
      case 'swarm_state':
        var sOrder = { 'supply-limited': 0, fragment: 1, stable: 2, gone: 3 };
        va = sOrder[a.swarm_state] ?? 3; vb = sOrder[b.swarm_state] ?? 3;
        break;
      case 'delta':
        va = a.live_seeders >= 0 ? a.live_seeders - a.old_seeders : null;
        vb = b.live_seeders >= 0 ? b.live_seeders - b.old_seeders : null;
        break;
      default: va = a[sortCol]; vb = b[sortCol];
    }
    if (va === null || va === undefined || !Number.isFinite(va)) {
      va = sortDir === 'asc' ? Infinity : -Infinity;
    }
    if (vb === null || vb === undefined || !Number.isFinite(vb)) {
      vb = sortDir === 'asc' ? Infinity : -Infinity;
    }
    return sortDir === 'asc' ? va - vb : vb - va;
  });

  document.getElementById('count-line').textContent = tr
    ? 'Showing ' + filtered.length.toLocaleString() + ' torrents whose status changed between ' +
      transitions.fromLabel + ' and ' + transitions.toLabel
    : trTab ? (transitions.view ? 'Comparing statuses at the start and end of the range…' : '')
    : 'Showing ' + filtered.length.toLocaleString() + ' of ' + allRows.length.toLocaleString() + ' torrents';
  document.getElementById('th-old-status').hidden = !tr;
  document.getElementById('th-status-label').textContent = tr ? 'New status' : 'Status';
  filtersToUrl();

  document.querySelectorAll('th').forEach(th => th.classList.remove('sort-asc', 'sort-desc'));
  document.querySelectorAll('th').forEach(th => {
    if (th.dataset.col === sortCol) th.classList.add(sortDir === 'asc' ? 'sort-asc' : 'sort-desc');
  });

  shown = 0;
  document.getElementById('tbody').innerHTML = '';
  renderPage();
}

function renderPage() {
  const tbody = document.getElementById('tbody');
  const end = Math.min(shown + PAGE, filtered.length);
  let h = '';
  for (let i = shown; i < end; i++) {
    const r = filtered[i];
    const prev = r.prev_seeders !== undefined ? r.prev_seeders : r.live_seeders;
    const chg = r.live_seeders >= 0 ? r.live_seeders - prev : null;
    const chgHtml = chg === null ? '\u2014' : chg < 0 ? '<span class="delta-neg">' + chg + '</span>' : chg > 0 ? '<span class="delta-pos">+' + chg + '</span>' : '<span class="delta-zero">\u00B10</span>';
    const bl = r.live_seeders >= 0 ? r.live_seeders - r.old_seeders : null;
    const blHtml = bl === null ? '' : bl < 0 ? '<span class="delta-neg">' + bl + '</span>' : bl > 0 ? '<span class="delta-pos">+' + bl + '</span>' : '<span class="delta-zero">\u00B10</span>';
    var swarmBadge = { fragment: 'badge-fragment', 'supply-limited': 'badge-supply', stable: 'badge-stable', gone: 'badge-gone' }[r.swarm_state] || '';
    var swarmLabel = { fragment: 'fragments', 'supply-limited': 'need seeds', stable: 'stable', gone: 'gone' }[r.swarm_state] || '\u2014';
    const t = transitionsActive() && transitions.map.get(r.btih);
    const badge = d => '<span class="badge badge-' + d + '">' + d + '</span>';
    h += '<tr class="danger-' + (t ? t.new : r.danger) + (t ? ' jump-row' : '') + '" data-i="' + i + '"' +
      (t ? ' title="Show this torrent on the States tab"' : '') + '>' +
      (t ? '<td>' + badge(t.old) + '</td><td>' + badge(t.new) + '</td>' : '<td>' + badge(r.danger) + '</td>') +
      '<td>' + (r.live_seeders >= 0 ? r.live_seeders : '\u2014') + '</td>' +
      '<td>' + chgHtml + '</td>' +
      '<td>' + (r.live_leechers >= 0 ? r.live_leechers : '\u2014') + '</td>' +
      '<td><span class="badge ' + swarmBadge + '">' + swarmLabel + '</span></td>' +
      '<td>' + r.old_seeders + ' ' + blHtml + '</td>' +
      '<td>' + r.data_size_gb + '</td>' +
      '<td>' + (r.anna_score >= 0 ? r.anna_score.toFixed(1) : '\u2014') + '</td>' +
      '<td>' + esc(String(r.source ?? '')) + '</td>' +
      '<td class="name-col" title="' + esc(r.name) + '">' + esc(r.name) + '</td>' +
      '<td><button class="mag" onclick="cpMag(this,' + i + ')">copy</button></td>' +
      '</tr>';
  }
  tbody.insertAdjacentHTML('beforeend', h);
  shown = end;
}

function setSort(col) {
  if (sortCol === col) {
    sortDir = sortDir === 'asc' ? 'desc' : 'asc';
  } else {
    sortCol = col;
    sortDir = 'asc';
  }
  render();
}

document.getElementById('f-sort').addEventListener('change', function () {
  const v = this.value.split('_');
  sortCol = { seeders: 'live_seeders', anna: 'anna_score', size: 'data_size_gb', change: 'change' }[v[0]] || v[0];
  sortDir = v[1];
  render();
});

function cpMag(btn, idx) {
  const r = filtered[idx];
  if (r && r.magnet) {
    navigator.clipboard.writeText(r.magnet).then(() => {
      btn.textContent = '\u2713'; btn.classList.add('ok');
      setTimeout(() => { btn.textContent = 'copy'; btn.classList.remove('ok'); }, 1500);
    });
  }
}

function exportMagnets() {
  const m = filtered.filter(r => r.magnet).map(r => r.magnet).join('\n');
  dl('anna_magnets.txt', m, 'text/plain');
}

function exportCSV() {
  const tr = transitionsActive();
  if (tr) filtered.forEach(r => { const t = transitions.map.get(r.btih); r.old_status = t.old; r.new_status = t.new; });
  const cols = [...(tr ? ['old_status', 'new_status'] : []), 'btih', 'danger', 'live_seeders', 'prev_seeders', 'live_leechers', 'old_seeders', 'data_size_gb', 'anna_score', 'source', 'name', 'magnet'];
  let c = cols.join(',') + '\n';
  filtered.forEach(r => {
    c += cols.map(k => { let v = r[k]; return typeof v === 'string' && (v.includes(',') || v.includes('"')) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(',') + '\n';
  });
  dl('anna_triage.csv', c, 'text/csv');
}

/* Bulk Seed Generator */
function generateBulk() {
  const spaceVal = parseFloat(document.getElementById('bulk-space').value);
  if (!spaceVal || spaceVal <= 0) { alert('Enter your available space'); return; }
  const unit = document.getElementById('bulk-unit').value;
  const budgetGB = unit === 'tb' ? spaceVal * 1024 : spaceVal;
  const strategy = document.getElementById('bulk-strategy').value;
  const skipDead = document.getElementById('bulk-skip-dead').checked;

  if (bulkSelected.length) { render(); }
  let candidates = filtered.filter(r => r.magnet && r.data_size_gb > 0);
  if (skipDead) candidates = candidates.filter(r => r.danger !== 'dead');

  const dOrder = { dead: 0, critical: 1, endangered: 2, healthy: 3, unknown: 4 };
  var sBonus = { 'supply-limited': -2, stable: 0, fragment: 5, gone: 10 };
  var jitter = function () { return (Math.random() - 0.5) * 3; };

  if (strategy === 'mixed-rescue') {
    const buckets = { dead: [], critical: [], endangered: [], healthy: [] };
    candidates.forEach(r => { if (buckets[r.danger]) buckets[r.danger].push(r); });
    Object.values(buckets).forEach(b => b.sort((a, b) =>
      (a.live_seeders + (sBonus[a.swarm_state] || 0)) - (b.live_seeders + (sBonus[b.swarm_state] || 0)) + jitter()
    ));
    const order = skipDead ? ['critical', 'endangered', 'healthy'] : ['critical', 'endangered', 'dead'];
    const indices = { dead: 0, critical: 0, endangered: 0, healthy: 0 };
    bulkSelected = [];
    let usedGB = 0, stuck = 0;
    while (stuck < order.length) {
      stuck = 0;
      for (const level of order) {
        const bucket = buckets[level];
        let added = false;
        while (indices[level] < bucket.length) {
          const r = bucket[indices[level]];
          indices[level]++;
          if (usedGB + r.data_size_gb <= budgetGB) {
            bulkSelected.push(r);
            usedGB += r.data_size_gb;
            added = true;
            break;
          }
        }
        if (!added) stuck++;
      }
    }
  } else {
    switch (strategy) {
      case 'danger-first':
        candidates.sort((a, b) => {
          const da = dOrder[a.danger] ?? 4, db = dOrder[b.danger] ?? 4;
          if (da !== db) return da - db;
          return (a.live_seeders + (sBonus[a.swarm_state] || 0)) - (b.live_seeders + (sBonus[b.swarm_state] || 0)) + jitter();
        });
        break;
      case 'anna-formula':
        candidates.sort((a, b) => {
          var sa = (sBonus[a.swarm_state] || 0), sb = (sBonus[b.swarm_state] || 0);
          if (sa !== sb) return sa - sb;
          var va = a.anna_score >= 0 ? a.anna_score : 1e9;
          var vb = b.anna_score >= 0 ? b.anna_score : 1e9;
          return va - vb + jitter();
        });
        break;
      case 'smallest-first':
        candidates.sort((a, b) => {
          var sa = (sBonus[a.swarm_state] || 0), sb = (sBonus[b.swarm_state] || 0);
          if (sa !== sb) return sa - sb;
          return a.data_size_gb - b.data_size_gb + jitter() * 0.5;
        });
        break;
      case 'biggest-impact':
        candidates.sort((a, b) => {
          var sa = (sBonus[a.swarm_state] || 0), sb = (sBonus[b.swarm_state] || 0);
          if (sa !== sb) return sa - sb;
          const da = dOrder[a.danger] ?? 4, db = dOrder[b.danger] ?? 4;
          if (da !== db) return da - db;
          return b.data_size_gb - a.data_size_gb + jitter();
        });
        break;
    }
    bulkSelected = [];
    let usedGB = 0;
    for (const r of candidates) {
      if (usedGB + r.data_size_gb > budgetGB) continue;
      bulkSelected.push(r);
      usedGB += r.data_size_gb;
    }
  }

  const totalGB = bulkSelected.reduce((s, r) => s + r.data_size_gb, 0);
  const counts = { dead: 0, critical: 0, endangered: 0, healthy: 0 };
  bulkSelected.forEach(r => { if (counts[r.danger] !== undefined) counts[r.danger]++; });

  document.getElementById('bulk-count').textContent = bulkSelected.length.toLocaleString();
  document.getElementById('bulk-size').textContent = totalGB >= 1024 ? (totalGB / 1024).toFixed(1) + ' TB' : totalGB.toFixed(1) + ' GB';
  document.getElementById('bulk-dead').textContent = counts.dead.toLocaleString();
  document.getElementById('bulk-crit').textContent = counts.critical.toLocaleString();
  document.getElementById('bulk-result').style.display = '';
  document.getElementById('bulk-clear-btn').style.display = '';
  document.getElementById('bulk-gen-btn').textContent = '\u21BB Reroll';

  const selectedBtihs = new Set(bulkSelected.map(r => r.btih));
  filtered = filtered.filter(r => selectedBtihs.has(r.btih));
  document.getElementById('count-line').textContent =
    'Showing ' + filtered.length.toLocaleString() + ' selected of ' + allRows.length.toLocaleString() + ' torrents (seed generator active)';
  document.getElementById('table-wrap').classList.add('bulk-filtered');
  shown = 0;
  document.getElementById('tbody').innerHTML = '';
  renderPage();
}

function clearBulk() {
  bulkSelected = [];
  document.getElementById('bulk-result').style.display = 'none';
  document.getElementById('bulk-clear-btn').style.display = 'none';
  document.getElementById('bulk-gen-btn').textContent = 'Generate';
  document.getElementById('table-wrap').classList.remove('bulk-filtered');
  render();
}

function downloadBulkMagnets() {
  if (!bulkSelected.length) return;
  const content = bulkSelected.map(r => '# ' + r.name + ' (' + r.data_size_gb + ' GB, ' + r.danger + ')\n' + r.magnet).join('\n\n');
  dl('ator_seed_pack.txt', content, 'text/plain');
}

function copyBulkMagnets() {
  if (!bulkSelected.length) return;
  const magnets = bulkSelected.map(r => r.magnet).join('\n');
  navigator.clipboard.writeText(magnets).then(() => {
    const btn = document.querySelector('.bulk-actions .btn:nth-child(2)');
    const orig = btn.textContent;
    btn.textContent = '\u2713 Copied!';
    setTimeout(() => btn.textContent = orig, 2000);
  });
}

document.querySelector('.table-wrap').addEventListener('scroll', function () {
  if (this.scrollTop + this.clientHeight >= this.scrollHeight - 300 && shown < filtered.length) renderPage();
});

init();

/* Trend charts in the header (replace the old count/TB badges). Bottom of the
   stack is the worst state, so "dead" reads straight off the axis. */
// Only dead vs. alive is a real boundary; the other thresholds are conventions,
// so only Dead gets a dividing line above it.
const STATUS_SERIES = [
  { key: 'dead', label: 'Dead', color: 'var(--st-dead)' },
  { key: 'critical', label: 'Critical', color: 'var(--st-critical)', divider: false },
  { key: 'endangered', label: 'Endangered', color: 'var(--st-endangered)', divider: false },
  { key: 'healthy', label: 'Healthy', color: 'var(--st-healthy)' },
];

let trendHashListener = null;
async function renderTrendCharts(current) {
  const css = getComputedStyle(document.documentElement);
  const resolve = c => c.startsWith('var(') ? css.getPropertyValue(c.slice(4, -1)).trim() : c;
  const series = STATUS_SERIES.map(s => ({ ...s, color: resolve(s.color) }));
  const tb = n => n.toLocaleString(undefined, { maximumFractionDigits: 0 }) + ' TB';
  const lastMs = new Date(current.scrape_time).getTime();

  let source;
  try {
    source = await parquetTrendSource(lastMs);
  } catch (e) {
    console.warn('trend charts: falling back to history.jsonl', e);
  }
  if (!source) source = await jsonlTrendSource(current);
  const firstMs = source.first;

  // The view is a stack: a range button replaces it, a drag pushes onto it,
  // "Zoom out" (or a double-click on a chart) pops it.
  const DAYMS = 864e5;
  const ranges = [['1D', DAYMS], ['1W', 7 * DAYMS], ['1M', 30 * DAYMS], ['6M', 182 * DAYMS]]
    .filter(([, ms]) => lastMs - firstMs > ms).concat([['All', lastMs - firstMs]]);
  const preset = (label, ms) => ({ label, from: Math.max(firstMs, lastMs - ms), to: lastMs });
  let stack = [preset('All', lastMs - firstMs)];

  const bar = document.getElementById('range-bar');
  const zoom = document.getElementById('range-zoom');
  bar.textContent = '';
  const buttons = ranges.map(([label, ms]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.addEventListener('click', () => { stack = [preset(label, ms)]; show(); });
    bar.appendChild(b);
    return [label, b];
  });
  bar.hidden = ranges.length < 2;
  const zoomOut = () => { if (stack.length > 1) stack.pop(); else stack = [preset('All', lastMs - firstMs)]; show(); };
  document.getElementById('range-zoom-out').onclick = zoomOut;

  const fmtEdge = (t, withTime) => new Date(t).toLocaleString(undefined, withTime
    ? { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }
    : { month: 'short', day: 'numeric', year: 'numeric' });

  let ticket = 0;
  // The view lives in the URL fragment so it can be linked: #range=1W (relative
  // to the latest scrape whenever it's opened) or #from=…&to=… (fixed instants).
  // Updated in place, so Back still leaves the page rather than stepping zooms.
  const isoMin = t => new Date(Math.round(t / 6e4) * 6e4).toISOString().replace(/:00\.000Z$/, 'Z');
  function writeHash(view) {
    setUrlParams(view.custom ? { range: null, from: isoMin(view.from), to: isoMin(view.to) }
      : { range: view.label === 'All' ? null : view.label, from: null, to: null });
  }
  function readHash() {
    const q = urlParams();
    const r = ranges.find(([label]) => label === q.get('range'));
    if (r) return [preset(r[0], r[1])];
    const from = Date.parse(q.get('from')), to = Date.parse(q.get('to'));
    if (from < to) return [preset('All', lastMs - firstMs), { label: 'custom', custom: true, from, to }];
    return null;
  }
  stack = readHash() || stack;
  if (trendHashListener) window.removeEventListener('hashchange', trendHashListener);
  trendHashListener = () => { stack = readHash() || [preset('All', lastMs - firstMs)]; show(); };
  window.addEventListener('hashchange', trendHashListener);

  async function show() {
    const view = stack[stack.length - 1];
    writeHash(view);
    setTrendView(view.label === 'All' && !view.custom ? null : view, lastMs, source);
    for (const [l, b] of buttons) b.setAttribute('aria-pressed', String(!view.custom && l === view.label));
    zoom.hidden = !view.custom;
    if (view.custom) {
      const withTime = view.to - view.from < 3 * DAYMS;
      document.getElementById('range-zoom-label').textContent =
        fmtEdge(view.from, withTime) + ' – ' + fmtEdge(view.to, withTime);
    }
    const mine = ++ticket;
    const rows = await source.rows(view.from, view.to);
    if (mine !== ticket) return;  // a later click won
    const pts = pick => rows.map(r => ({ t: new Date(r.t), span: r.span, v: pick(r) }));
    const common = {
      series, domain: [view.from, view.to],
      onBrush: (from, to) => { stack.push({ label: 'custom', custom: true, from, to }); show(); },
      onReset: zoomOut,
    };
    // Both charts share a time axis; hovering or dragging in one shows in the other.
    let ca, cb;
    const mirror = other => ({
      onHover: t => { const o = other(); if (o) t === null ? o.hoverEnd() : o.hoverAt(t); },
      onBrushMove: (from, to) => { const o = other(); if (o) from === null ? o.brushEnd() : o.brushAt(from, to); },
    });
    ca = stackedArea(document.getElementById('chart-torrents'), {
      ...common, ...mirror(() => cb), title: 'Torrents by status',
      latest: { dead: current.dead, critical: current.critical, endangered: current.endangered, healthy: current.healthy },
      points: pts(r => ({ dead: r.dead, critical: r.critical, endangered: r.endangered, healthy: r.healthy })),
    });
    cb = stackedArea(document.getElementById('chart-tb'), {
      ...common, ...mirror(() => ca), title: 'Data by status (TB)', fmt: tb,
      latest: { dead: current.dead_tb, critical: current.critical_tb, endangered: current.endangered_tb, healthy: current.healthy_tb },
      points: pts(r => ({ dead: r.dead_tb, critical: r.critical_tb, endangered: r.endangered_tb, healthy: r.healthy_tb })),
    });
  }
  show();
}

const STATUS_COLS = 'dead::DOUBLE dead, critical::DOUBLE critical, endangered::DOUBLE endangered, healthy::DOUBLE healthy, ' +
  'dead_tb, critical_tb, endangered_tb, healthy_tb';
const HOURMS = 36e5;

// Each view is a query against the finest tier that covers it: hourly for the
// last 7 days, 6-hourly for the last 90, daily for everything. Buckets are
// plotted at their middle; the current (incomplete) bucket is left out and the
// latest hourly row stands for "now". One bucket either side of the view is
// included so the bands reach its edges.
async function parquetTrendSource(lastMs) {
  const db = await import(SITE_ROOT + 'js/db.js');
  const base = await db.parquetBase();
  if (!base) return null;
  // ?v= ties each file to this snapshot, so a refresh never reads stale bytes.
  const pq = name => `read_parquet('${base}${name}?v=${lastMs}')`;
  const T = { hourly: pq('status_hourly.parquet'), six: pq('status_sixhourly.parquet'), daily: pq('status_daily.parquet') };
  const [ext] = await db.query(`select
      (select epoch_ms(min(day)::TIMESTAMP)::DOUBLE from ${T.daily}) as first_day,
      (select epoch_ms(min(ts))::DOUBLE from ${T.six}) as first_six,
      (select epoch_ms(min(ts))::DOUBLE from ${T.hourly}) as first_hour`);
  // Hourly rows are stamped with their hour's start, but the latest one is the
  // current snapshot: plot it at the scrape time so the bands reach "now".
  const hourlyT = `case when ts = (select max(ts) from ${T.hourly}) then ${lastMs}::DOUBLE else epoch_ms(ts)::DOUBLE end`;
  const latestHourly = `(select ${hourlyT} t, 0::DOUBLE span, ${STATUS_COLS} from ${T.hourly} order by ts desc limit 1)`;
  return {
    first: ext.first_day,
    // Every torrent's seeders in the stored bucket containing ms (else the nearest),
    // from the finest tier holding it: { label, seeders: Map(btih -> seeders or null) }.
    async statusAt(ms) {
      const t = pq('torrents.parquet');
      let b, sql, label;
      if (ms >= ext.first_hour - HOURMS) {
        [b] = await db.query(`select epoch_ms(ts)::DOUBLE t from ${T.hourly}
                              order by (epoch_ms(ts) <= ${ms} and ${ms} < epoch_ms(ts) + ${HOURMS}) desc, abs(epoch_ms(ts) - ${ms}) limit 1`);
        sql = `select t.btih, x.seeders::DOUBLE s from ${pq('hourly.parquet')} x join ${t} t using (tid)
               where epoch_ms(x.ts) = ${b.t}`;
        label = new Date(b.t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      } else if (ms >= ext.first_six) {
        [b] = await db.query(`select epoch_ms(ts)::DOUBLE t, strftime(ts, '%Y-%m') m from ${T.six}
                              order by (epoch_ms(ts) <= ${ms} and ${ms} < epoch_ms(ts) + ${6 * HOURMS}) desc,
                                       abs(epoch_ms(ts + interval 3 hour) - ${ms}) limit 1`);
        sql = `select t.btih, round(x.seeders_avg)::DOUBLE s from ${pq(`sixhourly/${b.m}.parquet`)} x
               join ${t} t using (tid) where epoch_ms(x.ts) = ${b.t}`;
        label = new Date(b.t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric' }) + '–' +
          new Date(b.t + 6 * HOURMS).toLocaleTimeString(undefined, { hour: 'numeric' }) + ' (average)';
      } else {
        [b] = await db.query(`select epoch_ms(day::TIMESTAMP)::DOUBLE t, year(day)::INTEGER y from ${T.daily}
                              order by (epoch_ms(day::TIMESTAMP) <= ${ms} and ${ms} < epoch_ms(day::TIMESTAMP) + ${24 * HOURMS}) desc,
                                       abs(epoch_ms(day::TIMESTAMP + interval 12 hour) - ${ms}) limit 1`);
        sql = `select t.btih, round(x.seeders_avg)::DOUBLE s from ${pq(`daily/${b.y}.parquet`)} x
               join ${t} t using (tid) where epoch_ms(x.day::TIMESTAMP) = ${b.t}`;
        label = new Date(b.t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) + ' (average)';
      }
      const rows = await db.query(sql);
      return { label, seeders: new Map(rows.map(r => [r.btih, r.s])) };
    },
    rows(from, to) {
      const len = to - from;
      let sql;
      if (from >= ext.first_hour - HOURMS && len <= 8 * 864e5) {
        sql = `select ${hourlyT} t, 0::DOUBLE span, ${STATUS_COLS} from ${T.hourly}`;
        return db.query(`select * from (${sql}) where t between ${from - HOURMS} and ${to + HOURMS} order by t`);
      }
      const [bucket, q] = (from >= ext.first_six && len <= 120 * 864e5)
        ? [6 * HOURMS, `select epoch_ms(ts + interval 3 hour)::DOUBLE t, ${6 * HOURMS}::DOUBLE span, ${STATUS_COLS} from ${T.six}
             where ts < (select time_bucket(interval 6 hour, max(ts)) from ${T.hourly})`]
        : [24 * HOURMS, `select epoch_ms(day::TIMESTAMP + interval 12 hour)::DOUBLE t, ${24 * HOURMS}::DOUBLE span, ${STATUS_COLS} from ${T.daily}
             where day < (select max(ts)::DATE from ${T.hourly})`];
      return db.query(`select * from (${q} union all ${latestHourly})
                       where t between ${from - bucket} and ${to + bucket} order by t`);
    },
  };
}

async function jsonlTrendSource(current) {
  let rows = [];
  try {
    const h = await loadHistoryText();
    rows = h.text.split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
  } catch (e) { /* no history: draw from the current snapshot alone */ }
  if (!rows.length || rows[rows.length - 1].scrape_time < current.scrape_time) rows.push(current);
  const all = rows.map(r => ({ ...r, t: new Date(r.scrape_time).getTime(), span: 0 }));
  return {
    first: all[0].t,
    // One sample either side of the view, so the bands reach its edges.
    rows: async (from, to) => {
      const i = Math.max(0, all.findIndex(r => r.t >= from) - 1);
      let j = all.findIndex(r => r.t > to);
      j = j < 0 ? all.length : j + 1;
      return all.slice(i, j);
    },
  };
}

/* "Transitions only": each torrent's status at the start of the chart's time
   range against its status at the end (the live snapshot when the range ends
   now), keeping only the torrents whose status differs. */
const transitions = { view: null, lastMs: 0, source: null, map: new Map(), key: '', ready: false, ticket: 0,
  fromLabel: '', toLabel: '' };
// 1d 2h 45m (zero parts left out; at least minutes)
function fmtInterval(ms) {
  let m = Math.round(ms / 6e4);
  const d = Math.floor(m / 1440); m -= d * 1440;
  const h = Math.floor(m / 60); m -= h * 60;
  return [d && d + 'd', h && h + 'h', (m || (!d && !h)) && m + 'm'].filter(Boolean).join(' ');
}
const statusOf = s => (s === null || s === undefined || s < 0) ? 'unknown'
  : s === 0 ? 'dead' : s <= 2 ? 'critical' : s <= 5 ? 'endangered' : 'healthy';

function transitionsActive() {
  return transitions.ready && !!transitions.view && currentTab === 'transitions';
}

function setTrendView(view, lastMs, source) {
  const can = !!(source && source.statusAt);
  Object.assign(transitions, { view: can ? view : null, lastMs, source });
  // The Transitions tab compares a range's start and end, so it needs one.
  const tab = document.getElementById('tab-transitions');
  const on = can && !!view;
  tab.disabled = !on;
  tab.textContent = 'Transitions (' + (on ? 'selected interval: ' + fmtInterval(view.to - view.from)
    : 'select a time interval') + ')';
  tab.title = !can ? 'Needs the history store, which this data source does not have'
    : on ? 'Torrents whose status changed during the selected time range'
    : 'Pick a time range above (a range button, or drag across a chart)';
  if (!on && currentTab === 'transitions') { currentTab = 'states'; applyTab(); }
  onTransitionsToggle();
}

async function onTransitionsToggle() {
  const v = transitions.view;
  if (currentTab !== 'transitions' || !v) {
    transitions.ready = false;
    return render();
  }
  const key = v.from + '-' + v.to + '@' + transitions.lastMs;
  if (transitions.ready && transitions.key === key) return render();
  transitions.ready = false;
  const mine = ++transitions.ticket;
  render();  // shows 'Comparing…' while the queries run
  const endsNow = v.to >= transitions.lastMs - 30 * 6e4;
  const [a, b] = await Promise.all([transitions.source.statusAt(v.from), endsNow ? null : transitions.source.statusAt(v.to - 1)]);
  if (mine !== transitions.ticket) return;  // the range changed meanwhile
  transitions.map = new Map(allRows.map(r => [r.btih, {
    old: statusOf(a.seeders.get(r.btih)),
    new: b ? statusOf(b.seeders.get(r.btih)) : r.danger,
  }]));
  Object.assign(transitions, { key, ready: true, fromLabel: a.label, toLabel: b ? b.label : 'now' });
  render();
}

/* Auto-refresh: check for a new snapshot about a minute after the next scrape
   is due (~15 min after the last), then every 2 minutes until one arrives. New
   data redraws everything; relative ranges (1D, 1W…) move with it, dragged
   ranges stay put, and the filters stay as they are. */
const SCRAPE_EVERY = 15 * 6e4;
let refreshTimer = null;

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  if (!document.getElementById('f-autorefresh').checked || !currentStats) return;
  const due = new Date(currentStats.scrape_time).getTime() + SCRAPE_EVERY + 6e4;
  refreshTimer = setTimeout(refreshData, Math.max(2 * 6e4, due - Date.now()));
}

async function refreshData() {
  if (document.hidden) return;  // picked up again when the tab is shown
  try {
    const d = await loadSwarmData();
    if (d.stats.scrape_time > currentStats.scrape_time) {
      const wrap = document.querySelector('.table-wrap');
      const scroll = wrap.scrollTop;
      showSnapshot(d);
      render();
      wrap.scrollTop = scroll;
    }
  } catch (e) {
    console.warn('auto-refresh: could not fetch new data', e);
  }
  scheduleRefresh();
}

function onAutoRefreshToggle() {
  filtersToUrl();
  scheduleRefresh();
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden || !document.getElementById('f-autorefresh').checked || !currentStats) return;
  if (Date.now() > new Date(currentStats.scrape_time).getTime() + SCRAPE_EVERY + 6e4) refreshData();
});

/* States | Transitions tabs. The seed generator belongs to States; switching
   away clears any generated selection so the tables don't mix. */
function applyTab() {
  for (const name of ['states', 'transitions'])
    document.getElementById('tab-' + name).setAttribute('aria-selected', String(name === currentTab));
  document.getElementById('states-only').hidden = currentTab !== 'states';
  document.getElementById('states-controls').hidden = currentTab !== 'states';
  document.getElementById('transitions-controls').hidden = currentTab !== 'transitions';
}
let jumpFilled = false;  // States filters were filled in by a Transitions row click
function setTab(name) {
  if (name === currentTab) return;
  if (name === 'transitions' && jumpFilled) {
    for (const id of Object.values(FILTER_KEYS)) document.getElementById(id).value = '';
    jumpFilled = false;
  }
  currentTab = name;
  applyTab();
  if (bulkSelected.length) clearBulk();
  onTransitionsToggle();
}

/* "How to help" collapses to a slim tab; remembered in this browser. */
function setHelpCollapsed(collapsed) {
  document.getElementById('help-box').hidden = collapsed;
  document.getElementById('help-show').hidden = !collapsed;
  document.querySelector('.header-row').classList.toggle('help-collapsed', collapsed);
  try { localStorage.setItem('ator.helpCollapsed', collapsed ? '1' : '0'); } catch (e) { /* private mode */ }
}
try { if (localStorage.getItem('ator.helpCollapsed') === '1') setHelpCollapsed(true); } catch (e) { /* private mode */ }

/* On the Transitions tab, clicking a row opens States with filters drawn from
   that torrent: its name up to the first digit (the collection's prefix, e.g.
   'annas_archive_data__aacid__upload_files_magazines__'), its exact size as
   min and max GB, and its current status, source and type. That usually
   leaves just that torrent; clearing filters widens it from there. The jump gets its own
   history entry, so Back returns to the transitions list. */
document.getElementById('tbody').addEventListener('click', e => {
  if (currentTab !== 'transitions' || e.target.closest('button, a')) return;
  const tr = e.target.closest('tr[data-i]');
  const r = tr && filtered[+tr.dataset.i];
  if (!r) return;
  history.pushState(null, '', location.href);
  document.getElementById('f-search').value = r.name.match(/^\D*/)[0] || r.name;
  document.getElementById('f-danger').value = r.danger;
  document.getElementById('f-source').value = r.source;
  document.getElementById('f-type').value = r.is_metadata ? 'metadata' : 'content';
  document.getElementById('f-min').value = r.data_size_gb;
  document.getElementById('f-max').value = r.data_size_gb;
  for (const id of ['f-anna-min', 'f-anna-max']) document.getElementById(id).value = '';
  setTab('states');
  jumpFilled = true;
  document.querySelector('.tabs').scrollIntoView({ block: 'start', behavior: 'smooth' });
});
