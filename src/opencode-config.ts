/** OpenCode 运行时隔离：每 DSH 会话独立 XDG 目录 + 受控配置 + 认证文件复制。 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface RuntimePaths {
  root: string;
  home: string;
  configHome: string;
  dataHome: string;
  cacheHome: string;
  stateHome: string;
  opencodeData: string;
}

export function bridgeHomeDir(): string {
  return process.env.DSH_OPENCODE_BRIDGE_NEXT_HOME ?? join(homedir(), '.dsh-opencode-bridge-next');
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
}

export function runtimePathsFor(dshSessionId: string): RuntimePaths {
  const root = resolve(bridgeHomeDir(), 'runtime', safeName(dshSessionId));
  return {
    root,
    home: join(root, 'home'),
    configHome: join(root, 'cfg'),
    dataHome: join(root, 'data'),
    cacheHome: join(root, 'cache'),
    stateHome: join(root, 'state'),
    opencodeData: join(root, 'data', 'opencode'),
  };
}

export interface RuntimePrepareResult { paths: RuntimePaths }

/**
 * 创建隔离目录。**不复制**真实 OpenCode 的 auth.json（即不把用户的付费 provider 凭据带进隔离运行时），
 * 桥接只暴露 OpenCode 的免费模型（opencode/*-free）；若旧版本或用户曾把 auth.json 放进隔离目录，会被删除。
 */
export function prepareRuntime(paths: RuntimePaths): RuntimePrepareResult {
  for (const d of [paths.home, paths.configHome, paths.dataHome, paths.cacheHome, paths.stateHome, paths.opencodeData]) mkdirSync(d, { recursive: true });
  const target = join(paths.opencodeData, 'auth.json');
  try { if (existsSync(target)) rmSync(target, { force: true }); } catch { /* ignore */ }
  return { paths };
}

/** 受控 OpenCode 环境：禁用项目配置、隔离 XDG、注入 OPENCODE_CONFIG_CONTENT。 */
export function buildOpencodeEnv(paths: RuntimePaths, configContent: Record<string, unknown>, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const k of ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_CLI_CONFIG_CONTENT', 'OPENCODE_DISABLE_PROJECT_CONFIG', 'OPENCODE_CONFIG_PROJECT_DISABLE']) delete env[k];
  env.HOME = paths.home;
  env.USERPROFILE = paths.home;
  env.XDG_CONFIG_HOME = paths.configHome;
  env.XDG_DATA_HOME = paths.dataHome;
  env.XDG_CACHE_HOME = paths.cacheHome;
  env.XDG_STATE_HOME = paths.stateHome;
  env.OPENCODE_DISABLE_PROJECT_CONFIG = 'true';
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(configContent);
  env.OPENCODE_DISABLE_AUTOUPDATE = 'true';
  env.NO_COLOR = '1';
  return env;
}

/** 发现 OpenCode CLI 路径（配置优先；Windows scoop/npm 常见位置；最后 PATH 上的 opencode）。 */
export function discoverOpencodeBin(configured?: string): string {
  if (configured !== undefined && configured.trim() !== '') return configured;
  if (process.env.OPENCODE_BIN !== undefined && process.env.OPENCODE_BIN !== '') return process.env.OPENCODE_BIN;
  const home = homedir();
  const candidates = process.platform === 'win32'
    ? [join(home, 'scoop', 'shims', 'opencode.exe'), join(home, 'scoop', 'apps', 'opencode', 'current', 'opencode.exe')]
    : [join(home, '.local', 'bin', 'opencode'), '/usr/local/bin/opencode', '/usr/bin/opencode'];
  for (const c of candidates) if (existsSync(c)) return c;
  return process.platform === 'win32' ? 'opencode.exe' : 'opencode';
}
