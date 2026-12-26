"""
History store: a local DuckDB file holding the swarm's history, exported to
Parquet for the dashboard (which queries it with DuckDB-WASM over HTTP range
requests).

Retention: hourly for the last 7 full days, 6-hourly for the last 90 days,
daily for everything.

Tables (all times UTC):
  torrents        tid, btih, name, source, grp, size_gb, is_metadata,
                    first_seeded (the first hour it was seen with a seeder; null: never)
  hourly            ts, tid, seeders, leechers, completed, zero_since   (last 7 full days + today)
  sixhourly         ts, tid, seeders_min/avg/max, leechers_avg, completed_max, zero_since   (90 days)
  daily             day, tid, (same as sixhourly)
  status_hourly     ts, total, scraped, dead..healthy, dead_tb..healthy_tb, total_tb,
                    s1..s5, s6_8 and their _tb (exactly 1..5 seeders, 6-8),
                    scraped_at (when the hour's kept scrape, its latest, was taken)
  status_sixhourly  ts, (same, each the bucket's average of its hourly rows), samples
  status_daily      day, (same), samples
  lastseen_hourly   ts, since, n, tb: the hour's incomplete torrents by when
                    they were last seen with a seeder (since: when their run at
                    0 seeders began, to the 6-hour bucket if within 3 days of
                    ts, else to the day; null: never seen with one)
  lastseen_sixhourly, lastseen_daily   ts/day, since, n, tb (bucket averages)
  runs              tid, up, from_ts, last_ts   (kept for good): each torrent's
                    history as alternating runs, seeded (up: at least one
                    seeder) and unseeded (not up: 0), at the scrape's own
                    time. from_ts is the first scrape of the run, last_ts the
                    latest; the change happened between one run's last_ts and
                    the next's from_ts. A failed scrape neither ends a run nor
                    extends it, so a gap shows as last_ts well before the
                    next from_ts. Runs from before the table existed were
                    filled in from the hourly rows, to the hour.

Incomplete torrents (0 seeders) are split in two: 'dead' (incomplete, long
term) if it has never been seen with a seeder, as far back as history goes,
and 'lapsed' (incomplete, transient) if it has. zero_since is the hour a
torrent's current run at 0 seeders was first seen (null while it has seeders;
a failed scrape doesn't end a run); in a 6-hourly or daily row it is the
bucket's last hour's.

History begins with the first scrape ingested: every row, per torrent or per
status, comes from the same snapshots, and compact() keeps each status tier
from starting before its per-torrent tier.

6-hour buckets start at 00, 06, 12 and 18 UTC; ts is the bucket's start. A
bucket's or day's row is stored once, when it has closed (the latest hour is
in a later one); the one still open is worked out from its hourly rows at
export, so the exported current one is a running average. Storing the open
one meant replacing it every cycle, and DuckDB keeps a replaced row's old
version on disk: by 2026-12-26 sixhourly held 711k rows in 115M versions,
and the checkpoint ran out of memory at the 512 MB cap.

Exported layout (paths relative to the bucket root):
  torrents.parquet, hourly.parquet,
  status_hourly.parquet, status_sixhourly.parquet, status_daily.parquet,
  lastseen_hourly.parquet, lastseen_sixhourly.parquet, lastseen_daily.parquet,
  runs.parquet, sixhourly/<yyyy-mm>.parquet, daily/<year>.parquet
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

STATUS = ["dead", "lapsed", "critical", "endangered", "healthy"]  # dead: incomplete, long term; lapsed: transient
# Torrents by seeder count, finer than the statuses, for the chart's steps:
# exactly 1..5 (critical and endangered), and 6-8 (healthy's lower end; 9+ is
# healthy minus these).
SEED_BANDS = [(f"s{k}", f"= {k}") for k in range(1, 6)] + [("s6_8", "between 6 and 8")]
SEEDS = [k for k, _ in SEED_BANDS]
COUNT_COLS = ["total", "scraped"] + STATUS + SEEDS
TB_COLS = [f"{s}_tb" for s in STATUS] + ["total_tb"] + [f"{s}_tb" for s in SEEDS]
HOURLY_DAYS = 7
SIXHOURLY_DAYS = 90
# A 6-hourly or daily row from its hourly rows (by name: columns added by
# _migrate() sit at the end of older stores' tables).
SIX = "time_bucket(interval 6 hour, ts)"
PER_TORRENT = ("min(seeders) seeders_min, avg(seeders) seeders_avg, max(seeders) seeders_max, "
               "avg(leechers) leechers_avg, max(completed) completed_max, arg_max_null(zero_since, ts) zero_since")

SCHEMA = f"""
create sequence if not exists tid_seq start 1;
create table if not exists torrents (
  tid INTEGER primary key, btih VARCHAR unique, name VARCHAR, source VARCHAR,
  grp VARCHAR, size_gb DOUBLE, is_metadata BOOLEAN, first_seeded TIMESTAMP);
