// Build an npm-installable tarball (package/ top-level) without npm: node scripts/pack.mjs [version]
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
const root = resolve(process.cwd());
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = process.argv[2] ?? pkg.version;
const stage = join(root, '.pack');
const out = join(root, `dsh-opencode-bridge-next-${version}.tgz`);
rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, 'package'), { recursive: true });
for (const item of ['package.json', 'cordis.patch.yml', 'README.md', 'CHANGELOG.md', 'LICENSE']) cpSync(join(root, item), join(stage, 'package', item));
cpSync(join(root, 'lib'), join(stage, 'package', 'lib'), { recursive: true });
rmSync(out, { force: true });
const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
execFileSync(tar, ['-czf', out, '-C', stage, 'package'], { stdio: 'inherit' });
rmSync(stage, { recursive: true, force: true });
console.log('packed', out);
