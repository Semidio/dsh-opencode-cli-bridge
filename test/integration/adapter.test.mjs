import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OpenCodeBridgeAdapter } from '../../lib/adapter.js';

const here = dirname(fileURLToPath(import.meta.url));
const mockAcp = join(here, '..', 'fixtures', 'mock-acp-server.mjs');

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
].join('\n');

const SECTIONS = [
  { name: 'harness:identity', text: 'You are a DSH agent.' },
  { name: 'tools:ptc-only', text: 'only run_code' },
  { name: 'tools:sdk', text: SDK },
  { name: 'tool:pwsh', text: 'pwsh guidance' },
  { name: 'behavior:progress-updates', text: 'progress updates' },
];

function systemMessage() {
  return {
    role: 'system',
    content: SECTIONS.map((s) => ({ type: 'text', text: s.text })),
    source: { kind: 'system-prompt', sections: SECTIONS.map((s, i) => ({ name: s.name, state: 'active', order: i, contentIndex: i })) },
  };
}
function userMessage(text) {
  return { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}
function makeOptions({ sessionId, model, messages }) {
  return { provider: 'test-provider', model, sessionId, messages, tools: [{ name: 'run_code', description: 'base run_code description', parameters: { type: 'object', properties: {} } }] };
}
async function collect(iterable) {
  const chunks = [];
  for await (const c of iterable) chunks.push(c);
  return chunks;
}
function findToolCall(chunks) {
  const end = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call');
  return end?.block;
}
function finishOf(chunks) {
  return chunks.find((c) => c.type === 'finish')?.reason;
}
function textOf(chunks) {
  return chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
}

function makeAdapter(dir, extra = {}) {
  const logs = [];
  const adapter = new OpenCodeBridgeAdapter({
    providerId: 'test-provider',
    log: (e) => logs.push(e),
    resolveWorkspace: () => dir,
    forwardAuxiliary: async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; },
    bin: process.execPath,
    args: [mockAcp],
    sessionsFile: join(dir, 'sessions.json'),
    loadCatalog: async () => [{ id: 'mock/model-1', name: 'Mock Model', inputModalities: ['text', 'image'] }],
    ...extra,
  });
  return { adapter, logs };
}

