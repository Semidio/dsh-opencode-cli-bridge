/** 三种桥接变体（agent/chat/minimal）的绑定集、OpenCode 权限模板与提示词过滤规则。 */
import type { ToolWhitelist } from './wrapper.js';

export type BridgeVariant = 'agent' | 'chat' | 'minimal';
export const BRIDGE_VARIANTS: readonly BridgeVariant[] = ['agent', 'chat', 'minimal'];
export const DEFAULT_VARIANT: BridgeVariant = 'agent';
export const OPENCODE_AGENT_ID = 'dsh';

export interface OpenCodeRule { action: string; resource: string; effect: 'allow' | 'deny' | 'ask' }

export interface VariantSpec {
  id: BridgeVariant;
  label: string;
  description: string;
  /** DSH 工具白名单（程序内 tools.* 可调用的集合）。 */
  whitelist: ToolWhitelist;
  /** OpenCode 本地工具权限（ordered rules，last match wins）。 */
  localPermissions: readonly OpenCodeRule[];
  /** 是否把 computer-use:dsh-cua 指引段带入 OpenCode 的 system。 */
  keepCuaGuidance: boolean;
}

/** 本地工具安全规则：本地只读保留，本地写/执行/子代理一律拒绝（写与执行必须经 DSH 工具）。 */
const BASE_LOCAL_RULES: readonly OpenCodeRule[] = [
  { action: '*', resource: '*', effect: 'deny' },
  { action: 'read', resource: '*', effect: 'allow' },
  { action: 'read', resource: '*.env', effect: 'deny' },
  { action: 'read', resource: '*.env.*', effect: 'deny' },
  { action: 'read', resource: '*.env.example', effect: 'allow' },
  { action: 'glob', resource: '*', effect: 'allow' },
  { action: 'grep', resource: '*', effect: 'allow' },
  { action: 'skill', resource: '*', effect: 'allow' },
  { action: 'question', resource: '*', effect: 'allow' },
  { action: 'dsh_*', resource: '*', effect: 'allow' },
];

/** 硬策略：禁止任何本地写/执行/子代理/外部目录/插件/非 dsh MCP。 */
const BASE_POLICIES: readonly OpenCodeRule[] = [
  { action: 'plugin.use', resource: '*', effect: 'deny' },
  { action: 'mcp.use', resource: '*', effect: 'deny' },
  { action: 'mcp.use', resource: 'dshbridge', effect: 'allow' },
  { action: 'tool.use', resource: 'shell:*', effect: 'deny' },
  { action: 'tool.use', resource: 'edit:*', effect: 'deny' },
  { action: 'tool.use', resource: 'subagent:*', effect: 'deny' },
  { action: 'tool.use', resource: 'execute:*', effect: 'deny' },
  { action: 'tool.use', resource: 'webfetch:*', effect: 'deny' },
  { action: 'tool.use', resource: 'websearch:*', effect: 'deny' },
  { action: 'tool.use', resource: 'external_directory:*', effect: 'deny' },
  { action: 'websearch.use', resource: '*', effect: 'deny' },
];

/** 只读/研究型 DSH 工具（chat 变体）。 */
export const CHAT_TOOLS: readonly string[] = [
  'read', 'glob', 'grep', 'web_search', 'web_fetch',
  'session_search', 'session_event_search', 'session_event_read', 'session_event_trace', 'session_trace',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'read_image', 'skill', 'present', 'todo_write', 'toggle_plan_mode',
];

/** 极简 shell 变体（minimal）：终端 + 图片读取。 */
export const MINIMAL_TOOLS: readonly string[] = ['pwsh', 'bash', 'read_image'];

export const VARIANTS: Record<BridgeVariant, VariantSpec> = {
  agent: {
    id: 'agent',
    label: 'Agent',
    description: '完整的 DSH 工具代理（默认）',
    whitelist: { kind: 'all', deny: [] },
    localPermissions: BASE_LOCAL_RULES,
    keepCuaGuidance: true,
  },
  chat: {
    id: 'chat',
    label: 'Chat',
    description: '只读聊天变体：仅只读/检索类 DSH 工具，无写入与执行',
    whitelist: { kind: 'only', allow: CHAT_TOOLS },
    localPermissions: BASE_LOCAL_RULES,
    keepCuaGuidance: false,
  },
  minimal: {
    id: 'minimal',
    label: 'Minimal',
    description: '极简模式：仅 shell 与图片读取 DSH 工具',
    whitelist: { kind: 'only', allow: MINIMAL_TOOLS },
    localPermissions: BASE_LOCAL_RULES,
    keepCuaGuidance: false,
  },
};

/**
 * 由 DSH 会话的 agent preset 决定桥接变体（不再通过模型 id 后缀选择）：
 * - ptc → agent（完整 DSH 工具，桥接通过真实 DSH root run_code 执行）
 * - chat → chat
 * - minimal → minimal
 * - standard 等 legacy preset → 视同 ptc → agent
 * - DSH 0.4.1 已弃用 cordis；未知/缺失 preset 也回落到 agent（对 legacy 会话友好）
 */
export function variantForPreset(preset: string | null | undefined): BridgeVariant {
  const id = (preset ?? '').trim().toLowerCase();
  if (id === 'chat') return 'chat';
  if (id === 'minimal') return 'minimal';
  return 'agent';
}

/** legacy：解析模型 id 中的变体后缀（`<model>@chat` / `<model>@minimal`；无后缀为 agent）。 */
export function parseVariantModel(model: string): { baseModel: string; variant: BridgeVariant } {
  const m = /^(.*)@(chat|minimal)$/.exec(model);
  if (m !== null) return { baseModel: m[1]!, variant: m[2] as BridgeVariant };
  return { baseModel: model, variant: DEFAULT_VARIANT };
}

