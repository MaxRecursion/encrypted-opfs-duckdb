# Encrypted Parquet in OPFS, decrypted by DuckDB

[![CI](https://github.com/MaxRecursion/encrypted-opfs-duckdb/actions/workflows/ci.yml/badge.svg)](https://github.com/MaxRecursion/encrypted-opfs-duckdb/actions/workflows/ci.yml)

A proof of concept for an enterprise Blazor WebAssembly analytics app that keeps a Parquet extract in the
browser's Origin Private File System (OPFS) and queries it with DuckDB-WASM. **The server encrypts the
Parquet file itself** with Parquet modular encryption, written by DuckDB. The browser stores the download in
OPFS exactly as it arrives, and **DuckDB-WASM decrypts the pages it reads while it queries**. The file on disk
stays encrypted, and there is no crypto code in the client. Everything here uses synthetic data.

It solves the same problem as [encrypted-opfs-webcrypto](https://github.com/MaxRecursion/encrypted-opfs-webcrypto),
which encrypts in the browser with Web Crypto, and is compared with it [below](#compared-with-the-web-crypto-version).

On an Apple M4 in Chromium 159, decrypting while querying made the totals-and-top-10 query on 1,000,000 rows
**7× slower than the same query on the plaintext file (186 ms against 26 ms)**. Loading the data into
DuckDB's memory once took 282 ms, after which the same query ran in 32 ms ([all results](docs/results.md)).

- [Design](#design)
- [Three things to know](#three-things-to-know)
- [Threat model](#threat-model)
- [Compared with the Web Crypto version](#compared-with-the-web-crypto-version)
- [Run it](#run-it)
- [Tests](#tests)
- [Results](#results)
- [Screenshots](#screenshots)
- [Limits](#limits)
- [Adding it to your own app](#adding-it-to-your-own-app)

## Design

```mermaid
sequenceDiagram
    participant UI as Blazor page (C#)
    participant JS as duckdbOpfs.js
    participant API as ASP.NET Core + DuckDB.NET
    participant OPFS as OPFS (disk)
    participant DB as DuckDB-WASM
    UI->>JS: openLedger()
    JS->>API: GET /api/parquet-key (signed in)
    API-->>JS: base64 key, Cache-Control: no-store
    JS->>DB: PRAGMA add_parquet_key('ledger_key', key)
    alt a file in OPFS that this key can read
        JS->>DB: registerFileHandle(BROWSER_FSACCESS) + CREATE VIEW ledger
    else no file, another user's file, or a rotated key
        JS->>API: GET /api/ledger.parquet (no-store)
        API-->>JS: the user's encrypted file (encrypted once, then cached)
        JS->>OPFS: write the bytes as they arrived
        JS->>DB: registerFileHandle(BROWSER_FSACCESS) + CREATE VIEW ledger
    end
    UI->>DB: SELECT … FROM ledger (decrypts the pages it reads)
```

1. **A per-user key, derived, not stored.** The server derives each user's AES-256 key with HKDF-SHA256 from
   one `MasterSecret` and the user's stable id: `info = "parquet-modular-encryption|v{Version}|{userId}"`.
   It is the derivation of the Web Crypto version, but the key goes out as base64 text, because DuckDB takes
   it as a string. The endpoint requires sign-in and sends `Cache-Control: no-store`.
   ([ParquetKeyEndpoints.cs](src/Server/ParquetKeyEndpoints.cs))
2. **The server encrypts.** DuckDB.NET writes each user's extract with
   `COPY … TO 'x.parquet' (FORMAT parquet, ENCRYPTION_CONFIG {footer_key: 'k'})`, in a fresh in-memory DuckDB
   database for each job, so the key is gone when the job ends. The result starts and ends with `PARE`
   instead of `PAR1`: the footer (schema, column names, statistics) and every page are encrypted with
   AES-GCM. It is encrypted once per user and key version and then served from memory.
   ([Ledger.cs](src/Server/Ledger.cs), [LedgerExtracts.cs](src/Server/LedgerExtracts.cs))
3. **The browser stores what it downloaded.** The bytes go into OPFS unchanged. No browser-side encryption,
   no file format of its own, no IVs to manage.
4. **DuckDB decrypts while it queries.** The file is registered with
   `registerFileHandle(name, handle, DuckDBDataProtocol.BROWSER_FSACCESS, true)`, the key is added with
   `PRAGMA add_parquet_key`, and a view keeps app SQL at `FROM ledger`:
   `CREATE VIEW ledger AS SELECT * FROM read_parquet(name, encryption_config = {footer_key: 'ledger_key'})`.
   ([duckdbOpfs.js](src/Client/wwwroot/js/duckdbOpfs.js))
5. **Two query modes.** *In place* queries the view: every query decrypts the pages it reads, in
   WebAssembly. *Load into memory once* runs `CREATE TABLE AS` from the view: one decryption, then queries
   read DuckDB's in-memory table, which holds the plaintext until sign-out.
6. **Another user's file, or a rotated key, is a download.** Creating the view reads the footer, so a key
   that doesn't fit fails right there with "Computed AES tag differs from read AES tag", and the app
   downloads this user's own file.

### What's in the repository

| Path | What it is |
|---|---|
| [src/Server](src/Server) | ASP.NET Core Minimal API (.NET 10). Hosts the client, serves the key, the demo sign-in and each user's encrypted extract |
| [src/Server/ParquetKeyEndpoints.cs](src/Server/ParquetKeyEndpoints.cs) | Per-user key (HKDF-SHA256) as base64 text, and `.WithNoStore()` |
| [src/Server/Ledger.cs](src/Server/Ledger.cs) | Synthetic ledger (1,000,000 rows by default), written and encrypted with DuckDB.NET |
| [src/Server/LedgerExtracts.cs](src/Server/LedgerExtracts.cs) | Each user's encrypted extract, encrypted once per user and key version |
| [src/Server/DemoAuth.cs](src/Server/DemoAuth.cs) | **DEMO ONLY** sign-in: two fake users (alice, bob), a signed cookie and a small `AuthenticationHandler` |
| [src/Client](src/Client) | Blazor WebAssembly app (.NET 10) with one demo page |
| [src/Client/wwwroot/js/duckdbOpfs.js](src/Client/wwwroot/js/duckdbOpfs.js) | The integration: download, write to OPFS, register, add the key, create the view; refresh; load once; terminate |
| [src/Client/wwwroot/js/demoTools.js](src/Client/wwwroot/js/demoTools.js) | Demo only: inspect raw OPFS bytes, tamper with the file, read each column |
| [scripts/build-duckdb.mjs](scripts/build-duckdb.mjs) | Bundles DuckDB-WASM and the pinned parquet extension into the app |
| [tests/Server.Tests](tests/Server.Tests) | xUnit + WebApplicationFactory + DuckDB.NET |
| [tests/browser](tests/browser) | Playwright tests in a real browser profile on disk |
| [docs/results.md](docs/results.md) | Every measured number, with machine, OS, browser and versions |

The ledger has `entry_id`, `posting_date`, `account` (like `ACC-00042`), `cost_center`, `currency` and
`amount` as `DECIMAL(18,2)`. It comes from the same generator and seed as the Web Crypto version, so the rows
and totals are the same; only the Parquet writer differs. Set `Ledger:Rows` to change its size.

## Three things to know

- **The registered file is locked.** While DuckDB has the OPFS file registered, it holds a sync access
  handle on it, and writing to it fails with `NoModificationAllowedError`. Reading still works. To refresh:
  `dropFile`, overwrite, register again (`refreshLedger()`).
- **The key lives in the DuckDB instance until it is terminated.** Every connection of the instance can use
  it, and closing a connection doesn't remove it. `db.terminate()` does, so the demo calls it on sign-out; a
  new instance reports `No key with name "ledger_key" exists`.
- **The key is a plain JavaScript string, and it is in the SQL text.** It can't be wiped from memory the way
  a non-extractable `CryptoKey` keeps its bytes out of reach. Nothing may log SQL: DuckDB-WASM's loggers
  record every query, so the app uses `VoidLogger` and no query log. DuckDB's worker also prints failed
  queries to the console with an excerpt of the SQL, so the key is checked to be base64 of 32 bytes before
  it goes into the `PRAGMA`, which then has nothing that can fail on. A test runs the whole demo, including
  queries that fail, and checks that neither user's key appears in any console message.

Two more found while building it:

- **DuckDB-WASM doesn't include the parquet extension.** On first use it fetches it from
  `extensions.duckdb.org`. The build script downloads that file once, checks it against a pinned SHA-256,
  and the app serves it itself (`SET custom_extension_repository`, then `LOAD parquet`). The end-to-end test
  checks that every request goes to the app's own origin.
- **DuckDB-WASM reads encrypted Parquet but won't write it.** `COPY … (ENCRYPTION_CONFIG …)` in the browser
  fails with "Insecure random generation called without setting 'force_mbedtls_unsafe' = true". Encrypting
  is the server's job.

## Threat model

**What it protects:** the data at rest in the browser profile, the same goal as the Web Crypto version.

| Someone who… | Gets |
|---|---|
| copies the OPFS folder or the whole profile (backup, synced profile, disk image) | an encrypted Parquet file: no values, no column names, no schema |
| reads the profile with another program running as the user, while the app is closed | the same |
| opens a copied file in DuckDB without the key | `is encrypted, but 'encryption_config' was not set`, even for `parquet_schema` and `parquet_metadata` |
| signs in as another user on the same browser profile | `Computed AES tag differs from read AES tag`: the app downloads that user's own file |
| edits the file | the same AES tag error, **but only when a query reads a damaged page** |

**What it doesn't stop:** the same list as the Web Crypto version. DevTools inside the running app (where
the key is in a fetch response and in SQL), screenshots and exports, code running in the page or the browser
while the app is open, whoever holds the server's `MasterSecret`, and the OS swap or hibernation file. With
*load into memory once*, the plaintext also sits in DuckDB's memory until sign-out.

## Compared with the Web Crypto version

Both keep only ciphertext in OPFS, derive the same kind of per-user key on the server and send it with
`no-store`. Where they differ:

| | [Web Crypto](https://github.com/MaxRecursion/encrypted-opfs-webcrypto) | Parquet modular encryption (this repository) |
|---|---|---|
| Where decryption happens | In the browser's Web Crypto API, once per load, for the whole file | In DuckDB-WASM, in WebAssembly, on every query, for the pages it reads |
| Query speed after load | Plaintext speed: DuckDB queries the decrypted buffer. Totals + top 10: 24.6 ms on this repository's file (the plain in-memory buffer control) | In place: 186 ms, 7× the plaintext file. Loaded once: 32.2 ms, after a 282 ms load |
| Memory use | The whole decrypted file as a buffer, and both copies while it decrypts | In place: only what a query reads. Loaded once: DuckDB's table, 66.9 MB for this 12.2 MB file |
| Key handling | A non-extractable `CryptoKey`; the raw bytes are wiped after import | A JavaScript string in SQL text; it can't be wiped and must never be logged; dropped only by `db.terminate()` |
| Server work | Derives keys and serves the plain Parquet file | Derives keys and encrypts each user's file: 48 ms per 1,000,000 rows here, once per user and key version |
| Client code | `opfsCrypto.js` (AES-GCM, its own `OPE1` file format, IVs) and a C# key service | No crypto: download, write, register, `PRAGMA add_parquet_key`, a view |
| Tamper detection | The whole file, at load: any change fails AES-GCM, and the file is deleted and downloaded again | Per page, at query time: only queries that read a damaged page fail; the others keep working |
| Refresh steps | Encrypt and overwrite, then `registerFileBuffer` under the same name. Nothing is locked | `dropFile`, overwrite, register again: the registered file is locked |

The Web Crypto version is the better fit when queries run often and the file fits in memory. This one fits
when the client should hold no crypto code, the server can encrypt each user's file, and queries touch a few
columns or run rarely, or the data can be loaded into memory once per session.

## Run it

Prerequisites: [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0) and Node 20 or later.

```bash
git clone https://github.com/MaxRecursion/encrypted-opfs-duckdb.git
cd encrypted-opfs-duckdb
npm ci
npm run build:duckdb
dotnet user-secrets set "ParquetKey:MasterSecret" "$(openssl rand -base64 32)" --project src/Server
dotnet run --project src/Server
```

Then open http://localhost:5091.

- `npm run build:duckdb` bundles `@duckdb/duckdb-wasm` 1.33.1-dev57.0 (DuckDB 1.5.4) with esbuild into
  `src/Client/wwwroot/lib/duckdb`, copies the worker and the `.wasm` file next to it, and downloads the
  parquet extension for DuckDB 1.5.4 from `extensions.duckdb.org`, checking its SHA-256. The output is
  generated, so it is gitignored: run the step again after a fresh clone.
- The server uses DuckDB.NET.Data.Full 1.5.6.1 (DuckDB 1.5.6), which has parquet built in.
- The `MasterSecret` lives in `dotnet user-secrets`, outside the repository. The server refuses to start
  without one. On Windows without `openssl`, generate it in PowerShell:
  `$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)`.
  On a server, use your secrets store or the `ParquetKey__MasterSecret` environment variable.

## Tests

```bash
dotnet test tests/Server.Tests
npx playwright install chromium
npm run test:browser
```

The browser tests publish the app in Release, start it with a fresh random `MasterSecret`, and run in
Microsoft Edge when it is installed, otherwise in Playwright's Chromium. Each test gets a real browser
profile on disk, so it can restart the browser ("a new session") and search the files the browser left
behind. Two test-only endpoints, off by default, serve a plaintext control file and a changed extract.

| Suite | Checks |
|---|---|
| Server (28) | The key endpoint: 401 without sign-in; base64 text of 32 bytes with `no-store`; the same key for the same user; different keys for different users; a `Version` bump changes the key; the key equals an independent HKDF-SHA256 (checked against the RFC 5869 vectors); forged cookies and unknown users rejected; startup fails without a secret. The extract: `PARE` at both ends and no readable text; alice's file read with alice's key matches the plaintext file and the totals row for row; bob's key fails with the AES tag error; no key fails; cached per user; a version bump gives a file the old key can't read; the job's key is gone with its database; a key that isn't base64 never reaches the SQL; parquet is built into the server's DuckDB; `no-store` everywhere; test endpoints off by default. Server encryption timings |
| Glue (12) | Written to OPFS byte for byte; every query matches a plaintext control; `registerOPFSFileName`; no key: nothing readable, not even the schema; bob's key on alice's file; a flipped bit breaks only the damaged column; the lock and the refresh, on two connections; keys shared by connections and dropped by `terminate()`; key validation and no key in the console; DuckDB-WASM won't write encrypted Parquet; no per-column keys; a restarted browser opens the file from OPFS |
| Disk (2) | No plaintext and no key anywhere in the profile after a load, both query modes and a reload, with a positive control |
| Performance (1) | In place, loaded once, a plain OPFS file and a plain buffer; one column against all; median of 3 |
| End to end (1) | The demo page: download, reopen, both query modes, what's on disk, tamper, refresh, switch user, sign out, and no request to another origin |

CI runs the build, the server tests and the browser tests on `ubuntu-latest`
([ci.yml](.github/workflows/ci.yml)) and puts that run's measurements in the job summary.

## Results

Measured on a Mac mini (Apple M4, 10 cores, 16 GB), macOS 27.2.1, Chromium 159.0.8154.6 (headless,
Playwright 1.65.2), DuckDB-WASM 1.33.1-dev57.0 (DuckDB 1.5.4) in the browser, DuckDB.NET 1.5.6.1 (DuckDB
1.5.6) on the server, .NET 10.0.404, on 2026-12-08. Medians of 3. Full tables and every run:
[docs/results.md](docs/results.md).

| 1,000,000 rows | Encrypted, in place | Encrypted, loaded once | Plain OPFS file |
|---|---|---|---|
| Totals by currency + top 10 accounts | 186 ms | 32.2 ms | 26.0 ms |
| One column (`SUM(amount)`) | 74.7 ms | 0.7 ms | 7.6 ms |
| All six columns | 205 ms | 27.4 ms | 35.1 ms |

| | Time |
|---|---|
| Load into memory once (`CREATE TABLE AS`) | 282 ms, then 66.9 MB in DuckDB's memory |
| Server: write 1,000,000 rows to Parquet, plain / encrypted | 29.7 ms / 48.0 ms |
| Demo page, first load: key, download, write to OPFS, register, view | 252 ms |
| Demo page, after a reload: key, register the file in OPFS, view | 31.2 ms |

- **Decryption is the cost.** In place, the same queries took 6 to 10 times as long as on the plaintext
  file. Loaded once, they ran at about plaintext speed. For comparison, DuckDB's
  [documentation](https://duckdb.org/docs/stable/data/parquet/encryption) reports encrypted reads and writes
  about 2.5× slower natively, and on this server (native, DuckDB.NET) writing encrypted took 1.6× as long.
- **DuckDB reads only the columns a query needs.** One column took 75 ms and all six 205 ms; the `amount`
  column is 39% of the column data.
- **Tamper detection is lazy.** One flipped bit landed in `entry_id`. Reading `entry_id` failed with the AES
  tag error, and the other five columns, `COUNT(*)` and the totals query all still worked.
- **Nothing readable on disk.** After a load, both query modes and a reload, none of the 217 files in the
  browser profile held an account id, a column name or the key.

## Screenshots

Both query modes, side by side:

![In place against loaded once, with timings and the query results](docs/screenshots/01-query-modes.png)

What's on disk: the file as downloaded, PARE at both ends, nothing readable:

![The OPFS file starts and ends with PARE and has no readable text; DuckDB can't read it without the key](docs/screenshots/02-whats-on-disk.png)

One flipped bit breaks only the column it lands in:

![After flipping one bit, reading entry_id fails with the AES tag error and the other columns still read](docs/screenshots/03-tamper.png)

## Limits

- **Every in-place query pays for decryption,** in WebAssembly. Loading once avoids that, but then the
  plaintext is in DuckDB's memory for the session.
- **Tampering is found only where a query looks.** A damaged page in a column that no query reads goes
  unnoticed. An app that must know can read every column once after download, which costs a full decryption.
- **One key per file.** DuckDB doesn't support per-column keys yet (`column_keys` is "not yet implemented"),
  so the footer key encrypts everything.
- **The key is a string in SQL.** It can't be wiped, and any code that logs SQL would leak it.
- **The server encrypts one copy per user and key version** and keeps it in memory. With many users, store
  the encrypted files instead.
- **No offline start.** The key comes from the server once per session.
- **The demo sign-in is fake** (marked DEMO ONLY in code and UI). A real app uses its identity provider; the
  key endpoint only needs a stable user id claim.
- **No staleness check.** The demo uses the file in OPFS whenever the key fits. A real app checks whether the
  data is current and calls `refreshLedger()` when it isn't.
- **Measured on one machine.** The published numbers come from one Mac in headless Chromium. Edge on
  Windows was not measured here.

## Adding it to your own app

1. **Server.** Copy [ParquetKeyEndpoints.cs](src/Server/ParquetKeyEndpoints.cs), set the namespace, and
   store a `ParquetKey:MasterSecret` (base64 of 32 random bytes) in your secrets store. In `Program.cs`:
   `builder.Services.AddParquetKey(builder.Configuration);` and `app.MapParquetKey();`. Every node behind
   the load balancer needs the same secret.
2. **Encrypt the extract on the server.** In a fresh DuckDB database per job (`Data Source=:memory:` in
   DuckDB.NET): `PRAGMA add_parquet_key('k', '<the user's key>')`, then
   `COPY (<your query>) TO '<file>' (FORMAT parquet, ENCRYPTION_CONFIG {footer_key: 'k'})`. Serve it with
   `.RequireAuthorization().WithNoStore()`. See [Ledger.cs](src/Server/Ledger.cs) and
   [LedgerExtracts.cs](src/Server/LedgerExtracts.cs).
3. **Client.** Copy [duckdbOpfs.js](src/Client/wwwroot/js/duckdbOpfs.js) to `wwwroot/js/` and
   [scripts/build-duckdb.mjs](scripts/build-duckdb.mjs) with its entry file, and serve DuckDB-WASM and the
   parquet extension from your app. Call `openLedger({ name, fileUrl, keyUrl })`, then query `FROM ledger`.
   Call `refreshLedger(...)` when the data changes and `terminate()` on sign-out.
4. **Keep the key out of logs.** Use `VoidLogger`, don't log SQL anywhere in your app, and keep
   `/api/parquet-key` out of request and response logging on the server.
5. **Choose a query mode.** Query the view when queries are few or touch few columns; `loadIntoMemory()`
   when the same data is queried often and the plaintext may live in memory for the session.

## License

[MIT](LICENSE)
