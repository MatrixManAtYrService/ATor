#!/usr/bin/env python3
"""
Serve the dashboard (docs/) with fabricated swarm data, for working on the UI
without waiting for real history to accumulate.

    nix run .#fakedata                  # a year of history on :8770
    nix run .#fakedata -- --days 30     # a month (the 6M button should hide)

Everything is invented: torrent names, hashes, counts. The data goes through
helper/store.py, the same history store the seedbox publishes, so the page
sees exactly the files it gets from R2:

  /torrents.parquet  /hourly.parquet  /daily/<year>.parquet
  /status_hourly.parquet  /status_daily.parquet
  /swarm_triage.json  /history.jsonl     (the latest snapshot; aggregates as JSON lines)

Retention is the store's: hourly for the last 7 full days, daily before.
All other paths are served from the docs folder on disk, with HTTP range
requests (DuckDB-WASM reads Parquet that way).
"""

import argparse
import json
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "helper"))
import indexpage  # noqa: E402
from store import HOURLY_DAYS, SIXHOURLY_DAYS, Store, lastseen_since  # noqa: E402

SOURCES = ["libgen_rs_non_fic", "libgen_rs_fic", "libgen_li_fic", "zlib", "ia", "duxiu",
           "upload", "aa_magazines", "scihub", "nexusstc", "worldcat", "hathitrust"]

# Deterministic per-key uniforms in [0, 1).
U = "((hash({}) % 1000000) / 1000000.0)"


def u(*keys):
    return U.format(", ".join(keys))


# A torrent's seeder level at progress p (0 = start of history, 1 = now):
# a starting state, a long-run gain (volunteers arriving) or loss, plus noise;
# 0 from p = stop on, for torrents that stop (null: never).
LEVEL = f"""case when stop is not null and p >= stop then 0 else greatest(0, round(
    s0 + gain * p
    + case when {{cycle}} and s0 + gain * p >= 3 then 1.0 * sin(2 * pi() * (hour(t) + 3 * {u('tid', "'ph'")}) / 24) else 0 end
    + case when {u('tid', 'epoch(t)')} < 0.25 and s0 + gain * p > 0.5 then ({u('tid', 'epoch(t)', "'n'")} * 3)::INT - 1 else 0 end
))::INTEGER end"""


