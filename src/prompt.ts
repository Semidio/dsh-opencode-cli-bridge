import { hashText } from "./session-store.js";

/** DSH `ImageAttachmentRef` 的最小结构面（本文件不 import DSH 运行时）。 */
export interface PromptImageRef {
  readonly attachmentId?: string;
  readonly mediaType?: string;
  readonly bytes?: number;
  readonly width?: number;
  readonly height?: number;
  readonly name?: string;
  readonly [key: string]: unknown;
}

export interface PromptContentBlock {
  readonly type: string;
  readonly text?: string;
  /** `type: "image"` 时的 DSH `ImageAttachmentRef`。 */
  readonly attachment?: PromptImageRef;
  /** DSH 已卸载（offload）的图片块：只留占位文字，不再附加文件。 */
  readonly offloaded?: boolean;
}

export interface PromptMessage {
  readonly role: string;
  readonly content?: readonly PromptContentBlock[];
}

export interface BuildPromptInput {
  system?: string;
  messages: readonly PromptMessage[];
}

const ROLE_LABELS: Record<string, string> = {
  system: "System",
  developer: "Developer",
  user: "User",
  assistant: "Assistant",
  tool: "Tool",
};

/**
 * 一条消息的正文片段：文本原样保留；图片块输出占位符 `[Image: name]`
 * （图片本体由 adapter 落盘后经 `opencode run --file` 附加）。
 * 占位符保证「纯图片消息」不会被当作空消息丢弃。
 */
function messageTexts(message: PromptMessage): string[] {
  const texts: string[] = [];
  for (const block of message.content ?? []) {
    if (block.type === "text" && typeof block.text === "string" && block.text !== "") {
      texts.push(block.text);
    } else if (block.type === "image" && block.attachment !== undefined && block.attachment !== null) {
      if (block.offloaded === true) {
        texts.push("[Image omitted]");
        continue;
      }
      const name = typeof block.attachment.name === "string" && block.attachment.name !== "" ? `: ${block.attachment.name}` : "";
      texts.push(`[Image${name}]`);
    }
  }
  return texts;
}

/** 收集 `messages[fromIndex..]` 中出现的图片附件引用（按消息、块顺序）。 */
export function collectImages(messages: readonly PromptMessage[], fromIndex = 0): PromptImageRef[] {
  const out: PromptImageRef[] = [];
  for (const message of messages.slice(fromIndex)) {
    for (const block of message.content ?? []) {
      if (block.type === "image" && block.attachment !== undefined && block.attachment !== null && block.offloaded !== true) {
        out.push(block.attachment);
      }
    }
  }
  return out;
}

/**
 * 把 DSH 请求消息压平成 OpenCode CLI 的单段 prompt（保真拼接，不改写文本）。
 *
 * 设计原则（2026-10-18 解禁批）：prompt 不做任何工具声明——工具面归属由架构决定
 * （OC 回合走 OC 自己的工具；DSH 工具结构上不可达，tool-call 块不过桥）。
 * 原 TEXT_ONLY_NOTICE「禁用工具」指令已退役：它防的是 OC 自有工具的不可见执行，
 * 现由工具事件回流（to-dsh-chunks 进度块）+ 零文本保险承接，见 ISSUE-001 演进注记。
 *
 * 图片（2026-12-31）：正文写占位符，图片字节由 adapter 经 `--file` 附加。
 */
export function buildPrompt(input: BuildPromptInput): string {
  const sections: string[] = [];
  if (input.system !== undefined && input.system !== "") {
    sections.push(`System:\n${input.system}`);
  }
  for (const message of input.messages) {
    const texts = messageTexts(message);
    if (texts.length === 0) continue;
    const label = ROLE_LABELS[message.role] ?? message.role;
    sections.push(`${label}:\n${texts.join("\n")}`);
  }
  return sections.join("\n\n");
}

export interface BuildDeltaInput {
  system?: string;
  messages: readonly PromptMessage[];
  /** 账本水位：已送达 OC 的消息条数。 */
  sentCount: number;
  /** 账本记录的 system 哈希（"" = 从未送过）。 */
  systemHash: string;
}

export interface DeltaPrompt {
  text: string;
  nextSentCount: number;
  nextSystemHash: string;
  /** 本增量中需要随 `--file` 附加的图片（[sentCount, end) 内，按出现顺序）。 */
  images: PromptImageRef[];
}

/**
 * 增量透传（1:1 会话桥）：只渲染 [sentCount, end) 的新消息；
 * system 仅在内容变化时随增量发送（哈希比对），避免 OC 历史膨胀。
 * 图片只随新消息增量携带（OC 会话会保留历史图片，无需重发）。
 */
export function buildDeltaPrompt(input: BuildDeltaInput): DeltaPrompt {
  const sections: string[] = [];
  const sys = input.system ?? "";
  const sysHash = sys === "" ? input.systemHash : hashText(sys);
  if (sys !== "" && sysHash !== input.systemHash) {
    sections.push(`System:\n${sys}`);
  }
  for (const message of input.messages.slice(input.sentCount)) {
    const texts = messageTexts(message);
    if (texts.length === 0) continue;
    const label = ROLE_LABELS[message.role] ?? message.role;
    sections.push(`${label}:\n${texts.join("\n")}`);
  }
  return {
    text: sections.join("\n\n"),
    nextSentCount: input.messages.length,
    nextSystemHash: sysHash,
    images: collectImages(input.messages, input.sentCount),
  };
}
