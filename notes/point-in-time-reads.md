# Faster point-in-time reads (deferred optimization)

Status: **not done; not needed before about mid-March 2027.** Written down
2026-12-19 so it's ready when it is.

## The problem

The per-torrent Parquet files (`hourly.parquet`, `sixhourly/<yyyy-mm>.parquet`,
`daily/<yyyy>.parquet`) are sorted by `(tid, time)`. That suits the page's
**seeders-over-time** chart, which reads a few torrents across a range: DuckDB
uses the row groups' `tid` min/max to skip almost everything.

The **Transitions** tab and the **status report** ("Transitions in last hour /
in selected interval") need the opposite: *every* torrent at *one* time (the
range's start and, unless it ends now, its end). That cuts across the `tid`
ordering, so DuckDB has to read most of the file's column chunks. This happens
in `parquetTrendSource().statusAt()` and `.hourlySampleNear()` in
`docs/js/dashboard.js`.

Measured over HTTP with DuckDB's `explain analyze`, against a year of fake data
(`nix run .#fakedata`, ~25k torrents; real data is noisier and may compress a
little worse):

| read | file size | bytes downloaded |
|---|---|---|
| seeders chart, 8 torrents, a year (daily) | 17 MB | ~390 KB |
| one point in time, hourly tier | 4.2 MB | ~1.4 MB |
| one point in time, 6-hourly tier | 5.1 MB | ~0.9 MB |
| one point in time, **daily tier** | 17 MB | **~10.6 MB** |
| status chart, all history | 24 KB | 23 KB |
| By Last Seen, all history | 33 KB | 33 KB |

A Transitions view reads two endpoints when the range ends in the past, so a
range starting more than 90 days back (daily tier) costs ~20 MB. That can't
happen until history is 90 days old: roughly mid-March 2027 (collection began
2026-12-19). The hourly read (~1.4 MB) also happens on every page load and
auto-refresh, for "Transitions in last hour"; tolerable, but it would benefit
too.

## The fix

Publish a second, **time-sorted** copy of the per-torrent tiers, holding only
what point-in-time reads need, and point those reads at it. Keep the existing
`(tid, time)`-sorted files unchanged for the seeders chart and for anyone
already using them.

Proposed files (names are a suggestion):

```
at/hourly.parquet            ts,  tid, seeders, leechers, zero_since
at/sixhourly/<yyyy-mm>.parquet  ts,  tid, seeders_avg, leechers_avg, zero_since
at/daily/<yyyy>.parquet      day, tid, seeders_avg, leechers_avg, zero_since
```

- Sorted by `(time, tid)`, with a row group per time bucket or close to it
  (25k torrents per bucket: e.g. `row_group_size 25000`-ish, or write with
  `partition`-free sorting and let DuckDB's min/max on `ts`/`day` prune).
  Then one bucket is one or two row groups: expected ~100-200 KB per read
  instead of ~10 MB.
- `first_seeded` stays in `torrents.parquet`; the page already joins it.
- Storage roughly doubles for those tiers: a few tens of MB a year. R2 doesn't
  charge egress.

## Implementation sketch

1. `helper/store.py`, `export()`: alongside each per-torrent `copy(...)`, write
   the time-sorted copy, e.g.

   ```python
   copy("select ts, tid, seeders, leechers, zero_since from hourly order by ts, tid",
        "at/hourly.parquet")
   ```

   and the same per month (sixhourly) and per year (daily), following the
   existing "only rewrite recent months/years" logic. Make sure stale files are
   removed the same way (`publish_parquet` in `helper/live.py` already deletes
   bucket files whose local copy is gone).
2. `docs/js/dashboard.js`, `parquetTrendSource()`: in `statusAt()` and
   `hourlySampleNear()`, read from `at/...` instead of the tid-sorted files.
   The queries already filter on a single `ts`/`day`; only the file names change.
3. `helper/indexpage.py`: add the new files to `FILES` with a description
   ("point-in-time copies: every torrent at one time is a small read").
4. Nothing to backfill: the store keeps daily per-torrent rows forever and
   6-hourly ones for 90 days, so the first export after deploying writes the
   full history. The first cycle uploads the new files once.

## Checking it

With the fake data server running (`nix run .#fakedata`), compare bytes read
for one point in time before and after, e.g. in Python:

```python
import duckdb, re
con = duckdb.connect(); con.execute("install httpfs; load httpfs")
plan = con.execute("""explain analyze
  select tid, seeders_avg from read_parquet('http://127.0.0.1:8770/at/daily/2026.parquet')
  where day = DATE '2026-06-01'""").fetchall()[0][1]
print(re.search(r"in:\s*([\d.]+\s*\w+)", plan).group(1))
```

Then open the page with a Transitions range older than 90 days and check the
network panel.
