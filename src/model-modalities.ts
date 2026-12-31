import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CatalogModel } from "./catalog.js";

/**
 * 图片能力来源：OpenCode 的模型元数据缓存（models.dev 快照）。
 *
 * `opencode models` 只输出 `provider/model` id，没有模态信息；但 OpenCode 自己会把
 * models.dev 清单缓存到 `~/.cache/opencode/models.json`，其中每个模型带
 * `modalities.input`（如 `["text","image"]`）。本模块只读这份缓存，不额外 spawn CLI。
 *
 * 未知模型（缓存里没有，例如 `opencode/*-free` 动态免费模型）：OpenCode CLI 实测
 * 可通过 `--file` 收图并正确理解（mimo-v2.6 / deepseek-v4.1 / muse-ember 2026-12-31 实测），
 * 因此按支持图片处理；明确标注为纯文本的模型保持 `["text"]`（DSH 会投影成文字占位）。
 */

export type CatalogInputModality = "text" | "image";
export type ModalityMap = Map<string, CatalogInputModality[]>;

interface ModalityMemo {
  path: string;
  mtimeMs: number;
  size: number;
  map: ModalityMap;
}

let memo: ModalityMemo | null = null;

/** OpenCode 模型缓存路径（可用 `OPENCODE_MODELS_CACHE` 覆盖，测试用）。 */
export function opencodeModelsCachePath(env: Record<string, string | undefined> = process.env): string {
  if (typeof env.OPENCODE_MODELS_CACHE === "string" && env.OPENCODE_MODELS_CACHE !== "") return env.OPENCODE_MODELS_CACHE;
  const base = typeof env.XDG_CACHE_HOME === "string" && env.XDG_CACHE_HOME !== ""
    ? env.XDG_CACHE_HOME
    : join(env.USERPROFILE ?? env.HOME ?? homedir(), ".cache");
  return join(base, "opencode", "models.json");
}

function normalizeModalities(input: unknown): CatalogInputModality[] {
  const out: CatalogInputModality[] = ["text"];
  if (Array.isArray(input) && input.includes("image")) out.push("image");
  return out;
}

/** 读取 models.dev 快照为 `provider/model -> modalities`；文件缺失/损坏返回空表，不抛错。 */
export function readModalityMap(path: string = opencodeModelsCachePath()): ModalityMap {
  let st;
  try {
    st = statSync(path);
  } catch {
    return new Map();
  }
  if (memo !== null && memo.path === path && memo.mtimeMs === st.mtimeMs && memo.size === st.size) return memo.map;
  const map: ModalityMap = new Map();
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof raw === "object" && raw !== null) {
      for (const [providerId, provider] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof provider !== "object" || provider === null) continue;
        const models = (provider as { models?: unknown }).models;
        if (typeof models !== "object" || models === null) continue;
        for (const [modelId, model] of Object.entries(models as Record<string, unknown>)) {
          if (typeof model !== "object" || model === null) continue;
          const modalities = (model as { modalities?: { input?: unknown } }).modalities;
          map.set(`${providerId}/${modelId}`, normalizeModalities(modalities?.input));
        }
      }
    }
  } catch {
    /* 缓存损坏：当作无元数据，未知模型仍可按图片可用处理 */
  }
  memo = { path, mtimeMs: st.mtimeMs, size: st.size, map };
  return map;
}

/** 给目录条目补 `inputModalities`；只读缓存，不 spawn 任何进程。 */
export function withInputModalities(
  models: readonly CatalogModel[],
  map: ModalityMap = readModalityMap(),
): CatalogModel[] {
  return models.map((model) => ({
    ...model,
    inputModalities: map.get(model.id) ?? ["text", "image"],
  }));
}
