// DuckDB decrypts the requested Parquet pages inside its worker. Only the encrypted
// extract persists in OPFS. Call terminate() before signing out or switching users.
import * as duckdb from '../lib/duckdb/duckdb.mjs';

const KEY_NAME = 'ledger_key';
const DEFAULTS = {
    name: 'ledger.parquet',
    fileUrl: 'api/ledger.parquet',
    keyUrl: 'api/parquet-key',
    view: 'ledger'
};
const BASE64_KEY = /^[A-Za-z0-9+/]{43}=$/; // exactly 32 bytes

let db = null;   // AsyncDuckDB
let conn = null; // its connection
let version = null;
let requests = new AbortController();
const registered = new Set(); // Files locked by DuckDB
const memoryTables = new Set(); // Only copies created by loadIntoMemory()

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

/** Install the current user's key and open an existing extract or download a replacement. */
export const openLedger = serialized(async (options = {}) => {
    const { name, fileUrl, keyUrl, view } = { ...DEFAULTS, ...options };
    if (!navigator.storage?.getDirectory)
        throw new Error('OPFS is unavailable. Use a supported browser over HTTPS or localhost.');
    await start();
    const t0 = performance.now();
    let keyFetchMs;
    try {
        const key = await fetchKey(keyUrl);
        keyFetchMs = performance.now() - t0;
        await clearMemoryTables();
        await addKeyText(key);
    } catch (error) {
        // A failed identity check must not leave the previous user's key usable.
        await shutdown();
        throw error;
    }
    const openStart = performance.now();
    const timings = { version, keyFetchMs, keyAddMs: openStart - t0 - keyFetchMs };

    let missReason = 'No file in OPFS yet.';
    if (await fileSize(name) > 0) {
        if (!registered.has(name)) await register(name);
        const error = await bindView(name, view);
        if (!error) {
            return {
                ...timings, hit: true, missReason: null, openMs: performance.now() - openStart,
                downloadMs: 0, downloadBytes: 0, writeMs: 0, registerMs: 0, totalMs: performance.now() - t0
            };
        }
        missReason = error.message;
    }

    const openMs = performance.now() - openStart;
    const transfer = await replaceFromServer(name, fileUrl, view);
    return { ...timings, hit: false, missReason, openMs, ...transfer, totalMs: performance.now() - t0 };
});

/** Refresh the open ledger using the key already installed in the worker. */
export const refreshLedger = serialized(async (options = {}) => {
    const { name, fileUrl, view } = { ...DEFAULTS, ...options };
    if (!conn) throw new Error('Call openLedger() before refreshing.');
    const t0 = performance.now();
    const transfer = await replaceFromServer(name, fileUrl, view);
    return { ...transfer, totalMs: performance.now() - t0 };
});

// Reject HTML, plaintext Parquet and empty responses before committing anything to storage.
// A chunk boundary can occur anywhere in the four-byte encrypted Parquet signature.
function encryptedParquetStream(body) {
    const magic = 'PARE';
    let offset = 0;
    return body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
            for (let i = 0; i < chunk.length && offset < magic.length; i++) {
                if (chunk[i] !== magic.charCodeAt(offset++))
                    throw new Error('Expected an encrypted Parquet download (PARE).');
            }
            controller.enqueue(chunk);
        },
        flush() {
            if (offset < magic.length) throw new Error('Incomplete Parquet download.');
        }
    }));
}

// Keep the working file registered while the download runs. Binding the candidate with
// LIMIT 0 checks the encrypted footer without scanning or decrypting all the column pages.
async function stageExtract(handle, body) {
    const writable = await handle.createWritable();
    await encryptedParquetStream(body).pipeTo(writable);
    await registerHandle(handle.name, handle);
    try {
        await conn.query(`SELECT * FROM ${parquetSource(handle.name)} LIMIT 0`);
    } finally {
        await unregister(handle.name);
    }
    return handle.getFile();
}

// Return the binding error for the cache-miss report and always release an unusable file.
async function bindView(name, view) {
    try {
        await createView(name, view);
        return null;
    } catch (error) {
        await unregister(name);
        return error;
    }
}

