// ParquetKeyEndpoints.cs  (server: ASP.NET Core Minimal API, .NET 10)
//
// Gives each signed-in user the AES-256 key that their Parquet extract is encrypted with.
// The key is derived from one server secret plus the user's id (HKDF), so nothing is stored
// per user: the same user always gets the same key until you bump Version, and nobody can
// work it out without the server secret.
//
// The derivation is the one from CacheKeyEndpoints.cs in the Web Crypto proof of concept
// (github.com/MaxRecursion/encrypted-opfs-webcrypto), with two changes:
//   - the key goes out as base64 text, because DuckDB takes the key as a string in SQL:
//     PRAGMA add_parquet_key('k', '<base64>');
//   - the server uses the same key to encrypt the file (LedgerExtracts.cs).
//
// Program.cs:
//     builder.Services.AddParquetKey(builder.Configuration);
//     ...
//     app.MapParquetKey();
//     app.MapGet("/api/your-parquet-endpoint", ...).RequireAuthorization().WithNoStore();

using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Extensions.Options;

namespace EncryptedOpfs.Server;

public sealed class ParquetKeyOptions
{
    public const string SectionName = "ParquetKey";

    /// <summary>Base64 of at least 32 random bytes. Keep it in your secrets store, never in source control.</summary>
    public string MasterSecret { get; set; } = "";

    /// <summary>
    /// Bump to rotate. Every user gets a new key, the server encrypts a new extract, and every
    /// file already in a browser fails to decrypt and is simply downloaded again.
    /// </summary>
    public int Version { get; set; } = 1;
}

/// <summary>Derives a user's key. Used by the key endpoint and by the server when it encrypts the extract.</summary>
public sealed class ParquetKeys(IOptions<ParquetKeyOptions> options)
{
    public int Version => options.Value.Version;

    /// <summary>The user's 32-byte key as base64: 44 characters, ready for PRAGMA add_parquet_key.</summary>
    public string DeriveBase64(string userId)
    {
        ParquetKeyOptions o = options.Value;
        byte[] secret = Convert.FromBase64String(o.MasterSecret);
        byte[] key = HKDF.DeriveKey(
            HashAlgorithmName.SHA256,
            ikm: secret,
            outputLength: 32,
            salt: null,
            info: Encoding.UTF8.GetBytes($"parquet-modular-encryption|v{o.Version}|{userId}"));
        try
        {
            return Convert.ToBase64String(key);
        }
        finally
        {
            Array.Clear(key);
            Array.Clear(secret);
        }
    }
}

public static class ParquetKeyEndpoints
{
    public static IServiceCollection AddParquetKey(this IServiceCollection services, IConfiguration config)
    {
        services.AddOptions<ParquetKeyOptions>()
            .Bind(config.GetSection(ParquetKeyOptions.SectionName))
            .Validate(o => TryDecodeBase64(o.MasterSecret)?.Length >= 32,
                $"{ParquetKeyOptions.SectionName}:MasterSecret must be base64 of at least 32 bytes.")
            .ValidateOnStart();
        services.AddSingleton<ParquetKeys>();
        return services;
    }

    public static IEndpointRouteBuilder MapParquetKey(this IEndpointRouteBuilder app)
    {
        // The key must never land in the browser's disk cache: WithNoStore().
        app.MapGet("/api/parquet-key", (ClaimsPrincipal user, ParquetKeys keys) =>
        {
            string? userId = GetStableUserId(user);
            if (string.IsNullOrEmpty(userId))
                return Results.Forbid();

            return Results.Text(keys.DeriveBase64(userId), "text/plain");
        })
        .RequireAuthorization()
        .WithNoStore();

        return app;
    }

    /// <summary>
    /// Put this on the key endpoint and on the endpoint that serves the Parquet file. The file is
    /// encrypted, but there is no reason to leave a second copy of it, or the key, in the HTTP cache.
    /// </summary>
    public static TBuilder WithNoStore<TBuilder>(this TBuilder builder) where TBuilder : IEndpointConventionBuilder =>
        builder.AddEndpointFilter(async (context, next) =>
        {
            context.HttpContext.Response.Headers.CacheControl = "no-store";
            return await next(context);
        });

    /// <summary>Use whichever stable id your authentication provides.</summary>
    public static string? GetStableUserId(ClaimsPrincipal user) =>
        user.FindFirstValue("oid")                                                              // Entra ID object id
        ?? user.FindFirstValue("http://schemas.microsoft.com/identity/claims/objectidentifier") // same, when claims are mapped
        ?? user.FindFirstValue(ClaimTypes.NameIdentifier)
        ?? user.Identity?.Name;                                                                 // e.g. DOMAIN\user with Windows auth

    private static byte[]? TryDecodeBase64(string value)
    {
        try { return Convert.FromBase64String(value); }
        catch (FormatException) { return null; }
    }
}