create table if not exists hourly (
  ts TIMESTAMP, tid INTEGER, seeders INTEGER, leechers INTEGER, completed INTEGER,
  zero_since TIMESTAMP, primary key (ts, tid));
create table if not exists sixhourly (
  ts TIMESTAMP, tid INTEGER, seeders_min INTEGER, seeders_avg DOUBLE, seeders_max INTEGER,
  leechers_avg DOUBLE, completed_max INTEGER, zero_since TIMESTAMP, primary key (ts, tid));
create table if not exists daily (
  day DATE, tid INTEGER, seeders_min INTEGER, seeders_avg DOUBLE, seeders_max INTEGER,
  leechers_avg DOUBLE, completed_max INTEGER, zero_since TIMESTAMP, primary key (day, tid));
create table if not exists status_hourly (
  ts TIMESTAMP primary key, {', '.join(c + ' INTEGER' for c in COUNT_COLS)},
  {', '.join(c + ' DOUBLE' for c in TB_COLS)}, scraped_at TIMESTAMP);
create table if not exists status_sixhourly (
  ts TIMESTAMP primary key, {', '.join(c + ' INTEGER' for c in COUNT_COLS)},
  {', '.join(c + ' DOUBLE' for c in TB_COLS)}, samples INTEGER);
create table if not exists status_daily (
  day DATE primary key, {', '.join(c + ' INTEGER' for c in COUNT_COLS)},
  {', '.join(c + ' DOUBLE' for c in TB_COLS)}, samples INTEGER);
