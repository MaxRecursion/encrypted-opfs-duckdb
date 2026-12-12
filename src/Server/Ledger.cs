// Ledger.cs  (server)
//
// A synthetic general-ledger extract, generated once at startup and written to Parquet by DuckDB
// (DuckDB.NET.Data.Full). Everything here is made up: random accounts, cost centres and amounts
// from a fixed seed. The rows are the same as in the Web Crypto proof of concept (same generator,
// same seed); only the Parquet writer differs, so the file sizes differ.

using System.Buffers.Text;
using System.Globalization;
using DuckDB.NET.Data;

namespace EncryptedOpfs.Server;

public sealed class LedgerOptions
{
    public const string SectionName = "Ledger";

    /// <summary>Number of rows to generate. 1,000,000 by default.</summary>
    public int Rows { get; set; } = 1_000_000;

    /// <summary>Random seed, so the same settings always produce the same rows.</summary>
    public int Seed { get; set; } = 42;
}

/// <summary>Totals computed in C# while generating the rows, so the client can check its query results.</summary>
public sealed record LedgerSummary(
    long Rows,
    string TotalAmount,
    IReadOnlyList<LedgerGroupTotal> ByCurrency,
    IReadOnlyList<LedgerGroupTotal> TopAccounts);

/// <summary>Amounts are strings with two decimals ("1234.50"), so nothing is lost to floating point.</summary>
public sealed record LedgerGroupTotal(string Key, long Entries, string Total);

/// <summary>
/// The plaintext ledger as a Parquet file in a private temporary folder of the server, deleted on shutdown.
/// In a real app this is your database; here it is the source the encrypted extracts are written from.
/// </summary>
public sealed class LedgerSource : IDisposable
{
    /// <summary>The name the footer key is added under, inside a DuckDB instance that lives for one job.</summary>
    private const string KeyName = "k";

    private static readonly string[] Currencies = ["USD", "EUR", "GBP", "INR", "JPY", "CHF"];
    private static readonly int[] CurrencyWeights = [40, 25, 15, 10, 5, 5];
    // Reuse the same identifiers across rows instead of formatting two strings for each entry.
    private static readonly string[] Accounts = Enumerable.Range(1, 2000)
        .Select(id => string.Create(CultureInfo.InvariantCulture, $"ACC-{id:D5}")).ToArray();
    private static readonly string[] CostCenters = Enumerable.Range(100, 40)
        .Select(id => string.Create(CultureInfo.InvariantCulture, $"CC-{id}")).ToArray();

    private readonly string _dir;

    private LedgerSource(string dir, string plainPath, LedgerSummary summary)
    {
        _dir = dir;
        PlainPath = plainPath;
        Summary = summary;
    }

    public string PlainPath { get; }
    public LedgerSummary Summary { get; }

    /// <summary>The plaintext Parquet file for the server-side test control.</summary>
    public byte[] ReadPlainBytes() => File.ReadAllBytes(PlainPath);

    /// <summary>A fresh path in the server's private temporary folder.</summary>
    public string NewTempPath(string prefix) => Path.Combine(_dir, $"{prefix}-{Guid.NewGuid():N}.parquet");

    /// <summary>
    /// Writes the ledger to <paramref name="path"/> with Parquet modular encryption: every column and the
    /// footer (schema, column names, statistics) are encrypted with AES-GCM under the footer key.
    /// </summary>
    /// <param name="withoutEveryTenthRow">Tests only: a changed extract (900,000 of 1,000,000 rows) for the refresh test.</param>
    public void WriteEncrypted(string path, string base64Key, bool withoutEveryTenthRow = false)
    {
        if (base64Key.Length != 44 || !Base64.IsValid(base64Key, out int bytes) || bytes != 32)
            throw new ArgumentException("The key must be base64 of 32 bytes.", nameof(base64Key));

        // A fresh in-memory DuckDB database for each job: PRAGMA add_parquet_key stores the key in the
        // database instance (all its connections share it), so closing the database is what drops it.
        using DuckDBConnection db = OpenFreshDatabase();
        Execute(db, $"PRAGMA add_parquet_key('{KeyName}', '{base64Key}')");
        string where = withoutEveryTenthRow ? " WHERE entry_id % 10 <> 0" : "";
        Execute(db, $"COPY (SELECT * FROM read_parquet({Quote(PlainPath)}){where}) TO {Quote(path)} " +
                    $"(FORMAT parquet, ENCRYPTION_CONFIG {{footer_key: '{KeyName}'}})");
    }

