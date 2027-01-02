// Mock ACP agent (stands in for `opencode acp`): on session/prompt it calls the bridge's MCP run_code tool,
// then reports the tool result as its assistant text and ends the turn.
import { appendFileSync } from 'node:fs';
const LOG = process.env.MOCK_ACP_LOG || '';
const log = (e) => { if (LOG) { try { appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...e }) + '\n'); } catch { /* ignore */ } } };
let buf = '';
let nextId = 1;
const sessions = new Map();
const pending = new Map();
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
async function mcpPost(server, body) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  for (const h of server.headers || []) headers[h.name] = h.value;
  const res = await fetch(server.url, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { raw: text, status: res.status }; }
}
async function mcpCall(server, method, params) {
  const r = await mcpPost(server, { jsonrpc: '2.0', id: nextId++, method, params });
  return r.result !== undefined ? r.result : r;
}
function update(sessionId, u) { send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } }); }
async function handlePrompt(msg) {
  const { sessionId, prompt } = msg.params;
  const sess = sessions.get(sessionId) || {};
  log({ event: 'prompt', sessionId, prompt });
  if (process.env.MOCK_ACP_PROMPT_ERROR === '1') {
    const retryAfterMs = Number(process.env.MOCK_ACP_RETRY_AFTER_MS || '3978000');
    log({ event: 'prompt-error', sessionId, retryAfterMs });
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Internal error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.', data: { service: 'session', errorName: process.env.MOCK_ACP_ERROR_NAME || 'provider.free-limit', status: Number(process.env.MOCK_ACP_ERROR_STATUS || '429'), retryAfterMs } } });
    return;
  }
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MOCK: thinking about ' + JSON.stringify(prompt) + '\n' } });
  const mcp = (sess.mcpServers || [])[0];
  if (mcp) {
    const init = await mcpCall(mcp, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mock-acp', version: '1.0' } });
    log({ event: 'mcp-init', ok: init?.serverInfo !== undefined });
    await mcpPost(mcp, { jsonrpc: '2.0', method: 'notifications/initialized' });
    const list = await mcpCall(mcp, 'tools/list', {});
    log({ event: 'mcp-tools', tools: (list?.tools || []).map((t) => ({ name: t.name, description: t.description })) });
    const text = prompt.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    let code = 'inspect(' + JSON.stringify(text) + ');';
    if (process.env.MOCK_ACP_FALLBACK === '1') code = 'await tools.web_search({ "query": ' + JSON.stringify(text) + ' });';
    if (process.env.MOCK_ACP_CODE) code = process.env.MOCK_ACP_CODE;
    const result = await mcpCall(mcp, 'tools/call', { name: 'run_code', arguments: { code, description: 'mock run code' } });
    log({ event: 'mcp-call-result', result });
    const outText = (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\nMOCK-RESULT: ' + outText + '\n' } });
  }
  send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 } } });
}
async function handle(msg) {
  const { id, method, params } = msg;
  if (method === undefined) { if (pending.has(id)) { pending.get(id)(msg); pending.delete(id); } return; }
  log({ event: 'acp-in', method, id });
  if (method === 'initialize') { send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } }, authMethods: [] } }); return; }
  if (method === 'session/new' || method === 'session/resume') {
    const sid = params.sessionId || 'mock-oc-session-1';
    sessions.set(sid, { mcpServers: params.mcpServers || [], cwd: params.cwd });
    send({ jsonrpc: '2.0', id, result: { sessionId: sid, modes: { currentModeId: 'dsh', availableModes: [{ id: 'build', name: 'Build' }, { id: 'dsh', name: 'DSH' }] }, configOptions: [{ id: 'model', currentValue: '', options: [] }] } });
    return;
  }
  if (method === 'session/set_mode' || method === 'session/set_config_option') { log({ event: 'acp-set', method, params }); send({ jsonrpc: '2.0', id, result: {} }); return; }
  if (method === 'session/close') { send({ jsonrpc: '2.0', id, result: {} }); return; }
  if (method === 'session/prompt') { void handlePrompt(msg); return; }
  if (method === 'session/cancel') { log({ event: 'acp-cancel', params }); return; }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unknown ' + method } });
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { buf += chunk; let idx; while ((idx = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1); if (!line) continue; let msg; try { msg = JSON.parse(line); } catch { continue; } void handle(msg); } });
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
