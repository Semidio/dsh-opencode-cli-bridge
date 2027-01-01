// Minimal ESM test runner: runs every test/unit/*.test.mjs with node --test.
import { spawnSync } from 'node:child_process';
import { readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
const dir = resolve(process.cwd(), process.argv[2] ?? 'test/unit');
if (!existsSync(dir)) { console.error('no test directory: ' + dir); process.exit(1); }
const files = readdirSync(dir).filter(f => f.endsWith('.test.mjs')).sort().map(f => join(dir, f));
if (files.length === 0) { console.error('no test files in ' + dir); process.exit(1); }
const r = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(r.status ?? 1);
