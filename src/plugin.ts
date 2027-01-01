import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { OpencodeBridgeAdapter } from "./adapter.js";
import { SessionStore } from "./session-store.js";
import { loadCatalog as loadModelCatalog } from "./catalog-store.js";
import { DEFAULT_CONFIG_PATH, loadModelFilterConfig, selectVisibleModels } from "./model-filter.js";
import { buildModelSettingsRoutes } from "./model-settings.js";
import { buildCliStatusRoute } from "./cli-status.js";
import type { HostFetchRoute } from "./model-settings.js";
import type { CatalogModel } from "./catalog.js";
import type { DshImageAttachmentRef } from "./dsh-types.js";

export const name = "llm-opencode-bridge";
export const inject = ["llm"];

/**
 * host 侧构建指纹：apply 时写入 diagnostics.log。
 * 实机排查「修复没生效」时用它确认加载的是哪版模块（HMR live 重载可能只换
 * fiber 不换 ESM 模块实例，见 ISSUE-001 复验记录）。
 */
export const BRIDGE_BUILD = "0.1.15-rc.1-2027-01-01.1";

const LOG_DIR = join(homedir(), ".dsh-opencode-bridge");

/** 取证日志：一切异常吞掉，绝不影响请求主流程。 */
function safeAppend(file: string, data: string): void {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(join(LOG_DIR, file), data);
  } catch { /* 日志失败不影响主流程 */ }
}

/** 宿主 ctx 的结构性窄接口（G9：只声明用到的成员）。 */
export interface PluginContext {
  llm: {
    registerAdapter: (providers: string[], adapter: unknown) => (() => void) & { replace?: (providers: string[]) => void };
  };
  get?: (key: string) => unknown;
  /**
   * cordis 等待式可选注入：目标服务就绪后回调；服务永不出现则回调不执行（安静降级）。
   * `ctx.get` 是即时查询，会错过晚于本插件 apply 注册的服务（connection 实测如此）。
   */
  inject?: (
    keys: readonly string[],
    callback: (ctx: { get?: (key: string) => unknown }) => unknown,
  ) => { dispose?: () => unknown } | (() => void);
}

interface SessionLike { header?: { cwd?: string } }
interface WorkspaceLike {
  /** 0.2.x–0.3.x 的工作区目录；0.4 已移除该字段。 */
  path?: string;
  sessionIds?: readonly string[];
  /** 0.4：工作区默认 environment id（目录由 registry.environments.mainDirectory 解析）。 */
  defaultEnvironmentId?: string;
}
interface WorkspaceRegistryLike {
  list?: () => readonly WorkspaceLike[];
  environments?: { mainDirectory?: (id: string) => string };
}

/** G10：sessions.header.cwd -> workspaceRegistry 命中 -> process.cwd()。 */
export function resolveWorkspace(ctx: PluginContext, sessionId?: string): string {
  if (sessionId !== undefined) {
    const sessions = ctx.get?.("sessions") as { get?: (id: string) => SessionLike | undefined } | undefined;
    const cwd = sessions?.get?.(sessionId)?.header?.cwd;
    if (typeof cwd === "string" && cwd !== "") return cwd;
    const registry = ctx.get?.("workspaceRegistry") as WorkspaceRegistryLike | undefined;
    for (const workspace of registry?.list?.() ?? []) {
      if (workspace.sessionIds?.includes(sessionId) !== true) continue;
      // 0.2.x–0.3.x：workspace.path
      if (typeof workspace.path === "string" && workspace.path !== "") return workspace.path;
      // 0.4+：workspace 不再存目录，改为默认 environment -> mainDirectory
      if (typeof workspace.defaultEnvironmentId === "string" && workspace.defaultEnvironmentId !== "") {
        let dir: unknown;
        try {
          dir = registry?.environments?.mainDirectory?.(workspace.defaultEnvironmentId);
        } catch {
          dir = undefined;
        }
        if (typeof dir === "string" && dir !== "") return dir;
      }
    }
  }
  return process.cwd();
}

/**
 * 组装「读配置 -> 取目录 -> 过滤」的模型供给器。
 * 每次调用重读配置：改完 `config.json` 下次打开模型选择器即生效，无需重启；
 * 配置不可用只记诊断并退回默认，绝不影响模型列表。
 */
export function createModelLister(options: {
  configPath?: string;
  loadCatalog?: () => Promise<readonly CatalogModel[]>;
  onDiagnostic?: (message: string) => void;
} = {}): () => Promise<CatalogModel[]> {
  const configPath = options.configPath ?? DEFAULT_CONFIG_PATH;
  const loadCatalog = options.loadCatalog ?? loadModelCatalog;
  return async () => {
    const loaded = loadModelFilterConfig(configPath);
    if (loaded.error !== undefined) {
      try {
        options.onDiagnostic?.(`config ignored: ${loaded.error}`);
      } catch { /* 诊断不影响主流程 */ }
    }
    return selectVisibleModels(await loadCatalog(), loaded.config);
  };
}

