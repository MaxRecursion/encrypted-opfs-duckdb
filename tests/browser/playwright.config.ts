import { defineConfig } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { baseURL, measurementsDir, repoRoot } from './env';

// A fresh MasterSecret for this run only: nothing secret is ever committed.
const masterSecret = process.env.ParquetKey__MasterSecret ?? randomBytes(32).toString('base64');
const publishDir = path.join(repoRoot, 'artifacts', 'server');

export default defineConfig({
    testDir: '.',
    outputDir: path.join(repoRoot, 'test-results'),
    fullyParallel: false,
    workers: 1, // one server, and timings must not compete with other tests
    retries: 0,
    forbidOnly: !!process.env.CI,
    timeout: 120_000,
    expect: { timeout: 30_000 },
    reporter: [
        ['list'],
        ['json', { outputFile: path.join(measurementsDir, 'report.json') }],
        ['html', { open: 'never', outputFolder: path.join(repoRoot, 'playwright-report') }],
    ],
    use: { baseURL, trace: 'retain-on-failure' },
    webServer: {
        // The published app, as it would be deployed: Release build, trimmed, compressed assets.
        command: `dotnet publish src/Server -c Release -o "${publishDir}" --nologo -v q && dotnet "${path.join(publishDir, 'EncryptedOpfs.Server.dll')}" --contentRoot "${publishDir}"`,
        cwd: repoRoot,
        url: `${baseURL}/api/demo/me`,
        timeout: 300_000,
        reuseExistingServer: false,
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
            ASPNETCORE_ENVIRONMENT: 'Production',
            ASPNETCORE_URLS: baseURL,
            ParquetKey__MasterSecret: masterSecret,
            Ledger__Rows: '1000000',
            Testing__Endpoints: 'true', // the plaintext control and a changed extract, for the tests only
            DOTNET_CLI_TELEMETRY_OPTOUT: '1',
            DOTNET_NOLOGO: '1',
        },
    },
});
