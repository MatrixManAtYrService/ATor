"""
The bucket's front page (index.html): every published file, what it holds,
its columns, its size and when it was last updated, and how to read it.

    html = render(files, schemas, stats, now)

files:   [{"path": "daily/2026.parquet", "size": bytes, "updated": datetime (UTC)}]
schemas: {"daily/2026.parquet": [("day", "DATE"), ...]} for the Parquet files
         (one file per pattern is enough; see describe_parquet)
stats:   the latest snapshot's stats dict (scrape_time, total, ...)
"""

import html
from datetime import datetime
from fnmatch import fnmatch

BASE = "https://peerwise.observer/"
BROWSER = "https://matrixmanatyrservice.github.io/ATor/"
REPO = "https://github.com/MatrixManAtYrService/ATor"
UPSTREAM = "https://github.com/Project-ELYX/ATor"

# What every column means, shared across the files that use it.
COLUMNS = {
    "tid": "torrent id within these files (join to torrents.parquet); not stable across other datasets",
    "btih": "BitTorrent info hash (v1, 40 hex digits)",
    "name": "torrent file name, from Anna's Archive's torrent list",
    "source": "Anna's Archive collection",
    "grp": "Anna's Archive group (top-level grouping of collections)",
    "size_gb": "size of the torrent's data in GB",
    "is_metadata": "true for metadata torrents (as opposed to content)",
    "first_seeded": "first hour this torrent was seen with a seeder; null: never (since collection began)",
    "ts": "start of the hour or 6-hour bucket (UTC)",
    "day": "the day (UTC)",
    "seeders": "seeders reported by the tracker at the hour's latest scrape; null if that scrape failed",
    "leechers": "leechers reported by the tracker",
    "completed": "times the tracker has seen the torrent downloaded in full",
    "zero_since": "while at 0 seeders: the hour this run at 0 began (null while seeded; a failed scrape doesn't end a run). "
                  "In 6-hourly/daily rows, as of the bucket's last hour",
    "seeders_min": "fewest seeders seen in the bucket",
    "seeders_avg": "average seeders over the bucket's hourly samples",
    "seeders_max": "most seeders seen in the bucket",
    "leechers_avg": "average leechers over the bucket",
    "completed_max": "highest completed count in the bucket",
    "total": "torrents tracked",
    "scraped": "torrents the tracker answered for",
    "dead": "incomplete, long term: 0 seeders and never seen with a seeder since collection began",
    "lapsed": "incomplete, transient: 0 seeders now, but seen with a seeder before",
    "critical": "1-2 seeders",
    "endangered": "3-5 seeders",
    "healthy": "more than 5 seeders",
    "s1": "exactly 1 seeder (likewise s2..s5)",
    "s6_8": "6 to 8 seeders",
    "total_tb": "size of all tracked torrents, TB",
    "scraped_at": "when the hour's kept (latest) scrape was taken",
    "samples": "hourly rows averaged into this bucket",
    "since": "when (UTC) these torrents' runs at 0 seeders began, i.e. when they were last seen seeded: "
             "the start of its 6-hour bucket if within 3 days of the row's time, else of its day; null: never seen seeded",
    "n": "how many incomplete torrents (an average over the bucket in the 6-hourly/daily files)",
    "tb": "their size in TB",
}


def col_doc(name):
    if name in COLUMNS:
        return COLUMNS[name]
    if name.endswith("_tb") and name[:-3] in COLUMNS:
        return "size of the torrents counted in " + name[:-3] + ", TB"
    if name[:1] == "s" and name[1:].isdigit():
        return "exactly " + name[1:] + " seeders"
    return ""


