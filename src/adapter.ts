/** OpenCode ↔ DSH LlmAdapter：OpenCode 作为 DSH 模型；MCP dshbridge_run_code 调用被映射为真实 DSH root run_code tool-call。 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DshGenerateOptions, DshImageAttachmentRef, DshLlmReasoningEffortInfo, DshModelInfo, DshPreparedCall, DshResolvedModelInfo, DshStreamChunk, DshTokenUsage } from './dsh-types.js';
import type { McpImageContent } from './mcp-gateway.js';
import { OpenCodeTurn, newToolCallId, type TurnDeps } from './turn.js';
import { baseRunCodeDescription, buildNewTurnPrompt, extractPromptsFromOptions, lastToolResult, errorStream } from './prompt.js';
import { parseVariantModel, variantForPreset, VARIANTS, type BridgeVariant } from './variants.js';
import { buildFallbackBaseDescription, buildFallbackSdk, filterFallbackTools, parseFallbackProgram } from './fallback.js';
import { needsWrapper, wrapProgram } from './wrapper.js';
import { errorStack, errorText } from './util.js';

export interface CatalogModel {
  id: string;
  name: string;
  description?: string;
  inputModalities?: readonly string[];
  contextWindow?: number;
}

export interface AdapterDeps {
  providerId: string;
  log: (entry: Record<string, unknown>) => void;
  resolveWorkspace: (sessionId?: string) => string;
  getAgent?: (sessionId?: string) => any;
  readImage?: (ref: any, signal?: AbortSignal) => Promise<Uint8Array>;
  /** DSH 附件服务：普通文件引用 → 宿主只读路径（用于把用户上传的文件/音视频转成 ACP resource_link）。 */
  filePath?: (ref: any) => string | undefined;
  /** 辅助请求（purpose 非空）转发到非桥接 provider。 */
  forwardAuxiliary: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk>;
  bin: string;
  args?: string[];
  /** 当前 DSH 会话的 agent preset（ptc/chat/minimal/standard...）；桥接据此自动选择变体与执行模式。 */
  resolvePreset?: (sessionId?: string) => string | undefined;
  sessionsFile?: string;
  onPermission?: (params: any) => Promise<any>;
  onElicitation?: (params: any) => Promise<unknown>;
  /** 每轮开始时可注入的附加 system 段（调试/环境信息）；默认无。 */
  systemNote?: string;
  loadCatalog: () => Promise<CatalogModel[]>;
}

interface SessionState {
  opencodeSessionId?: string;
  sentCount: number;
  variant: BridgeVariant;
  /** ptc：DSH 提供 run_code，走真实 root run_code；fallback：无 run_code，解析程序回退成单个 DSH 原生工具调用。 */
  mode?: 'ptc' | 'fallback';
  activeTurn?: OpenCodeTurn;
}

const REASONING_EFFORTS: readonly DshLlmReasoningEffortInfo[] = [
  { id: 'off', name: '关闭' },
  { id: 'minimal', name: 'Minimal' },
  { id: 'low', name: '低' },
  { id: 'medium', name: '中' },
  { id: 'high', name: '高' },
  { id: 'max', name: '最高' },
];

const ZERO_USAGE: DshTokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

export class OpenCodeBridgeAdapter {
  private readonly sessions = new Map<string, SessionState>();
  private readonly deps: AdapterDeps;

  constructor(deps: AdapterDeps) {
    this.deps = deps;
    if (deps.sessionsFile !== undefined) this.loadSessions(deps.sessionsFile);
  }

  providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: 'OpenCode Bridge (Next)' };
  }

  providerRetryPolicy(): undefined { return undefined; }

  imageRequestPricing(): undefined { return undefined; }

  imageRequestTarget(_provider: string, _model: string, image: any): { width: number; height: number; maxImageBytes: number; imageTargetBytes: number; maxBytes: number } {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes, maxBytes: image.bytes };
  }

  async listModels(provider: string): Promise<readonly DshModelInfo[]> {
    const catalog = await this.deps.loadCatalog();
    return catalog.map((m) => ({
      provider,
      id: m.id,
      name: m.name,
      ...(m.description !== undefined ? { description: m.description } : {}),
      inputModalities: m.inputModalities ?? ['text', 'image'],
    }));
  }

  async resolveModel(provider: string, model: string): Promise<DshResolvedModelInfo> {
    // legacy 兼容：若旧会话 model id 带 @chat/@minimal 后缀，仅剥离后缀取基础模型；变体/模式由当前 DSH preset 决定。
    const { baseModel } = parseVariantModel(model);
    let catalog: CatalogModel[] = [];
    try { catalog = await this.deps.loadCatalog(); } catch { /* ignore */ }
    const found = catalog.find((m) => m.id === baseModel);
    return {
      provider,
      id: model,
      name: found?.name ?? baseModel,
      ...(found?.description !== undefined ? { description: found.description } : {}),
      inputModalities: found?.inputModalities ?? ['text', 'image'],
      context: { contextWindow: found?.contextWindow ?? 200000 },
      reasoning: { efforts: REASONING_EFFORTS.map((e) => ({ ...e })) },
    };
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<DshPreparedCall> {
    return {
      model: await this.resolveModel(provider, model),
      stream: (options: DshGenerateOptions) => this.stream(options),
    };
  }

  stream(options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
    if (options.purpose !== undefined) return this.deps.forwardAuxiliary(options);
    return this.runConversation(options);
  }

  private stateFor(sessionId: string, variant: BridgeVariant, mode: 'ptc' | 'fallback'): SessionState {
    let state = this.sessions.get(sessionId);
    if (state === undefined) {
      state = { sentCount: 0, variant, mode };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  /** DSH 会话结束/取消时清理其活动回合。 */
  async notifySessionEnded(sessionId: string, reason = 'DSH session ended'): Promise<void> {
    for (const [key, state] of this.sessions) {
      if (key !== sessionId && !key.startsWith(sessionId)) continue;
      const turn = state.activeTurn;
      state.activeTurn = undefined;
      if (turn !== undefined && !turn.finished) await turn.abort(reason);
    }
  }

  async disposeAll(): Promise<void> {
    for (const [, state] of this.sessions) {
      const turn = state.activeTurn;
      state.activeTurn = undefined;
      if (turn !== undefined && !turn.finished) await turn.abort('bridge plugin disposed');
    }
    this.sessions.clear();
  }

  private async *runConversation(options: DshGenerateOptions): AsyncGenerator<DshStreamChunk> {
    const sessionId = options.sessionId !== undefined ? String(options.sessionId) : 'oneshot-' + randomBytes(6).toString('hex');
    const declaredTools = options.tools ?? [];
    const mode: 'ptc' | 'fallback' = declaredTools.some((tool) => tool.name === 'run_code') ? 'ptc' : 'fallback';
    const preset = this.deps.resolvePreset?.(sessionId);
    const legacy = parseVariantModel(options.model);
    const baseModel = legacy.baseModel;
    // DSH preset → 变体：ptc→agent，chat→chat，minimal→minimal，standard 等 legacy→ptc→agent；无 preset 时回退 legacy 后缀/默认 agent。
    const variant = preset !== undefined ? variantForPreset(preset) : legacy.variant;
    const state = this.stateFor(sessionId, variant, mode);
    const modeChanged = state.mode !== undefined && state.mode !== mode;
    if (state.mode === undefined) state.mode = mode;
    const last = lastToolResult(options);
    let turn = state.activeTurn;

    if (turn !== undefined) {
      const awaiting = turn.awaiting();
      let resolved = false;
      if (awaiting !== undefined && last !== undefined) {
        // DSH 工具结果里的图片（如截图）：读取字节后以 MCP image 内容块回传，OpenCode 模型才能看到。
        let images: McpImageContent[] = [];
        let text = last.text;
        if (last.images.length > 0) {
          const read = await this.readToolResultImages(last.images, options.signal);
          images = read.images;
          if (read.notes.length > 0) text = text.length > 0 ? text + '\n' + read.notes.join('\n') : read.notes.join('\n');
        }
        resolved = turn.resolveAwaiting(text, last.isError, last.toolCallId, images);
      }
      if (resolved) {
        state.sentCount = options.messages.length;
        this.deps.log({ event: 'turn-continue', dshSessionId: sessionId, toolCallId: last?.toolCallId, isError: last?.isError === true, waiting: awaiting?.id, imageCount: last?.images.length ?? 0 });
      } else {
        this.deps.log({ event: 'turn-superseded', dshSessionId: sessionId, awaiting: awaiting !== undefined, hasToolResult: last !== undefined, finished: turn.finished });
        await turn.abort('superseded by a new DSH request');
        state.activeTurn = undefined;
        turn = undefined;
      }
    }

    if (turn === undefined) {
      const prompts = extractPromptsFromOptions(options, variant);
      if (this.deps.systemNote !== undefined && this.deps.systemNote !== '') prompts.system = prompts.system + '\n\n' + this.deps.systemNote;
      const whitelist = VARIANTS[variant].whitelist;
      const fallbackTools = mode === 'fallback' ? filterFallbackTools(declaredTools, whitelist) : [];
      if (mode === 'fallback') prompts.sdk = buildFallbackSdk(fallbackTools);
      const built = await buildNewTurnPrompt(options.messages, state.sentCount, { ...(this.deps.readImage !== undefined ? { readImage: this.deps.readImage } : {}), ...(this.deps.filePath !== undefined ? { filePath: this.deps.filePath } : {}) }, options.signal);
      state.sentCount = built.nextCount;
      if (built.blocks.length === 0 || built.textLength === 0) {
        yield* errorStream('EMPTY_PROMPT', 'OpenCode bridge: no user input found in the DSH request');
        return;
      }
      // 变体/执行模式切换或没有 OpenCode 会话绑定时新建；否则 resume。
      let resumeSessionId: string | undefined = state.opencodeSessionId;
      if (state.variant !== variant || modeChanged) {
        this.deps.log({ event: 'turn-mode-changed', fromVariant: state.variant, toVariant: variant, fromMode: state.mode, toMode: mode, preset, dropResume: true });
        state.variant = variant;
        state.mode = mode;
        resumeSessionId = undefined;
        state.opencodeSessionId = undefined;
      }
      const baseDescription = mode === 'ptc' ? baseRunCodeDescription(options) : buildFallbackBaseDescription(preset);
      const turnDeps: TurnDeps = {
        dshSessionId: sessionId,
        variant,
        model: baseModel,
        ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
        cwd: this.deps.resolveWorkspace(sessionId),
        bin: this.deps.bin,
        ...(this.deps.args !== undefined ? { args: this.deps.args } : {}),
        prompts,
        ...(baseDescription !== undefined ? { baseDescription } : {}),
        ...(mode === 'fallback' ? { compat: true } : {}),
        log: this.deps.log,
        ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
        onOpencodeSession: (ocId) => { state.opencodeSessionId = ocId; this.saveSessions(); },
        ...(this.deps.onPermission !== undefined ? { onPermission: this.deps.onPermission } : {}),
        ...(this.deps.onElicitation !== undefined ? { onElicitation: this.deps.onElicitation } : {}),
      };
      const fresh = new OpenCodeTurn(turnDeps);
      state.activeTurn = fresh;
      try {
        await fresh.start({ blocks: built.blocks });
        turn = fresh;
      } catch (error) {
        this.deps.log({ event: 'turn-start-failed', error: errorStack(error) });
        state.activeTurn = undefined;
        await fresh.abort('start failed').catch(() => undefined);
        yield* errorStream('OPENCODE_START_FAILED', 'OpenCode bridge failed to start OpenCode session: ' + errorText(error));
        return;
      }
      this.deps.log({ event: 'turn-started', dshSessionId: sessionId, variant, mode, ...(preset !== undefined ? { preset } : {}), model: baseModel, blocks: built.blocks.length, ...(mode === 'fallback' ? { nativeTools: fallbackTools.map((t) => t.name) } : {}) });
    }

    yield* this.relay(turn, options, state);
  }

  private async *relay(turn: OpenCodeTurn, options: DshGenerateOptions, state: SessionState): AsyncGenerator<DshStreamChunk> {
    const variant = state.variant;
    const mode = state.mode ?? 'ptc';
    const whitelist = VARIANTS[variant].whitelist;
    let blockIndex = 0;
    let openKind: 'text' | 'reasoning' | undefined;
    let openText = '';
    let aborted = false;
    const onAbort = (): void => {
      aborted = true;
      void turn.abort('DSH request aborted').catch(() => undefined);
    };
    if (options.signal !== undefined) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }
    const closeOpen = function* (): Generator<DshStreamChunk> {
      if (openKind === undefined) return;
      yield { type: 'block-end', index: blockIndex, block: openKind === 'text' ? { type: 'text', text: openText } : { type: 'reasoning', text: openText } };
      blockIndex += 1;
      openKind = undefined;
      openText = '';
    };
    try {
      while (true) {
        if (aborted) { return; }
        const ev = await turn.queue.next();
        if (ev === undefined) {
          yield* closeOpen();
          if (!turn.finished) {
            state.activeTurn = undefined;
            yield* errorStream('OPENCODE_STREAM_ENDED', 'OpenCode bridge: OpenCode stream ended without a result');
          }
          return;
        }
        if (ev.kind === 'text' || ev.kind === 'reasoning') {
          const kind = ev.kind === 'text' ? 'text' : 'reasoning';
          if (openKind !== kind) {
            yield* closeOpen();
            openKind = kind;
            openText = '';
            yield { type: 'block-start', index: blockIndex, blockType: kind };
          }
          openText += ev.text;
          if (kind === 'text') yield { type: 'text-delta', index: blockIndex, text: ev.text };
          else yield { type: 'reasoning-delta', index: blockIndex, text: ev.text };
          continue;
        }
        if (ev.kind === 'mcp-call') {
          yield* closeOpen();
          const call = ev.call;
          if (mode === 'fallback') {
            // 0.4.0 非 PTC preset：当前会话没有 run_code。根据程序内容回退为单个 DSH 原生工具调用；无对应工具/无法解析则返回 MCP 错误。
            const available = filterFallbackTools(options.tools ?? [], whitelist).map((tool) => tool.name);
            const parsedCall = parseFallbackProgram(call.args.code, available);
            if (parsedCall.kind === 'error') {
              this.deps.log({ event: 'fallback-rejected', dshSessionId: turn.dshSessionId, mcpCall: call.id, error: parsedCall.message.slice(0, 600), codePreview: call.args.code.slice(0, 500) });
              call.resolve({ text: parsedCall.message, isError: true });
              continue;
            }
            const dshCallId = newToolCallId();
            turn.setAwaitingCallId(call, dshCallId);
            const argsJson = JSON.stringify(parsedCall.args);
            this.deps.log({ event: 'yield-root-native-tool', dshSessionId: turn.dshSessionId, callId: dshCallId, mcpCall: call.id, toolName: parsedCall.name, argsLength: argsJson.length });
            yield { type: 'block-start', index: blockIndex, blockType: 'tool-call' };
            yield { type: 'tool-call-delta', index: blockIndex, id: dshCallId as any, name: parsedCall.name, argumentsDelta: argsJson };
            yield { type: 'block-end', index: blockIndex, block: { type: 'tool-call', id: dshCallId as any, name: parsedCall.name, arguments: argsJson } };
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            state.sentCount = options.messages.length;
            return;
          }
          const dshCallId = newToolCallId();
          turn.setAwaitingCallId(call, dshCallId);
          const code = needsWrapper(whitelist) ? wrapProgram(call.args.code, whitelist) : call.args.code;
          const args: Record<string, unknown> = { code, description: call.args.description.trim().length > 0 ? call.args.description : 'Run DSH PTC program' };
          if (call.args.timeoutMs !== undefined) args.timeoutMs = call.args.timeoutMs;
          const argsJson = JSON.stringify(args);
          this.deps.log({ event: 'yield-root-run-code', dshSessionId: turn.dshSessionId, callId: dshCallId, mcpCall: call.id, codeLength: code.length, wrapped: needsWrapper(whitelist) });
          yield { type: 'block-start', index: blockIndex, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index: blockIndex, id: dshCallId as any, name: 'run_code', argumentsDelta: argsJson };
          yield { type: 'block-end', index: blockIndex, block: { type: 'tool-call', id: dshCallId as any, name: 'run_code', arguments: argsJson } };
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          state.sentCount = options.messages.length;
          return;
        }
        if (ev.kind === 'done') {
          yield* closeOpen();
          const usage = mapUsage(ev.usage);
          yield { type: 'usage', usage };
          state.activeTurn = undefined;
          await turn.finish().catch(() => undefined);
          if (ev.stopReason === 'cancelled') {
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'OpenCode cancelled the prompt', code: 'OPENCODE_CANCELLED' } } };
          } else if (ev.stopReason === 'max_tokens' || ev.stopReason === 'max-tokens') {
            yield { type: 'finish', reason: { kind: 'max-tokens' } };
          } else {
            yield { type: 'finish', reason: { kind: 'stop' } };
          }
          return;
        }
        if (ev.kind === 'error') {
          yield* closeOpen();
          state.activeTurn = undefined;
          await turn.finish().catch(() => undefined);
          yield* errorStream(ev.code ?? 'OPENCODE_ERROR', ev.message, { status: ev.status, providerRetryAfterMs: ev.providerRetryAfterMs });
          return;
        }
      }
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  /** 读取 DSH 工具结果中的图片；失败时返回占位说明（不中断回合）。 */
  private async readToolResultImages(refs: readonly DshImageAttachmentRef[], signal?: AbortSignal): Promise<{ images: McpImageContent[]; notes: string[] }> {
    const images: McpImageContent[] = [];
    const notes: string[] = [];
    for (const ref of refs) {
      if (this.deps.readImage === undefined) {
        notes.push('[image result unavailable: attachments service not configured]');
        continue;
      }
      try {
        const data = await this.deps.readImage(ref, signal);
        images.push({ data: Buffer.from(data).toString('base64'), mimeType: String((ref as any).mediaType ?? 'image/png') });
      } catch (error) {
        this.deps.log({ event: 'tool-image-read-failed', name: (ref as any).name, error: errorText(error) });
        notes.push('[image result unavailable: ' + String((ref as any).name ?? (ref as any).attachmentId) + ']');
      }
    }
    return { images, notes };
  }

  private loadSessions(file: string): void {
    try {
      if (!existsSync(file)) return;
      const data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { opencodeSessionId?: string; sentCount?: number; variant?: string }>;
      for (const [k, v] of Object.entries(data)) {
        if (typeof v?.opencodeSessionId !== 'string') continue;
        const variant: BridgeVariant = v.variant === 'chat' || v.variant === 'minimal' ? v.variant : 'agent';
        this.sessions.set(k, { opencodeSessionId: v.opencodeSessionId, sentCount: 0, variant });
      }
    } catch { /* ignore corrupt store */ }
  }

  private saveSessions(): void {
    const file = this.deps.sessionsFile;
    if (file === undefined) return;
    try {
      const out: Record<string, { opencodeSessionId?: string; variant: string; updatedAt: string }> = {};
      for (const [k, s] of this.sessions) if (s.opencodeSessionId !== undefined) out[k] = { opencodeSessionId: s.opencodeSessionId, variant: s.variant, updatedAt: new Date().toISOString() };
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(out, null, 2), 'utf8');
    } catch { /* ignore */ }
  }
}

function mapUsage(usage: any): DshTokenUsage {
  if (usage === undefined || usage === null || typeof usage !== 'object') return ZERO_USAGE;
  const input = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0;
  const output = typeof usage.outputTokens === 'number' ? usage.outputTokens : 0;
  const total = typeof usage.totalTokens === 'number' ? usage.totalTokens : input + output;
  const out: DshTokenUsage = { inputTokens: input, outputTokens: output, totalTokens: total };
  if (typeof usage.cachedReadTokens === 'number' || typeof usage.cacheReadTokens === 'number') {
    out.cacheReadTokens = typeof usage.cachedReadTokens === 'number' ? usage.cachedReadTokens : usage.cacheReadTokens;
  }
  if (typeof usage.thoughtTokens === 'number' || typeof usage.reasoningTokens === 'number') {
    out.reasoningTokens = typeof usage.thoughtTokens === 'number' ? usage.thoughtTokens : usage.reasoningTokens;
  }
  if (typeof usage.cachedWriteTokens === 'number' || typeof usage.cacheWriteTokens === 'number') {
    out.cacheWriteTokens = typeof usage.cachedWriteTokens === 'number' ? usage.cachedWriteTokens : usage.cacheWriteTokens;
  }
  return out;
}
