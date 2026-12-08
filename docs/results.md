# Measured results

Measured in this repository on **2026-12-08**. Every number below comes from the test runs listed at the
bottom; nothing is copied from elsewhere. Browser timings are wall-clock times inside the page
(`performance.now()`), server timings are `Stopwatch` times in the server tests, so expect them to
differ on other machines.

## Environment

| | |
|---|---|
| Machine | Mac mini (Mac16,10), Apple M4, 10 cores (4 performance, 6 efficiency), 16 GB RAM |
| OS | macOS 27.2.1 (26B131), arm64 |
| Browser | Chromium 159.0.8154.6 (headless, Playwright 1.65.2, persistent profile on disk) |
| DuckDB in the browser | v1.5.4 via @duckdb/duckdb-wasm 1.33.1-dev57.0 (self-hosted) |
| DuckDB on the server | v1.5.6 via DuckDB.NET.Data.Full 1.5.6.1 |
| .NET | SDK 10.0.404, ASP.NET Core 10.0.15, Blazor WebAssembly (published Release build) |
| Node | v22.22.2 |

DuckDB-WASM doesn't include the parquet extension: by default it fetches it from extensions.duckdb.org on
first use. Here the app serves the same file itself (pinned by SHA-256 in `scripts/build-duckdb.mjs`), and
the end-to-end test checks that every request goes to the app's own origin.

## What decrypting while querying costs (1,000,000 rows, median of 3)

The same queries on the same rows. The encrypted file is 12,767,232 bytes; the plaintext
file DuckDB writes from the same rows is 12,804,599 bytes.

| Query | Encrypted, in place | Encrypted, loaded once | Plain OPFS file | Plain in-memory buffer | In place vs plain OPFS |
|---|---|---|---|---|---|
| Totals by currency + top 10 accounts | **186 ms** | 32.2 ms | 26.0 ms | 24.6 ms | 7.2× |
| One column: `SUM(amount)` | **74.7 ms** | 0.7 ms | 7.6 ms | 7.1 ms | 9.8× |
| All six columns | **205 ms** | 27.4 ms | 35.1 ms | 34.1 ms | 5.8× |

- **Encrypted, in place:** the app's view over the encrypted OPFS file. Every query decrypts the pages it reads.
- **Encrypted, loaded once:** `CREATE TABLE AS` from that view, then the queries on DuckDB's in-memory table.
  The load took **282 ms** (runs: 301 / 282 / 278 ms) and DuckDB's memory went from
  0.0 MB to **66.9 MB** (`duckdb_memory()`).
- **Plain OPFS file:** control. The plaintext Parquet file, registered the same way.
- **Plain in-memory buffer:** control. The plaintext file registered with `registerFileBuffer`, which is what
  the Web Crypto approach queries after it has decrypted the whole file.

All runs (ms):

| Query | Encrypted, in place | Encrypted, loaded once | Plain OPFS file | Plain in-memory buffer |
|---|---|---|---|---|
| Totals by currency + top 10 accounts | 187 / 186 / 186 | 32 / 32 / 32 | 26 / 26 / 25 | 24 / 26 / 25 |
| One column: `SUM(amount)` | 75 / 74 / 75 | 0.7 / 0.7 / 0.7 | 7.6 / 6.7 / 7.7 | 7.1 / 6.4 / 7.3 |
| All six columns | 205 / 205 / 206 | 27 / 27 / 28 | 35 / 35 / 35 | 34 / 34 / 34 |

All four returned the same results for every query.

## DuckDB reads only the columns a query needs

In place, one column took **74.7 ms** and all six took
**205 ms** (2.7×). The `amount` column is
39% of the compressed column data (4.8 MB of 12.2 MB, from the plaintext file's metadata;
the encrypted file's metadata can't be read without the key).

| Column | Compressed bytes |
|---|---|
| `account` | 1,461,912 |
| `amount` | 5,012,634 |
| `cost_center` | 756,083 |
| `currency` | 380,065 |
| `entry_id` | 4,002,889 |
| `posting_date` | 1,142,842 |

## On the server (DuckDB.NET, 1,000,000 rows, median of 3)

The same `COPY ... TO` from the plaintext ledger, with and without `ENCRYPTION_CONFIG {footer_key: 'k'}`,
each in a fresh in-memory DuckDB database.

| | Median | Runs (ms) | File size |
|---|---|---|---|
| Plain | 29.7 ms | 34 / 30 / 27 | 12,804,599 bytes |
| Encrypted | **48.0 ms** | 50 / 48 / 44 | 12,767,232 bytes |

Generating the 1,000,000 rows in C# and appending them to DuckDB took 1.06 s. The server
encrypts once per user and key version and serves the cached bytes after that.

## The demo page (1,000,000-row synthetic ledger)

