// Bundles DuckDB-WASM into src/Client/wwwroot/lib/duckdb so the app needs no CDN.
//
//   npm ci && npm run build:duckdb
//
// Output (gitignored, regenerate after a fresh clone or a version bump):
//   duckdb.mjs                   ES module with AsyncDuckDB (apache-arrow bundled in)
//   duckdb-browser-eh.worker.js  the DuckDB worker
//   duckdb-eh.wasm               DuckDB itself (exception-handling build)
//   extensions/<DuckDB version>/wasm_eh/parquet.duckdb_extension.wasm
//                                the parquet extension. DuckDB-WASM doesn't include it: on first use it
//                                fetches it from extensions.duckdb.org. duckdbOpfs.js loads this copy from
//                                the app's own origin instead. Downloaded once from extensions.duckdb.org
//                                here, and checked against the pinned SHA-256 below.

import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The DuckDB version inside @duckdb/duckdb-wasm 1.33.1-dev57.0, and the parquet extension built for it.
const DUCKDB_VERSION = 'v1.5.4';
const EXTENSIONS = {
    parquet: '4845705bbd69fc9ad52878d96a505c73cae4a6c509822079cc2413e5eb437f95',
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = path.join(root, 'node_modules', '@duckdb', 'duckdb-wasm');
const dist = path.join(pkgDir, 'dist');
const out = path.join(root, 'src', 'Client', 'wwwroot', 'lib', 'duckdb');

const { version } = JSON.parse(await readFile(path.join(pkgDir, 'package.json'), 'utf8'));
const pinned = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).devDependencies['@duckdb/duckdb-wasm'];
if (version !== pinned) {
    console.error(`Installed @duckdb/duckdb-wasm ${version} does not match the pinned ${pinned}. Run npm ci.`);
    process.exit(1);
}

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

await build({
    entryPoints: [path.join(root, 'scripts', 'duckdb-entry.mjs')],
    outfile: path.join(out, 'duckdb.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    legalComments: 'eof',
    logLevel: 'warning',
});

for (const file of ['duckdb-browser-eh.worker.js', 'duckdb-eh.wasm']) {
    await copyFile(path.join(dist, file), path.join(out, file));
}

const extensionDir = path.join(out, 'extensions', DUCKDB_VERSION, 'wasm_eh');
await mkdir(extensionDir, { recursive: true });
const extensionFiles = [];
for (const [name, sha256] of Object.entries(EXTENSIONS)) {
    const url = `https://extensions.duckdb.org/${DUCKDB_VERSION}/wasm_eh/${name}.duckdb_extension.wasm`;
    const response = await fetch(url);
    if (!response.ok) {
        console.error(`Download failed: ${url} (${response.status})`);
        process.exit(1);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== sha256) {
        console.error(`${url} has SHA-256 ${actual}, expected ${sha256}. Not using it.`);
        process.exit(1);
    }
    const file = path.join('extensions', DUCKDB_VERSION, 'wasm_eh', `${name}.duckdb_extension.wasm`);
    await writeFile(path.join(out, file), bytes);
    extensionFiles.push(file);
}

for (const file of ['duckdb.mjs', 'duckdb-browser-eh.worker.js', 'duckdb-eh.wasm', ...extensionFiles]) {
    const { size } = await stat(path.join(out, file));
    console.log(`${file.padEnd(28)} ${(size / 1024 / 1024).toFixed(1).padStart(6)} MB`);
}
console.log(`DuckDB-WASM ${version} -> ${path.relative(root, out)}`);