# The files, in the order shown: (pattern, title, description, cadence).
FILES = [
    ("swarm_triage.json", "Latest snapshot",
     "Every torrent's latest scrape as JSON: <code>{stats, rows}</code>. Rows carry btih, name, source, group, "
     "data_size_gb, live_seeders / live_leechers / live_completed (-1: scrape failed), danger "
     "(dead = incomplete long term, lapsed = incomplete transient, critical, endangered, healthy, unknown), "
     "incomplete_since (incomplete torrents: when their run at 0 seeders began), anna_score, magnet. "
     "Served gzip-encoded (browsers and most HTTP clients decompress it transparently).",
     "every scrape"),
    ("history.jsonl", "Status history (JSON lines)",
     "One line per scrape: that snapshot's <code>stats</code> (counts and TB per status). Gzip-encoded. "
     "The Parquet status files below hold the same series, aggregated.",
     "every scrape"),
    ("torrents.parquet", "Torrents",
     "One row per torrent ever tracked; the other per-torrent files refer to it by <code>tid</code>.",
     "every scrape"),
    ("hourly.parquet", "Per torrent, hourly",
     "Each torrent's seeders, leechers and completed count per hour (the hour's latest scrape), "
     "for the last 7 full days and today. Sorted by (tid, ts).",
     "every scrape"),
    ("sixhourly/*.parquet", "Per torrent, 6-hourly (one file per month)",
     "6-hour buckets (00, 06, 12, 18 UTC) for the last 90 days, summarizing the hourly rows. "
     "Sorted by (tid, ts). A month's file is rewritten while its buckets can still change.",
     "the current month: every scrape"),
    ("daily/*.parquet", "Per torrent, daily (one file per year)",
     "Daily buckets for all of history. Sorted by (tid, day).",
     "the current year: every scrape"),
    ("status_hourly.parquet", "Status counts, hourly",
     "How many torrents (and TB) were in each status, per hour, for the last 7 full days and today.",
     "every scrape"),
    ("status_sixhourly.parquet", "Status counts, 6-hourly",
     "The same, averaged over 6-hour buckets, for the last 90 days.", "every scrape"),
    ("status_daily.parquet", "Status counts, daily",
     "The same, averaged per day, for all of history.", "every scrape"),
    ("lastseen_hourly.parquet", "Incomplete torrents by when last seeded, hourly",
     "Per hour: the incomplete torrents grouped by when they were last seen with a seeder "
     "(<code>since</code>; null: never). Last 7 full days and today.", "every scrape"),
    ("lastseen_sixhourly.parquet", "Incomplete torrents by when last seeded, 6-hourly",
     "The same, averaged over 6-hour buckets, for the last 90 days.", "every scrape"),
    ("lastseen_daily.parquet", "Incomplete torrents by when last seeded, daily",
     "The same, averaged per day, for all of history.", "every scrape"),
]


def human(n):
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return (f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}")
        n /= 1024


def when(dt):
    return dt.strftime("%Y-%m-%d %H:%M UTC")


