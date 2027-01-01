// Fetch selected OpenCode v2.7.0 source files for reference.
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = resolve(dirname(fileURLToPath(import.meta.url)), 'opencode-src');
mkdirSync(dir, { recursive: true });
const ref = 'v2.7.0';
const files = process.argv.slice(2);
for (const f of files) {
  const out = resolve(dir, f.replace(/[\\/]/g, '__'));
  const url = `https://raw.githubusercontent.com/anomalyco/opencode/${ref}/${f}`;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'spike' } });
      const text = await res.text();
      if (res.ok) { writeFileSync(out, text, 'utf8'); console.log(`${res.status} ${f} (${text.length})`); break; }
      console.log(`${res.status} ${f} attempt ${attempt}`);
    } catch (e) {
      console.log(`ERR ${f} attempt ${attempt}: ${e.message}`);
      await new Promise((r) => setTimeout(r, 800 * attempt));
    }
  }
}
