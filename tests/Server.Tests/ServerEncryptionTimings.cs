using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using DuckDB.NET.Data;

namespace EncryptedOpfs.Server.Tests;

/// <summary>
/// What encryption costs on the server: the same 1,000,000-row copy to Parquet, plain and encrypted,
/// median of 3. Writes tests/browser/.measurements/server-encryption.json for docs/results.md.
/// </summary>
public sealed class ServerEncryptionTimings
{
    private const int Rows = 1_000_000;

    [Fact]
    public void Encrypting_1M_rows_on_the_server_plain_vs_encrypted_median_of_3()
    {
        var generate = Stopwatch.StartNew();
        using LedgerSource ledger = LedgerSource.Generate(Rows, seed: 42);
        double generateMs = generate.Elapsed.TotalMilliseconds;
        string key = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));

        (double Ms, long Bytes) Time(Action<string> write)
        {
            string path = ledger.NewTempPath("timing");
            try
            {
                var watch = Stopwatch.StartNew();
                write(path);
                double ms = watch.Elapsed.TotalMilliseconds;
                return (ms, new FileInfo(path).Length);
            }
            finally
            {
                File.Delete(path);
            }
        }

        // Warm up both paths once, untimed.
        Time(ledger.WritePlain);
        Time(p => ledger.WriteEncrypted(p, key));

        var plain = new List<(double Ms, long Bytes)>();
        var encrypted = new List<(double Ms, long Bytes)>();
        for (int i = 0; i < 3; i++)
        {
            plain.Add(Time(ledger.WritePlain));
            encrypted.Add(Time(p => ledger.WriteEncrypted(p, key)));
        }

        Assert.All(plain, r => Assert.True(r.Bytes > 0));
        Assert.All(encrypted, r => Assert.True(r.Bytes > 0));

        string duckDbVersion;
        using (DuckDBConnection db = LedgerSource.OpenFreshDatabase())
        using (DuckDBCommand command = db.CreateCommand())
        {
            command.CommandText = "SELECT version()";
            duckDbVersion = (string)command.ExecuteScalar()!;
        }

        static double Median(IEnumerable<double> xs) => xs.Order().ElementAt(1);
        var result = new
        {
            rows = Rows,
            duckdb = duckDbVersion,
            duckdbNet = typeof(DuckDBConnection).Assembly.GetName().Version?.ToString(),
            processorCount = Environment.ProcessorCount,
            generateMs,
            plainMs = plain.Select(r => r.Ms).ToArray(),
            encryptedMs = encrypted.Select(r => r.Ms).ToArray(),
            medianPlainMs = Median(plain.Select(r => r.Ms)),
            medianEncryptedMs = Median(encrypted.Select(r => r.Ms)),
            plainBytes = plain[0].Bytes,
            encryptedBytes = encrypted[0].Bytes,
        };

        string dir = Path.Combine(RepoRoot(), "tests", "browser", ".measurements");
        Directory.CreateDirectory(dir);
        File.WriteAllText(Path.Combine(dir, "server-encryption.json"), JsonSerializer.Serialize(result, new JsonSerializerOptions { WriteIndented = true }));
    }

    private static string RepoRoot()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
            if (File.Exists(Path.Combine(dir.FullName, "EncryptedOpfs.slnx")))
                return dir.FullName;
        throw new InvalidOperationException("Repository root not found.");
    }
}
