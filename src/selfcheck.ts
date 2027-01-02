/** 插件自检：快速、只读，检查插件/CLI/模型目录/路径/最近运行；不启动 ACP、不调用模型、不消耗额度。 */
import { spawn } from 'node:child_process';
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { runOpencodeModels } from './catalog.js';
import type { CatalogModel } from './adapter.js';
import { errorText } from './util.js';

export const SELF_CHECK_ROUTE_PATH = '/api/opencode-bridge.selfcheck';

export type SelfCheckStatus = 'ok' | 'warn' | 'fail';

export interface SelfCheckItem {
  readonly id: string;
  readonly group: string;
  readonly title: string;
  readonly status: SelfCheckStatus;
  readonly detail: string;
  readonly hint?: string;
  readonly items?: readonly string[];
}

export interface SelfCheckCounts { readonly ok: number; readonly warn: number; readonly fail: number }

export interface SelfCheckReport {
  readonly ok: boolean;
  readonly build: string;
  readonly providerId: string;
  readonly generatedAt: string;
  readonly counts: SelfCheckCounts;
  readonly checks: readonly SelfCheckItem[];
}

export interface VersionProbeResult { readonly ok: boolean; readonly version?: string; readonly error?: string }

export interface SelfCheckOptions {
  readonly providerId: string;
  readonly build: string;
  readonly bin: string;
  readonly configuredBin?: string;
  readonly acpArgs: readonly string[];
  readonly diagnosticsFile: string;
  readonly bridgeHome: string;
  readonly modelCacheTtlMs?: number;
}

export interface SelfCheckDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
  readonly probeVersion?: (bin: string, timeoutMs?: number) => Promise<VersionProbeResult>;
  readonly runModels?: (bin: string, timeoutMs?: number) => Promise<readonly CatalogModel[] | null>;
  readonly versionTimeoutMs?: number;
  readonly modelsTimeoutMs?: number;
}

export interface HostFetchRoute {
  path: string;
  methods: string[];
  requestBody: 'buffered' | 'streaming';
  fetch: (request: Request) => Promise<Response>;
}

function clip(text: string, max = 180): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max) + '…' : flat;
}

/** 解析 `--standalone --version` 的首行版本号。 */
export function parseVersionOutput(output: string): string | null {
  const line = output.split(/\r?\n/).map((s) => s.trim()).find((s) => s !== '');
  if (line === undefined) return null;
  const m = /(v?\d+(?:\.\d+){0,2}[\w.+-]*)/.exec(line);
  return m ? m[1]! : clip(line, 80);
}

/** 探测 OpenCode 版本：失败/超时/非零退出一律降级为 { ok: false }，不抛错。 */
export function probeOpencodeVersion(bin: string, timeoutMs = 5000): Promise<VersionProbeResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, ['--standalone', '--version'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      resolve({ ok: false, error: clip(errorText(error)) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (result: VersionProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      done({ ok: false, error: 'timeout after ' + timeoutMs + 'ms' });
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => { stdout += d; });
    child.stderr?.on('data', (d: string) => { stderr += d; });
    child.on('error', (error) => done({ ok: false, error: clip(error.message) }));
    child.on('close', (code) => {
      if (code !== 0) {
        const detail = (stderr.trim() || stdout.trim());
        done({ ok: false, error: clip('exit ' + String(code) + (detail === '' ? '' : ': ' + detail)) });
        return;
      }
      const version = parseVersionOutput(stdout === '' ? stderr : stdout);
      if (version === null) { done({ ok: false, error: 'empty version output' }); return; }
      done({ ok: true, version });
    });
  });
}

interface DiagnosticsSummary {
  exists: boolean;
  readable: boolean;
  lineCount: number;
  lastError?: { t?: string; event?: string; message?: string; errorName?: string; status?: number; retryAfterMs?: number };
}

/** 429/限流不算错误：只用于忽略日志中的 rate-limit 事件。 */
function isRateLimitEntry(entry: Record<string, unknown>): boolean {
  if (entry.status === 429) return true;
  const name = typeof entry.errorName === 'string' ? entry.errorName : '';
  if (/rate[-_. ]?limit|free[-_. ]?(?:usage[-_. ]?)?limit/i.test(name)) return true;
  const msg = String(entry.error ?? entry.message ?? '');
  return /Free usage limit reached|rate[-_. ]?limit|HTTP 429|RATE_LIMIT/i.test(msg);
}

