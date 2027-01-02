// 将手写的 Client 模块（src/client.js）复制到 lib/client.js，随包发布。
import { cpSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
mkdirSync(resolve(root, 'lib'), { recursive: true });
cpSync(resolve(root, 'src', 'client.js'), resolve(root, 'lib', 'client.js'));
console.log('copied src/client.js -> lib/client.js');
