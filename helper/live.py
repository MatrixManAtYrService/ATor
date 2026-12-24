# /// script
# requires-python = ">=3.12"
# dependencies = ["boto3>=1.35", "duckdb==1.5.2"]
# ///
"""
Live swarm publisher: scrape on a timer, rank, and upload to an R2 bucket.

Each cycle runs the same two upstream scripts the GitHub Action runs
(scrape_swarm.py, then generate_json.py), so ranking logic is not duplicated.
Then it uploads to the bucket:
  swarm_triage.json   gzip-encoded; the dashboard reads it
  history.jsonl       one stats line per cycle; the trends page reads it
  index.html          a front page listing the files (helper/indexpage.py)
  *.parquet           the history store (helper/store.py): hourly for a week,
                      daily before that, per torrent and per status; the
                      dashboard's charts query these with DuckDB-WASM

Config is read from the environment (on the seedbox: ~/.config/ator/r2.env):
  R2_ENDPOINT            https://<account id>.r2.cloudflarestorage.com
  R2_BUCKET              bucket name
  AWS_ACCESS_KEY_ID      R2 API token, Object Read & Write on that bucket only
  AWS_SECRET_ACCESS_KEY
  ATOR_INTERVAL_MIN      minutes between cycle starts (default 15)
  ATOR_MIN_SCRAPED_FRAC  don't publish if fewer torrents than this were scraped (default 0.9)

Each cycle runs in a fresh child process (live.py --once), so whatever a
failed cycle leaves behind goes with it: a commit that ran out of memory once
left this process's DuckDB instance (which DuckDB reuses for every later
connection to the same file) unable to commit, and every cycle failed for six
hours though the file itself was fine. A cycle that runs past
ATOR_CYCLE_TIMEOUT_MIN (default 3 intervals) is killed.
"""

import gzip
import json
import os
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import boto3
import duckdb
from botocore.config import Config

import indexpage
from store import Store, md5

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))
from scrape_swarm import TRACKER_URL  # noqa: E402  (the one tracker the counts come from)
STATE = Path(os.environ.get("XDG_STATE_HOME", Path.home() / ".local/state")) / "ator"
HISTORY = STATE / "history.jsonl"
STATUS = STATE / "status.json"
DB = STATE / "history.duckdb"
EXPORT = STATE / "parquet"
UPLOADED = STATE / "uploaded.json"  # md5 of each parquet file as last uploaded
# Seed for trends on first run, so the chart doesn't start empty.
UPSTREAM_HISTORY = "https://raw.githubusercontent.com/Project-ELYX/ATor/data/history.jsonl"

INTERVAL = float(os.environ.get("ATOR_INTERVAL_MIN", "15")) * 60
MIN_FRAC = float(os.environ.get("ATOR_MIN_SCRAPED_FRAC", "0.9"))
CYCLE_TIMEOUT = float(os.environ.get("ATOR_CYCLE_TIMEOUT_MIN", str(3 * INTERVAL / 60))) * 60


def log(msg):
    print(msg, flush=True)


def require_env(*names):
    missing = [n for n in names if not os.environ.get(n)]
    if missing:
        sys.exit(f"missing config: {', '.join(missing)} (see ~/.config/ator/r2.env)")


def bucket_client():
    return boto3.client(
        "s3",
        endpoint_url=os.environ["R2_ENDPOINT"],
        region_name="auto",
        config=Config(retries={"max_attempts": 5, "mode": "standard"}),
    )


def run(*args):
    """Run an upstream script from the repo dir, streaming its output."""
    subprocess.run([sys.executable, *args], cwd=REPO, check=True)


def seed_history():
    if HISTORY.exists():
        return
    try:
        with urllib.request.urlopen(UPSTREAM_HISTORY, timeout=30) as r:
            HISTORY.write_bytes(r.read())
        log(f"seeded history from upstream ({sum(1 for _ in HISTORY.open())} points)")
    except Exception as e:
        log(f"could not seed history from upstream: {e}")
        HISTORY.touch()


def cycle(s3, bucket):
    started = time.time()
    run("scrape_swarm.py", "torrentlist_combined.json")
    run("generate_json.py", "swarm_triage.csv")

    snap_path = REPO / "swarm_triage.json"
    snap = json.loads(snap_path.read_bytes())
    stats = snap["stats"]
    frac = stats["scraped"] / max(stats["total"], 1)
    if frac < MIN_FRAC:
        raise RuntimeError(f"only {stats['scraped']}/{stats['total']} scraped ({frac:.0%}); not publishing")

    # The store splits generate_json's 'dead' (0 seeders) into long term and
    # transient; the published snapshot carries the split.
    store = Store(DB, memory_limit="512MB", threads=2)  # the seedbox has ~800 MB free and no swap
    try:
        stats, long_term, zero_since = store.ingest_snapshot(snap_path)
        store.compact()
    finally:
        store.con.close()
    # A fresh connection to export: the one that wrote keeps hold of memory the
    # export's sorts need (with 2.7M hourly rows it ran out at the 512 MB cap).
    store = Store(DB, memory_limit="512MB", threads=2)
    try:
        written = store.export(EXPORT)
    finally:
        store.con.close()
    for r in snap["rows"]:
        if r.get("danger") == "dead" and r["btih"] not in long_term:
            r["danger"] = "lapsed"
        if r["btih"] in zero_since:  # when its run at 0 seeders began (the page's "incomplete days")
            r["incomplete_since"] = zero_since[r["btih"]].strftime("%Y-%m-%dT%H:%M:%SZ")
    stats["tracker"] = TRACKER_URL
    snap["stats"] = stats
    raw = json.dumps(snap).encode()

    snap_gz = gzip.compress(raw, 6)
    s3.put_object(
        Bucket=bucket, Key="swarm_triage.json", Body=snap_gz,
        ContentType="application/json", ContentEncoding="gzip",
        CacheControl="public, max-age=60",
    )

    with HISTORY.open("a") as f:
        f.write(json.dumps(stats) + "\n")
    hist_gz = gzip.compress(HISTORY.read_bytes(), 6)
    s3.put_object(
        Bucket=bucket, Key="history.jsonl", Body=hist_gz,
        ContentType="application/x-ndjson", ContentEncoding="gzip",
        CacheControl="public, max-age=60",
    )

    sent = publish_parquet(s3, bucket, written)
    try:
        publish_index(s3, bucket, stats, sent, {"swarm_triage.json": len(snap_gz), "history.jsonl": len(hist_gz)})
    except Exception as e:  # the page is a convenience; never fail a cycle over it
        log(f"index.html not published: {e}")

    took = time.time() - started
    log(f"published {stats['scrape_time']}: {stats['dead']} incomplete long term, "
        f"{stats['lapsed']} transient, {stats['critical']} critical, "
        f"{stats['scraped']}/{stats['total']} scraped, {took:.0f}s")
    return stats, took


