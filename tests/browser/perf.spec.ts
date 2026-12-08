// What decrypting while querying costs. The same queries on the same 1,000,000 rows, median of 3:
//   - encrypted, in place      the app's view over the encrypted OPFS file: decrypts on every query
//   - encrypted, loaded once   CREATE TABLE AS from that view, then queries on DuckDB's in-memory table
//   - plain OPFS file          control: the plaintext Parquet file, registered the same way
//   - plain in-memory buffer   control: what the Web Crypto approach queries after it has decrypted
// Results go to tests/browser/.measurements/perf.json, and `npm run results` writes docs/results.md.

import { browserInfo, expect, saveMeasurement, signIn, test } from './fixtures';

test('query timings: in place vs loaded once vs plaintext controls; one column vs all (median of 3)', async ({ profile }) => {
    test.setTimeout(10 * 60_000);
    const page = await profile.open();
    await signIn(page, 'alice');

    const r = await page.evaluate(async () => {
        const glue = await import('/js/duckdbOpfs.js');
        const duckdb = await import('/lib/duckdb/duckdb.mjs');
        const median3 = (xs: number[]) => [...xs].sort((a, b) => a - b)[1];
        const time = async (fn: () => Promise<unknown>) => { const t0 = performance.now(); await fn(); return performance.now() - t0; };
        const memoryBytes = async () => Number((await glue.query('SELECT CAST(COALESCE(SUM(memory_usage_bytes), 0) AS BIGINT) AS b FROM duckdb_memory()')).rows[0][0]);

        await glue.openLedger({ name: 'ledger.parquet', fileUrl: '/api/ledger.parquet', keyUrl: '/api/parquet-key' });
        const db = glue.getDb();

        // Controls.
        const plain = await glue.download('/api/testing/ledger-plain.parquet');
        await glue.writeFile('plain.parquet', plain);
        const handle = await (await navigator.storage.getDirectory()).getFileHandle('plain.parquet');
        await db.registerFileHandle('plain.parquet', handle, duckdb.DuckDBDataProtocol.BROWSER_FSACCESS, true);
        await glue.query(`CREATE VIEW ledger_plain AS SELECT * FROM read_parquet('plain.parquet')`);
        // Bytes per column, from the plaintext file's metadata (the encrypted file's metadata can't be read without the key).
        const columnBytes = Object.fromEntries((await glue.query(
            `SELECT path_in_schema AS c, CAST(SUM(total_compressed_size) AS BIGINT) AS b FROM parquet_metadata('plain.parquet') GROUP BY 1 ORDER BY 1`)).rows);
        await db.registerFileBuffer('buffer.parquet', plain.slice());
        await glue.query(`CREATE VIEW ledger_buffer AS SELECT * FROM read_parquet('buffer.parquet')`);

        // Load once: CREATE TABLE AS, three times, timed.
        const memoryBefore = await memoryBytes();
        const loadRuns: number[] = [];
        for (let i = 0; i < 3; i++) {
            await glue.query('DROP TABLE IF EXISTS ledger_memory');
            loadRuns.push(await glue.loadIntoMemory({ view: 'ledger', table: 'ledger_memory' }));
        }
        const memoryAfter = await memoryBytes();

        const queries: Record<string, string[]> = {
            aggregate: [
                `SELECT currency, COUNT(*) AS n, CAST(SUM(amount) AS VARCHAR) AS t FROM {src} GROUP BY currency ORDER BY currency`,
                `SELECT account, COUNT(*) AS n, CAST(SUM(amount) AS VARCHAR) AS t FROM {src} GROUP BY account ORDER BY SUM(amount) DESC, account LIMIT 10`,
            ],
            oneColumn: [`SELECT CAST(SUM(amount) AS VARCHAR) AS t FROM {src}`],
            allColumns: [`SELECT COUNT(*) AS n, SUM(entry_id) AS ids, MAX(posting_date) AS d, MAX(account) AS a, MAX(cost_center) AS c, MAX(currency) AS cur, CAST(SUM(amount) AS VARCHAR) AS t FROM {src}`],
        };
        const sources: Record<string, string> = {
            encryptedInPlace: 'ledger',
            encryptedLoadedOnce: 'ledger_memory',
            plainOpfs: 'ledger_plain',
            plainBuffer: 'ledger_buffer',
        };

        const results: Record<string, Record<string, { runs: number[]; median: number }>> = {};
        const answers: Record<string, string> = {};
        for (const [source, src] of Object.entries(sources)) {
            results[source] = {};
            const out: unknown[] = [];
            for (const [name, sqls] of Object.entries(queries)) {
                const run = async () => { for (const sql of sqls) out.push((await glue.query(sql.replace('{src}', src))).rows); };
                await run(); // warm-up, untimed
                const runs: number[] = [];
                for (let i = 0; i < 3; i++) runs.push(await time(run));
                results[source][name] = { runs, median: median3(runs) };
            }
            answers[source] = JSON.stringify(out);
        }

        return {
            results,
            load: { runs: loadRuns, median: median3(loadRuns) },
            memory: { before: memoryBefore, after: memoryAfter },
            sameAnswers: new Set(Object.values(answers)).size === 1,
            columnBytes,
            encryptedBytes: await glue.fileSize('ledger.parquet'),
            plainBytes: plain.length,
            hardwareConcurrency: navigator.hardwareConcurrency,
        };
    });

    expect(r.sameAnswers).toBe(true);
    expect(r.memory.after).toBeGreaterThan(r.memory.before);

    await saveMeasurement('perf', { browser: await browserInfo(page), ...r });
    expect(profile.errors).toEqual([]);
});