function readTextTail(file: string, maxBytes = 128 * 1024): { text: string; partial: boolean } | undefined {
  try {
    const st = statSync(file);
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    if (len <= 0) return { text: '', partial: false };
    const buf = Buffer.alloc(len);
    const fd = openSync(file, 'r');
    try { readSync(fd, buf, 0, len, start); } finally { closeSync(fd); }
    return { text: buf.toString('utf8'), partial: start > 0 };
  } catch { return undefined; }
}

function summarizeDiagnostics(file: string): DiagnosticsSummary {
  const exists = existsSync(file);
  if (!exists) return { exists: false, readable: false, lineCount: 0 };
  const tail = readTextTail(file);
  if (tail === undefined) return { exists: true, readable: false, lineCount: 0 };
  const lines = tail.text.split(/\r?\n/);
  if (tail.partial) lines.shift();
  const summary: DiagnosticsSummary = { exists: true, readable: true, lineCount: 0 };
  for (const line of lines) {
    const text = line.trim();
    if (text === '') continue;
    let entry: Record<string, unknown>;
    try { const parsed: unknown = JSON.parse(text); if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue; entry = parsed as Record<string, unknown>; } catch { continue; }
    summary.lineCount++;
    if (entry.event === 'acp-prompt-error' || entry.event === 'turn-start-failed') {
      if (isRateLimitEntry(entry)) continue;
      summary.lastError = {
        t: typeof entry.t === 'string' ? entry.t : undefined,
        event: String(entry.event),
        message: clip(String(entry.error ?? entry.message ?? '').split(/\r?\n/)[0] ?? '', 220),
        ...(typeof entry.errorName === 'string' ? { errorName: entry.errorName } : {}),
        ...(typeof entry.status === 'number' ? { status: entry.status } : {}),
        ...(typeof entry.retryAfterMs === 'number' ? { retryAfterMs: entry.retryAfterMs } : {}),
      };
    }
  }
  return summary;
}

function dirWritable(dir: string): boolean {
  try { mkdirSync(dir, { recursive: true }); accessSync(dir, constants.W_OK); return true; } catch { return false; }
}

function scanRuntime(home: string): { sessions: number; authCopies: number } {
  const root = join(home, 'runtime');
  let sessions = 0;
  let authCopies = 0;
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      sessions++;
      if (existsSync(join(root, entry.name, 'data', 'opencode', 'auth.json'))) authCopies++;
    }
  } catch { /* 尚无 runtime 目录 */ }
  return { sessions, authCopies };
}

