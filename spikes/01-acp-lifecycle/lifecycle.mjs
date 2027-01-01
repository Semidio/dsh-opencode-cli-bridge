// Spike 01b: per-turn ACP process lifecycle with session/resume across process restarts.
// Turn 1: fresh process -> session/new -> read tool + remember codeword -> closeSession -> exit.
// Turn 2: fresh process -> initialize -> session/resume -> recall codeword (no tools).
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpProcess, delay } from '../lib/acp-client.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const workdir = resolve(__dirname, 'workdir');
const resultsDir = resolve(__dirname, 'results');
mkdirSync(resultsDir, { recursive: true });
mkdirSync(workdir, { recursive: true });

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const runDir = resolve(resultsDir, runId);
mkdirSync(runDir, { recursive: true });

const MODEL = process.env.SPIKE_MODEL || 'opencode/deepseek-v4.1-flash-free';
const summary = { runId, model: MODEL, workdir, turns: [] };
const writeSummary = () => writeFileSync(resolve(runDir, 'summary.json'), JSON.stringify(summary, null, 2));

function updatesSummary(updates) {
  return updates.map((u) => ({
    t: u.t,
    kind: u.kind,
    ...(u.text !== undefined ? { text: u.text } : {}),
    ...(u.title ? { title: u.title } : {}),
    ...(u.status ? { status: u.status } : {}),
    ...(u.toolCallId ? { toolCallId: u.toolCallId } : {}),
  }));
}
function textOf(updates) {
  return updates.filter((u) => u.kind === 'agent_message_chunk').map((u) => u.text || '').join('');
}

async function main() {
  // ---------- Turn 1: new session ----------
  const p1 = new AcpProcess({
    label: 'turn1',
    cwd: workdir,
    logPath: resolve(runDir, 'turn1.log'),
    eventsPath: resolve(runDir, 'turn1.events.jsonl'),
  });
  await p1.start();
  summary.turns.push({ name: 'turn1-new' });
  try {
    const spawnToInitStart = Date.now();
    const init = await p1.initialize();
    const initMs = Date.now() - spawnToInitStart;
    summary.turns[0].init = { ms: initMs, capabilities: init.agentCapabilities, authMethods: init.authMethods, meta: init._meta };
    const created = await p1.newSession({ cwd: workdir, mcpServers: [] });
    summary.turns[0].newSession = { sessionId: created.sessionId, configOptions: created.configOptions, modes: created.modes };
    const sessionId = created.sessionId;
    summary.sessionId = sessionId;

    // Explicitly select model and mode.
    summary.turns[0].setModel = await p1.setConfigOption(sessionId, 'model', MODEL);
    summary.turns[0].setModeBuild = await p1.setMode(sessionId, 'build');

    const prompt1 = 'Read README.md in the current directory, then reply with just the marker phrase found there. Also remember this codeword for later: BLUE-COMET-4821.';
    const r1 = await p1.prompt(sessionId, prompt1);
    const t1Updates = r1.updates;
    summary.turns[0].prompt = {
      ms: r1.ms,
      result: r1.result,
      firstUpdateAt: t1Updates[0]?.t,
      updateKinds: [...new Set(t1Updates.map((u) => u.kind))],
      text: textOf(t1Updates),
      updates: updatesSummary(t1Updates),
      permissionRequests: p1.requests.filter((r) => r.method === 'session/request_permission'),
    };
    writeSummary();

    summary.turns[0].closeSession = await p1.closeSession(sessionId);
    const shut1 = await p1.shutdown();
    summary.turns[0].shutdown = shut1;
    writeSummary();
    console.log('TURN1', JSON.stringify({ text: summary.turns[0].prompt.text, updateKinds: summary.turns[0].prompt.updateKinds, ms: r1.ms, initMs, exit: shut1.exit }, null, 2));
  } catch (e) {
    summary.turns[0].error = { message: e.message, rpc: e.rpc };
    p1.kill();
    writeSummary();
    throw e;
  }

  await delay(300);

  // ---------- Turn 2: fresh process, resume ----------
  const p2 = new AcpProcess({
    label: 'turn2',
    cwd: workdir,
    logPath: resolve(runDir, 'turn2.log'),
    eventsPath: resolve(runDir, 'turn2.events.jsonl'),
  });
  await p2.start();
  summary.turns.push({ name: 'turn2-resume' });
  try {
    const initStart = Date.now();
    await p2.initialize();
    const init2Ms = Date.now() - initStart;
    const resumeStart = Date.now();
    const eventsBeforeResume = p2.events.length;
    const resumed = await p2.resumeSession({ sessionId: summary.sessionId, cwd: workdir, mcpServers: [] });
    const resumeMs = Date.now() - resumeStart;
    await delay(500); // let any initial notifications arrive
    const eventsDuringResume = p2.events.slice(eventsBeforeResume);
    summary.turns[1].resume = {
      initMs: init2Ms,
      resumeMs,
      response: resumed,
      eventsAfterResumeBeforePrompt: updatesSummary(eventsDuringResume.filter((e) => e.type === 'update')),
      allEventTypes: eventsDuringResume.map((e) => e.type),
    };

    // Verify explicit re-apply of config after resume.
    summary.turns[1].setModel = await p2.setConfigOption(summary.sessionId, 'model', MODEL);
    summary.turns[1].setModeBuild = await p2.setMode(summary.sessionId, 'build');

    const prompt2 = 'What was the codeword I asked you to remember in my previous message? Reply with just the codeword, do not use any tools.';
    const r2 = await p2.prompt(summary.sessionId, prompt2);
    const t2Updates = r2.updates;
    summary.turns[1].prompt = {
      ms: r2.ms,
      result: r2.result,
      firstUpdateAt: t2Updates[0]?.t,
      updateKinds: [...new Set(t2Updates.map((u) => u.kind))],
      text: textOf(t2Updates),
      updates: updatesSummary(t2Updates),
      permissionRequests: p2.requests.filter((r) => r.method === 'session/request_permission'),
    };
    writeSummary();
    console.log('TURN2', JSON.stringify({ text: summary.turns[1].prompt.text, updateKinds: summary.turns[1].prompt.updateKinds, ms: r2.ms }, null, 2));

    summary.turns[1].closeSession = await p2.closeSession(summary.sessionId);
    const shut2 = await p2.shutdown();
    summary.turns[1].shutdown = shut2;
    writeSummary();
    console.log('TURN2 EXIT', JSON.stringify(shut2));
  } catch (e) {
    summary.turns[1].error = { message: e.message, rpc: e.rpc };
    p2.kill();
    writeSummary();
    throw e;
  }

  console.log('RESULTS', runDir);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exitCode = 1;
});
