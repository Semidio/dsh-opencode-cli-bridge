import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OpenCodeTurn } from '../../lib/turn.js';

const here = dirname(fileURLToPath(import.meta.url));
const mockAcp = join(here, '..', 'fixtures', 'mock-acp-server.mjs');

function sdk() {
  return [
    '## Writing code for run_code',
    '',
    'Program-only SDK bindings:',
    '',
    '```ts',
    'declare function inspect(...values: unknown[]): void;',
    '```',
    '',
    'Available `run_code` tool `read`:',
    '',
    'Read a file.',
    '```ts',
    'tools.read: (args: { file_path: string }) => Promise<{ content: string }>',
    '```',
    '',
    'Available `run_code` tool `write`:',
    '',
    'Write a file.',
    '```ts',
    'tools.write: (args: { file_path: string; content: string }) => Promise<{ path: string }>',
    '```',
  ].join('\n');
}

test('OpenCodeTurn: MCP run_code -> DSH root tool-call -> result -> finish', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-next-turn-'));
  const logFile = join(dir, 'mock-acp.log');
  process.env.MOCK_ACP_LOG = logFile;
  const events = [];
  const turn = new OpenCodeTurn({
    dshSessionId: 'test-session-1', variant: 'agent', model: 'mock/model-1', cwd: dir,
    bin: process.execPath, args: [mockAcp],
    prompts: { system: 'DSH SYSTEM PROMPT', sdk: sdk(), ptcOnly: '', toolSections: [], rawSystem: '', hasSections: true },
    baseDescription: 'Run a program with run_code.',
    log: (e) => events.push(e),
  });
  await turn.start({ blocks: [{ type: 'text', text: 'hello mock' }] });
  let sawTool = false;
  let callId = 'call_test_1';
  let texts = '';
  // pull until mcp-call
  while (true) {
    const ev = await turn.queue.next();
    assert.ok(ev, 'turn ended before mcp-call; log=' + JSON.stringify(events));
    if (ev.kind === 'text') { texts += ev.text; continue; }
    if (ev.kind === 'mcp-call') {
      sawTool = true;
      assert.match(ev.call.args.code, /inspect\("hello mock"\)/);
      assert.equal(ev.call.args.description, 'mock run code');
      turn.setAwaitingCallId(ev.call, callId);
      break;
    }
    assert.fail('unexpected event ' + JSON.stringify(ev));
  }
  assert.ok(sawTool);
  // simulate DSH executing root run_code and returning its text
  assert.equal(turn.resolveAwaiting('TOOL-OUTPUT-123', false, callId), true);
  let done = false;
  while (true) {
    const ev = await turn.queue.next();
    assert.ok(ev, 'turn queue closed before done');
    if (ev.kind === 'text') { texts += ev.text; continue; }
    if (ev.kind === 'done') { done = true; break; }
    assert.fail('unexpected event ' + JSON.stringify(ev));
  }
  assert.ok(done);
  assert.match(texts, /MOCK-RESULT: TOOL-OUTPUT-123/);
  assert.ok(existsSync(logFile));
  const logged = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const tools = logged.find((e) => e.event === 'mcp-tools');
  assert.ok(tools, 'mock saw tools/list');
  assert.equal(tools.tools[0].name, 'run_code');
  assert.match(tools.tools[0].description, /tools\.read/);
  assert.match(tools.tools[0].description, /tools\.write/);
  const set = logged.filter((e) => e.event === 'acp-set').map((e) => e.method + ':' + (e.params?.modeId ?? e.params?.configId));
  assert.ok(set.includes('session/set_mode:dsh'), 'mode dsh set: ' + set.join(','));
  await turn.finish();
});
