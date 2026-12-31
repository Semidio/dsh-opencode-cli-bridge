import type { DshLlmModelContext, DshLlmModelReasoningInfo, DshLlmReasoningEffortInfo } from "./dsh-types.js";

export interface CatalogModel {
  id: string;
  name: string;
  description?: string;
  /** 可接收的输入模态；缺省按 `["text"]` 处理（图片支持由 catalog-store 依据 OpenCode 元数据补齐）。 */
  inputModalities?: readonly ("text" | "image")[];
  /** 上下文窗口（tokens）；由 catalog-store 依据 OpenCode 元数据补齐，缺失时回退 DEFAULT_CONTEXT_WINDOW。 */
  contextWindow?: number;
}

/**
 * 未出现在 OpenCode 模型元数据缓存里的模型（典型：`opencode/*-free` 动态免费模型）的上下文窗口兜底。
 * 2027-01-01 live models.dev 显示 `opencode` provider 当前免费模型多为 200k（deepseek-v4.1 / mimo-v2.6 / glm-5.3），
 * 这是保守可用的值；DSH compaction 的 headroomTokens 默认 32768，200k 足以留出压力预算。
 */
export const DEFAULT_CONTEXT_WINDOW = 200_000;

/** 校验模型上下文窗口元数据；非法值返回 undefined（由调用方回退默认值，避免 DSH INVALID_MODEL_CONTEXT）。 */
export function validContextWindow(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** 解析给 DSH 的 contextWindow：优先模型元数据，非法/缺失回退 DEFAULT_CONTEXT_WINDOW。 */
export function resolveContextWindow(contextWindow: unknown): number {
  return validContextWindow(contextWindow) ?? DEFAULT_CONTEXT_WINDOW;
}

/** 解析 `opencode models` 输出：一行一个 provider/model id（2026-10-17 实测）。 */
export function parseModelsOutput(stdout: string): CatalogModel[] {
  const seen = new Set<string>();
  const out: CatalogModel[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const id = raw.trim();
    if (id === "" || !id.includes("/")) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: id });
  }
  return out;
}

/** 目录失败时的静态保底（已实测可调用）。 */
export const STATIC_MODELS: readonly CatalogModel[] = [
  { id: "opencode/mimo-v2.6-flash-free", name: "MiMo v2.6 Flash (free)" },
];

/** 目录与真实可用性有漂移：任何来源的结果都并入已验证模型。 */
export function mergeVerified(models: readonly CatalogModel[]): CatalogModel[] {
  const out = [...models];
  const seen = new Set(out.map((m) => m.id));
  for (const model of STATIC_MODELS) {
    if (!seen.has(model.id)) out.push({ ...model });
    seen.add(model.id);
  }
  return out;
}

export function toModelInfo(
  provider: string,
  model: CatalogModel,
): { provider: string; id: string; name: string; description?: string; inputModalities: readonly string[] } {
  return {
    provider,
    id: model.id,
    name: model.name,
    description: model.description,
    inputModalities: model.inputModalities ?? ["text"],
  };
}

/**
 * 向 DSH 声明的思考强度档位（ISSUE-003 问题 2 决策修订，2026-10-18；
 * 2026-11-17 适配 OpenCode v2 的 `--model provider/model#variant` 语法）：
 * 声明 `reasoning.efforts` 并把 `GenerateOptions.reasoningEffort` 透传给
 * `opencode run --model provider/model#variant`（`off` 除外）。不声明会让 DSH 0.2.1 的
 * `resolveCallWithInfo` 在 provider I/O 前对携带 effort 的请求抛
 * `UNSUPPORTED_REASONING_EFFORT`（agent loop 的 prepareCall / UI 模型选择 /
 * headless API 全部命中，`llm/stream` waterfall 拦不住这些路径）。
 * ⚠️ 诚实边界：variant 由 provider 解释，CLI 不校验档位是否被上游响应；
 * 模型是否响应因 provider 而异（`mimo-v2.6-flash-free` 实测不响应）。
 * 档位清单取 OpenCode variant 词汇（minimal/high/max）+ DSH 生态常用 id（off/low/medium）。
 * 不设 `defaultEffort`：请求不带 effort 时不注入任何默认值。
 */
export const REASONING_EFFORTS: readonly DshLlmReasoningEffortInfo[] = [
  { id: "off", name: "关闭", description: "不开启思考强度（模型 id 不带 #variant）" },
  { id: "minimal", name: "Minimal", description: "以 provider/model#minimal 调用；模型是否响应待实测" },
  { id: "low", name: "低", description: "以 provider/model#low 调用；模型是否响应待实测" },
  { id: "medium", name: "中", description: "以 provider/model#medium 调用；模型是否响应待实测" },
  { id: "high", name: "高", description: "以 provider/model#high 调用；模型是否响应待实测" },
  { id: "max", name: "最高", description: "以 provider/model#max 调用；模型是否响应待实测" },
];

/** resolveModel / prepareCall 返回面：`LlmModelInfo` + context + reasoning 元数据（LlmResolvedModelInfo）。 */
export type ResolvedModelInfo = ReturnType<typeof toModelInfo> & {
  context: DshLlmModelContext;
  reasoning: DshLlmModelReasoningInfo;
};

/** 每次返回新副本，避免共享可变状态被运行时或调用方改动。 */
export function modelReasoningInfo(): DshLlmModelReasoningInfo {
  return { efforts: REASONING_EFFORTS.map((e) => ({ ...e })) };
}

/** reasoningEffort → `--model provider/model#variant` 的后缀；`off` 与缺省不传。 */
export function variantForEffort(effort: string | undefined): string | undefined {
  if (effort === undefined || effort === "off") return undefined;
  return effort;
}
