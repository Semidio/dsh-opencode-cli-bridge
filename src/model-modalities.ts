import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONTEXT_WINDOW, validContextWindow } from "./catalog.js";
import type { CatalogModel } from "./catalog.js";

/**
 * 模型能力元数据来源：
 * 1. OpenCode 的 models.dev 快照缓存（`~/.cache/opencode/models.json`），其中每个模型带
 *    `modalities.input`（如 `["text","image"]`）与 `limit.context`（上下文窗口 tokens）；
 * 2. 该缓存里没有的动态免费模型（如 `opencode/mimo-v2.6-flash-free`、`opencode/muse-ember-1.1-free`），
 *    通过 OpenCode 网关公开的 `https://opencode.ai/inference/v1/models` 清单补全：
 *    它的 `modalities.input` 可能是 `image/jpeg` 等 MIME，`limit.context` 是真实窗口
 *    （实测 2027-01-01：mimo 200000、deepseek-v4.1 200000、muse-ember 1048576）。
 *
 * 两边都没有的模型：保留「未知按图文放行」的乐观默认（OpenCode CLI 实测可用 --file 收图），
 * 上下文窗口回退 `DEFAULT_CONTEXT_WINDOW`（DSH compaction 要求 adapter 的 resolved model
 * 必须给出 `context.contextWindow`，否则切模型时报 `no context capacity`）。
 */

export type CatalogInputModality = "text" | "image";
export type ModalityMap = Map<string, CatalogInputModality[]>;

export interface ModelMetadata {
  inputModalities: CatalogInputModality[];
  /** `limit.context`；缺失或非法时省略，由调用方回退默认值。 */
  contextWindow?: number;
}

export type ModelMetadataMap = Map<string, ModelMetadata>;

interface MetadataMemo {
  path: string;
  mtimeMs: number;
  size: number;
  map: ModelMetadataMap;
}

let memo: MetadataMemo | null = null;

/** OpenCode 模型缓存路径（可用 `OPENCODE_MODELS_CACHE` 覆盖，测试用）。 */
export function opencodeModelsCachePath(env: Record<string, string | undefined> = process.env): string {
  if (typeof env.OPENCODE_MODELS_CACHE === "string" && env.OPENCODE_MODELS_CACHE !== "") return env.OPENCODE_MODELS_CACHE;
  const base = typeof env.XDG_CACHE_HOME === "string" && env.XDG_CACHE_HOME !== ""
    ? env.XDG_CACHE_HOME
    : join(env.USERPROFILE ?? env.HOME ?? homedir(), ".cache");
  return join(base, "opencode", "models.json");
}

/** OpenCode 网关模型清单接口：models.dev 快照未覆盖的模型从这里查询元数据。 */
export const OPENCODE_INFERENCE_MODELS_URL = "https://opencode.ai/inference/v1/models";
export const INFERENCE_METADATA_TTL_MS = 10 * 60 * 1000;
const INFERENCE_FAILURE_TTL_MS = 60 * 1000;
const INFERENCE_TIMEOUT_MS = 8 * 1000;

interface FetchLikeResult {
  ok: boolean;
  status?: number;
  json(): Promise<unknown>;
}
type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<FetchLikeResult>;

export interface FetchInferenceMetadataOptions {
  url?: string;
  timeoutMs?: number;
  now?: () => number;
  ttlMs?: number;
  /** true = 忽略进程内 memo 强制重新请求（面板「重新加载」用）。 */
  force?: boolean;
  /** 测试注入点；缺省用 globalThis.fetch。 */
  fetchImpl?: FetchLike;
}

interface InferenceMemo {
  url: string;
  at: number;
  ttlMs: number;
  map: ModelMetadataMap;
}

let inferenceMemo: InferenceMemo | null = null;

/** 清空 inference 清单的进程内 memo（测试/诊断用）。 */
export function clearInferenceMetadataMemo(): void {
  inferenceMemo = null;
}

/**
 * 把 models.dev / inference 端点返回的 `modalities.input` 归一为 DSH 认识的两档：
 * 含 `image` 或 `image/*` → `["text","image"]`，否则 `["text"]`。
 */
function normalizeModalities(input: unknown): CatalogInputModality[] {
  const out: CatalogInputModality[] = ["text"];
  if (Array.isArray(input) && input.some((v) => typeof v === "string" && (v === "image" || v.startsWith("image/")))) {
    out.push("image");
  }
  return out;
}

/** 读取 models.dev 快照为 `provider/model -> 元数据`；文件缺失/损坏返回空表，不抛错。 */
export function readModelMetadata(path: string = opencodeModelsCachePath()): ModelMetadataMap {
  let st;
  try {
    st = statSync(path);
  } catch {
    return new Map();
  }
  if (memo !== null && memo.path === path && memo.mtimeMs === st.mtimeMs && memo.size === st.size) return memo.map;
  const map: ModelMetadataMap = new Map();
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof raw === "object" && raw !== null) {
      for (const [providerId, provider] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof provider !== "object" || provider === null) continue;
        const models = (provider as { models?: unknown }).models;
        if (typeof models !== "object" || models === null) continue;
        for (const [modelId, model] of Object.entries(models as Record<string, unknown>)) {
          if (typeof model !== "object" || model === null) continue;
          const entry = model as { modalities?: { input?: unknown }; limit?: { context?: unknown } };
          const contextWindow = validContextWindow(entry.limit?.context);
          map.set(`${providerId}/${modelId}`, {
            inputModalities: normalizeModalities(entry.modalities?.input),
            ...(contextWindow === undefined ? {} : { contextWindow }),
          });
        }
      }
    }
  } catch {
    /* 缓存损坏：当作无元数据 */
  }
  memo = { path, mtimeMs: st.mtimeMs, size: st.size, map };
  return map;
}

