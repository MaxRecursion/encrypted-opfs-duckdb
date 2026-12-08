// Looks at the browser profile on disk after the browser has closed: is there plaintext, or the key,
// anywhere? Every negative check has a positive control next to it that proves the scan would find it.

import { expect, fetchKey, Profile, saveMeasurement, scanForPlaintext, signIn, test } from './fixtures';

const PLAINTEXT = [/ACC-\d{5}/, /posting_date/, /cost_center/];

async function scan(profile: Profile, patterns: RegExp[]) {
    await profile.close(); // flush everything to disk first
    return scanForPlaintext(profile.dir, patterns);
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

test.describe('the browser profile on disk', () => {
    test('holds no plaintext and no key after a load, both query modes and a reload through the demo page', async ({ profile }) => {
        let page = await profile.open();
        await page.getByTestId('signin-alice').click();
        await expect(page.getByTestId('signed-in-as')).toHaveText('alice');
        const key = await fetchKey(page);
        await page.getByTestId('load-button').click();
        await expect(page.getByTestId('load-status')).toHaveText('Downloaded');
        await page.getByTestId('run-inplace').click();
        await expect(page.getByTestId('accounts-table')).toContainText('ACC-');
        await page.getByTestId('load-memory').click();
        await page.getByTestId('run-memory').click();
        await expect(page.getByTestId('modes-match')).toBeVisible();
        await page.reload();
        await page.getByTestId('load-button').click();
        await expect(page.getByTestId('load-status')).toHaveText('File in OPFS');
        expect(profile.errors).toEqual([]);

        const result = await scan(profile, [...PLAINTEXT, new RegExp(escape(key))]);
        await saveMeasurement('disk-scan-app', { files: result.files, bytes: result.bytes, hits: result.hits });
        expect(result.files).toBeGreaterThan(0);
        expect(result.hits).toEqual([]);
    });

    test('control: the plaintext Parquet file and the key, written to OPFS, are both found by the scan', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');
        const key = await fetchKey(page);
        await page.evaluate(async (key) => {
            const bytes = new Uint8Array(await (await fetch('/api/testing/ledger-plain.parquet')).arrayBuffer());
            await window.__opfs.write('plaintext.parquet', bytes);
            await window.__opfs.write('key.txt', new TextEncoder().encode(key));
        }, key);

        const keyPattern = new RegExp(escape(key));
        const result = await scan(profile, [...PLAINTEXT, keyPattern]);
        await saveMeasurement('disk-scan-control', { files: result.files, bytes: result.bytes, hits: result.hits });
        expect(result.hits.map(h => h.pattern)).toEqual(expect.arrayContaining([...PLAINTEXT, keyPattern].map(p => p.source)));
    });
});
