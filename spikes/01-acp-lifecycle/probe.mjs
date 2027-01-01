// Spike 01a: minimal ACP handshake probe against `opencode acp`.
// Usage: node probe.mjs
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const workdir = resolve(__dirname, 'workdir');
mkdirSync(workdir, { recursive: true });

const OPENCODE = process.env.OPENCODE_BIN || 'C:\\Users\\Semidio\\scoop\\shims\\opencode.exe';
const t0 = Date.now();
const child = spawn(OPENCODE, ['acp'], {
  cwd: workdir,
  env: { ...process.env, NO_COLOR: '1' },
  stdio: ['pipe', 'pipe', 'pipe'],
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => process.stderr.write(`[stderr ${Date.now() - t0}ms] ${d}`));

let buf = '';
const pending = new Map();
let nextId = 1;
const events = [];
child.stdout.setEncoding('utf8');
child.stdout.on('data', (d) => {
  buf += d;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).replace(/\r$/, '').trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { console.log('[non-json]', line); continue; }
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p.resolve(msg); } else console.log('[orphan-response]', JSON.stringify(msg));
    } else if (msg.method) {
      events.push({ t: Date.now() - t0, msg });
      console.log(`[msg ${Date.now() - t0}ms]`, JSON.stringify(msg).slice(0, 2000));
      if (msg.method === 'session/request_permission' && msg.id !== undefined) {
        // Probe: always pick the first option or cancel, log options.
        const opts = msg.params?.options ?? [];
        const pick = opts.find((o) => o.kind === 'allow_once') ?? opts[0];
        send({ jsonrpc: '2.0', id: msg.id, result: pick ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : { outcome: { outcome: 'cancelled' } } });
      }
    } else {
      console.log('[unhandled]', JSON.stringify(msg).slice(0, 1000));
    }
  }
});

function send(obj) {
  child.stdin.write(JSON.stringify(obj) + '\n');
}
function request(method, params, timeoutMs = 30000) {
  return new Promise((resolveReq, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout ${method}`)); }, timeoutMs);
    pending.set(id, {
      resolve: (m) => { clearTimeout(timer); if (m.error) reject(new Error(`${method}: ${JSON.stringify(m.error)}`)); else resolveReq(m.result); },
    });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

async function main() {
  console.log('[init] spawning', OPENCODE);
  const init = await request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
    clientInfo: { name: 'dsh-opencode-bridge-next-spike', version: '0.0.1' },
  });
  console.log(`[init ${Date.now() - t0}ms]`, JSON.stringify(init, null, 2));
  const sess = await request('session/new', { cwd: workdir, mcpServers: [] });
  console.log(`[session/new ${Date.now() - t0}ms]`, JSON.stringify(sess, null, 2));
  child.stdin.end();
  const code = await new Promise((r) => child.once('exit', (c, s) => r({ c, s })));
  console.log(`[exit ${Date.now() - t0}ms]`, JSON.stringify(code));
}
main().catch((e) => { console.error('[probe error]', e); child.kill(); process.exitCode = 1; });
