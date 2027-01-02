/**
 * OpenCode 模型目录：在**用户真实 OpenCode 环境**中运行 `opencode --standalone models`，得到用户在 OpenCode 中允许的模型列表
 * （免费与付费均原样暴露，不按 free 过滤）；10 分钟内存缓存 + 静态免费模型保底。
 */
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import type { CatalogModel } from './adapter.js';

export const STATIC_MODELS: readonly CatalogModel[] = [
  { id: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash (free)' },
  { id: 'opencode/flint-v1.1-free', name: 'Flint v1.1 (free)' },
  { id: 'opencode/hy4-flash-free', name: 'Hy4 Flash (free)' },
  { id: 'opencode/iceman-free', name: 'Iceman (free)' },
  { id: 'opencode/mimo-v2.6-flash-free', name: 'MiMo v2.6 Flash (free)' },
  { id: 'opencode/muse-ember-1.1-free', name: 'Muse Ember 1.1 (free)' },
  { id: 'opencode/nemotron-3.5-lightning-free', name: 'Nemotron 3.5 Lightning (free)' },
  { id: 'opencode/nemotron-3.5-super-vl-free', name: 'Nemotron 3.5 Super VL (free)' },
];

export function parseModelsOutput(stdout: string): CatalogModel[] {
  const seen = new Set<string>();
  const out: CatalogModel[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const id = raw.trim();
    if (id === '' || !id.includes('/') || /\s/.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: prettifyName(id) });
  }
  return out;
}

export function prettifyName(id: string): string {
  const slash = id.indexOf('/');
  const provider = slash > 0 ? id.slice(0, slash) : '';
  const model = slash > 0 ? id.slice(slash + 1) : id;
  const words = model.split(/[-_]/).map((w) => /^v\d/.test(w) ? w.toUpperCase() : w.length > 0 ? w[0]!.toUpperCase() + w.slice(1) : w).join(' ');
  return provider.length > 0 ? provider + ' / ' + words : words;
}

/**
 * 用户真实 OpenCode 环境：保留用户自己的 HOME/XDG/凭据/配置（不隔离、不复制任何凭据），
 * 只移除 DSH 可能注入的 OPENCODE_* 覆盖项，让模型目录与用户在 OpenCode 中看到的允许模型列表一致。
 */
export function userOpencodeEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const k of ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_CLI_CONFIG_CONTENT', 'OPENCODE_DISABLE_PROJECT_CONFIG', 'OPENCODE_CONFIG_PROJECT_DISABLE']) delete env[k];
  const home = homedir();
  env.HOME = home;
  env.USERPROFILE = home;
  return env;
}

export function runOpencodeModels(bin: string, timeoutMs = 20000): Promise<CatalogModel[] | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      const env = userOpencodeEnv();
      child = spawn(bin, ['--standalone', 'models'], { env, cwd: homedir(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch { resolve(null); return; }
    let stdout = '';
    let settled = false;
    const finish = (models: CatalogModel[] | null): void => { if (settled) return; settled = true; clearTimeout(timer); resolve(models); };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish(null); }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => { stdout += d; });
    child.stderr?.resume();
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      if (code !== 0) { finish(null); return; }
      const models = parseModelsOutput(stdout);
      finish(models.length > 0 ? models : null);
    });
  });
}

export interface CatalogLoader {
  (): Promise<CatalogModel[]>;
}

export function createCatalogLoader(options: { bin: () => string; ttlMs?: number; log?: (entry: Record<string, unknown>) => void }): CatalogLoader {
  const ttl = options.ttlMs ?? 10 * 60 * 1000;
  let memo: { at: number; models: CatalogModel[] } | undefined;
  let inflight: Promise<CatalogModel[]> | undefined;
  return async () => {
    if (memo !== undefined && Date.now() - memo.at < ttl) return memo.models;
    if (inflight !== undefined) return inflight;
    inflight = (async () => {
      const models = await runOpencodeModels(options.bin());
      if (models !== null && models.length > 0) {
        memo = { at: Date.now(), models };
        options.log?.({ event: 'catalog-loaded', count: models.length, source: 'user-opencode-env', models: models.map((m) => m.id) });
        return models;
      }
      options.log?.({ event: 'catalog-fallback', reason: 'opencode models unavailable' });
      if (memo !== undefined) return memo.models;
      return [...STATIC_MODELS];
    })().finally(() => { inflight = undefined; });
    return inflight;
  };
}
