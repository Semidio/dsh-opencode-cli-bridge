/** 共享小工具：日志、延迟、JSON 安全处理、错误转文本。 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  try { return typeof error === 'string' ? error : JSON.stringify(error); } catch { return String(error); }
}

export function errorStack(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

/** 追加式 JSONL 诊断日志；失败静默，不影响主流程。 */
export function appendJsonLine(path: string, entry: Record<string, unknown>): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n');
  } catch { /* diagnostics must never break the bridge */ }
}

/** 安全解析 JSON 字符串（模型/上游可能给出非法或非对象值）。 */
export function safeJsonParse(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}
