/** ACP 上游错误解析：从 JSON-RPC error.data 的白名单字段提取 errorName/status/retryAfterMs，
 * 生成结构化失败信息并追加冷却时长到可见 message（DSH 界面只展示 failure.message 与 failure.code）。
 * 始终透传 providerRetryAfterMs：DSH 重试插件在 providerRetryAfterMs > maxDelayMs（默认 10s）时直接不重试并报错，
 * <= maxDelayMs 时才等待该时长后重试；不透传反而会退回本地退避重试 5 次。 */

export interface AcpUpstreamErrorInfo {
  readonly errorName?: string;
  readonly status?: number;
  readonly retryAfterMs?: number;
}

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

/** 上游 JSON-RPC 错误原文（不含 `session/prompt failed:` 包装前缀）；缺失时返回 undefined。 */
export function acpErrorMessage(error: unknown): string | undefined {
  const rpc = isRecord(error) ? (error as { rpc?: unknown }).rpc : undefined;
  if (isRecord(rpc) && typeof (rpc as { message?: unknown }).message === 'string' && (rpc as { message: string }).message.length > 0) return (rpc as { message: string }).message;
  return undefined;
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

/** 计算具体可重试时刻：当天显示 `HH:mm`，跨天显示 `MM/DD HH:mm`（本地时区）。 */
export function formatRetryAtMs(ms: number, now: Date = new Date()): string {
  const target = new Date(now.getTime() + ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  const hm = pad(target.getHours()) + ':' + pad(target.getMinutes());
  const sameDay = target.getFullYear() === now.getFullYear() && target.getMonth() === now.getMonth() && target.getDate() === now.getDate();
  return sameDay ? hm : pad(target.getMonth() + 1) + '/' + pad(target.getDate()) + ' ' + hm;
}

/** 上游错误 → DSH 失败码：429/限流 → RATE_LIMIT；5xx → SERVER；其余回退桥级错误码。
 * RATE_LIMIT 命中 DSH 默认重试码，但 DSH 重试插件会在 providerRetryAfterMs > maxDelayMs 时直接报错不重试。 */
export function acpFailureCode(info: AcpUpstreamErrorInfo, fallback = 'OPENCODE_ERROR'): string {
  if (info.status === 429 || (info.errorName !== undefined && RATE_LIMIT_RE.test(info.errorName))) return 'RATE_LIMIT';
  if (info.status !== undefined && info.status >= 500 && info.status <= 599) return 'SERVER';
  return fallback;
}

/** 在可见错误文案后追加简化详情：有冷却时长时只显示 `retry after 1h 6m 18s at 14:41`（跨天 `01/03 02:15`），
 * 不再重复 errorName/HTTP 状态/原始毫秒数（这些保留在诊断日志与结构化 failure 字段中）；无冷却时才补 errorName/HTTP 状态。 */
export function appendAcpErrorDetails(baseMessage: string, info: AcpUpstreamErrorInfo, now: Date = new Date()): string {
  const details: string[] = [];
  if (info.retryAfterMs !== undefined) {
    details.push('retry after ' + formatRetryAfterMs(info.retryAfterMs) + ' at ' + formatRetryAtMs(info.retryAfterMs, now));
  } else {
    if (info.errorName !== undefined) details.push(info.errorName);
    if (info.status !== undefined) details.push('HTTP ' + info.status);
  }
  if (details.length === 0) return baseMessage;
  return baseMessage + ' (' + details.join('; ') + ')';
}

/** 透传 providerRetryAfterMs（DSH 据此判断：超过 maxDelayMs 直接报错不重试，否则等待后重试）。 */
export function providerRetryAfterMsFor(info: AcpUpstreamErrorInfo): number | undefined {
  return info.retryAfterMs;
}
