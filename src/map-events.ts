import type { CliBridgeEvent, CliDiagnostic, CliUsage } from "./types.js";
import { ZERO_USAGE } from "./types.js";
import { toFinishMapping, type FinishMapping } from "./errors.js";
import { isRecord } from "./parse-lines.js";
import { extractUpstreamError } from "./upstream-error.js";

export interface MapperOptions {
  /**
   * step_finish 的 usage 聚合方式：
   * - "sum"：一轮内所有内部步骤累加（整轮 API 消耗总量；旧默认）；
   * - "last"：只保留最后一个内部步骤（DSH 口径：usage 被 tokenMeter 当作**当前上下文压力**，
   *   input + cacheRead + cacheWrite + output；累计值会让 DSH 误以为上下文有几百万 tokens）。
   *
   * 2027-01-01 实机：OpenCode 一轮 agent 跑 217 个内部步骤，累计 cacheRead 11,286,016，
   * DSH 记录 totalTokens=11,696,247，下一步压缩报
   * `summarization input of about 11676705 tokens leaves fewer than 16384 output tokens ...`。
   * 改为 "last" 后同一个最后步骤仅约 11.3 万 tokens。
   */
  usageMode?: "sum" | "last";
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function readUsage(part: Record<string, unknown>): CliUsage {
  const tokens = isRecord(part.tokens) ? part.tokens : {};
  const cache = isRecord(tokens.cache) ? tokens.cache : {};
  const input = num(tokens.input);
  const output = num(tokens.output);
  const reasoning = num(tokens.reasoning);
  const cacheRead = num(cache.read);
  const cacheWrite = num(cache.write);
  // OpenCode v2.3.0 的 step_finish 不再输出 tokens.total（v1 有）。
  // 按 v1 实测口径回算，保证 DSH usage/cost 面板不因缺字段归零：
  //   total = input + output + reasoning + cache.read
  const reportedTotal = num(tokens.total);
  return {
    total: reportedTotal !== 0 ? reportedTotal : input + output + reasoning + cacheRead,
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
  };
}

function addUsage(a: CliUsage, b: CliUsage): CliUsage {
  return {
    total: a.total + b.total,
    input: a.input + b.input,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  };
}

/**
 * 把 OpenCode 的原始 JSON 事件归一化为 CliBridgeEvent。
 * 纯逻辑、零 Node API。
 *
 * 关键约定（实测）：事件的 `type` 与 `part.type` 命名不一致 —— 解析以事件 `type` 为准。
 * tool_use 事件的 part.type 是 "tool"，不是 "tool_use"。
 */
export class OpenCodeEventMapper {
  readonly usageMode: "sum" | "last";

  #sessionId = "";
  #startedMessageIds = new Set<string>();
  #textByMessage = new Map<string, string>();
  #hasText = false;
  #usage: CliUsage = { ...ZERO_USAGE };
  #sawFinish = false;
  #sawAnyEvent = false;
  #sawErrorEvent = false;
  #lastMessageId: string | undefined;

  constructor(opts: MapperOptions = {}) {
    // 默认 "last"：DSH 的 tokenMeter 把 usage 当作当前上下文压力，不能用整轮内部步骤累计值。
    this.usageMode = opts.usageMode ?? "last";
  }

  get sessionId(): string { return this.#sessionId; }
  get hasText(): boolean { return this.#hasText; }
  get sawFinish(): boolean { return this.#sawFinish; }
  get sawAnyEvent(): boolean { return this.#sawAnyEvent; }
  get sawErrorEvent(): boolean { return this.#sawErrorEvent; }
  get lastMessageId(): string | undefined { return this.#lastMessageId; }

  get emittedText(): string {
    let out = "";
    for (const t of this.#textByMessage.values()) out += t;
    return out;
  }

  get usage(): CliUsage { return { ...this.#usage }; }

  push(raw: unknown): { events: CliBridgeEvent[]; diagnostics: CliDiagnostic[] } {
    const events: CliBridgeEvent[] = [];
    const diagnostics: CliDiagnostic[] = [];

    if (!isRecord(raw) || typeof raw.type !== "string") {
      diagnostics.push({ kind: "unknown-event", raw });
      return { events, diagnostics };
    }

    this.#sawAnyEvent = true;

    const sessionId = typeof raw.sessionID === "string" ? raw.sessionID : "";
    if (sessionId && !this.#sessionId) this.#sessionId = sessionId;

    const part = isRecord(raw.part) ? raw.part : {};
    const messageId = typeof part.messageID === "string" ? part.messageID : undefined;
    if (messageId) this.#lastMessageId = messageId;

    switch (raw.type) {
      case "step_start": {
        if (messageId && this.#startedMessageIds.has(messageId)) break;
        if (messageId) this.#startedMessageIds.add(messageId);
        events.push({ kind: "start", sessionId, messageId });
        break;
      }

      case "text": {
        const text = typeof part.text === "string" ? part.text : "";
        const key = messageId ?? "";
        this.#textByMessage.set(key, (this.#textByMessage.get(key) ?? "") + text);
        if (text.length > 0) this.#hasText = true;
        events.push({ kind: "text", sessionId, messageId, text });
        break;
      }

      case "reasoning": {
        const text = typeof part.text === "string" ? part.text : "";
        events.push({ kind: "reasoning", sessionId, messageId, text });
        break;
      }

      case "tool_use":
      case "tool_result": {
        events.push({ kind: "tool", sessionId, messageId, raw });
        break;
      }

      case "step_finish": {
        this.#usage = this.usageMode === "last"
          ? readUsage(part)
          : addUsage(this.#usage, readUsage(part));

        const mapping: FinishMapping = toFinishMapping(
          typeof part.reason === "string" ? part.reason : undefined,
          this.#hasText,
        );

        this.#sawFinish = true;
        events.push({
          kind: "finish",
          sessionId,
          messageId,
          reason: mapping.reason,
          usage: { ...this.#usage },
          cost: num(part.cost),
          code: mapping.code,
        });
        if (mapping.code === "UNKNOWN") {
          diagnostics.push({ kind: "unknown-event", raw });
        }
        break;
      }

      case "error": {
        this.#sawErrorEvent = true;
        // OpenCode v2.7 的 error 事件带结构化 error.{type,message,status,retryAfterMs}。
        // 桥仍按 UPSTREAM_ERROR 分类，但把白名单字段附在事件上传给 DSH 转换层，
        // 避免 DSH 只能显示静态 "Upstream model error" + UPSTREAM_ERROR。
        const upstream = extractUpstreamError(raw);
        events.push({
          kind: "error",
          code: "UPSTREAM_ERROR",
          message: upstream?.message ?? "upstream error",
          ...(upstream !== undefined ? { upstream } : {}),
        });
        if (upstream !== undefined) {
          diagnostics.push({ kind: "upstream-error", error: upstream });
        }
        break;
      }

      default: {
        diagnostics.push({ kind: "unknown-event", raw });
        break;
      }
    }

    return { events, diagnostics };
  }

  /** 进程结束时调用。若尚未产出 finish，产出一个 error 事件。 */
  finalize(): CliBridgeEvent[] {
    if (this.#sawFinish || this.#sawErrorEvent) return [];
    return [
      { kind: "error", code: "PROTOCOL_ERROR", message: "process exited without a step_finish event" },
    ];
  }
}
