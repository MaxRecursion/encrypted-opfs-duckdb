// Writes docs/results.md from the measurements of the last test run.
//
//   dotnet test tests/Server.Tests -c Release --logger "trx;LogFileName=server-tests.trx" --results-directory tests/browser/.measurements
//   UPDATE_DOCS=1 npm run test:browser
//   npm run results
//
// Only numbers measured by those runs go in, with the machine, OS, browser and versions next to them.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'tests', 'browser', '.measurements');
const read = (name, since = 0) => {
    const file = path.join(dir, `${name}.json`);
    if (!existsSync(file)) throw new Error(`Missing ${path.relative(root, file)}. Run the server and browser tests first.`);
    if (statSync(file).mtimeMs < since)
        throw new Error(`${name}.json predates the latest browser run. Run the full browser suite before generating results.`);
    return JSON.parse(readFileSync(file, 'utf8'));
};
const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8' }).trim(); } catch { return ''; } };

const report = read('report');
if (report.errors.length || report.stats.unexpected || report.stats.skipped || !report.stats.expected)
    throw new Error('Run the complete browser suite successfully before publishing measurements.');
const started = Date.parse(report.stats.startTime);
const perf = read('perf', started);
const glue = read('glue', started);
const demo = read('demo', started);
const tamper = read('tamper', started);
const diskApp = read('disk-scan-app', started);
const diskControl = read('disk-scan-control', started);
const server = read('server-encryption');
const duckdbPkg = JSON.parse(readFileSync(path.join(root, 'node_modules', '@duckdb', 'duckdb-wasm', 'package.json'), 'utf8'));
const playwrightPkg = JSON.parse(readFileSync(path.join(root, 'node_modules', '@playwright', 'test', 'package.json'), 'utf8'));

// ---- Machine and OS -------------------------------------------------------------------------
let machine, osName;
if (process.platform === 'darwin') {
    const hw = run('system_profiler', ['SPHardwareDataType']);
    const field = name => hw.match(new RegExp(`${name}: (.+)`))?.[1]?.trim();
    const cores = field('Total Number of Cores')?.replace(/^(\d+) \((\d+) Performance and (\d+) Efficiency\)$/, '$1 cores ($2 performance, $3 efficiency)') ?? '';
    machine = `${field('Model Name')} (${field('Model Identifier')}), ${field('Chip')}, ${cores}, ${field('Memory')} RAM`;
    osName = `macOS ${run('sw_vers', ['-productVersion'])} (${run('sw_vers', ['-buildVersion'])}), ${os.arch()}`;
} else {
    const cpu = os.cpus()[0]?.model ?? 'unknown CPU';
    machine = `${cpu}, ${os.cpus().length} cores, ${(os.totalmem() / 2 ** 30).toFixed(0)} GB RAM`;
    const release = existsSync('/etc/os-release') ? readFileSync('/etc/os-release', 'utf8').match(/PRETTY_NAME="(.+)"/)?.[1] : null;
    osName = `${release ?? `${os.type()} ${os.release()}`}, ${os.arch()}`;
}
const dotnetSdk = run('dotnet', ['--version']);
const aspnet = run('dotnet', ['--list-runtimes']).split('\n').filter(l => l.startsWith('Microsoft.AspNetCore.App 10.')).map(l => l.split(' ')[1]).pop();

// ---- Test summary ---------------------------------------------------------------------------
const tests = [];
const walk = suite => {
    for (const s of suite.suites ?? []) walk(s);
    for (const spec of suite.specs ?? []) {
        const status = spec.tests.every(t => t.results.at(-1)?.status === 'passed') ? 'passed' : 'FAILED';
        tests.push({ file: spec.file, title: spec.title, status });
    }
};
for (const s of report.suites) walk(s);
const browserPassed = tests.filter(t => t.status === 'passed').length;