test('adapter: two-step turn + second turn resume (mock ACP)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-next-adapter-'));
  const logFile = join(dir, 'mock.log');
  process.env.MOCK_ACP_LOG = logFile;
  const { adapter } = makeAdapter(dir);
  const sessionId = 'dsh-session-adapter-1';
  const model = 'mock/model-1';
  const user = userMessage('first question');
  const opts1 = makeOptions({ sessionId, model, messages: [systemMessage(), user] });
  const chunks1 = await collect(adapter.stream(opts1));
  assert.equal(finishOf(chunks1)?.kind, 'tool-calls');
  const call1 = findToolCall(chunks1);
  assert.equal(call1.name, 'run_code');
  const args1 = JSON.parse(call1.arguments);
  assert.equal(args1.code, 'inspect("first question");');
  const toolMsg = { role: 'tool', toolCallId: call1.id, content: [{ type: 'text', text: 'DSH-TOOL-RESULT-1' }], isError: false, source: { kind: 'tool', callId: call1.id } };
  const assistantCall = { role: 'assistant', content: [call1], source: { kind: 'model', provider: 'test-provider', model } };
  const opts2 = makeOptions({ sessionId, model, messages: [systemMessage(), user, assistantCall, toolMsg] });
  const chunks2 = await collect(adapter.stream(opts2));
  assert.equal(finishOf(chunks2)?.kind, 'stop');
  assert.match(textOf(chunks2), /MOCK-RESULT: DSH-TOOL-RESULT-1/);
  assert.ok(chunks2.some((c) => c.type === 'block-end' && c.block?.type === 'text' && /MOCK-RESULT/.test(c.block.text)));

  // Second DSH turn: new user message -> new ACP process with session/resume.
  const assistantFinal = { role: 'assistant', content: [{ type: 'text', text: textOf(chunks2) }], source: { kind: 'model', provider: 'test-provider', model } };
  const user2 = userMessage('second question');
  const opts3 = makeOptions({ sessionId, model, messages: [systemMessage(), user, assistantCall, toolMsg, assistantFinal, user2] });
  const chunks3 = await collect(adapter.stream(opts3));
  assert.equal(finishOf(chunks3)?.kind, 'tool-calls');
  const call2 = findToolCall(chunks3);
  const args2 = JSON.parse(call2.arguments);
  assert.equal(args2.code, 'inspect("second question");');
  const toolMsg2 = { role: 'tool', toolCallId: call2.id, content: [{ type: 'text', text: 'DSH-TOOL-RESULT-2' }], isError: false, source: { kind: 'tool', callId: call2.id } };
  const assistantCall2 = { role: 'assistant', content: [call2], source: { kind: 'model', provider: 'test-provider', model } };
  const opts4 = makeOptions({ sessionId, model, messages: [systemMessage(), user, assistantCall, toolMsg, assistantFinal, user2, assistantCall2, toolMsg2] });
  const chunks4 = await collect(adapter.stream(opts4));
  assert.equal(finishOf(chunks4)?.kind, 'stop');
  assert.match(textOf(chunks4), /MOCK-RESULT: DSH-TOOL-RESULT-2/);

  const entries = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const methods = entries.filter((e) => e.event === 'acp-in').map((e) => e.method);
  assert.ok(methods.includes('session/new'));
  assert.ok(methods.includes('session/resume'), 'second turn uses session/resume: ' + methods.join(','));
  const resume = entries.filter((e) => e.event === 'acp-in' && e.method === 'session/resume');
  assert.equal(resume.length, 1);
  assert.equal(resume[0].id !== undefined, true);
  const prompts = entries.filter((e) => e.event === 'prompt');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].sessionId, 'mock-oc-session-1');
  assert.equal(JSON.stringify(prompts[1].prompt.map((b) => b.text)), JSON.stringify(['second question']));
  await adapter.disposeAll();
});

