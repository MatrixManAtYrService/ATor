"""
History store: a local DuckDB file holding the swarm's history, exported to
Parquet for the dashboard (which queries it with DuckDB-WASM over HTTP range
requests).

Retention: hourly for the last 7 full days, 6-hourly for the last 90 days,
daily for everything.

Tables (all times UTC):
  torrents        tid, btih, name, source, grp, size_gb, is_metadata
  hourly            ts, tid, seeders, leechers, completed       (last 7 full days + today)
  sixhourly         ts, tid, seeders_min/avg/max, leechers_avg, completed_max   (90 days)
  daily             day, tid, (same as sixhourly)
  status_hourly     ts, total, scraped, dead..healthy, dead_tb..healthy_tb, total_tb
  status_sixhourly  ts, (same, each the bucket's average of its hourly rows), samples
  status_daily      day, (same), samples

6-hour buckets start at 00, 06, 12 and 18 UTC; ts is the bucket's start. A
bucket's or day's row is recomputed from hourly rows for as long as those
exist, so the current one is a running average; once its hourly rows are
pruned it is frozen.

Exported layout (paths relative to the bucket root):
  extent.parquet (tier, first_ts, last_ts: what the per-torrent tables cover, which
  can start later than the status tables when those were seeded from older
  aggregate history),
  torrents.parquet, hourly.parquet,
  status_hourly.parquet, status_sixhourly.parquet, status_daily.parquet,
  sixhourly/<yyyy-mm>.parquet, daily/<year>.parquet
Per-torrent files are sorted by (tid, time) so one torrent's history is a
small contiguous range.
"""

import csv
import hashlib
import json
import os
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import duckdb

STATUS = ["dead", "critical", "endangered", "healthy"]
COUNT_COLS = ["total", "scraped"] + STATUS
TB_COLS = [f"{s}_tb" for s in STATUS] + ["total_tb"]
HOURLY_DAYS = 7
SIXHOURLY_DAYS = 90

SCHEMA = f"""
create sequence if not exists tid_seq start 1;
create table if not exists torrents (
  tid INTEGER primary key, btih VARCHAR unique, name VARCHAR, source VARCHAR,
  grp VARCHAR, size_gb DOUBLE, is_metadata BOOLEAN);
create table if not exists hourly (
  ts TIMESTAMP, tid INTEGER, seeders INTEGER, leechers INTEGER, completed INTEGER,
  primary key (ts, tid));
create table if not exists sixhourly (
  ts TIMESTAMP, tid INTEGER, seeders_min INTEGER, seeders_avg DOUBLE, seeders_max INTEGER,
  leechers_avg DOUBLE, completed_max INTEGER, primary key (ts, tid));
create table if not exists daily (
  day DATE, tid INTEGER, seeders_min INTEGER, seeders_avg DOUBLE, seeders_max INTEGER,
  leechers_avg DOUBLE, completed_max INTEGER, primary key (day, tid));
create table if not exists status_hourly (
  ts TIMESTAMP primary key, {', '.join(c + ' INTEGER' for c in COUNT_COLS)},
  {', '.join(c + ' DOUBLE' for c in TB_COLS)});
create table if not exists status_sixhourly (
  ts TIMESTAMP primary key, {', '.join(c + ' INTEGER' for c in COUNT_COLS)},
  {', '.join(c + ' DOUBLE' for c in TB_COLS)}, samples INTEGER);
create table if not exists status_daily (
  day DATE primary key, {', '.join(c + ' INTEGER' for c in COUNT_COLS)},
  {', '.join(c + ' DOUBLE' for c in TB_COLS)}, samples INTEGER);
"""


def parse_ts(s):
    return datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ")


