/** Streamable HTTP MCP 网关：只暴露一个工具 `run_code`（server 名 `dshbridge` → OpenCode 模型看到 `dshbridge_run_code`）。 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { errorText } from './util.js';

export interface McpRunCodeArgs {
  code: string;
  description: string;
  timeoutMs?: number;
}

export interface McpImageContent {
  /** base64 编码的图片字节。 */
  data: string;
  mimeType: string;
}

export interface McpToolResult {
  text: string;
  isError?: boolean;
  /** 工具结果附带的图片（如 DSH 截图）；以 MCP `image` 内容块回传，OpenCode 会作为媒体附件交给模型。 */
  images?: readonly McpImageContent[];
}

export interface McpToolDescription {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpGatewayOptions {
  /** PTC 单工具模式：每次 tools/list 时读取（工具名默认 run_code）。 */
  describe?: () => McpToolDescription;
  /** PTC 单工具模式：处理一次 run_code 调用（桥接拿到 OpenCode 程序后转成 DSH 真实 root run_code tool call）。 */
  onRunCode?: (args: McpRunCodeArgs, signal: AbortSignal) => Promise<McpToolResult>;
  /** 原生工具模式：把 DSH 声明的原生工具逐个暴露为 MCP 工具（chat/minimal/standard 等 preset）。 */
  listTools?: () => McpToolDescription[];
  onCall?: (toolName: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<McpToolResult>;
  /** 诊断日志。 */
  log?: (entry: Record<string, unknown>) => void;
  serverName?: string;
  /** 兼容：describe 未给出 name 时的单工具名，默认 run_code。 */
  toolName?: string;
}

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export class McpGateway {
  private server: Server | undefined;
  private port = 0;
  private token = '';
  private readonly pending = new Map<number, AbortController>();
  private nextCallId = 1;
  private closed = false;

  constructor(private readonly opts: McpGatewayOptions) {
    this.token = randomBytes(24).toString('hex');
  }

  private toolList(): McpToolDescription[] {
    if (this.opts.listTools !== undefined) return this.opts.listTools();
    if (this.opts.describe !== undefined) {
      const d = this.opts.describe();
      return [{ ...d, name: d.name ?? this.opts.toolName ?? 'run_code' }];
    }
    return [];
  }

  get url(): string { return `http://127.0.0.1:${this.port}/mcp`; }
  get bearerToken(): string { return this.token; }
  get isRunning(): boolean { return this.server !== undefined && !this.closed; }

  /** ACP session/new|resume 使用的 http mcpServers 条目。 */
  acpServerEntry(): { type: 'http'; name: string; url: string; headers: { name: string; value: string }[] } {
    return {
      type: 'http',
      name: this.opts.serverName ?? 'dshbridge',
      url: this.url,
      headers: [{ name: 'Authorization', value: `Bearer ${this.token}` }],
    };
  }

  async start(): Promise<void> {
    if (this.server !== undefined) return;
    const server = createServer((req, res) => { void this.handleHttp(req, res); });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr === null || typeof addr === 'string') { reject(new Error('MCP gateway has no TCP address')); return; }
        this.port = addr.port;
        resolve();
      });
    });
    this.opts.log?.({ event: 'mcp-listening', port: this.port });
  }

  /** 取消并拒绝所有等待中的 tools/call（回合取消/进程退出时调用）。 */
  abortPending(reason: string): void {
    for (const [id, controller] of this.pending) {
      this.pending.delete(id);
      try { controller.abort(new Error(reason)); } catch { /* ignore */ }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abortPending('MCP gateway closed');
    const server = this.server;
    this.server = undefined;
    if (server === undefined) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 1000);
      server.close(() => { clearTimeout(t); resolve(); });
      server.closeAllConnections?.();
    });
    this.opts.log?.({ event: 'mcp-closed' });
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/mcp') { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
      const auth = req.headers['authorization'] ?? '';
      const expected = `Bearer ${this.token}`;
      if (auth.length !== expected.length || !timingSafeEqual(Buffer.from(auth), Buffer.from(expected))) {
        res.writeHead(401, { 'content-type': 'text/plain' }); res.end('unauthorized'); return;
      }
      if (req.method === 'GET') { res.writeHead(405, { 'content-type': 'text/plain' }); res.end('no sse stream'); return; }
      if (req.method === 'DELETE') { res.writeHead(200); res.end(); return; }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c: string) => { body += c; if (body.length > 4 * 1024 * 1024) { res.writeHead(413); res.end('too large'); req.destroy(); } });
      await new Promise<void>((resolve) => { req.on('end', () => resolve()); req.on('error', () => resolve()); });
      if (res.writableEnded) return;
      let msg: any;
      try { msg = JSON.parse(body); } catch { res.writeHead(400); res.end('bad json'); return; }
      const list: any[] = Array.isArray(msg) ? msg : [msg];
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (list.some((m) => m?.method === 'initialize')) headers['mcp-session-id'] = randomBytes(12).toString('hex');
      const responses: any[] = [];
      for (const one of list) {
        const r = await this.handleRpc(one, req);
        if (r !== undefined) responses.push(r);
      }
      if (responses.length === 0) { res.writeHead(202, headers); res.end(); return; }
      res.writeHead(200, headers);
      res.end(JSON.stringify(responses.length === 1 ? responses[0] : responses));
    } catch (error) {
      try { if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' }); res.end('mcp error: ' + errorText(error)); } catch { /* ignore */ }
    }
  }

  private async handleRpc(msg: any, _req: IncomingMessage): Promise<any | undefined> {
    const { id, method, params } = msg ?? {};
    if (id === undefined) return undefined; // notification
    this.opts.log?.({ event: 'mcp-rpc', method, id });
    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0];
      return { jsonrpc: '2.0', id, result: {
        protocolVersion,
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false }, prompts: { listChanged: false } },
        serverInfo: { name: this.opts.serverName ?? 'dshbridge', version: '0.1.0' },
        instructions: 'DSH tool gateway. Use run_code to run TypeScript programs against DSH tools.',
      } };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: this.toolList().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) } };
    }
    if (method === 'tools/call') {
      const tool = String(params?.name ?? '');
      const known = this.toolList();
      if (!known.some((t) => t.name === tool)) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool: ${tool}` } };
      }
      const raw = (params?.arguments !== null && typeof params?.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
      const code = typeof raw.code === 'string' ? raw.code : '';
      const description = typeof raw.description === 'string' ? raw.description : '';
      const timeoutMs = typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) ? raw.timeoutMs : undefined;
      if (this.opts.onCall === undefined && this.opts.onRunCode !== undefined && code.length === 0) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'run_code requires a non-empty string code' }], isError: true } };
      }
      const callId = this.nextCallId++;
      const controller = new AbortController();
      this.pending.set(callId, controller);
      try {
        const result = this.opts.onCall !== undefined
          ? await this.opts.onCall(tool, raw, controller.signal)
          : await this.opts.onRunCode!({ code, description, ...(timeoutMs !== undefined ? { timeoutMs } : {}) }, controller.signal);
        const content: any[] = [{ type: 'text', text: result.text }];
        for (const image of result.images ?? []) content.push({ type: 'image', data: image.data, mimeType: image.mimeType });
        return { jsonrpc: '2.0', id, result: { content, isError: result.isError === true } };
      } catch (error) {
        const aborted = controller.signal.aborted;
        const message = aborted ? errorText(controller.signal.reason ?? error) : errorText(error);
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `dsh run_code failed: ${message}` }], isError: true } };
      } finally {
        this.pending.delete(callId);
      }
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
    if (method === 'resources/templates/list') return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
    if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };
    if (method === 'logging/setLevel') return { jsonrpc: '2.0', id, result: {} };
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method)}` } };
  }
}