def build(store, days, total):
    c = store.con
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    start = now - timedelta(days=days)
    cut = datetime(now.year, now.month, now.day) - timedelta(days=HOURLY_DAYS)
    six_cut = datetime(now.year, now.month, now.day) - timedelta(days=SIXHOURLY_DAYS)
    c.execute(f"""create table params as
        select tid,
          case when a < 0.28 then 0 when a < 0.42 then 1 + (b * 3)::INT
               when a < 0.72 then 1 + (b * 2)::INT
               when a < 0.96 then 3 + (b * 3)::INT else 6 + (b * 40)::INT end as s0,
          -- 0.28-0.42 go missing (incomplete, transient), seeded until then:
          -- 0.35-0.42 fade out somewhere in the year; 0.28-0.35 stop suddenly,
          -- recently, a third each in the last 30 hours, the 9 days before and
          -- the month before that, so the page's finer cohorts have torrents
          case when a >= 0.35 and a < 0.42 then -(1 + (b * 3)::INT) / (0.1 + 0.85 * d)
               when a >= 0.28 and a < 0.35 then 0
               when d < 0.12 then -(d * 40) else pow(g, 3) * 12 end as gain,
          case when a >= 0.28 and a < 0.35 then 1 - 3600 * (case when r1 < 1 / 3 then r2 * 30
               when r1 < 2 / 3 then 30 + r2 * 216 else 246 + r2 * 720 end) / {(now - start).total_seconds()}
          end as stop
        from (select range + 1 as tid from range({total})),
        lateral (select {u('tid', "'a'")} a, {u('tid', "'b'")} b, {u('tid', "'g'")} g, {u('tid', "'d'")} d,
                        {u('tid', "'r1'")} r1, {u('tid', "'r2'")} r2)""")
    c.execute(f"""insert into torrents (tid, btih, name, source, grp, size_gb, is_metadata)
        select tid, substr(sha256('fake-' || tid), 1, 40),
          'fake_' || list_element(?, (hash(tid, 'src') % {len(SOURCES)})::INT + 1) || '_' || lpad(tid::VARCHAR, 5, '0') || '.torrent',
          list_element(?, (hash(tid, 'src2') % {len(SOURCES)})::INT + 1), 'fake',
          round(least(1200, exp(3.3 + 1.3 * sqrt(-2 * ln(greatest(1e-9, {u('tid', "'z1'")}))) * cos(2 * pi() * {u('tid', "'z2'")}))), 2),
          {u('tid', "'m'")} < 0.02
        from params""", [SOURCES, SOURCES])
    span = (now - start).total_seconds()
    # Daily rows before the hourly window: the level at noon, with a little spread.
    c.execute(f"""insert into daily (day, tid, seeders_min, seeders_avg, seeders_max, leechers_avg, completed_max)
        select day, tid, greatest(0, lvl - (case when {u('tid', 'day', "'mn'")} < 0.4 then 1 else 0 end)),
               lvl, lvl + (case when lvl >= 3 then 1 else 0 end),
               ({u('tid', 'day', "'l'")} * 12)::INT, (gain * 30 * p)::INT + 1
        from (select day, tid, s0, gain, p, {LEVEL.format(cycle='false')} as lvl from (
            select d.day, prm.*, d.day + interval 12 hour as t,
                   least(1, greatest(0, epoch(d.day + interval 12 hour) - epoch(?::TIMESTAMP)) / {span}) as p
            from (select unnest(range(?::DATE::TIMESTAMP, ?::DATE::TIMESTAMP, interval 1 day))::DATE as day) d, params prm))""",
              [start, start.date(), cut.date()])
    # 6-hourly rows between the 90-day and 7-day cutoffs, each at its bucket's middle.
    six_from = max(six_cut, start.replace(hour=start.hour // 6 * 6, minute=0, second=0, microsecond=0))
    c.execute(f"""insert into sixhourly (ts, tid, seeders_min, seeders_avg, seeders_max, leechers_avg, completed_max)
        select b, tid, greatest(0, lvl - (case when {u('tid', 'epoch(b)', "'mn'")} < 0.4 then 1 else 0 end)),
               lvl, lvl + (case when lvl >= 3 then 1 else 0 end),
               ({u('tid', 'epoch(b)', "'l'")} * 12)::INT, (gain * 30 * p)::INT + 1
        from (select b, tid, s0, gain, p, {LEVEL.format(cycle='true')} as lvl from (
            select s.b, s.b + interval 3 hour as t, prm.*,
                   least(1, greatest(0, epoch(s.b + interval 3 hour) - epoch(?::TIMESTAMP)) / {span}) as p
            from (select unnest(range(?::TIMESTAMP, ?::TIMESTAMP, interval 6 hour)) as b) s, params prm))""",
              [start, six_from, cut])

    # Hourly rows inside the window.
    c.execute(f"""insert into hourly (ts, tid, seeders, leechers, completed)
        select t, tid, lvl, ({u('tid', 'epoch(t)', "'l'")} * 12)::INT, (gain * 30 * p)::INT + 1
        from (select t, tid, s0, gain, p, {LEVEL.format(cycle='true')} as lvl from (
            select h.t, prm.*, least(1, greatest(0, epoch(h.t) - epoch(?::TIMESTAMP)) / {span}) as p
            from (select unnest(range(?::TIMESTAMP, ?::TIMESTAMP, interval 1 hour)) as t) h, params prm))""",
              [start, max(cut, start.replace(minute=0, second=0, microsecond=0)), now])

    # Each zero-seeder run's first sample, as the seedbox would have recorded it:
    # along one timeline per table, of daily rows (before the 6-hourly ones, for
    # the finer tables), 6-hourly rows (not for daily) and hourly rows.
    before_six = f"day < '{six_from:%Y-%m-%d %H:%M:%S}'::TIMESTAMP"
    rows = {
        "daily": "select day::TIMESTAMP k, day::TIMESTAMP + interval 12 hour t, tid, round(seeders_avg) = 0 z from daily",
        "sixhourly": "select ts k, ts + interval 3 hour t, tid, round(seeders_avg) = 0 z from sixhourly",
        "hourly": "select ts k, ts t, tid, seeders = 0 z from hourly",
    }
    timelines = {
        "daily": ["daily", "hourly"],
        "sixhourly": [("daily", before_six), "sixhourly", "hourly"],
        "hourly": [("daily", before_six), "sixhourly", "hourly"],
    }
    for table, parts in timelines.items():
        tl = []
        for part in parts:
            name, where = part if isinstance(part, tuple) else (part, None)
            sql = rows[name] + (f" where {where}" if where else "")
            tl.append(sql if name == table else f"select null::TIMESTAMP k, t, tid, z from ({sql})")
        key = "day" if table == "daily" else "ts"
        c.execute(f"""update {table} x set zero_since = r.since from (
            select k, tid, z, min(t) over (partition by tid, run) since from (
              select *, sum(case when z then 0 else 1 end) over (partition by tid order by t) run
              from ({' union all '.join(tl)}))) r
          where r.z and r.k = x.{key}::TIMESTAMP and r.tid = x.tid""")

    # When each torrent was first seen with a seeder, in any tier (null: never).
    c.execute("""update torrents t set first_seeded = f.first_ts from (
        select tid, min(t) first_ts from (
          select tid, day::TIMESTAMP t from daily where round(seeders_avg) > 0
          union all select tid, ts from sixhourly where round(seeders_avg) > 0
          union all select tid, ts from hourly where seeders > 0) group by tid) f
      where f.tid = t.tid""")

    # Aggregates, by the same thresholds generate_json uses, with 0 seeders split
    # as the store splits it: long term if never seen with a seeder by then.
    def status_select(time_col, seeders, table, at, extra=""):  # extra: trailing columns, named
        long = f"({seeders} = 0 and (first_seeded is null or first_seeded > {at}))"
        lapsed = f"({seeders} = 0 and first_seeded <= {at})"
        conds = [("dead", long), ("lapsed", lapsed), ("critical", f"{seeders} between 1 and 2"),
                 ("endangered", f"{seeders} between 3 and 5"), ("healthy", f"{seeders} > 5")] + \
                [(f"s{k}", f"{seeders} = {k}") for k in range(1, 6)] + [("s6_8", f"{seeders} between 6 and 8")]
        return f"""select {time_col} as "{time_col}", count(*) total, count({seeders}) scraped,
              {', '.join(f'count(*) filter ({w}) {k}' for k, w in conds)},
              {', '.join(f'round(coalesce(sum(size_gb) filter ({w}), 0) / 1024, 1) {k}_tb' for k, w in conds)},
              round(sum(size_gb) / 1024, 1) total_tb{extra}
            from {table} join torrents using (tid) group by 1"""
    c.execute("insert into status_hourly by name " + status_select("ts", "seeders", "hourly", "ts", ", least(any_value(ts) + interval 57 minute, '" + now.strftime('%Y-%m-%d %H:%M:%S') + "'::TIMESTAMP) scraped_at"))
    c.execute("insert into status_sixhourly by name " + status_select("ts", "round(seeders_avg)", "sixhourly", "ts", ", 6 samples"))
    c.execute("insert into status_daily by name " + status_select("day", "round(seeders_avg)", "daily", "day::TIMESTAMP", ", 24 samples"))

    # Incomplete torrents by the day they were last seen with a seeder.
    def lastseen(table, time_col, seeders, src):
        c.execute(f"""insert into {table}
            select x.{time_col}, case when t.first_seeded is null or t.first_seeded > x.{time_col}::TIMESTAMP then null
                                      else {lastseen_since('x.' + time_col, 'x.zero_since')} end, count(*), round(sum(t.size_gb) / 1024, 2)
            from {src} x join torrents t using (tid) where {seeders} = 0 group by all""")
    lastseen("lastseen_hourly", "ts", "x.seeders", "hourly")
    lastseen("lastseen_sixhourly", "ts", "round(x.seeders_avg)", "sixhourly")
    lastseen("lastseen_daily", "day", "round(x.seeders_avg)", "daily")
    store.compact(now)


def snapshot(store):
    """The latest hour as a swarm_triage.json, as generate_json would write it."""
    c = store.con
    (last,) = c.execute("select max(ts) from hourly").fetchall()[0]
    rows = c.execute("""
        select t.btih, t.name, t.grp, t.source, t.size_gb, t.is_metadata,
               coalesce(p.seeders, h.seeders), coalesce(p.leechers, h.leechers),
               h.seeders, h.leechers, h.completed, coalesce(p.seeders, h.seeders),
               h.seeders = 0 and t.first_seeded is null, h.zero_since
        from hourly h join torrents t using (tid)
        left join hourly p on p.tid = h.tid and p.ts = h.ts - interval 1 hour
        where h.ts = ?""", [last]).fetchall()
    out = []
    for (btih, name, grp, source, size, meta, os_, ol, s, l, comp, prev, long_term, zero_since) in rows:
        danger = ("dead" if long_term else "lapsed") if s == 0 else "critical" if s <= 2 else "endangered" if s <= 5 else "healthy"
        out.append({"btih": btih, "name": name, "group": grp, "source": source, "data_size_gb": size,
                    "is_metadata": meta, "old_seeders": os_, "old_leechers": ol, "live_seeders": s,
                    "live_leechers": l, "live_completed": comp, "danger": danger, "anna_score": -1,
                    "magnet": f"magnet:?xt=urn:btih:{btih}&dn={name}", "aa_seeding": False,
                    "prev_seeders": prev,
                    **({"incomplete_since": zero_since.strftime("%Y-%m-%dT%H:%M:%SZ")} if s == 0 and zero_since else {})})
    avg = sum(r["data_size_gb"] for r in out) / max(1, len(out))
    for r in out:
        if r["live_seeders"] > 0:
            r["anna_score"] = round((r["live_seeders"] + 0.1 * r["live_leechers"]) * r["data_size_gb"] / avg, 3)
    cols = [d[0] for d in c.execute("select * from status_hourly limit 0").description]
    stats = dict(zip(cols, c.execute("select * from status_hourly where ts = ?", [last]).fetchall()[0]))
    stats.pop("ts")
    stats.pop("scraped_at", None)
    stats["scrape_time"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    return {"rows": out, "stats": stats}


def history_lines(store):
    """status_daily before the hourly window, then status_hourly, as history.jsonl."""
    c = store.con
    out = []
    for table, tcol in (("status_daily", "day"), ("status_hourly", "ts")):
        cur = c.execute(f"select * from {table} " + (
            "where day < (select min(ts)::DATE from status_hourly) " if table == "status_daily" else "") +
            f"order by {tcol}")
        cols = [d[0] for d in cur.description]
        for row in cur.fetchall():
            d = dict(zip(cols, row))
            t = d.pop(tcol)
            d.pop("samples", None)
            d.pop("scraped_at", None)
            t = datetime(t.year, t.month, t.day, 12) if table == "status_daily" else t
            d["scrape_time"] = t.strftime("%Y-%m-%dT%H:%M:%SZ")
            out.append(json.dumps(d))
    return ("\n".join(out) + "\n").encode()


class Handler(SimpleHTTPRequestHandler):
    generated = {}   # path -> bytes
    files = {}       # path -> Path (exported parquet)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")  # always see current edits
        self.send_header("Accept-Ranges", "bytes")
        super().end_headers()

    def _body(self):
        path = self.path.split("?")[0]
        if path in self.generated:
            return self.generated[path], "text/html; charset=utf-8" if path.endswith(".html") else "application/json"
        if path in self.files:
            return self.files[path].read_bytes(), "application/vnd.apache.parquet"
        return None, None

    def _send(self, head_only):
        body, ctype = self._body()
        if body is None:
            return False
        size, start, end = len(body), 0, len(body) - 1
        rng = self.headers.get("Range", "")
        if rng.startswith("bytes="):
            a, _, b = rng[6:].split(",")[0].partition("-")
            if a:
                start, end = int(a), min(int(b), size - 1) if b else size - 1
            else:
                start = max(0, size - int(b))
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        else:
            self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        if not head_only:
            self.wfile.write(body[start:end + 1])
        return True

    def do_GET(self):
        if not self._send(False):
            super().do_GET()

    def do_HEAD(self):
        if not self._send(True):
            super().do_HEAD()

    def log_message(self, fmt, *args):
        pass


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--docs", default="docs", help="folder to serve (default: ./docs)")
    ap.add_argument("--port", type=int, default=8770)
    ap.add_argument("--days", type=float, default=365)
    ap.add_argument("--torrents", type=int, default=25386)
    a = ap.parse_args()

    docs = Path(a.docs).resolve()
    if not (docs / "index.html").exists():
        raise SystemExit(f"no index.html in {docs}; run from the repo root or pass --docs")

    t0 = time.time()
    store = Store()
    build(store, a.days, a.torrents)
    out = Path(tempfile.mkdtemp(prefix="ator-fake-"))
    written = store.export(out, all_years=True)
    snap = snapshot(store)
    Handler.generated = {"/swarm_triage.json": json.dumps(snap).encode(), "/history.jsonl": history_lines(store)}
    # The bucket's front page, as the seedbox would write it (here at /data.html, since / is the browser).
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    listing = [{"path": p[1:], "size": len(b), "updated": now} for p, b in Handler.generated.items()]
    listing += [{"path": rel, "size": (out / rel).stat().st_size, "updated": now} for rel in written]
    schemas = indexpage.describe_parquet(store.con, {rel: out / rel for rel in written})
    Handler.generated["/data.html"] = indexpage.render(listing, schemas, snap["stats"], now).encode()
    Handler.files = {"/" + rel: out / rel for rel in written}
    s = snap["stats"]
    sizes = ", ".join(f"{rel} {(out / rel).stat().st_size / 1e6:.1f} MB" for rel in written)
    print(f"fake data for {a.days:g} days built in {time.time() - t0:.0f}s: {sizes}")
    print(f"now: {s['dead']} incomplete long term / {s['lapsed']} transient / {s['critical']} critical / {s['endangered']} endangered / {s['healthy']} healthy")
    print(f"serving {docs} at http://127.0.0.1:{a.port}/  (Ctrl-C to stop)", flush=True)
    ThreadingHTTPServer(("127.0.0.1", a.port), partial(Handler, directory=str(docs))).serve_forever()


if __name__ == "__main__":
    main()
