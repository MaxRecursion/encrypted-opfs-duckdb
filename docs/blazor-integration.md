# Query encrypted Parquet in an existing Blazor app

This walkthrough adds a page at `/local-ledger` to a .NET 10 app with an authenticated ASP.NET Core API. On the first open, the browser downloads an encrypted ledger snapshot. On later visits it fetches the signed-in user's key and can query the copy already in its origin private file system (OPFS). Start with the synthetic ledger to verify the wiring, then connect your application's authorized export in step 6.

## 1. Choose the projects and authentication flow

| Existing app | Where the files go |
| --- | --- |
| Hosted or standalone Blazor WebAssembly | Put the Razor page and browser assets in the WebAssembly project. Put the endpoints in the ASP.NET Core API served under the same origin. |
| Blazor Web App with Interactive WebAssembly | Put the page beside an existing interactive page in the `.Client` project and the browser assets in the host's `wwwroot`. Use the existing WebAssembly render mode and routing configuration. |
| Blazor Web App with Interactive Server | Put the page beside an existing interactive page on the server and the assets in the host's `wwwroot`. DuckDB and OPFS still run in the browser. Return small query results because they cross the Blazor circuit. |

For a Blazor Web App with per-page interactivity, give the page the same `@rendermode InteractiveWebAssembly` or `@rendermode InteractiveServer` directive as the neighboring interactive page. A globally interactive app inherits its render mode. Standalone WebAssembly needs no directive. The example runs its JavaScript when the user clicks a button, after the page becomes interactive. [Blazor render modes](https://learn.microsoft.com/en-us/aspnet/core/blazor/components/render-modes?view=aspnetcore-10.0)

The example uses your existing same-origin sign-in cookie. Both API requests originate in JavaScript with `credentials: 'same-origin'`. If the app uses bearer tokens, adapt **both** fetches in the JS module to use the app's authenticated request mechanism, or route them through a same-origin, cookie-authenticated backend. A token handler registered on a .NET `HttpClient` only applies to requests made by that client. Serve the deployed app over HTTPS and use localhost for development. For a framework-dependent deployment, use the patched ASP.NET Core 10.0.16 runtime or a later 10.0 servicing release. [ASP.NET Core advisory](https://github.com/advisories/GHSA-rqwp-67g9-2w53) · [OPFS in the browser](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system)

## 2. Install the browser assets

From a checkout of this repository, set `webroot` to the **absolute** path of the target `wwwroot` chosen above. These commands use Node 20 or later and a POSIX shell.

```bash
webroot=/absolute/path/to/YourApp/wwwroot
mkdir -p "$webroot/js"
cp src/Client/wwwroot/js/duckdbOpfs.js "$webroot/js/"
npm ci
npm run build:duckdb -- "$webroot/lib/duckdb"
```

Reserve `lib/duckdb` for generated assets. Publish the host **after** this build step so the published app includes the module, worker, WASM binary and versioned Parquet extension. Keep `js/` and `lib/duckdb/` as siblings because the module resolves its imports relative to itself.

To own the build inside your app's repo, copy both build scripts into its `scripts/` directory. Merge the **exact** `@duckdb/duckdb-wasm` and `esbuild` versions from this repo's `devDependencies` into your root package manifest, update and commit your npm lockfile, and run `node scripts/build-duckdb.mjs path/to/wwwroot/lib/duckdb` before `dotnet publish` in CI. The bundle script checks the installed DuckDB package and the downloaded extension. [Build script](../scripts/build-duckdb.mjs) · [Bundle entry point](../scripts/duckdb-entry.mjs) · [Pinned dependencies](../package.json)

## 3. Configure the server key and synthetic extract

In your **server** project directory, install the native DuckDB package. Initialize user secrets if the project lacks a `UserSecretsId`, then generate the development secret once.

```bash
dotnet add package DuckDB.NET.Data.Full --version 1.5.6.1
dotnet user-secrets init
dotnet user-secrets set "ParquetKey:MasterSecret" "$(openssl rand -base64 32)"
```

Use the same `ParquetKey:MasterSecret` and `ParquetKey:Version` (default `1`) across all production server instances. Put the secret in your server-side secret store. Exclude key response bodies and encryption SQL from diagnostics and keep the module's `VoidLogger`. The key is available to the signed-in browser while it queries. [ASP.NET Core secret storage](https://learn.microsoft.com/en-us/aspnet/core/security/app-secrets?view=aspnetcore-10.0) · [Project threat model](../README.md#threat-model)

Copy these three server files into your server project. The snippets below retain their `EncryptedOpfs.Server` namespace. Keep your existing authentication provider.

| File | Role |
| --- | --- |
| [ParquetKeyEndpoints.cs](../src/Server/ParquetKeyEndpoints.cs) | Derives a key from a stable principal ID, maps the key endpoint and provides `WithNoStore()`. |
| [Ledger.cs](../src/Server/Ledger.cs) | Builds the synthetic source and writes encrypted Parquet using DuckDB.NET. |
| [LedgerExtracts.cs](../src/Server/LedgerExtracts.cs) | Registers the sample services and routes and caches encrypted extracts. |

Add `using EncryptedOpfs.Server;` to your server's `Program.cs`. Before `builder.Build()`, register the sample and set the fixture size for this walkthrough.

```csharp
builder.Services.AddEncryptedLedger(builder.Configuration);
builder.Services.Configure<LedgerOptions>(o => o.Rows = 10_000);
```

## 4. Map the authenticated endpoints

Keep your host's authentication and authorization middleware enabled in that order. Add the mapping beside your other API routes and before `app.Run()`.

```csharp
app.MapEncryptedLedger();
```

The mapping requires sign-in for both `/api/parquet-key` and `/api/ledger.parquet`. If your app already has a `ReadLedger` policy, use `app.MapEncryptedLedger().RequireAuthorization("ReadLedger");` to apply it to both routes in one place. Adapt `GetStableUserId` to an immutable ID unique within the deployment, including tenant or issuer when needed. [Reference server wiring](../src/Server/Program.cs)

The server keeps one encrypted file per user and key version in its temporary directory until graceful shutdown. If a file goes missing, concurrent requests share one regeneration job.

## 5. Query from an interactive Razor page

Create `LocalLedger.razor` beside your other pages. Add the render directive from step 1 if the app uses per-page interactivity. The app's base address is used for the import and both endpoints so this also works under a subpath.

```razor
@page "/local-ledger"
@using System.Text.Json
@using Microsoft.JSInterop
@inject IJSRuntime JS
@inject NavigationManager Nav

<h1>Local ledger</h1>
<button disabled="@busy" @onclick="ReadLedgerAsync">Open and count entries</button>
<p role="status">@message</p>

@code {
    private bool busy;
    private string? message;

    private async Task ReadLedgerAsync()
    {
        if (busy) return;
        busy = true;
        try
        {
            await using var db = await JS.InvokeAsync<IJSObjectReference>(
                "import", Nav.ToAbsoluteUri("js/duckdbOpfs.js").AbsoluteUri);
            var opened = await db.InvokeAsync<JsonElement>("openLedger");
            var result = await db.InvokeAsync<JsonElement>(
                "query", "SELECT COUNT(*) AS entries FROM ledger");
            var entries = result.GetProperty("rows")[0][0].GetInt64();
            var source = opened.GetProperty("hit").GetBoolean() ? "OPFS" : "download";
            message = $"{entries:N0} entries ({source}).";
        }
        catch (JSException ex)
        {
            message = ex.Message;
        }
        finally
        {
            busy = false;
        }
    }
}
```

The defaults use `ledger.parquet` in OPFS, the `ledger` view and the API paths in step 4 relative to the app's base URL. If you use custom routes, pass an options object to `openLedger`, for example `new { name = "sales.parquet", view = "sales", fileUrl = "api/sales.parquet", keyUrl = "api/sales-key" }`. Pass the same options to `refreshLedger` and use your view name in queries.

Query `ledger` directly for occasional reads. Push projections, aggregates and limits into SQL to keep the interop result small. `query` returns `{ columns, rows, ms }` with one array per row. Cast exact decimal results such as `SUM(amount)` to `VARCHAR` in SQL when returning them to .NET. [Module implementation](../src/Client/wwwroot/js/duckdbOpfs.js) · [Blazor JS modules](https://learn.microsoft.com/en-us/aspnet/core/blazor/javascript-interoperability/location-of-javascript?view=aspnetcore-10.0#javascript-isolation-in-javascript-modules)

## 6. Connect your data and refresh policy

The fixture gives every signed-in user the same fabricated 10,000 rows under a different key. For real data, replace `LedgerSource.Generate` and the source of `LedgerSource.WriteEncrypted` with your application's export. Pass the authenticated user's identity and tenant from the endpoint into that export and apply your existing row and column permissions **before** writing Parquet. The user can query every row and column in the file.

For example, call your existing authorized ledger query for the principal, append its rows to a table in a fresh in-memory DuckDB connection, and have `WriteEncrypted` run `COPY (SELECT ... FROM ledger) TO ...` on that connection. Reuse the method's key validation, `PRAGMA add_parquet_key`, quoted server-generated path and `ENCRYPTION_CONFIG`. Match your UI's SQL to the columns you export. [Encrypted writer and appender example](../src/Server/Ledger.cs)

Include the data or permissions revision in the server cache identity when those inputs can change. Make that revision available to the signed-in page, for example in existing authenticated bootstrap metadata. A readable local file can be stale. When the revision changes, have the server serve the new snapshot. If the open reused a cached file, refresh it before displaying results. If a permission change must also prevent the next session from opening the old file, change the key derivation version at both endpoints. Users can retain data and keys they already received.

```csharp
// Insert between openLedger and query in step 5 when the cached revision is stale.
if (opened.GetProperty("hit").GetBoolean())
    await db.InvokeVoidAsync("refreshLedger");
```

For repeated scans, call `await db.InvokeVoidAsync("loadIntoMemory");` after opening and query `ledger_memory`. This costs a full read and keeps a plaintext copy in worker memory. Opening a ledger or successfully refreshing it clears the module's in-memory copies. Call `loadIntoMemory` again to rebuild them if needed.

During refresh the browser stages the new download in OPFS and DuckDB checks its encrypted footer before replacing the current file. A failed transfer or invalid footer leaves the previous file and its in-memory copy available. Report the failure so users know the data may be out of date. Each data page is checked when read.

## 7. End the worker session when the identity changes

In the app's existing sign-out or account-switch handler, stop accepting new queries and clear displayed results. Inject the same `JS` and `Nav` services as the page. Call `terminate` to cancel pending downloads and shut down the worker. Make sure your server sign-out action runs even if the JS import fails. [Demo sign-out handler](../src/Client/Pages/Home.razor)

```csharp
await using var db = await JS.InvokeAsync<IJSObjectReference>(
    "import", Nav.ToAbsoluteUri("js/duckdbOpfs.js").AbsoluteUri);
await db.InvokeVoidAsync("terminate");
```

The JavaScript module owns the worker across page navigations. Disposing a .NET module reference releases that interop handle. Calling `terminate` releases the worker, its key and any in-memory tables. The ciphertext stays in OPFS. Import the module and call `openLedger` again after the next sign-in. If your app propagates sign-out to other tabs, perform this cleanup in each active tab.

## 8. Verify in your app

1. **Cold open.** Sign in and open `/local-ledger` in a fresh browser profile. Click the button. Expect `10,000 entries (download)` with the fixture. In DevTools' Network panel, check that the worker, WASM and extension load from your app and that the two API responses have `Cache-Control: no-store`.
2. **Warm open.** Reload at the same origin and click again. Expect `10,000 entries (OPFS)`, a new key request and no Parquet download. Opening a fresh session requires access to the key endpoint.
3. **Permissions and identity.** Sign out. An unauthenticated request to either endpoint should be rejected. Sign in as a second test user and open the ledger. Expect a download. Once real data is connected, compare results with each user's authorized server-side totals, using two accounts with different permitted rows.
4. **Changed data.** Update a known row, advance the snapshot revision, trigger refresh and confirm the new value in each query mode you use. Incrementing `ParquetKey:Version` on all servers and restarting should also trigger a download on the next open.

If the module import or extension load fails, check the Network panel for a missing asset or HTML fallback page at the requested URL and confirm the generated directory was present **before** publishing. If the key request fails or returns a login page, check the signed-in cookie or bearer flow for that request. If OPFS reports `NoModificationAllowedError`, close another ledger tab holding the file open and retry. [Repository browser tests](../tests/browser)
