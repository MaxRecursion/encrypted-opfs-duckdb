// duckdbOpfs.js  (client: wwwroot/js/)
//
// Keeps the server's encrypted Parquet file in OPFS exactly as it was downloaded, and lets
// DuckDB-WASM decrypt it while it queries (Parquet modular encryption). There is no crypto code
// here: the server encrypted the file, and DuckDB checks and decrypts every page it reads.
//
//   download -> write to OPFS as is -> register the file -> add the key -> create the view
//
// App SQL stays `FROM ledger`. DuckDB runs on its default in-memory database and is self-hosted
// from ../lib/duckdb (npm run build:duckdb).
//
// Three things to know:
//   - While DuckDB has the file registered it holds a lock on it: writing to it fails with
//     NoModificationAllowedError. refreshLedger() drops the file, overwrites it and registers it again.
//   - The key lives inside the DuckDB instance (all its connections share it). terminate() is the
//     only way to drop it, so call it on sign-out.
//   - The key is a plain JS string and appears in the PRAGMA's SQL text. Nothing here logs SQL
//     (VoidLogger, no query log), and the key is checked to be base64 before it goes into SQL.

import * as duckdb from '../lib/duckdb/duckdb.mjs';

const KEY_NAME = 'ledger_key';
const BASE64_KEY = /^[A-Za-z0-9+/]{43}=$/; // exactly 32 bytes

let db = null;   // AsyncDuckDB
let conn = null; // its connection
let version = null;
const registered = new Set(); // OPFS files DuckDB holds open (and locked)

// A refresh briefly releases the file lock. Queue app operations so another query, open or
// sign-out cannot run halfway through it. Diagnostics using the low-level exports manage their own order.
let pending = Promise.resolve();
function serialized(operation) {
    return (...args) => {
        const result = pending.then(() => operation(...args));
        pending = result.then(() => {}, () => {});
        return result;
    };
}

/** Starts DuckDB once. Safe to call repeatedly. Returns the DuckDB version, e.g. "v1.5.4". */
export const init = serialized(start);

async function start() {
    if (db) return version;
    const base = new URL('../lib/duckdb/', import.meta.url);
    const worker = new Worker(new URL('duckdb-browser-eh.worker.js', base));
    // VoidLogger keeps SQL containing the key out of the query log.
    const instance = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
    try {
        await instance.instantiate(new URL('duckdb-eh.wasm', base).href);
        const connection = await instance.connect();
        await connection.query(`SET custom_extension_repository = '${new URL('extensions', base).href}'`);
        await connection.query('LOAD parquet');
        // Always re-read a refreshed file, even when its name stays the same.
        await connection.query('SET GLOBAL enable_external_file_cache = false');
        version = (await connection.query('SELECT version() AS v')).toArray()[0].v;
        conn = connection;
        db = instance;
        return version;
    } catch (error) {
        await instance.terminate();
        throw error;
    }
}

/**
 * Opens the user's ledger from OPFS when its footer can be decrypted, otherwise downloads it.
 * On a miss, downloadMs measures the wait for response headers and writeMs covers the body transfer
 * through the OPFS commit. Both openLedger and refreshLedger report the actual bytes stored.
 */
export const openLedger = serialized(async ({ name, fileUrl, keyUrl, view = 'ledger' }) => {
    await start();
    const t0 = performance.now();
    const key = await fetchKey(keyUrl);
    const keyFetchMs = performance.now() - t0;
    const keyStart = performance.now();
    await addKeyText(key);
    const keyAddMs = performance.now() - keyStart;

    const openStart = performance.now();
    let missReason = 'No file in OPFS yet.';
    await unregister(name);
    if (await fileSize(name) > 0) {
        await register(name);
        try {
            // Binding read_parquet authenticates the encrypted footer.
            await createView(name, view);
            return {
                hit: true, missReason: null, keyFetchMs, keyAddMs, openMs: performance.now() - openStart,
                downloadMs: 0, downloadBytes: 0, writeMs: 0, registerMs: 0, totalMs: performance.now() - t0
            };
        } catch (error) {
            missReason = error.message;
            await unregister(name);
        }
    }

    const openMs = performance.now() - openStart;
    const transfer = await replaceFromServer(name, fileUrl, view);
    return { hit: false, missReason, keyFetchMs, keyAddMs, openMs, ...transfer, totalMs: performance.now() - t0 };
});

/** Downloads a fresh extract and rebinds the view to the replacement OPFS file. */
export const refreshLedger = serialized(async ({ name, fileUrl, view = 'ledger' }) => {
    await start();
    const t0 = performance.now();
    const transfer = await replaceFromServer(name, fileUrl, view);
    return { ...transfer, totalMs: performance.now() - t0 };
});

async function replaceFromServer(name, url, view) {
    const t0 = performance.now();
    const response = await fetchExtract(url);
    if (!response.body) throw new Error('The extract response has no body.');
    const downloadMs = performance.now() - t0;

    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(name, { create: true });
    const dropStart = performance.now();
    const wasRegistered = registered.has(name);
    await unregister(name);
    const dropMs = performance.now() - dropStart;

    const writeStart = performance.now();
    try {
        // pipeTo closes the writable on success and aborts on a transfer error. OPFS commits on close.
        await response.body.pipeTo(await handle.createWritable());
    } catch (error) {
        if (wasRegistered) await registerHandle(name, handle);
        throw error;
    }
    const downloadBytes = (await handle.getFile()).size;
    const writeMs = performance.now() - writeStart;

    const registerStart = performance.now();
    await registerHandle(name, handle);
    try {
        await createView(name, view);
    } catch (error) {
        await unregister(name);
        throw error;
    }
    return { downloadBytes, downloadMs, dropMs, writeMs, registerMs: performance.now() - registerStart };
}

