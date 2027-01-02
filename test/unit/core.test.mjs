import test from 'node:test';
import assert from 'node:assert/strict';
import { wrapProgram, needsWrapper } from '../../lib/wrapper.js';
import { filterSdk, parseVariantModel, variantModelId, variantForPreset, buildOpenCodeConfigContent, extractPrompts, VARIANTS } from '../../lib/variants.js';
import { parseFallbackProgram, buildFallbackBaseDescription, buildFallbackSdk, filterFallbackTools } from '../../lib/fallback.js';

const SDK = [
  '## Writing code for run_code',
  '',
  'for example, `inspect(await tools.read({ file_path: \'README.md\' }))` prints its line-numbered content.',
  '',
  'Available `run_code` tool `read`:',
  '',
  'Read a file.',
  '```ts',
  'tools.read: (args: {}) => Promise<{}>',
  '```',
  '',
  'Available `run_code` tool `write`:',
  '',
  'Write a file.',
  '```ts',
  'tools.write: (args: {}) => Promise<{}>',
  '```',
  '',
  'Available `run_code` tool `pwsh`:',
  '',
  'Shell.',
  '```ts',
  'tools.pwsh: (args: {}) => Promise<{}>',
  '```',
].join('\n');

test('parseVariantModel / variantModelId', () => {
  assert.deepEqual(parseVariantModel('opencode/foo'), { baseModel: 'opencode/foo', variant: 'agent' });
  assert.deepEqual(parseVariantModel('opencode/foo@chat'), { baseModel: 'opencode/foo', variant: 'chat' });
  assert.deepEqual(parseVariantModel('opencode/foo@minimal'), { baseModel: 'opencode/foo', variant: 'minimal' });
  assert.equal(variantModelId('opencode/foo', 'agent'), 'opencode/foo');
  assert.equal(variantModelId('opencode/foo', 'chat'), 'opencode/foo@chat');
});

test('filterSdk keeps only whitelisted tools for chat', () => {
  const out = filterSdk(SDK, 'chat');
  assert.match(out, /tools\.read/);
  assert.ok(!out.includes('tools.write'));
  assert.ok(!out.includes('tools.pwsh'));
  assert.ok(out.includes('tools.read(\{ file_path'));
  const minimal = filterSdk(SDK, 'minimal');
  assert.ok(!minimal.includes('tools.read('));
  assert.ok(minimal.includes('tools.pwsh'));
  assert.ok(!minimal.includes('tools.write'));
  assert.match(minimal, /inspect\(await tools\.<tool>\(args\)\)/);
});

test('filterSdk keeps all tools for agent', () => {
  const out = filterSdk(SDK, 'agent');
  assert.equal(out, SDK);
});

test('wrapProgram builds an allow-list preamble', () => {
  assert.equal(needsWrapper({ kind: 'all', deny: [] }), false);
  assert.equal(needsWrapper({ kind: 'only', allow: ['read'] }), true);
  const code = wrapProgram('console.log(1)', { kind: 'only', allow: ['read', 'glob'] });
  assert.match(code, /const __spec = \{"kind":"only","allow":\["read","glob"\]\}/);
  assert.match(code, /Object\.defineProperty\(globalThis, "tools"/);
  assert.ok(code.endsWith('console.log(1)'));
});

test('extractPrompts filters tool sections and keeps non-tool system', () => {
  const sections = [
    { name: 'harness:identity', text: 'You are a DSH agent.' },
    { name: 'tools:ptc-only', text: 'ptc only' },
    { name: 'tools:sdk', text: SDK },
    { name: 'tool:pwsh', text: 'pwsh guidance' },
    { name: 'computer-use:dsh-cua', text: 'cua guidance' },
    { name: 'mcp-resource-servers', text: 'mcp' },
    { name: 'behavior:progress-updates', text: 'progress' },
  ];
  const agent = extractPrompts(sections, 'agent');
  assert.match(agent.system, /You are a DSH agent\./);
  assert.match(agent.system, /cua guidance/);
  assert.ok(!agent.system.includes('pwsh guidance'));
  assert.ok(!agent.system.includes('mcp'));
  assert.equal(agent.sdk, SDK);
  assert.equal(agent.ptcOnly, 'ptc only');
  const chat = extractPrompts(sections, 'chat');
  assert.ok(!chat.system.includes('cua guidance'));
  const cfg = buildOpenCodeConfigContent('chat', 'SYS');
  assert.equal(cfg.agents.dsh.system, 'SYS');
  assert.equal(cfg.agents.dsh.permissions[0].effect, 'deny');
  assert.ok(VARIANTS.chat.whitelist.kind === 'only');
});

import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseModelsOutput, userOpencodeEnv } from '../../lib/catalog.js';
import { prepareRuntime } from '../../lib/opencode-config.js';

