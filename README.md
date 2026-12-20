# Anna's Archive Torrent Swarm Browser

**Browse it:** [https://matrixmanatyrservice.github.io/ATor/](https://matrixmanatyrservice.github.io/ATor/)

A browser for the history of the torrent swarm that holds Anna's Archive.

This is a fork of [Project-ELYX/ATor](https://github.com/Project-ELYX/ATor).
Their [dashboard](https://Project-ELYX.github.io/ATor/) has much more to offer.

This one only focuses on visualizing the health of the swarm over time (or during particular time intervals).
It's very Grafana-inspired.

## Where the data comes from

```
seedbox, every 15 min:  scrape_swarm.py → generate_json.py   (upstream's, unchanged)
                        → helper/live.py: history store → upload to R2
browser:                https://peerwise.observer/  →  fallback: upstream's 6-hourly data branch
```

- A seedbox runs upstream's scraper against the tracker every 15 minutes
  (it takes about 2 minutes for all ~25,000 torrents) and ranks the result with
  upstream's `generate_json.py`.

- Each scrape is added to a history store (`helper/store.py`, a DuckDB file on
  the seedbox) that keeps, per torrent and per status, **hourly data for the
  last 7 days, 6-hourly for the last 90, and daily for everything**. It's
  published as Parquet files.

- Torrents with 0 seeders are *incomplete*: **long term** if the store has
  never seen one with a seeder (as far back as its history goes), **transient**
  if it has. The store also keeps, per hour, the incomplete torrents broken
  down by when each was last seen with a seeder; the page's By Last Seen
  chart groups them into cohorts, finer the more recent: 6-hour chunks for
  the latest day or so, then days back to that week's Monday, then 4 weeks,
  then months.

- The page queries the Parquet files in the browser with DuckDB-WASM, reading
  only the byte ranges it needs: each range and zoom is a query against the
  finest tier that covers it.

- Visitors only ever read static files from the bucket; they never contact the
  seedbox.

## What's in this repo

```
docs/                 the browser page (GitHub Pages)
  js/shared.js          data sources (LIVE_DATA_BASE) and the "Data as of" badge
  js/dashboard.js       tables, tabs, filters, URL state, auto-refresh
  js/stackchart.js      the stacked-area charts (plain SVG)
  js/db.js              DuckDB-WASM, loaded on first use
helper/live.py        the seedbox publisher
helper/store.py       the history store and its Parquet export
ops/                  deploy to the seedbox, and its systemd unit
dev/fakedata.py       a year of fabricated data for working on the page
flake.nix             `nix run .#fakedata`
notes/                design notes for later (e.g. point-in-time-reads.md)

scrape_swarm.py, generate_json.py, torrentlist_combined.json   upstream's, used as is
indexer/, .github/workflows/                                    upstream's, not used here
```

## Running the publisher

You need a Linux machine with systemd and an S3-compatible bucket with a public
URL and a CORS policy that allows your Pages origin (R2 here).

1. Put the bucket's credentials on that machine at `~/.config/ator/r2.env`
   (`chmod 600`):
   ```
   R2_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
   R2_BUCKET=<bucket>
   AWS_ACCESS_KEY_ID=...
   AWS_SECRET_ACCESS_KEY=...
   # optional: ATOR_INTERVAL_MIN=15
   ```
2. Deploy from your clone. This pushes HEAD to your fork, then has the machine
   check out exactly that commit and (re)start the `ator-live` systemd user
   service, installing `uv` there on the first run:
   ```bash
   ATOR_SEEDBOX=ssh://user@host:port python3 ops/deploy.py
   ```
   Run `sudo loginctl enable-linger <user>` once on the machine so the service
   keeps running after you log out.

3. Point `LIVE_DATA_BASE` in `docs/js/shared.js` at the bucket's public URL.

Logs are in `~/.local/state/ator/live.log`; the last cycle's result is in
`~/.local/state/ator/status.json`.

## Working on the page

```bash
nix run .#fakedata                 # a year of fabricated history at http://127.0.0.1:8770/
nix run .#fakedata -- --days 30    # a month
```

This serves `docs/` from your working tree (edits show on reload) with
invented data built through the same history store the seedbox uses, so the
page sees the same files it gets from the bucket. Nix flakes only see files git
knows about, so `git add` new files first.

## Issues

For this page or its data, open an issue
[here](https://github.com/MatrixManAtYrService/ATor/issues). For triage, the
scraper, the seed generator or book search, go to
[Project-ELYX/ATor](https://github.com/Project-ELYX/ATor/issues).

## License

Upstream released ATor into the public domain, and this fork's additions are
released the same way.
