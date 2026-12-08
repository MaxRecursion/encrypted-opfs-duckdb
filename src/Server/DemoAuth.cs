// DemoAuth.cs  (server)
//
// ============================== DEMO ONLY ==============================
// Two hard-coded fake users (alice and bob) and a signed cookie, so the demo can show that
// each user gets their own key and their own encrypted file. This is NOT real authentication:
// there is no password and anyone can pick either user. In a real app, use your identity
// provider (Entra ID, OpenID Connect, Windows authentication). ParquetKeyEndpoints only needs
// a stable user id claim.
// =======================================================================

using System.Security.Claims;
using System.Security.Cryptography;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Options;

namespace EncryptedOpfs.Server;

public static class DemoAuth
{
    public const string Scheme = "DemoCookie";
    public const string CookieName = "demo-user";

    /// <summary>DEMO ONLY: user name -> stable user id (what ParquetKeyEndpoints derives the key from).</summary>
    public static readonly IReadOnlyDictionary<string, string> Users = new Dictionary<string, string>(StringComparer.Ordinal)
    {
        ["alice"] = "demo-user-0001",
        ["bob"] = "demo-user-0002",
    };

    public static IServiceCollection AddDemoAuth(this IServiceCollection services)
    {
        services.AddDataProtection();
        services.AddAuthentication(Scheme)
            .AddScheme<AuthenticationSchemeOptions, DemoAuthHandler>(Scheme, configureOptions: null);
        services.AddAuthorization();
        return services;
    }

    public static IEndpointRouteBuilder MapDemoAuth(this IEndpointRouteBuilder app)
    {
        RouteGroupBuilder demo = app.MapGroup("/api/demo");

        // DEMO ONLY: signs in as one of the two fake users, no password.
        demo.MapPost("/sign-in/{user}", (string user, HttpContext http, IDataProtectionProvider dataProtection) =>
        {
            if (!Users.ContainsKey(user))
                return Results.NotFound();

            http.Response.Cookies.Append(CookieName, Protector(dataProtection).Protect(user), new CookieOptions
            {
                HttpOnly = true,
                SameSite = SameSiteMode.Strict,
                Secure = http.Request.IsHttps,
                Path = "/",
                IsEssential = true,
            });
            return Results.NoContent();
        });

        demo.MapPost("/sign-out", (HttpContext http) =>
        {
            http.Response.Cookies.Delete(CookieName, new CookieOptions { Path = "/" });
            return Results.NoContent();
        });

        demo.MapGet("/me", (ClaimsPrincipal user) =>
            Results.Ok(new DemoUser(user.Identity?.IsAuthenticated == true ? user.Identity.Name : null)))
            .WithNoStore();

        return app;
    }

    internal static IDataProtector Protector(IDataProtectionProvider provider) =>
        provider.CreateProtector("EncryptedOpfs.DemoAuth.v1");
}

public sealed record DemoUser(string? Name);

/// <summary>DEMO ONLY: turns the signed demo cookie into a user with a stable id claim.</summary>
public sealed class DemoAuthHandler(
    IOptionsMonitor<AuthenticationSchemeOptions> options,
    ILoggerFactory logger,
    UrlEncoder encoder,
    IDataProtectionProvider dataProtection)
    : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    protected override Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        if (!Request.Cookies.TryGetValue(DemoAuth.CookieName, out string? value) || string.IsNullOrEmpty(value))
            return Task.FromResult(AuthenticateResult.NoResult());

        string name;
        try
        {
            name = DemoAuth.Protector(dataProtection).Unprotect(value);
        }
        catch (CryptographicException)
        {
            return Task.FromResult(AuthenticateResult.Fail("Invalid demo cookie."));
        }

        if (!DemoAuth.Users.TryGetValue(name, out string? userId))
            return Task.FromResult(AuthenticateResult.Fail("Unknown demo user."));

        var identity = new ClaimsIdentity(
            [new Claim(ClaimTypes.NameIdentifier, userId), new Claim(ClaimTypes.Name, name)],
            Scheme.Name);
        return Task.FromResult(AuthenticateResult.Success(new AuthenticationTicket(new ClaimsPrincipal(identity), Scheme.Name)));
    }
}
