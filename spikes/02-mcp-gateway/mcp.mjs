// Spike 02: pass an ACP stdio or HTTP MCP server ("DSH gateway" mock) through
// session/new and session/resume, and observe how OpenCode exposes and calls
// the dsh_run_code tool.
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { AcpProcess, delay } from '../lib/acp-client.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const workdir = resolve(__dirname, 'workdir');
mkdirSync(workdir, { recursive: true });
mkdirSync(resolve(workdir, '.keep'), { recursive: true });
const MOCK = resolve(__dirname, '..', 'lib', 'mock-mcp-server.mjs');

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const runDir = resolve(__dirname, 'results', runId);
mkdirSync(runDir, { recursive: true });

const MODEL = process.env.SPIKE_MODEL || 'opencode/deepseek-v4.1-flash-free';
const SERVER_NAME = process.env.SPIKE_MCP_NAME || 'dsh';
const TRANSPORTS = (process.env.SPIKE_TRANSPORTS || 'stdio,http').split(',');
const summary = { runId, model: MODEL, serverName: SERVER_NAME, workdir, transports: {} };
const writeSummary = () => writeFileSync(resolve(runDir, 'summary.json'), JSON.stringify(summary, null, 2));

const textOf = (updates) => updates.filter((u) => u.kind === 'agent_message_chunk').map((u) => u.text || '').join('');
const errShape = (e) => ({ message: e?.message, rpc: e?.rpc });
const firstLines = (s, n = 60) => String(s || '').split(/\r?\n/).filter(Boolean).slice(0, n);
function tailFile(path, fromBytes = 0) {
  try {
    const raw = readFileSync(path, 'utf8');
    const slice = raw.slice(fromBytes);
    const entries = firstLines(slice, 400).map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } });
    return { entries, bytes: raw.length };
  } catch { return { entries: [], bytes: 0 }; }
}
function killTreePid(pid) {
  try { execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* gone */ }
}

