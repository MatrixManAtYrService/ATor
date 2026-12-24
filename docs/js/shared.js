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

// Status names as shown. Incomplete: nobody is seeding the whole torrent,
// though peers may still hold parts of it. The data calls it 'dead' (as
// upstream's scraper does) if it has never been seen with a seeder, as far
// back as history goes, and 'lapsed' if it has.
// When the seedbox started collecting the history (UTC); "never seen with a
// seeder" means not since then.
const DATA_SINCE = '2026-12-19';
const STATUS_LABEL = { dead: 'incomplete (long term)', lapsed: 'incomplete (transient)' };
const statusLabel = d => STATUS_LABEL[d] || d;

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
const LIVE_DATA_BASE = 'https://peerwise.observer/';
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
  splitIncomplete(d.stats, d.rows);
  return d;
}

// Data from before the split (or from upstream) calls every torrent at 0
// seeders 'dead', with nothing to tell the two kinds apart; it's shown as
// transient rather than claim a torrent was never seeded.
function splitIncomplete(stats, rows) {
  if (!stats || stats.lapsed !== undefined) return;
  stats.lapsed = stats.dead || 0; stats.lapsed_tb = stats.dead_tb || 0;
  stats.dead = 0; stats.dead_tb = 0;
  if (rows) for (const r of rows) if (r.danger === 'dead') r.danger = 'lapsed';
}

async function loadHistoryText() {
  const { response, source } = await fetchFirst(HISTORY_SOURCES);
  return { text: await response.text(), source: source.label };
}

// "Data as of" badge in the nav, on every page that loads data.
// Green under 30 min old, yellow under 7 h, red beyond. tracker: the announce
// URL the counts were scraped from, when the data says (shown as its host).
let asOfTimer;
function showAsOf(isoStr, sourceLabel, tracker) {
  const host = tracker ? String(tracker).replace(/^[a-z]+:\/\//i, '').replace(/[:/].*$/, '') : '';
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
      (host ? ' &middot; from <strong>' + esc(host) + '</strong>' : '') +
      (sourceLabel ? ' &middot; ' + esc(sourceLabel) : '');
    el.title = when.toISOString() + (tracker ? '\nSeeder and leecher counts as reported by one tracker, ' +
      tracker + '; peers only on other trackers or DHT are not counted.' : '');
    el.hidden = false;
  };
  paint();
  clearInterval(asOfTimer);
  asOfTimer = setInterval(paint, 60000);
}

// The top-right corner: the "Data as of" badge (filled by showAsOf).
function injectAsOf() {
  const corner = document.createElement('div');
  corner.className = 'corner';
  corner.innerHTML = '<span id="as-of" class="as-of" hidden></span>';
  document.body.prepend(corner);
}
