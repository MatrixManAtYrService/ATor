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
  min: 'f-min', max: 'f-max' };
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
  const cs = document.getElementById('f-cohort');
  if (cs.options.length > 1) cs.value = [...cs.options].some(o => o.value === q.get('cohort')) ? q.get('cohort') : '';
  applyTab();
  document.getElementById('f-autorefresh').checked = q.get('ar') !== '0';
  plotSel.clear();
  (q.get('plot') || '').split(',').slice(0, MAX_LINES).forEach((id, slot) => {
    const r = id && allRows.find(x => x.btih.startsWith(id));
    if (r && !plotSel.has(r.btih)) plotSel.set(r.btih, slot);
  });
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
  if (document.getElementById('f-cohort').options.length > 1) changes.cohort = document.getElementById('f-cohort').value || null;
  changes.tr = null;
  changes.ar = document.getElementById('f-autorefresh').checked ? null : '0';
  // Each pick at its color slot's position (empty for a free slot), so a shared
  // link reproduces the colors too: plot=aa23af87ef,,272244372f
  const slots = [];
  for (const [b, i] of plotSel) slots[i] = b.slice(0, PLOT_ID_LEN);
  changes.plot = Array.from(slots, x => x || '').join(',');
  setUrlParams(changes);
}
const PAGE = 300;
let shown = 0;

// Days a torrent has been incomplete: Infinity if it has never been seen with a
// seeder (long term), whole days since its run at 0 seeders began otherwise;
// null when it isn't incomplete (or the data doesn't say).
function incompleteDays(r, nowMs) {
  if (r.danger === 'dead') return Infinity;
  if (r.danger !== 'lapsed' || !r.incomplete_since) return null;
  return Math.max(0, Math.floor((nowMs - Date.parse(r.incomplete_since)) / 864e5));
}

function prepRows(rows, scrapeTime) {
  const nowMs = Date.parse(scrapeTime);
  return rows.map(r => {
    r.incomplete_days = incompleteDays(r, nowMs);
    if (r.live_seeders <= 0 && r.live_leechers > 0) r.swarm_state = 'fragment';
    else if (r.live_seeders > 0 && r.live_leechers > r.live_seeders) r.swarm_state = 'supply-limited';
    else if (r.live_seeders > 0) r.swarm_state = 'stable';
    else r.swarm_state = 'gone';
    return r;
  });
}

