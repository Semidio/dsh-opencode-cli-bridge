import { stripAnsi } from "./errors.js";
import { isRecord } from "./parse-lines.js";
import type { CliUpstreamError } from "./types.js";

/**
 * 从 OpenCode `type:"error"` 事件中提取可转发的结构化字段（2027-01-01 v2.7 实测形状）：
 *
 * ```json
 * { "type": "error", "error": {
 *   "type": "provider.free-limit",
 *   "message": "Free usage limit reached. ...",
 *   "status": 429,
 *   "response": { "body": "{\"type\":\"error\",\"error\":{\"type\":\"FreeUsageLimitError\",\"message\":\"...\"}}" },
 *   "retryAfterMs": 4190000
 * } }
 * ```
 *
 * 只读取这四个白名单字段（缺失的 message/type 才尝试解析 response.body 的内层错误）；
 * 不透传 headers、request、整段 raw payload，也不读取旧式任意 `data.message`
 * （旧形状仍走 generic "upstream error"，保持既有隐私边界）。
 */

const MAX_MESSAGE = 1000;
const MAX_TYPE = 100;

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = stripAnsi(value)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned === "") return undefined;
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

function nestedBody(error: Record<string, unknown>): Record<string, unknown> | undefined {
  const response = isRecord(error.response) ? error.response : undefined;
  let body = response?.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body) as unknown;
    } catch {
      return undefined;
    }
  }
  if (!isRecord(body)) return undefined;
  return isRecord(body.error) ? body.error : body;
}

function validStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

function validRetryAfterMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function extractUpstreamError(raw: unknown): CliUpstreamError | undefined {
  if (!isRecord(raw) || !isRecord(raw.error)) return undefined;
  const error = raw.error;
  const inner = nestedBody(error);

  const type = cleanText(error.type, MAX_TYPE) ?? cleanText(inner?.type, MAX_TYPE);
  const message = cleanText(error.message, MAX_MESSAGE) ?? cleanText(inner?.message, MAX_MESSAGE);
  const status = validStatus(error.status);
  const retryAfterMs = validRetryAfterMs(error.retryAfterMs);

  const out: CliUpstreamError = {};
  if (type !== undefined) out.type = type;
  if (message !== undefined) out.message = message;
  if (status !== undefined) out.status = status;
  if (retryAfterMs !== undefined) out.retryAfterMs = retryAfterMs;
  return Object.keys(out).length > 0 ? out : undefined;
}
