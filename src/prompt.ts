/** 从 DSH 请求消息中提取系统段、工具 SDK、新用户输入与工具结果文本。 */
import type { DshFileAttachmentRef, DshGenerateOptions, DshImageAttachmentRef, DshRequestMessage, DshStreamChunk } from './dsh-types.js';
import { extractFileHandles, fileResourceLink } from './attachments.js';
import type { AcpContentBlock } from './acp-client.js';
import type { BridgeVariant, PromptSection } from './variants.js';
import { extractPrompts } from './variants.js';

export interface ExtractedPrompts {
  system: string;
  sdk: string;
  ptcOnly: string;
  toolSections: string[];
  /** 请求中首个 system 消息的原始整段文本（fallback/日志用）。 */
  rawSystem: string;
  hasSections: boolean;
}

function textOfBlocks(content: readonly { type: string; text?: string }[] | undefined): string {
  if (!content) return '';
  const parts: string[] = [];
  for (const b of content) {
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (b.type === 'reasoning' && typeof b.text === 'string') parts.push(b.text);
    else if (b.type === 'tool-call') parts.push('[tool-call ' + String((b as any).name ?? '') + ']');
  }
  return parts.join('\n');
}

/** 把 DSH 请求的 system 消息拆成 sections（0.4+ 的 source.sections 带每段名称与 contentIndex）。 */
export function sectionsFromMessages(options: DshGenerateOptions): { sections: PromptSection[]; raw: string; hasSections: boolean } {
  const messages = options.messages ?? [];
  const systemMsg = messages.find((m) => m.role === 'system');
  if (systemMsg === undefined) {
    if (typeof options.system === 'string' && options.system.length > 0) {
      return { sections: [{ name: 'system', text: options.system }], raw: options.system, hasSections: false };
    }
    return { sections: [], raw: '', hasSections: false };
  }
  const content = (systemMsg.content ?? []) as readonly { type: string; text?: string }[];
  const raw = textOfBlocks(content);
  const src = systemMsg.source as any;
  const sourceSections = Array.isArray(src?.sections) ? src.sections as any[] : undefined;
  if (sourceSections !== undefined && sourceSections.some((s) => s.state === 'active')) {
    const sections: PromptSection[] = [];
    for (const s of sourceSections) {
      if (s.state !== 'active') continue;
      const idx = typeof s.contentIndex === 'number' ? s.contentIndex : -1;
      const block = idx >= 0 ? content[idx] : undefined;
      const text = block !== undefined && block.type === 'text' && typeof block.text === 'string' ? block.text : '';
      sections.push({ name: String(s.name), text });
    }
    return { sections, raw, hasSections: true };
  }
  return { sections: [{ name: 'system', text: raw }], raw, hasSections: false };
}

export function extractPromptsFromOptions(options: DshGenerateOptions, variant: BridgeVariant): ExtractedPrompts {
  const { sections, raw, hasSections } = sectionsFromMessages(options);
  const extracted = extractPrompts(sections, variant);
  return { system: extracted.system, sdk: extracted.sdk, ptcOnly: extracted.ptcOnly, toolSections: extracted.toolSections, rawSystem: raw, hasSections };
}

/** 从 DSH 请求的 run_code 工具 schema 里取出 DSH 自带的程序说明（ptc 预设下存在）。 */
export function baseRunCodeDescription(options: DshGenerateOptions): string | undefined {
  const tool = (options.tools ?? []).find((t) => t.name === 'run_code');
  return tool?.description;
}

export interface NewTurnInput {
  blocks: AcpContentBlock[];
  /** 用于增量追踪的新消息游标（options.messages.length）。 */
  nextCount: number;
  textLength: number;
}

export interface PromptBuildDeps {
  readImage?: (ref: DshImageAttachmentRef, signal?: AbortSignal) => Promise<Uint8Array>;
  /** DSH 附件服务：文件块 → 宿主只读路径（用于转成 resource_link；DSH 0.4 通常已把文件投影为句柄文本）。 */
  filePath?: (ref: DshFileAttachmentRef) => string | undefined;
}

