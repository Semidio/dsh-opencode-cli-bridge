// Minimal ACP v1 client harness for OpenCode feasibility spikes.
// Not production code: it exists to observe protocol timing, events and lifecycle.
import { spawn, execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const OPENCODE_BIN = process.env.OPENCODE_BIN || 'C:\\Users\\Semidio\\scoop\\shims\\opencode.exe';
export const HERE = dirname(fileURLToPath(import.meta.url));
export const NEXT_ROOT = resolve(HERE, '..', '..');

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL');
  } catch { /* already gone */ }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class AcpProcess {
  constructor(opts = {}) {
    this.label = opts.label || 'acp';
    this.cwd = opts.cwd || process.cwd();
    this.command = opts.command || OPENCODE_BIN;
    this.args = opts.args || ['acp'];
    this.env = { ...process.env, NO_COLOR: '1', ...(opts.env || {}) };
    this.logPath = opts.logPath || null;
    this.eventsPath = opts.eventsPath || null;
    this.onPermission = opts.onPermission || null;
    this.onElicitation = opts.onElicitation || null;
    this.clientCapabilities = opts.clientCapabilities || {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    };
    this.pending = new Map();
    this.nextId = 1;
    this.child = null;
    this.buf = '';
    this.exitInfo = null;
    this.exitPromise = null;
    this.t0 = 0;
    this.events = [];
    this.requests = [];
    this.stderrTail = [];
    this._onStdout = this._onStdout.bind(this);
  }

  log(...args) {
    const line = `[${this.label} +${Date.now() - this.t0}ms] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
    console.log(line);
    if (this.logPath) appendFileSync(this.logPath, line + '\n');
  }

  record(type, payload) {
    const entry = { t: Date.now() - this.t0, type, ...payload };
    this.events.push(entry);
    if (this.eventsPath) appendFileSync(this.eventsPath, JSON.stringify(entry) + '\n');
  }

  async start() {
    this.t0 = Date.now();
    this.child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', this._onStdout);
    this.child.stderr.on('data', (d) => {
      this.stderrTail.push(...d.split(/\r?\n/).filter(Boolean));
      if (this.stderrTail.length > 200) this.stderrTail.splice(0, this.stderrTail.length - 200);
    });
    this.exitPromise = new Promise((resolveExit) => {
      this.child.once('exit', (code, signal) => {
        this.exitInfo = { code, signal, at: Date.now() - this.t0 };
        this.record('process-exit', this.exitInfo);
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error(`process exited (code=${code}, signal=${signal}) while waiting for ${p.method}`));
        }
        this.pending.clear();
        resolveExit(this.exitInfo);
      });
    });
    this.record('process-start', { pid: this.child.pid, args: this.args });
    return this;
  }

  _onStdout(d) {
    this.buf += d;
    let idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).replace(/\r$/, '').trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { this.log('non-json stdout:', line.slice(0, 500)); continue; }
      this._handle(msg);
    }
  }

  _handle(msg) {
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) { this.record('orphan-response', { msg }); return; }
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        const err = new Error(`${p.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`);
        err.rpc = msg.error;
        p.reject(err);
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    if (msg.method !== undefined && msg.id !== undefined) {
      this.requests.push({ t: Date.now() - this.t0, method: msg.method, params: msg.params });
      this.record('server-request', { method: msg.method, id: msg.id, params: msg.params });
      this._handleServerRequest(msg);
      return;
    }
    if (msg.method === 'session/update') {
      const u = msg.params?.update;
      const summary = { sessionId: msg.params?.sessionId, kind: u?.sessionUpdate };
      if (u?.sessionUpdate === 'agent_message_chunk' || u?.sessionUpdate === 'agent_thought_chunk') {
        summary.text = u?.content?.text ?? '';
      } else if (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update') {
        summary.toolCallId = u.toolCallId;
        summary.title = u.title;
        summary.status = u.status;
        summary.toolKind = u.kind;
        summary.content = u.content;
        summary.rawInput = u.rawInput;
        summary.rawOutput = u.rawOutput;
        summary.meta = u._meta;
      } else if (u?.sessionUpdate === 'available_commands_update') {
        summary.commands = (u.availableCommands || []).map((c) => c.name);
      } else if (u?.sessionUpdate === 'config_option_update') {
        summary.configOptions = u.configOptions;
      } else if (u?.sessionUpdate === 'session_info_update') {
        summary.title = u.title;
        summary.meta = u._meta;
      } else {
        summary.update = u;
      }
      this.record('update', summary);
      return;
    }
    this.record('notification', { msg });
  }

  async _handleServerRequest(msg) {
    if (msg.method === 'session/request_permission') {
      let outcome = null;
      if (this.onPermission) {
        try { outcome = await this.onPermission(msg.params, this); } catch (e) { this.log('onPermission error', e.message); }
      }
      if (!outcome) {
        const opts = msg.params?.options ?? [];
        const pick = opts.find((o) => o.kind === 'allow_once') || opts.find((o) => o.optionId === 'once') || opts[0];
        outcome = pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' };
      }
      this.send({ jsonrpc: '2.0', id: msg.id, result: { outcome } });
      return;
    }
    if (msg.method === 'elicitation/create') {
      let result = { action: 'cancel' };
      if (this.onElicitation) {
        try { result = await this.onElicitation(msg.params, this); } catch (e) { this.log('onElicitation error', e.message); }
      }
      this.send({ jsonrpc: '2.0', id: msg.id, result });
      return;
    }
    this.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unknown client method ${msg.method}` } });
  }

  send(obj) {
    if (!this.child || this.child.stdin.destroyed) throw new Error('ACP stdin not writable');
    this.child.stdin.write(JSON.stringify(obj) + '\n');
  }

  request(method, params, timeoutMs = 120000, opts = {}) {
    return new Promise((resolveReq, reject) => {
      const id = this.nextId++;
      const started = Date.now();
      try { opts.onRequestId?.(id); } catch { /* observer */ }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        timer,
        reject,
        resolve: (v) => {
          this.record('response', { method, ms: Date.now() - started });
          resolveReq(v);
        },
      });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params });
  }

  async initialize(overrides = {}) {
    const caps = { ...this.clientCapabilities, ...(overrides.clientCapabilities || {}) };
    if (overrides.elicitationForm) {
      caps.elicitation = { ...(caps.elicitation || {}), form: {} };
    }
    return this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: caps,
      clientInfo: { name: 'dsh-opencode-bridge-next-spike', version: '0.0.1' },
      ...(overrides.extra || {}),
    });
  }

  newSession(params) { return this.request('session/new', { mcpServers: [], ...params }); }
  resumeSession(params) { return this.request('session/resume', { mcpServers: [], ...params }); }
  loadSession(params) { return this.request('session/load', { mcpServers: [], ...params }); }
  setMode(sessionId, modeId) { return this.request('session/set_mode', { sessionId, modeId }); }
  setConfigOption(sessionId, configId, value) { return this.request('session/set_config_option', { sessionId, configId, value }); }
  closeSession(sessionId) { return this.request('session/close', { sessionId }); }
  cancel(sessionId) { this.notify('session/cancel', { sessionId }); }
  cancelRequest(requestId) { this.notify('$/cancel_request', { requestId }); }

  async prompt(sessionId, text, opts = {}) {
    const prompt = typeof text === 'string' ? [{ type: 'text', text }] : text;
    const start = Date.now();
    const firstEventBefore = this.events.length;
    const result = await this.request('session/prompt', { sessionId, prompt }, opts.timeoutMs || 180000, opts);
    const updates = this.events.slice(firstEventBefore).filter((e) => e.type === 'update');
    return { result, ms: Date.now() - start, updates };
  }

  async shutdown(opts = {}) {
    const graceMs = opts.graceMs ?? 3000;
    if (!this.child) return { exited: true };
    if (!this.exitInfo) {
      try { this.child.stdin.end(); } catch { /* ignore */ }
      const timeout = sleep(graceMs).then(() => 'timeout');
      const r = await Promise.race([this.exitPromise, timeout]);
      if (r === 'timeout') {
        this.log(`process did not exit within ${graceMs}ms; killing tree pid=${this.child.pid}`);
        const pid = this.child.pid;
        killTree(pid);
        await Promise.race([this.exitPromise, sleep(2000)]);
        return { exited: !!this.exitInfo, killed: true, exit: this.exitInfo };
      }
    }
    return { exited: true, exit: this.exitInfo };
  }

  kill() {
    if (this.child?.pid) killTree(this.child.pid);
  }

  dumpArtifacts() {
    if (this.logPath) writeFileSync(this.logPath.replace(/\.log$/, '.requests.json'), JSON.stringify(this.requests, null, 2));
  }
}

export const delay = sleep;