create table if not exists lastseen_hourly (ts TIMESTAMP, since TIMESTAMP, n INTEGER, tb DOUBLE);
create table if not exists lastseen_sixhourly (ts TIMESTAMP, since TIMESTAMP, n DOUBLE, tb DOUBLE);
create table if not exists lastseen_daily (day DATE, since TIMESTAMP, n DOUBLE, tb DOUBLE);
create table if not exists runs (tid INTEGER, up BOOLEAN, from_ts TIMESTAMP, last_ts TIMESTAMP);
"""


def lastseen_since(ts, zero_since):
    """SQL for a lastseen row's 'since': when the run at 0 began, to the 6-hour
    bucket if it began within 3 days of ts (the page's finest cohorts are
    6-hour chunks over the latest day or two), else to the day."""
    return (f"case when {ts}::TIMESTAMP - {zero_since} < interval 3 day "
            f"then time_bucket(interval 6 hour, {zero_since}) else {zero_since}::DATE::TIMESTAMP end")


def parse_ts(s):
    return datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ")


class Store:
    def __init__(self, path=":memory:", memory_limit=None, threads=None):
        # On a small box, cap DuckDB rather than let it size itself to the machine.
        config = {k: v for k, v in (("memory_limit", memory_limit), ("threads", threads)) if v}
        self.con = duckdb.connect(str(path), config=config)
        self.con.execute(SCHEMA)
        self.full_compact = False  # set when a migration rewrites hourly rows
        self._migrate()

    def _columns(self, table):
        return {r[0] for r in self.con.execute(
            "select column_name from information_schema.columns where table_name = ?", [table]).fetchall()}

    def _migrate(self):
        """Bring a store made by an earlier version up to this schema."""
        c = self.con
        if c.execute("""select data_type from information_schema.columns
                        where table_name = 'lastseen_hourly' and column_name = 'since'""").fetchone()[0] == "DATE":
            # since was a day; now finer for recent runs. Rebuild from the stored
            # hours (compact() redoes the coarser tiers from them).
            for t in ("lastseen_hourly", "lastseen_sixhourly", "lastseen_daily"):
                c.execute(f"drop table {t}")
            c.execute(SCHEMA)
        fill_lastseen = not c.execute("select count(*) from lastseen_hourly").fetchone()[0]
        if not c.execute("select count(*) from runs").fetchone()[0]:
            # From the stored hours: each unbroken stretch of hours up, or not.
            # An eighth of the torrents at a time keeps the sort small.
            for k in range(8):
                c.execute(f"""insert into runs
                    select tid, up, min(ts), max(ts) from (
                      select tid, ts, up, sum(case when up is distinct from prev then 1 else 0 end)
                             over (partition by tid order by ts) run
                      from (select tid, ts, seeders > 0 up, lag(seeders > 0) over (partition by tid order by ts) prev
                            from hourly where seeders is not null and tid % 8 = {k}))
                    group by tid, up, run""")
        c.execute("alter table status_hourly add column if not exists scraped_at TIMESTAMP")
        for t in ("hourly", "sixhourly", "daily"):
            if "zero_since" not in self._columns(t):
                c.execute(f"alter table {t} add column zero_since TIMESTAMP")
                if t == "hourly":  # each zero-seeder run's first hour, from the hours we have
                    self.full_compact = True
                    c.execute("""update hourly h set zero_since = r.since from (
                        select ts, tid, min(ts) over (partition by tid, run) since from (
                          select ts, tid, seeders, sum(case when seeders > 0 then 1 else 0 end)
                                 over (partition by tid order by ts) run from hourly)
                        where seeders = 0) r
                      where h.ts = r.ts and h.tid = r.tid""")
        if "first_seeded" not in self._columns("torrents"):
            c.execute("alter table torrents add column first_seeded TIMESTAMP")
            c.execute("""update torrents t set first_seeded = h.first_ts from (
                select tid, min(ts) first_ts from hourly where seeders > 0 group by tid) h where h.tid = t.tid""")
        for t in ("status_hourly", "status_sixhourly", "status_daily"):
            if "lapsed" not in self._columns(t):
                # Before the split every incomplete torrent was 'dead'. Where the
                # hour's per-torrent rows still exist, split them properly;
                # elsewhere there's nothing to tell them apart by.
                c.execute(f"alter table {t} add column lapsed INTEGER")
                c.execute(f"alter table {t} add column lapsed_tb DOUBLE")
                c.execute(f"update {t} set lapsed = 0, lapsed_tb = 0")
                if t == "status_hourly":  # the coarser tiers are recomputed from it by compact()
                    c.execute("""update status_hourly s set dead = x.dead, lapsed = x.lapsed, dead_tb = x.dead_tb, lapsed_tb = x.lapsed_tb
                        from (select h.ts,
                                count(*) filter (h.seeders = 0 and (t.first_seeded is null or t.first_seeded > h.ts)) dead,
                                count(*) filter (h.seeders = 0 and t.first_seeded <= h.ts) lapsed,
                                round(coalesce(sum(t.size_gb) filter (h.seeders = 0 and (t.first_seeded is null or t.first_seeded > h.ts)), 0) / 1024, 1) dead_tb,
                                round(coalesce(sum(t.size_gb) filter (h.seeders = 0 and t.first_seeded <= h.ts), 0) / 1024, 1) lapsed_tb
                              from hourly h join torrents t using (tid) group by h.ts) x
                        where s.ts = x.ts""")
        for t in ("status_hourly", "status_sixhourly", "status_daily"):
            missing = [k for k in SEEDS if k not in self._columns(t)]
            if missing:
                for k in missing:
                    c.execute(f"alter table {t} add column {k} INTEGER")
                    c.execute(f"alter table {t} add column {k}_tb DOUBLE")
                if t == "status_hourly":  # from the stored hours (compact() redoes the coarser tiers)
                    for (ts,) in c.execute("select distinct ts from hourly").fetchall():
                        c.execute(f"update status_hourly set {', '.join(f'{k} = ?, {k}_tb = ?' for k in SEEDS)} where ts = ?",
                                  self._seed_counts(ts) + [ts])
        if fill_lastseen:
            for (ts,) in c.execute("select distinct ts from hourly order by ts").fetchall():
                self._add_lastseen(ts)

    def _seed_counts(self, hour):
        """[n, tb] for each of SEED_BANDS, flattened, for one stored hour."""
        row = self.con.execute(f"""select {', '.join(f"count(*) filter (h.seeders {cond}), "
                                                  f"round(coalesce(sum(t.size_gb) filter (h.seeders {cond}), 0) / 1024, 1)"
                                                  for _, cond in SEED_BANDS)}
            from hourly h join torrents t using (tid) where h.ts = ?""", [hour]).fetchone()
        return list(row)

    def _add_lastseen(self, hour):
        """lastseen_hourly rows for one stored hour, from its per-torrent rows."""
        c = self.con
        c.execute("delete from lastseen_hourly where ts = ?", [hour])
        c.execute(f"""insert into lastseen_hourly
            select h.ts, case when t.first_seeded is null or t.first_seeded > h.ts then null
                              else {lastseen_since('h.ts', 'h.zero_since')} end since,
                   count(*), round(sum(t.size_gb) / 1024, 2)
            from hourly h join torrents t using (tid) where h.ts = ? and h.seeders = 0 group by all""", [hour])

    def _add_runs(self, ts):
        """Carry each torrent's latest run on to this scrape (ts) if it's still
        up, or still not, and start a new run where it changed."""
        c = self.con
        c.execute("""create or replace temp table cur as select t.tid, s.live_seeders > 0 up
                     from snap s join torrents t using (btih) where s.live_seeders >= 0""")
        c.execute("""create or replace temp table latest as
                     select tid, max(from_ts) from_ts, arg_max(up, from_ts) up, max(last_ts) last_ts
                     from runs group by tid""")
        c.execute("""update runs r set last_ts = ? from cur, latest l
                     where r.tid = cur.tid and l.tid = cur.tid and r.from_ts = l.from_ts
                       and l.up = cur.up and r.last_ts < ?""", [ts, ts])
        c.execute("""insert into runs select cur.tid, cur.up, ?, ? from cur left join latest l using (tid)
                     where l.tid is null or (l.up <> cur.up and l.last_ts < ?)""", [ts, ts, ts])
        c.execute("drop table cur; drop table latest")

    # -- writing -------------------------------------------------------------

    def upsert(self, table, sql, params=None):
        """An insert or replace into table; if DuckDB refuses to commit it with a
        write-write conflict, rebuild the table and try once more. A commit
        that ran out of memory once left status_sixhourly's key index so that
        DuckDB 1.5.2 refused every later upsert of one bucket, and every cycle
        failed for six hours; a copy of the table with a fresh index took it."""
        try:
            return self.con.execute(sql, params) if params is not None else self.con.execute(sql)
        except duckdb.TransactionException as e:
            if "write-write conflict" not in str(e):
                raise
            print(f"store: {table}: {e}; rebuilding it and trying again", flush=True)
            self.rebuild(table)
            return self.con.execute(sql, params) if params is not None else self.con.execute(sql)

    def rebuild(self, table):
        """Copy a table into a fresh one with the same definition (so a fresh index)."""
        c = self.con
        ddl = c.execute("select sql from duckdb_tables() where table_name = ?", [table]).fetchone()[0]
        c.execute("begin")
        try:
            c.execute(f"create table {table}__rebuild as select * from {table}")
            c.execute(f"drop table {table}")
            c.execute(ddl)
            c.execute(f"insert into {table} select * from {table}__rebuild")
            c.execute(f"drop table {table}__rebuild")
            c.execute("commit")
        except Exception:
            c.execute("rollback")
            raise

    def add_status(self, stats):
        """One scrape's aggregate stats (generate_json's 'stats' dict)."""
        cols = COUNT_COLS + TB_COLS
        t = parse_ts(stats["scrape_time"])
        self.upsert("status_hourly",
            f"insert or replace into status_hourly (ts, {', '.join(cols)}, scraped_at) "
            f"values (date_trunc('hour', ?::TIMESTAMP), {', '.join('?' for _ in cols)}, ?)",
            [t] + [stats.get(c) for c in cols] + [t])

    def ingest_snapshot(self, snapshot_path):
        """A generate_json swarm_triage.json: per-torrent counts plus its stats.

        generate_json calls every torrent at 0 seeders 'dead'; this splits them
        into dead (long term: never seen with a seeder) and lapsed (transient:
        seen with one before). Returns the snapshot's stats with the split
        applied, the set of btihs that are dead (long term; the caller
        relabels the other 'dead' rows 'lapsed') and, for every torrent at 0
        seeders, when its run at 0 began: {btih: datetime}.
        """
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
        c.execute("""insert into torrents (tid, btih, name, source, grp, size_gb, is_metadata)
            select nextval('tid_seq'), btih, name, source, "group", data_size_gb, is_metadata
            from snap where btih not in (select btih from torrents)""")
        hour = ts.replace(minute=0, second=0, microsecond=0)
        # zero_since carries on from the torrent's previous stored hour.
        self.upsert("hourly", """insert or replace into hourly (ts, tid, seeders, leechers, completed, zero_since)
            select ?::TIMESTAMP, t.tid, nullif(s.live_seeders, -1), nullif(s.live_leechers, -1), nullif(s.live_completed, -1),
                   case when s.live_seeders = 0 then coalesce(p.zero_since, ?::TIMESTAMP)
                        when s.live_seeders = -1 or s.live_seeders is null then p.zero_since end
            from snap s join torrents t using (btih)
            left join (select tid, arg_max_null(zero_since, ts) zero_since from hourly where ts < ? group by tid) p
              on p.tid = t.tid""", [hour, hour, hour])
        c.execute("""update torrents t set first_seeded = ? from hourly h
            where h.tid = t.tid and h.ts = ? and h.seeders > 0 and t.first_seeded is null""", [hour, hour])
        long_term = {r[0] for r in c.execute("""select t.btih from hourly h join torrents t using (tid)
            where h.ts = ? and h.seeders = 0 and t.first_seeded is null""", [hour]).fetchall()}
        stats = dict(snap["stats"])
        sizes = {r["btih"]: r.get("data_size_gb") or 0 for r in snap["rows"] if r.get("danger") == "dead"}
        n_zero, tb_zero = stats.get("dead", len(sizes)), stats.get("dead_tb", sum(sizes.values()) / 1024)
        stats["dead"] = len(long_term)
        stats["dead_tb"] = round(sum(sizes.get(b, 0) for b in long_term) / 1024, 1)
        stats["lapsed"] = n_zero - stats["dead"]
        stats["lapsed_tb"] = round(tb_zero - stats["dead_tb"], 1)
        counts = self._seed_counts(hour)
        for i, k in enumerate(SEEDS):
            stats[k], stats[k + "_tb"] = counts[2 * i], counts[2 * i + 1]
        self.add_status(stats)
        self._add_lastseen(hour)
        self._add_runs(ts)
        zero_since = dict(c.execute("""select t.btih, h.zero_since from hourly h join torrents t using (tid)
            where h.ts = ? and h.seeders = 0""", [hour]).fetchall())
        return stats, long_term, zero_since

    def compact(self, now=None, full=False):
        """Store the 6-hourly and daily rows that have closed, then prune hourly.

        Each closed bucket and day is stored once, from its hourly rows; the
        open ones are left to export(). full=True redoes every one the hourly
        rows cover (after a migration rewrites them). Recomputing every row
        each cycle rewrote hundreds of thousands, and the memory those dirty
        pages held until the next checkpoint left the export none to sort
        with; recomputing just the latest two still left each replaced row's
        old version on disk, 100k a cycle.
        """
        now = now or datetime.now(timezone.utc).replace(tzinfo=None)
        today = datetime(now.year, now.month, now.day)
        cutoff = today - timedelta(days=HOURLY_DAYS)
        six_cutoff = today - timedelta(days=SIXHOURLY_DAYS)
        c = self.con
        # Status rows older than any per-torrent row (e.g. from older aggregate
        # history) are dropped, so every tier starts where per-torrent data does.
        c.execute("delete from status_hourly where ts < (select min(ts) from hourly)")
        six = SIX
        latest = c.execute("select max(ts) from hourly").fetchone()[0]
        if latest is not None:
            full = full or self.full_compact
            # Closed buckets and days not yet stored, each inserted once. A
            # stored row for the open one (older stores kept a running one)
            # goes, and full=True first drops every one the hourly rows cover.
            for table, key, k, open_k, step in (
                    ("sixhourly", "ts", SIX, f"time_bucket(interval 6 hour, '{latest}'::TIMESTAMP)", "interval 6 hour"),
                    ("daily", "day", "ts::DATE", f"'{latest}'::DATE", "interval 1 day")):
                first = f"(select min({k}) from hourly)"
                c.execute(f"delete from {table} where {key} >= {first if full else open_k}")
                c.execute(f"""insert into {table} by name select {k} as "{key}", tid, {PER_TORRENT} from hourly
                    where {k} < {open_k} and {k} >= coalesce((select max({key}) + {step} from {table}), {k})
                    group by all""")
        avgs = ", ".join([f"round(avg({col}))::INTEGER {col}" for col in COUNT_COLS] +
                         [f"round(avg({col}), 1) {col}" for col in TB_COLS])
        self.upsert("status_sixhourly", f"insert or replace into status_sixhourly by name select {six} ts, {avgs}, count(*) samples from status_hourly group by all")
        self.upsert("status_daily", f'insert or replace into status_daily by name select ts::DATE as "day", {avgs}, count(*) samples from status_hourly group by all')
        # Last-seen breakdowns: a bucket's average over its stored hours (an hour
        # without a given 'since' counts as 0 for it).
        for table, key in (("lastseen_sixhourly", six), ("lastseen_daily", "ts::DATE")):
            col = "day" if table == "lastseen_daily" else "ts"
            c.execute(f"delete from {table} where {col} in (select distinct {key} from lastseen_hourly)")
            c.execute(f"""insert into {table}
                select l.k, l.since, sum(l.n) / any_value(h.nh), round(sum(l.tb) / any_value(h.nh), 2)
                from (select {key} k, since, n, tb from lastseen_hourly) l
                join (select {key} k, count(*) nh from status_hourly group by 1) h using (k)
                group by l.k, l.since""")
        c.execute("delete from hourly where ts < ?", [cutoff])
        c.execute("delete from lastseen_hourly where ts < ?", [cutoff])
        c.execute("delete from lastseen_sixhourly where ts < ?", [six_cutoff])
        c.execute("delete from lastseen_sixhourly where ts < (select min(ts) from status_sixhourly)")
        c.execute("delete from lastseen_daily where day < (select min(day) from status_daily)")
        c.execute("delete from status_hourly where ts < ?", [cutoff])
        c.execute("delete from sixhourly where ts < ?", [six_cutoff])
        c.execute("delete from status_sixhourly where ts < ?", [six_cutoff])
        c.execute("delete from status_sixhourly where ts < (select min(ts) from sixhourly)")
        c.execute("delete from status_daily where day < (select min(day) from daily)")
        self.unbloat()
        # Write the changed pages out, so the export has the memory to sort with.
        c.execute("checkpoint")

    def unbloat(self, tables=("hourly", "sixhourly", "daily")):
        """Rebuild any of the big tables whose rows' versions are over twice its rows.

        DuckDB keeps the old version of a deleted or replaced row on disk
        until its whole row group goes, and estimated_size counts them."""
        for t in tables:
            est = self.con.execute("select estimated_size from duckdb_tables() where table_name = ?", [t]).fetchone()[0]
            if est > 200_000:
                n = self.con.execute(f"select count(*) from {t}").fetchone()[0]
                if est > 2 * n:
                    print(f"store: {t}: {n} rows in {est} versions; rebuilding it", flush=True)
                    self.rebuild(t)

    # -- exporting -----------------------------------------------------------

    def export(self, outdir, all_years=False):
        """Write the Parquet files; returns the relative paths written."""
        out = Path(outdir)
        (out / "daily").mkdir(parents=True, exist_ok=True)
        opts = "(format parquet, compression zstd, row_group_size 100000)"
        written = []
        # The stored (closed) buckets and days, and the open ones from their hourly rows.
        latest = self.con.execute("select max(ts) from hourly").fetchone()[0]
        for table, key, k, open_k in (
                ("sixhourly", "ts", SIX, f"time_bucket(interval 6 hour, '{latest}'::TIMESTAMP)"),
                ("daily", "day", "ts::DATE", f"'{latest}'::DATE")):
            sql = f"select * from {table}"
            if latest is not None:
                sql += (f' where {key} < {open_k} union all by name select {k} as "{key}", tid, {PER_TORRENT} '
                        f"from hourly where {k} >= {open_k} group by all")
            self.con.execute(f"create or replace temp view {table}_all as {sql}")

        def copy(sql, rel):
            tmp = out / (rel + ".tmp")
            self.con.execute(f"copy ({sql}) to '{tmp}' {opts}")
            tmp.replace(out / rel)
            written.append(rel)

        copy("select * from torrents order by tid", "torrents.parquet")
        copy("select * from hourly order by tid, ts", "hourly.parquet")
        copy("select * from status_hourly order by ts", "status_hourly.parquet")
        copy("select * from status_sixhourly order by ts", "status_sixhourly.parquet")
        copy("select * from status_daily order by day", "status_daily.parquet")
        copy("select * from lastseen_hourly order by ts, since", "lastseen_hourly.parquet")
        copy("select * from lastseen_sixhourly order by ts, since", "lastseen_sixhourly.parquet")
        copy("select * from lastseen_daily order by day, since", "lastseen_daily.parquet")
        copy("select * from runs order by tid, from_ts", "runs.parquet")
        (out / "sixhourly").mkdir(exist_ok=True)
        months = [r[0] for r in self.con.execute(
            "select distinct strftime(ts, '%Y-%m') from sixhourly_all order by 1").fetchall()]
        for f in (out / "sixhourly").glob("*.parquet"):  # months that aged out
            if f.stem not in months:
                f.unlink()
        recent_month = (datetime.now(timezone.utc) - timedelta(days=HOURLY_DAYS + 1)).strftime("%Y-%m")
        for m in months:
            if all_years or m >= recent_month or not (out / "sixhourly" / f"{m}.parquet").exists():
                copy(f"select * from sixhourly_all where strftime(ts, '%Y-%m') = '{m}' order by tid, ts",
                     f"sixhourly/{m}.parquet")
        years = [r[0] for r in self.con.execute(
            "select distinct year(day) from daily_all order by 1").fetchall()]
        recent = (datetime.now(timezone.utc) - timedelta(days=HOURLY_DAYS + 1)).year
        for y in years:
            if all_years or y >= recent or not (out / "daily" / f"{y}.parquet").exists():
                copy(f"select * from daily_all where year(day) = {y} order by tid, day", f"daily/{y}.parquet")
        return written


def md5(path):
    return hashlib.md5(Path(path).read_bytes()).hexdigest()
