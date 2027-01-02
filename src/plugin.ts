/** DSH 插件入口：注册 opencode-bridge LlmAdapter、辅助请求分流、回合清理。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OpenCodeBridgeAdapter } from './adapter.js';
import { createCatalogLoader } from './catalog.js';
import { bridgeHomeDir, discoverOpencodeBin } from './opencode-config.js';
import { appendJsonLine, errorStack, errorText } from './util.js';
import { errorStream } from './prompt.js';
import { buildSelfCheckRoute, type HostFetchRoute, type SelfCheckOptions } from './selfcheck.js';
import type { DshGenerateOptions, DshStreamChunk } from './dsh-types.js';

function buildVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

export const name = 'llm-opencode-bridge';
export const inject = ['llm'];

export interface PluginConfig {
  /** 模型提供方 id；默认 opencode-bridge。 */
  providerId?: string;
  /** OpenCode CLI 路径；缺省自动发现。 */
  opencodeBin?: string;
  /** ACP 子命令参数；默认 ['acp']。 */
  acpArgs?: string[];
  /** 模型目录缓存毫秒；默认 10 分钟。 */
  modelCacheTtlMs?: number;
  /** 诊断日志文件；默认 ~/.dsh-opencode-bridge/diagnostics.log。 */
  diagnosticsFile?: string;
  /** 附加到 OpenCode agent system 的说明（可选）。 */
  systemNote?: string;
}

/** 宿主 ctx 的结构性窄接口（不 import DSH 运行时）。 */
export interface PluginContext {
  llm: {
    registerAdapter: (providers: string[], adapter: unknown) => (() => void) & { replace?: (providers: string[]) => void };
    stream: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk>;
    listProviders?: () => Promise<{ id: string; name?: string }[]> | { id: string; name?: string }[];
    listModels?: (provider: string) => Promise<readonly { id: string; name?: string }[]>;
  };
  get?: (key: string) => any;
  on?: (event: string, listener: (...args: any[]) => any, options?: unknown) => () => void;
  effect?: (factory: () => () => void) => unknown;
  inject?: (deps: string[], callback: (injected?: { get?: (key: string) => any }) => void) => unknown;
}

interface AgentLike {
  id?: string;
  session?: { id?: string; header?: { cwd?: string; agentPreset?: string } };
  options?: { provider?: string; model?: string; reasoningEffort?: string };
  ctx?: { tools?: unknown };
}

function resolveWorkspace(ctx: PluginContext, sessionId?: string): string {
  if (sessionId !== undefined) {
    const agent = ctx.get?.('agents')?.get?.(sessionId) as AgentLike | undefined;
    const cwd = agent?.session?.header?.cwd;
    if (typeof cwd === 'string' && cwd !== '') return cwd;
    const sessions = ctx.get?.('sessions');
    const s = sessions?.get?.(sessionId) as { header?: { cwd?: string } } | undefined;
    if (typeof s?.header?.cwd === 'string' && s.header.cwd !== '') return s.header.cwd;
  }
  return process.cwd();
}