const trxFile = path.join(dir, 'server-tests.trx');
// A plain dotnet test run updates the timings but can leave a previous run's TRX behind.
const serverTime = statSync(path.join(dir, 'server-encryption.json')).mtimeMs;
const trx = existsSync(trxFile) && statSync(trxFile).mtimeMs >= serverTime ? readFileSync(trxFile, 'utf8') : '';
const counters = trx.match(/<Counters total="(\d+)" executed="(\d+)" passed="(\d+)" failed="(\d+)"/);
// One row per test method: theory cases are counted, not listed.
const serverTests = Object.values([...trx.matchAll(/<UnitTestResult [^>]*testName="([^"]+)"[^>]*outcome="(\w+)"/g)]
    .map(m => ({ name: m[1].replace(/\(.*$/, '').replace(/^EncryptedOpfs\.Server\.Tests\./, ''), outcome: m[2] }))
    .reduce((acc, t) => {
        const row = acc[t.name] ??= { name: t.name, cases: 0, passed: 0 };
        row.cases++;
        if (t.outcome === 'Passed') row.passed++;
        return acc;
    }, {}))
    .sort((a, b) => a.name.localeCompare(b.name));

// ---- Formatting -----------------------------------------------------------------------------
const ms = v => v == null ? 'n/a' : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : v >= 100 ? `${Math.round(v)} ms` : `${v.toFixed(1)} ms`;
const runs = xs => xs.map(x => x >= 10 ? Math.round(x) : x.toFixed(1)).join(' / ');
const mb = b => `${(b / 1024 / 1024).toFixed(1)} MB`;
const times = (a, b) => `${(a / b).toFixed(1)}×`;
const date = report.stats.startTime.slice(0, 10);
const browser = `${perf.browser.name} ${perf.browser.version}`;
const headless = /Headless/.test(perf.browser.userAgent) ? 'headless' : 'headed';
const R = perf.results;
const queries = [
    ['aggregate', 'Totals by currency + top 10 accounts'],
    ['oneColumn', 'One column: `SUM(amount)`'],
    ['allColumns', 'All six columns'],
];
const columnTotal = Object.values(perf.columnBytes).reduce((a, b) => a + b, 0);
const amountShare = perf.columnBytes.amount / columnTotal;

const md = `# Measured results

Measured in this repository on **${date}**. Every number below comes from the test runs listed at the
bottom; nothing is copied from elsewhere. Browser timings are wall-clock times inside the page
(\`performance.now()\`), server timings are \`Stopwatch\` times in the server tests, so expect them to
differ on other machines.

## Environment

| | |
|---|---|
| Machine | ${machine} |
| OS | ${osName} |
| Browser | ${browser} (${headless}, Playwright ${playwrightPkg.version}, persistent profile on disk) |
| DuckDB in the browser | ${glue.duckdb} via @duckdb/duckdb-wasm ${duckdbPkg.version} (self-hosted) |
| DuckDB on the server | ${server.duckdb} via DuckDB.NET.Data.Full ${server.duckdbNet} |
| .NET | SDK ${dotnetSdk}, ASP.NET Core ${aspnet ?? 'n/a'}, Blazor WebAssembly (published Release build) |
| Node | ${process.version} |

DuckDB-WASM doesn't include the parquet extension: by default it fetches it from extensions.duckdb.org on
first use. Here the app serves the same file itself (pinned by SHA-256 in \`scripts/build-duckdb.mjs\`), and
the end-to-end test checks that every request goes to the app's own origin.

## What decrypting while querying costs (1,000,000 rows, median of 3)

The same queries on the same rows. The encrypted file is ${perf.encryptedBytes.toLocaleString('en-US')} bytes; the plaintext
file DuckDB writes from the same rows is ${perf.plainBytes.toLocaleString('en-US')} bytes.

| Query | Encrypted, in place | Encrypted, loaded once | Plain OPFS file | Plain in-memory buffer | In place vs plain OPFS |
|---|---|---|---|---|---|
${queries.map(([k, label]) => `| ${label} | **${ms(R.encryptedInPlace[k].median)}** | ${ms(R.encryptedLoadedOnce[k].median)} | ${ms(R.plainOpfs[k].median)} | ${ms(R.plainBuffer[k].median)} | ${times(R.encryptedInPlace[k].median, R.plainOpfs[k].median)} |`).join('\n')}

- **Encrypted, in place:** the app's view over the encrypted OPFS file. Every query decrypts the pages it reads.
- **Encrypted, loaded once:** \`CREATE TABLE AS\` from that view, then the queries on DuckDB's in-memory table.
  The load took **${ms(perf.load.median)}** (runs: ${runs(perf.load.runs)} ms) and DuckDB's memory went from
  ${mb(perf.memory.before)} to **${mb(perf.memory.after)}** (\`duckdb_memory()\`).
- **Plain OPFS file:** control. The plaintext Parquet file, registered the same way.
- **Plain in-memory buffer:** control. The plaintext file registered with \`registerFileBuffer\`, which is what
  the Web Crypto approach queries after it has decrypted the whole file.

All runs (ms):

| Query | Encrypted, in place | Encrypted, loaded once | Plain OPFS file | Plain in-memory buffer |
|---|---|---|---|---|
${queries.map(([k, label]) => `| ${label} | ${runs(R.encryptedInPlace[k].runs)} | ${runs(R.encryptedLoadedOnce[k].runs)} | ${runs(R.plainOpfs[k].runs)} | ${runs(R.plainBuffer[k].runs)} |`).join('\n')}

All four returned the same results for every query.

## DuckDB reads only the columns a query needs

In place, one column took **${ms(R.encryptedInPlace.oneColumn.median)}** and all six took
**${ms(R.encryptedInPlace.allColumns.median)}** (${times(R.encryptedInPlace.allColumns.median, R.encryptedInPlace.oneColumn.median)}). The \`amount\` column is
${(amountShare * 100).toFixed(0)}% of the compressed column data (${mb(perf.columnBytes.amount)} of ${mb(columnTotal)}, from the plaintext file's metadata;
the encrypted file's metadata can't be read without the key).

| Column | Compressed bytes |
|---|---|
${Object.entries(perf.columnBytes).map(([c, b]) => `| \`${c}\` | ${b.toLocaleString('en-US')} |`).join('\n')}

