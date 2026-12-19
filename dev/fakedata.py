#!/usr/bin/env python3
"""
Serve the dashboard (docs/) with fabricated swarm data, for working on the UI
without waiting for real history to accumulate.

    nix run .#fakedata                       # a year of hourly history on :8770
    nix run .#fakedata -- --days 30          # a month (6M button should hide)
    nix run .#fakedata -- --interval-min 15 --days 7

Everything is invented: torrent names, hashes, counts. Two paths are generated
in memory and every other path is served from the docs folder on disk:
  /swarm_triage.json   a snapshot with --torrents rows (stats match history's last point)
  /history.jsonl       one stats line per --interval-min, going back --days

The page reads local files before live ones, so it picks these up unchanged.
"""

import argparse
import hashlib
import json
import math
import random
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

STATUSES = ["dead", "critical", "endangered", "healthy"]
SOURCES = ["libgen_rs_non_fic", "libgen_rs_fic", "libgen_li_fic", "zlib", "ia", "duxiu",
           "upload", "aa_magazines", "scihub", "nexusstc", "worldcat", "hathitrust"]


def iso(t):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))


def fractions(progress, t, rng_walk):
    """Status shares at a point in time. progress: 0 at start -> 1 now.

    The story: dead and critical shrink as volunteers seed, healthy grows,
    with a daily rhythm (seedboxes vs home machines) and a random walk.
    """
    day = math.sin(2 * math.pi * ((t / 3600) % 24) / 24)
    dead = 0.42 - 0.28 * progress + 0.015 * day + rng_walk[0]
    critical = 0.30 - 0.06 * progress + 0.010 * day + rng_walk[1]
    healthy = 0.04 + 0.22 * progress - 0.012 * day + rng_walk[2]
    dead, critical, healthy = (max(0.01, x) for x in (dead, critical, healthy))
    endangered = max(0.01, 1 - dead - critical - healthy)
    s = dead + critical + endangered + healthy
    return [dead / s, critical / s, endangered / s, healthy / s]


def counts_for(fr, total):
    c = [int(round(f * total)) for f in fr]
    c[2] += total - sum(c)  # endangered absorbs rounding
    return c


def make_rows(final_counts, rng):
    rows = []
    i = 0
    for status, n in zip(STATUSES, final_counts):
        for _ in range(n):
            i += 1
            btih = hashlib.sha1(f"fake-{i}".encode()).hexdigest()
            seeders = {"dead": 0, "critical": rng.randint(1, 2),
                       "endangered": rng.randint(3, 5), "healthy": rng.randint(6, 80)}[status]
            leechers = rng.choice([0, 0, 1, 2, 3, 5, 8, 13, 21])
            size = round(min(1200.0, rng.lognormvariate(3.3, 1.3)), 2)
            name = f"fake_{rng.choice(SOURCES)}_{i:05d}.torrent"
            rows.append({
                "btih": btih, "name": name, "group": "fake", "source": rng.choice(SOURCES),
                "data_size_gb": size, "is_metadata": rng.random() < 0.02,
                "old_seeders": seeders + rng.randint(-1, 2), "old_leechers": leechers,
                "live_seeders": seeders, "live_leechers": leechers,
                "live_completed": rng.randint(0, 400), "danger": status, "anna_score": -1,
                "magnet": f"magnet:?xt=urn:btih:{btih}&dn={name}", "aa_seeding": False,
                "prev_seeders": max(0, seeders + rng.choice([-1, 0, 0, 0, 1])),
            })
    rng.shuffle(rows)
    avg = sum(r["data_size_gb"] for r in rows) / len(rows)
    for r in rows:
        if r["live_seeders"] > 0:
            r["anna_score"] = round((r["live_seeders"] + 0.1 * r["live_leechers"])
                                    * r["data_size_gb"] / avg + rng.uniform(0, 2), 3)
    return rows


def stats_from_rows(rows, t):
    tb = {s: sum(r["data_size_gb"] for r in rows if r["danger"] == s) / 1024 for s in STATUSES}
    n = {s: sum(1 for r in rows if r["danger"] == s) for s in STATUSES}
    return {"total": len(rows), "scraped": len(rows), **n,
            **{f"{s}_tb": round(tb[s], 1) for s in STATUSES},
            "total_tb": round(sum(tb.values()), 1), "scrape_time": iso(t)}


def generate(days, interval_min, total, seed):
    rng = random.Random(seed)
    now = time.time() // 60 * 60
    step = interval_min * 60
    n = int(days * 86400 // step) + 1
    times = [now - (n - 1 - k) * step for k in range(n)]

    walk = [0.0, 0.0, 0.0]
    shares = []
    for k, t in enumerate(times):
        walk = [max(-0.04, min(0.04, w + rng.gauss(0, 0.002))) for w in walk]
        shares.append(fractions(k / max(1, n - 1), t, walk))

    rows = make_rows(counts_for(shares[-1], total), rng)
    final = stats_from_rows(rows, times[-1])
    avg_tb = {s: (final[f"{s}_tb"] / final[s] if final[s] else 0.05) for s in STATUSES}

    history = []
    for t, fr in zip(times[:-1], shares[:-1]):
        c = counts_for(fr, total)
        tb = {s: round(c[i] * avg_tb[s] * (1 + rng.gauss(0, 0.03)), 1) for i, s in enumerate(STATUSES)}
        history.append({"total": total, "scraped": total, **dict(zip(STATUSES, c)),
                        **{f"{s}_tb": tb[s] for s in STATUSES},
                        "total_tb": round(sum(tb.values()), 1), "scrape_time": iso(t)})
    history.append(final)
    return {"rows": rows, "stats": final}, history


class Handler(SimpleHTTPRequestHandler):
    generated = {}

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")  # always see current edits
        super().end_headers()

    def do_GET(self):
        body = self.generated.get(self.path.split("?")[0])
        if body is None:
            return super().do_GET()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--docs", default="docs", help="folder to serve (default: ./docs)")
    ap.add_argument("--port", type=int, default=8770)
    ap.add_argument("--days", type=float, default=365)
    ap.add_argument("--interval-min", type=float, default=60)
    ap.add_argument("--torrents", type=int, default=25386)
    ap.add_argument("--seed", type=int, default=1)
    a = ap.parse_args()

    docs = Path(a.docs).resolve()
    if not (docs / "index.html").exists():
        raise SystemExit(f"no index.html in {docs}; run from the repo root or pass --docs")

    snap, history = generate(a.days, a.interval_min, a.torrents, a.seed)
    Handler.generated = {
        "/swarm_triage.json": json.dumps(snap).encode(),
        "/history.jsonl": ("\n".join(json.dumps(h) for h in history) + "\n").encode(),
    }
    s = snap["stats"]
    print(f"fake data: {len(history)} history points over {a.days:g} days, every {a.interval_min:g} min; "
          f"now {s['dead']} dead / {s['critical']} critical / {s['endangered']} endangered / {s['healthy']} healthy")
    print(f"serving {docs} at http://127.0.0.1:{a.port}/  (Ctrl-C to stop)")
    ThreadingHTTPServer(("127.0.0.1", a.port), partial(Handler, directory=str(docs))).serve_forever()


if __name__ == "__main__":
    main()
