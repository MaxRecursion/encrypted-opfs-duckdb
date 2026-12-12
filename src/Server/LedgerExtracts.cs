// LedgerExtracts.cs  (server)
//
// Each user's encrypted Parquet extract: the ledger, encrypted by DuckDB under the user's key
// (ParquetKeyEndpoints.cs). The ledger's temporary directory owns the completed files until shutdown.

using System.Collections.Concurrent;
using System.Diagnostics;
using System.Security.Claims;
using Microsoft.Extensions.Options;

namespace EncryptedOpfs.Server;

public static class LedgerEndpoints
{
    public static IServiceCollection AddEncryptedLedger(this IServiceCollection services, IConfiguration config)
    {
        services.AddParquetKey(config);
        services.Configure<LedgerOptions>(config.GetSection(LedgerOptions.SectionName));
        services.AddSingleton(sp =>
        {
            var options = sp.GetRequiredService<IOptions<LedgerOptions>>().Value;
            return LedgerSource.Generate(options.Rows, options.Seed);
        });
        return services.AddSingleton<LedgerExtracts>();
    }

    /// <summary>Attach an app-specific export policy to the returned group to protect both endpoints.</summary>
    public static RouteGroupBuilder MapEncryptedLedger(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("");
        group.MapParquetKey();
        group.MapGet("/api/ledger.parquet", async (ClaimsPrincipal user, LedgerExtracts extracts) =>
        {
            string? userId = ParquetKeyEndpoints.GetStableUserId(user);
            if (string.IsNullOrWhiteSpace(userId))
                return Results.Forbid();

            return Results.File(await extracts.OpenAsync(userId), "application/vnd.apache.parquet");
        })
        .RequireAuthorization()
        .WithNoStore();
        return group;
    }
}

public sealed class LedgerExtracts(LedgerSource ledger, ParquetKeys keys, ILogger<LedgerExtracts> logger)
{
    private readonly ConcurrentDictionary<(string UserId, int Version), Lazy<Task<string>>> _cache = new();

    /// <summary>For callers that need a path. Prefer OpenAsync when streaming a response.</summary>
    public async Task<string> GetPathAsync(string userId)
    {
        using FileStream file = await OpenAsync(userId);
        return file.Name;
    }

    /// <summary>Each caller owns its stream. Concurrent requests share only the encryption job.</summary>
    public async Task<FileStream> OpenAsync(string userId)
    {
        var id = (userId, keys.Version);
        for (int attempt = 0; ; attempt++)
        {
            var job = _cache.GetOrAdd(id, k => new(() => Task.Run(() => Encrypt(k.UserId, k.Version))));
            try
            {
                return File.OpenRead(await job.Value);
            }
            catch (FileNotFoundException) when (attempt == 0 && job.Value.IsCompletedSuccessfully)
            {
                // A temp file was removed. Evict only this job so racing callers share its replacement.
                _cache.TryRemove(KeyValuePair.Create(id, job));
            }
            catch
            {
                _cache.TryRemove(KeyValuePair.Create(id, job));
                throw;
            }
        }
    }

    private string Encrypt(string userId, int version)
    {
        string path = ledger.NewTempPath("extract");
        try
        {
            var watch = Stopwatch.StartNew();
            ledger.WriteEncrypted(path, keys.DeriveBase64(userId));

            // Never log the key. The user id and sizes are enough to follow what happened.
            logger.LogInformation("Encrypted the ledger extract for {UserId} (key v{Version}): {Bytes:N0} bytes in {Ms:N0} ms.",
                userId, version, new FileInfo(path).Length, watch.Elapsed.TotalMilliseconds);
            return path;
        }
        catch
        {
            File.Delete(path);
            throw;
        }
    }
}
