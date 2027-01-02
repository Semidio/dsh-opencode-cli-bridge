/** 一个 DSH「回合」内跨多个 DSH step 存活的 OpenCode 会话状态机（ACP 进程 + MCP 网关）。 */
import { randomBytes } from 'node:crypto';
import { AcpClient, type AcpContentBlock, type AcpMcpServer } from './acp-client.js';
import { McpGateway, type McpImageContent, type McpRunCodeArgs, type McpToolResult } from './mcp-gateway.js';
import { buildOpenCodeConfigContent, buildToolDescription, RUN_CODE_INPUT_SCHEMA, OPENCODE_AGENT_ID, type BridgeVariant } from './variants.js';
import { buildOpencodeEnv, prepareRuntime, runtimePathsFor } from './opencode-config.js';
import type { ExtractedPrompts } from './prompt.js';
import { errorStack, errorText } from './util.js';
import { acpErrorMessage, acpFailureCode, appendAcpErrorDetails, extractAcpUpstreamError, providerRetryAfterMsFor } from './acp-error.js';

export type TurnEvent =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'mcp-call'; call: McpCall }
  | { kind: 'done'; stopReason: string; usage?: unknown }
  | { kind: 'error'; message: string; code?: string; status?: number; providerRetryAfterMs?: number; errorName?: string; retryAfterMs?: number };

export interface McpCall {
  id: number;
  args: McpRunCodeArgs;
  resolve: (result: McpToolResult) => void;
  reject: (error: Error) => void;
  /** 被 DSH 作为真实 root run_code tool-call 交给 DSH 时的 callId。 */
  dshCallId?: string;
  yielded: boolean;
}

class AsyncQueue<T> {
  private items: T[] = [];
  private waiters: ((value: T | undefined) => void)[] = [];
  private closed = false;
  push(item: T): void {
    if (this.closed) return;
    const w = this.waiters.shift();
    if (w !== undefined) w(item); else this.items.push(item);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.waiters.splice(0)) w(undefined);
  }
  async next(): Promise<T | undefined> {
    if (this.items.length > 0) return this.items.shift()!;
    if (this.closed) return undefined;
    return new Promise<T | undefined>((resolve) => { this.waiters.push(resolve); });
  }
}

export interface TurnDeps {
  dshSessionId: string;
  variant: BridgeVariant;
  /** OpenCode 模型 id（不含 @variant 后缀）。 */
  model: string;
  reasoningEffort?: string;
  cwd: string;
  bin: string;
  args?: string[];
  prompts: ExtractedPrompts;
  baseDescription?: string;
  /** 0.4.0 非 PTC preset 兼容模式（无 run_code，按程序内容回退到原生 DSH 工具调用）。 */
  compat?: boolean;
  log: (entry: Record<string, unknown>) => void;
  /** 恢复已有 OpenCode 会话（缺省新建）。 */
  resumeSessionId?: string;
  onOpencodeSession?: (sessionId: string) => void;
  /** OpenCode 侧权限请求（session/request_permission）的处理；缺省 fail-closed（cancelled）。 */
  onPermission?: (params: any) => Promise<{ outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } | undefined>;
  onElicitation?: (params: any) => Promise<unknown>;
}

export class OpenCodeTurn {
  readonly queue = new AsyncQueue<TurnEvent>();
  readonly dshSessionId: string;
  readonly variant: BridgeVariant;
  private readonly deps: TurnDeps;
  private gateway: McpGateway | undefined;
  private client: AcpClient | undefined;
  private opencodeSessionId: string | undefined;
  private calls: McpCall[] = [];
  private nextCallId = 1;
  private awaitingCall: McpCall | undefined;
  private started = false;
  private closed = false;
  private finishedFlag = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private abortReason: string | undefined;
  constructor(deps: TurnDeps) {
    this.deps = deps;
    this.dshSessionId = deps.dshSessionId;
    this.variant = deps.variant;
  }

  get startedFlag(): boolean { return this.started; }
  get finished(): boolean { return this.finishedFlag; }
  get acpSessionId(): string | undefined { return this.opencodeSessionId; }
  get acpPid(): number | undefined { return this.client?.pid; }

  /** 当前正等待 DSH 执行结果的 MCP 调用。 */
  awaiting(): McpCall | undefined { return this.awaitingCall; }

  setAwaitingCallId(call: McpCall, dshCallId: string): void {
    call.yielded = true;
    call.dshCallId = dshCallId;
    this.awaitingCall = call;
    this.armIdleTimer();
  }