| Step | Time |
|---|---|
| First load: key, download from localhost (on a fresh server, this includes encrypting alice's file), write to OPFS, register, view, footer | 252 ms |
| After a reload: key, register the file already in OPFS, view, footer | 31.2 ms |
| In place: totals by currency + top 10 / one column / all columns | 210 ms / 77.8 ms / 213 ms |
| Load into memory once (`CREATE TABLE AS`) | 315 ms, DuckDB memory 66.9 MB |
| In memory: totals by currency + top 10 / one column / all columns | 53.9 ms / 1.7 ms / 30.0 ms |
| Refresh: download, `dropFile`, overwrite, register | 149 ms |
| Another user (bob) on alice's file: AES tag error, then download | 238 ms |
| Then: bob's file from OPFS | 21.5 ms |

The query results match totals the server computed in C# while generating the rows, and a plaintext
control file returned the same results for every query.

## Tamper

One bit flipped in the middle of the file (byte 6,383,616 of 12,767,232). Reading every
value of each column on its own:

| Column | Result |
|---|---|
| `entry_id` | Computed AES tag differs from read AES tag |
| `posting_date` | reads |
| `account` | reads |
| `cost_center` | reads |
| `currency` | reads |
| `amount` | reads |

`SELECT COUNT(*)`, which needs only the footer, still returned 1,000,000 rows. A query that doesn't read the
damaged column doesn't notice the damage.

## What is on disk

After the browser closed, every file in its profile was searched for account ids (`ACC-#####`), the
column names `posting_date` and `cost_center`, and the user's key.

| Profile | Files scanned | Found |
|---|---|---|
| Load, both query modes and a reload through the demo page | 217 (29.3 MB) | **nothing** |
| Control: the plaintext Parquet file and the key written to OPFS | 213 | `Default/File System/000/t/00/00000001`, `Default/File System/000/t/00/00000003` |

## Test runs

- **Server (xUnit + WebApplicationFactory + DuckDB.NET):** 28 of 28 passed
- **Browser (Playwright, Chromium 159.0.8154.6):** 16 of 16 passed

| Browser test | Result |
|---|---|
| demo: the demo page end to end: download, reopen, both query modes, disk, tamper, refresh, switch user, sign out, nothing from another origin | passed |
| disk: holds no plaintext and no key after a load, both query modes and a reload through the demo page | passed |
| disk: control: the plaintext Parquet file and the key, written to OPFS, are both found by the scan | passed |
| glue: the server file starts and ends with PARE, has no readable text, and is written to OPFS byte for byte | passed |
| glue: registered with BROWSER_FSACCESS, keyed and wrapped in a view, every result matches a plaintext control | passed |
| glue: registerOPFSFileName("opfs://…") reads the same file once it exists | passed |
| glue: without the key nothing is readable, not even the schema or the metadata | passed |
| glue: bob's key can't read alice's file: the AES tag check fails, and opening downloads bob's own file | passed |
| glue: a flipped bit fails with the same AES tag error, but only for queries that read the damaged column | passed |
| glue: while registered the file is locked; dropFile, overwrite and register again shows the new data on two connections | passed |
| glue: the key lives in the DuckDB instance: shared by its connections, dropped by terminate() | passed |
| glue: the key is checked as base64 of 32 bytes before it goes into SQL, and never shows up in the console | passed |
| glue: DuckDB-WASM reads encrypted Parquet but will not write it: no secure random source for the nonces | passed |
| glue: DuckDB has no per-column keys: column_keys is not implemented | passed |
| glue: a new session (browser restarted on the same profile) opens the file from OPFS after signing in again | passed |
| perf: query timings: in place vs loaded once vs plaintext controls; one column vs all (median of 3) | passed |

<details><summary>Server tests</summary>

| Server test | Result |
|---|---|
| ExtractTests.A key that is not base64 of 32 bytes never reaches the SQL | passed |
| ExtractTests.Alices extract cannot be read with bobs key | passed |
| ExtractTests.Alices extract read with alices key matches the plaintext and the summary | passed |
| ExtractTests.Endpoint sends no store (3 cases) | passed |
| ExtractTests.Extract cannot be read without a key | passed |
| ExtractTests.Extract is encrypted once per user and cached | passed |
| ExtractTests.Extract requires sign in | passed |
| ExtractTests.Extract starts and ends with PARE and has no readable text | passed |
| ExtractTests.Parquet is built into the servers DuckDB so nothing is downloaded | passed |
| ExtractTests.Test endpoints are off by default (2 cases) | passed |
| ExtractTests.The key is gone with the encryption jobs database | passed |
| ExtractTests.Version bump gives a new extract that the old key cannot read | passed |
| IndependentHkdfTests.Matches the RFC 5869 test vectors (2 cases) | passed |
| KeyTests.Different users get different keys | passed |
| KeyTests.Forged cookie is rejected | passed |
| KeyTests.Key equals an independent HKDF SHA256 computation (2 cases) | passed |
| KeyTests.Key is base64 text of 32 bytes and sent with no store | passed |
| KeyTests.Returns 401 without sign in | passed |
| KeyTests.Same user gets the same key in separate sessions | passed |
| KeyTests.Startup fails without a master secret | passed |
| KeyTests.Unknown demo user cannot sign in | passed |
| KeyTests.Version bump changes the key | passed |
| ServerEncryptionTimings.Encrypting 1M rows on the server plain vs encrypted median of 3 | passed |

</details>

## Reproduce

```bash
npm ci && npm run build:duckdb && npx playwright install chromium
dotnet test tests/Server.Tests -c Release --logger "trx;LogFileName=server-tests.trx" --results-directory tests/browser/.measurements
UPDATE_DOCS=1 npm run test:browser
npm run results
```