/** 读取当前 DSH 会话的 agent preset（ptc/chat/minimal/standard...），用于自动选择桥接变体与执行模式。 */
function resolvePreset(ctx: PluginContext, sessionId?: string): string | undefined {
  if (sessionId === undefined) return undefined;
  try {
    const agent = ctx.get?.('agents')?.get?.(sessionId) as AgentLike | undefined;
    const session = agent?.session as any;
    const registry = ctx.get?.('agentPresets') as any;
    if (session !== undefined) {
      try { const id = registry?.presetForSession?.(session); if (typeof id === 'string' && id.length > 0) return id; } catch { /* fall through */ }
    }
    try { const id = registry?.composedPreset?.(agent?.ctx); if (typeof id === 'string' && id.length > 0) return id; } catch { /* fall through */ }
    const header = session?.header?.agentPreset;
    if (typeof header === 'string' && header.length > 0) return header;
  } catch { /* ignore */ }
  return undefined;
}
export function apply(ctx: PluginContext, config: PluginConfig = {}): (() => void) & { replace?: (providers: string[]) => void } {
  const providerId = config.providerId ?? 'opencode-bridge';
  const diagFile = config.diagnosticsFile ?? join(bridgeHomeDir(), 'diagnostics.log');
  const build = buildVersion();
  const log = (entry: Record<string, unknown>): void => { appendJsonLine(diagFile, entry); };
  log({ event: 'plugin-loaded', providerId, build });
  const bin = discoverOpencodeBin(config.opencodeBin);
  const adapter = new OpenCodeBridgeAdapter({
    providerId,
    log,
    bin,
    ...(config.acpArgs !== undefined ? { args: config.acpArgs } : {}),
    sessionsFile: join(bridgeHomeDir(), 'sessions.json'),
    ...(config.systemNote !== undefined ? { systemNote: config.systemNote } : {}),
    resolveWorkspace: (sessionId) => resolveWorkspace(ctx, sessionId),
    resolvePreset: (sessionId) => resolvePreset(ctx, sessionId),
    getAgent: (sessionId) => ctx.get?.('agents')?.get?.(sessionId),
    readImage: async (ref: any, signal?: AbortSignal) => {
      const attachments = ctx.get?.('attachments');
      if (typeof attachments?.readImage !== 'function') throw new Error('attachments service unavailable');
      const stored = await attachments.readImage(ref, signal);
      if (!(stored?.data instanceof Uint8Array)) throw new Error('attachment store returned no bytes');
      return stored.data;
    },
    filePath: (ref: any) => {
      try {
        const attachments = ctx.get?.('attachments');
        if (typeof attachments?.fileHostPath !== 'function') return undefined;
        const p = attachments.fileHostPath(ref);
        return typeof p === 'string' && p.length > 0 ? p : undefined;
      } catch { return undefined; }
    },
    loadCatalog: createCatalogLoader({ bin: () => bin, ...(config.modelCacheTtlMs !== undefined ? { ttlMs: config.modelCacheTtlMs } : {}), log }),
    forwardAuxiliary: (options) => forwardAuxiliary(ctx, options, providerId, log),
  });

  // 回合结束/取消：清理活动 OpenCode 进程与 MCP 网关。
  try {
    ctx.on?.('session/event', (session: any, event: any) => {
      if (event?.type !== 'turn/end') return;
      const sid = session?.id !== undefined ? String(session.id) : undefined;
      if (sid !== undefined) void adapter.notifySessionEnded(sid, 'DSH turn ended').catch(() => undefined);
    }, { global: true });
  } catch (error) { log({ event: 'session-hook-failed', error: errorText(error) }); }

  const registration = ctx.llm.registerAdapter([providerId], adapter);
  log({ event: 'adapter-registered', providerId });
  const routeDisposers = registerSelfCheckRoute(ctx, {
    providerId,
    build,
    bin,
    ...(config.opencodeBin !== undefined ? { configuredBin: config.opencodeBin } : {}),
    acpArgs: config.acpArgs ?? ['acp'],
    diagnosticsFile: diagFile,
    bridgeHome: bridgeHomeDir(),
    ...(config.modelCacheTtlMs !== undefined ? { modelCacheTtlMs: config.modelCacheTtlMs } : {}),
  }, log);
  try {
    ctx.effect?.(() => () => {
      for (const dispose of routeDisposers) { try { dispose(); } catch { /* ignore */ } }
      void adapter.disposeAll().catch(() => undefined);
      log({ event: 'plugin-disposed', providerId });
      try { registration(); } catch { /* ignore */ }
    });
  } catch { /* ignore */ }
  return registration;
}

interface ConnectionLike {
  fetch?: { register?: (route: HostFetchRoute) => unknown };
}