/** 执行快速自检并返回结构化报告（不启动 ACP、不调用模型）。 */
export async function runSelfCheck(options: SelfCheckOptions, deps: SelfCheckDeps = {}): Promise<SelfCheckReport> {
  const checks: SelfCheckItem[] = [];
  const now = deps.now ?? (() => new Date());
  const env = deps.env ?? process.env;
  const push = (item: SelfCheckItem): void => { checks.push(item); };
  try {
    // 插件配置（插件/提供方信息已显示在页面头部，不再重复）
    const acpArgsOk = Array.isArray(options.acpArgs) && options.acpArgs.includes('acp');
    push({
      id: 'config', group: 'plugin', title: '插件配置',
      status: acpArgsOk ? 'ok' : 'warn',
      detail: 'acpArgs=' + JSON.stringify(options.acpArgs),
      ...(acpArgsOk ? {} : { hint: 'acpArgs 未包含 acp，OpenCode 可能无法以 ACP 模式启动。' }),
    });
    // CLI 发现来源
    let source = '自动发现';
    if (options.configuredBin !== undefined && options.configuredBin.trim() !== '') source = '配置 opencodeBin';
    else if (env.OPENCODE_BIN !== undefined && env.OPENCODE_BIN !== '') source = '环境变量 OPENCODE_BIN';
    else if (isAbsolute(options.bin) || options.bin.includes('/') || options.bin.includes('\\')) source = '自动发现候选路径';
    else source = 'PATH';
    const pathLike = isAbsolute(options.bin) || options.bin.includes('/') || options.bin.includes('\\');
    const binExists = !pathLike || existsSync(options.bin);
    const probeImpl = deps.probeVersion ?? probeOpencodeVersion;
    const modelsImpl = deps.runModels ?? ((bin: string, timeoutMs?: number) => runOpencodeModels(bin, timeoutMs));
    const [probe, models] = await Promise.all([
      binExists ? probeImpl(options.bin, deps.versionTimeoutMs ?? 5000) : Promise.resolve<VersionProbeResult>({ ok: false, error: '路径不存在' }),
      binExists ? modelsImpl(options.bin, deps.modelsTimeoutMs ?? 15000) : Promise.resolve<readonly CatalogModel[] | null>(null),
    ]);
    if (!binExists) {
      push({ id: 'cli', group: 'cli', title: 'OpenCode CLI（路径与版本）', status: 'fail', detail: '路径不存在：' + options.bin + '（来源：' + source + '）', hint: '安装 OpenCode CLI，或在配置中设置 opencodeBin / 环境变量 OPENCODE_BIN。' });
    } else if (probe.ok) {
      push({ id: 'cli', group: 'cli', title: 'OpenCode CLI（路径与版本）', status: 'ok', detail: '版本 ' + String(probe.version) + ' · ' + options.bin + '（来源：' + source + '）' });
    } else {
      const error = probe.error ?? '未知错误';
      const hardFail = /ENOENT|not found|no such file|EACCES|EINVAL|路径不存在/i.test(error);
      push({ id: 'cli', group: 'cli', title: 'OpenCode CLI（路径与版本）', status: hardFail ? 'fail' : 'warn', detail: '无法运行 ' + options.bin + '：' + clip(error, 200), hint: '检查 opencodeBin 配置与 PATH；需要 OpenCode v2.x（opencode acp / opencode models 可用）。' });
    }
    // 模型目录（模型缓存时长并入此处，模型以列表项返回）
    const ttlMin = options.modelCacheTtlMs !== undefined ? Math.round(options.modelCacheTtlMs / 60000) + ' 分钟' : '默认 10 分钟';
    if (models !== null && models.length > 0) {
      push({ id: 'models', group: 'models', title: 'OpenCode 模型列表', status: 'ok', detail: '获取到 ' + models.length + ' 个模型 · 模型缓存 ' + ttlMin, items: models.map((m) => m.id) });
    } else {
      push({ id: 'models', group: 'models', title: 'OpenCode 模型列表', status: 'warn', detail: '无法从用户 OpenCode 环境获取模型列表 · 模型缓存 ' + ttlMin, hint: '将回退到内置免费模型列表；请检查 OpenCode CLI、网络或用户配置。' });
    }
    // 运行目录
    const homeOk = dirWritable(options.bridgeHome);
    push({
      id: 'paths', group: 'paths', title: '运行目录可写', status: homeOk ? 'ok' : 'fail',
      detail: (homeOk ? '可写：' : '不可写：') + options.bridgeHome,
      ...(homeOk ? {} : { hint: '检查目录权限或路径配置（DSH_OPENCODE_BRIDGE_HOME / HOME）。' }),
    });
    // 会话映射
    const sessionsFile = join(options.bridgeHome, 'sessions.json');
    if (!existsSync(sessionsFile)) {
      push({ id: 'sessions', group: 'paths', title: '会话映射文件', status: 'ok', detail: '尚未创建（首个回合后生成）：' + sessionsFile });
    } else {
      try {
        const parsed: unknown = JSON.parse(readFileSync(sessionsFile, 'utf8'));
        const valid = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
        const entries = valid ? Object.entries(parsed as Record<string, unknown>) : [];
        const items = entries.map(([dshId, value]) => {
          const rec = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
          const oc = typeof rec.opencodeSessionId === 'string' ? rec.opencodeSessionId : '?';
          const extra = [typeof rec.variant === 'string' ? rec.variant : undefined, typeof rec.updatedAt === 'string' ? rec.updatedAt : undefined].filter((v): v is string => v !== undefined);
          return dshId + ' → ' + oc + (extra.length > 0 ? ' [' + extra.join(' · ') + ']' : '');
        });
        push({ id: 'sessions', group: 'paths', title: '会话映射文件', status: valid ? 'ok' : 'warn', detail: valid ? '已记录 ' + entries.length + ' 个会话：' + sessionsFile : '文件格式异常：' + sessionsFile, ...(valid ? { items } : { hint: '文件损坏时下个回合会自动重建（可能丢失旧会话绑定）。' }) });
      } catch (error) {
        push({ id: 'sessions', group: 'paths', title: '会话映射文件', status: 'warn', detail: '无法解析：' + clip(errorText(error), 160), hint: '文件损坏时下个回合会自动重建（可能丢失旧会话绑定）。' });
      }
    }
    // 诊断日志：可读且无真实错误时不提示；文件缺失/不可读或存在真实错误时才显示
    const diag = summarizeDiagnostics(options.diagnosticsFile);
    if (!diag.exists) {
      push({ id: 'diagnostics', group: 'paths', title: '诊断日志', status: 'warn', detail: '尚未生成：' + options.diagnosticsFile, hint: '检查诊断日志目录是否可写（diagnosticsFile 配置）。' });
    } else if (!diag.readable) {
      push({ id: 'diagnostics', group: 'paths', title: '诊断日志', status: 'warn', detail: '无法读取：' + options.diagnosticsFile, hint: '检查文件权限。' });
    } else if (diag.lastError !== undefined) {
      push({ id: 'diagnostics', group: 'paths', title: '诊断日志', status: 'ok', detail: '存在错误记录，日志可读：' + options.diagnosticsFile + '（最近 ' + diag.lineCount + ' 条 JSONL）' });
    }
    // 隔离运行时
    const runtime = scanRuntime(options.bridgeHome);
    push({
      id: 'runtime', group: 'runtime', title: '隔离运行时目录',
      status: runtime.authCopies > 0 ? 'warn' : 'ok',
      detail: runtime.authCopies > 0
        ? '发现 ' + runtime.authCopies + ' 个隔离运行时的 auth.json 副本（下次准备运行时会自动清理）'
        : '现有 ' + runtime.sessions + ' 个运行时目录，未发现 auth.json 副本',
    });
    // 最近运行：仅展示真实错误（429/限流已在 summarizeDiagnostics 中忽略）
    if (diag.lastError !== undefined) {
      const e = diag.lastError;
      const extras = [e.errorName, e.status !== undefined ? 'HTTP ' + e.status : undefined, e.retryAfterMs !== undefined ? 'retryAfterMs=' + e.retryAfterMs : undefined].filter((v): v is string => v !== undefined);
      push({ id: 'recent', group: 'recent', title: '最近运行状态', status: 'warn', detail: (e.t ?? '') + ' ' + String(e.event) + '：' + String(e.message ?? '') + (extras.length > 0 ? '（' + extras.join('; ') + '）' : ''), hint: 'OpenCode 侧失败通常可在稍后重试或切换模型后恢复；详见诊断日志。' });
    }
  } catch (error) {
    push({ id: 'internal', group: 'plugin', title: '自检执行', status: 'fail', detail: '自检内部错误：' + clip(errorText(error), 240) });
  }
  const counts: SelfCheckCounts = { ok: checks.filter((c) => c.status === 'ok').length, warn: checks.filter((c) => c.status === 'warn').length, fail: checks.filter((c) => c.status === 'fail').length };
  return { ok: counts.fail === 0, build: options.build, providerId: options.providerId, generatedAt: now().toISOString(), counts, checks };
}

/** 自检 HTTP 路由（GET /api/opencode-bridge.selfcheck）。 */
export function buildSelfCheckRoute(options: SelfCheckOptions, deps: SelfCheckDeps = {}): HostFetchRoute {
  return {
    path: SELF_CHECK_ROUTE_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (_request: Request) => {
      try {
        return Response.json(await runSelfCheck(options, deps));
      } catch (error) {
        return Response.json({ ok: false, error: errorText(error) }, { status: 500 });
      }
    },
  };
}