test('catalog: parseModelsOutput keeps both free and paid models (user allowlist, no free-only filter)', () => {
  const out = parseModelsOutput('opencode/deepseek-v4.1-flash-free\nopencode/mimo-v2.6-flash-free\ndeepseek/deepseek-v4-pro\ngoogle/gemini-3-flash-preview\nopencode/deepseek-v4.1-flash-free\n');
  assert.deepEqual(out.map((m) => m.id), [
    'opencode/deepseek-v4.1-flash-free',
    'opencode/mimo-v2.6-flash-free',
    'deepseek/deepseek-v4-pro',
    'google/gemini-3-flash-preview',
  ]);
});

test('catalog: userOpencodeEnv strips injected OPENCODE_* overrides and points HOME at the real user', () => {
  const env = userOpencodeEnv({ OPENCODE_CONFIG_CONTENT: '{}', OPENCODE_DISABLE_PROJECT_CONFIG: 'true', XDG_DATA_HOME: 'X' });
  assert.equal(env.OPENCODE_CONFIG_CONTENT, undefined);
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, undefined);
  assert.equal(env.XDG_DATA_HOME, 'X');
  assert.equal(env.HOME, homedir());
  assert.equal(env.USERPROFILE, homedir());
});

test('free-only: prepareRuntime never keeps an auth.json in the isolated runtime', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-next-cfg-'));
  const paths = {
    root: dir, home: join(dir, 'home'), configHome: join(dir, 'cfg'), dataHome: join(dir, 'data'),
    cacheHome: join(dir, 'cache'), stateHome: join(dir, 'state'), opencodeData: join(dir, 'data', 'opencode'),
  };
  mkdirSync(paths.opencodeData, { recursive: true });
  writeFileSync(join(paths.opencodeData, 'auth.json'), '{"deepseek":{"type":"api","key":"should-be-removed"}}', 'utf8');
  const res = prepareRuntime(paths);
  assert.deepEqual(Object.keys(res), ['paths']);
  assert.equal(existsSync(join(paths.opencodeData, 'auth.json')), false);
});

test('free-only: buildOpenCodeConfigContent emits dsh agent + policies and no provider config', () => {
  const cfg = buildOpenCodeConfigContent('agent', 'SYS');
  assert.ok(cfg.agents.dsh);
  assert.equal(cfg.agents.dsh.system, 'SYS');
  assert.ok(Array.isArray(cfg.policies) && cfg.policies.length > 0);
  assert.equal(cfg.provider, undefined);
  assert.equal(cfg.providers, undefined);
});

import { pathToFileURL } from 'node:url';
import { extractFileHandles, fileResourceLink, mimeTypeForFilename } from '../../lib/attachments.js';
import { buildNewTurnPrompt, lastToolResult } from '../../lib/prompt.js';

function dshFileHandle(name, path, bytes = 123, digest = 'abcdef12') {
  return '[File ' + JSON.stringify(name) + ' (' + bytes + ' bytes, sha256:' + digest + '): verbatim read-only copy saved at ' + JSON.stringify(path) + '. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it. When delegating file work, include this saved path in the delegation prompt; only subagents sharing this execution environment can read it.]';
}

