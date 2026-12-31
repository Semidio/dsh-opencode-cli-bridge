import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DshImageAttachmentRef, DshImageRequestTarget, DshResolvedRetryPolicy, DshStreamChunk, DshTokenUsage } from "./dsh-types.js";
import type { CliDiagnostic, CliTimeouts } from "./types.js";
import { buildPrompt, buildDeltaPrompt, collectImages } from "./prompt.js";
import type { PromptMessage, PromptImageRef } from "./prompt.js";
import { toModelInfo, modelReasoningInfo, variantForEffort, resolveContextWindow } from "./catalog.js";
import type { CatalogModel, ResolvedModelInfo } from "./catalog.js";
import { streamDshChunks } from "./cli-bridge.js";
import type { SessionStore } from "./session-store.js";

export interface AdapterGenerateOptions {
  provider: string;
  model: string;
  system?: string;
  messages: readonly PromptMessage[];
  /** 思考强度（DSH GenerateOptions.reasoningEffort）；经 `--model provider/model#variant` 透传给 OpenCode CLI。 */
  reasoningEffort?: string;
  /**
   * DSH 请求用途（GenerateOptions.purpose）。对话回合不带值；`session-title`、
   * `timeline-report`、compaction 等辅助调用会带值，且复用同一个 DSH sessionId。
   */
  purpose?: string;
  signal?: AbortSignal;
  sessionId?: string;
}

export interface OpencodeBridgeDeps {
  resolveWorkspace: (sessionId?: string) => string;
  /** `listModels` 出口：按设置过滤后的可见模型目录。 */
  listModelEntries: () => Promise<readonly CatalogModel[]>;
  /**
   * `resolveModel` 用完整目录（含被过滤隐藏的模型），保证会话里残留的模型仍能取到
   * 准确的 inputModalities / contextWindow；缺省沿用 listModelEntries。
   */
  resolveModelEntries?: () => Promise<readonly CatalogModel[]>;
  /** 会话绑定账本（1:1 透传桥）：DSH 会话 ↔ OC 会话 + 已送达消息水位。 */
  sessionStore: SessionStore;
  /**
   * 读取 DSH 图片附件字节（0.4 宿主：`ctx.attachments.readImage(ref, signal)` 的 `.data`）。
   * 未提供时带图片的请求返回 ATTACHMENT_FAILED；纯文本请求不受影响。
   */
  readAttachment?: (ref: DshImageAttachmentRef, signal?: AbortSignal) => Promise<Uint8Array>;
  cli?: { command?: string; extraArgs?: string[]; timeouts?: Partial<CliTimeouts> };
  onDiagnostic?: (d: CliDiagnostic) => void;
  /** 取证钩子：请求开始时拿到完整 prompt（调试用，宿主可落盘）；不得抛异常影响主流程。 */
  onRequestStart?: (info: { prompt: string; model: string; workspace: string; sessionId?: string; reasoningEffort?: string; ocSessionId?: string }) => void;
  /** 取证钩子：请求结束时拿到终态摘要。 */
  onRequestEnd?: (info: {
    model: string;
    durationMs: number;
    textChars: number;
    finishKind: string;
    finishCode?: string;
  }) => void;
}

const ZERO_TOKEN_USAGE: DshTokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
};

