/** OpenCode ACP 客户端：基于 stdio NDJSON JSON-RPC 的最小实现（Spike 01/02 验证过的协议形状）。 */
import { EventEmitter } from 'node:events';
import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { errorText } from './util.js';

export interface AcpMcpServer {
  type: 'http' | 'stdio';
  name: string;
  url?: string;
  headers?: { name: string; value: string }[];
  command?: string;
  args?: string[];
  env?: { name: string; value: string }[];
}

export interface AcpContentBlock {
  type: 'text' | 'image' | 'resource_link';
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: unknown;
  options?: { value: string; name?: string; description?: string }[];
}

export interface AcpNewSessionResult {
  sessionId: string;
  modes?: { currentModeId?: string; availableModes?: { id: string; name?: string }[] };
  configOptions?: AcpConfigOption[];
}

export interface AcpPromptResult {
  stopReason: string;
  usage?: unknown;
}

export type AcpPermissionOutcome = { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };

export interface AcpClientOptions {
  command: string;
  args?: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  clientInfo?: { name: string; version: string };
  onPermission?: (params: any) => Promise<AcpPermissionOutcome | undefined>;
  onElicitation?: (params: any) => Promise<unknown>;
  onUpdate?: (params: any) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
  onStderr?: (line: string) => void;
}

interface Pending {
  method: string;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class AcpClient extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | undefined;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private exited = false;
  private exitWaiters: (() => void)[] = [];
  private readonly stderrTail: string[] = [];
  private sessionId: string | undefined;

  constructor(private readonly opts: AcpClientOptions) { super(); }

  get pid(): number | undefined { return this.child?.pid; }
  get alive(): boolean { return this.child !== undefined && !this.exited; }
  get stderr(): readonly string[] { return this.stderrTail; }

