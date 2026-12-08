using System.Net.Http.Headers;
using System.Security.Cryptography;
using DuckDB.NET.Data;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;

namespace EncryptedOpfs.Server.Tests;

/// <summary>
/// The real server in memory, with a small ledger and a MasterSecret generated for this test run only.
/// </summary>
public sealed class TestServer : WebApplicationFactory<Program>
{
    public const int LedgerRows = 5_000;

    /// <summary>Random per test run: no secret is ever committed, not even a test one.</summary>
    public static readonly byte[] MasterSecret = RandomNumberGenerator.GetBytes(32);

    public int KeyVersion { get; init; } = 1;

    /// <summary>Overrides the MasterSecret setting, e.g. with "" to check that startup fails.</summary>
    public string? MasterSecretSetting { get; init; }

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.UseEnvironment("Testing");
        builder.UseSetting("ParquetKey:MasterSecret", MasterSecretSetting ?? Convert.ToBase64String(MasterSecret));
        builder.UseSetting("ParquetKey:Version", KeyVersion.ToString());
        builder.UseSetting("Ledger:Rows", LedgerRows.ToString());
    }

    /// <summary>A client with its own cookie jar, signed in as a demo user (or not signed in).</summary>
    public async Task<HttpClient> ClientAsync(string? user = null)
    {
        HttpClient client = CreateClient(new WebApplicationFactoryClientOptions { HandleCookies = true, AllowAutoRedirect = false });
        if (user is not null)
        {
            HttpResponseMessage signIn = await client.PostAsync($"/api/demo/sign-in/{user}", content: null);
            signIn.EnsureSuccessStatusCode();
        }
        return client;
    }

    public async Task<string> KeyAsync(string user)
    {
        using HttpClient client = await ClientAsync(user);
        return await client.GetStringAsync("/api/parquet-key");
    }

    public async Task<byte[]> ExtractAsync(string user)
    {
        using HttpClient client = await ClientAsync(user);
        return await client.GetByteArrayAsync("/api/ledger.parquet");
    }
}

public static class HeaderExtensions
{
    public static bool IsNoStore(this HttpResponseMessage response) =>
        response.Headers.CacheControl is CacheControlHeaderValue { NoStore: true };
}

/// <summary>Reads Parquet files with DuckDB.NET, each time in a fresh in-memory database.</summary>
public sealed class ParquetFile : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("encrypted-opfs-duckdb-tests-").FullName;

    public string Write(byte[] bytes, string name = "file.parquet")
    {
        string path = Path.Combine(_dir, name);
        File.WriteAllBytes(path, bytes);
        return path;
    }

    /// <summary>Runs <paramref name="sql"/> with {file} replaced by read_parquet(path[, encryption_config]).</summary>
    public static List<object?[]> Query(string path, string sql, string? base64Key = null)
    {
        using DuckDBConnection db = LedgerSource.OpenFreshDatabase();
        string source = $"read_parquet({LedgerSource.Quote(path)})";
        if (base64Key is not null)
        {
            LedgerSource.Execute(db, $"PRAGMA add_parquet_key('k', '{base64Key}')");
            source = $"read_parquet({LedgerSource.Quote(path)}, encryption_config = {{footer_key: 'k'}})";
        }
        using DuckDBCommand command = db.CreateCommand();
        command.CommandText = sql.Replace("{file}", source);
        using DuckDBDataReader reader = command.ExecuteReader();
        var rows = new List<object?[]>();
        while (reader.Read())
        {
            var row = new object?[reader.FieldCount];
            for (int i = 0; i < row.Length; i++) row[i] = reader.IsDBNull(i) ? null : reader.GetValue(i);
            rows.Add(row);
        }
        return rows;
    }

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch (IOException) { }
    }
}