async function* errorFinishStream(code: string, message: string): AsyncIterable<DshStreamChunk> {
  yield { type: "usage", usage: ZERO_TOKEN_USAGE };
  yield { type: "finish", reason: { kind: "error", failure: { message, code } } };
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 根据媒体类型（或文件名）给临时图片文件挑扩展名，便于 OpenCode/模型识别格式。 */
function imageExtension(ref: PromptImageRef): string {
  const mt = typeof ref.mediaType === "string" ? ref.mediaType.toLowerCase() : "";
  if (mt.includes("png")) return "png";
  if (mt.includes("jpeg") || mt.includes("jpg")) return "jpg";
  if (mt.includes("webp")) return "webp";
  if (mt.includes("gif")) return "gif";
  const name = typeof ref.name === "string" ? ref.name : "";
  const m = /\.([a-z0-9]{2,5})$/i.exec(name);
  return m !== null ? m[1]!.toLowerCase() : "img";
}

/**
 * DSH LlmAdapter 的结构化实现（不 import DSH 运行时；G2/G9）。
 * 八个方法（DSH 0.2.1 起含 `imageRequestTarget`）与 @deepseek-ai/dsh-llm 的 LlmAdapter 合同同名同形。
 */
export class OpencodeBridgeAdapter {
  readonly #deps: OpencodeBridgeDeps;

  constructor(deps: OpencodeBridgeDeps) {
    this.#deps = deps;
  }

  providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: "OpenCode Bridge" };
  }

  /**
   * 收紧 DSH 侧重试：CLI 进程级失败（超时/崩溃）重试代价极高（每次 30s+ 等待），
   * 且重试链会把多次失败信息混排进 UI。按 TODO-21「每轮最多一次内部重试」取
   * maxRetries: 1（DSH 默认策略允许 5 次，见 ISSUE-006）。
   */
  providerRetryPolicy(): DshResolvedRetryPolicy {
    return {
      mode: "normal",
      maxRetries: 1,
      retryableCodes: ["RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT"],
      backoff: { initialDelayMs: 1_000, maxDelayMs: 3_000, jitterRatio: 0.2 },
    };
  }

  imageRequestPricing(): undefined {
    return undefined;
  }

  /**
   * DSH 0.2.1 起 LlmAdapter 第八方法（ISSUE-003）：返回图片的请求侧目标。
   * 与基类默认实现同语义：本桥不缩放图片，保留归一化原图（宽/高/字节数直通）。
   * DSH 0.4 起字段改为 `maxImageBytes` + `imageTargetBytes`；旧宿主读 `maxBytes`，
   * 所以三个字节字段都给出同一数值。运行时 `LlmRuntime.imageRequestTarget`
   * 是硬调用（无 `?.`），缺失即 TypeError。
   */
  imageRequestTarget(
    _provider: string,
    _model: string,
    image: DshImageAttachmentRef,
  ): DshImageRequestTarget {
    return {
      width: image.width,
      height: image.height,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes,
      maxBytes: image.bytes,
    };
  }

  async listModels(provider: string): Promise<readonly ReturnType<typeof toModelInfo>[]> {
    const entries = await this.#deps.listModelEntries();
    return entries.map((entry) => toModelInfo(provider, entry));
  }

  async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<ResolvedModelInfo> {
    const entries = await (this.#deps.resolveModelEntries ?? this.#deps.listModelEntries)();
    const found = entries.find((m) => m.id === model);
    const info: ReturnType<typeof toModelInfo> = found !== undefined
      ? toModelInfo(provider, found)
      : {
          provider,
          id: model,
          name: model,
          // 未在目录缓存中的未知模型：OpenCode CLI 实测可用 --file 收图，按支持图片处理。
          inputModalities: ["text", "image"] as const,
        };
    // DSH compaction-basic 要求 resolved model 带 `context.contextWindow`：
    // 缺失时切换模型/压缩直接报 `no context capacity for <provider>/<model>`。
    // 目录元数据给出优先，否则用保守默认值。
    return {
      ...info,
      context: { contextWindow: resolveContextWindow(found?.contextWindow) },
      // 声明 reasoning 档位（ISSUE-003 问题 2）：不声明时 DSH 0.2.1 对携带
      // reasoningEffort 的请求在 I/O 前抛 UNSUPPORTED_REASONING_EFFORT。
      reasoning: modelReasoningInfo(),
    };
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: AdapterGenerateOptions) => this.stream(options),
    };
  }

  stream(options: AdapterGenerateOptions): AsyncIterable<DshStreamChunk> {
    // 辅助调用（带 purpose）不属于对话回合：不进取证摘要，避免 requests.log 与
    // last-request.md 被标题请求覆盖。
    if (options.purpose !== undefined) return this.#runTurn(options, true);
    return this.#wrapSummary(this.#runTurn(options, true), options.model);
  }

  /**
   * 一轮透传调度（计划 2026-10-19-oc-session-passthrough 语义七条）：
   * 1) 查绑定；2) 漂移检测（消息数 < 账本 → 丢绑定全量重放）；3) 增量构建（无新消息时重发末条）；
   * 4) `--session` 续接；5) 首个 OC 会话 id 到达时推进账本；6) 会话失效回退一次（重建+全量重放）。
   */
  async *#runTurn(options: AdapterGenerateOptions, allowResync: boolean): AsyncIterable<DshStreamChunk> {
    // 辅助调用（DSH 标题生成、timeline 报告、压缩等）带 `purpose`，但复用对话的
    // DSH sessionId。若照常读写会话账本，标题请求会抢占 OC 会话绑定（把绑定指向
    // 标题会话），下一轮对话就会拿着标题生成指令去续答，只回一个标题——
    // 实机表现「首次正常、同会话再次提问只返回标题」。故辅助调用必须走无绑定路径。
    if (options.purpose !== undefined) {
      yield* this.#runAuxiliaryTurn(options);
      return;
    }
    const deps = this.#deps;
    const dshId = options.sessionId ?? "";
    const store = deps.sessionStore;
    let binding = store.get(dshId);
    if (binding !== undefined && options.messages.length < binding.sentCount) {
      store.delete(dshId);
      binding = undefined;
    }
    const delta = buildDeltaPrompt({
      system: options.system,
      messages: options.messages,
      sentCount: binding?.sentCount ?? 0,
      systemHash: binding?.systemHash ?? "",
    });
    const usingDelta = delta.text !== "";
    const prompt = usingDelta
      ? delta.text
      : (binding !== undefined ? buildPrompt({ messages: options.messages.slice(-1) }) : "");
    // 图片附件：增量回合只带 [sentCount, end) 的新图；回退重放末条时带末条消息里的图。
    const imageRefs = usingDelta
      ? delta.images
      : (binding !== undefined ? collectImages(options.messages, options.messages.length - 1) : []);
    const workspace = prompt === "" ? "" : deps.resolveWorkspace(options.sessionId);
    try {
      deps.onRequestStart?.({
        prompt,
        model: options.model,
        workspace,
        sessionId: options.sessionId,
        reasoningEffort: options.reasoningEffort,
        ocSessionId: binding?.ocSessionId,
      });
    } catch { /* 取证钩子不得影响主流程 */ }
    if (prompt === "") {
      yield* errorFinishStream("PROMPT_FAILED", "Empty request");
      return;
    }

    let materialized: { files: string[]; cleanup: () => void };
    try {
      materialized = await this.#materializeImages(imageRefs, options.signal);
    } catch (e) {
      yield* errorFinishStream("ATTACHMENT_FAILED", `Failed to read image attachment: ${errorText(e)}`);
      return;
    }

    let advanced = false;
    const advance = (ocSessionId: string): void => {
      if (advanced || ocSessionId === "") return;
      advanced = true;
      store.save({
        dshSessionId: dshId,
        ocSessionId,
        workspace,
        sentCount: delta.nextSentCount,
        systemHash: delta.nextSystemHash,
        updatedAt: new Date().toISOString(),
      });
    };
    let sessionLost = false;
    const onDiag = (d: CliDiagnostic): void => {
      if (d.kind === "stderr" && d.chunk.includes("Session not found")) sessionLost = true;
      try { deps.onDiagnostic?.(d); } catch { /* 诊断回调不影响主流程 */ }
    };

    const inner = streamDshChunks(
      {
        workspace,
        model: options.model,
        prompt,
        files: materialized.files,
        variant: variantForEffort(options.reasoningEffort),
        sessionId: binding?.ocSessionId,
        signal: options.signal,
        onSessionId: advance,
        onDiagnostic: onDiag,
        ...deps.cli,
      },
      {},
    );
    // usage/finish 尾巴缓存到最后再决定：会话失效时吞掉本次终态、换新会话全量重放一次
    const tail: DshStreamChunk[] = [];
    try {
      for await (const chunk of inner) {
        if (chunk.type === "usage" || chunk.type === "finish") {
          tail.push(chunk);
          continue;
        }
        yield chunk;
      }
    } finally {
      materialized.cleanup();
    }
    const lastFinish = tail.find((c) => c.type === "finish");
    const invalid = sessionLost || (
      lastFinish?.type === "finish"
      && lastFinish.reason.kind === "error"
      && "failure" in lastFinish.reason
      && lastFinish.reason.failure.code === "SESSION_INVALID"
    );
    if (allowResync && invalid && options.messages.length > 0) {
      store.delete(dshId);
      yield* this.#runTurn(options, false);
      return;
    }
    for (const chunk of tail) yield chunk;
  }

  /**
   * 辅助调用：不查/不写会话账本、不带 `--session`、不推进绑定。
   * 请求正文按完整 prompt（system + messages）发送，因为标题生成的 system 指令
   * 是模型产出标题的唯一依据。每次都会新建一个归档 OC 会话（`--archived`），
   * 不会污染交互会话，也不会出现在 OpenCode 会话列表里。
   */
  async *#runAuxiliaryTurn(options: AdapterGenerateOptions): AsyncIterable<DshStreamChunk> {
    const prompt = buildPrompt({ system: options.system, messages: options.messages });
    if (prompt === "") {
      yield* errorFinishStream("PROMPT_FAILED", "Empty request");
      return;
    }
    const workspace = this.#deps.resolveWorkspace(options.sessionId);
    let materialized: { files: string[]; cleanup: () => void };
    try {
      materialized = await this.#materializeImages(collectImages(options.messages, 0), options.signal);
    } catch (e) {
      yield* errorFinishStream("ATTACHMENT_FAILED", `Failed to read image attachment: ${errorText(e)}`);
      return;
    }
    try {
      const inner = streamDshChunks(
        {
          workspace,
          model: options.model,
          prompt,
          files: materialized.files,
          variant: variantForEffort(options.reasoningEffort),
          signal: options.signal,
          ...this.#deps.cli,
        },
        {},
      );
      for await (const chunk of inner) yield chunk;
    } finally {
      materialized.cleanup();
    }
  }

  /**
   * 把 DSH 图片附件字节落到临时文件，供 `opencode run --file <path>` 附加。
   * 调用方负责在流结束（含异常/取消）后执行 `cleanup()` 删除整个临时目录。
   */
  async #materializeImages(
    refs: readonly PromptImageRef[],
    signal?: AbortSignal,
  ): Promise<{ files: string[]; cleanup: () => void }> {
    if (refs.length === 0) return { files: [], cleanup: () => {} };
    const reader = this.#deps.readAttachment;
    if (typeof reader !== "function") throw new Error("attachment reader is not available");
    const dir = mkdtempSync(join(tmpdir(), "ocbridge-img-"));
    const cleanup = (): void => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch { /* 清理失败不影响主流程 */ }
    };
    const files: string[] = [];
    try {
      for (let i = 0; i < refs.length; i++) {
        signal?.throwIfAborted();
        const ref = refs[i] as PromptImageRef;
        const data = await reader(ref as unknown as DshImageAttachmentRef, signal);
        if (!(data instanceof Uint8Array) || data.byteLength === 0) {
          throw new Error(`attachment ${String(ref.attachmentId ?? i + 1)} has no image bytes`);
        }
        const file = join(dir, `image-${i + 1}.${imageExtension(ref)}`);
        writeFileSync(file, data);
        files.push(file);
      }
      return { files, cleanup };
    } catch (e) {
      cleanup();
      throw e;
    }
  }

  /** 取证：统计正文字符数与终态，请求收尾时经 onRequestEnd 回调（钩子异常不影响流）。 */
  #wrapSummary(inner: AsyncIterable<DshStreamChunk>, model: string): AsyncIterable<DshStreamChunk> {
    const deps = this.#deps;
    return (async function* () {
      const t0 = Date.now();
      let textChars = 0;
      let finishKind = "";
      let finishCode: string | undefined;
      try {
        for await (const chunk of inner) {
          if (chunk.type === "text-delta") textChars += chunk.text.length;
          if (chunk.type === "finish") {
            finishKind = chunk.reason.kind;
            finishCode = "failure" in chunk.reason ? chunk.reason.failure?.code : undefined;
          }
          yield chunk;
        }
      } finally {
        try {
          deps.onRequestEnd?.({ model, durationMs: Date.now() - t0, textChars, finishKind, finishCode });
        } catch { /* 取证钩子不得影响主流程 */ }
      }
    })();
  }
}
