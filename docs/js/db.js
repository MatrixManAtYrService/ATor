/* DuckDB-WASM, loaded on first use from jsDelivr, querying the history store's
 * Parquet files over HTTP range requests.
 *
 *   const db = await import(SITE_ROOT + 'js/db.js');
 *   const base = await db.parquetBase();        // where the .parquet files are, or null
 *   const rows = await db.query(`select ... from read_parquet('${base}status_daily.parquet')`);
 *
 * Rows come back as plain objects. Cast timestamps (epoch_ms(...)::DOUBLE) and
 * any BIGINT results to DOUBLE in SQL so values arrive as JS numbers.
 */
import * as duckdb from 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/+esm';

let connPromise;
let progressFn = null;

// Called while the engine downloads: ({ bytesLoaded, bytesTotal }) => void.
export function onProgress(fn) { progressFn = fn; }

// Resolves once the engine is downloaded and running.
export function ready() { return connect(); }

function connect() {
  if (!connPromise) {
    connPromise = (async () => {
      const bundle = await duckdb.selectBundle(duckdb.getJsDelivrBundles());
      // The worker script is cross-origin, so start it from a same-origin blob.
      const workerUrl = URL.createObjectURL(
        new Blob([`importScripts("${bundle.mainWorker}");`], { type: 'text/javascript' }));
      const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(workerUrl));
      await db.instantiate(bundle.mainModule, bundle.pthreadWorker, p => progressFn && progressFn(p));
      URL.revokeObjectURL(workerUrl);
      return db.connect();
    })();
  }
  return connPromise;
}

export async function query(sql) {
  const conn = await connect();
  const table = await conn.query(sql);
  return table.toArray().map(r => r.toJSON());
}

// The site's own folder (a local or fake-data server) if it has the store's
// files, else the live bucket; null when neither does.
let basePromise;
export function parquetBase() {
  if (!basePromise) {
    basePromise = (async () => {
      for (const base of [SITE_ROOT, LIVE_DATA_BASE]) {
        if (!base) continue;
        try {
          const r = await fetch(base + 'status_daily.parquet', { method: 'HEAD', cache: 'no-cache' });
          if (r.ok) return base;
        } catch (e) { /* try the next */ }
      }
      return null;
    })();
  }
  return basePromise;
}
