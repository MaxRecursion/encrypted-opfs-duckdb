using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using DuckDB.NET.Data;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;

namespace EncryptedOpfs.Server.Tests;

public sealed class ExtractTests(TestServer server) : IClassFixture<TestServer>, IDisposable
{
    private static readonly string[] ColumnNames = ["entry_id", "posting_date", "account", "cost_center", "currency", "amount"];
    private readonly ParquetFile _files = new();

    [Fact]
    public async Task Extract_requires_sign_in()
    {
        using HttpClient client = await server.ClientAsync();

        HttpResponseMessage response = await client.GetAsync("/api/ledger.parquet");

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Host_policy_covers_both_ledger_endpoints_only()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Configuration["ParquetKey:MasterSecret"] = Convert.ToBase64String(TestServer.MasterSecret);
        builder.Services.AddDemoAuth();
        builder.Services.AddAuthorization(options =>
            options.AddPolicy("ReadLedger", policy => policy.RequireUserName("alice")));
        builder.Services.AddEncryptedLedger(builder.Configuration);
        builder.Services.Configure<LedgerOptions>(o => o.Rows = 10_000);

        await using var app = builder.Build();
        app.MapDemoAuth();
        app.MapEncryptedLedger().RequireAuthorization("ReadLedger");
        await app.StartAsync();

        foreach (string user in new[] { "alice", "bob" })
        {
            using var client = app.GetTestClient();
            using var signIn = await client.PostAsync($"/api/demo/sign-in/{user}", null);
            signIn.EnsureSuccessStatusCode();
            client.DefaultRequestHeaders.Add("Cookie", signIn.Headers.GetValues("Set-Cookie").Single().Split(';')[0]);
            var expected = user == "alice" ? HttpStatusCode.OK : HttpStatusCode.Forbidden;
            Assert.Equal(expected, (await client.GetAsync("/api/parquet-key")).StatusCode);
            Assert.Equal(expected, (await client.GetAsync("/api/ledger.parquet")).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/demo/me")).StatusCode);
        }
    }

    [Theory]
    [InlineData("/api/ledger.parquet")]
    [InlineData("/api/ledger/summary")]
    [InlineData("/api/parquet-key")]
    public async Task Endpoint_sends_no_store(string url)
    {
        using HttpClient client = await server.ClientAsync("alice");

        HttpResponseMessage response = await client.GetAsync(url);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.True(response.IsNoStore(), $"Cache-Control was '{response.Headers.CacheControl}'");
    }

    [Fact]
    public async Task Extract_starts_and_ends_with_PARE_and_has_no_readable_text()
    {
        byte[] bytes = await server.ExtractAsync("alice");
        string text = Encoding.Latin1.GetString(bytes);

        Assert.Equal("PARE", text[..4]);
        Assert.Equal("PARE", text[^4..]);
        Assert.DoesNotContain("PAR1", text);
        Assert.DoesNotMatch(@"ACC-\d{5}", text);
        Assert.DoesNotMatch(@"CC-1\d\d", text);
        Assert.All(ColumnNames, c => Assert.DoesNotContain(c, text));

        // Control: the same checks find all of it in the plaintext file, so they would catch a leak.
        string plain = Encoding.Latin1.GetString(server.Services.GetRequiredService<LedgerSource>().ReadPlainBytes());
        Assert.Equal("PAR1", plain[..4]);
        Assert.Matches(@"ACC-\d{5}", plain);
        Assert.All(ColumnNames, c => Assert.Contains(c, plain));
    }

    [Fact]
    public async Task Alices_extract_read_with_alices_key_matches_the_plaintext_and_the_summary()
    {
        string key = await server.KeyAsync("alice");
        string encrypted = _files.Write(await server.ExtractAsync("alice"), "alice.parquet");
        string plain = server.Services.GetRequiredService<LedgerSource>().PlainPath;
        using HttpClient client = await server.ClientAsync("alice");
        LedgerSummary summary = (await client.GetFromJsonAsync<LedgerSummary>("/api/ledger/summary"))!;

        const string totals = "SELECT COUNT(*), CAST(SUM(amount) AS VARCHAR) FROM {file}";
        const string byCurrency = "SELECT currency, COUNT(*), CAST(SUM(amount) AS VARCHAR) FROM {file} GROUP BY currency ORDER BY currency";
        const string top = "SELECT account, COUNT(*), CAST(SUM(amount) AS VARCHAR) FROM {file} GROUP BY account ORDER BY SUM(amount) DESC, account LIMIT 10";
        const string schema = "SELECT column_name, column_type FROM (DESCRIBE SELECT * FROM {file})";
        const string everything = "SELECT * FROM {file} ORDER BY entry_id";

        foreach (string sql in new[] { totals, byCurrency, top, schema, everything })
            Assert.Equal(Rows(ParquetFile.Query(plain, sql)), Rows(ParquetFile.Query(encrypted, sql, key)));

        var t = ParquetFile.Query(encrypted, totals, key)[0];
        Assert.Equal((long)TestServer.LedgerRows, Convert.ToInt64(t[0], CultureInfo.InvariantCulture));
        Assert.Equal(summary.TotalAmount, t[1]);
        Assert.Equal(summary.ByCurrency.Select(g => $"{g.Key}|{g.Entries}|{g.Total}"), Rows(ParquetFile.Query(encrypted, byCurrency, key)));
        Assert.Equal(summary.TopAccounts.Select(g => $"{g.Key}|{g.Entries}|{g.Total}"), Rows(ParquetFile.Query(encrypted, top, key)));
        Assert.Equal(
            ["entry_id|BIGINT", "posting_date|DATE", "account|VARCHAR", "cost_center|VARCHAR", "currency|VARCHAR", "amount|DECIMAL(18,2)"],
            Rows(ParquetFile.Query(encrypted, schema, key)));
    }

    [Fact]
    public async Task Alices_extract_cannot_be_read_with_bobs_key()
    {
        string bobsKey = await server.KeyAsync("bob");
        string alices = _files.Write(await server.ExtractAsync("alice"), "alice.parquet");

        var e = Assert.ThrowsAny<DuckDBException>(() => ParquetFile.Query(alices, "SELECT COUNT(*) FROM {file}", bobsKey));

        Assert.Contains("Computed AES tag differs from read AES tag", e.Message);
    }

    [Fact]
    public async Task Extract_cannot_be_read_without_a_key()
    {
        string alices = _files.Write(await server.ExtractAsync("alice"), "alice.parquet");

        var e = Assert.ThrowsAny<DuckDBException>(() => ParquetFile.Query(alices, "SELECT COUNT(*) FROM {file}"));

        Assert.Contains("is encrypted, but 'encryption_config' was not set", e.Message);
    }

    [Fact]
    public async Task Concurrent_requests_stream_the_same_cached_file()
    {
        await using var fresh = new TestServer();
        using var alice = await fresh.ClientAsync("alice");
        const string url = "/api/ledger.parquet";
        byte[][] responses = await Task.WhenAll(alice.GetByteArrayAsync(url), alice.GetByteArrayAsync(url));
        Assert.Equal(responses[0], responses[1]); // Encrypting twice would produce different nonces.
        Assert.NotEqual(responses[0], await fresh.ExtractAsync("bob"));

        string path = await fresh.Services.GetRequiredService<LedgerExtracts>().GetPathAsync(DemoAuth.Users["alice"]);
        Assert.Equal(responses[0], await File.ReadAllBytesAsync(path));
    }

    [Fact]
    public async Task Concurrent_requests_rebuild_a_missing_extract()
    {
        await using var fresh = new TestServer();
        using var alice = await fresh.ClientAsync("alice");
        var extracts = fresh.Services.GetRequiredService<LedgerExtracts>();
        string original = await extracts.GetPathAsync(DemoAuth.Users["alice"]);
        File.Delete(original);

        const string url = "/api/ledger.parquet";
        byte[][] responses = await Task.WhenAll(alice.GetByteArrayAsync(url), alice.GetByteArrayAsync(url));
        string replacement = await extracts.GetPathAsync(DemoAuth.Users["alice"]);
        Assert.NotEqual(original, replacement);
        Assert.Equal(responses[0], responses[1]);
        Assert.Equal(responses[0], await File.ReadAllBytesAsync(replacement));
        string key = await fresh.KeyAsync("alice");
        var count = ParquetFile.Query(replacement, "SELECT COUNT(*) FROM {file}", key)[0][0];
        Assert.Equal((long)TestServer.LedgerRows, count);
    }

    [Fact]
    public async Task Version_bump_gives_a_new_extract_that_the_old_key_cannot_read()
    {
        await using var rotated = new TestServer { KeyVersion = 2 };
        string oldKey = await server.KeyAsync("alice");
        string newKey = await rotated.KeyAsync("alice");
        string file = _files.Write(await rotated.ExtractAsync("alice"), "rotated.parquet");

        Assert.Equal((long)TestServer.LedgerRows, Convert.ToInt64(ParquetFile.Query(file, "SELECT COUNT(*) FROM {file}", newKey)[0][0], CultureInfo.InvariantCulture));
        var e = Assert.ThrowsAny<DuckDBException>(() => ParquetFile.Query(file, "SELECT COUNT(*) FROM {file}", oldKey));
        Assert.Contains("Computed AES tag differs from read AES tag", e.Message);
    }

    [Fact]
    public async Task The_key_is_gone_with_the_encryption_jobs_database()
    {
        // The server adds the key in a fresh in-memory database per job. A new database knows no keys.
        string file = _files.Write(await server.ExtractAsync("alice"), "alice.parquet");
        using DuckDBConnection db = LedgerSource.OpenFreshDatabase();
        using DuckDBCommand command = db.CreateCommand();
        command.CommandText = $"SELECT COUNT(*) FROM read_parquet({LedgerSource.Quote(file)}, encryption_config = {{footer_key: 'k'}})";

        var e = Assert.ThrowsAny<DuckDBException>(() => command.ExecuteScalar());

        Assert.Contains("k", e.Message);
        Assert.DoesNotContain("AES tag", e.Message);
    }

    [Fact]
    public void A_key_that_is_not_base64_of_32_bytes_never_reaches_the_SQL()
    {
        LedgerSource ledger = server.Services.GetRequiredService<LedgerSource>();
        string path = ledger.NewTempPath("never-written");

        foreach (string bad in new[] { "", "abc", "x');DROP TABLE t;--", new string('A', 43) + "='", new string('A', 43) + "=\n", Convert.ToBase64String(new byte[16]) })
            Assert.Throws<ArgumentException>(() => ledger.WriteEncrypted(path, bad));
        Assert.False(File.Exists(path));
    }

    [Fact]
    public void Parquet_is_built_into_the_servers_DuckDB_so_nothing_is_downloaded()
    {
        using DuckDBConnection db = LedgerSource.OpenFreshDatabase();
        using DuckDBCommand command = db.CreateCommand();
        command.CommandText = "SELECT install_mode FROM duckdb_extensions() WHERE extension_name = 'parquet'";

        Assert.Equal("STATICALLY_LINKED", command.ExecuteScalar());
    }

    [Theory]
    [InlineData("/api/testing/ledger-plain.parquet")]
    [InlineData("/api/testing/ledger-changed.parquet")]
    public async Task Test_endpoints_are_off_by_default(string url)
    {
        using HttpClient client = await server.ClientAsync("alice");

        HttpResponseMessage response = await client.GetAsync(url);

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }

    private static List<string> Rows(List<object?[]> rows) =>
        rows.Select(r => string.Join('|', r.Select(v => Convert.ToString(v, CultureInfo.InvariantCulture)))).ToList();

    public void Dispose() => _files.Dispose();
}