/** 读取 models.dev 快照为 `provider/model -> modalities`；文件缺失/损坏返回空表，不抛错。 */
export function readModalityMap(path: string = opencodeModelsCachePath()): ModalityMap {
  const out: ModalityMap = new Map();
  for (const [key, metadata] of readModelMetadata(path)) out.set(key, [...metadata.inputModalities]);
  return out;
}

/**
 * 解析 OpenCode 网关 `/inference/v1/models` 响应：
 * `{ object: "list", data: [{ id, modalities: { input: ["text","image/png",...] }, limit: { context, output } }] }`。
 * 端点里的 id 不带 provider 前缀（如 `muse-ember-1.1-free`）；匹配 catalog 的 `opencode/<id>` 时去掉前缀查。
 */
export function parseInferenceModels(payload: unknown): ModelMetadataMap {
  const map: ModelMetadataMap = new Map();
  const list: unknown[] = Array.isArray(payload)
    ? payload
    : typeof payload === "object" && payload !== null && Array.isArray((payload as { data?: unknown }).data)
      ? (payload as { data: unknown[] }).data
      : [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const entry = item as { id?: unknown; modalities?: { input?: unknown }; limit?: { context?: unknown } };
    if (typeof entry.id !== "string" || entry.id === "") continue;
    const contextWindow = validContextWindow(entry.limit?.context);
    map.set(entry.id, {
      inputModalities: normalizeModalities(entry.modalities?.input),
      ...(contextWindow === undefined ? {} : { contextWindow }),
    });
  }
  return map;
}

/** 用 inference 清单按 id 查模型：先精确匹配完整 id，再按 `opencode/<id>` / `opencode-go/<id>` 去前缀匹配。 */
export function lookupInferenceMetadata(id: string, map: ModelMetadataMap): ModelMetadata | undefined {
  const exact = map.get(id);
  if (exact !== undefined) return exact;
  const slash = id.indexOf("/");
  if (slash === -1) return undefined;
  const provider = id.slice(0, slash);
  if (provider !== "opencode" && provider !== "opencode-go") return undefined;
  return map.get(id.slice(slash + 1));
}

/**
 * 拉取 OpenCode 网关模型清单（带 10 分钟成功 memo / 60 秒失败 memo，不抛错）。
 * 网络、HTTP、JSON 解析失败一律降级为空表，目录仍可使用 models.dev 快照或默认回退。
 */
export async function fetchInferenceMetadata(options: FetchInferenceMetadataOptions = {}): Promise<ModelMetadataMap> {
  const url = options.url ?? OPENCODE_INFERENCE_MODELS_URL;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? INFERENCE_METADATA_TTL_MS;
  const force = options.force === true;
  if (!force && inferenceMemo !== null && inferenceMemo.url === url && now() - inferenceMemo.at < inferenceMemo.ttlMs) {
    return inferenceMemo.map;
  }
  const fetchImpl = options.fetchImpl ?? (globalThis as { fetch?: FetchLike }).fetch;
  if (typeof fetchImpl !== "function") {
    inferenceMemo = { url, at: now(), ttlMs: INFERENCE_FAILURE_TTL_MS, map: new Map() };
    return new Map();
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? INFERENCE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { headers: { accept: "application/json" }, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status ?? "error"}`);
    const map = parseInferenceModels(await res.json());
    inferenceMemo = { url, at: now(), ttlMs, map };
    return map;
  } catch {
    inferenceMemo = { url, at: now(), ttlMs: INFERENCE_FAILURE_TTL_MS, map: new Map() };
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 给目录条目补 `inputModalities` 与 `contextWindow`。
 * 优先级：models.dev 快照（主表）→ inference 端点清单（fallbackMap，用于 models.dev 缺失的模型）
 * → 条目已携带的 contextWindow → 默认值。
 */
export function withModelMetadata(
  models: readonly CatalogModel[],
  map: ModelMetadataMap = readModelMetadata(),
  fallbackMap: ModelMetadataMap = new Map(),
): CatalogModel[] {
  return models.map((model) => {
    const local = map.get(model.id);
    const remote = local === undefined || local.contextWindow === undefined
      ? lookupInferenceMetadata(model.id, fallbackMap)
      : undefined;
    const contextWindow = local?.contextWindow ?? remote?.contextWindow ?? validContextWindow(model.contextWindow) ?? DEFAULT_CONTEXT_WINDOW;
    return {
      ...model,
      // models.dev 有定义时严格按其 modalities（明确 text 的保持 text）；否则用 inference 端点定义；
      // 两处都没有才保留原先的「未知按图文放行」。
      inputModalities: local?.inputModalities ?? remote?.inputModalities ?? ["text", "image"],
      contextWindow,
    };
  });
}

/** 旧接口：仅补 `inputModalities`（兼容既有调用方/测试）。 */
export function withInputModalities(
  models: readonly CatalogModel[],
  map: ModalityMap = readModalityMap(),
): CatalogModel[] {
  return models.map((model) => ({
    ...model,
    inputModalities: map.get(model.id) ?? ["text", "image"],
  }));
}