test('attachments: DSH file handle parses and becomes resource_link with audio/video MIME', () => {
  const audioPath = 'C:\\Users\\Semidio\\.dsh\\attachments\\v1\\files\\ab\\abcd\\clip.mp3';
  const refs = extractFileHandles(dshFileHandle('clip.mp3', audioPath));
  assert.deepEqual(refs, [{ name: 'clip.mp3', path: audioPath }]);
  const link = fileResourceLink(refs[0]);
  assert.equal(link.type, 'resource_link');
  assert.equal(link.name, 'clip.mp3');
  assert.equal(link.mimeType, 'audio/mpeg');
  assert.equal(link.uri, pathToFileURL(audioPath).href);
  assert.equal(mimeTypeForFilename('movie.MP4'), 'video/mp4');
  assert.equal(mimeTypeForFilename('voice.ogg'), 'audio/ogg');
  assert.equal(mimeTypeForFilename('shot.PNG'), 'image/png');
  assert.equal(mimeTypeForFilename('paper.pdf'), 'application/pdf');
  assert.equal(mimeTypeForFilename('unknown.zzz'), 'application/octet-stream');
  const videoPath = 'C:\\Users\\Semidio\\.dsh\\attachments\\v1\\files\\cd\\cdef\\movie.mov';
  const videoLink = fileResourceLink(extractFileHandles(dshFileHandle('movie.mov', videoPath))[0]);
  assert.equal(videoLink.mimeType, 'video/quicktime');
});

test('prompt: user file handle is forwarded to OpenCode as text + resource_link', async () => {
  const path = 'C:\\Users\\Semidio\\.dsh\\attachments\\v1\\files\\ab\\abcd\\clip.mp3';
  const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'listen: ' + dshFileHandle('clip.mp3', path) }] }];
  const built = await buildNewTurnPrompt(messages, 0, {});
  assert.equal(built.blocks[0].type, 'text');
  const link = built.blocks.find((b) => b.type === 'resource_link');
  assert.ok(link, 'resource_link emitted');
  assert.equal(link.name, 'clip.mp3');
  assert.equal(link.mimeType, 'audio/mpeg');
  assert.equal(link.uri, pathToFileURL(path).href);
});

test('prompt: raw DSH file block uses filePath to emit resource_link (fallback omitted without it)', async () => {
  const ref = { attachmentId: 'sha256:deadbeef', name: 'doc.pdf', bytes: 10 };
  const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'file', attachment: ref }] }];
  const withPath = await buildNewTurnPrompt(messages, 0, { filePath: () => 'C:\\tmp\\doc.pdf' });
  const link = withPath.blocks.find((b) => b.type === 'resource_link');
  assert.ok(link);
  assert.equal(link.name, 'doc.pdf');
  assert.equal(link.mimeType, 'application/pdf');
  const withoutPath = await buildNewTurnPrompt(messages, 0, {});
  assert.ok(withoutPath.blocks.some((b) => b.type === 'text' && b.text.includes('[file attachment omitted]')));
});

test('prompt: lastToolResult collects tool-result image refs and omits placeholder text', () => {
  const ref = { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 4, width: 2, height: 2, name: 'shot.png' };
  const messages = [
    { role: 'system', content: [] },
    { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'run_code', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'call_1', isError: false, content: [{ type: 'text', text: 'screenshot taken' }, { type: 'image', attachment: ref }], source: { kind: 'tool' } },
  ];
  const last = lastToolResult({ messages });
  assert.ok(last);
  assert.equal(last.text, 'screenshot taken');
  assert.deepEqual(last.images, [ref]);
});

