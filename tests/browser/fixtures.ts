// Test fixtures: each test gets a real browser profile on disk (launchPersistentContext), so a test
// can close the browser, start it again on the same profile ("a new session") and look at the files
// the browser left behind.

import { test as base, chromium, expect, type BrowserContext, type Page } from '@playwright/test';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { baseURL, channel, headless, measurementsDir } from './env';

export { expect };

/** Raw OPFS access for tests. Installed in every page as window.__opfs. */
const opfsHelpers = `
window.__opfs = {
    async read(name) {
        try {
            const root = await navigator.storage.getDirectory();
            return new Uint8Array(await (await (await root.getFileHandle(name)).getFile()).arrayBuffer());
        } catch (e) { if (e.name === 'NotFoundError') return null; throw e; }
    },
    async write(name, bytes) {
        const root = await navigator.storage.getDirectory();
        const w = await (await root.getFileHandle(name, { create: true })).createWritable();
        await w.write(bytes);
        await w.close();
    },
    async exists(name) {
        try { await (await navigator.storage.getDirectory()).getFileHandle(name); return true; }
        catch (e) { if (e.name === 'NotFoundError') return false; throw e; }
    },
    async remove(name) {
        try { await (await navigator.storage.getDirectory()).removeEntry(name); }
        catch (e) { if (e.name !== 'NotFoundError') throw e; }
    },
};
`;

export class Profile {
    context: BrowserContext | null = null;
    page: Page | null = null;
    readonly errors: string[] = [];
    /** Every console message of every page, to check that nothing logs the key. */
    readonly console: string[] = [];
    /** Every URL the browser requested, to check that nothing comes from another origin. */
    readonly requests: string[] = [];

    constructor(readonly dir: string, readonly options: { deviceScaleFactor?: number; viewport?: { width: number; height: number } } = {}) { }

    /** Starts the browser on this profile and opens the app. */
    async open(): Promise<Page> {
        this.context = await chromium.launchPersistentContext(this.dir, {
            channel,
            headless,
            baseURL,
            viewport: this.options.viewport ?? { width: 1280, height: 900 },
            deviceScaleFactor: this.options.deviceScaleFactor ?? 1,
        });
        await this.context.addInitScript(opfsHelpers);
        this.context.on('request', r => this.requests.push(r.url()));
        const page = this.context.pages()[0] ?? await this.context.newPage();
        page.on('console', m => {
            this.console.push(`${m.type()}: ${m.text()}`);
            if (m.type() === 'error') this.errors.push(`console: ${m.text()}`);
        });
        page.on('pageerror', e => this.errors.push(`pageerror: ${e.message}`));
        await page.goto('/');
        await expect(page.getByTestId('env')).toContainText('DuckDB-WASM on demand', { timeout: 60_000 });
        this.page = page;
        return page;
    }

    /** Closes the browser, which flushes everything it keeps to the profile on disk. */
    async close(): Promise<void> {
        await this.context?.close();
        this.context = null;
        this.page = null;
    }
}

export const test = base.extend<{ profile: Profile }>({
    profile: async ({ }, use, testInfo) => {
        const profile = new Profile(testInfo.outputPath('profile'));
        await use(profile);
        await profile.close();
    },
});

/** DEMO ONLY sign-in, through the context's request API so the cookie lands in the browser. */
export async function signIn(page: Page, user: 'alice' | 'bob'): Promise<void> {
    const response = await page.request.post(`/api/demo/sign-in/${user}`);
    expect(response.status()).toBe(204);
}

/** The signed-in user's key, as the server sends it (base64 text). */
export async function fetchKey(page: Page): Promise<string> {
    const response = await page.request.get('/api/parquet-key');
    expect(response.ok()).toBeTruthy();
    return response.text();
}

export interface LedgerSummary {
    rows: number;
    totalAmount: string;
    byCurrency: { key: string; entries: number; total: string }[];
    topAccounts: { key: string; entries: number; total: string }[];
}

export async function ledgerSummary(page: Page): Promise<LedgerSummary> {
    const response = await page.request.get('/api/ledger/summary');
    expect(response.ok()).toBeTruthy();
    return response.json();
}

/** Browser name and version as the page reports it, e.g. "Chromium 159.0.8154.6". */
export async function browserInfo(page: Page): Promise<{ name: string; version: string; userAgent: string }> {
    return page.evaluate(async () => {
        const uaData = (navigator as any).userAgentData;
        const brands: { brand: string; version: string }[] =
            uaData ? (await uaData.getHighEntropyValues(['fullVersionList'])).fullVersionList : [];
        const pick = brands.find(b => /Edge/.test(b.brand)) ?? brands.find(b => /Chrom/.test(b.brand));
        return { name: pick?.brand ?? 'unknown', version: pick?.version ?? 'unknown', userAgent: navigator.userAgent };
    });
}

export async function saveMeasurement(name: string, data: unknown): Promise<void> {
    await mkdir(measurementsDir, { recursive: true });
    await writeFile(path.join(measurementsDir, `${name}.json`), JSON.stringify(data, null, 2));
}

/** Searches every file under `dir` for the patterns. Returns the matches by relative path. */
export async function scanForPlaintext(dir: string, patterns: Record<string, RegExp>): Promise<{ files: number; bytes: number; hits: { file: string; pattern: string }[] }> {
    const result = { files: 0, bytes: 0, hits: [] as { file: string; pattern: string }[] };
    async function walk(current: string): Promise<void> {
        for (const entry of await readdir(current, { withFileTypes: true })) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) { await walk(full); continue; }
            if (!entry.isFile()) continue;
            const { size } = await stat(full);
            const text = (await readFile(full)).toString('latin1');
            result.files++;
            result.bytes += size;
            // Store only the label. A match or its regular expression may contain a key.
            for (const [label, pattern] of Object.entries(patterns)) {
                if (pattern.test(text)) result.hits.push({ file: path.relative(dir, full), pattern: label });
            }
        }
    }
    await walk(dir);
    return result;
}

declare global {
    interface Window {
        __opfs: {
            read(name: string): Promise<Uint8Array | null>;
            write(name: string, bytes: Uint8Array): Promise<void>;
            exists(name: string): Promise<boolean>;
            remove(name: string): Promise<void>;
        };
    }
}