def publish_parquet(s3, bucket, written):
    """Upload the Parquet files that changed; returns {path: {"md5", "at"}} for
    every file now in the bucket (at: when it was last uploaded, UTC ISO)."""
    sent = json.loads(UPLOADED.read_text()) if UPLOADED.exists() else {}
    for rel, v in list(sent.items()):  # older state files kept only the md5
        if isinstance(v, str):
            mtime = (EXPORT / rel).stat().st_mtime if (EXPORT / rel).exists() else time.time()
            sent[rel] = {"md5": v, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(mtime))}
    changed = 0
    for rel in written:
        digest = md5(EXPORT / rel)
        if sent.get(rel, {}).get("md5") == digest:
            continue
        s3.upload_file(str(EXPORT / rel), bucket, rel, ExtraArgs={
            "ContentType": "application/vnd.apache.parquet", "CacheControl": "public, max-age=60"})
        sent[rel] = {"md5": digest, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
        changed += 1
    removed = [rel for rel in sent if not (EXPORT / rel).exists()]  # aged out of retention
    for rel in removed:
        s3.delete_object(Bucket=bucket, Key=rel)
        del sent[rel]
    UPLOADED.write_text(json.dumps(sent))
    log(f"parquet: {changed} of {len(written)} files changed and uploaded"
        + (f", {len(removed)} removed" if removed else ""))
    return sent


def publish_index(s3, bucket, stats, sent, json_sizes):
    """The bucket's front page: every file, what it holds and when it changed."""
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    files = [{"path": p, "size": n, "updated": now} for p, n in json_sizes.items()]
    files += [{"path": rel, "size": (EXPORT / rel).stat().st_size,
               "updated": datetime.strptime(v["at"], "%Y-%m-%dT%H:%M:%SZ")}
              for rel, v in sent.items() if (EXPORT / rel).exists()]
    con = duckdb.connect()
    try:
        schemas = indexpage.describe_parquet(con, {rel: EXPORT / rel for rel in sent if (EXPORT / rel).exists()})
    finally:
        con.close()
    page = indexpage.render(files, schemas, stats, now)
    s3.put_object(Bucket=bucket, Key="index.html", Body=page.encode(),
                  ContentType="text/html; charset=utf-8", CacheControl="public, max-age=60")


def write_status(**kw):
    STATUS.write_text(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), **kw}))


def once():
    """One cycle, in its own process; exits non-zero if it failed."""
    bucket = os.environ["R2_BUCKET"]
    try:
        stats, took = cycle(bucket_client(), bucket)
        write_status(ok=True, scrape_time=stats["scrape_time"], seconds=round(took))
    except Exception as e:
        log(f"cycle failed: {e}")
        write_status(ok=False, error=str(e))
        sys.exit(1)


def main():
    require_env("R2_ENDPOINT", "R2_BUCKET", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY")
    STATE.mkdir(parents=True, exist_ok=True)
    bucket = os.environ["R2_BUCKET"]
    bucket_client().head_bucket(Bucket=bucket)  # fail fast on bad credentials
    log(f"publishing to bucket {bucket} every {INTERVAL / 60:g} min")
    seed_history()

    failures = 0
    while True:
        started = time.time()
        try:
            rc = subprocess.run([sys.executable, __file__, "--once"], timeout=CYCLE_TIMEOUT).returncode
        except subprocess.TimeoutExpired:  # run() has killed it
            log(f"cycle killed after {CYCLE_TIMEOUT / 60:g} min")
            write_status(ok=False, error=f"cycle ran past {CYCLE_TIMEOUT / 60:g} min and was killed")
            rc = -1
        if rc == 0:
            if failures:
                log(f"cycle ok after {failures} failed")
            failures = 0
        else:
            failures += 1
            if rc not in (1, -1):  # died without writing its own status (a signal, the OOM killer)
                write_status(ok=False, error=f"cycle exited with status {rc}")
            log(f"{failures} failed cycle(s) in a row")
        time.sleep(max(60, INTERVAL - (time.time() - started)))


if __name__ == "__main__":
    once() if sys.argv[1:] == ["--once"] else main()