test('adapter: chat variant restricts SDK and wraps program with allow-list', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-next-adapter-chat-'));
  const logFile = join(dir, 'mock-chat.log');
  process.env.MOCK_ACP_LOG = logFile;
  const { adapter } = makeAdapter(dir);
  const sessionId = 'dsh-session-adapter-chat';
  const model = 'mock/model-1@chat';
  const user = userMessage('hello chat');
  const chunks = await collect(adapter.stream(makeOptions({ sessionId, model, messages: [systemMessage(), user] })));
  assert.equal(finishOf(chunks)?.kind, 'tool-calls');
  const call = findToolCall(chunks);
  const args = JSON.parse(call.arguments);
  assert.match(args.code, /__spec = \{"kind":"only","allow":\["read","glob"/);
  assert.match(args.code, /Object\.defineProperty\(globalThis, "tools"/);
  assert.ok(args.code.endsWith('inspect("hello chat");'));
  const entries = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const tools = entries.find((e) => e.event === 'mcp-tools');
  assert.ok(tools, 'tools/list observed');
  assert.match(tools.tools[0].description, /tools\.read/);
  assert.ok(!tools.tools[0].description.includes('tools.write'));
  const setMode = entries.filter((e) => e.event === 'acp-set' && e.method === 'session/set_mode');
  assert.equal(setMode[0].params.modeId, 'dsh');
  const setModel = entries.filter((e) => e.event === 'acp-set' && e.method === 'session/set_config_option');
  assert.equal(setModel[0].params.value, 'mock/model-1', 'variant suffix stripped before set_config_option');
  await adapter.disposeAll();
});

test('adapter: user audio attachment is forwarded to OpenCode as ACP resource_link', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-next-adapter-media-'));
  const logFile = join(dir, 'mock-media.log');
  process.env.MOCK_ACP_LOG = logFile;
  const { adapter } = makeAdapter(dir);
  const path = join(dir, 'voice.mp3');
  const handle = '[File ' + JSON.stringify('voice.mp3') + ' (123 bytes, sha256:abcdef12): verbatim read-only copy saved at ' + JSON.stringify(path) + '. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it. When delegating file work, include this saved path in the delegation prompt; only subagents sharing this execution environment can read it.]';
  const user = { role: 'user', content: [{ type: 'text', text: 'listen: ' + handle }], source: { kind: 'user' } };
  const chunks = await collect(adapter.stream(makeOptions({ sessionId: 'dsh-session-adapter-media', model: 'mock/model-1', messages: [systemMessage(), user] })));
  assert.equal(finishOf(chunks)?.kind, 'tool-calls');
  const entries = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const prompt = entries.find((e) => e.event === 'prompt');
  assert.ok(prompt, 'prompt logged');
  const link = prompt.prompt.find((b) => b.type === 'resource_link');
  assert.ok(link, 'resource_link block sent: ' + JSON.stringify(prompt.prompt).slice(0, 400));
  assert.equal(link.name, 'voice.mp3');
  assert.equal(link.mimeType, 'audio/mpeg');
  assert.equal(link.uri, pathToFileURL(path).href);
  await adapter.disposeAll();
});

test('adapter: DSH tool-result image is returned to OpenCode as MCP image content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-next-adapter-img-'));
  const logFile = join(dir, 'mock-img.log');
  process.env.MOCK_ACP_LOG = logFile;
  const { adapter, logs } = makeAdapter(dir, { readImage: async () => new Uint8Array([1, 2, 3, 4]) });
  const sessionId = 'dsh-session-adapter-img';
  const model = 'mock/model-1';
  const user = userMessage('take a screenshot');
  const opts1 = makeOptions({ sessionId, model, messages: [systemMessage(), user] });
  const chunks1 = await collect(adapter.stream(opts1));
  const call1 = findToolCall(chunks1);
  assert.equal(call1.name, 'run_code');
  const imageRef = { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 4, width: 2, height: 2, name: 'shot.png' };
  const toolMsg = { role: 'tool', toolCallId: call1.id, content: [{ type: 'text', text: 'Took screenshot' }, { type: 'image', attachment: imageRef }], isError: false, source: { kind: 'tool', callId: call1.id } };
  const assistantCall = { role: 'assistant', content: [call1], source: { kind: 'model', provider: 'test-provider', model } };
  const chunks2 = await collect(adapter.stream(makeOptions({ sessionId, model, messages: [systemMessage(), user, assistantCall, toolMsg] })));
  assert.equal(finishOf(chunks2)?.kind, 'stop');
  const entries = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const callResult = entries.find((e) => e.event === 'mcp-call-result');
  assert.ok(callResult, 'MCP tool result logged');
  const imagePart = callResult.result.content.find((c) => c.type === 'image');
  assert.ok(imagePart, 'image content block returned: ' + JSON.stringify(callResult.result.content).slice(0, 600));
  assert.equal(imagePart.mimeType, 'image/png');
  assert.equal(imagePart.data, Buffer.from([1, 2, 3, 4]).toString('base64'));
  const toolLog = logs.filter((e) => e.event === 'dsh-tool-result').at(-1);
  assert.equal(toolLog.imageCount, 1);
  await adapter.disposeAll();
});

test('adapter: DSH preset chat selects the chat variant for a PTC request (no model suffix)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-next-preset-chat-'));
  const logFile = join(dir, 'mock-preset-chat.log');
  process.env.MOCK_ACP_LOG = logFile;
  const { adapter, logs } = makeAdapter(dir, { resolvePreset: () => 'chat' });
  const chunks = await collect(adapter.stream(makeOptions({ sessionId: 'dsh-session-preset-chat', model: 'mock/model-1', messages: [systemMessage(), userMessage('hello preset')] })));
  assert.equal(finishOf(chunks)?.kind, 'tool-calls');
  const call = findToolCall(chunks);
  assert.equal(call.name, 'run_code');
  const args = JSON.parse(call.arguments);
  assert.match(args.code, /__spec = \{"kind":"only","allow":\["read","glob"/, 'chat variant wrapper applied from preset');
  assert.ok(args.code.endsWith('inspect("hello preset");'));
  const started = logs.find((e) => e.event === 'turn-started');
  assert.equal(started.variant, 'chat');
  assert.equal(started.mode, 'ptc');
  assert.equal(started.preset, 'chat');
  await adapter.disposeAll();
});

