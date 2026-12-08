// demoTools.js  (client: wwwroot/js/)
//
// Demo page helpers for looking at what is actually stored in OPFS and for tampering with it.
// Not part of the integration: a real app needs only duckdbOpfs.js.

import { download, query, register, unregister } from './duckdbOpfs.js';

const ACCOUNT_ID = /ACC-\d{5}/g; // values from the account column
const COLUMN_NAMES = ['entry_id', 'posting_date', 'account', 'cost_center', 'currency', 'amount'];

/** Describes the raw bytes of an OPFS file: size, first bytes, magic numbers and readable text. */
export async function inspect(name) {
    const bytes = await readRaw(name); // reading works while DuckDB has the file registered; writing doesn't
    if (!bytes) return { name, exists: false };

    const text = latin1(bytes);
    return {
        name,
        exists: true,
        size: bytes.length,
        headHex: Array.from(bytes.subarray(0, 16), b => b.toString(16).padStart(2, '0')).join(' '),
        head: printable(text.slice(0, 4)),
        tail: printable(text.slice(-4)),
        par1: text.includes('PAR1'),
        accountIds: (text.match(ACCOUNT_ID) ?? []).length,
        firstAccountId: text.match(/ACC-\d{5}/)?.[0] ?? null,
        columnNames: COLUMN_NAMES.filter(c => text.includes(c)),
    };
}

/** Downloads the file again and compares it with the OPFS copy byte for byte (the server caches each user's extract). */
export async function sameAsDownload(name, url) {
    const [stored, fresh] = await Promise.all([readRaw(name), download(url)]);
    return stored !== null && stored.length === fresh.length && stored.every((b, i) => b === fresh[i]);
}

/** What DuckDB says about the file without the key: it can't even read the schema. */
export async function readWithoutKey(name) {
    try {
        await query(`SELECT * FROM parquet_schema('${name}')`);
        return 'Read without a key.';
    } catch (e) {
        return firstLine(e.message);
    }
}

/** Tries to open the registered file for writing, without changing it. Returns the error name, or null. */
export async function tryWriteWhileRegistered(name) {
    const handle = await (await navigator.storage.getDirectory()).getFileHandle(name);
    try {
        const writable = await handle.createWritable({ keepExistingData: true });
        await writable.abort();
        return null;
    } catch (e) {
        return e.name;
    }
}

/**
 * Flips one bit in the middle of the file, as if someone had edited it. The file is locked while
 * registered, so: dropFile, flip, register again. Returns what changed.
 */
export async function flipOneBit(name) {
    const bytes = await readRaw(name);
    if (!bytes) return null;
    const offset = Math.floor(bytes.length / 2);
    const before = bytes[offset];
    bytes[offset] ^= 0x01;
    await unregister(name);
    await writeRaw(name, bytes);
    await register(name);
    return { offset, before, after: bytes[offset], size: bytes.length };
}

/** Reads every value of each column, one column per query. Returns which columns read and which failed. */
export async function checkColumns(view = 'ledger') {
    const results = [];
    for (const column of COLUMN_NAMES) {
        try {
            await query(`SELECT COUNT(*), SUM(hash(${column})) FROM ${view}`);
            results.push({ column, ok: true, error: null });
        } catch (e) {
            results.push({ column, ok: false, error: firstLine(e.message) });
        }
    }
    return results;
}

async function readRaw(name) {
    try {
        const root = await navigator.storage.getDirectory();
        return new Uint8Array(await (await (await root.getFileHandle(name)).getFile()).arrayBuffer());
    } catch (e) {
        if (e.name === 'NotFoundError') return null;
        throw e;
    }
}

async function writeRaw(name, bytes) {
    const root = await navigator.storage.getDirectory();
    const writable = await (await root.getFileHandle(name, { create: true })).createWritable();
    await writable.write(bytes);
    await writable.close();
}

function firstLine(message) {
    return String(message).split('\n')[0];
}

function printable(s) {
    return s.replace(/[^\x20-\x7e]/g, '.');
}

function latin1(bytes) {
    // One char per byte, so string offsets match byte offsets. Chunked to stay within call-stack limits.
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000)
        s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return s;
}
