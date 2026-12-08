// Settings shared by playwright.config.ts and the tests.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const measurementsDir = path.join(repoRoot, 'tests', 'browser', '.measurements');
export const screenshotsDir = path.join(repoRoot, 'docs', 'screenshots');

export const port = Number(process.env.PORT ?? 5198);
export const baseURL = `http://127.0.0.1:${port}`;

/** Microsoft Edge when it is installed (as on GitHub's ubuntu-latest runners), otherwise Playwright's Chromium. */
const edgePaths: Record<string, string[]> = {
    darwin: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
    linux: ['/opt/microsoft/msedge/msedge', '/usr/bin/microsoft-edge-stable', '/usr/bin/microsoft-edge'],
    win32: [
        `${process.env['PROGRAMFILES(X86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
        `${process.env.PROGRAMFILES}\\Microsoft\\Edge\\Application\\msedge.exe`,
    ],
};
const edgeInstalled = (edgePaths[process.platform] ?? []).some(p => existsSync(p));
export const channel = process.env.BROWSER_CHANNEL ?? (edgeInstalled ? 'msedge' : 'chromium');
export const headless = process.env.HEADED !== '1';

/** Set UPDATE_DOCS=1 to refresh docs/screenshots from the end-to-end run. */
export const updateDocs = process.env.UPDATE_DOCS === '1';
