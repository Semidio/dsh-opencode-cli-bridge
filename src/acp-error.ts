/** ACP 上游错误解析：从 JSON-RPC error.data 的白名单字段提取 errorName/status/retryAfterMs，
 * 生成结构化失败信息并追加冷却时长到可见 message（DSH 界面只展示 failure.message 与 failure.code）。
 * 仅当 retryAfterMs <= 1 分钟时才透传 providerRetryAfterMs，避免长冷却让 DSH 等待/挂起会话而不报错。 */

export interface AcpUpstreamErrorInfo {
  readonly errorName?: string;
  readonly status?: number;
  readonly retryAfterMs?: number;
}

/** providerRetryAfterMs 透传上限：1 分钟；更长的冷却只写进可见错误文案。 */
export const PROVIDER_RETRY_AFTER_MAX_MS = 60_000;

const RATE_LIMIT_RE = /rate[-_. ]?limit|free[-_. ]?(?:usage[-_. ]?)?limit/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** 从 AcpClient 抛出的 Error.rpc.data 中白名单提取上游错误字段；缺失或非法值一律丢弃。 */
export function extractAcpUpstreamError(error: unknown): AcpUpstreamErrorInfo {
  const rpc = isRecord(error) ? (error as { rpc?: unknown }).rpc : undefined;
  const data = isRecord(rpc) ? (rpc as { data?: unknown }).data : undefined;
  if (!isRecord(data)) return {};
  const info: { errorName?: string; status?: number; retryAfterMs?: number } = {};
  if (typeof data.errorName === 'string' && data.errorName.length > 0) info.errorName = data.errorName;
  if (typeof data.status === 'number' && Number.isInteger(data.status) && data.status >= 100 && data.status <= 599) info.status = data.status;
  if (typeof data.retryAfterMs === 'number' && Number.isFinite(data.retryAfterMs) && data.retryAfterMs > 0) info.retryAfterMs = data.retryAfterMs;
  return info;
}

/** 冷却时长可读化（向上取整到秒），例如 3978000 → `1h 6m 18s`。 */
export function formatRetryAfterMs(ms: number): string {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(hours + 'h');
  if (minutes > 0) parts.push(minutes + 'm');
  if (seconds > 0 || parts.length === 0) parts.push(seconds + 's');
  return parts.join(' ');
}

/** 上游错误 → DSH 失败码：429/限流 → RATE_LIMIT；5xx → SERVER；其余回退桥级错误码。 */
export function acpFailureCode(info: AcpUpstreamErrorInfo, fallback = 'OPENCODE_ERROR'): string {
  if (info.status === 429 || (info.errorName !== undefined && RATE_LIMIT_RE.test(info.errorName))) return 'RATE_LIMIT';
  if (info.status !== undefined && info.status >= 500 && info.status <= 599) return 'SERVER';
  return fallback;
}

/** 在可见错误文案后追加 `(errorName; HTTP status; retry after 1h 6m 18s; retryAfterMs=3978000)`。 */
export function appendAcpErrorDetails(baseMessage: string, info: AcpUpstreamErrorInfo): string {
  const details: string[] = [];
  if (info.errorName !== undefined) details.push(info.errorName);
  if (info.status !== undefined) details.push('HTTP ' + info.status);
  if (info.retryAfterMs !== undefined) details.push('retry after ' + formatRetryAfterMs(info.retryAfterMs) + '; retryAfterMs=' + info.retryAfterMs);
  if (details.length === 0) return baseMessage;
  return baseMessage + ' (' + details.join('; ') + ')';
}

/** 仅 <=1 分钟的冷却透传 providerRetryAfterMs；更长冷却返回 undefined（仍保留在可见文案里）。 */
export function providerRetryAfterMsFor(info: AcpUpstreamErrorInfo): number | undefined {
  if (info.retryAfterMs === undefined || info.retryAfterMs > PROVIDER_RETRY_AFTER_MAX_MS) return undefined;
  return info.retryAfterMs;
}
