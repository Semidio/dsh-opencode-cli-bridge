// Convert downloaded docs to readable text (strip tags, decode entities, keep paragraphs/code).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const decode = (s) => s
  .replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  .replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
for (const f of readdirSync(dir).filter((x) => x.endsWith('.md') && x.startsWith('opencode-'))) {
  const raw = readFileSync(resolve(dir, f), 'utf8');
  if (!raw.includes('<html')) continue;
  let s = raw
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<svg[\s\S]*?<\/svg>/gi, '');
  // Preserve code blocks and line breaks
  s = s.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, code) => '\n```\n' + code + '\n```\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/p>|<\/li>|<\/h[1-6]>|<\/tr>|<\/div>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decode(s).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  writeFileSync(resolve(dir, f.replace(/\.md$/, '.txt')), s, 'utf8');
  console.log(f, '->', f.replace(/\.md$/, '.txt'), s.length);
}
