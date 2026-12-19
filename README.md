# ATor — Torrent Swarm Browser (a fork of AA Torrent Swarm Triage)

> **This is a fork of [Project-ELYX/ATor](https://github.com/Project-ELYX/ATor), and a supplement to it rather than a replacement.** The scraper, ranking and indexer are theirs, and their dashboard is the place to start: it has the seed generator, book search and trends. This fork adds a **Torrent Swarm Browser**: swarm data every ~15 minutes from a seedbox (instead of every 6 hours), its history kept per torrent, zoomable charts over it, and a Transitions view of which torrents changed status in any time window. See [Live data](#live-data-what-this-fork-adds) below.

**Original dashboard (start here):** [https://Project-ELYX.github.io/ATor/](https://Project-ELYX.github.io/ATor/)
**Torrent Swarm Browser (this fork):** [https://matrixmanatyrservice.github.io/ATor/](https://matrixmanatyrservice.github.io/ATor/)

Anna's Archive was taken down on December 16, 2026 by enforcement action. This tool tracks the health of the torrent swarm that holds the archive's data — 25,386 torrents spanning 167 million files.

## The bigger problem

Anna's Archive was the primary seeder for most of its torrents. When their servers went dark, thousands of torrents lost their biggest (sometimes only) seeder. Without coordination, volunteers seed randomly and the most endangered torrents die.

## What's in this repo

```
ATor/
├── scrape_swarm.py          # UDP tracker scraper (zero dependencies)            [upstream]
├── generate_json.py         # converts scrape CSV → dashboard JSON               [upstream]
├── .github/workflows/       # upstream's 6-hourly auto-scrape via GitHub Actions [upstream]
├── docs/                    # the Torrent Swarm Browser page (GitHub Pages)       [fork]
│   └── js/shared.js         # data sources: live R2 bucket first, then upstream's data branch
├── indexer/                 # book search index builder                         [upstream]
│   ├── build_index.py
│   └── magnets_priorityorder.txt
├── helper/live.py           # seedbox publisher: scrape → rank → upload to R2   [fork]
└── ops/                     # deploy to the seedbox + its systemd unit          [fork]
```

### Dashboard — the web view

Upstream's [dashboard](https://Project-ELYX.github.io/ATor/) lets you browse all torrents by danger level, source and size, copy magnet links, pick torrents with its seed generator, search for books, and follow trends.

This fork's page, the **Torrent Swarm Browser**, covers what that doesn't: two stacked charts of the swarm by status (torrent count and TB) over time, zoomable by range buttons or by dragging; a **States** table of every torrent now; and a **Transitions** table of the torrents whose status changed during the chosen window, filterable by old and new status. Every view, filter and zoom is in the URL, so it can be linked, and the page refreshes itself as new data arrives.

### Auto-scrape — GitHub Actions (upstream) and the seedbox (this fork)

Upstream's GitHub Action scrapes every 6 hours and pushes the result to the `data` branch of [Project-ELYX/ATor](https://github.com/Project-ELYX/ATor/tree/data). In this fork, a seedbox also scrapes every 15 minutes (see below). The dashboard uses the seedbox data when it can and upstream's `data` branch otherwise. A badge at the top right of every page shows when the data you're looking at was scraped and which source it came from.

### Book Search Index — find any book in the torrents

**Status: actively building.** We're indexing all of Anna's metadata catalogs into a searchable SQLite database so you can look up a specific book by title, author, or ISBN and find out exactly which torrent it's in.

The indexer streams Anna's `.jsonl.seekable.zst` metadata files, extracts title/author/ISBN/source/MD5 from each record, cross-references against byte offsets to map records to their torrents, and builds a SQLite FTS5 full-text search index.

#### Building the index yourself

**What you need:**
- The metadata torrents (~577 GB compressed). Magnet links are in `indexer/magnets_priorityorder.txt`, sorted by priority.
- Python 3.10+ and the `zstandard` library
- ~5-10 GB of free space for the output database
- A few hours of processing time (CPU-bound on zstd decompression)

```bash
pip install zstandard
cd indexer
python build_index.py /path/to/metadata/files anna_index.db
```

The indexer resumes on crash — it tracks which files have been processed, so you can restart it at any time without losing progress. Corrupt frames in the compressed data are caught and skipped (the metadata torrents are large and some have minor corruption).

Once built, search with:
```sql
sqlite3 anna_index.db "SELECT * FROM records_fts WHERE records_fts MATCH 'neuroscience consciousness';"
```

**Note:** We are actively building a hosted version of this index so you won't need to download the metadata yourself. It will not be the raw torrent, it will be what enables searching book locations inside torrents. Stay tuned.

## Current triage (Dec 16, 2026)

| Status | Torrents | Data |
|--------|----------|------|
| Dead (0 seeders) | 6,390 | 321 TB |
| Critical (1-2 seeders) | 7,194 | 218 TB |
| Endangered (3-5 seeders) | 9,196 | — |
| Healthy (>5 seeders) | 2,606 | — |

**86% of the swarm is at 5 seeders or fewer.**

## How to help seed

1. Open the [dashboard](https://Project-ELYX.github.io/ATor/)
2. Filter by "Dead" or "Critical"
3. Find a torrent that fits your available disk space
4. Click "copy" to grab the magnet link
5. Paste into your torrent client (qBittorrent, Transmission, Deluge, etc.)
6. Keep seeding

## Live data (what this fork adds)

```
seedbox, every 15 min:  scrape_swarm.py → generate_json.py → upload to R2
                          (swarm_triage.json, history.jsonl, both gzipped)
dashboard:              R2 public URL  →  fallback: upstream data branch (6-hourly)
```

- `helper/live.py` runs upstream's own `scrape_swarm.py` and `generate_json.py` unchanged, so the ranking is identical to upstream's. It doesn't publish a scrape that covered fewer than 90% of torrents, so a bad run never replaces good data.
- Visitors read a static file from R2. They never contact the seedbox, so traffic doesn't cause extra scrapes or reveal the box's address.
- Each cycle also updates a history store (`helper/store.py`, a DuckDB file on the seedbox) and publishes it as Parquet: per-torrent and per-status, **hourly for the last 7 days, 6-hourly for the last 90, and daily for everything**. The dashboard's charts query these files in the browser with DuckDB-WASM, reading only the byte ranges they need; each zoom level is a different query, which is also what per-torrent drill-downs will use.
- `history.jsonl` (one stats line per scrape) is still published too; the page falls back to it if DuckDB or the Parquet files can't be loaded. It was seeded with upstream's history, so the charts continue from where upstream's left off.

### Running it yourself

You need a Linux machine with systemd and an R2 bucket (or any S3-compatible bucket with a public URL and a CORS policy allowing your Pages origin).

1. Put the credentials on that machine at `~/.config/ator/r2.env` (`chmod 600`):
   ```
   R2_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
   R2_BUCKET=<bucket>
   AWS_ACCESS_KEY_ID=...
   AWS_SECRET_ACCESS_KEY=...
   # optional: ATOR_INTERVAL_MIN=15
   ```
2. Deploy from your clone. This pushes HEAD to your fork, then has the machine check out that commit and (re)start the `ator-live` systemd user service. It installs `uv` there on the first run.
   ```bash
   ATOR_SEEDBOX=ssh://user@host:port python3 ops/deploy.py
   ```
   Run `sudo loginctl enable-linger <user>` once on the machine so the service keeps running after you log out.
3. Set `LIVE_DATA_BASE` in `docs/js/shared.js` to your bucket's public URL.

Logs are in `~/.local/state/ator/live.log`, and the last cycle's result is in `~/.local/state/ator/status.json`.

### Working on the dashboard with fake data

```bash
nix run .#fakedata                 # a year of fabricated history at http://127.0.0.1:8770/
nix run .#fakedata -- --days 30    # a month
```

It serves `docs/` from your working tree (edits show on reload) and generates the same Parquet files the seedbox publishes. Nix flakes only see files git knows about, so `git add` new files first.

### Scraping once by hand

```bash
git clone https://github.com/Project-ELYX/ATor.git
cd ATor
python3 scrape_swarm.py torrentlist_combined.json
python3 generate_json.py
```

This scrapes live seeder counts from the tracker (~2 minutes for all 25k torrents) and writes `swarm_triage.json`. Serve `docs/` locally with a copy of that file in it, and the dashboard reads it before any remote source.

## Seeding priority formula

From Anna's Archive torrent page (archived Dec 15, 2026):

```
score = (seeders + 0.1 * leechers) * (torrent_size / avg_size) + random(0, 2)
```

Sort ascending — lowest score = most urgent. The random jitter spreads volunteers across similarly-scored torrents.

## Suggestions or requests?

For the dashboard, scraper or book index, open an issue on [Project-ELYX/ATor](https://github.com/Project-ELYX/ATor/issues). For the live data in this fork, open an issue [here](https://github.com/MatrixManAtYrService/ATor/issues).

## License

Upstream released this tool into the public domain, and this fork's additions are released the same way. Use it however you want. Feel free to take and use the scraper module in your own builds.
