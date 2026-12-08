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
let starting = null;
const registered = new Set(); // OPFS files DuckDB holds open (and locked)

/** Starts DuckDB once. Safe to call repeatedly. Returns the DuckDB version, e.g. "v1.5.4". */
export function init() {
    starting ??= start().catch(e => { starting = null; throw e; });
    return starting;
}

async function start() {
    const base = new URL('../lib/duckdb/', import.meta.url);
    const worker = new Worker(new URL('duckdb-browser-eh.worker.js', base));
    // VoidLogger: DuckDB-WASM's loggers record the SQL of every query, and the key is in the SQL.
    const instance = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
    await instance.instantiate(new URL('duckdb-eh.wasm', base).href);
    const connection = await instance.connect();
    // DuckDB-WASM fetches the parquet extension on first use, from extensions.duckdb.org by default.
    // Load the copy this app serves (npm run build:duckdb) instead, so nothing comes from elsewhere.
    await connection.query(`SET custom_extension_repository = '${new URL('extensions', base).href}'`);
    await connection.query('LOAD parquet');
    // As in the Web Crypto proof of concept: no second copy of file data in DuckDB's external file
    // cache, so a refreshed file under the same name is always read again.
    await connection.query('SET GLOBAL enable_external_file_cache = false');
    db = instance;
    conn = connection;
    return (await conn.query('SELECT version() AS v')).toArray()[0].v;
}

/**
 * Opens the user's ledger: the file already in OPFS if this user's key can read it, otherwise a fresh
 * download, written to OPFS as is. Afterwards `SELECT ... FROM <view>` works. Returns what happened, timed.
 */
export async function openLedger({ name, fileUrl, keyUrl, view = 'ledger' }) {
    await init();
    const t0 = performance.now();
    let mark = t0;
    const lap = () => { const now = performance.now(), ms = now - mark; mark = now; return ms; };
    const result = { hit: false, missReason: null, keyFetchMs: 0, keyAddMs: 0, openMs: 0, downloadMs: 0, downloadBytes: 0, writeMs: 0, registerMs: 0, totalMs: 0 };

    const key = await fetchKey(keyUrl);
    result.keyFetchMs = lap();
    await addKeyText(key);
    result.keyAddMs = lap();

    await unregister(name); // opening again in the same session: release the file first
    if (await fileSize(name) > 0) {
        await register(name);
        try {
            // Creating the view reads the footer, so another user's file or a rotated key fails right here.
            await createView(name, view);
            await conn.query(`SELECT COUNT(*) FROM ${view}`);
            result.hit = true;
        } catch (e) {
            result.missReason = e.message; // e.g. another user's file: "Computed AES tag differs from read AES tag"
            await unregister(name);
        }
        result.openMs = lap();
    } else {
        result.missReason = 'No file in OPFS yet.';
    }

    if (!result.hit) {
        const bytes = await download(fileUrl);
        result.downloadMs = lap();
        result.downloadBytes = bytes.length;
        await writeFile(name, bytes);
        result.writeMs = lap();
        await register(name);
        await createView(name, view);
        await conn.query(`SELECT COUNT(*) FROM ${view}`);
        result.registerMs = lap();
    }

    result.totalMs = performance.now() - t0;
    return result;
}

/**
 * Replaces the file with a fresh download. The registered file is locked, so: drop it, overwrite it,
 * register it again. The view reads the new file on its next query.
 */
export async function refreshLedger({ name, fileUrl, view = 'ledger' }) {
    await init();
    const t0 = performance.now();
    const bytes = await download(fileUrl);
    const downloadMs = performance.now() - t0;

    let t = performance.now();
    await unregister(name);
    const dropMs = performance.now() - t;

    t = performance.now();
    await writeFile(name, bytes);
    const writeMs = performance.now() - t;

    t = performance.now();
    await register(name);
    await createView(name, view);
    await conn.query(`SELECT COUNT(*) FROM ${view}`);
    const registerMs = performance.now() - t;

    return { downloadBytes: bytes.length, downloadMs, dropMs, writeMs, registerMs, totalMs: performance.now() - t0 };
}

/**
 * Decrypts everything once into an in-memory table: later queries on `table` read DuckDB's own
 * columnar copy instead of decrypting again. The plaintext then lives in DuckDB's memory, not on disk.
 */
export async function loadIntoMemory({ view = 'ledger', table = 'ledger_memory' } = {}) {
    const t0 = performance.now();
    await conn.query(`CREATE OR REPLACE TABLE ${table} AS SELECT * FROM ${view}`);
    return performance.now() - t0;
}

/** Drops the in-memory copy, if there is one. */
export async function dropMemoryTable(table = 'ledger_memory') {
    if (conn) await conn.query(`DROP TABLE IF EXISTS ${table}`);
}

/** Shuts DuckDB down: the only way to drop the key. Call on sign-out. The file stays in OPFS, encrypted. */
export async function terminate() {
    const instance = db;
    db = conn = starting = null;
    registered.clear();
    if (instance) await instance.terminate();
}

/**
 * Runs SQL on the app's connection. Returns { columns, rows, ms } with rows as arrays of plain
 * JSON values (BIGINT becomes a number when it fits, otherwise a string), ready for .NET interop.
 * Cast DECIMAL columns to VARCHAR in the SQL to keep them exact.
 */
export async function query(sql) {
    const t0 = performance.now();
    const table = await conn.query(sql);
    const ms = performance.now() - t0;
    const columns = table.schema.fields.map(f => f.name);
    const rows = table.toArray().map(row => columns.map(c => plain(row[c])));
    return { columns, rows, ms };
}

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
    await db.registerFileHandle(name, handle, duckdb.DuckDBDataProtocol.BROWSER_FSACCESS, true);
    registered.add(name);
}

/** Releases the file and its lock (dropFile). Queries on the view fail until it is registered again. */
export async function unregister(name) {
    if (!registered.delete(name)) return;
    await db.dropFile(name);
}

/** The view app SQL uses. Creating it reads (and decrypts) the footer; every query decrypts the pages it reads. */
export async function createView(name, view = 'ledger') {
    await conn.query(`CREATE OR REPLACE VIEW ${view} AS SELECT * FROM read_parquet('${name}', encryption_config = {footer_key: '${KEY_NAME}'})`);
}

/** Downloads the encrypted file. The response is no-store, so the browser keeps no copy in its HTTP cache. */
export async function download(url) {
    const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error(`Download failed: ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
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
