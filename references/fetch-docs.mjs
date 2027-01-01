// Download OpenCode reference docs used by the v2 feasibility spikes.
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
mkdirSync(dir, { recursive: true });
const docs = ['acp', 'agents', 'permissions', 'policies', 'config', 'mcp-servers', 'cli'];
for (const name of docs) {
  const url = `https://opencode.ai/docs/${name}.md`;
  try {
    const res = await fetch(url);
    const text = await res.text();
    writeFileSync(resolve(dir, `opencode-${name}.md`), text, 'utf8');
    console.log(`${name}: ${res.status} ${text.length} bytes`);
  } catch (e) {
    console.log(`${name}: FAIL ${e.message}`);
  }
}