/** 取回自上次发送后新增的真实用户消息，转成 ACP prompt content blocks。 */
export async function buildNewTurnPrompt(
  messages: readonly DshRequestMessage[],
  sentCount: number,
  deps: PromptBuildDeps,
  signal?: AbortSignal,
): Promise<NewTurnInput> {
  const start = Math.max(0, Math.min(sentCount, messages.length));
  const blocks: AcpContentBlock[] = [];
  let textLength = 0;
  const picked: DshRequestMessage[] = [];
  for (let i = start; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== 'user') continue;
    const kind = (m.source as any)?.kind;
    if (kind !== undefined && kind !== 'user') continue;
    picked.push(m);
  }
  // 历史里没有新的真实用户消息（例如只有 harness 注入的上下文）：退回取最后一条 user 消息文本。
  if (picked.length === 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.role === 'user') { picked.push(m); break; }
    }
  }
  const attachedFiles = new Set<string>();
  const pushFileLink = (name: string, path: string): void => {
    const key = path + '\u0000' + name;
    if (attachedFiles.has(key)) return;
    attachedFiles.add(key);
    blocks.push(fileResourceLink({ name, path }));
    textLength += 64;
  };
  for (const m of picked) {
    for (const b of m.content ?? []) {
      if (b.type === 'text' && typeof b.text === 'string' && b.text.length > 0) {
        blocks.push({ type: 'text', text: b.text });
        textLength += b.text.length;
        // DSH 0.4 把用户上传的非图片文件投影为「[File ... 保存路径 ...]」文本句柄；桥接再把它作为 file 附件转给 OpenCode。
        for (const file of extractFileHandles(b.text)) pushFileLink(file.name, file.path);
      } else if (b.type === 'image') {
        const ref = (b as any).attachment as DshImageAttachmentRef | undefined;
        if (ref !== undefined && deps.readImage !== undefined) {
          try {
            const data = await deps.readImage(ref, signal);
            blocks.push({ type: 'image', data: Buffer.from(data).toString('base64'), mimeType: ref.mediaType ?? 'image/png' });
            textLength += 64;
          } catch {
            blocks.push({ type: 'text', text: '[image attachment unavailable: ' + String(ref.name ?? ref.attachmentId) + ']' });
            textLength += 40;
          }
        } else {
          blocks.push({ type: 'text', text: '[image attachment omitted]' });
          textLength += 26;
        }
      } else if (b.type === 'file') {
        const ref = (b as any).attachment as DshFileAttachmentRef | undefined;
        const filePath = ref !== undefined && deps.filePath !== undefined ? deps.filePath(ref) : undefined;
        if (ref !== undefined && filePath !== undefined && filePath !== '') {
          pushFileLink(ref.name, filePath);
        } else {
          blocks.push({ type: 'text', text: '[file attachment omitted]' });
          textLength += 26;
        }
      }
    }
  }
  return { blocks, nextCount: messages.length, textLength };
}

/** 提取工具结果消息的文本（DSH tool 结果 content 为 text/image 块；传给 OpenCode 时只给文本）。 */
export function toolResultText(message: DshRequestMessage): string {
  const content = message.content ?? [];
  const parts: string[] = [];
  for (const b of content) {
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (b.type === 'file') parts.push('[file result omitted]');
    // image 块由 lastToolResult 单独收集，通过 MCP image 内容块回传给 OpenCode 模型。
  }
  return parts.join('\n');
}

export interface ToolResultInfo {
  text: string;
  isError: boolean;
  toolCallId?: string;
  /** DSH 工具结果中的图片（如 read_image、cua 截图），由适配器读出字节后作为 MCP image 内容块回传 OpenCode。 */
  images: DshImageAttachmentRef[];
}

export function lastToolResult(options: DshGenerateOptions): ToolResultInfo | undefined {
  const messages = options.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'tool') {
      const images: DshImageAttachmentRef[] = [];
      for (const b of m.content ?? []) {
        if (b.type !== 'image') continue;
        const ref = (b as any).attachment as DshImageAttachmentRef | undefined;
        if (ref !== undefined) images.push(ref);
      }
      return { text: toolResultText(m), isError: m.isError === true, toolCallId: m.toolCallId, images };
    }
    if (m.role === 'assistant' || m.role === 'user') return undefined;
  }
  return undefined;
}

/** 生成一个带 usage 的错误收尾流；可附带上游 HTTP 状态与短冷却（providerRetryAfterMs）。 */
export async function* errorStream(code: string, message: string, extra?: { status?: number; providerRetryAfterMs?: number }): AsyncIterable<DshStreamChunk> {
  yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
  const failure = { message, code, ...(extra?.status === undefined ? {} : { status: extra.status }), ...(extra?.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: extra.providerRetryAfterMs }) };
  yield { type: 'finish', reason: { kind: 'error', failure } };
}