## On the server (DuckDB.NET, 1,000,000 rows, median of 3)

The same \`COPY ... TO\` from the plaintext ledger, with and without \`ENCRYPTION_CONFIG {footer_key: 'k'}\`,
each in a fresh in-memory DuckDB database.

| | Median | Runs (ms) | File size |
|---|---|---|---|
| Plain | ${ms(server.medianPlainMs)} | ${runs(server.plainMs)} | ${server.plainBytes.toLocaleString('en-US')} bytes |
| Encrypted | **${ms(server.medianEncryptedMs)}** | ${runs(server.encryptedMs)} | ${server.encryptedBytes.toLocaleString('en-US')} bytes |

Generating the 1,000,000 rows in C# and appending them to DuckDB took ${ms(server.generateMs)}. The server
encrypts once per user and key version and serves the cached bytes after that.

## The demo page (1,000,000-row synthetic ledger)

| Step | Time |
|---|---|
| First load: key, download from localhost (on a fresh server, this includes encrypting alice's file), write to OPFS, register, view, footer | ${demo.timings.firstLoad} |
| After a reload: key, register the file already in OPFS, view, footer | ${demo.timings.reopen} |
| In place: totals by currency + top 10 / one column / all columns | ${demo.timings['inplace-aggregate-ms']} / ${demo.timings['inplace-one-ms']} / ${demo.timings['inplace-all-ms']} |
| Load into memory once (\`CREATE TABLE AS\`) | ${demo.timings['memory-load-ms']}, DuckDB memory ${demo.timings['memory-mb']} |
| In memory: totals by currency + top 10 / one column / all columns | ${demo.timings['memory-aggregate-ms']} / ${demo.timings['memory-one-ms']} / ${demo.timings['memory-all-ms']} |
| Refresh: download, \`dropFile\`, overwrite, register | ${demo.timings.refresh} |
| Another user (bob) on alice's file: AES tag error, then download | ${demo.timings.switchUser} |
| Then: bob's file from OPFS | ${demo.timings.switchUserReopen} |

The query results match totals the server computed in C# while generating the rows, and a plaintext
control file returned the same results for every query.

## Tamper

One bit flipped in the middle of the file (byte ${tamper.flip.offset.toLocaleString('en-US')} of ${tamper.flip.size.toLocaleString('en-US')}). Reading every
value of each column on its own:

| Column | Result |
|---|---|
${[...tamper.failed.map(c => `| \`${c}\` | Computed AES tag differs from read AES tag |`), ...tamper.read.map(c => `| \`${c}\` | reads |`)].join('\n')}

\`SELECT COUNT(*)\`, which needs only the footer, still returned 1,000,000 rows. A query that doesn't read the
damaged column doesn't notice the damage.

## What is on disk

After the browser closed, every file in its profile was searched for account ids (\`ACC-#####\`), the
column names \`posting_date\` and \`cost_center\`, and the user's key.

| Profile | Files scanned | Found |
|---|---|---|
| Load, both query modes and a reload through the demo page | ${diskApp.files} (${mb(diskApp.bytes)}) | ${diskApp.hits.length ? diskApp.hits.map(h => `\`${h.file}\``).join(', ') : '**nothing**'} |
| Control: the plaintext Parquet file and the key written to OPFS | ${diskControl.files} | ${[...new Set(diskControl.hits.map(h => `\`${h.file}\``))].join(', ')} |

## Test runs

- **Server (xUnit + WebApplicationFactory + DuckDB.NET):** ${counters ? `${counters[3]} of ${counters[1]} passed` : 'no current TRX report'}
- **Browser (Playwright, ${browser}):** ${browserPassed} of ${tests.length} passed

| Browser test | Result |
|---|---|
${tests.map(t => `| ${t.file.replace(/\.spec\.ts$/, '')}: ${t.title} | ${t.status} |`).join('\n')}

${serverTests.length ? `<details><summary>Server tests</summary>

| Server test | Result |
|---|---|
${serverTests.map(t => `| ${t.name.replace(/_/g, ' ')}${t.cases > 1 ? ` (${t.cases} cases)` : ''} | ${t.passed === t.cases ? 'passed' : 'FAILED'} |`).join('\n')}

</details>
` : ''}
## Reproduce

\`\`\`bash
npm ci && npm run build:duckdb && npx playwright install chromium
dotnet test tests/Server.Tests -c Release --logger "trx;LogFileName=server-tests.trx" --results-directory tests/browser/.measurements
UPDATE_DOCS=1 npm run test:browser
npm run results
\`\`\`
`;

writeFileSync(path.join(root, 'docs', 'results.md'), md);
console.log(`Wrote docs/results.md (${browser}, ${glue.duckdb}, ${browserPassed}/${tests.length} browser tests, ${counters?.[3] ?? '?'} server tests passed)`);
