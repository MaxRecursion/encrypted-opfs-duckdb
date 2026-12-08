// LedgerExtracts.cs  (server)
//
// Each user's encrypted Parquet extract: the ledger, encrypted by DuckDB under the user's key
// (ParquetKeyEndpoints.cs). Encrypted once per user and key version, then served from memory.

using System.Collections.Concurrent;
using System.Diagnostics;

namespace EncryptedOpfs.Server;

public sealed record EncryptedExtract(byte[] Bytes, double EncryptMs);

public sealed class LedgerExtracts(LedgerSource ledger, ParquetKeys keys, ILogger<LedgerExtracts> logger)
{
    private readonly ConcurrentDictionary<(string UserId, int Version), Lazy<Task<EncryptedExtract>>> _cache = new();

    /// <summary>The user's encrypted extract for the current key version, encrypted on first use.</summary>
    public async Task<EncryptedExtract> GetAsync(string userId)
    {
        var id = (userId, keys.Version);
        Lazy<Task<EncryptedExtract>> job = _cache.GetOrAdd(id, k => new(() => Task.Run(() => Encrypt(k.UserId, k.Version))));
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

    private EncryptedExtract Encrypt(string userId, int version)
    {
        string path = ledger.NewTempPath("extract");
        try
        {
            var watch = Stopwatch.StartNew();
            ledger.WriteEncrypted(path, keys.DeriveBase64(userId));
            byte[] bytes = File.ReadAllBytes(path);
            double ms = watch.Elapsed.TotalMilliseconds;

            // Never log the key. The user id and sizes are enough to follow what happened.
            logger.LogInformation("Encrypted the ledger extract for {UserId} (key v{Version}): {Bytes:N0} bytes in {Ms:N0} ms.",
                userId, version, bytes.LongLength, ms);
            return new EncryptedExtract(bytes, ms);
        }
        finally
        {
            File.Delete(path);
        }
    }
}