export function apply(ctx: PluginContext): (() => void) & { replace?: (providers: string[]) => void } {
  safeAppend("diagnostics.log", `${new Date().toISOString()} ${JSON.stringify({ code: "BRIDGE_LOADED", build: BRIDGE_BUILD })}\n`);
  const adapter = new OpencodeBridgeAdapter({
    resolveWorkspace: (sessionId) => resolveWorkspace(ctx, sessionId),
    sessionStore: new SessionStore(join(LOG_DIR, "sessions.json")),
    // DSH 0.4：图片块只带 attachment 引用，字节要从 ctx.attachments.readImage 读；
    // 懒获取服务（可能在插件 apply 之后才就绪），旧宿主没有该服务时图片请求明确失败。
    readAttachment: async (ref: DshImageAttachmentRef, signal?: AbortSignal) => {
      const attachments = ctx.get?.("attachments") as
        | { readImage?: (r: DshImageAttachmentRef, s?: AbortSignal) => Promise<{ data?: Uint8Array }> }
        | undefined;
      if (typeof attachments?.readImage !== "function") {
        throw new Error("attachments service unavailable (DSH host has no attachments.readImage)");
      }
      const stored = await attachments.readImage(ref, signal);
      if (!(stored?.data instanceof Uint8Array)) throw new Error("attachment store returned no bytes");
      return stored.data;
    },
    listModelEntries: createModelLister({
      onDiagnostic: (message) => {
        safeAppend("diagnostics.log", `${new Date().toISOString()} ${JSON.stringify({ code: "MODEL_FILTER_CONFIG", message }).slice(0, 2000)}\n`);
      },
    }),
    // resolveModel 用完整目录：被设置面板隐藏的模型若仍出现在会话中，也能取到真实
    // modalities 与上下文窗口（否则回退 200k 默认值会误触发 DSH 压缩）。
    resolveModelEntries: () => loadModelCatalog(),
    onDiagnostic: (d) => {
      safeAppend("diagnostics.log", `${new Date().toISOString()} ${JSON.stringify(d).slice(0, 2000)}\n`);
    },
    onRequestStart: (info) => {
      const ts = new Date().toISOString();
      safeAppend(
        "requests.log",
        `${ts} start model=${info.model} workspace=${info.workspace || "(empty)"} sessionId=${info.sessionId ?? "(none)"} ocSession=${info.ocSessionId ?? "(new)"} effort=${info.reasoningEffort ?? "-"} promptChars=${info.prompt.length}\n`,
      );
      if (info.prompt !== "") {
        try {
          mkdirSync(LOG_DIR, { recursive: true });
          writeFileSync(join(LOG_DIR, "last-request.md"), info.prompt);
        } catch { /* 日志失败不影响主流程 */ }
      }
    },
    onRequestEnd: (info) => {
      safeAppend(
        "requests.log",
        `${new Date().toISOString()} end   model=${info.model} durationMs=${info.durationMs} textChars=${info.textChars} finish=${info.finishKind}${info.finishCode ? `:${info.finishCode}` : ""}\n`,
      );
    },
  });
  const registration = ctx.llm.registerAdapter(["opencode-bridge"], adapter);
  const routeDisposers = registerModelSettingsRoutes(ctx);
  const dispose = (() => {
    for (const d of routeDisposers) {
      try {
        d();
      } catch { /* 卸载尽力而为 */ }
    }
    registration();
  }) as (() => void) & { replace?: (providers: string[]) => void };
  if (registration.replace !== undefined) {
    dispose.replace = (providers) => registration.replace?.(providers);
  }
  return dispose;
}

/** `ctx.connection.fetch` 的结构性窄接口（G9）。 */
interface ConnectionLike {
  fetch?: { register?: (route: HostFetchRoute) => unknown };
}

/** 全部设置面路由：模型暴露设置两条 + CLI 状态检测一条。 */
function buildSettingsRoutes(): HostFetchRoute[] {
  return [...buildModelSettingsRoutes(), buildCliStatusRoute()];
}

/**
 * 注册「模型暴露设置」的 host 路由（读状态 / 写过滤 / CLI 检测）到 `ctx.connection.fetch`：
 * 该注册面位于浏览器会话 cookie 鉴权栅栏内（缺 cookie 的请求 401），无需自建围栏。
 * connection 服务可能晚于本插件 apply 就绪 —— 经 `ctx.inject` 等待式注入；
 * 服务缺失或注册失败只记诊断并跳过，设置 UI 不可用不影响模型桥主功能。
 */
export function registerModelSettingsRoutes(ctx: PluginContext): Array<() => void> {
  const disposers: Array<() => void> = [];
  const ts = new Date().toISOString();
  const registerWith = (connection: ConnectionLike | undefined): void => {
    const fetchApi = connection?.fetch;
    const register = fetchApi?.register;
    if (typeof register !== "function") {
      safeAppend("diagnostics.log", `${ts} ${JSON.stringify({ code: "MODEL_SETTINGS_ROUTES", message: "connection service unavailable; settings routes disabled" })}\n`);
      return;
    }
    for (const route of buildSettingsRoutes()) {
      try {
        const d = register.call(fetchApi, route);
        disposers.push(typeof d === "function" ? (d as () => void) : () => {});
      } catch (e) {
        safeAppend("diagnostics.log", `${ts} ${JSON.stringify({ code: "MODEL_SETTINGS_ROUTES", message: `register failed ${route.path}: ${String(e)}` }).slice(0, 2000)}\n`);
      }
    }
    safeAppend("diagnostics.log", `${ts} ${JSON.stringify({ code: "MODEL_SETTINGS_ROUTES", message: `routes registered: ${buildSettingsRoutes().map((r) => r.path).join(", ")}` })}\n`);
  };
  try {
    if (typeof ctx.inject === "function") {
      const seat = ctx.inject(["connection"], (injected) => {
        registerWith(injected?.get?.("connection") as ConnectionLike | undefined);
      });
      disposers.push(() => {
        try {
          const stop = typeof seat === "function" ? seat : seat?.dispose;
          if (typeof stop === "function") stop();
        } catch { /* 卸载尽力而为 */ }
      });
    } else {
      registerWith(ctx.get?.("connection") as ConnectionLike | undefined);
    }
  } catch (e) {
    safeAppend("diagnostics.log", `${ts} ${JSON.stringify({ code: "MODEL_SETTINGS_ROUTES", message: `inject failed: ${String(e)}` }).slice(0, 2000)}\n`);
  }
  return disposers;
}