  async start(): Promise<void> {
    if (this.child !== undefined) return;
    const child = spawn(this.opts.command, this.opts.args ?? ['acp'], {
      cwd: this.opts.cwd,
      env: this.opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    child.stderr.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line.slice(0, 1000));
        if (this.stderrTail.length > 100) this.stderrTail.shift();
        try { this.opts.onStderr?.(line); } catch { /* ignore */ }
      }
    });
    child.stdin.on('error', () => { /* 进程退出后的写入错误由 pending/exit 统一处理 */ });
    child.once('error', (error) => {
      this.exited = true;
      for (const [, p] of this.pending) { if (p.timer) clearTimeout(p.timer); p.reject(new Error(`ACP process error before/during ${p.method}: ${error.message}`)); }
      this.pending.clear();
      for (const w of this.exitWaiters.splice(0)) w();
      this.flushExit(null, null);
    });
    child.once('exit', (code, signal) => {
      this.exited = true;
      for (const [, p] of this.pending) { if (p.timer) clearTimeout(p.timer); p.reject(new Error(`ACP process exited (code=${code}, signal=${signal}) while waiting for ${p.method}`)); }
      this.pending.clear();
      for (const w of this.exitWaiters.splice(0)) w();
      this.flushExit(code, signal);
    });
  }

  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  private exitEmitted = false;
  private flushExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitEmitted) return;
    this.exitEmitted = true;
    this.exitInfo = { code, signal };
    try { this.opts.onExit?.(this.exitInfo); } catch { /* ignore */ }
    this.emit('exit', this.exitInfo);
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '').trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { this.emit('non-json', line); continue; }
      this.handle(msg);
    }
  }

  private handle(msg: any): void {
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) { this.emit('orphan-response', msg); return; }
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) {
        const err = new Error(`${p.method} failed: ${msg.error?.message ?? JSON.stringify(msg.error)}`) as Error & { rpc?: unknown };
        err.rpc = msg.error;
        p.reject(err);
      } else p.resolve(msg.result);
      return;
    }
    if (msg.method !== undefined && msg.id !== undefined) {
      void this.handleServerRequest(msg);
      return;
    }
    if (msg.method === 'session/update') {
      const params = msg.params;
      if (this.sessionId === undefined && params?.sessionId !== undefined) this.sessionId = params.sessionId;
      try { this.opts.onUpdate?.(params); } catch { /* ignore listener errors */ }
      this.emit('update', params);
      return;
    }
    this.emit('notification', msg);
  }

  private async handleServerRequest(msg: any): Promise<void> {
    try {
      if (msg.method === 'session/request_permission') {
        let outcome: AcpPermissionOutcome | undefined;
        try { outcome = await this.opts.onPermission?.(msg.params); } catch { outcome = undefined; }
        if (!outcome) {
          const options: any[] = msg.params?.options ?? [];
          const pick = options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.optionId === 'once') ?? options[0];
          outcome = pick ? { outcome: 'selected', optionId: String(pick.optionId) } : { outcome: 'cancelled' };
        }
        this.sendRaw({ jsonrpc: '2.0', id: msg.id, result: { outcome } });
        return;
      }
      if (msg.method === 'elicitation/create') {
        let result: unknown = { action: 'cancel' };
        try { if (this.opts.onElicitation) result = await this.opts.onElicitation(msg.params); } catch { result = { action: 'cancel' }; }
        this.sendRaw({ jsonrpc: '2.0', id: msg.id, result });
        return;
      }
      this.sendRaw({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unknown client method ${msg.method}` } });
    } catch { /* 连接已关闭时忽略 */ }
  }

  private sendRaw(obj: unknown): void {
    const child = this.child;
    if (!child || child.stdin.destroyed) throw new Error('ACP stdin is not writable');
    child.stdin.write(JSON.stringify(obj) + '\n');
  }

  request(method: string, params: unknown, timeoutMs = 120000): Promise<any> {
    return new Promise((resolve, reject) => {
      if (this.exited || !this.child) { reject(new Error(`ACP process is not running (${method})`)); return; }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try { this.sendRaw({ jsonrpc: '2.0', id, method, params }); } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params: unknown): void {
    try { this.sendRaw({ jsonrpc: '2.0', method, params }); } catch { /* closed */ }
  }

  async initialize(extra?: Record<string, unknown>): Promise<any> {
    return this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        ...(extra?.elicitation !== undefined ? { elicitation: { form: {} } } : {}),
      },
      clientInfo: this.opts.clientInfo ?? { name: 'dsh-opencode-bridge-next', version: '0.1.0' },
      ...extra,
    }, 30000);
  }

  async newSession(params: { cwd: string; mcpServers: AcpMcpServer[] }): Promise<AcpNewSessionResult> {
    const result = await this.request('session/new', params, 60000) as AcpNewSessionResult;
    if (result?.sessionId !== undefined) this.sessionId = result.sessionId;
    return result;
  }

  async resumeSession(params: { sessionId: string; cwd: string; mcpServers: AcpMcpServer[] }): Promise<AcpNewSessionResult> {
    const result = await this.request('session/resume', params, 60000) as AcpNewSessionResult;
    this.sessionId = params.sessionId;
    return result;
  }

  async setMode(sessionId: string, modeId: string): Promise<any> {
    return this.request('session/set_mode', { sessionId, modeId }, 30000);
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<any> {
    return this.request('session/set_config_option', { sessionId, configId, value }, 30000);
  }

  async prompt(sessionId: string, prompt: AcpContentBlock[], timeoutMs = 600000): Promise<AcpPromptResult> {
    return this.request('session/prompt', { sessionId, prompt }, timeoutMs) as Promise<AcpPromptResult>;
  }

  cancel(sessionId: string): void {
    this.notify('session/cancel', { sessionId });
  }

  async closeSession(sessionId: string): Promise<any> {
    try { return await this.request('session/close', { sessionId }, 10000); } catch { return undefined; }
  }

  /** 关闭 stdin 等优雅退出；超时后杀进程树。 */
  async shutdown(graceMs = 1500): Promise<void> {
    const child = this.child;
    if (!child) return;
    if (!this.exited) {
      const waitExit = new Promise<void>((resolve) => { this.exitWaiters.push(resolve); });
      try { child.stdin.end(); } catch { /* ignore */ }
      const timer = new Promise<void>((resolve) => setTimeout(resolve, graceMs));
      await Promise.race([waitExit, timer]);
      if (!this.exited) this.killTree();
    }
    await new Promise<void>((resolve) => {
      if (this.exited) { resolve(); return; }
      const t = setTimeout(resolve, 1000);
      this.exitWaiters.push(() => { clearTimeout(t); resolve(); });
    });
  }

  killTree(): void {
    const cp = this.child;
    if (!cp?.pid) return;
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(cp.pid), '/T', '/F'], { stdio: 'ignore' });
      else { try { process.kill(-cp.pid, 'SIGKILL'); } catch { cp.kill('SIGKILL'); } }
    } catch { try { cp.kill(); } catch { /* gone */ } }
  }
}

export { errorText };
