using System.Security.Claims;
using EncryptedOpfs.Server;
using Microsoft.Extensions.Options;

var builder = WebApplication.CreateBuilder(args);

// The sample ledger, per-user keys and encrypted extracts. Set the master secret with user-secrets.
builder.Services.AddEncryptedLedger(builder.Configuration);

// DEMO ONLY sign-in with two fake users (DemoAuth.cs).
builder.Services.AddDemoAuth();

var app = builder.Build();

// Validate the secret before generating the million-row fixture and its temporary files.
_ = app.Services.GetRequiredService<IOptions<ParquetKeyOptions>>().Value;
LedgerSource ledger = app.Services.GetRequiredService<LedgerSource>();
app.Logger.LogInformation("Synthetic ledger ready: {Rows:N0} rows, {Bytes:N0} bytes of plaintext Parquet (server only).",
    ledger.Summary.Rows, new FileInfo(ledger.PlainPath).Length);

if (app.Environment.IsDevelopment())
    app.UseWebAssemblyDebugging();

app.UseAuthentication();
app.UseAuthorization();

app.MapStaticAssets();

app.MapEncryptedLedger();
app.MapDemoAuth();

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
            (LedgerSource l) => Results.File(File.OpenRead(l.PlainPath), "application/vnd.apache.parquet"))
        .RequireAuthorization()
        .WithNoStore();

    app.MapGet("/api/testing/ledger-changed.parquet", (ClaimsPrincipal user, LedgerSource l, ParquetKeys keys) =>
        {
            string? userId = ParquetKeyEndpoints.GetStableUserId(user);
            if (string.IsNullOrWhiteSpace(userId))
                return Results.Forbid();

            string path = l.NewTempPath("changed");
            try
            {
                l.WriteEncrypted(path, keys.DeriveBase64(userId), withoutEveryTenthRow: true);
                var file = File.Open(path, new FileStreamOptions
                {
                    Mode = FileMode.Open, Access = FileAccess.Read, Options = FileOptions.DeleteOnClose
                });
                return Results.File(file, "application/vnd.apache.parquet");
            }
            catch
            {
                File.Delete(path);
                throw;
            }
        })
        .RequireAuthorization()
        .WithNoStore();
}

app.MapFallbackToFile("index.html");

app.Run();

public partial class Program;
