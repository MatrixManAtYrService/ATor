/* ATor shared utilities */

function timeAgo(isoStr) {
  if (!isoStr) return 'unknown';
  const diff = Date.now() - new Date(isoStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return mins + 'm';
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return hrs + 'h';
  const days = Math.floor(hrs / 24);
  if (days === 1) return '1 day';
  return days + ' days';
}

function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function dl(name, content, type) {
  const b = new Blob([content], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(b);
  a.download = name;
  a.click();
}

// The site's root folder (this script lives in <root>/js/), for pages at any depth.
const SITE_ROOT = new URL('..', document.currentScript.src).href;

// Live data: the seedbox scrapes every ~15 min and uploads here (helper/live.py).
// Empty string disables it. The data branch is the fallback (6-hourly, GitHub Actions).
const LIVE_DATA_BASE = 'https://pub-ac23406036ad4be5983c63a585b470e9.r2.dev/';
const SNAPSHOT_DATA_BASE = 'https://raw.githubusercontent.com/Project-ELYX/ATor/data/';

// Tried in order; the first that answers wins.
const DATA_SOURCES = [
  { url: 'swarm_triage.json', label: 'local file' },
  ...(LIVE_DATA_BASE ? [{ url: LIVE_DATA_BASE + 'swarm_triage.json', label: 'live' }] : []),
  { url: SNAPSHOT_DATA_BASE + 'swarm_triage.json', label: '6-hourly snapshot' },
];
const HISTORY_SOURCES = [
  { url: 'history.jsonl', label: 'local file' },
  ...(LIVE_DATA_BASE ? [{ url: LIVE_DATA_BASE + 'history.jsonl', label: 'live' }] : []),
  { url: SNAPSHOT_DATA_BASE + 'history.jsonl', label: '6-hourly snapshot' },
];

async function fetchFirst(sources) {
  let lastErr;
  for (const src of sources) {
    try {
      const r = await fetch(src.url, { cache: 'no-cache' });
      if (r.ok) return { response: r, source: src };
      lastErr = new Error(src.url + ': ' + r.status);
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

async function loadSwarmData() {
  const { response, source } = await fetchFirst(DATA_SOURCES);
  const d = await response.json();
  d.source = source.label;
  return d;
}

async function loadHistoryText() {
  const { response, source } = await fetchFirst(HISTORY_SOURCES);
  return { text: await response.text(), source: source.label };
}

// "Data as of" badge in the nav, on every page that loads data.
// Green under 30 min old, yellow under 7 h, red beyond.
let asOfTimer;
function showAsOf(isoStr, sourceLabel) {
  const el = document.getElementById('as-of');
  if (!el || !isoStr) return;
  const when = new Date(isoStr);
  const paint = () => {
    const mins = (Date.now() - when.getTime()) / 60000;
    el.className = 'as-of ' + (mins < 30 ? 'fresh' : mins < 420 ? 'aging' : 'stale');
    el.innerHTML =
      '<span class="as-of-dot"></span>Data as of <strong>' +
      when.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }) +
      '</strong> &middot; ' + timeAgo(isoStr) + ' ago' +
      (sourceLabel ? ' &middot; ' + esc(sourceLabel) : '');
    el.title = when.toISOString();
    el.hidden = false;
  };
  paint();
  clearInterval(asOfTimer);
  asOfTimer = setInterval(paint, 60000);
}

function injectNav(activePage) {
  const depth = { dashboard: './', search: '../', trends: '../' }[activePage] || './';
  const nav = document.createElement('nav');
  nav.className = 'site-nav';
  nav.innerHTML =
    '<span class="nav-brand"><span style="color:var(--red)">&#9760;</span> ATor</span>' +
    '<a href="' + depth + '"' + (activePage === 'dashboard' ? ' class="active"' : '') + '><span class="icon icon-gauge"></span> Dashboard</a>' +
    '<a href="' + depth + 'search/"' + (activePage === 'search' ? ' class="active"' : '') + '><span class="icon icon-book-search"></span> Book Search</a>' +
    '<a href="' + depth + 'trends/"' + (activePage === 'trends' ? ' class="active"' : '') + '><span class="icon icon-trending-up"></span> Trends</a>' +
    '<span id="as-of" class="as-of" hidden></span>';
  document.body.prepend(nav);
}
