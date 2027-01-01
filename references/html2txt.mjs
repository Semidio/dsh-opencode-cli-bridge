import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = dirname(fileURLToPath(import.meta.url));
for (const f of readdirSync(dir).filter((f) => f.endsWith('.md'))) {
  let h = readFileSync(join(dir, f), 'utf8');
  if (!h.trimStart().startsWith('<')) continue;
  h = h.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '');
  h = h.replace(/<[^>]+>/g, '\n');
  h = h.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ');
  h = h.replace(/\n[ \t]*\n+/g, '\n').replace(/[ \t]+\n/g, '\n');
  writeFileSync(join(dir, f.replace(/\.md$/, '.txt')), h, 'utf8');
  console.log(f, '->', f.replace(/\.md$/, '.txt'), h.length);
}