test('adapter: fallback mode translates a tools.<name>(args) program into the native DSH tool call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-next-fallback-'));
  const logFile = join(dir, 'mock-fallback.log');
  process.env.MOCK_ACP_LOG = logFile;
  process.env.MOCK_ACP_FALLBACK = '1';
  const { adapter, logs } = makeAdapter(dir, { resolvePreset: () => 'chat' });
  const model = 'mock/model-1';
  const sessionId = 'dsh-session-fallback-1';
  const nativeTools = [
    { name: 'web_search', description: 'Search the web', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
    { name: 'write', description: 'Write a file (not in chat preset)', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } } } },
  ];
  const user = userMessage('fallback hello');
  const opts1 = { ...makeOptions({ sessionId, model, messages: [systemMessage(), user] }), tools: nativeTools };
  const chunks1 = await collect(adapter.stream(opts1));
  assert.equal(finishOf(chunks1)?.kind, 'tool-calls', 'fallback yields a DSH tool call');
  const call1 = findToolCall(chunks1);
  assert.equal(call1.name, 'web_search', 'native DSH tool name yielded instead of run_code');
  assert.deepEqual(JSON.parse(call1.arguments), { query: 'fallback hello' });
  const started = logs.find((e) => e.event === 'turn-started');
  assert.equal(started.variant, 'chat');
  assert.equal(started.mode, 'fallback');
  assert.equal(started.preset, 'chat');
  assert.deepEqual(started.nativeTools, ['web_search']);
  // DSH executes the native tool and returns its result on the next step.
  const toolMsg = { role: 'tool', toolCallId: call1.id, content: [{ type: 'text', text: 'SEARCH-RESULT-1' }], isError: false, source: { kind: 'tool', callId: call1.id } };
  const assistantCall = { role: 'assistant', content: [call1], source: { kind: 'model', provider: 'test-provider', model } };
  const opts2 = { ...makeOptions({ sessionId, model, messages: [systemMessage(), user, assistantCall, toolMsg] }), tools: nativeTools };
  const chunks2 = await collect(adapter.stream(opts2));
  assert.equal(finishOf(chunks2)?.kind, 'stop');
  assert.match(textOf(chunks2), /MOCK-RESULT: SEARCH-RESULT-1/);
  const entries = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const callResult = entries.find((e) => e.event === 'mcp-call-result');
  assert.equal(callResult.result.isError, false);
  await adapter.disposeAll();
  delete process.env.MOCK_ACP_FALLBACK;
});

test('adapter: fallback mode returns an MCP error when the requested DSH tool is unavailable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-next-fallback-err-'));
  const logFile = join(dir, 'mock-fallback-err.log');
  process.env.MOCK_ACP_LOG = logFile;
  process.env.MOCK_ACP_CODE = 'await tools.read({ "file_path": "x.txt" });';
  const { adapter, logs } = makeAdapter(dir, { resolvePreset: () => 'minimal' });
  const model = 'mock/model-1';
  const sessionId = 'dsh-session-fallback-err';
  const nativeTools = [
    { name: 'read_image', description: 'Read an image', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'pwsh', description: 'Run PowerShell', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
  ];
  const opts = { ...makeOptions({ sessionId, model, messages: [systemMessage(), userMessage('show file')] }), tools: nativeTools };
  const chunks = await collect(adapter.stream(opts));
  assert.equal(finishOf(chunks)?.kind, 'stop', 'no root tool call yielded on fallback rejection');
  assert.ok(!chunks.some((c) => c.type === 'block-end' && c.block?.type === 'tool-call'));
  assert.match(textOf(chunks), /not available in the current DSH session/);
  const entries = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const callResult = entries.find((e) => e.event === 'mcp-call-result');
  assert.equal(callResult.result.isError, true);
  assert.match(callResult.result.content[0].text, /DSH tool .*read.* is not available/);
  const rejected = logs.find((e) => e.event === 'fallback-rejected');
  assert.ok(rejected, 'fallback rejection logged');
  await adapter.disposeAll();
  delete process.env.MOCK_ACP_CODE;
});