test('variants: DSH preset → bridge variant (ptc→agent, chat→chat, minimal→minimal, standard/legacy→agent)', () => {
  assert.equal(variantForPreset('ptc'), 'agent');
  assert.equal(variantForPreset('chat'), 'chat');
  assert.equal(variantForPreset('minimal'), 'minimal');
  assert.equal(variantForPreset('standard'), 'agent');
  assert.equal(variantForPreset('cordis'), 'agent');
  assert.equal(variantForPreset('legacy-native'), 'agent');
  assert.equal(variantForPreset(undefined), 'agent');
  assert.equal(variantForPreset(null), 'agent');
  assert.equal(variantForPreset('CHAT'), 'chat');
});

test('fallback: parses a single tools.<name>(args) call (JSON, single quotes, template, trailing comma, optional chaining)', () => {
  const available = ['web_search', 'web_fetch', 'read_image', 'pwsh'];
  assert.deepEqual(parseFallbackProgram('const r = await tools.web_search({ "query": "hello" }); inspect(r);', available), { kind: 'tool', name: 'web_search', args: { query: 'hello' } });
  assert.deepEqual(parseFallbackProgram("await tools.pwsh({ command: 'Write-Output ok', timeoutMs: 5000, });", available), { kind: 'tool', name: 'pwsh', args: { command: 'Write-Output ok', timeoutMs: 5000 } });
  assert.deepEqual(parseFallbackProgram('await tools.read_image({ paths: [\'a.png\', "b.png"], opt: { x: true, y: null } });', available), { kind: 'tool', name: 'read_image', args: { paths: ['a.png', 'b.png'], opt: { x: true, y: null } } });
  assert.deepEqual(parseFallbackProgram('await tools.web_search({ query: `raw` });', available), { kind: 'tool', name: 'web_search', args: { query: 'raw' } });
  assert.deepEqual(parseFallbackProgram('await tools?.pwsh?.({ command: "x" });', available), { kind: 'tool', name: 'pwsh', args: { command: 'x' } });
});

test('fallback: ignores tools.* inside comments and strings', () => {
  const code = "// tools.read({ file_path: 'x' })\nconst s = 'tools.write(...)';\nawait tools.web_search({ query: 'docs' });";
  assert.deepEqual(parseFallbackProgram(code, ['web_search', 'read']), { kind: 'tool', name: 'web_search', args: { query: 'docs' } });
});

test('fallback: errors on no call, multiple calls, unknown tool and unparseable args', () => {
  const available = ['web_search'];
  let r = parseFallbackProgram('inspect("no tool call");', available);
  assert.equal(r.kind, 'error');
  assert.match(r.message, /no tools\.<name>/);
  r = parseFallbackProgram('await tools.web_search({ query: "a" }); await tools.web_search({ query: "b" });', available);
  assert.equal(r.kind, 'error');
  assert.match(r.message, /calls 2 DSH tools/);
  r = parseFallbackProgram('await tools.read({ file_path: "x" });', available);
  assert.equal(r.kind, 'error');
  assert.match(r.message, /not available in the current DSH session/);
  assert.match(r.message, /Available tools: web_search/);
  r = parseFallbackProgram('const a = { query: "x" }; await tools.web_search(a);', available);
  assert.equal(r.kind, 'error');
  assert.match(r.message, /could not parse arguments/);
  r = parseFallbackProgram('await tools.web_search("not-an-object");', available);
  assert.equal(r.kind, 'error');
  assert.match(r.message, /must be a single JSON object literal/);
});