def render(files, schemas, stats, now):
    e = html.escape
    scrape = stats.get("scrape_time", "")
    sections = []
    for pattern, title, desc, cadence in FILES:
        matched = sorted((f for f in files if fnmatch(f["path"], pattern)), key=lambda f: f["path"])
        if not matched:
            continue
        rows = "".join(
            f'<tr><td><a href="{e(f["path"])}"><code>{e(f["path"])}</code></a></td>'
            f'<td class="num">{human(f["size"])}</td><td>{when(f["updated"])}</td></tr>'
            for f in matched)
        schema = next((schemas[f["path"]] for f in reversed(matched) if f["path"] in schemas), None)
        cols = ""
        if schema:
            cols = ('<details><summary>Columns</summary><table class="cols"><tbody>' +
                    "".join(f"<tr><td><code>{e(c)}</code></td><td><code>{e(t)}</code></td><td>{e(col_doc(c))}</td></tr>"
                            for c, t in schema) + "</tbody></table></details>")
        sections.append(f"""
<section>
  <h3>{e(title)}</h3>
  <p>{desc} <span class="cadence">Updated: {e(cadence)}.</span></p>
  <table class="files"><thead><tr><th>File</th><th>Size</th><th>Last updated</th></tr></thead><tbody>{rows}</tbody></table>
  {cols}
</section>""")

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Anna's Archive torrent swarm data</title>
<style>
  :root {{ color-scheme: dark; --bg: #0d1117; --bg2: #161b22; --border: #30363d; --text: #e6edf3; --text2: #8b949e; --blue: #58a6ff; }}
  body {{ background: var(--bg); color: var(--text); font: 15px/1.55 -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; margin: 0; }}
  main {{ max-width: 980px; margin: 0 auto; padding: 28px 20px 60px; }}
  h1 {{ font-size: 26px; margin: 0 0 4px; }} h2 {{ font-size: 19px; margin: 34px 0 8px; }} h3 {{ font-size: 16px; margin: 0 0 4px; }}
  a {{ color: var(--blue); text-decoration: none; }} a:hover {{ text-decoration: underline; }}
  code, pre {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }}
  pre {{ background: var(--bg2); border: 1px solid var(--border); border-radius: 6px; padding: 12px 14px; overflow-x: auto; }}
  .sub {{ color: var(--text2); margin: 0 0 18px; }}
  .asof {{ display: inline-block; background: var(--bg2); border: 1px solid var(--border); border-radius: 6px; padding: 6px 12px; }}
  section {{ background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; margin: 12px 0; }}
  section p {{ margin: 0 0 8px; }}
  .cadence {{ color: var(--text2); }}
  table {{ border-collapse: collapse; width: 100%; }}
  th, td {{ text-align: left; padding: 4px 10px 4px 0; border-bottom: 1px solid var(--border); vertical-align: top; }}
  th {{ color: var(--text2); font-weight: 500; font-size: 13px; }}
  td.num {{ text-align: right; white-space: nowrap; }}
  .files td:first-child {{ width: 55%; }}
  .cols td {{ font-size: 13px; }} .cols td:nth-child(3) {{ color: var(--text2); }}
  details {{ margin-top: 8px; }} summary {{ cursor: pointer; color: var(--text2); font-size: 13px; }}
  ul {{ padding-left: 20px; }} li {{ margin: 3px 0; }}
</style>
</head>
<body>
<main>
  <h1>Anna's Archive torrent swarm data</h1>
  <p class="sub">Seeders and leechers for every torrent in Anna's Archive's torrent list, scraped from the
    tracker every 15 minutes, with history. Shown at the <a href="{BROWSER}">Torrent Swarm Browser</a>;
    free for anyone to use in their own tools.</p>
  <p class="asof">Latest scrape: <strong>{e(scrape.replace("T", " ").replace("Z", " UTC"))}</strong> &middot;
    {stats.get("total", 0):,} torrents &middot; this page generated {when(now)}</p>

  <h2>Using these files</h2>
  <ul>
    <li><strong>Fetch them directly</strong> from <code>{BASE}&lt;path&gt;</code>. CORS is open to the origins that
      use them; <a href="{REPO}/issues">open an issue</a> to have yours added for in-browser use (server-side
      fetches need nothing).</li>
    <li><strong>Parquet supports HTTP range requests</strong>, so DuckDB (including DuckDB-WASM), Polars or
      PyArrow read only the parts a query needs. Per-torrent files are sorted by torrent, so one torrent's
      history is a small read.</li>
    <li><strong>Caching:</strong> files are served with <code>max-age=60</code>. To be sure of fresh bytes, add
      any query string that changes per scrape, e.g. <code>?v=&lt;scrape time&gt;</code>.</li>
    <li><strong>Times are UTC.</strong> Collection began on 2026-12-19; nothing here goes back further.</li>
    <li><strong>Retention:</strong> hourly rows for the last 7 full days, 6-hourly for 90 days, daily forever.</li>
    <li>Please poll at most every few minutes; a new scrape lands every 15.</li>
  </ul>
  <pre>-- DuckDB: the 20 largest torrents that have never been seen with a seeder
install httpfs; load httpfs;
select btih, name, size_gb
from read_parquet('{BASE}torrents.parquet')
where first_seeded is null
order by size_gb desc limit 20;

-- one torrent's daily seeders (list the files: wildcards don't work over HTTPS)
select d.day, d.seeders_min, d.seeders_avg, d.seeders_max
from read_parquet(['{BASE}daily/2026.parquet']) d
join read_parquet('{BASE}torrents.parquet') t using (tid)
where t.btih = '&lt;info hash&gt;' order by d.day;</pre>

  <h2>Files</h2>
  {"".join(sections)}

  <h2>About</h2>
  <p>Scraped with <a href="{UPSTREAM}">Project-ELYX/ATor</a>'s scraper (UDP tracker scrape, BEP 15) from a
    single seedbox; the history store and this page are from <a href="{REPO}">MatrixManAtYrService/ATor</a>.
    The code is in the public domain, and the data is free to use. Questions, problems or requests:
    <a href="{REPO}/issues">GitHub issues</a>.</p>
</main>
</body>
</html>
"""


def describe_parquet(con, local):
    """{path: [(column, type)]} for the newest file of each FILES pattern;
    local maps each published path to its file on disk."""
    out = {}
    for pattern, *_ in FILES:
        matched = sorted(p for p in local if fnmatch(p, pattern) and p.endswith(".parquet"))
        if matched:
            rows = con.execute("describe select * from read_parquet(?)", [str(local[matched[-1]])]).fetchall()
            out[matched[-1]] = [(r[0], r[1]) for r in rows]
    return out