let currentStats = null;
function showSnapshot(d) {
  allRows = prepRows(d.rows, d.stats.scrape_time);
  currentStats = d.stats;
  document.getElementById('h-total').textContent = d.stats.total.toLocaleString();
  document.getElementById('h-time').textContent = timeAgo(d.stats.scrape_time);
  showAsOf(d.stats.scrape_time, d.source, d.stats.tracker);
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
  const search = document.getElementById('f-search').value.toLowerCase();

  const tr = transitionsActive();
  const trTab = currentTab === 'transitions';
  const oldPick = bankValues('f-old');
  const newPick = bankValues('f-new');
  const cohort = cohortPick();  // By Last Seen: the list's "Last seed"
  const lastseen = chartView === 'lastseen';
  filtered = allRows.filter(r => {
    if (trTab) {
      // The Transitions tab has its own filters and ignores the States ones:
      // old/new status, or (By Last Seen) the month picked, as of the range's end.
      const t = tr && transitions.map.get(r.btih);
      if (!t || t.old === t.new) return false;
      return lastseen ? !cohort || t.cohort === cohort : oldPick.has(t.old) && newPick.has(t.new);
    }
    if (cohort && cohortOfRow(r) !== cohort) return false;
    if (danger && r.danger !== danger) return false;
    if (source && r.source !== source) return false;
    if (type === 'content' && r.is_metadata) return false;
    if (type === 'metadata' && !r.is_metadata) return false;
    if (r.data_size_gb < minGB || r.data_size_gb > maxGB) return false;
    if (search && !r.name.toLowerCase().includes(search)) return false;
    return true;
  });

  const dOrder = { dead: 0, lapsed: 1, critical: 2, endangered: 3, healthy: 4, unknown: 5 };
  filtered.sort((a, b) => {
    let va, vb;
    switch (sortCol) {
      case 'danger':
        if (tr) { va = dOrder[transitions.map.get(a.btih).new] ?? 5; vb = dOrder[transitions.map.get(b.btih).new] ?? 5; break; }
        va = dOrder[a.danger] ?? 5; vb = dOrder[b.danger] ?? 5; break;
      case 'old_danger':
        if (!tr) { va = vb = 0; break; }
        va = dOrder[transitions.map.get(a.btih).old] ?? 5; vb = dOrder[transitions.map.get(b.btih).old] ?? 5; break;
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
      case 'incomplete_days': {
        // ∞ above every number; torrents that aren't incomplete always last
        const v = r => r.incomplete_days === null ? null : r.incomplete_days === Infinity ? 1e12 : r.incomplete_days;
        va = v(a); vb = v(b); break;
      }
      case 'delta':
        va = a.live_seeders >= 0 ? a.live_seeders - a.old_seeders : null;
        vb = b.live_seeders >= 0 ? b.live_seeders - b.old_seeders : null;
        break;
      case 'live_seeders': case 'live_leechers':
        if (tr) {
          const k = sortCol === 'live_seeders' ? 's1' : 'l1';
          va = transitions.map.get(a.btih)[k]; vb = transitions.map.get(b.btih)[k];
          break;
        }
        va = a[sortCol]; vb = b[sortCol]; break;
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

  // Plotted torrents the States filters now hide are let go, rather than kept
  // plotted out of sight (taking up the 8 slots).
  if (!trTab) {
    const shownSet = new Set(filtered.map(r => r.btih));
    for (const b of [...plotSel.keys()]) if (!shownSet.has(b)) plotSel.delete(b);
  }

  document.getElementById('count-line').textContent = tr
    ? 'Showing ' + filtered.length.toLocaleString() + ' torrents whose status changed between ' +
      transitions.fromLabel + ' and ' + transitions.toLabel
    : trTab ? (transitions.view ? 'Comparing statuses at the start and end of the range…' : '')
    : 'Showing ' + filtered.length.toLocaleString() + ' of ' + allRows.length.toLocaleString() + ' torrents';
  document.getElementById('th-old-status').hidden = !tr;
  document.getElementById('th-plot').hidden = !plotColumn();
  updateClearPlotted();
  for (const col of ['change', 'incomplete_days', 'swarm_state', 'old_seeders', 'anna_score'])
    document.querySelector('th[data-col="' + col + '"]').hidden = tr;
  document.getElementById('th-status-label').textContent = tr ? 'New status' : 'Status';
  filtersToUrl();

  document.querySelectorAll('th').forEach(th => th.classList.remove('sort-asc', 'sort-desc'));
  document.querySelectorAll('th').forEach(th => {
    if (th.dataset.col === sortCol) th.classList.add(sortDir === 'asc' ? 'sort-asc' : 'sort-desc');
  });

  shown = 0;
  document.getElementById('tbody').innerHTML = '';
  renderPage();
  scheduleSeedHistory();
}

// A count at the start and end of a range: '6', or '2 → 6' when it changed.
// colored: green up / red down (seeders); leechers aren't better or worse, so plain.
function fromTo(a, b, colored) {
  const v = n => (n === null || n === undefined || n < 0) ? '\u2014' : String(n);
  if (v(a) === v(b)) return v(b);
  const cls = (colored && a >= 0 && b >= 0) ? (b > a ? 'delta-pos' : 'delta-neg') : 'transition-arrow';
  return '<span class="from-to">' + v(a) + ' <span class="' + cls + '">\u2192 ' + v(b) + '</span></span>';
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
    const badge = d => '<span class="badge badge-' + d + '">' + statusLabel(d) + '</span>';
    h += '<tr class="danger-' + (t ? t.new : r.danger) + (t ? ' jump-row' : '') + '" data-i="' + i + '"' +
      (t ? ' title="Show this torrent on the States tab"' : '') + '>' +
      (plotColumn() ? plotCell(r) : '') +
      (t ? '<td>' + badge(t.old) + '</td><td>' + badge(t.new) + '</td>' : '<td>' + badge(r.danger) + '</td>') +
      (t
        ? '<td>' + fromTo(t.s0, t.s1, true) + '</td><td>' + fromTo(t.l0, t.l1, false) + '</td>' +
          '<td>' + r.data_size_gb + '</td>'
        : '<td>' + (r.live_seeders >= 0 ? r.live_seeders : '\u2014') + '</td>' +
          '<td>' + chgHtml + '</td>' +
          '<td>' + (r.incomplete_days === Infinity ? '\u221e' : r.incomplete_days === null ? '-' : r.incomplete_days) + '</td>' +
          '<td>' + (r.live_leechers >= 0 ? r.live_leechers : '\u2014') + '</td>' +
          '<td><span class="badge ' + swarmBadge + '">' + swarmLabel + '</span></td>' +
          '<td>' + r.old_seeders + ' ' + blHtml + '</td>' +
          '<td>' + r.data_size_gb + '</td>' +
          '<td>' + (r.anna_score >= 0 ? r.anna_score.toFixed(1) : '\u2014') + '</td>') +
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
    c += cols.map(k => { let v = ['danger', 'old_status', 'new_status'].includes(k) ? statusLabel(r[k]) : r[k]; return typeof v === 'string' && (v.includes(',') || v.includes('"')) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(',') + '\n';
  });
  dl('anna_triage.csv', c, 'text/csv');
}

document.querySelector('.table-wrap').addEventListener('scroll', function () {
  if (this.scrollTop + this.clientHeight >= this.scrollHeight - 300 && shown < filtered.length) renderPage();
});

init();

/* Trend charts in the header (replace the old count/TB badges). Bottom of the
   stack is the worst state, so "incomplete" reads straight off the axis. */
// Only incomplete vs. seeded (no one has the whole torrent vs. someone does) is
// a real boundary; the other thresholds are conventions, so only the top of
// the two Incomplete bands gets a dividing line.
const STATUS_SERIES = [
  { key: 'dead', label: 'Incomplete (long term)', color: 'var(--st-dead)', divider: false,
    info: '0 seeders, and never seen with a seeder since data collection began on ' + DATA_SINCE + ': nobody is known to have the whole torrent' },
  { key: 'lapsed', label: 'Incomplete (transient)', color: 'var(--st-lapsed)',
    info: '0 seeders now, but seen with at least one seeder before' },
  { key: 'critical', label: 'Critical', color: 'var(--st-critical)', divider: false, blend: true, info: '1–2 seeders' },
  { key: 'endangered', label: 'Endangered', color: 'var(--st-endangered)', divider: false, blend: true, info: '3–5 seeders' },
  { key: 'healthy', label: 'Healthy', color: 'var(--st-healthy)', info: 'More than 5 seeders' },
];
// With per-count data: a discrete step for each seeder count, 1 to 5, then
// healthy split at 6-8 and 9+, one ramp from orange (1) through yellow (3) to
// green (9+). The key groups them under the status names used below.
const STEP_SERIES = (() => {
  const orange = [0xf1, 0x91, 0x00], yellow = [0xff, 0xe2, 0x55], green = [0x2e, 0x9e, 0x3d];  // --st-critical, --st-endangered, --st-healthy
  const lerp = (x, y, f) => '#' + x.map((v, j) => Math.round(v + (y[j] - v) * f).toString(16).padStart(2, '0')).join('');
  const band = (key, short, label, color, info) => ({ key, short, label, color, info, divider: false });
  const n = k => k + (k === 1 ? ' seeder' : ' seeders');
  return [
    { ...STATUS_SERIES[0], short: '' },
    { ...STATUS_SERIES[1], short: '' },
    band('s1', n(1), n(1), lerp(orange, yellow, 0), 'Critical: exactly 1 seeder'),
    band('s2', n(2), n(2), lerp(orange, yellow, 0.5), 'Critical: exactly 2 seeders'),
    band('s3', n(3), n(3), lerp(orange, yellow, 1), 'Endangered: exactly 3 seeders'),
    band('s4', n(4), n(4), lerp(yellow, green, 0.25), 'Endangered: exactly 4 seeders'),
    band('s5', n(5), n(5), lerp(yellow, green, 0.5), 'Endangered: exactly 5 seeders'),
    band('s6_8', '6–8 seeders', '6–8 seeders', lerp(yellow, green, 0.75), 'Healthy: 6 to 8 seeders'),
    { ...band('h9', '9+ seeders', '9+ seeders', 'var(--st-healthy)', 'Healthy: 9 or more seeders'), divider: true },
  ];
})();
const STEP_GROUPS = [
  { label: 'healthy', badge: 'healthy', keys: ['h9', 's6_8'] },
  { label: 'endangered', badge: 'endangered', keys: ['s5', 's4', 's3'] },
  { label: 'critical', badge: 'critical', keys: ['s2', 's1'] },
  { label: 'incomplete (transient)', badge: 'lapsed', keys: ['lapsed'] },
  { label: 'incomplete (long term)', badge: 'dead', keys: ['dead'] },
];

// Until the charts are drawn, their placeholders say what they're waiting on.
function trendStatus(msg, failed) {
  for (const id of ['chart-torrents']) {
    const el = document.getElementById(id);
    if (el.classList.contains('sa')) continue;  // already drawn
    el.innerHTML = '<div class="sa-empty' + (failed ? ' sa-failed' : '') + '">' +
      (failed ? '' : '<span class="mini-spinner"></span>') + esc(msg) + '</div>';
  }
}

let trendHashListener = null;
let chartMetric = 'torrents';  // 'torrents' | 'tb' (metric=tb in the URL)
// The top section's view: 'status' | 'lastseen' (chart=lastseen); By Last
// Seen's never-seeded band hidden (nonever=1).
let chartView = 'status', hideNever = false;
window.setChartView = () => {};  // replaced once the charts are up
function chartStateFromUrl() {
  const q = urlParams();
  chartMetric = q.get('metric') === 'tb' ? 'tb' : 'torrents';
  chartView = q.get('chart') === 'lastseen' ? 'lastseen' : 'status';
  hideNever = q.get('nonever') === '1';
}

/* Cohorts (By Last Seen): each missing torrent by when (UTC) it was last seen
   with a seeder, i.e. when its run at 0 seeders began. Finer the more recent,
   back from the latest scrape:
     6-hour chunks  the latest 4, back to that day's midnight   'hYYYY-MM-DDTHH'
     days           the 7 before those, back to their Monday    'dYYYY-MM-DD'
     weeks          the 4 before those (Monday to Sunday)       'wYYYY-MM-DD'
     months         everything before ('YYYY-MM'; the month the weeks start
                    in counts only its days before them)
   'never' if it has never been seen with one; 'seeded' for everything else
   (seeded now, or not scraped). The cohorts run from history's first to the
   latest, and each keeps its color whatever the view. */
const DAY = 864e5, SIX = DAY / 4;
let cohortMonths = [];  // every cohort key, oldest first (months, weeks, days, then 6-hour chunks)
let weeksFrom = 0, daysFrom = 0, sixFrom = 0;  // where each level starts (ms)
const monthOf = ms => new Date(ms).toISOString().slice(0, 7);
const dayOf = ms => Math.floor(ms / DAY) * DAY;
const mondayOf = ms => { const d = dayOf(ms); return d - ((new Date(d).getUTCDay() + 6) % 7) * DAY; };
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
const cohortOf = ms => ms >= sixFrom ? 'h' + new Date(Math.floor(ms / SIX) * SIX).toISOString().slice(0, 13)
  : ms >= daysFrom ? 'd' + isoDay(ms) : ms >= weeksFrom ? 'w' + isoDay(mondayOf(ms)) : monthOf(ms);
function setCohortMonths(firstMs, lastMs) {
  sixFrom = dayOf(Math.floor(lastMs / SIX) * SIX - 3 * SIX);
  daysFrom = mondayOf(sixFrom - 7 * DAY);
  weeksFrom = daysFrom - 4 * 7 * DAY;
  // Each level from where it starts, or where history does (not the time before it began).
  const levels = [
    [weeksFrom, t => Date.UTC(new Date(t).getUTCFullYear(), new Date(t).getUTCMonth() + 1, 1),
     t => Date.UTC(new Date(t).getUTCFullYear(), new Date(t).getUTCMonth(), 1)],
    [daysFrom, t => t + 7 * DAY, mondayOf],
    [sixFrom, t => t + DAY, dayOf],
    [lastMs + 1, t => t + SIX, t => Math.floor(t / SIX) * SIX],
  ];
  cohortMonths = [];
  let from = -Infinity;
  for (const [until, next, floor] of levels) {
    if (firstMs < until) for (let t = floor(Math.max(from, firstMs)); t < until; t = next(t))
      cohortMonths.push(cohortOf(Math.max(t, from)));
    from = until;
  }
  cohortMonths = [...new Set(cohortMonths)];
}
const fmtDay = (ms, o) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC', ...o });
const hhmm = ms => new Date(ms).toISOString().slice(11, 16);
// 'Dec 20, 12:00–18:00', 'Fri Dec 19', 'Week of Dec 14', 'Nov 2026', or for
// the month the weeks start in, its days before them: 'Nov 2026 (1–15)'.
function cohortLabel(k) {
  if (k.startsWith('h')) { const t = Date.parse(k.slice(1) + ':00Z'); return fmtDay(t) + ', ' + hhmm(t) + '–' + (hhmm(t + SIX) === '00:00' ? '24:00' : hhmm(t + SIX)); }
  if (k.startsWith('d')) return fmtDay(Date.parse(k.slice(1) + 'T00:00Z'), { weekday: 'short' });
  if (k.startsWith('w')) return 'Week of ' + fmtDay(Date.parse(k.slice(1) + 'T00:00Z'));
  const start = Date.parse(k + '-01T00:00Z');
  const name = new Date(start).toLocaleDateString(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' });
  return monthOf(weeksFrom) === k && weeksFrom > start ? name + ' (1–' + new Date(weeksFrom - DAY).getUTCDate() + ')' : name;
}
// What a cohort covers, for its ⓘ.
function cohortSpan(k) {
  const day = ms => fmtDay(ms, { year: 'numeric' });
  if (k.startsWith('h')) return cohortLabel(k) + ' UTC, ' + new Date(Date.parse(k.slice(1) + ':00Z')).getUTCFullYear();
  if (k.startsWith('d')) return day(Date.parse(k.slice(1) + 'T00:00Z')) + ' (UTC)';
  if (k.startsWith('w')) { const t = Date.parse(k.slice(1) + 'T00:00Z'); return day(t) + ' – ' + day(t + 6 * DAY); }
  if (monthOf(weeksFrom) === k && weeksFrom > Date.parse(k + '-01T00:00Z'))
    return cohortLabel(k) + ', before ' + day(weeksFrom) + ' (later days are in the weekly cohorts)';
  return cohortLabel(k);
}
// Dark (long gone) to light (recent): all reds and magentas, since they're all missing.
function cohortColor(m) {
  const i = cohortMonths.indexOf(m), n = cohortMonths.length;
  const f = n > 1 ? Math.max(0, i) / (n - 1) : 1;
  const a = [0x7a, 0x1e, 0x4a], b = [0xff, 0xa8, 0x96];
  return '#' + a.map((v, j) => Math.round(v + (b[j] - v) * f).toString(16).padStart(2, '0')).join('');
}
function cohortOfRow(r) {
  if (r.danger === 'dead') return 'never';
  if (r.danger === 'lapsed' && r.incomplete_since) return cohortOf(Date.parse(r.incomplete_since));
  return 'seeded';
}
// From a stored sample: seeders s, first seeded f, run at 0 since z, as of `at`.
function cohortOfSample(c, at) {
  if (!c || c.s == null || c.s !== 0) return 'seeded';
  if (c.f == null || c.f > at) return 'never';
  return c.z != null ? cohortOf(c.z) : 'seeded';
}
// The list's "Last seed" (By Last Seen): '' (all), 'never' or a cohort key.
const cohortPick = () => chartView === 'lastseen' ? document.getElementById('f-cohort').value : '';
function buildCohortSelect() {
  const sel = document.getElementById('f-cohort');
  const was = sel.options.length > 1 ? sel.value : (urlParams().get('cohort') || '');
  const counts = {};
  for (const r of allRows) { const c = cohortOfRow(r); counts[c] = (counts[c] || 0) + 1; }
  const opt = (value, label) => '<option value="' + value + '">' + esc(label) +
    (value ? ' (' + (counts[value] || 0).toLocaleString() + ')' : '') + '</option>';
  sel.innerHTML = opt('', 'All') + opt('never', 'Never seeded') +
    cohortMonths.slice().reverse().map(m => opt(m, cohortLabel(m))).join('');
  sel.value = [...sel.options].some(o => o.value === was) ? was : '';
}
// Picked in the dropdown or by clicking the chart: filter the list, and show
// the pick on the chart.
window.repaintTrend = () => {};
function onCohortPick() {
  const cohort = document.getElementById('f-cohort').value;
  if (cohort === 'never' && hideNever) {  // picked, so show it
    hideNever = false;
    setUrlParams({ nonever: null });
  }
  // A Status filter that no torrent in the cohort can match goes back to All:
  // never seeded is long term; a dated cohort is transient.
  const status = document.getElementById('f-danger');
  if (cohort && status.value && status.value !== (cohort === 'never' ? 'dead' : 'lapsed')) status.value = '';
  render();
  window.repaintTrend();
}

// By Last Seen swaps the Transitions tab's status pickers for the cohort picker
// (shown on both tabs).
function applyListPickers() {
  const on = chartView === 'lastseen';
  document.getElementById('cohort-controls').hidden = !on;
  for (const el of document.querySelectorAll('#f-old, #f-new, #transitions-controls > .transition-arrow')) el.hidden = on;
}
let trendZoom = null;  // { to(fromMs, toMs), out() } once the trend charts are up
async function renderTrendCharts(current) {
  const css = getComputedStyle(document.documentElement);
  const resolve = c => c.startsWith('var(') ? css.getPropertyValue(c.slice(4, -1)).trim() : c;
  // Seeder-count steps when the data has them (older or upstream data: the statuses, blended).
  const steps = current.s6_8 !== undefined;
  if (steps) current = { ...current, h9: current.healthy - current.s6_8, h9_tb: current.healthy_tb - current.s6_8_tb };
  const series = (steps ? STEP_SERIES : STATUS_SERIES).map(s => ({ ...s, color: resolve(s.color) }));
  const tb = n => n.toLocaleString(undefined, { maximumFractionDigits: 0 }) + ' TB';
  const lastMs = new Date(current.scrape_time).getTime();

  let source;
  try {
    source = await parquetTrendSource(lastMs);
  } catch (e) {
    console.warn('trend charts: falling back to history.jsonl', e);
  }
  if (!source) {
    trendStatus('The history store isn\u2019t available; loading the plain history (history.jsonl)\u2026');
    source = await jsonlTrendSource(current);
  }
  const firstMs = source.first;

  // Choosing an interval (a range button other than All, or a drag) also opens
  // the Transitions tab; links, auto-refresh and Zoom out leave the tab alone.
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
    b.addEventListener('click', () => { stack = [preset(label, ms)]; show(); if (label !== 'All') setTab('transitions'); });
    bar.appendChild(b);
    return [label, b];
  });
  bar.hidden = ranges.length < 2;
  const zoomOut = () => { if (stack.length > 1) stack.pop(); else stack = [preset('All', lastMs - firstMs)]; show(); };
  // Other charts on the page (the seeders chart) zoom the same view, without changing tab.
  trendZoom = {
    to: (from, to) => { stack.push({ label: 'custom', custom: true, from, to }); show(); },
    out: zoomOut,
  };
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
  chartStateFromUrl();
  if (trendHashListener) window.removeEventListener('hashchange', trendHashListener);
  trendHashListener = () => {
    chartStateFromUrl();
    stack = readHash() || [preset('All', lastMs - firstMs)];
    show();
  };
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
    applyChartView();
    const mine = ++ticket;
    trendStatus('Querying the history for this range\u2026');
    let rows;
    try {
      rows = await source.rows(view.from, view.to);
      if (chartView === 'lastseen') {
        const byT = new Map(rows.map(r => [r.t, []]));
        for (const r of await source.lastseenRows(view.from, view.to)) byT.get(r.t)?.push(r);
        rows = rows.map(r => ({ t: r.t, span: r.span, lastseen: byT.get(r.t) }));
      }
    } catch (e) {
      console.error('trend charts', e);
      return trendStatus('Couldn\u2019t load the history: ' + (e.message || e), true);
    }
    if (mine !== ticket) return;  // a later click won
    shownRows = rows; shownView = view;
    // A cohort picked for the list that has no torrents anywhere in the new
    // range isn't on the chart either: go back to All.
    const sel = document.getElementById('f-cohort');
    if (chartView === 'lastseen' && sel.value) {
      const inView = rows.some(r => r.t >= view.from && r.t <= view.to &&
        r.lastseen.some(x => x.n > 0 && (x.since == null ? 'never' : cohortOf(x.since)) === sel.value));
      if (!inView) { sel.value = ''; render(); }
    }
    paint();
  }

  // The top section's tabs: By Status (with the status report) or By Last Seen.
  const lastseenOk = !!source.lastseenRows;
  function applyChartView() {
    if (!lastseenOk) chartView = 'status';
    for (const [v, id] of [['status', 'ctab-status'], ['lastseen', 'ctab-lastseen']]) {
      const b = document.getElementById(id);
      b.setAttribute('aria-selected', String(chartView === v));
      if (v === 'lastseen') {
        b.disabled = !lastseenOk;
        b.title = lastseenOk ? 'Incomplete (missing) torrents by when they were last seen with a seeder'
          : 'Needs the history store, which this data source does not have';
      }
    }
    document.getElementById('hourly-report').hidden = chartView !== 'status';
    document.getElementById('chart-torrents').classList.toggle('tall', chartView === 'lastseen');
    applyListPickers();
  }
  window.setChartView = v => {
    if (v === chartView) return;
    chartView = v;
    setUrlParams({ chart: v === 'lastseen' ? 'lastseen' : null });
    show();
    render();
  };
  window.repaintTrend = () => paint();
  setCohortMonths(firstMs, lastMs);
  buildCohortSelect();

  // One chart; its header has the Torrents | Terabytes toggle (the shapes are
  // close, so both at once mostly repeat each other).
  let shownRows = null, shownView = null;
  const dayIso = ms => new Date(ms).toISOString().slice(0, 10);

  // By Last Seen: the missing torrents, never-seeded at the bottom (hideable,
  // so the cohorts stand out), then one band per monthly cohort, oldest first.
  function cohortSeries(rows) {
    const first = dayIso(firstMs);
    const hide = document.createElement('label');
    hide.className = 'legend-hide';
    const box = document.createElement('input');
    box.type = 'checkbox'; box.checked = hideNever;
    box.addEventListener('change', () => { hideNever = box.checked; setUrlParams({ nonever: hideNever ? '1' : null }); paint(); });
    hide.append(box, ' hide');
    const chartSeries = [
      { key: 'never', color: resolve('var(--st-dead)'), divider: false, label: 'Not seeded since ' + first,
        info: '0 seeders, and never seen with a seeder since data collection began on ' + DATA_SINCE, hidden: hideNever, control: hide },
      ...cohortMonths.map(m => ({ key: m, color: cohortColor(m), label: 'Last seeded ' + cohortLabel(m),
        info: '0 seeders; last seen with a seeder in ' + cohortSpan(m) })),
    ];
    const zero = Object.fromEntries(chartSeries.flatMap(s => [[s.key, 0], [s.key + '_tb', 0]]));
    const data = rows.map(r => {
      const v = { t: r.t, span: r.span, ...zero };
      for (const x of r.lastseen) {
        const key = x.since == null ? 'never' : cohortOf(x.since);
        if (key in v) { v[key] += x.n; v[key + '_tb'] += x.tb; }
      }
      return v;
    });
    // The cohorts' key: one gradient from the oldest month to the newest, with
    // their current total (hover the chart for each month's count).
    const key = document.createElement('span');
    key.className = 'sa-legend-item cohort-key';
    const cs = chartSeries.slice(1);
    const lastV = data.length ? data[data.length - 1] : {};
    const total = cs.reduce((a, s) => a + (lastV[chartMetric === 'tb' ? s.key + '_tb' : s.key] || 0), 0);
    const strong = document.createElement('strong');
    strong.textContent = Math.round(total).toLocaleString() + (chartMetric === 'tb' ? ' TB' : '');
    const bar = document.createElement('span');
    bar.className = 'cohort-ramp';
    bar.style.background = cs.length > 1 ? 'linear-gradient(to right, ' + cs.map(s => s.color).join(', ') + ')' : cs[0].color;
    const lab = (t, cls) => { const e = document.createElement('span'); e.className = cls || 'sa-legend-label'; e.textContent = t; return e; };
    // Like the entry above: the color (here a range, with its ends), the count, the label.
    const range = lab('', 'cohort-range');
    range.append(lab(cohortLabel(cohortMonths[0]), 'cohort-end'), bar, lab(cohortLabel(cohortMonths[cohortMonths.length - 1]), 'cohort-end'));
    key.append(range, strong, lab('Last seen'));
    return { chartSeries, data, key };
  }

  function paint() {
    const rows = shownRows, view = shownView;
    if (!rows) return;
    const tbMode = chartMetric === 'tb';
    const k = tbMode ? s => s + '_tb' : s => s;
    const head = document.createElement('span');
    head.className = 'chart-opts';
    const toggle = document.createElement('span');
    toggle.className = 'metric-toggle';
    for (const [m, label] of [['torrents', 'Torrents'], ['tb', 'Terabytes']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.setAttribute('aria-pressed', String(m === chartMetric));
      b.addEventListener('click', () => { if (chartMetric !== m) { chartMetric = m; setUrlParams({ metric: m === 'tb' ? 'tb' : null }); paint(); } });
      toggle.appendChild(b);
    }
    head.appendChild(toggle);
    const lastseen = chartView === 'lastseen';

    let chartSeries = series, latest, data = rows, cohortKey = null;
    if (lastseen) ({ chartSeries, data, key: cohortKey } = cohortSeries(rows));
    const pick = r => Object.fromEntries(chartSeries.map(s => [s.key, r[k(s.key)]]));
    if (!lastseen) latest = pick(current);  // By Last Seen: its last point is the latest scrape
    stackedArea(document.getElementById('chart-torrents'), {
      series: chartSeries, domain: [view.from, view.to], title: head, bandLabels: false, legendBottomFirst: lastseen,
      ...(!lastseen && steps ? { legendGroups: STEP_GROUPS } : {}),
      ...(cohortKey ? { legendFilter: s => s.key === 'never', legendExtra: cohortKey, legendRows: true, dividerWidth: 1, tipSkipZero: true,
        selected: cohortPick() || null,
        onPick: key => {  // a band's month into the list's filter; the same band again, or no band, clears it
          const sel = document.getElementById('f-cohort');
          sel.value = key && key !== sel.value && [...sel.options].some(o => o.value === key) ? key : '';
          onCohortPick();
        } } : {}),
      ...(tbMode ? { fmt: tb } : {}),
      latest,
      points: data.map(r => ({ t: new Date(r.t), span: r.span, v: pick(r) })),
      onBrush: (from, to) => { stack.push({ label: 'custom', custom: true, from, to }); show(); setTab('transitions'); },
      onReset: zoomOut,
    });
  }
  show();
}

const STATUS_COLS = 'dead::DOUBLE dead, lapsed::DOUBLE lapsed, critical::DOUBLE critical, endangered::DOUBLE endangered, ' +
  'healthy::DOUBLE healthy, dead_tb, lapsed_tb, critical_tb, endangered_tb, healthy_tb, ' +
  [1, 2, 3, 4, 5].map(k => `s${k}::DOUBLE s${k}, s${k}_tb`).join(', ') +
  ', s6_8::DOUBLE s6_8, s6_8_tb, (healthy - s6_8)::DOUBLE h9, healthy_tb - s6_8_tb h9_tb';
const HOURMS = 36e5;

// Each view is a query against the finest tier that covers it: hourly for the
// last 7 days, 6-hourly for the last 90, daily for everything. Buckets are
// plotted at their middle; the current (incomplete) bucket is left out and the
// latest hourly row stands for "now". One bucket either side of the view is
// included so the bands reach its edges.
async function parquetTrendSource(lastMs) {
  trendStatus('Loading the query engine\u2026');
  const db = await import(SITE_ROOT + 'js/db.js');
  trendStatus('Looking for the history files\u2026');
  const base = await db.parquetBase();
  if (!base) return null;
  const host = new URL(base).host;
  const mb = n => (n / 1048576).toFixed(1);
  // bytesTotal is the compressed download size but bytesLoaded counts what's been
  // decompressed, so only the running count is meaningful.
  db.onProgress(p => trendStatus('Loading the query engine (DuckDB-WASM): ' + mb(p.bytesLoaded) + ' MB so far\u2026'));
  trendStatus('Loading the query engine (DuckDB-WASM)\u2026');
  await db.ready();
  db.onProgress(null);
  trendStatus('Reading the history\u2019s time span from ' + host + '\u2026');
  // ?v= ties each file to this snapshot, so a refresh never reads stale bytes.
  const pq = name => `read_parquet('${base}${name}?v=${lastMs}')`;
  const T = { hourly: pq('status_hourly.parquet'), six: pq('status_sixhourly.parquet'), daily: pq('status_daily.parquet') };
  const [ext] = await db.query(`select
      (select epoch_ms(min(day)::TIMESTAMP)::DOUBLE from ${T.daily}) as first_day,
      (select epoch_ms(min(ts))::DOUBLE from ${T.six}) as first_six,
      (select epoch_ms(min(ts))::DOUBLE from ${T.hourly}) as first_hour`);
  // The beginning of time: the earliest sample, from the finest tier that holds
  // it. (A day's row is stamped with the day's start, so it looks earlier than
  // the hour or 6-hour bucket it was built from.)
  const H6 = 6 * HOURMS, D = 24 * HOURMS;
  const first = ext.first_hour != null && ext.first_hour < (ext.first_six ?? Infinity) + H6 && ext.first_hour < (ext.first_day ?? Infinity) + D ? ext.first_hour
    : ext.first_six != null && ext.first_six < (ext.first_day ?? Infinity) + D ? ext.first_six
    : ext.first_day;
  // Hourly rows are stamped with their hour's start, but the latest one is the
  // current snapshot: plot it at the scrape time so the bands reach "now".
  const hourlyT = `case when ts = (select max(ts) from ${T.hourly}) then ${lastMs}::DOUBLE else epoch_ms(ts)::DOUBLE end`;
  // A view's rows from the finest tier covering it, src being { hourly, six,
  // daily } table expressions (ts, or day for daily) and cols what to select.
  function tierRows(from, to, src, cols) {
    const len = to - from;
    if (from >= ext.first_hour - HOURMS && len <= 8 * 864e5) {
      const sql = `select ${hourlyT} t, 0::DOUBLE span, ${cols} from ${src.hourly}`;
      return db.query(`select * from (${sql}) where t between ${from - HOURMS} and ${to + HOURMS} order by t`);
    }
    const latest = `(select ${hourlyT} t, 0::DOUBLE span, ${cols} from ${src.hourly}
                     where ts = (select max(ts) from ${T.hourly}))`;
    const [bucket, q] = (from >= ext.first_six && len <= 120 * 864e5)
      ? [6 * HOURMS, `select epoch_ms(ts + interval 3 hour)::DOUBLE t, ${6 * HOURMS}::DOUBLE span, ${cols} from ${src.six}
           where ts < (select time_bucket(interval 6 hour, max(ts)) from ${T.hourly})`]
      : [24 * HOURMS, `select epoch_ms(day::TIMESTAMP + interval 12 hour)::DOUBLE t, ${24 * HOURMS}::DOUBLE span, ${cols} from ${src.daily}
           where day < (select max(ts)::DATE from ${T.hourly})`];
    return db.query(`select * from (${q} union all ${latest})
                     where t between ${from - bucket} and ${to + bucket} order by t`);
  }
  const F = 'epoch_ms(t.first_seeded)::DOUBLE';
  return {
    first,
    // Every torrent's seeders and leechers in the stored bucket containing ms (else
    // the nearest), from the finest tier holding it: { label, at, counts: Map(btih -> { s, l, f }) },
    // f being when it was first seen with a seeder (see statusOf) and `at` the bucket's start.
    async statusAt(ms) {
      const t = pq('torrents.parquet');
      ms = Math.max(ms, first);  // nothing exists before the beginning of time
      let b, sql, label, at;
      if (ms >= ext.first_hour - HOURMS) {
        // Labelled with when the hour's kept scrape was taken (older rows: the hour's start).
        [b] = await db.query(`select epoch_ms(ts)::DOUBLE t, coalesce(epoch_ms(scraped_at), epoch_ms(ts))::DOUBLE taken
                              from ${T.hourly}
                              order by (epoch_ms(ts) <= ${ms} and ${ms} < epoch_ms(ts) + ${HOURMS}) desc, abs(epoch_ms(ts) - ${ms}) limit 1`);
        sql = `select t.btih, x.seeders::DOUBLE s, x.leechers::DOUBLE l, ${F} f, epoch_ms(x.zero_since)::DOUBLE z from ${pq('hourly.parquet')} x join ${t} t using (tid)
               where epoch_ms(x.ts) = ${b.t}`;
        at = b.t;
        label = new Date(b.taken).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      } else if (ms >= ext.first_six) {
        [b] = await db.query(`select epoch_ms(ts)::DOUBLE t, strftime(ts, '%Y-%m') m from ${T.six}
                              order by (epoch_ms(ts) <= ${ms} and ${ms} < epoch_ms(ts) + ${6 * HOURMS}) desc,
                                       abs(epoch_ms(ts + interval 3 hour) - ${ms}) limit 1`);
        sql = `select t.btih, round(x.seeders_avg)::DOUBLE s, round(x.leechers_avg)::DOUBLE l, ${F} f, epoch_ms(x.zero_since)::DOUBLE z from ${pq(`sixhourly/${b.m}.parquet`)} x
               join ${t} t using (tid) where epoch_ms(x.ts) = ${b.t}`;
        at = b.t;
        label = new Date(b.t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric' }) + '–' +
          new Date(b.t + 6 * HOURMS).toLocaleTimeString(undefined, { hour: 'numeric' }) + ' (average)';
      } else {
        [b] = await db.query(`select epoch_ms(day::TIMESTAMP)::DOUBLE t, year(day)::INTEGER y from ${T.daily}
                              order by (epoch_ms(day::TIMESTAMP) <= ${ms} and ${ms} < epoch_ms(day::TIMESTAMP) + ${24 * HOURMS}) desc,
                                       abs(epoch_ms(day::TIMESTAMP + interval 12 hour) - ${ms}) limit 1`);
        sql = `select t.btih, round(x.seeders_avg)::DOUBLE s, round(x.leechers_avg)::DOUBLE l, ${F} f, epoch_ms(x.zero_since)::DOUBLE z from ${pq(`daily/${b.y}.parquet`)} x
               join ${t} t using (tid) where epoch_ms(x.day::TIMESTAMP) = ${b.t}`;
        at = b.t;
        label = new Date(b.t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) + ' (average)';
      }
      const rows = await db.query(sql);
      return { label, at, counts: new Map(rows.map(r => [r.btih, { s: r.s, l: r.l, f: r.f, z: r.z }])) };
    },
    // The stored hourly sample taken nearest to `ms` (excluding the current hour,
    // whose sample is the live snapshot): { at: its scrape time, hour, counts: Map(btih -> { s, f }) } or null.
    async hourlySampleNear(ms) {
      const taken = `coalesce(epoch_ms(scraped_at), epoch_ms(ts) + ${HOURMS / 2})::DOUBLE`;  // older rows lack scraped_at
      const [b] = await db.query(`select epoch_ms(ts)::DOUBLE t, ${taken} taken from ${T.hourly}
                                  where ts < (select max(ts) from ${T.hourly})
                                  order by abs(${taken} - ${ms}) limit 1`);
      if (!b) return null;
      const rows = await db.query(`select tt.btih, x.seeders::DOUBLE s, epoch_ms(tt.first_seeded)::DOUBLE f from ${pq('hourly.parquet')} x
                                   join ${pq('torrents.parquet')} tt using (tid) where epoch_ms(x.ts) = ${b.t}`);
      return { at: b.taken, hour: b.t, counts: new Map(rows.map(r => [r.btih, { s: r.s, f: r.f }])) };
    },
    // Seeders over time for a few torrents, from the finest tier covering
    // [from, to]: { series: Map(btih -> [{ t, v }]), bucket: averaging bucket in ms (0 for hourly) }.
    async seriesFor(btihs, from, to, nowRows) {
      const ids = btihs.filter(b => /^[0-9a-f]{40}$/.test(b)).map(b => `'${b}'`).join(',');
      if (!ids) return { series: new Map(), bucket: 0 };
      const eff = Math.max(from, first), len = to - eff, tt = pq('torrents.parquet');
      const files = names => `read_parquet([${names.map(n => `'${base}${n}?v=${lastMs}'`).join(', ')}])`;
      const ym = ms => new Date(ms).toISOString().slice(0, 7);
      let sql, bucket;
      if (eff >= ext.first_hour - HOURMS && len <= 8 * 864e5) {
        bucket = HOURMS;
        sql = `select tt.btih, ${hourlyT} t, x.seeders::DOUBLE v from ${pq('hourly.parquet')} x join ${tt} tt using (tid)
               where tt.btih in (${ids})`;
      } else if (eff >= ext.first_six - 6 * HOURMS && len <= 120 * 864e5) {
        bucket = 6 * HOURMS;
        const months = [];
        for (let d = new Date(ym(Math.max(from - bucket, ext.first_six)) + '-01T00:00Z'); d.getTime() <= Math.min(to, lastMs); d.setUTCMonth(d.getUTCMonth() + 1))
          months.push(`sixhourly/${ym(d.getTime())}.parquet`);
        sql = `select tt.btih, epoch_ms(x.ts + interval 3 hour)::DOUBLE t, x.seeders_avg::DOUBLE v
               from ${files(months)} x join ${tt} tt using (tid)
               where tt.btih in (${ids}) and epoch_ms(x.ts) + ${bucket} <= ${lastMs}`;
      } else {
        bucket = 24 * HOURMS;
        const years = [];
        for (let y = new Date(Math.max(from - bucket, ext.first_day)).getUTCFullYear(); y <= new Date(Math.min(to, lastMs)).getUTCFullYear(); y++)
          years.push(`daily/${y}.parquet`);
        sql = `select tt.btih, epoch_ms(x.day::TIMESTAMP + interval 12 hour)::DOUBLE t, x.seeders_avg::DOUBLE v
               from ${files(years)} x join ${tt} tt using (tid)
               where tt.btih in (${ids}) and epoch_ms(x.day::TIMESTAMP) + ${bucket} <= ${lastMs}`;
      }
      const rows = await db.query(`select * from (${sql}) where t between ${from - bucket} and ${to + bucket} order by t`);
      const series = new Map(btihs.map(b => [b, []]));
      for (const r of rows) series.get(r.btih)?.push({ t: r.t, v: r.v });
      // Buckets stop at the last complete one; the latest scrape stands for "now".
      if (bucket > HOURMS && to >= lastMs - bucket)
        for (const r of nowRows) series.get(r.btih)?.push({ t: lastMs, v: r.live_seeders >= 0 ? r.live_seeders : null });
      return { series, bucket: bucket === HOURMS ? 0 : bucket };
    },
    // Status counts for a view: [{ t, span, dead, lapsed, …, dead_tb, … }].
    rows(from, to) { return tierRows(from, to, T, STATUS_COLS); },
    // Incomplete torrents by the day they were last seen with a seeder:
    // [{ t, span, since (that day's start in ms; null: never), n, tb }], from
    // the same tier and at the same t as rows(), so any threshold can be applied
    // without another query.
    lastseenRows(from, to) {
      const L = { hourly: pq('lastseen_hourly.parquet'), six: pq('lastseen_sixhourly.parquet'),
                  daily: pq('lastseen_daily.parquet') };
      return tierRows(from, to, L, 'epoch_ms(since::TIMESTAMP)::DOUBLE since, n::DOUBLE n, tb::DOUBLE tb');
    },
  };
}

async function jsonlTrendSource(current) {
  let rows = [];
  try {
    const h = await loadHistoryText();
    rows = h.text.split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
  } catch (e) { /* no history: draw from the current snapshot alone */ }
  rows.forEach(r => splitIncomplete(r));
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
// A torrent's status from its seeders; at 0, long term ('dead') if it hadn't
// been seen with a seeder by `at` (f: when it first was, null if never), else
// transient ('lapsed').
const statusOf = (s, f, at) => (s === null || s === undefined || s < 0) ? 'unknown'
  : s === 0 ? (f == null || f > at ? 'dead' : 'lapsed')
  : s <= 2 ? 'critical' : s <= 5 ? 'endangered' : 'healthy';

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
  renderReport();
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
  const none = { s: null, l: null };
  transitions.map = new Map(allRows.map(r => {
    const from = a.counts.get(r.btih) || none;
    const to = b ? (b.counts.get(r.btih) || none) : { s: r.live_seeders, l: r.live_leechers };
    return [r.btih, { old: statusOf(from.s, from.f, a.at), new: b ? statusOf(to.s, to.f, b.at) : r.danger,
      cohort: b ? cohortOfSample(b.counts.get(r.btih), b.at) : cohortOfRow(r), s0: from.s, s1: to.s, l0: from.l, l1: to.l }];
  }));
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

/* States | Transitions tabs, each with its own filter bar. */
function applyTab() {
  for (const name of ['states', 'transitions'])
    document.getElementById('tab-' + name).setAttribute('aria-selected', String(name === currentTab));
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
  onTransitionsToggle();
}

/* On the Transitions tab, clicking a row opens States with filters drawn from
   that torrent: its name up to the first digit (the collection's prefix, e.g.
   'annas_archive_data__aacid__upload_files_magazines__'), its exact size as
   min and max GB, and its current status, source and type. That usually
   leaves just that torrent; clearing filters widens it from there. The jump gets its own
   history entry, so Back returns to the transitions list. */
document.getElementById('tbody').addEventListener('click', e => {
  if (currentTab !== 'transitions' || e.target.closest('button, a, input, label')) return;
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
  setTab('states');
  jumpFilled = true;
  document.querySelector('.tabs').scrollIntoView({ block: 'start', behavior: 'smooth' });
});

/* Seeders over time (States tab only): when the table lists 1 to 8 torrents,
   one line per torrent over the chosen range (the whole history on All). Eight
   is the most series the categorical palette keeps distinguishable. The
   Transitions tab is for finding a torrent; clicking it opens States, where
   the filters decide what related torrents to plot. */
const SERIES_COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
const MAX_LINES = SERIES_COLORS.length;
let seedTimer = null, seedKey = '', seedTicket = 0;

/* With more than 8 rows, a Plot column lets readers pick up to 8 to chart.
   Each pick keeps its color slot while checked. Picks live in the URL as
   info-hash prefixes (stable whatever the sort, filters or data), each at its
   color slot's position. */
const plotSel = new Map();   // btih -> color slot
const PLOT_ID_LEN = 10;
const plotColumn = () => currentTab === 'states' && filtered.length > MAX_LINES;
function freeSlot() {
  const used = new Set(plotSel.values());
  for (let i = 0; i < MAX_LINES; i++) if (!used.has(i)) return i;
  return -1;
}
function plotCell(r) {
  const slot = plotSel.get(r.btih);
  const on = slot !== undefined;
  return '<td class="plot-col"><label class="plot-pick"><input type="checkbox" class="plot-box" data-btih="' + r.btih + '"' +
    (on ? ' checked' : plotSel.size >= MAX_LINES ? ' disabled' : '') + '>' +
    '<span class="plot-swatch"' + (on ? ' style="background:' + SERIES_COLORS[slot] + '"' : '') + '></span></label></td>';
}
document.getElementById('tbody').addEventListener('change', e => {
  const box = e.target.closest('.plot-box');
  if (!box) return;
  const btih = box.dataset.btih;
  if (box.checked && plotSel.size < MAX_LINES) plotSel.set(btih, freeSlot());
  else plotSel.delete(btih);
  plotPicksChanged();
});

// Refresh every visible box (swatches, disabling once 8 are picked), the
// Clear plotted buttons, the URL and the chart.
function plotPicksChanged() {
  for (const b of document.querySelectorAll('#tbody .plot-box')) {
    const slot = plotSel.get(b.dataset.btih);
    b.checked = slot !== undefined;
    b.disabled = slot === undefined && plotSel.size >= MAX_LINES;
    b.nextElementSibling.style.background = slot === undefined ? '' : SERIES_COLORS[slot];
  }
  updateClearPlotted();
  filtersToUrl();
  scheduleSeedHistory();
}
// 'Clear plotted' shows only while the Plot column is out and something is checked.
function updateClearPlotted() {
  const show = plotColumn() && plotSel.size > 0;
  for (const b of document.querySelectorAll('.plot-clear')) b.hidden = !show;
}
function clearPlotted() {
  plotSel.clear();
  plotPicksChanged();
}

function scheduleSeedHistory() {
  clearTimeout(seedTimer);
  seedTimer = setTimeout(showSeedHistory, 250);  // typing in search re-renders on every key
}

async function showSeedHistory() {
  const panel = document.getElementById('seed-history');
  const body = document.getElementById('seed-history-body');
  const src = transitions.source;
  const picking = plotColumn();
  const rows = picking ? filtered.filter(r => plotSel.has(r.btih)) : filtered.slice();
  const color = (r, i) => SERIES_COLORS[picking ? plotSel.get(r.btih) : i];
  if (currentTab !== 'states' || !filtered.length || !src || !src.seriesFor) {
    panel.hidden = true; seedKey = '';
    return;
  }
  panel.hidden = false;
  if (seedCollapsed) { seedKey = ''; return; }  // nothing to load while hidden
  if (!rows.length) {
    seedKey = '';
    body.innerHTML = '<div class="sa-empty">Check up to ' + MAX_LINES +
      ' torrents in the Plot column to chart their seeders over time.</div>';
    return;
  }
  const v = transitions.view;
  const [from, to] = v ? [v.from, v.to] : [src.first, transitions.lastMs];
  const key = rows.map((r, i) => r.btih + color(r, i)).join() + '|' + from + '|' + to + '|' + transitions.lastMs;
  if (key === seedKey) return;
  seedKey = key;
  const mine = ++seedTicket;
  body.innerHTML = '<div class="sa-empty"><span class="mini-spinner"></span>Loading seeder history for ' +
    rows.length + (rows.length === 1 ? ' torrent' : ' torrents') + '…</div>';
  let res;
  try {
    res = await src.seriesFor(rows.map(r => r.btih), from, to, rows);
  } catch (e) {
    console.error('seeder history', e);
    if (mine === seedTicket) body.innerHTML = '<div class="sa-empty sa-failed">Couldn’t load seeder history: ' + esc(String(e.message || e)) + '</div>';
    return;
  }
  if (mine !== seedTicket) return;  // the list or range changed meanwhile
  lineChart(body, {
    domain: [from, to],
    onBrush: (a, b) => trendZoom && trendZoom.to(a, b),
    onReset: () => trendZoom && trendZoom.out(),
    bucketMs: res.bucket,
    series: rows.map((r, i) => ({ key: r.btih, label: r.name, color: color(r, i), points: res.series.get(r.btih) || [] })),
  });
}

/* The Seeders over time panel collapses to its title bar; remembered in this browser. */
let seedCollapsed = false;
try { seedCollapsed = localStorage.getItem('ator.seedHistoryHidden') === '1'; } catch (e) { /* private mode */ }
function applySeedCollapsed() {
  document.getElementById('seed-history-body').hidden = seedCollapsed;
  const btn = document.getElementById('seed-toggle');
  btn.textContent = seedCollapsed ? 'Show' : 'Hide';
  btn.setAttribute('aria-expanded', String(!seedCollapsed));
}
function toggleSeedHistory() {
  seedCollapsed = !seedCollapsed;
  try { localStorage.setItem('ator.seedHistoryHidden', seedCollapsed ? '1' : '0'); } catch (e) { /* private mode */ }
  applySeedCollapsed();
  seedKey = '';
  if (!seedCollapsed) showSeedHistory();
}
applySeedCollapsed();

/* Status report: how many torrents moved from each status to each other, as
   counts only. With a time range chosen, over that range (start vs. end, as on
   the Transitions tab); otherwise over about the last hour (the live snapshot
   against the stored hourly sample taken nearest to an hour ago). */
const REPORT_ORDER = ['dead', 'lapsed', 'critical', 'endangered', 'healthy', 'unknown'];
const RANK = { dead: 0, lapsed: 1, critical: 2, endangered: 3, healthy: 4 };  // unknown has no direction
const INCOMPLETE = new Set(['dead', 'lapsed']);
// In the report's narrow headers, a label's parenthetical goes on a second line.
const reportLabel = k => esc(statusLabel(k)).replace(/ \(/, '<br>(');
let reportTicket = 0;

async function renderReport() {
  const { source, view, lastMs } = transitions;
  const pane = document.getElementById('hourly-report');
  if (!source) return;
  const mine = ++reportTicket;
  const title = view ? 'Transitions in selected interval' : 'Recent transitions';
  const say = (msg, failed) => {
    pane.innerHTML = '<div class="sa-head"><div class="sa-title">' + title + '</div></div>' +
      '<div class="sa-empty' + (failed ? ' sa-failed' : '') + '">' + (failed ? '' : '<span class="mini-spinner"></span>') + esc(msg) + '</div>';
  };
  if (!source.hourlySampleNear) return say('The status report needs the history store, which this data source doesn’t have.', true);
  // start/end: btih -> status (end null: the live snapshot); the window, and how to name it.
  let start, end, fromMs, toMs, windowText;
  const timeFmt = t => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  try {
    if (view) {
      say('Comparing statuses at the start and end of the range…');
      const endsNow = view.to >= lastMs - 30 * 6e4;
      const [a, b] = await Promise.all([source.statusAt(view.from), endsNow ? null : source.statusAt(view.to - 1)]);
      if (mine !== reportTicket) return;
      const of = (x, btih) => { const c = x.counts.get(btih) || {}; return statusOf(c.s, c.f, x.at); };
      start = btih => of(a, btih);
      end = b ? (btih => of(b, btih)) : null;
      [fromMs, toMs] = [view.from, view.to];
      windowText = a.label + ' → ' + (b ? b.label : 'now') + ' (' + fmtInterval(view.to - view.from) + ')';
    } else {
      const sample = await source.hourlySampleNear(lastMs - 36e5);
      if (mine !== reportTicket) return;
      if (!sample) return say('Not enough history yet: the report needs a stored sample from an earlier hour than the latest scrape.');
      start = btih => { const c = sample.counts.get(btih) || {}; return statusOf(c.s, c.f, sample.hour); };
      end = null;
      [fromMs, toMs] = [sample.at, lastMs];
      windowText = timeFmt(sample.at) + ' → ' + timeFmt(lastMs) + ' (' + Math.round((lastMs - sample.at) / 6e4) + ' min)';
    }
  } catch (e) {
    console.error('status report', e);
    if (mine === reportTicket) say('Couldn’t load the status report: ' + (e.message || e), true);
    return;
  }

  // from -> to -> { n, tb }
  const m = {};
  for (const f of REPORT_ORDER) { m[f] = {}; for (const t of REPORT_ORDER) m[f][t] = { n: 0, tb: 0 }; }
  for (const r of allRows) {
    const from = start(r.btih);
    let to = end ? end(r.btih) : r.danger;
    if (!(to in m)) to = 'unknown';
    m[from][to].n++;
    m[from][to].tb += (r.data_size_gb || 0) / 1024;
  }
  const tot = (pick, k) => { let x = 0; for (const f of REPORT_ORDER) for (const t of REPORT_ORDER) if (pick(f, t)) x += m[f][t][k]; return x; };
  const improved = (f, t) => f in RANK && t in RANK && RANK[t] > RANK[f];
  const worsened = (f, t) => f in RANK && t in RANK && RANK[t] < RANK[f];
  const becameInc = (f, t) => INCOMPLETE.has(t) && !INCOMPLETE.has(f) && f !== 'unknown';
  const leftInc = (f, t) => INCOMPLETE.has(f) && !INCOMPLETE.has(t) && t !== 'unknown';
  const tbFmt = x => x < 10 ? x.toFixed(1) : Math.round(x).toLocaleString();

  // Only show 'unknown' if anything involves it.
  const order = REPORT_ORDER.filter(k => k !== 'unknown' || REPORT_ORDER.some(o => m[k][o].n || m[o][k].n));
  const maxOff = Math.max(1, ...order.flatMap(f => order.filter(t => t !== f).map(t => m[f][t].n)));

  let h = '<div class="sa-head"><div class="sa-title">' + title + '</div><div class="hr-window">' + esc(windowText) + '</div></div>' +
    '<div class="hr-summary">' +
      '<span><strong>' + tot(improved, 'n').toLocaleString() + '</strong> improved</span>' +
      '<span><strong>' + tot(worsened, 'n').toLocaleString() + '</strong> worsened</span>' +
      '<span><strong>' + tot(becameInc, 'n').toLocaleString() + '</strong> became incomplete (' + tbFmt(tot(becameInc, 'tb')) + ' TB)</span>' +
      '<span><strong>' + tot(leftInc, 'n').toLocaleString() + '</strong> no longer incomplete (' + tbFmt(tot(leftInc, 'tb')) + ' TB)</span>' +
    '</div>' +
    '<table class="hr-matrix"><thead><tr><th class="hr-corner">from ↓ &nbsp; to →</th>' +
    order.map(t => '<th><span class="badge badge-' + t + '" title="' + esc(statusLabel(t)) + '">' + reportLabel(t) + '</span></th>').join('') + '</tr></thead><tbody>';
  for (const f of order) {
    h += '<tr><th><span class="badge badge-' + f + '" title="' + esc(statusLabel(f)) + '">' + reportLabel(f) + '</span></th>';
    for (const t of order) {
      const c = m[f][t];
      if (f === t) { h += '<td class="hr-same" title="Stayed ' + statusLabel(f) + '">' + c.n.toLocaleString() + '</td>'; continue; }
      const dir = improved(f, t) ? 'up' : worsened(f, t) ? 'down' : 'none';
      const strength = c.n ? 0.12 + 0.38 * Math.sqrt(c.n / maxOff) : 0;
      const tip = statusLabel(f) + ' → ' + statusLabel(t) + ': ' + c.n.toLocaleString() + ' torrents, ' + tbFmt(c.tb) + ' TB' +
        (c.n ? ' · click to list them' : '');
      h += '<td class="hr-cell hr-' + dir + (c.n ? ' hr-some' : '') + '" style="--hr-a:' + strength.toFixed(2) + '"' +
        (c.n ? ' data-from="' + f + '" data-to="' + t + '"' : '') + ' title="' + esc(tip) + '">' +
        (c.n ? '<strong>' + c.n.toLocaleString() + '</strong><span class="hr-tb">' + tbFmt(c.tb) + ' TB</span>' : '<span class="hr-zero">0</span>') + '</td>';
    }
    h += '</tr>';
  }
  pane.innerHTML = h + '</tbody></table>';
  pane.dataset.from = fromMs;
  pane.dataset.to = toMs;
  pane.dataset.custom = view ? '' : '1';  // the last-hour window isn't the page's range yet
}

// A cell opens Transitions for that window and that from -> to.
document.getElementById('hourly-report').addEventListener('click', e => {
  const cell = e.target.closest('td[data-from]');
  if (!cell || !trendZoom) return;
  const pane = document.getElementById('hourly-report');
  setBank('f-old', cell.dataset.from);
  setBank('f-new', cell.dataset.to);
  if (pane.dataset.custom) trendZoom.to(+pane.dataset.from, +pane.dataset.to);  // make the last hour the range
  setTab('transitions');
  render();
  document.querySelector('.tabs').scrollIntoView({ block: 'start', behavior: 'smooth' });
});
