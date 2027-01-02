// Mock MCP server used by the bridge feasibility spikes.
// - stdio mode: `node mock-mcp-server.mjs --stdio`
// - Streamable HTTP mode: `node mock-mcp-server.mjs --http <port>`
// Exposes one main tool (default `dsh_run_code`, override with
// MOCK_MCP_TOOL_NAME, e.g. `run_code`) plus a tiny `ping` tool and logs every
// JSON-RPC message so the spike can inspect naming, auth and _meta handling.
// Env:
//   MOCK_MCP_LOG    append JSONL message log to this file
//   MOCK_MCP_TOKEN  expected bearer token (HTTP mode); stdio mode reports whether it is set
//   MOCK_MCP_NAME   file label in logs
//   MOCK_MCP_TOOL_NAME  main tool name (default dsh_run_code)
import { appendFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
const mode = args.includes('--http') ? 'http' : 'stdio';
const httpPort = mode === 'http' ? Number(args[args.indexOf('--http') + 1] || 0) : 0;
const LOG = process.env.MOCK_MCP_LOG || '';
const TOKEN = process.env.MOCK_MCP_TOKEN || '';
const NAME = process.env.MOCK_MCP_NAME || `mock-${process.pid}`;
const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

function log(entry) {
  const line = JSON.stringify({ t: Date.now(), name: NAME, pid: process.pid, mode, ...entry });
  if (LOG) { try { appendFileSync(LOG, line + '\n'); } catch { /* ignore */ } }
}

const MAIN_TOOL = process.env.MOCK_MCP_TOOL_NAME || 'dsh_run_code';
const TOOLS = [
  {
    name: MAIN_TOOL,
    description: 'Mock DSH run_code gateway tool.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Code to run' },
        description: { type: 'string' },
        timeoutMs: { type: 'number' },
      },
      required: ['code'],
      additionalProperties: false,
    },
  },
  {
    name: 'ping',
    description: 'Return pong.',
    inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
  },
];

function handleRpc(msg) {
  const { id, method, params } = msg;
  if (id === undefined) {
    // Notification (notifications/initialized, notifications/cancelled ...)
    log({ dir: 'in', kind: 'notification', method, params });
    return { kind: 'notification', method, params };
  }
  log({ dir: 'in', kind: 'request', id, method, params });
  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0];
    return {
      kind: 'response',
      msg: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false }, prompts: { listChanged: false } },
          serverInfo: { name: 'dsh-mock-gateway', version: '0.0.1' },
          instructions: 'Mock DSH gateway instructions for spike.',
        },
      },
    };
  }
  if (method === 'tools/list') {
    return { kind: 'response', msg: { jsonrpc: '2.0', id, result: { tools: TOOLS } } };
  }
  if (method === 'tools/call') {
    const tool = params?.name;
    const a = params?.arguments || {};
    let text;
    if (tool === MAIN_TOOL) {
      const code = String(a.code ?? '');
      text = `MOCK_RUN_CODE_OK codeLen=${code.length} desc=${JSON.stringify(a.description ?? null)} token=${TOKEN ? `present:${TOKEN.length}` : 'absent'} first=${JSON.stringify(code.slice(0, 60))}`;
    } else if (tool === 'ping') {
      text = `pong:${a.value ?? ''}`;
    } else {
      return { kind: 'response', msg: { jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool: ${tool}` } } };
    }
    return {
      kind: 'response',
      msg: {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text }], isError: false },
      },
    };
  }
  if (method === 'ping') return { kind: 'response', msg: { jsonrpc: '2.0', id, result: {} } };
  if (method === 'resources/list') return { kind: 'response', msg: { jsonrpc: '2.0', id, result: { resources: [] } } };
  if (method === 'resources/templates/list') return { kind: 'response', msg: { jsonrpc: '2.0', id, result: { resourceTemplates: [] } } };
  if (method === 'prompts/list') return { kind: 'response', msg: { jsonrpc: '2.0', id, result: { prompts: [] } } };
  if (method === 'logging/setLevel') return { kind: 'response', msg: { jsonrpc: '2.0', id, result: {} } };
  // Includes server/discover (2026-07-28 probe): reject so the client falls back to legacy initialize.
  return { kind: 'response', msg: { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } } };
}

if (mode === 'stdio') {
  log({ dir: 'lifecycle', event: 'spawn', tokenLength: TOKEN.length });
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { log({ dir: 'in', kind: 'parse-error', line: line.slice(0, 200) }); continue; }
      const out = Array.isArray(msg) ? msg.map(handleRpc) : [handleRpc(msg)];
      for (const o of out) {
        if (o.kind === 'response') {
          log({ dir: 'out', kind: 'response', id: o.msg.id, isError: !!o.msg.error });
          process.stdout.write(JSON.stringify(o.msg) + '\n');
        }
      }
    }
  });
  process.stdin.on('end', () => { log({ dir: 'lifecycle', event: 'stdin-end' }); process.exit(0); });
  log({ dir: 'lifecycle', event: 'ready' });
} else {
  const sessions = new Set();
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const auth = req.headers['authorization'] || '';
    log({ dir: 'http', method: req.method, path: url.pathname, auth: auth ? `len=${auth.length}` : 'none', sessionIdHeader: req.headers['mcp-session-id'] || null, accept: req.headers['accept'] || null, protocolHeader: req.headers['mcp-protocol-version'] || null });
    if (url.pathname !== '/mcp') { res.writeHead(404); res.end('not found'); return; }
    if (TOKEN && auth !== `Bearer ${TOKEN}`) { res.writeHead(401, { 'content-type': 'text/plain' }); res.end('unauthorized'); return; }
    if (req.method === 'GET') { res.writeHead(405); res.end('no sse stream'); return; }
    if (req.method === 'DELETE') {
      const sid = req.headers['mcp-session-id'];
      if (sid) sessions.delete(String(sid));
      res.writeHead(200); res.end(); return;
    }
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let msg;
      try { msg = JSON.parse(body); } catch { res.writeHead(400); res.end('bad json'); return; }
      const list = Array.isArray(msg) ? msg : [msg];
      const responses = [];
      for (const m of list) {
        const o = handleRpc(m);
        if (o.kind === 'response') responses.push(o.msg);
      }
      const headers = { 'content-type': 'application/json' };
      // Assign an MCP session id on initialize.
      if (list.some((m) => m.method === 'initialize')) {
        const sid = randomUUID();
        sessions.add(sid);
        headers['mcp-session-id'] = sid;
      }
      if (responses.length === 0) { res.writeHead(202, headers); res.end(); return; }
      res.writeHead(200, headers);
      res.end(JSON.stringify(responses.length === 1 ? responses[0] : responses));
    });
  });
  server.listen(httpPort, '127.0.0.1', () => {
    const port = server.address().port;
    log({ dir: 'lifecycle', event: 'http-listening', port, tokenLength: TOKEN.length });
    if (process.env.MOCK_MCP_PORT_FILE) writeFileSync(process.env.MOCK_MCP_PORT_FILE, String(port), 'utf8');
    console.log(`MOCK_MCP_HTTP http://127.0.0.1:${port}/mcp`);
  });
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}