  private armIdleTimer(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      void this.abort('DSH did not return a tool result in time');
    }, 15 * 60 * 1000);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) { clearTimeout(this.idleTimer); this.idleTimer = undefined; }
  }

  /** DSH 下一 step 带着真实 tool 结果回来：把结果交回 MCP 网关，OpenCode 继续同一轮。 */
  resolveAwaiting(text: string, isError: boolean, toolCallId?: string, images?: readonly McpImageContent[]): boolean {
    const call = this.awaitingCall;
    if (call === undefined) return false;
    if (toolCallId !== undefined && call.dshCallId !== undefined && toolCallId !== call.dshCallId) {
      this.deps.log({ event: 'turn-awaiting-mismatch', expected: call.dshCallId, got: toolCallId });
      return false;
    }
    this.awaitingCall = undefined;
    this.clearIdleTimer();
    const imageCount = images?.length ?? 0;
    this.deps.log({ event: 'dsh-tool-result', dshSessionId: this.dshSessionId, mcpCall: call.id, isError, textLength: text.length, imageCount, textPreview: text.slice(0, 1200) });
    call.resolve({ text, isError, ...(imageCount > 0 ? { images } : {}) });
    return true;
  }

  private submitCall(args: McpRunCodeArgs, _signal: AbortSignal): Promise<McpToolResult> {
    if (this.closed) return Promise.reject(new Error('OpenCode turn is closed'));
    const callId = this.nextCallId++;
    this.deps.log({ event: 'mcp-tool-call', dshSessionId: this.dshSessionId, mcpCall: callId, description: args.description, codeLength: args.code.length, codePreview: args.code.slice(0, 700) });
    return new Promise<McpToolResult>((resolve, reject) => {
      const call: McpCall = { id: callId, args, resolve, reject, yielded: false };
      this.calls.push(call);
      this.queue.push({ kind: 'mcp-call', call });
    });
  }

  private onUpdate(params: any): void {
    const u = params?.update;
    if (u === undefined) return;
    const kind = u.sessionUpdate;
    const content: any[] = Array.isArray(u.content) ? u.content : (u.content !== undefined ? [u.content] : []);
    if (kind === 'agent_message_chunk') {
      for (const b of content) if (b?.type === 'text' && typeof b.text === 'string') this.queue.push({ kind: 'text', text: b.text });
      return;
    }
    if (kind === 'agent_thought_chunk') {
      for (const b of content) if (b?.type === 'text' && typeof b.text === 'string') this.queue.push({ kind: 'reasoning', text: b.text });
      return;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      this.deps.log({ event: 'acp-tool-update', toolCallId: u.toolCallId, title: u.title, status: u.status, toolKind: u.kind });
      return;
    }
    if (kind === 'session_info_update' || kind === 'config_option_update' || kind === 'available_commands_update' || kind === 'plan') return;
    this.deps.log({ event: 'acp-update-other', kind });
  }

  async start(input: { blocks: AcpContentBlock[]; promptTimeoutMs?: number }): Promise<void> {
    if (this.started) throw new Error('turn already started');
    this.started = true;
    const log = this.deps.log;
    const paths = runtimePathsFor(this.dshSessionId);
    const prepared = prepareRuntime(paths);
    const configContent = buildOpenCodeConfigContent(this.variant, this.deps.prompts.system);
    const env = buildOpencodeEnv(paths, configContent);
    log({ event: 'turn-start', dshSessionId: this.dshSessionId, variant: this.variant, model: this.deps.model, cwd: this.deps.cwd, authCopied: false, resume: this.deps.resumeSessionId !== undefined });
    this.gateway = new McpGateway({
      describe: () => ({ name: 'run_code', description: buildToolDescription(this.deps.baseDescription, this.deps.prompts.sdk, this.variant, this.deps.compat === true), inputSchema: RUN_CODE_INPUT_SCHEMA }),
      onRunCode: (args, signal) => this.submitCall(args, signal),
      log: (entry) => log({ ...entry, scope: 'mcp' }),
    });
    await this.gateway.start();
    const mcpServers: AcpMcpServer[] = [this.gateway.acpServerEntry()];
    const client = new AcpClient({
      command: this.deps.bin, args: this.deps.args ?? ['acp'], cwd: this.deps.cwd, env,
      onUpdate: (params) => this.onUpdate(params),
      ...(this.deps.onPermission !== undefined || this.deps.onElicitation !== undefined ? { onPermission: this.deps.onPermission, onElicitation: this.deps.onElicitation } : {}),
      onStderr: (line) => log({ event: 'acp-stderr', line: line.slice(0, 500) }),
      onExit: (info) => {
        log({ event: 'acp-exit', code: info.code, signal: info.signal, finished: this.finishedFlag });
        if (!this.finishedFlag && !this.closed) {
          this.queue.push({ kind: 'error', message: 'OpenCode ACP process exited unexpectedly (code=' + String(info.code) + ')' });
        }
      },
    });
    this.client = client;
    await client.start();
    log({ event: 'acp-started', pid: client.pid });
    await client.initialize();
    let sessionId: string | undefined;
    let attachMode: 'new' | 'resume' = 'new';
    if (this.deps.resumeSessionId !== undefined) {
      try {
        const resumed = await client.resumeSession({ sessionId: this.deps.resumeSessionId, cwd: this.deps.cwd, mcpServers });
        sessionId = this.deps.resumeSessionId;
        attachMode = 'resume';
        log({ event: 'acp-session-resumed', sessionId, modes: resumed?.modes?.availableModes?.map((m) => m.id) });
      } catch (error) {
        log({ event: 'acp-resume-failed', error: errorText(error), fallback: 'session/new' });
      }
    }
    if (sessionId === undefined) {
      const created = await client.newSession({ cwd: this.deps.cwd, mcpServers });
      sessionId = created.sessionId;
      log({ event: 'acp-session-created', sessionId, modes: created.modes?.availableModes?.map((m) => m.id), configOptions: created.configOptions?.map((c) => c.id) });
    }
    this.opencodeSessionId = sessionId;
    this.deps.onOpencodeSession?.(sessionId);
    // 选择模型 / 自定义 agent 模式。
    await client.setConfigOption(sessionId, 'model', this.deps.model);
    const modeResult = await client.setMode(sessionId, OPENCODE_AGENT_ID);
    log({ event: 'acp-mode-set', mode: OPENCODE_AGENT_ID, ok: true, resultKeys: modeResult !== null && typeof modeResult === 'object' ? Object.keys(modeResult) : undefined });
    if (this.deps.reasoningEffort !== undefined && this.deps.reasoningEffort !== 'off') {
      try { await client.setConfigOption(sessionId, 'effort', this.deps.reasoningEffort); } catch (error) { log({ event: 'acp-effort-ignored', effort: this.deps.reasoningEffort, error: errorText(error) }); }
    }
    const timeoutMs = input.promptTimeoutMs ?? 30 * 60 * 1000;
    void client.prompt(sessionId, input.blocks, timeoutMs).then(
      (result) => {
        log({ event: 'acp-prompt-done', stopReason: result?.stopReason, usage: result?.usage });
        this.queue.push({ kind: 'done', stopReason: String(result?.stopReason ?? 'end_turn'), usage: result?.usage });
      },
      (error: unknown) => {
        if (this.closed || this.abortReason !== undefined) return;
        const info = extractAcpUpstreamError(error);
        const providerRetryAfterMs = providerRetryAfterMsFor(info);
        log({ event: 'acp-prompt-error', error: errorStack(error), errorName: info.errorName, status: info.status, retryAfterMs: info.retryAfterMs, providerRetryAfterMs });
        this.queue.push({ kind: 'error', message: appendAcpErrorDetails(acpErrorMessage(error) ?? errorText(error), info), code: acpFailureCode(info), status: info.status, providerRetryAfterMs, errorName: info.errorName, retryAfterMs: info.retryAfterMs });
      },
    );
  }

  /** 正常收尾：关网关、请求关闭 OpenCode 会话、退出 ACP 进程。 */
  async finish(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.finishedFlag = true;
    this.clearIdleTimer();
    this.failPending('OpenCode turn finished');
    await this.teardown();
    this.queue.close();
  }

  /** 取消/中断：发 session/cancel、拒绝未决 MCP 调用、杀进程、关闭队列。 */
  async abort(reason: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abortReason = reason;
    this.clearIdleTimer();
    this.deps.log({ event: 'turn-abort', reason });
    this.failPending(reason);
    try {
      const c = this.client;
      if (c !== undefined && this.opencodeSessionId !== undefined) c.cancel(this.opencodeSessionId);
    } catch { /* ignore */ }
    await this.teardown();
    this.queue.close();
  }

  private failPending(reason: string): void {
    const error = new Error(reason);
    if (this.awaitingCall !== undefined) {
      const c = this.awaitingCall;
      this.awaitingCall = undefined;
      try { c.reject(error); } catch { /* ignore */ }
    }
    for (const c of this.calls) {
      if (c.yielded && c === this.awaitingCall) continue;
      try { c.reject(error); } catch { /* ignore */ }
    }
    this.calls = [];
  }

  private async teardown(): Promise<void> {
    const gateway = this.gateway;
    this.gateway = undefined;
    try { await gateway?.close(); } catch { /* ignore */ }
    const client = this.client;
    this.client = undefined;
    if (client !== undefined) {
      try {
        if (this.opencodeSessionId !== undefined) await Promise.race([client.closeSession(this.opencodeSessionId), new Promise<void>((r) => setTimeout(r, 1500))]);
      } catch { /* ignore */ }
      try { await client.shutdown(1500); } catch { try { client.killTree(); } catch { /* ignore */ } }
    }
  }
}

/** 随机 DSH tool-call id。 */
export function newToolCallId(): string {
  return 'call_opencode_' + randomBytes(8).toString('hex');
}
