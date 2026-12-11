// LedgerExtracts.cs  (server)
//
// Each user's encrypted Parquet extract: the ledger, encrypted by DuckDB under the user's key
// (ParquetKeyEndpoints.cs). The ledger's temporary directory owns the completed files until shutdown.

using System.Collections.Concurrent;
using System.Diagnostics;

namespace EncryptedOpfs.Server;

public sealed class LedgerExtracts(LedgerSource ledger, ParquetKeys keys, ILogger<LedgerExtracts> logger)
{
    private readonly ConcurrentDictionary<(string UserId, int Version), Lazy<Task<string>>> _cache = new();

    /// <summary>Gets the completed file path, sharing the first encryption job across concurrent requests.</summary>
    public async Task<string> GetPathAsync(string userId)
    {
        var id = (userId, keys.Version);
        var job = _cache.GetOrAdd(id, k => new(() => Task.Run(() => Encrypt(k.UserId, k.Version))));
        try
        {
            return await job.Value;
        }
        catch
        {
            _cache.TryRemove(KeyValuePair.Create(id, job)); // let the next request try again
            throw;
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