test('adapter: listModels exposes base model ids only (variant comes from DSH preset)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-next-models-only-'));
  const { adapter } = makeAdapter(dir);
  const models = await adapter.listModels('test-provider');
  assert.deepEqual(models.map((m) => m.id), ['mock/model-1']);
  assert.ok(!models.some((m) => m.id.includes('@')));
  await adapter.disposeAll();
});

test('adapter: ACP prompt error exposes retryAfterMs in message and passes it as providerRetryAfterMs (long cooldown)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-next-429-long-'));
  process.env.MOCK_ACP_LOG = join(dir, 'mock-429.log');
  process.env.MOCK_ACP_PROMPT_ERROR = '1';
  process.env.MOCK_ACP_RETRY_AFTER_MS = '3978000';
  const { adapter, logs } = makeAdapter(dir);
  try {
    const chunks = await collect(adapter.stream(makeOptions({ sessionId: 'dsh-session-429-long', model: 'mock/model-1', messages: [systemMessage(), userMessage('今日新闻')] })));
    const finish = finishOf(chunks);
    assert.equal(finish?.kind, 'error');
    assert.equal(finish.failure.code, 'RATE_LIMIT');
    assert.equal(finish.failure.status, 429);
    assert.equal(finish.failure.providerRetryAfterMs, 3978000, 'long cooldown is passed so DSH sees > maxDelayMs and skips retries');
    assert.match(finish.failure.message, /^Internal error: Free usage limit reached\./);
    assert.match(finish.failure.message, /\(retry after 1h 6m 18s at (?:\d{2}\/\d{2} )?\d{2}:\d{2}\)$/);
    assert.ok(!finish.failure.message.includes('session/prompt failed:'), 'wrapper prefix stripped');
    assert.ok(!finish.failure.message.includes('retryAfterMs='), 'raw retryAfterMs not shown in visible message');
    assert.ok(!finish.failure.message.includes('HTTP 429'), 'redundant status not shown when cooldown is present');
    const perr = logs.find((e) => e.event === 'acp-prompt-error');
    assert.ok(perr, 'acp-prompt-error logged');
    assert.equal(perr.errorName, 'provider.free-limit');
    assert.equal(perr.status, 429);
    assert.equal(perr.retryAfterMs, 3978000);
    assert.equal(perr.providerRetryAfterMs, 3978000);
  } finally {
    delete process.env.MOCK_ACP_PROMPT_ERROR;
    delete process.env.MOCK_ACP_RETRY_AFTER_MS;
    delete process.env.MOCK_ACP_LOG;
    await adapter.disposeAll();
  }
});

test('adapter: ACP prompt error passes providerRetryAfterMs for short cooldown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-next-429-short-'));
  process.env.MOCK_ACP_LOG = join(dir, 'mock-429-short.log');
  process.env.MOCK_ACP_PROMPT_ERROR = '1';
  process.env.MOCK_ACP_RETRY_AFTER_MS = '30000';
  const { adapter } = makeAdapter(dir);
  try {
    const chunks = await collect(adapter.stream(makeOptions({ sessionId: 'dsh-session-429-short', model: 'mock/model-1', messages: [systemMessage(), userMessage('retry soon')] })));
    const finish = finishOf(chunks);
    assert.equal(finish?.kind, 'error');
    assert.equal(finish.failure.code, 'RATE_LIMIT');
    assert.equal(finish.failure.status, 429);
    assert.equal(finish.failure.providerRetryAfterMs, 30000);
    assert.match(finish.failure.message, /\(retry after 30s at (?:\d{2}\/\d{2} )?\d{2}:\d{2}\)$/);
  } finally {
    delete process.env.MOCK_ACP_PROMPT_ERROR;
    delete process.env.MOCK_ACP_RETRY_AFTER_MS;
    delete process.env.MOCK_ACP_LOG;
    await adapter.disposeAll();
  }
});
