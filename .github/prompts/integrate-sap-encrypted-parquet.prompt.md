# Integrate encrypted Parquet into my standalone Blazor WebAssembly app

Work in GitHub Copilot Agent mode in the existing application workspace. Implement and test a client-only change. Let the current report query an authorized SAP extract locally with DuckDB-WASM. Persist only the encrypted Parquet bytes in the browser's Origin Private File System (OPFS). A reload should fetch a fresh key and reuse a valid snapshot without downloading it again.

SAP ABAP REST APIs are the existing backend. Change only the standalone Blazor WebAssembly client and its client tests. Keep its .NET version, architecture, authentication, UI conventions and deployment model. Do not add or modify ABAP, a .NET server, proxy, serverless function, native DuckDB package, infrastructure or CI. There is no Node.js on my machine. Do not install, run or require Node.js, npm, npx, a JS bundler or a separate asset build anywhere in this workflow.

## 1. Trace the existing report and verify the SAP contract

Read the workspace instructions. Locate the `Microsoft.NET.Sdk.BlazorWebAssembly` project, `Program.cs`, report component, DTOs, SAP client, authentication and logout code, base path, static assets, service worker and tests. Follow the report from its filters to the actual HTTP requests. Reuse its routes, headers, SAP system and client, tenant, scopes, data types and error handling. Avoid inventing a ledger screen, schema, endpoint or sign-in flow.

Check the existing client, API specifications and configuration for **both** capabilities before changing files.

- An authenticated download of DuckDB-compatible Parquet with an encrypted footer (`PARE`) and all columns encrypted under the same AES-256 key. SAP must already restrict every row and column to the current user's permissions. Browser filters cannot enforce access control.
- An authorized way to obtain the matching 32-byte key for this principal and snapshot. Map the documented response to standard Base64. Check how the app determines authorization, snapshot freshness and key rotation.

If you can only find JSON/OData records, CSV or plaintext Parquet, or cannot identify authorized key delivery, stop before installation. Preserve the working online path and ask for the missing contract details. Never fabricate endpoints, derive a key from credentials, embed a secret, enable `force_mbedtls_unsafe` or substitute another encryption scheme. Proceed with implementation when the contract is available.

## 2. Package the browser assets once without Node.js

Use the client's `wwwroot/lib/duckdb/` as the root for this manifest. Each line gives the relative destination, SHA-256 and download URL. Use an approved HTTPS downloader such as PowerShell `Invoke-WebRequest -OutFile` or `curl -fL --compressed`. Download to temporary files, verify the decoded file bytes with `Get-FileHash -Algorithm SHA256` or equivalent, then copy them unchanged. An approved mirror with identical hashes is fine. If verification fails, report the affected file and stop installation. Never relax the check.

```text
duckdb.mjs  afccfed2a929718e0646b6eb5f2a5e584f1abb5ee537266efa2d6c0c18765963  https://esm.sh/@duckdb/duckdb-wasm@1.33.1-dev57.0/es2022/duckdb-wasm.bundle.mjs
duckdb-browser-eh.worker.js  fa889e6068c40426dea67c08cf16ce0cad7404eae94f6a2522adcabb5898eb93  https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.33.1-dev57.0/dist/duckdb-browser-eh.worker.js
duckdb-eh.wasm  3abdec74989dcc54d2f2ea5621f611f3c45db1e7dff2f408476014d82beb2029  https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.33.1-dev57.0/dist/duckdb-eh.wasm
extensions/v1.5.4/wasm_eh/parquet.duckdb_extension.wasm  4845705bbd69fc9ad52878d96a505c73cae4a6c509822079cc2413e5eb437f95  https://extensions.duckdb.org/v1.5.4/wasm_eh/parquet.duckdb_extension.wasm
```

Keep these four files and required licenses with the client so a clean checkout publishes with the .NET SDK alone. Preserve binary bytes and line endings. The bundled ES module includes Apache Arrow. Keep the worker, engine and extension together at these versions. Use no runtime CDN, bare package imports or build-time downloads.

## 3. Implement the browser module

