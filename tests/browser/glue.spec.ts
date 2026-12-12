// The facts this design relies on, each checked in a real browser with a real OPFS against
// duckdbOpfs.js and DuckDB-WASM, next to a plaintext control where one makes sense.

import { browserInfo, expect, fetchKey, ledgerSummary, saveMeasurement, signIn, test } from './fixtures';

const OPEN = { name: 'ledger.parquet', fileUrl: '/api/ledger.parquet', keyUrl: '/api/parquet-key' };
const AES_TAG = 'Computed AES tag differs from read AES tag';
const NOT_SET = "is encrypted, but 'encryption_config' was not set";

test.describe('encrypted Parquet in OPFS, decrypted by DuckDB-WASM', () => {
    test('the server file starts and ends with PARE, has no readable text, and is written to OPFS byte for byte', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');

        const r = await page.evaluate(async () => {
            const glue = await import('/js/duckdbOpfs.js');
            const latin1 = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return s; };
            const columns = ['entry_id', 'posting_date', 'account', 'cost_center', 'currency', 'amount'];
            const describe = (b: Uint8Array) => {
                const t = latin1(b);
                return {
                    head: t.slice(0, 4), tail: t.slice(-4), par1: t.includes('PAR1'),
                    accountIds: (t.match(/ACC-\d{5}/g) ?? []).length,
                    columnNames: columns.filter(c => t.includes(c)),
                };
            };
            const downloaded = await glue.download('/api/ledger.parquet');
            await glue.writeFile('ledger.parquet', downloaded);
            const stored = (await window.__opfs.read('ledger.parquet'))!;
            const plain = await glue.download('/api/testing/ledger-plain.parquet');
            return {
                size: downloaded.length,
                identical: stored.length === downloaded.length && stored.every((b, i) => b === downloaded[i]),
                encrypted: describe(stored),
                plain: describe(plain),
            };
        });

        expect(r.identical).toBe(true);
        expect(r.encrypted).toEqual({ head: 'PARE', tail: 'PARE', par1: false, accountIds: 0, columnNames: [] });
        // The same checks find everything in the plaintext control, so they would catch a leak.
        expect(r.plain.head).toBe('PAR1');
        expect(r.plain.tail).toBe('PAR1');
        expect(r.plain.accountIds).toBeGreaterThan(0);
        expect(r.plain.columnNames).toEqual(['entry_id', 'posting_date', 'account', 'cost_center', 'currency', 'amount']);
        expect(profile.errors).toEqual([]);
    });

    test('registered with BROWSER_FSACCESS, keyed and wrapped in a view, every result matches a plaintext control', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');
        const summary = await ledgerSummary(page);

        const r = await page.evaluate(async (open) => {
            const glue = await import('/js/duckdbOpfs.js');
            const duckdb = await import('/lib/duckdb/duckdb.mjs');
            const version = await glue.init();
            const opened = await glue.openLedger(open);

            // Control: the plaintext file, in OPFS and registered the same way, read without a key.
            const db = glue.getDb();
            await glue.writeFile('plain.parquet', await glue.download('/api/testing/ledger-plain.parquet'));
            const handle = await (await navigator.storage.getDirectory()).getFileHandle('plain.parquet');
            await db.registerFileHandle('plain.parquet', handle, duckdb.DuckDBDataProtocol.BROWSER_FSACCESS, true);
            await glue.query(`CREATE VIEW plain AS SELECT * FROM read_parquet('plain.parquet')`);

            const sql = {
                totals: `SELECT COUNT(*) AS n, CAST(SUM(amount) AS VARCHAR) AS total FROM {src}`,
                byCurrency: `SELECT currency, COUNT(*) AS n, CAST(SUM(amount) AS VARCHAR) AS total FROM {src} GROUP BY currency ORDER BY currency`,
                top: `SELECT account, COUNT(*) AS n, CAST(SUM(amount) AS VARCHAR) AS total FROM {src} GROUP BY account ORDER BY SUM(amount) DESC, account LIMIT 10`,
                schema: `SELECT column_name, column_type FROM (DESCRIBE SELECT * FROM {src})`,
                // Every value of every row, in order: a fingerprint of the whole table.
                everything: `SELECT CAST(SUM(hash(entry_id, posting_date, account, cost_center, currency, amount) * entry_id) AS VARCHAR) AS h, COUNT(*) AS n FROM {src}`,
            };
            const out: Record<string, { encrypted: unknown; plain: unknown }> = {};
            for (const [k, q] of Object.entries(sql))
                out[k] = { encrypted: (await glue.query(q.replace('{src}', 'ledger'))).rows, plain: (await glue.query(q.replace('{src}', 'plain'))).rows };
            return { version, opened, out };
        }, OPEN);

        expect(r.opened.hit).toBe(false);
        expect(r.opened.missReason).toBe('No file in OPFS yet.');
        for (const [k, v] of Object.entries(r.out)) expect(v.encrypted, k).toEqual(v.plain);
        expect(r.out.totals.encrypted).toEqual([[1_000_000, summary.totalAmount]]);
        expect(r.out.byCurrency.encrypted).toEqual(summary.byCurrency.map(g => [g.key, g.entries, g.total]));
        expect(r.out.top.encrypted).toEqual(summary.topAccounts.map(g => [g.key, g.entries, g.total]));
        expect(r.out.schema.encrypted).toEqual([
            ['entry_id', 'BIGINT'], ['posting_date', 'DATE'], ['account', 'VARCHAR'],
            ['cost_center', 'VARCHAR'], ['currency', 'VARCHAR'], ['amount', 'DECIMAL(18,2)'],
        ]);

        await saveMeasurement('glue', { duckdb: r.version, browser: await browserInfo(page), parquetBytes: r.opened.downloadBytes, rows: 1_000_000 });
        expect(profile.errors).toEqual([]);
    });

    test('registerOPFSFileName("opfs://…") reads the same file once it exists', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');

        const n = await page.evaluate(async () => {
            const glue = await import('/js/duckdbOpfs.js');
            await glue.init();
            await glue.writeFile('ledger.parquet', await glue.download('/api/ledger.parquet'));
            await glue.addKey('/api/parquet-key');
            await glue.getDb().registerOPFSFileName('opfs://ledger.parquet');
            return (await glue.query(`SELECT COUNT(*) AS n FROM read_parquet('opfs://ledger.parquet', encryption_config = {footer_key: 'ledger_key'})`)).rows[0][0];
        });

        expect(n).toBe(1_000_000);
        expect(profile.errors).toEqual([]);
    });

    test('without the key nothing is readable, not even the schema or the metadata', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');

        const r = await page.evaluate(async (open) => {
            const glue = await import('/js/duckdbOpfs.js');
            await glue.openLedger(open);
            const attempt = (sql: string) => glue.query(sql).then(() => 'read', (e: Error) => e.message);
            return {
                readParquet: await attempt(`SELECT COUNT(*) FROM read_parquet('ledger.parquet')`),
                schema: await attempt(`SELECT * FROM parquet_schema('ledger.parquet')`),
                metadata: await attempt(`SELECT * FROM parquet_metadata('ledger.parquet')`),
                unknownKeyName: await attempt(`SELECT COUNT(*) FROM read_parquet('ledger.parquet', encryption_config = {footer_key: 'other'})`),
            };
        }, OPEN);

        expect(r.readParquet).toContain(NOT_SET);
        expect(r.schema).toContain(NOT_SET);
        expect(r.metadata).toContain(NOT_SET);
        expect(r.unknownKeyName).toContain('No key with name "other" exists');
        expect(profile.errors).toEqual([]);
    });

    test("bob's key can't read alice's file: the AES tag check fails, and opening downloads bob's own file", async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'bob');
        const bobsKey = await fetchKey(page);
        await signIn(page, 'alice');
        const alicesKey = await fetchKey(page);
        expect(bobsKey).not.toBe(alicesKey);

        const direct = await page.evaluate(async ({ open, bobsKey }) => {
            const glue = await import('/js/duckdbOpfs.js');
            await glue.openLedger(open); // alice's file, alice's key
            await glue.query(`PRAGMA add_parquet_key('ledger_key', '${bobsKey}')`); // same name: replaces the key
            return glue.query('SELECT COUNT(*) FROM ledger').then(() => 'read', (e: Error) => e.message);
        }, { open: OPEN, bobsKey });
        expect(direct).toContain(AES_TAG);

        // Through the glue, as the demo does it: sign out (terminate), sign in as bob, open.
        await page.evaluate(async () => (await import('/js/duckdbOpfs.js')).terminate());
        await signIn(page, 'bob');
        const asBob = await page.evaluate(async (open) => {
            const glue = await import('/js/duckdbOpfs.js');
            const opened = await glue.openLedger(open);
            const n = (await glue.query('SELECT COUNT(*) FROM ledger')).rows[0][0];
            const again = await glue.openLedger(open);
            return { opened, n, again };
        }, OPEN);
        expect(asBob.opened.hit).toBe(false);
        expect(asBob.opened.missReason).toContain(AES_TAG);
        expect(asBob.n).toBe(1_000_000);
        expect(asBob.again.hit).toBe(true);
        expect(profile.console.join('\n')).not.toContain(bobsKey);
        expect(profile.console.join('\n')).not.toContain(alicesKey);
        expect(profile.errors).toEqual([]);
    });

    test('a flipped bit fails with the same AES tag error, but only for queries that read the damaged column', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');

        const r = await page.evaluate(async (open) => {
            const glue = await import('/js/duckdbOpfs.js');
            const tools = await import('/js/demoTools.js');
            await glue.openLedger(open);
            const before = await tools.checkColumns('ledger');
            const flip = await tools.flipOneBit('ledger.parquet');
            const after = await tools.checkColumns('ledger');
            const count = (await glue.query('SELECT COUNT(*) FROM ledger')).rows[0][0]; // footer only
            return { before, flip, after, count };
        }, OPEN);

        expect(r.before.every(c => c.ok)).toBe(true);
        const failed = r.after.filter(c => !c.ok);
        const read = r.after.filter(c => c.ok);
        expect(failed.length).toBeGreaterThan(0);
        expect(read.length).toBeGreaterThan(0);
        for (const c of failed) expect(c.error).toContain(AES_TAG);
        expect(r.count).toBe(1_000_000);

        await saveMeasurement('tamper', { flip: r.flip, failed: failed.map(c => c.column), read: read.map(c => c.column) });
        expect(profile.errors).toEqual([]);
    });

    test('while registered the file is locked; dropFile, overwrite and register again shows the new data on two connections', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');

        const r = await page.evaluate(async (open) => {
            const glue = await import('/js/duckdbOpfs.js');
            await glue.openLedger(open);
            const db = glue.getDb();
            const second = await db.connect();
            const count = async () => [
                (await glue.query('SELECT COUNT(*) AS n FROM ledger')).rows[0][0],
                Number((await second.query('SELECT COUNT(*) AS n FROM ledger')).toArray()[0].n),
            ];

            // New data from the server, encrypted with the same key: 900,000 of the rows.
            const fresh = await glue.download('/api/testing/ledger-changed.parquet');

            const before = await count();
            const readWhileRegistered = ((await window.__opfs.read('ledger.parquet')) ?? []).length > 0;
            const writeWhileRegistered = await glue.writeFile('ledger.parquet', fresh).then(() => 'written', (e: Error) => e.name);
            const unchanged = await count();

            await glue.unregister('ledger.parquet');
            await glue.writeFile('ledger.parquet', fresh);
            await glue.register('ledger.parquet');
            const after = await count();

            // And back to the server's file through refreshLedger.
            const refreshed = await glue.refreshLedger(open);
            const afterRefresh = await count();
            await second.close();
            return { before, readWhileRegistered, writeWhileRegistered, unchanged, after, afterRefresh, refreshed };
        }, OPEN);

        expect(r.before).toEqual([1_000_000, 1_000_000]);
        expect(r.readWhileRegistered).toBe(true);
        expect(r.writeWhileRegistered).toBe('NoModificationAllowedError');
        expect(r.unchanged).toEqual([1_000_000, 1_000_000]);
        expect(r.after).toEqual([900_000, 900_000]);
        expect(r.afterRefresh).toEqual([1_000_000, 1_000_000]);
        expect(profile.errors).toEqual([]);
    });

    test('an interrupted refresh preserves the current ledger and a retry replaces it', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');

        const result = await page.evaluate(async open => {
            const glue = await import('/js/duckdbOpfs.js');
            await glue.openLedger(open);
            const totals = async () => (await glue.query('SELECT COUNT(*), CAST(SUM(amount) AS VARCHAR) FROM ledger')).rows[0];
            const before = await totals();

            const originalFetch = window.fetch;
            const interruptedUrl = '/interrupted.parquet';
            let queuedTotals: ReturnType<typeof totals> | undefined;
            window.fetch = async (input, init) => {
                const url = new URL(input instanceof Request ? input.url : input, location.href);
                if (url.pathname !== interruptedUrl) return originalFetch(input, init);
                const response = new Response(new ReadableStream<Uint8Array>({
                    start(controller) { controller.enqueue(new TextEncoder().encode('PARE')); },
                    pull(controller) {
                        // Queue a read halfway through the replacement.
                        queuedTotals = totals();
                        controller.error(new Error('Transfer interrupted'));
                    },
                }, { highWaterMark: 0 })); // Fail when the consumer asks for the second chunk.
                response.arrayBuffer = async () => { throw new Error('Buffered the entire response'); };
                return response;
            };
            let failure: string;
            try {
                failure = await glue.refreshLedger({ ...open, fileUrl: interruptedUrl })
                    .then(() => 'succeeded', (e: Error) => e.message);
            } finally {
                window.fetch = originalFetch;
            }

            const afterFailure = await queuedTotals;
            const retried = await glue.refreshLedger({ ...open, fileUrl: '/api/testing/ledger-changed.parquet' });
            return {
                before, failure, afterFailure, afterRetry: await totals(),
                bytes: retried.downloadBytes, size: await glue.fileSize(open.name),
            };
        }, OPEN);

        expect(result.failure).toBe('Transfer interrupted');
        expect(result.before[0]).toBe(1_000_000);
        expect(result.afterFailure).toEqual(result.before);
        expect(result.afterRetry[0]).toBe(900_000);
        expect(result.bytes).toBe(result.size);
        expect(profile.errors).toEqual([]);
    });

    test('a bad refresh preserves the encrypted file and its memory copy until a valid replacement arrives', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');
        await page.evaluate(async () => {
            const glue = await import('/js/duckdbOpfs.js');
            await glue.openLedger();
            await glue.loadIntoMemory();
        });

        const refresh = (fileUrl: string) => page.evaluate(async url => {
            const glue = await import('/js/duckdbOpfs.js');
            return glue.refreshLedger({ fileUrl: url }).then(() => 'succeeded', (e: Error) => e.message);
        }, fileUrl);

        await page.route('**/truncated.parquet', route => route.fulfill({ body: 'PAREshort' }));
        expect(await refresh('/truncated.parquet')).not.toBe('succeeded');
        expect(await refresh('/api/testing/ledger-plain.parquet')).toContain('Expected an encrypted Parquet');
        await signIn(page, 'bob'); // The session changed in another tab while this worker still has Alice's key.
        expect(await refresh(OPEN.fileUrl)).toContain(AES_TAG);
        await signIn(page, 'alice');

        const state = await page.evaluate(async () => {
            const glue = await import('/js/duckdbOpfs.js');
            const root = await navigator.storage.getDirectory();
            const names = [];
            for await (const name of root.keys()) names.push(name);
            const unchanged = await (await import('/js/demoTools.js')).sameAsDownload('ledger.parquet', 'api/ledger.parquet');
            const before = await glue.query('SELECT (SELECT COUNT(*) FROM ledger), (SELECT COUNT(*) FROM ledger_memory)');

            // Exercise the writable fallback on browsers where OPFS also offers move().
            Object.defineProperty(FileSystemFileHandle.prototype, 'move', { value: undefined });
            await glue.refreshLedger({ fileUrl: 'api/testing/ledger-changed.parquet' });
            const after = await glue.query("SELECT (SELECT COUNT(*) FROM ledger), (SELECT COUNT(*) FROM duckdb_tables() WHERE table_name = 'ledger_memory')");
            const remaining = [];
            for await (const name of root.keys()) remaining.push(name);
            return { names, unchanged, before: before.rows, after: after.rows, remaining };
        });

        expect(state.names).toEqual(['ledger.parquet']);
        expect(state.unchanged).toBe(true);
        expect(state.before).toEqual([[1_000_000, 1_000_000]]);
        expect(state.after).toEqual([[900_000, 0]]);
        expect(state.remaining).toEqual(['ledger.parquet']);
        expect(profile.errors).toEqual([]);
    });

    test('a failed key check ends the previous session, releases its lock and allows a clean reopen', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');
        await page.route('**/invalid-key', route => route.fulfill({ body: '<html>Sign in</html>' }));
        const result = await page.evaluate(async () => {
            const glue = await import('/js/duckdbOpfs.js');
            const options = { name: "user's.parquet", view: 'my ledger' };
            const opened = await glue.openLedger(options);
            await glue.loadIntoMemory({ view: options.view, table: 'my snapshot' });
            const failed = await glue.openLedger({ ...options, keyUrl: 'invalid-key' })
                .then(() => false, () => true);
            const terminated = glue.getDb() === null;
            const reopened = await glue.openLedger(options);
            const rows = await glue.query('SELECT COUNT(*) FROM "my ledger"');
            return { initial: opened.hit, failed, terminated, reopened: reopened.hit, rows: rows.rows };
        });
        expect(result).toEqual({ initial: false, failed: true, terminated: true, reopened: true, rows: [[1_000_000]] });
        expect(profile.errors).toEqual([]);
    });

    test('the key lives in the DuckDB instance: shared by its connections, dropped by terminate()', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');

        const r = await page.evaluate(async (open) => {
            const glue = await import('/js/duckdbOpfs.js');
            await glue.openLedger(open);
            const second = await glue.getDb().connect();
            const secondConnection = Number((await second.query(`SELECT COUNT(*) AS n FROM read_parquet('ledger.parquet', encryption_config = {footer_key: 'ledger_key'})`)).toArray()[0].n);
            await second.close();

            const oldConnection = glue.getConnection();
            await glue.terminate();
            const oldConnectionAfter = await oldConnection.query('SELECT 42').then(() => 'answered', () => 'failed');
            const dbAfter = glue.getDb();

            await glue.init(); // a new instance, as after the next sign-in
            await glue.register('ledger.parquet'); // the lock went with the old instance
            const newInstance = await glue.query(`SELECT COUNT(*) FROM read_parquet('ledger.parquet', encryption_config = {footer_key: 'ledger_key'})`)
                .then(() => 'read', (e: Error) => e.message);
            return { secondConnection, oldConnectionAfter, dbAfter, newInstance };
        }, OPEN);

        expect(r.secondConnection).toBe(1_000_000);
        expect(r.oldConnectionAfter).toBe('failed');
        expect(r.dbAfter).toBeNull();
        expect(r.newInstance).toContain('No key with name "ledger_key" exists');
        // Querying the terminated instance is the one thing that logs an error; it is expected here.
        expect(profile.errors.filter(e => !/worker is not set|Worker has been terminated/.test(e))).toEqual([]);
    });

    test('the key is checked as base64 of 32 bytes before it goes into SQL, and never shows up in the console', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');
        const key = await fetchKey(page);
        const bad = ["x'); SELECT 'injected", 'c2hvcnQ=', `${key}AAAA`];

        const results: string[] = [];
        for (const body of bad) {
            await page.route('**/api/parquet-key', route => route.fulfill({ status: 200, contentType: 'text/plain', body }));
            results.push(await page.evaluate(async () => {
                const glue = await import('/js/duckdbOpfs.js');
                await glue.init();
                return glue.addKey('/api/parquet-key').then(() => 'added', (e: Error) => e.message);
            }));
            await page.unroute('**/api/parquet-key');
        }
        expect(results).toEqual(bad.map(() => 'The key is not base64 of 32 bytes.'));

        // The real key works, including after queries that fail with DuckDB errors.
        const n = await page.evaluate(async (open) => {
            const glue = await import('/js/duckdbOpfs.js');
            await glue.openLedger(open);
            await glue.query(`SELECT COUNT(*) FROM read_parquet('ledger.parquet')`).catch(() => { }); // no key: fails
            return (await glue.query('SELECT COUNT(*) FROM ledger')).rows[0][0];
        }, OPEN);
        expect(n).toBe(1_000_000);

        const consoleText = profile.console.join('\n');
        expect(consoleText).toContain(NOT_SET); // the DuckDB worker does print failed queries…
        expect(consoleText).not.toContain(key); // …but never the key
        for (const b of bad) expect(consoleText).not.toContain(b);
        expect(profile.errors).toEqual([]);
    });

    test('DuckDB-WASM reads encrypted Parquet but will not write it: no secure random source for the nonces', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');

        const message = await page.evaluate(async (open) => {
            const glue = await import('/js/duckdbOpfs.js');
            await glue.openLedger(open);
            return glue.query(`COPY (SELECT * FROM ledger LIMIT 10) TO 'out.parquet' (FORMAT parquet, ENCRYPTION_CONFIG {footer_key: 'ledger_key'})`)
                .then(() => 'written', (e: Error) => e.message);
        }, OPEN);

        expect(message).toContain("Insecure random generation called without setting 'force_mbedtls_unsafe' = true");
        expect(profile.errors).toEqual([]);
    });

    test('DuckDB has no per-column keys: column_keys is not implemented', async ({ profile }) => {
        const page = await profile.open();
        await signIn(page, 'alice');

        const message = await page.evaluate(async () => {
            const glue = await import('/js/duckdbOpfs.js');
            await glue.init();
            await glue.addKey('/api/parquet-key');
            return glue.query(`COPY (SELECT 1 AS a, 2 AS b) TO 'columns.parquet' (FORMAT parquet, ENCRYPTION_CONFIG {footer_key: 'ledger_key', column_keys: {ledger_key: ['a']}})`)
                .then(() => 'written', (e: Error) => e.message);
        });

        expect(message).toContain('column_keys not yet implemented');
        expect(profile.errors).toEqual([]);
    });

    test('a new session (browser restarted on the same profile) opens the file from OPFS after signing in again', async ({ profile }) => {
        let page = await profile.open();
        await signIn(page, 'alice');
        const first = await page.evaluate(async (open) => (await import('/js/duckdbOpfs.js')).openLedger(open), OPEN);
        expect(first.hit).toBe(false);

        await profile.close();
        page = await profile.open();
        await signIn(page, 'alice'); // the demo cookie is a session cookie
        const second = await page.evaluate(async (open) => {
            const glue = await import('/js/duckdbOpfs.js');
            const opened = await glue.openLedger(open);
            return { opened, n: (await glue.query('SELECT COUNT(*) FROM ledger')).rows[0][0] };
        }, OPEN);

        expect(second.opened.hit).toBe(true);
        expect(second.opened.downloadBytes).toBe(0);
        expect(second.n).toBe(1_000_000);
        expect(profile.errors).toEqual([]);
    });
});
