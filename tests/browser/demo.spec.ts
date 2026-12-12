// End to end through the demo page, as a user would click it. Run with UPDATE_DOCS=1 to refresh
// the screenshots in docs/screenshots.

import type { Locator, Page } from '@playwright/test';
import path from 'node:path';
import { screenshotsDir, updateDocs } from './env';
import { browserInfo, expect, ledgerSummary, Profile, saveMeasurement, test } from './fixtures';

const AES_TAG = 'Computed AES tag differs from read AES tag';

/** Screenshot of the page area from the top of `from` to the bottom of `to`. */
async function shot(page: Page, name: string, from: Locator, to: Locator = from): Promise<void> {
    if (!updateDocs) return;
    const a = (await from.boundingBox())!;
    const b = (await to.boundingBox())!;
    const scrollY = await page.evaluate(() => window.scrollY);
    const pad = 12;
    await page.screenshot({
        path: path.join(screenshotsDir, name),
        fullPage: true,
        clip: { x: a.x - pad, y: a.y + scrollY - pad, width: a.width + 2 * pad, height: b.y + b.height - a.y + 2 * pad },
    });
}

async function load(page: Page, expected: 'File in OPFS' | 'Downloaded'): Promise<string> {
    await page.getByTestId('load-button').click();
    await expect(page.getByTestId('load-status')).toHaveText(expected);
    await expect(page.getByTestId('load-check')).toContainText("matches the server's totals");
    return (await page.getByTestId('load-total-ms').textContent())!;
}

async function key(page: Page): Promise<string> {
    const response = await page.request.get('/api/parquet-key');
    expect(response.ok()).toBeTruthy();
    return response.text();
}