/**
 * Decrypts everything once into an in-memory table: later queries on `table` read DuckDB's own
 * columnar copy instead of decrypting again. The plaintext then lives in DuckDB's memory, not on disk.
 */
export const loadIntoMemory = serialized(async ({ view = 'ledger', table = 'ledger_memory' } = {}) => {
    const t0 = performance.now();
    await conn.query(`CREATE OR REPLACE TABLE ${table} AS SELECT * FROM ${view}`);
    return performance.now() - t0;
});

/** Drops the in-memory copy, if there is one. */
export const dropMemoryTable = serialized(async (table = 'ledger_memory') => {
    if (conn) await conn.query(`DROP TABLE IF EXISTS ${table}`);
});

/** Shuts DuckDB down: the only way to drop the key. Call on sign-out. The file stays in OPFS, encrypted. */
export const terminate = serialized(async () => {
    if (db) await db.terminate();
    db = conn = version = null;
    registered.clear();
});

/**
 * Runs SQL on the app's connection. Returns { columns, rows, ms } with rows as arrays of plain
 * JSON values (BIGINT becomes a number when it fits, otherwise a string), ready for .NET interop.
 * Cast DECIMAL columns to VARCHAR in the SQL to keep them exact.
 */
export const query = serialized(async sql => {
    const t0 = performance.now();
    const table = await conn.query(sql);
    const ms = performance.now() - t0;
    const columns = table.schema.fields.map(f => f.name);
    const rows = table.toArray().map(row => columns.map(c => plain(row[c])));
    return { columns, rows, ms };
});

// ---- The steps, for apps that need them one by one -------------------------------------------

/** Fetches the user's key (base64 text, no-store) and adds it to this DuckDB instance. */
export async function addKey(keyUrl) {
    await addKeyText(await fetchKey(keyUrl));
}

async function fetchKey(keyUrl) {
    const response = await fetch(keyUrl, { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error(`Key request failed: ${response.status}`);
    return (await response.text()).trim();
}

async function addKeyText(key) {
    // Checked before it goes into SQL: nothing but base64 of 32 bytes, so the PRAGMA can't be
    // malformed (a failing query is printed to the console by DuckDB's worker, SQL excerpt included).
    if (!BASE64_KEY.test(key)) throw new Error('The key is not base64 of 32 bytes.');
    await conn.query(`PRAGMA add_parquet_key('${KEY_NAME}', '${key}')`);
}

/** Registers the OPFS file with DuckDB. DuckDB keeps a sync access handle open: the file is locked until dropFile. */
export async function register(name) {
    const handle = await (await navigator.storage.getDirectory()).getFileHandle(name);
    await registerHandle(name, handle);
}

async function registerHandle(name, handle) {
    await db.registerFileHandle(name, handle, duckdb.DuckDBDataProtocol.BROWSER_FSACCESS, true);
    registered.add(name);
}

/** Releases the file and its lock (dropFile). Queries on the view fail until it is registered again. */
export async function unregister(name) {
    if (!registered.has(name)) return;
    await db.dropFile(name);
    registered.delete(name);
}

/** The view app SQL uses. Creating it reads (and decrypts) the footer; every query decrypts the pages it reads. */
export async function createView(name, view = 'ledger') {
    await conn.query(`CREATE OR REPLACE VIEW ${view} AS SELECT * FROM read_parquet('${name}', encryption_config = {footer_key: '${KEY_NAME}'})`);
}

/** Downloads the encrypted file. The response is no-store, so the browser keeps no copy in its HTTP cache. */
export async function download(url) {
    const response = await fetchExtract(url);
    return new Uint8Array(await response.arrayBuffer());
}

async function fetchExtract(url) {
    const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error(`Download failed: ${response.status}`);
    return response;
}

/** Writes the bytes to OPFS exactly as they are. Throws NoModificationAllowedError while DuckDB has the file registered. */
export async function writeFile(name, bytes) {
    const root = await navigator.storage.getDirectory();
    const writable = await (await root.getFileHandle(name, { create: true })).createWritable();
    try {
        await writable.write(bytes);
        await writable.close();
    } catch (e) {
        await writable.abort().catch(() => { });
        throw e;
    }
}

/** Size of an OPFS file in bytes, or 0 if there is none. */
export async function fileSize(name) {
    try {
        return (await (await (await navigator.storage.getDirectory()).getFileHandle(name)).getFile()).size;
    } catch (e) {
        if (e.name === 'NotFoundError') return 0;
        throw e;
    }
}

/** For tests and diagnostics only. */
export function getDb() {
    return db;
}

/** For tests and diagnostics only. */
export function getConnection() {
    return conn;
}

function plain(value) {
    if (typeof value === 'bigint')
        return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
    if (value instanceof Date) return value.toISOString();
    if (value === undefined) return null;
    return value;
}