/** 注册插件管理页自检路由（只读 GET）；connection 服务不可用只记诊断，不影响桥接主功能。 */
function registerSelfCheckRoute(ctx: PluginContext, options: SelfCheckOptions, log: (entry: Record<string, unknown>) => void): Array<() => void> {
  const disposers: Array<() => void> = [];
  const registerWith = (connection: ConnectionLike | undefined): void => {
    const fetchApi = connection?.fetch;
    const register = fetchApi?.register;
    if (typeof register !== 'function') {
      log({ event: 'selfcheck-route-unavailable' });
      return;
    }
    try {
      const dispose = register.call(fetchApi, buildSelfCheckRoute(options));
      disposers.push(typeof dispose === 'function' ? (dispose as () => void) : () => {});
      log({ event: 'selfcheck-route-registered', path: '/api/opencode-bridge.selfcheck' });
    } catch (error) {
      log({ event: 'selfcheck-route-failed', error: errorText(error) });
    }
  };
  try {
    if (typeof ctx.inject === 'function') {
      const seat = ctx.inject(['connection'], (injected) => { registerWith(injected?.get?.('connection') as ConnectionLike | undefined); });
      disposers.push(() => {
        try {
          const stop = typeof seat === 'function' ? seat : (seat as { dispose?: () => void } | undefined)?.dispose;
          if (typeof stop === 'function') stop();
        } catch { /* ignore */ }
      });
    } else {
      registerWith(ctx.get?.('connection') as ConnectionLike | undefined);
    }
  } catch (error) {
    log({ event: 'selfcheck-route-inject-failed', error: errorText(error) });
  }
  return disposers;
}

/** 辅助请求（purpose 非空）：转发到非桥接 provider（agentDefaultModel 优先，其次第一个可用 provider）。 */
async function* forwardAuxiliary(ctx: PluginContext, options: DshGenerateOptions, providerId: string, log: (entry: Record<string, unknown>) => void): AsyncGenerator<DshStreamChunk> {
  try {
    let route: { provider: string; model: string; reasoningEffort?: string } | undefined;
    const dm = ctx.get?.('agentDefaultModel');
    let current: any;
    try { current = dm?.currentSelection?.() ?? dm?.current?.() ?? dm?.model?.get?.(); } catch { current = undefined; }
    if (current !== null && typeof current === 'object' && typeof current.provider === 'string' && current.provider.length > 0
      && typeof current.model === 'string' && current.model.length > 0 && current.provider !== providerId) {
      route = { provider: current.provider, model: current.model, ...(typeof current.reasoningEffort === 'string' ? { reasoningEffort: current.reasoningEffort } : {}) };
    }
    if (route === undefined && typeof ctx.llm.listProviders === 'function') {
      const providers = await ctx.llm.listProviders();
      for (const p of providers) {
        if (p.id === providerId) continue;
        try {
          const models = await ctx.llm.listModels?.(p.id);
          const first = models?.[0];
          if (first !== undefined) { route = { provider: p.id, model: first.id }; break; }
        } catch { /* try next */ }
      }
    }
    if (route === undefined) {
      log({ event: 'aux-route-missing', purpose: options.purpose, sessionId: options.sessionId !== undefined ? String(options.sessionId) : undefined });
      yield* errorStream('AUX_ROUTE_MISSING', 'OpenCode bridge: no non-bridge provider is available for auxiliary request purpose "' + String(options.purpose) + '"');
      return;
    }
    const { provider: _provider, model: _model, reasoningEffort: _effort, ...rest } = options as any;
    const forwarded: any = { ...rest, provider: route.provider, model: route.model };
    if (route.reasoningEffort !== undefined) forwarded.reasoningEffort = route.reasoningEffort;
    log({ event: 'aux-forwarded', purpose: options.purpose, to: route.provider + '/' + route.model });
    yield* ctx.llm.stream(forwarded);
  } catch (error) {
    log({ event: 'aux-forward-failed', purpose: options.purpose, error: errorStack(error) });
    yield* errorStream('AUX_ROUTE_FAILED', 'OpenCode bridge: auxiliary request forwarding failed: ' + errorText(error));
  }
}