    /// <summary>The same copy without encryption, to time what encryption adds on the server.</summary>
    public void WritePlain(string path)
    {
        using DuckDBConnection db = OpenFreshDatabase();
        Execute(db, $"COPY (SELECT * FROM read_parquet({Quote(PlainPath)})) TO {Quote(path)} (FORMAT parquet)");
    }

    public static LedgerSource Generate(int rows, int seed)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(rows);

        string dir = Directory.CreateTempSubdirectory("encrypted-opfs-duckdb-").FullName;
        try
        {
            return GenerateInDirectory(dir, rows, seed);
        }
        catch
        {
            DeleteDirectory(dir);
            throw;
        }
    }

    private static LedgerSource GenerateInDirectory(string dir, int rows, int seed)
    {
        string plainPath = Path.Combine(dir, "ledger-plain.parquet");

        var random = new Random(seed);
        var start = new DateOnly(2025, 1, 1);
        decimal total = 0;
        var byCurrency = new Dictionary<string, (long Entries, decimal Total)>(StringComparer.Ordinal);
        var byAccount = new Dictionary<string, (long Entries, decimal Total)>(StringComparer.Ordinal);

        using (DuckDBConnection db = OpenFreshDatabase())
        {
            Execute(db, """
                CREATE TABLE ledger (
                    entry_id BIGINT, posting_date DATE, account VARCHAR,
                    cost_center VARCHAR, currency VARCHAR, amount DECIMAL(18,2))
                """);

            using (DuckDBAppender appender = db.CreateAppender("ledger"))
            {
                for (int i = 0; i < rows; i++)
                {
                    DateOnly date = start.AddDays(random.Next(365));

                    // Skewed towards low account numbers so the "top 10 accounts" query has a clear answer.
                    double u = random.NextDouble();
                    string account = Accounts[(int)(u * u * Accounts.Length)];
                    string costCenter = CostCenters[random.Next(CostCenters.Length)];
                    string currency = PickCurrency(random);

                    // Mostly debits, some credits, in cents so the value is exact.
                    long cents = random.Next(100) < 85
                        ? random.NextInt64(1_00, 25_000_00)
                        : -random.NextInt64(1_00, 10_000_00);
                    decimal amount = cents / 100m;

                    appender.CreateRow()
                        .AppendValue((long)i + 1)
                        .AppendValue(date)
                        .AppendValue(account)
                        .AppendValue(costCenter)
                        .AppendValue(currency)
                        .AppendValue(amount)
                        .EndRow();

                    total += amount;
                    Add(byCurrency, currency, amount);
                    Add(byAccount, account, amount);
                }
            }

            Execute(db, $"COPY ledger TO {Quote(plainPath)} (FORMAT parquet)");
        }

        var summary = new LedgerSummary(
            Rows: rows,
            TotalAmount: Format(total),
            ByCurrency: byCurrency
                .OrderBy(kv => kv.Key, StringComparer.Ordinal)
                .Select(kv => new LedgerGroupTotal(kv.Key, kv.Value.Entries, Format(kv.Value.Total)))
                .ToList(),
            TopAccounts: byAccount
                .OrderByDescending(kv => kv.Value.Total)
                .ThenBy(kv => kv.Key, StringComparer.Ordinal)
                .Take(10)
                .Select(kv => new LedgerGroupTotal(kv.Key, kv.Value.Entries, Format(kv.Value.Total)))
                .ToList());

        return new LedgerSource(dir, plainPath, summary);
    }

    public void Dispose() => DeleteDirectory(_dir);

    private static void DeleteDirectory(string dir)
    {
        try { Directory.Delete(dir, recursive: true); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    /// <summary>
    /// ":memory:" opens a new, private in-memory DuckDB database for this connection only
    /// (DuckDB.NET shares one only with ":memory:?cache=shared"), so disposing it drops everything.
    /// </summary>
    public static DuckDBConnection OpenFreshDatabase()
    {
        var db = new DuckDBConnection("Data Source=:memory:");
        db.Open();
        return db;
    }

    public static void Execute(DuckDBConnection db, string sql)
    {
        using DuckDBCommand command = db.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }

    public static string Quote(string value) => $"'{value.Replace("'", "''")}'";

    private static string PickCurrency(Random random)
    {
        int roll = random.Next(100);
        for (int i = 0; i < Currencies.Length; i++)
        {
            if (roll < CurrencyWeights[i]) return Currencies[i];
            roll -= CurrencyWeights[i];
        }
        return Currencies[^1];
    }

    private static void Add(Dictionary<string, (long Entries, decimal Total)> totals, string key, decimal amount)
    {
        totals.TryGetValue(key, out var t);
        totals[key] = (t.Entries + 1, t.Total + amount);
    }

    private static string Format(decimal value) => value.ToString("0.00", CultureInfo.InvariantCulture);
}