async function replaceFromServer(name, url, view) {
    const t0 = performance.now();
    const response = await request(url, 'Download');
    if (response.status !== 200 || !response.body) throw new Error('Expected a complete Parquet response.');
    const downloadMs = performance.now() - t0;
    const root = await navigator.storage.getDirectory();
    const temporary = await root.getFileHandle(`ledger-${crypto.randomUUID()}.parquet`, { create: true });
    try {
        const writeStart = performance.now();
        const file = await stageExtract(temporary, response.body);
        const dropStart = performance.now();
        const wasRegistered = registered.has(name);
        await unregister(name);
        const dropMs = performance.now() - dropStart;
        try {
            // Browsers without OPFS move() can commit the validated File through a writable.
            if (temporary.move) await temporary.move(name);
            else await writeFile(name, file);
        } catch (error) {
            if (wasRegistered) await register(name);
            throw error;
        }
        const registerStart = performance.now();
        await clearMemoryTables();
        await register(name);
        const error = await bindView(name, view);
        if (error) throw error;
        return {
            downloadBytes: file.size, downloadMs, dropMs, writeMs: registerStart - writeStart - dropMs,
            registerMs: performance.now() - registerStart
        };
    } finally {
        // move() renames the handle itself. Only delete a file that is still staged.
        if (temporary.name !== name) await root.removeEntry(temporary.name);
    }
}

/**
 * Decrypts everything once into an in-memory table: later queries on `table` read DuckDB's own
 * columnar copy instead of decrypting again. The plaintext then lives in DuckDB's memory, not on disk.
 */
export const loadIntoMemory = serialized(async ({ view = 'ledger', table = 'ledger_memory' } = {}) => {
    const t0 = performance.now();
    await conn.query(`CREATE OR REPLACE TABLE ${identifier(table)} AS SELECT * FROM ${identifier(view)}`);
    memoryTables.add(table);
    return performance.now() - t0;
});

/** Drops the in-memory copy, if there is one. */
export const dropMemoryTable = serialized(dropTable);

async function dropTable(table = 'ledger_memory') {
    if (conn) await conn.query(`DROP TABLE IF EXISTS ${identifier(table)}`);
    memoryTables.delete(table);
}

async function clearMemoryTables() {
    for (const table of memoryTables) await dropTable(table);
}

// Interrupt a stalled transfer immediately, then let its cleanup finish before releasing the worker.
export function terminate() {
    requests.abort();
    return endSession();
}

const endSession = serialized(async () => {
    requests = new AbortController();
    await shutdown();
});

async function shutdown() {
    const instance = db;
    db = conn = version = null;
    registered.clear();
    memoryTables.clear();
    if (instance) await instance.terminate();
}

/**
 * Runs SQL on the app's connection. Returns { columns, rows, ms } with rows as arrays of plain
 * JSON values (BIGINT becomes a number when it fits, otherwise a string), ready for .NET interop.
 * Cast DECIMAL columns to VARCHAR in the SQL to keep them exact.
 */
export const query = serialized(async sql => {
    if (!conn) throw new Error('Call openLedger() or init() before querying.');
    const t0 = performance.now();
    const table = await conn.query(sql);
    const ms = performance.now() - t0;
    const columns = table.schema.fields.map(f => f.name);
    const rows = Array.from(table, row => columns.map(c => plain(row[c])));
    return { columns, rows, ms };
});

// ---- The steps, for apps that need them one by one -------------------------------------------

/** Fetches the user's key (base64 text, no-store) and adds it to this DuckDB instance. */
export async function addKey(keyUrl) {
    await addKeyText(await fetchKey(keyUrl));
}

async function fetchKey(keyUrl) {
    const response = await request(keyUrl, 'Key request');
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
    await conn.query(`CREATE OR REPLACE VIEW ${identifier(view)} AS SELECT * FROM ${parquetSource(name)}`);
}

function identifier(name) {
    return name.split('.').map(part => `"${part.replaceAll('"', '""')}"`).join('.');
}

function parquetSource(name) {
    return `read_parquet('${name.replaceAll("'", "''")}', encryption_config = {footer_key: '${KEY_NAME}'})`;
}

/** Downloads the encrypted file. The response is no-store, so the browser keeps no copy in its HTTP cache. */
export async function download(url) {
    const response = await request(url, 'Download');
    return new Uint8Array(await response.arrayBuffer());
}

async function request(url, label) {
    const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: requests.signal });
    if (!response.ok) throw new Error(`${label} failed: ${response.status}`);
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
        const root = await navigator.storage.getDirectory();
        const handle = await root.getFileHandle(name);
        return (await handle.getFile()).size;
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
