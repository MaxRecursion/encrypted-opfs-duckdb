using EncryptedOpfs.Server;
using Microsoft.Extensions.Options;

var builder = WebApplication.CreateBuilder(args);

// Per-user AES-256 keys (ParquetKeyEndpoints.cs). Refuses to start without a valid MasterSecret:
// in Development, set it with dotnet user-secrets (see README). Never commit it.
builder.Services.AddParquetKey(builder.Configuration);

// DEMO ONLY sign-in with two fake users (DemoAuth.cs).
builder.Services.AddDemoAuth();

// The synthetic ledger, generated once at startup, and each user's encrypted extract (cached).
builder.Services.AddOptions<LedgerOptions>().Bind(builder.Configuration.GetSection(LedgerOptions.SectionName));
builder.Services.AddSingleton(sp =>
{
    LedgerOptions o = sp.GetRequiredService<IOptions<LedgerOptions>>().Value;
    return LedgerSource.Generate(o.Rows, o.Seed);
});
builder.Services.AddSingleton<LedgerExtracts>();

var app = builder.Build();

LedgerSource ledger = app.Services.GetRequiredService<LedgerSource>();
app.Logger.LogInformation("Synthetic ledger ready: {Rows:N0} rows, {Bytes:N0} bytes of plaintext Parquet (server only).",
    ledger.Summary.Rows, new FileInfo(ledger.PlainPath).Length);

if (app.Environment.IsDevelopment())
    app.UseWebAssemblyDebugging();

app.UseAuthentication();
app.UseAuthorization();

app.MapStaticAssets();

app.MapParquetKey();
app.MapDemoAuth();

// The user's encrypted extract. The browser stores these bytes in OPFS exactly as they arrive.
app.MapGet("/api/ledger.parquet", async (System.Security.Claims.ClaimsPrincipal user, LedgerExtracts extracts) =>
    {
        string? userId = ParquetKeyEndpoints.GetStableUserId(user);
        if (string.IsNullOrEmpty(userId))
            return Results.Forbid();
        EncryptedExtract extract = await extracts.GetAsync(userId);
        return Results.Bytes(extract.Bytes, "application/vnd.apache.parquet");
    })
    .RequireAuthorization()
    .WithNoStore();

// Totals computed in C# while generating the rows, so the client can check its query results.
app.MapGet("/api/ledger/summary", (LedgerSource l) => l.Summary)
    .RequireAuthorization()
    .WithNoStore();

// TESTS ONLY, off by default. The plaintext Parquet file, as a control for the browser tests (same
// queries on plaintext and encrypted files, and the timing baseline), and a changed extract
// (900,000 rows, encrypted with the user's key) for the refresh test.
if (app.Configuration.GetValue<bool>("Testing:Endpoints"))
{
    app.MapGet("/api/testing/ledger-plain.parquet",
            (LedgerSource l) => Results.Bytes(l.ReadPlainBytes(), "application/vnd.apache.parquet"))
        .RequireAuthorization()
        .WithNoStore();

    app.MapGet("/api/testing/ledger-changed.parquet", (System.Security.Claims.ClaimsPrincipal user, LedgerSource l, ParquetKeys keys) =>
        {
            string path = l.NewTempPath("changed");
            try
            {
                l.WriteEncrypted(path, keys.DeriveBase64(ParquetKeyEndpoints.GetStableUserId(user)!), withoutEveryTenthRow: true);
                return Results.Bytes(File.ReadAllBytes(path), "application/vnd.apache.parquet");
            }
            finally
            {
                File.Delete(path);
            }
        })
        .RequireAuthorization()
        .WithNoStore();
}

app.MapFallbackToFile("index.html");

app.Run();

public partial class Program;
