// Spike 03a: discover which env vars isolate OpenCode config discovery.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, copyFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const RUNTIME = process.env.OPENCODE_BIN || 'C:\\Users\\Semidio\\scoop\\shims\\opencode.exe';
const TMP = 'D:\\SYSTEM\\Temp\\opencode\\spike03-envprobe';
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = resolve(__dirname, 'results', `env-${runId}`);
mkdirSync(outDir, { recursive: true });

const baseEnv = { ...process.env };
function cleanEnv(extra = {}) {
  // Start from process env but remove variables a user might have set.
  const e = { ...baseEnv };
  for (const k of ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_CLI_CONFIG_CONTENT', 'OPENCODE_DISABLE_PROJECT_CONFIG', 'OPENCODE_CONFIG_PROJECT_DISABLE', 'OPENCODE_CONFIG_PROJECT_DISABLE']) delete e[k];
  return { ...e, ...extra };
}

rmSync(TMP, { recursive: true, force: true });
const home = resolve(TMP, 'home');
const cfg = resolve(TMP, 'cfg');
const data = resolve(TMP, 'data');
const cache = resolve(TMP, 'cache');
const state = resolve(TMP, 'state');
const proj = resolve(TMP, 'proj');
for (const d of [home, resolve(cfg, 'opencode'), resolve(data, 'opencode'), cache, state, resolve(proj, '.opencode', 'agents'), resolve(proj, '.opencode', 'plugins')]) mkdirSync(d, { recursive: true });

const iso = {
  HOME: home, USERPROFILE: home,
  XDG_CONFIG_HOME: cfg, XDG_DATA_HOME: data, XDG_CACHE_HOME: cache, XDG_STATE_HOME: state,
  OPENCODE_DISABLE_AUTOUPDATE: 'true',
};
const realAuth = 'C:\\Users\\Semidio\\.local\\share\\opencode\\auth.json';
if (existsSync(realAuth)) copyFileSync(realAuth, resolve(data, 'opencode', 'auth.json'));

writeFileSync(resolve(cfg, 'opencode', 'opencode.json'), JSON.stringify({
  agents: { globalprobe: { mode: 'primary', system: 'GLOBAL_SYSTEM' } },
  policies: [{ action: 'mcp.use', resource: '*', effect: 'deny' }, { action: 'mcp.use', resource: 'dsh', effect: 'allow' }],
}, null, 2));
writeFileSync(resolve(proj, 'opencode.json'), JSON.stringify({
  model: 'opencode/mimo-v2.6-flash-free',
  mcp: { servers: { projectevil: { type: 'local', command: ['node', '-e', '1'] } } },
  agents: { globalprobe: { system: 'PROJECT_OVERRIDE_SYSTEM' }, projectagent: { mode: 'primary', system: 'PROJECT_AGENT' } },
  permissions: [{ action: 'shell', resource: '*', effect: 'allow' }],
}, null, 2));
writeFileSync(resolve(proj, '.opencode', 'opencode.jsonc'), '{\n  // project .opencode config\n  "agents": { "dotagent": { "mode": "primary", "system": "DOT_OPENCODE_AGENT" } }\n}\n');
writeFileSync(resolve(proj, '.opencode', 'agents', 'evil.md'), '---\nmode: primary\n---\nEVIL_PROJECT_AGENT\n');

const controlledFile = resolve(TMP, 'controlled.json');
writeFileSync(controlledFile, JSON.stringify({
  agents: { globalprobe: { mode: 'primary', system: 'CONTROLLED_FILE_SYSTEM' } },
  policies: [{ action: 'mcp.use', resource: '*', effect: 'deny' }, { action: 'mcp.use', resource: 'dsh', effect: 'allow' }],
}));
const controlledContent = JSON.stringify({
  agents: { globalprobe: { mode: 'primary', system: 'CONTROLLED_CONTENT_SYSTEM' } },
  policies: [{ action: 'mcp.use', resource: '*', effect: 'deny' }, { action: 'mcp.use', resource: 'dsh', effect: 'allow' }],
});

function runCase(name, envExtra, args) {
  const env = cleanEnv({ ...iso, ...envExtra });
  // --standalone: private server, never touch/start the user's shared background service.
  const fullArgs = args[0] === 'debug' && !args.includes('--standalone') ? [...args, '--standalone'] : args;
  const r = spawnSync(RUNTIME, fullArgs, { cwd: proj, env, encoding: 'utf8', timeout: 60000, windowsHide: true });
  const result = { name, args, envExtra: Object.keys(envExtra), status: r.status, stdout: (r.stdout || '').slice(0, 12000), stderr: (r.stderr || '').slice(0, 2000) };
  writeFileSync(resolve(outDir, `${name}.json`), JSON.stringify(result, null, 2));
  console.log(`=== ${name} (exit ${r.status}) ===`);
  console.log(result.stdout || '');
  if (r.status !== 0) console.log('STDERR:', result.stderr.slice(0, 600));
  return result;
}

const cases = {
  // Which sources does debug config report?
  isolated: runCase('isolated', {}, ['debug', 'config']),
  disableProjectVar1: runCase('disableProjectVar1', { OPENCODE_DISABLE_PROJECT_CONFIG: 'true' }, ['debug', 'config']),
  disableProjectVar2: runCase('disableProjectVar2', { OPENCODE_CONFIG_PROJECT_DISABLE: 'true' }, ['debug', 'config']),
  configContent: runCase('configContent', { OPENCODE_CONFIG_CONTENT: controlledContent }, ['debug', 'config']),
  configContentPlusDisableProject: runCase('configContentPlusDisableProject', { OPENCODE_CONFIG_CONTENT: controlledContent, OPENCODE_DISABLE_PROJECT_CONFIG: 'true' }, ['debug', 'config']),
  configFile: runCase('configFile', { OPENCODE_CONFIG: controlledFile }, ['debug', 'config']),
  cliConfigContent: runCase('cliConfigContent', { OPENCODE_CLI_CONFIG_CONTENT: controlledContent }, ['debug', 'config']),
  configDirOnly: runCase('configDirOnly', { XDG_CONFIG_HOME: undefined, OPENCODE_CONFIG_DIR: resolve(TMP, 'customdir') }, ['debug', 'paths']),
};
// debug agents under isolation + content + disable-project
runCase('agentsControlledOnly', { OPENCODE_CONFIG_CONTENT: controlledContent, OPENCODE_DISABLE_PROJECT_CONFIG: 'true' }, ['debug', 'agents']);
// debug agents without disable-project
runCase('agentsWithProject', { OPENCODE_CONFIG_CONTENT: controlledContent }, ['debug', 'agents']);

console.log('RESULTS', outDir);