test('fallback: description uses the standard run_code SDK format and only variant-allowed tools', async () => {
  const tools = [
    { name: 'web_search', description: 'Search the web', parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] } },
    { name: 'pwsh', description: 'Run PowerShell', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
  ];
  const chatAllowed = filterFallbackTools(tools, VARIANTS.chat.whitelist);
  assert.deepEqual(chatAllowed.map((t) => t.name), ['web_search']);
  const minimalAllowed = filterFallbackTools(tools, VARIANTS.minimal.whitelist);
  assert.deepEqual(minimalAllowed.map((t) => t.name), ['pwsh']);
  assert.deepEqual(filterFallbackTools(tools, VARIANTS.agent.whitelist).map((t) => t.name), ['web_search', 'pwsh']);
  const sdk = buildFallbackSdk(chatAllowed);
  assert.match(sdk, /## Writing code for run_code/);
  assert.match(sdk, /Available `run_code` tool `web_search`:/);
  assert.match(sdk, /tools\.web_search: \(args: \{/);
  assert.match(sdk, /query: string;/);
  assert.match(sdk, /limit\?: number;/);
  assert.ok(!sdk.includes('pwsh'));
  const base = buildFallbackBaseDescription('chat');
  assert.match(base, /compatibility mode/);
  assert.match(base, /preset: chat/);
  assert.match(base, /exactly one DSH tool call/);
  assert.match(base, /not available in this DSH session, the call returns an error/);
  const { buildToolDescription } = await import('../../lib/variants.js');
  const desc = buildToolDescription(base, sdk, 'chat', true);
  assert.match(desc, /Compatibility mode/);
  assert.match(desc, /Available `run_code` tool `web_search`:/);
  assert.match(desc, /tools\.web_search: \(args: \{/);
  assert.ok(!desc.includes('pwsh'));
});

test('config: OpenCode agent permissions allow the dshbridge MCP tool namespace', () => {
  const cfg = buildOpenCodeConfigContent('agent', 'SYS');
  const rules = cfg.agents.dsh.permissions;
  assert.ok(rules.some((r) => r.action === 'dshbridge_*' && r.effect === 'allow'), 'dshbridge_* allow rule present');
  assert.ok(!rules.some((r) => r.action === 'dsh_*'), 'old dsh_* allow rule removed');
  assert.ok(cfg.policies.some((p) => p.action === 'mcp.use' && p.resource === 'dshbridge' && p.effect === 'allow'), 'mcp.use allows dshbridge');
  assert.ok(!cfg.policies.some((p) => p.action === 'mcp.use' && p.resource === 'dsh' && p.effect === 'allow'), 'old dsh mcp.use allow removed');
});

test('config: allows OpenCode local read-only web tools (webfetch/websearch) without loosening write/exec barriers', () => {
  const cfg = buildOpenCodeConfigContent('agent', 'SYS');
  const rules = cfg.agents.dsh.permissions;
  assert.ok(rules.some((r) => r.action === 'webfetch' && r.effect === 'allow'), 'webfetch allowed');
  assert.ok(rules.some((r) => r.action === 'websearch' && r.effect === 'allow'), 'websearch allowed');
  const deny = (action, resource) => cfg.policies.some((p) => p.action === action && p.resource === resource && p.effect === 'deny');
  assert.ok(!deny('tool.use', 'webfetch:*'), 'webfetch hard deny removed');
  assert.ok(!deny('tool.use', 'websearch:*'), 'websearch hard deny removed');
  assert.ok(!cfg.policies.some((p) => p.action === 'websearch.use' && p.effect === 'deny'), 'websearch.use deny removed');
  assert.ok(deny('tool.use', 'shell:*'), 'shell still denied');
  assert.ok(deny('tool.use', 'edit:*'), 'edit still denied');
  assert.ok(deny('tool.use', 'subagent:*'), 'subagent still denied');
  assert.ok(deny('tool.use', 'execute:*'), 'execute still denied');
  assert.ok(deny('tool.use', 'external_directory:*'), 'external_directory still denied');
  assert.ok(deny('plugin.use', '*'), 'plugin.use still denied');
});

import { acpErrorMessage, acpFailureCode, appendAcpErrorDetails, extractAcpUpstreamError, formatRetryAfterMs, formatRetryAtMs, providerRetryAfterMsFor } from '../../lib/acp-error.js';

test('acp-error: extracts errorName/status/retryAfterMs and appends cooldown to visible message', () => {
  const error = Object.assign(new Error('session/prompt failed: Internal error: Free usage limit reached.'), { rpc: { code: -32603, message: 'Internal error: Free usage limit reached.', data: { service: 'session', errorName: 'provider.free-limit', status: 429, retryAfterMs: 3978000 } } });
  const info = extractAcpUpstreamError(error);
  assert.deepEqual(info, { errorName: 'provider.free-limit', status: 429, retryAfterMs: 3978000 });
  assert.equal(formatRetryAfterMs(3978000), '1h 6m 18s');
  assert.equal(formatRetryAfterMs(4470000), '1h 14m 30s');
  assert.equal(formatRetryAfterMs(60000), '1m');
  assert.equal(formatRetryAfterMs(999), '1s');
  const now = new Date(2027, 0, 2, 13, 35, 0);
  const msg = appendAcpErrorDetails('Internal error: Free usage limit reached.', info, now);
  assert.equal(msg, 'Internal error: Free usage limit reached. (retry after 1h 6m 18s at 14:41)');
  assert.ok(!msg.includes('provider.free-limit') && !msg.includes('HTTP 429') && !msg.includes('retryAfterMs='), 'visible message avoids redundant details');
  assert.equal(acpErrorMessage(error), 'Internal error: Free usage limit reached.', 'upstream message used without session/prompt failed prefix');
  assert.equal(acpErrorMessage(new Error('plain')), undefined);
  assert.equal(formatRetryAtMs(3600000, new Date(2027, 0, 2, 23, 30, 0)), '01/03 00:30', 'cross-day adds MM/DD');
  assert.equal(formatRetryAtMs(30000, new Date(2027, 0, 2, 13, 35, 0)), '13:35', 'same-day uses HH:mm');
  assert.equal(acpFailureCode(info), 'RATE_LIMIT');
  assert.equal(providerRetryAfterMsFor(info), 3978000, 'long cooldown is still passed: DSH sees > maxDelayMs and errors without retrying');
});

test('acp-error: always passes positive providerRetryAfterMs, maps 5xx to SERVER, drops invalid fields', () => {
  const rpcError = (data) => Object.assign(new Error('session/prompt failed'), { rpc: { code: -32603, message: 'x', data } });
  const shortInfo = extractAcpUpstreamError(rpcError({ errorName: 'provider.rate-limit', status: 429, retryAfterMs: 45000 }));
  assert.equal(providerRetryAfterMsFor(shortInfo), 45000);
  assert.equal(acpFailureCode(shortInfo), 'RATE_LIMIT');
  assert.equal(providerRetryAfterMsFor(extractAcpUpstreamError(rpcError({ errorName: 'provider.rate-limit', status: 429, retryAfterMs: 60000 }))), 60000, 'positive retryAfterMs is passed through');
  assert.equal(providerRetryAfterMsFor(extractAcpUpstreamError(rpcError({ errorName: 'provider.rate-limit', status: 429, retryAfterMs: 60001 }))), 60001, 'no threshold: any positive retryAfterMs is passed so DSH compares with maxDelayMs');
  assert.equal(providerRetryAfterMsFor(extractAcpUpstreamError(rpcError({ errorName: 'provider.rate-limit', status: 429 }))), undefined, 'missing retryAfterMs stays undefined');
  assert.equal(acpFailureCode(extractAcpUpstreamError(rpcError({ errorName: 'provider.rate-limit', status: 429 }))), 'RATE_LIMIT');
  const serverInfo = extractAcpUpstreamError(rpcError({ errorName: 'provider.upstream', status: 503 }));
  assert.equal(acpFailureCode(serverInfo), 'SERVER');
  assert.equal(appendAcpErrorDetails('boom', serverInfo), 'boom (provider.upstream; HTTP 503)');
  assert.deepEqual(extractAcpUpstreamError(rpcError({ errorName: '', status: 99, retryAfterMs: -5 })), {});
  assert.deepEqual(extractAcpUpstreamError(rpcError({ status: 1234, retryAfterMs: 'soon' })), {});
  assert.deepEqual(extractAcpUpstreamError(new Error('plain')), {});
  assert.equal(acpFailureCode({ status: 500 }), 'SERVER');
  assert.equal(acpFailureCode({}), 'OPENCODE_ERROR');
});
