# /// script
# requires-python = ">=3.12"
# dependencies = ["boto3>=1.35"]
# ///
"""
Live swarm publisher: scrape on a timer, rank, and upload to an R2 bucket.

Each cycle runs the same two upstream scripts the GitHub Action runs
(scrape_swarm.py, then generate_json.py), so ranking logic is not duplicated.
Then it uploads to the bucket:
  swarm_triage.json   gzip-encoded; the dashboard reads it
  history.jsonl       one stats line per cycle; the trends page reads it

Config is read from the environment (on the seedbox: ~/.config/ator/r2.env):
  R2_ENDPOINT            https://<account id>.r2.cloudflarestorage.com
  R2_BUCKET              bucket name
  AWS_ACCESS_KEY_ID      R2 API token, Object Read & Write on that bucket only
  AWS_SECRET_ACCESS_KEY
  ATOR_INTERVAL_MIN      minutes between cycle starts (default 15)
  ATOR_MIN_SCRAPED_FRAC  don't publish if fewer torrents than this were scraped (default 0.9)
"""

import gzip
import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import boto3
from botocore.config import Config

REPO = Path(__file__).resolve().parent.parent
STATE = Path(os.environ.get("XDG_STATE_HOME", Path.home() / ".local/state")) / "ator"
HISTORY = STATE / "history.jsonl"
STATUS = STATE / "status.json"
# Seed for trends on first run, so the chart doesn't start empty.
UPSTREAM_HISTORY = "https://raw.githubusercontent.com/Project-ELYX/ATor/data/history.jsonl"

INTERVAL = float(os.environ.get("ATOR_INTERVAL_MIN", "15")) * 60
MIN_FRAC = float(os.environ.get("ATOR_MIN_SCRAPED_FRAC", "0.9"))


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

    raw = (REPO / "swarm_triage.json").read_bytes()
    stats = json.loads(raw)["stats"]
    frac = stats["scraped"] / max(stats["total"], 1)
    if frac < MIN_FRAC:
        raise RuntimeError(f"only {stats['scraped']}/{stats['total']} scraped ({frac:.0%}); not publishing")

    s3.put_object(
        Bucket=bucket, Key="swarm_triage.json", Body=gzip.compress(raw, 6),
        ContentType="application/json", ContentEncoding="gzip",
        CacheControl="public, max-age=60",
    )

    with HISTORY.open("a") as f:
        f.write(json.dumps(stats) + "\n")
    s3.put_object(
        Bucket=bucket, Key="history.jsonl", Body=gzip.compress(HISTORY.read_bytes(), 6),
        ContentType="application/x-ndjson", ContentEncoding="gzip",
        CacheControl="public, max-age=60",
    )

    took = time.time() - started
    log(f"published {stats['scrape_time']}: {stats['dead']} dead, {stats['critical']} critical, "
        f"{stats['scraped']}/{stats['total']} scraped, {took:.0f}s")
    return stats, took


def write_status(**kw):
    STATUS.write_text(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), **kw}))


def main():
    require_env("R2_ENDPOINT", "R2_BUCKET", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY")
    STATE.mkdir(parents=True, exist_ok=True)
    bucket = os.environ["R2_BUCKET"]
    s3 = bucket_client()
    s3.head_bucket(Bucket=bucket)  # fail fast on bad credentials
    log(f"publishing to bucket {bucket} every {INTERVAL / 60:g} min")
    seed_history()

    while True:
        started = time.time()
        try:
            stats, took = cycle(s3, bucket)
            write_status(ok=True, scrape_time=stats["scrape_time"], seconds=round(took))
        except Exception as e:
            log(f"cycle failed: {e}")
            write_status(ok=False, error=str(e))
        time.sleep(max(60, INTERVAL - (time.time() - started)))


if __name__ == "__main__":
    main()
