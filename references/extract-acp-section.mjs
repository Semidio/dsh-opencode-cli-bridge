import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = dirname(fileURLToPath(import.meta.url));
const h = readFileSync(resolve(dir, 'opencode-acp.md'), 'utf8');
const sections = ['mcp-servers', 'permissions', 'questions'];
for (const name of sections) {
  const i = h.indexOf(`id="${name}"`);
  if (i < 0) { console.log('missing', name); continue; }
  const next = h.indexOf('<h3 ', i + 10);
  let s = h.slice(i, next > 0 ? next : i + 8000);
  s = s.replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, ' ');
  console.log(`\n===== ${name} =====\n${s.slice(0, 6000)}`);
}