export function variantModelId(baseModel: string, variant: BridgeVariant): string {
  return variant === DEFAULT_VARIANT ? baseModel : baseModel + '@' + variant;
}

/** 生成 OPENCODE_CONFIG_CONTENT：受控 primary agent + 权限 + 硬策略。不配置任何付费 provider。 */
export function buildOpenCodeConfigContent(variant: BridgeVariant, system: string): Record<string, unknown> {
  const spec = VARIANTS[variant];
  return {
    agents: {
      [OPENCODE_AGENT_ID]: {
        mode: 'primary',
        description: 'DeepSeek Harness bridge agent (' + spec.id + ')',
        system,
        permissions: [...spec.localPermissions],
      },
    },
    policies: [...BASE_POLICIES],
  };
}

/** 从 DSH 系统提示词 section 列表里挑出给 OpenCode agent 使用的非工具段；以及提取工具 SDK 段。 */
export interface PromptSection { name: string; text: string }

export const SDK_SECTION_NAME = 'tools:sdk';
export const PTC_ONLY_SECTION_NAME = 'tools:ptc-only';

export function isToolSection(name: string, keepCuaGuidance: boolean): boolean {
  if (name.startsWith('tool:') || name.startsWith('tools:')) return true;
  if (name === 'mcp-resource-servers' || name.startsWith('mcp:')) return true;
  if (name.startsWith('computer-use:')) return !keepCuaGuidance;
  return false;
}

/** 返回 (system 文本, sdk 文本) —— 非工具段拼接 + SDK 段。 */
export function extractPrompts(sections: readonly PromptSection[], variant: BridgeVariant): { system: string; sdk: string; ptcOnly: string; toolSections: string[] } {
  const spec = VARIANTS[variant];
  const kept: string[] = [];
  const toolSections: string[] = [];
  let sdk = '';
  let ptcOnly = '';
  for (const s of sections) {
    if (s.name === SDK_SECTION_NAME) { sdk = s.text; continue; }
    if (s.name === PTC_ONLY_SECTION_NAME) { ptcOnly = s.text; continue; }
    if (isToolSection(s.name, spec.keepCuaGuidance)) { if (s.text.trim().length > 0) toolSections.push(s.name); continue; }
    if (s.text.trim().length === 0) continue;
    kept.push(s.text.trim());
  }
  return { system: kept.join('\n\n'), sdk, ptcOnly, toolSections };
}

/** 过滤 SDK 段：保留通用说明与白名单工具的声明块；非白名单工具块丢弃；示例 read 不存在时改写为通用示例。 */
export function filterSdk(sdk: string, variant: BridgeVariant): string {
  const spec = VARIANTS[variant];
  if (spec.whitelist.kind === 'all' && (spec.whitelist.deny?.length ?? 0) === 0) return sdk;
  const allow = spec.whitelist.kind === 'only' ? new Set(spec.whitelist.allow) : new Set<string>();
  const deny = new Set(spec.whitelist.kind === 'all' ? (spec.whitelist.deny ?? []) : []);
  const lines = sdk.split('\n');
  const out: string[] = [];
  let current: string | null = null;
  let keepCurrent = true;
  const heading = /^Available \x60run_code\x60 tool \x60([^\x60]+)\x60:/;
  for (const line of lines) {
    const m = heading.exec(line);
    if (m !== null) {
      current = m[1]!;
      keepCurrent = spec.whitelist.kind === 'only' ? allow.has(current) : !deny.has(current);
    }
    if (current === null) { out.push(line); continue; }
    if (keepCurrent) out.push(line);
  }
  let text = out.join('\n');
  if (spec.whitelist.kind === 'only' && !allow.has('read')) {
    text = text.replace(/for example, \x60inspect\(await tools\.read\(\{ file_path: 'README\.md' \}\)\)\x60 prints its line-numbered content/g, 'for example, inspect(await tools.<tool>(args)) prints the result');
  }
  return text;
}

/** 组合 MCP 工具描述：DSH PTC 程序说明 + 过滤后的 SDK。 */
export function buildToolDescription(baseDescription: string | undefined, sdk: string, variant: BridgeVariant, compat = false): string {
  const intro = [
    'Run a TypeScript/JavaScript program that calls DeepSeek Harness (DSH) tools. This tool (OpenCode name dshbridge_run_code) is the only way to reach DSH tools; inside the program call them as await tools.<name>(args).',
    compat
      ? 'Compatibility mode: this DSH session has no run_code root tool. The bridge parses the program and forwards its single tools.<name>(args) call to DSH as a native tool call; the DSH tool result (text/images) is returned to you directly. Unsupported programs or unavailable tools return an error.'
      : 'DSH executes every tools.* call under its own permissions, sandbox, approval and auto-review pipeline; the result returned to you contains the program output (inspect/console logs and errors).',
    'OpenCode local read-only tools (read/glob/grep) are separate helpers (they read files directly, not through DSH). Under this variant, local write/shell/subagent tools are disabled.',
  ].join('\n');
  const base = (baseDescription ?? '').replace(/Programs are never replayed automatically\.?/g, '').trim();
  const filtered = filterSdk(sdk, variant);
  return [intro, base, filtered].filter((s) => s.trim().length > 0).join('\n\n');
}

export const RUN_CODE_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    code: { type: 'string', description: 'TypeScript/JavaScript program to run. Use inspect(...) to return data; the final expression value is returned too.' },
    description: { type: 'string', description: 'Short summary of what the program does (required, non-empty).' },
    timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds for this program.' },
  },
  required: ['code', 'description'],
  additionalProperties: false,
};
