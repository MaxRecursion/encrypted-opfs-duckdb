// demoTools.js  (client: wwwroot/js/)
//
// Demo page helpers for looking at what is actually stored in OPFS and for tampering with it.
// Not part of the integration: a real app needs only duckdbOpfs.js.

import { download, query, register, unregister } from './duckdbOpfs.js';

const ACCOUNT_ID = /ACC-\d{5}/g; // values from the account column
const COLUMN_NAMES = ['entry_id', 'posting_date', 'account', 'cost_center', 'currency', 'amount'];

/** Describes the OPFS bytes and optionally compares this same read with the server's extract. */
export async function inspect(name, url) {
    const bytes = await readRaw(name);
    if (!bytes) return { name, exists: false };

    const identical = url ? await compareDownload(bytes, url) : undefined;
    const text = new TextDecoder('latin1').decode(bytes);
    const accounts = text.match(ACCOUNT_ID) ?? [];
    return {
        name,
        exists: true,
        sameAsDownload: identical,
        size: bytes.length,
        headHex: Array.from(bytes.subarray(0, 16), b => b.toString(16).padStart(2, '0')).join(' '),
        head: printable(text.slice(0, 4)),
        tail: printable(text.slice(-4)),
        par1: text.includes('PAR1'),
        accountIds: accounts.length,
        firstAccountId: accounts[0] ?? null,
        columnNames: COLUMN_NAMES.filter(c => text.includes(c)),
    };
}

/** Downloads the file again and compares it with the OPFS copy byte for byte (the server caches each user's extract). */
export async function sameAsDownload(name, url) {
    const stored = await readRaw(name);
    return stored !== null && compareDownload(stored, url);
}

async function compareDownload(stored, url) {
    const fresh = await download(url);
    return stored.length === fresh.length && stored.every((b, i) => b === fresh[i]);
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
    try {
        const handle = await (await navigator.storage.getDirectory()).getFileHandle(name);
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
    const handle = await fileHandle(name);
    if (!handle) return null;
    const file = await handle.getFile();
    if (!file.size) return null;
    const offset = Math.floor(file.size / 2);
    const [before] = new Uint8Array(await file.slice(offset, offset + 1).arrayBuffer());
    const after = before ^ 0x01;

    await unregister(name);
    let writable;
    try {
        writable = await handle.createWritable({ keepExistingData: true });
        await writable.write({ type: 'write', position: offset, data: Uint8Array.of(after) });
        await writable.close();
    } catch (error) {
        await writable?.abort().catch(() => {});
        throw error;
    } finally {
        await register(name);
    }
    return { offset, before, after, size: file.size };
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

async function fileHandle(name) {
    try {
        const root = await navigator.storage.getDirectory();
        return await root.getFileHandle(name);
    } catch (e) {
        if (e.name === 'NotFoundError') return null;
        throw e;
    }
}

async function readRaw(name) {
    const handle = await fileHandle(name);
    if (!handle) return null;
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
}

function firstLine(message) {
    return String(message).split('\n')[0];
}

function printable(s) {
    return s.replace(/[^\x20-\x7e]/g, '.');
}