Use `wwwroot/js/duckdbOpfs.js`. If available, adapt the [reference module](https://github.com/MaxRecursion/encrypted-opfs-duckdb/blob/fe1e7f3b4b471beaeac3ee7a961c106821ea816c/src/Client/wwwroot/js/duckdbOpfs.js) and retain its license. Otherwise implement the following behavior directly. Omit demo endpoints, diagnostics and benchmarks.

1. Import `* as duckdb` from `../lib/duckdb/duckdb.mjs`. Resolve assets from `new URL('../lib/duckdb/', import.meta.url)`. Lazily create one dedicated worker for `duckdb-browser-eh.worker.js`, construct `new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker)`, instantiate the local `duckdb-eh.wasm` URL and connect. Set `custom_extension_repository` to the absolute local `extensions` URL without a trailing slash. Run `LOAD parquet` and `SET GLOBAL enable_external_file_cache = false`. Serialize opens, queries and refreshes.
2. Authenticate **both** key and file requests through the app's approved flow. A .NET `HttpClient` handler does not apply to JS `fetch`. Reuse the existing authenticated streaming client or authorize each JS request for trusted SAP URLs only. Preserve required cookies, bearer handling and SAP headers. Respect [credentialed CORS](https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API/Using_Fetch#including_credentials). For JS use `cache: 'no-store'` and an `AbortController`. Bypass service worker caching, verify `Cache-Control: no-store` and report external configuration gaps. Reject login pages and unexpected redirects.
3. On each `openLedger(options)`, obtain a fresh authorized key before reading OPFS. Validate canonical Base64 and exactly 32 decoded bytes before running `PRAGMA add_parquet_key('ledger_key', '<validated-base64>')`. Keep the key transient. Never log or persist credentials, keys, SQL containing keys, plaintext rows or raw error bodies. The signed-in browser can inspect the live key and results.
4. Use an opaque, deterministic filename scoped to SAP system, client, tenant, principal, dataset, filters, schema and authorization/snapshot revision. Reuse only a current, readable file. When freshness is unknown, refresh before showing results. Register its OPFS handle with `db.registerFileHandle(name, handle, duckdb.DuckDBDataProtocol.BROWSER_FSACCESS, true)`. Bind a fixed view using the following SQL with a safely quoted generated filename.

   ```sql
   CREATE OR REPLACE VIEW ledger AS
   SELECT * FROM read_parquet('<filename>', encryption_config = {footer_key: 'ledger_key'})
   ```

5. On a miss, unreadable footer or explicit `refreshLedger(options)`, stream one complete HTTP 200 response into a unique temporary OPFS file. Verify the first four bytes equal `PARE` even across chunk boundaries. Avoid whole-file buffers or Base64 file transfer. Register the candidate and query the same `read_parquet` source with `LIMIT 0` to authenticate the footer. Data pages are authenticated as queries read them. Surface page errors without showing partial results.
6. Keep the working snapshot through validation. Release locks with `db.dropFile` before replacement. Use OPFS move where supported or commit through a writable stream. Re-register and rebind after replacement. Clean up temporary files on every exit. Preserve the previous valid file on transfer or validation failure. Never show unauthorized data or present stale results as current. Refresh with the installed key only within the same authorized session and key version. Reopen with a fresh key on rotation.

## 4. Connect the existing Blazor UI

- Register one scoped, async-disposable service. Import the module via `IJSRuntime` and `NavigationManager.ToAbsoluteUri("js/duckdbOpfs.js")`. The reference uses `openLedger({ name, fileUrl, keyUrl, view })` and returns a `hit` flag. Pass consistent trusted options to refresh. Keep the existing online report usable when local processing is unavailable.
- Query the view directly. DuckDB decrypts the required pages in worker memory. Expose typed report operations to Razor. Parameterize filter values, allowlist identifiers and avoid arbitrary user SQL. Push projection, aggregation and paging into SQL. Map small `{ columns, rows, ms }` results to DTOs. Cast exact decimals and large integers to `VARCHAR` before JS interop and parse invariantly in .NET. Preserve dates, nulls, currencies and leading zeros.
- Integrate busy, retry, refresh and error states. Handle unsupported OPFS, quota exhaustion and another tab's file lock. On logout, expiry, access denial, key failure or identity change, block new work, abort transfers, discard late responses, clear displayed data and call `terminate()` to end the DuckDB worker. Dispose the JS reference separately. Cleanup must never block sign-out.

## 5. Verify and report

Add focused tests using the existing client test framework where available. Run the applicable `dotnet restore`, `dotnet build`, client `dotnet test` and `dotnet publish -c Release`. Verify published paths and hashes, then check JS and WASM MIME types under the deployed base path. Use a supported browser over HTTPS or localhost.

- Verify a cold open, then a reload with one fresh key request and zero file downloads for an unchanged, current snapshot. Compare results with the authorized SAP report. Check that DuckDB assets load only from the app origin.
- Exercise refresh, revision and key changes, interrupted downloads, invalid files, 401/403, logout during download and switching users or tenants. Check that storage contains only ciphertext for this feature and that logs expose no secrets.

Finish with changed files, the SAP contract actually found, commands and results, and any unverified browser or SAP checks with reproducible steps. Never claim an unrun test passed. Do not commit, push or deploy.