test('the demo page end to end: download, reopen, both query modes, disk, tamper, refresh, switch user, sign out, nothing from another origin', async ({ }, testInfo) => {
    test.setTimeout(5 * 60_000);
    const profile = new Profile(testInfo.outputPath('profile'), { deviceScaleFactor: updateDocs ? 2 : 1 });
    try {
        const page = await profile.open();
        const timings: Record<string, string> = {};

        // Sign in (demo only) and load: a fresh profile downloads the file.
        await expect(page.getByTestId('section-signin')).toContainText('DEMO ONLY');
        await page.getByTestId('signin-alice').click();
        await expect(page.getByTestId('signed-in-as')).toHaveText('alice');
        const alicesKey = await key(page);
        const summary = await ledgerSummary(page);
        expect(profile.requests.filter(url => new URL(url).pathname.startsWith('/lib/duckdb/'))).toEqual([]);
        timings.firstLoad = await load(page, 'Downloaded');
        await expect(page.getByTestId('env')).toContainText('DuckDB-WASM v1.');
        await expect(page.getByTestId('miss-reason')).toContainText('No file in OPFS yet.');

        // A new app session (reload: DuckDB and the key are gone, the cookie isn't) opens the file in OPFS.
        await page.reload();
        await expect(page.getByTestId('env')).toContainText('DuckDB-WASM on demand');
        await expect(page.getByTestId('signed-in-as')).toHaveText('alice');
        timings.reopen = await load(page, 'File in OPFS');

        // Both query modes, side by side.
        await page.getByTestId('run-inplace').click();
        await expect(page.getByTestId('inplace-timings')).toBeVisible();
        await expect(page.getByTestId('currency-table').locator('tbody tr')).toHaveCount(6);
        await expect(page.getByTestId('accounts-table').locator('tbody tr')).toHaveCount(10);
        await expect(page.getByTestId('accounts-table').locator('tbody tr').first().locator('td').first()).toHaveText(summary.topAccounts[0].key);
        await page.getByTestId('load-memory').click();
        await expect(page.getByTestId('memory-load')).toBeVisible();
        await page.getByTestId('run-memory').click();
        await expect(page.getByTestId('memory-timings')).toBeVisible();
        await expect(page.getByTestId('modes-match')).toHaveText('Both modes returned the same results.');
        for (const id of ['inplace-aggregate-ms', 'inplace-one-ms', 'inplace-all-ms', 'memory-load-ms', 'memory-mb', 'memory-aggregate-ms', 'memory-one-ms', 'memory-all-ms'])
            timings[id] = (await page.getByTestId(id).textContent())!;
        await shot(page, '01-query-modes.png', page.getByTestId('header'), page.getByTestId('section-query'));

        // What's on disk: the downloaded bytes as they arrived, encrypted, with an encrypted footer.
        await page.getByTestId('disk-button').click();
        await expect(page.getByTestId('disk-magic')).toHaveText('PARE / PARE');
        await expect(page.getByTestId('disk-par1')).toHaveText('No');
        await expect(page.getByTestId('disk-text')).toHaveText('None');
        await expect(page.getByTestId('disk-columns')).toHaveText('None');
        await expect(page.getByTestId('disk-same')).toContainText('Yes');
        await expect(page.getByTestId('disk-nokey')).toContainText("is encrypted, but 'encryption_config' was not set");
        await shot(page, '02-whats-on-disk.png', page.getByTestId('section-disk'));

        // Tamper: one flipped bit breaks only the column it lands in.
        await page.getByTestId('tamper-button').click();
        await expect(page.getByTestId('tamper-status')).toContainText('Flipped one bit');
        for (const id of ['load-check', 'currency-table', 'memory-load', 'disk-table'])
            await expect(page.getByTestId(id)).toHaveCount(0);
        const rows = page.getByTestId('tamper-table').locator('tbody tr');
        await expect(rows).toHaveCount(6);
        const cells = await rows.locator('td:nth-child(2)').allTextContents();
        expect(cells.filter(c => c.includes(AES_TAG)).length).toBeGreaterThan(0);
        expect(cells.filter(c => c === 'Reads').length).toBeGreaterThan(0);
        await shot(page, '03-tamper.png', page.getByTestId('section-tamper'));

        // Refresh: the registered file is locked; dropFile, overwrite, register again.
        await page.getByTestId('refresh-button').click();
        await expect(page.getByTestId('refresh-lock')).toContainText('NoModificationAllowedError');
        await expect(page.getByTestId('load-check')).toContainText("matches the server's totals");
        await expect(page.getByTestId('tamper-table')).toHaveCount(0);
        const columns = await page.evaluate(async () => (await import('/js/demoTools.js')).checkColumns('ledger'));
        expect(columns.every(c => c.ok)).toBe(true);
        timings.refresh = (await page.getByTestId('refresh-total-ms').textContent())!;

        // Switching user: bob's key can't read alice's file, so bob gets his own.
        await page.getByTestId('signout').click();
        await expect(page.getByTestId('env')).toContainText('terminated');
        await page.getByTestId('signin-bob').click();
        await expect(page.getByTestId('signed-in-as')).toHaveText('bob');
        const bobsKey = await key(page);
        timings.switchUser = await load(page, 'Downloaded');
        await expect(page.getByTestId('miss-reason')).toContainText(AES_TAG);
        timings.switchUserReopen = await load(page, 'File in OPFS');

        // Blazor replaces the page component on navigation, but the JS module still owns the worker.
        await page.evaluate(() => (window as any).Blazor.navigateTo('/not-found'));
        await page.getByRole('link', { name: 'Go back to it.' }).click();
        await expect(page.getByTestId('signed-in-as')).toHaveText('bob');
        expect(await page.evaluate(async () => (await import('/js/duckdbOpfs.js')).getDb() !== null)).toBe(true);

        // Sign out terminates DuckDB: no instance, no key, and the server won't hand out a key.
        await page.getByTestId('signout').click();
        await expect(page.getByTestId('signin-alice')).toBeVisible();
        await expect(page.getByTestId('env')).toContainText('terminated');
        expect(await page.evaluate(async () => (await import('/js/duckdbOpfs.js')).getDb())).toBeNull();
        expect(await page.request.get('/api/parquet-key').then(r => r.status())).toBe(401);
        expect(await page.evaluate(() => window.__opfs.exists('ledger.parquet'))).toBe(true); // still there, encrypted

        // Neither key ever reached the console, although DuckDB printed the failed queries.
        const consoleText = profile.console.join('\n');
        expect(consoleText).toContain(AES_TAG);
        expect(consoleText).not.toContain(alicesKey);
        expect(consoleText).not.toContain(bobsKey);

        // Self-hosted: every request went to the app's own origin, the parquet extension included.
        const origin = new URL(page.url()).origin;
        expect(profile.requests.filter(u => !u.startsWith(`${origin}/`))).toEqual([]);
        expect(profile.requests).toContain(`${origin}/lib/duckdb/extensions/v1.5.4/wasm_eh/parquet.duckdb_extension.wasm`);

        await saveMeasurement('demo', { browser: await browserInfo(page), timings });
        expect(profile.errors).toEqual([]);
    } finally {
        await profile.close();
    }
});

test('sign-out interrupts a stalled refresh and the next session reopens the previous file', async ({ profile }) => {
    const page = await profile.open();
    await page.getByTestId('signin-alice').click();
    await load(page, 'Downloaded');

    const stalled = '**/api/ledger.parquet';
    await page.route(stalled, () => { /* Keep this request open until sign-out cancels it. */ });
    const request = page.waitForRequest(stalled);
    await page.getByTestId('refresh-button').click();
    await request;
    await page.getByTestId('signout').click({ timeout: 5000 });
    await expect(page.getByTestId('env')).toContainText('terminated', { timeout: 5000 });
    await expect(page.getByTestId('load-check')).toHaveCount(0);
    await expect(page.getByTestId('error')).toHaveCount(0);
    expect((await page.request.get('/api/parquet-key')).status()).toBe(401);
    await page.unroute(stalled);

    await page.getByTestId('signin-alice').click();
    await load(page, 'File in OPFS');
    expect(profile.errors).toEqual([]);
});