class Store:
    def __init__(self, path=":memory:", memory_limit=None, threads=None):
        # On a small box, cap DuckDB rather than let it size itself to the machine.
        config = {k: v for k, v in (("memory_limit", memory_limit), ("threads", threads)) if v}
        self.con = duckdb.connect(str(path), config=config)
        self.con.execute(SCHEMA)

    # -- writing -------------------------------------------------------------

    def is_empty(self):
        return self.con.execute("select count(*) from status_hourly").fetchall()[0][0] == 0 and \
            self.con.execute("select count(*) from status_daily").fetchall()[0][0] == 0

    def add_status(self, stats):
        """One scrape's aggregate stats (generate_json's 'stats' dict)."""
        cols = COUNT_COLS + TB_COLS
        self.con.execute(
            f"insert or replace into status_hourly (ts, {', '.join(cols)}) "
            f"values (date_trunc('hour', ?::TIMESTAMP), {', '.join('?' for _ in cols)})",
            [parse_ts(stats["scrape_time"])] + [stats.get(c) for c in cols])

    def seed_status_from_history(self, history_path):
        """Load an existing history.jsonl (aggregates only) into the status tables."""
        n = 0
        for line in Path(history_path).read_text().splitlines():
            if line.strip():
                self.add_status(json.loads(line))
                n += 1
        return n

    def ingest_snapshot(self, snapshot_path):
        """A generate_json swarm_triage.json: per-torrent counts plus its stats."""
        snap = json.loads(Path(snapshot_path).read_text())
        ts = parse_ts(snap["stats"]["scrape_time"])
        c = self.con
        # The snapshot is one large JSON value; DuckDB's read_json would reserve
        # memory for its declared maximum size. Python parses it and hands over
        # just the columns needed, as CSV.
        cols = ["btih", "name", "source", "group", "data_size_gb", "is_metadata",
                "live_seeders", "live_leechers", "live_completed"]
        fd, tmp = tempfile.mkstemp(suffix=".csv")
        try:
            with os.fdopen(fd, "w", newline="") as f:
                w = csv.writer(f)
                w.writerow(cols)
                for r in snap["rows"]:
                    w.writerow([("true" if r.get(k) else "false") if k == "is_metadata" else r.get(k) for k in cols])
            c.execute("""create or replace temp table snap as select * from read_csv(?, header = true, columns = {
                'btih': 'VARCHAR', 'name': 'VARCHAR', 'source': 'VARCHAR', 'group': 'VARCHAR',
                'data_size_gb': 'DOUBLE', 'is_metadata': 'BOOLEAN', 'live_seeders': 'INTEGER',
                'live_leechers': 'INTEGER', 'live_completed': 'INTEGER'})""", [tmp])
        finally:
            os.unlink(tmp)
        c.execute("""insert into torrents
            select nextval('tid_seq'), btih, name, source, "group", data_size_gb, is_metadata
            from snap where btih not in (select btih from torrents)""")
        c.execute("""insert or replace into hourly
            select date_trunc('hour', ?::TIMESTAMP), t.tid,
                   nullif(s.live_seeders, -1), nullif(s.live_leechers, -1), nullif(s.live_completed, -1)
            from snap s join torrents t using (btih)""", [ts])
        self.add_status(snap["stats"])

    def compact(self, now=None):
        """Recompute daily rows from whatever hourly rows exist, then prune hourly."""
        now = now or datetime.now(timezone.utc).replace(tzinfo=None)
        today = datetime(now.year, now.month, now.day)
        cutoff = today - timedelta(days=HOURLY_DAYS)
        six_cutoff = today - timedelta(days=SIXHOURLY_DAYS)
        c = self.con
        six = "time_bucket(interval 6 hour, ts)"
        per_torrent = "min(seeders), avg(seeders), max(seeders), avg(leechers), max(completed)"
        c.execute(f"insert or replace into sixhourly select {six}, tid, {per_torrent} from hourly group by all")
        c.execute(f"insert or replace into daily select ts::DATE, tid, {per_torrent} from hourly group by all")
        avgs = ", ".join([f"round(avg({col}))::INTEGER" for col in COUNT_COLS] +
                         [f"round(avg({col}), 1)" for col in TB_COLS])
        c.execute(f"insert or replace into status_sixhourly select {six}, {avgs}, count(*) from status_hourly group by all")
        c.execute(f"insert or replace into status_daily select ts::DATE, {avgs}, count(*) from status_hourly group by all")
        c.execute("delete from hourly where ts < ?", [cutoff])
        c.execute("delete from status_hourly where ts < ?", [cutoff])
        c.execute("delete from sixhourly where ts < ?", [six_cutoff])
        c.execute("delete from status_sixhourly where ts < ?", [six_cutoff])

    # -- exporting -----------------------------------------------------------

    def export(self, outdir, all_years=False):
        """Write the Parquet files; returns the relative paths written."""
        out = Path(outdir)
        (out / "daily").mkdir(parents=True, exist_ok=True)
        opts = "(format parquet, compression zstd, row_group_size 100000)"
        written = []

        def copy(sql, rel):
            tmp = out / (rel + ".tmp")
            self.con.execute(f"copy ({sql}) to '{tmp}' {opts}")
            tmp.replace(out / rel)
            written.append(rel)

        copy("""select 'hourly' tier, min(ts) first_ts, max(ts) last_ts from hourly
                union all select 'sixhourly', min(ts), max(ts) from sixhourly
                union all select 'daily', min(day)::TIMESTAMP, max(day)::TIMESTAMP from daily""", "extent.parquet")
        copy("select * from torrents order by tid", "torrents.parquet")
        copy("select * from hourly order by tid, ts", "hourly.parquet")
        copy("select * from status_hourly order by ts", "status_hourly.parquet")
        copy("select * from status_sixhourly order by ts", "status_sixhourly.parquet")
        copy("select * from status_daily order by day", "status_daily.parquet")
        (out / "sixhourly").mkdir(exist_ok=True)
        months = [r[0] for r in self.con.execute(
            "select distinct strftime(ts, '%Y-%m') from sixhourly order by 1").fetchall()]
        for f in (out / "sixhourly").glob("*.parquet"):  # months that aged out
            if f.stem not in months:
                f.unlink()
        recent_month = (datetime.now(timezone.utc) - timedelta(days=HOURLY_DAYS + 1)).strftime("%Y-%m")
        for m in months:
            if all_years or m >= recent_month or not (out / "sixhourly" / f"{m}.parquet").exists():
                copy(f"select * from sixhourly where strftime(ts, '%Y-%m') = '{m}' order by tid, ts",
                     f"sixhourly/{m}.parquet")
        years = [r[0] for r in self.con.execute(
            "select distinct year(day) from daily order by 1").fetchall()]
        recent = (datetime.now(timezone.utc) - timedelta(days=HOURLY_DAYS + 1)).year
        for y in years:
            if all_years or y >= recent or not (out / "daily" / f"{y}.parquet").exists():
                copy(f"select * from daily where year(day) = {y} order by tid, day", f"daily/{y}.parquet")
        return written


def md5(path):
    return hashlib.md5(Path(path).read_bytes()).hexdigest()