async function startHttpMock(tag, token, logPath, name) {
  const child = spawn(process.execPath, [MOCK, '--http', '0'], {
    env: { ...process.env, MOCK_MCP_LOG: logPath, MOCK_MCP_TOKEN: token, MOCK_MCP_NAME: name },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  const url = await new Promise((resolveUrl, rejectUrl) => {
    const timer = setTimeout(() => rejectUrl(new Error(`http mock start timeout; out=${out}`)), 15000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      out += d;
      const m = out.match(/MOCK_MCP_HTTP (\S+)/);
      if (m) { clearTimeout(timer); resolveUrl(m[1]); }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { out += `[err] ${d}`; });
    child.once('exit', (code) => { clearTimeout(timer); rejectUrl(new Error(`http mock exited ${code}: ${out}`)); });
  });
  return { url, child, pid: child.pid, kill: () => killTreePid(child.pid) };
}

function stdioAcpServer(logPath, token, name) {
  return {
    name: SERVER_NAME,
    command: process.execPath,
    args: [MOCK, '--stdio'],
    env: [
      { name: 'MOCK_MCP_LOG', value: logPath },
      { name: 'MOCK_MCP_TOKEN', value: token },
      { name: 'MOCK_MCP_NAME', value: name },
    ],
  };
}

async function runTurn(transport, { turn, sessionId, server, logPath, logOffset, prompt, onPermission }) {
  const tag = `${transport}-t${turn}`;
  const p = new AcpProcess({
    label: tag,
    cwd: workdir,
    logPath: resolve(runDir, `${tag}.log`),
    eventsPath: resolve(runDir, `${tag}.events.jsonl`),
    onPermission: onPermission || null,
  });
  await p.start();
  const out = { tag };
  try {
    const initStart = Date.now();
    await p.initialize();
    out.initMs = Date.now() - initStart;
    const attachStart = Date.now();
    if (!sessionId) {
      const created = await p.newSession({ cwd: workdir, mcpServers: [server] });
      out.attach = { kind: 'new', ms: Date.now() - attachStart, sessionId: created.sessionId, modes: created.modes?.availableModes?.map((m) => m.id), configOptionIds: created.configOptions?.map((c) => c.id) };
      sessionId = created.sessionId;
    } else {
      const resumed = await p.resumeSession({ sessionId, cwd: workdir, mcpServers: [server] });
      out.attach = { kind: 'resume', ms: Date.now() - attachStart, keys: Object.keys(resumed), modes: resumed.modes?.availableModes?.map((m) => m.id) };
    }
    out.sessionId = sessionId;
    out.setModel = await p.setConfigOption(sessionId, 'model', MODEL);
    out.setMode = await p.setMode(sessionId, 'build');
    await delay(150); // let any startup notifications settle

    const promptStart = Date.now();
    const r = await p.prompt(sessionId, prompt, { timeoutMs: 150000 });
    out.prompt = {
      ms: r.ms,
      result: r.result,
      text: textOf(r.updates),
      kinds: [...new Set(r.updates.map((u) => u.kind))],
      updates: r.updates.map((u) => ({
        t: u.t, kind: u.kind,
        ...(u.text !== undefined ? { text: u.text.slice(0, 400) } : {}),
        ...(u.toolCallId ? { toolCallId: u.toolCallId } : {}),
        ...(u.title ? { title: u.title } : {}),
        ...(u.status ? { status: u.status } : {}),
        ...(u.toolKind ? { toolKind: u.toolKind } : {}),
        ...(u.rawInput !== undefined ? { rawInput: u.rawInput } : {}),
        ...(u.rawOutput !== undefined ? { rawOutput: u.rawOutput } : {}),
        ...(u.content !== undefined ? { content: u.content } : {}),
      })),
    };
    out.permissionRequests = p.requests.filter((q) => q.method === 'session/request_permission').map((q) => q.params);
    out.otherServerRequests = p.requests.filter((q) => q.method !== 'session/request_permission').map((q) => ({ method: q.method, params: q.params }));
    out.notificationsBeforeClose = p.events.filter((e) => e.type === 'notification').map((e) => e.msg?.method);
    try { out.closeSession = await p.closeSession(sessionId); } catch (e) { out.closeSession = { error: errShape(e) }; }
  } catch (e) {
    out.error = errShape(e);
  }
  out.shutdown = await p.shutdown();
  await delay(300);
  out.stderrTail = p.stderrTail.slice(-15);
  if (logPath) {
    const snap = tailFile(logPath, logOffset || 0);
    out.mockLog = snap.entries;
    out.mockLogBytes = snap.bytes;
  }
  out.sessionId = sessionId;
  return out;
}

async function runTransport(transport) {
  const t = { transport, turns: [] };
  const sidForLogs = { offset: 0 };
  for (const turn of [1, 2]) {
    const token = `tok-turn${turn}-${transport}-${Math.random().toString(36).slice(2, 10)}`;
    const logPath = resolve(runDir, `${transport}-turn${turn}.mock.jsonl`);
    let httpMock = null;
    let server;
    if (transport === 'http') {
      httpMock = await startHttpMock(`http-t${turn}`, token, logPath, `${transport}-turn${turn}`);
      server = { type: 'http', name: SERVER_NAME, url: httpMock.url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] };
    } else {
      server = stdioAcpServer(logPath, token, `${transport}-turn${turn}`);
    }
    t.turns.push({ turn, token, server });
    const prompt = turn === 1
      ? 'Call the MCP tool named dsh_run_code with arguments {"code":"console.log(1+1)","description":"spike test"} and then reply with the exact text the tool returned and nothing else.'
      : 'Call the MCP tool named dsh_run_code again with arguments {"code":"console.log(2+2)","description":"turn2"} and then reply with the exact text the tool returned and nothing else.';
    const res = await runTurn(transport, { turn, sessionId: t.sessionId, server, logPath: turn === 1 ? logPath : logPath, logOffset: 0, prompt });
    if (res.sessionId) t.sessionId = res.sessionId;
    t.turns[turn - 1].result = res;
    writeSummary();
    console.log(`TRANSPORT ${transport} TURN ${turn}: text=${JSON.stringify(res.prompt?.text?.slice(0, 200))} kinds=${JSON.stringify(res.prompt?.kinds)} toolUpdates=${res.prompt?.updates?.filter((u) => u.toolCallId).length} perms=${res.permissionRequests?.length} err=${res.error ? JSON.stringify(res.error) : 'none'}`);
    if (httpMock) { httpMock.kill(); await delay(300); }
  }
  return t;
}

async function main() {
  for (const tr of TRANSPORTS) {
    try {
      summary.transports[tr] = await runTransport(tr.trim());
    } catch (e) {
      summary.transports[tr] = { error: errShape(e) };
      writeSummary();
    }
  }
  writeSummary();
  console.log('RESULTS', runDir);
}

main().catch((e) => {
  console.error('FATAL', e);
  writeSummary();
  process.exitCode = 1;
});
