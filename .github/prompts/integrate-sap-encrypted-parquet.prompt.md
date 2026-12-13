# Adapt the encrypted OPFS reference to my existing Blazor WebAssembly app

Work in GitHub Copilot Agent mode. Use the supplied `encrypted-opfs-duckdb` code to implement and test local querying in my existing SAP report. The browser should store only encrypted Parquet bytes in the Origin Private File System (OPFS). DuckDB-WASM should decrypt the pages it reads in worker memory.

## 1. Identify the two codebases before editing

- **Reference, read only.** Locate [MaxRecursion/encrypted-opfs-duckdb](https://github.com/MaxRecursion/encrypted-opfs-duckdb) in the supplied workspace, attachments or repository context. Look for `EncryptedOpfs.slnx` and `src/Client/wwwroot/js/duckdbOpfs.js`. Use its source directly. Do not change, build or run the reference.
- **Target, writable.** Find my existing standalone `Microsoft.NET.Sdk.BlazorWebAssembly` project by tracing its real report, DTOs and SAP ABAP REST calls. Both codebases contain a Blazor client. The reference's `src/Client` is never the target. Change only the target client and its client tests.

Read the target's project instructions. Briefly identify both roots, the target project and the report you will modify, then proceed. If you cannot distinguish them or read the reference module, ask for the missing path or file. Keep the target self-contained. No cross-repository references, symlinks or runtime access to GitHub.

SAP ABAP REST APIs are the entire backend. Keep the app's framework version, authentication, routing, styling and deployment. Do not add or change a backend, proxy, ABAP code, native DuckDB package, infrastructure or CI. **Node.js is unavailable.** Do not install or invoke Node.js, npm, npx, JS bundlers or the reference build and test scripts.

## 2. Map the reference to the target

Read these paths relative to the reference root. Follow the working code before designing changes.

| Reference | How to use it in the target |
| --- | --- |
| `src/Client/wwwroot/js/duckdbOpfs.js` | Copy this module into the target's `wwwroot/js/`. If an equivalent module exists, merge the relevant functions there. Retain the MIT notice from `LICENSE`. |
| `src/Client/Pages/Home.razor` | Trace `GetDuckDbAsync`, `LoadData`, `Query`, `Refresh`, `SignOut` and `ClearSnapshot`. Apply those patterns to the existing report and session lifecycle. |
| `README.md`, `docs/blazor-integration.md` | Use the design, threat model, freshness and logout guidance. Skip server setup, render modes and Node instructions. |
| `package.json`, `scripts/build-duckdb.mjs`, `src/Client/Client.csproj` | Check versions and static asset layout only. Leave build targets and package files behind. |
| `tests/browser/glue.spec.ts`, `tests/browser/demo.spec.ts`, `tests/browser/disk.spec.ts` | Translate relevant scenarios into the target's test framework and browser checks. Use synthetic fixtures for corruption and storage tests. |

Do not copy the demo page, sign-in, synthetic ledger, summary requests, benchmarks, `demoTools.js`, `src/Server` or the reference's `.gitignore`.

Before writing files, trace the target's SAP client, configuration and API specifications. Identify the real authenticated operations for both the extract and its key. The reference expects DuckDB-compatible encrypted Parquet (`PARE`) with one AES-256 key for the footer and all columns, plus authorized delivery of the matching 32-byte key. Confirm that SAP limits the extract to authorized rows and columns. Anyone who can open the file can query its entire contents.

If only JSON/OData records, CSV or plaintext Parquet are available, or you cannot identify key delivery, stop before installation. Leave the online report intact and request the missing contract details. Do not invent endpoints, embed secrets, derive keys from credentials, encrypt in the browser or enable `force_mbedtls_unsafe`.

## 3. Supply the verified browser files without Node.js

Check the reference's `src/Client/wwwroot/lib/duckdb/` for prebuilt files first. Git excludes this directory, so a fresh checkout will lack them. For missing files use the listed HTTPS sources or an approved mirror once, via PowerShell `Invoke-WebRequest -OutFile` or `curl -fL --compressed`. Copy verified files to the target's `wwwroot/lib/duckdb/` using the relative paths below.

Verify each file with `Get-FileHash -Algorithm SHA256` or equivalent before use. Each line gives the destination, SHA-256 and source URL. The locally built reference `duckdb.mjs` has a different accepted SHA-256 of `da3bff982787694fe668691a129e2ad7164bcb8d123bd4723821ca3e5a38d383`. The two module builds are alternatives. Reject unverified bytes.

```text
duckdb.mjs  afccfed2a929718e0646b6eb5f2a5e584f1abb5ee537266efa2d6c0c18765963  https://esm.sh/@duckdb/duckdb-wasm@1.33.1-dev57.0/es2022/duckdb-wasm.bundle.mjs
duckdb-browser-eh.worker.js  fa889e6068c40426dea67c08cf16ce0cad7404eae94f6a2522adcabb5898eb93  https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.33.1-dev57.0/dist/duckdb-browser-eh.worker.js
duckdb-eh.wasm  3abdec74989dcc54d2f2ea5621f611f3c45db1e7dff2f408476014d82beb2029  https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.33.1-dev57.0/dist/duckdb-eh.wasm
extensions/v1.5.4/wasm_eh/parquet.duckdb_extension.wasm  4845705bbd69fc9ad52878d96a505c73cae4a6c509822079cc2413e5eb437f95  https://extensions.duckdb.org/v1.5.4/wasm_eh/parquet.duckdb_extension.wasm
```

Keep the four verified files and applicable license notices in the target. Preserve bytes and line endings. A clean target checkout must publish with the .NET SDK alone. Serve DuckDB entirely from the app's own origin without downloading assets during build or at runtime from a CDN.

## 4. Adapt the working implementation

- **Keep the browser logic.** Reuse `serialized`, `start`, `openLedger`, `stageExtract`, `replaceFromServer`, `bindView`, `refreshLedger`, `query` and `terminate`. Preserve local worker and extension URLs, `VoidLogger`, key validation, OPFS handle registration, `read_parquet` with its encryption configuration, and lock release before replacement. Keep streaming, the split-chunk `PARE` check and temporary-file cleanup. `LIMIT 0` checks the footer. Pages are authenticated when queried. Omit diagnostic exports and the whole-file `download()` helper.
- **Replace demo assumptions.** Adapt `DEFAULTS`, `request` and `fetchKey` to the actual SAP contract. Reuse the target's authentication for **both** requests. JS `fetch` bypasses .NET `HttpClient` handlers. Preserve existing SAP headers, tenant, client, cookie or bearer behavior and trusted origins. Keep cancellation and `no-store`, bypass service worker caches and reject login redirects. Report CORS or hosting gaps. Normalize the key to standard Base64. Never log or persist keys, tokens, key-bearing SQL, raw errors or plaintext results.
- **Scope each session.** Pass trusted `{ name, fileUrl, keyUrl, view }` options to open and refresh. Use an opaque filename scoped to system, client, tenant, principal, dataset, effective extract filters, schema and authorization/data revision. Fetch a fresh key on open. Reuse a readable snapshot only when current. If freshness is unknown and `openLedger` returns `hit: true`, refresh before displaying results. `refreshLedger` uses the installed key. Terminate and reopen on key or scope changes to release old keys and file locks. Preserve the last valid file on failed transfers or invalid footers.
- **Use the target's UI.** In the target's `Program.cs`, register a scoped async-disposable service following existing conventions. Lazy-import the module via `IJSRuntime` relative to the app base path. Expose typed report operations. Use the actual SAP schema, parameterized filters and allowlisted identifiers. Query the view directly, aggregate and page in DuckDB, and map small `{ columns, rows, ms }` results to DTOs. Cast exact decimals and large integers to `VARCHAR` before interop. Preserve dates, nulls, currencies and leading zeros.
- **End sessions safely.** On logout, expiry, 401/403, key failure or account/tenant change, block new work, abort transfers, clear results, discard late responses and call `terminate()`. Disposing the JS reference alone leaves the worker alive. Cleanup failures must never prevent sign-out. Preserve the authorized online path for unsupported browsers, quota limits and file locks.

## 5. Verify the target independently

Run the target's applicable `dotnet restore`, `dotnet build`, client `dotnet test` and `dotnet publish -c Release`. Verify published asset hashes, base paths, MIME types and same-origin DuckDB requests. Use a supported browser over HTTPS or localhost.

1. Compare a cold download against the authorized SAP report. Reload an unchanged, current snapshot and verify a fresh key request with zero file downloads.
2. Exercise refresh, interrupted transfers, bad files, key rotation, changed permissions, logout during download and switching tenants. Verify isolation, ciphertext-only persistence and no secret logging.
3. Review the target diff for demo dependencies and confirm the reference is unchanged. Report the reference files reused, target files changed, SAP contract found, commands run and any unverified checks with reproduction steps. Do not commit, push or deploy.
