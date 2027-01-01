// Spike 01c: edge cases around the per-turn-process ACP lifecycle.
// - resume errors: nonexistent sessionId, wrong cwd
// - prompt without session/close, then resume in a fresh process (persistence)
// - second concurrent prompt on the same session (error shape)
// - cancel via session/cancel and via $/cancel_request, then recovery
// - hard kill mid-prompt, then resume in a fresh process
// - CLI inspection of persisted sessions (session list / export)
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { AcpProcess, OPENCODE_BIN, delay } from '../lib/acp-client.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const workdir = resolve(__dirname, 'workdir');
const otherDir = resolve(__dirname, 'otherdir');
mkdirSync(workdir, { recursive: true });
mkdirSync(otherDir, { recursive: true });

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const runDir = resolve(__dirname, 'results', `edge-${runId}`);
mkdirSync(runDir, { recursive: true });

const MODEL = process.env.SPIKE_MODEL || 'opencode/deepseek-v4.1-flash-free';
const summary = { runId, model: MODEL, workdir, otherDir, cases: {} };
const writeSummary = () => writeFileSync(resolve(runDir, 'summary.json'), JSON.stringify(summary, null, 2));

const textOf = (updates) => updates.filter((u) => u.kind === 'agent_message_chunk').map((u) => u.text || '').join('');
const errShape = (e) => ({ message: e?.message, rpc: e?.rpc });

function cli(args, cwd = workdir) {
  try {
    const out = execFileSync(OPENCODE_BIN, args, {
      cwd,
      encoding: 'utf8',
      timeout: 90000,
      env: { ...process.env, NO_COLOR: '1' },
    });
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: String(e.stdout || ''), err: String(e.stderr || e.message) };
  }
}

async function openProc(tag) {
  const p = new AcpProcess({
    label: tag,
    cwd: workdir,
    logPath: resolve(runDir, `${tag}.log`),
    eventsPath: resolve(runDir, `${tag}.events.jsonl`),
  });
  await p.start();
  const initStart = Date.now();
  await p.initialize();
  return { p, initMs: Date.now() - initStart };
}

async function newSession(p) {
  const created = await p.newSession({ cwd: workdir, mcpServers: [] });
  await p.setConfigOption(created.sessionId, 'model', MODEL);
  return created.sessionId;
}

async function closeAndShutdown(p, sessionId) {
  let closeSession;
  try { closeSession = await p.closeSession(sessionId); } catch (e) { closeSession = { error: errShape(e) }; }
  const shutdown = await p.shutdown();
  return { closeSession, shutdown };
}

async function safeCase(name, fn) {
  const started = Date.now();
  try {
    summary.cases[name] = { ...(await fn()), totalMs: Date.now() - started };
    console.log(`CASE ${name} OK (${Date.now() - started}ms)`);
  } catch (e) {
    summary.cases[name] = { fatal: errShape(e), totalMs: Date.now() - started };
    console.log(`CASE ${name} FATAL`, e.message);
  }
  writeSummary();
}

async function main() {
  // ---------- A. resume error shapes ----------
  await safeCase('resumeErrors', async () => {
    const out = {};
    const { p } = await openProc('edgeA');
    try {
      try {
        out.resumeNonexistent = { ok: true, result: await p.resumeSession({ sessionId: 'ses_00000000000000000000000000', cwd: workdir, mcpServers: [] }) };
      } catch (e) { out.resumeNonexistent = { ok: false, error: errShape(e) }; }

      const created = await p.newSession({ cwd: workdir, mcpServers: [] });
      const seedId = created.sessionId;
      out.seedId = seedId;
      summary.seedId = seedId;

      try {
        out.resumeWrongCwd = { ok: true, result: await p.resumeSession({ sessionId: seedId, cwd: otherDir, mcpServers: [] }) };
      } catch (e) { out.resumeWrongCwd = { ok: false, error: errShape(e) }; }

      // Relative cwd on new: invalid params expected.
      try {
        out.newRelativeCwd = { ok: true, result: await p.newSession({ cwd: 'relative/dir', mcpServers: [] }) };
      } catch (e) { out.newRelativeCwd = { ok: false, error: errShape(e) }; }

      // Resume unknown session with a cwd that has no project at all.
      try {
        out.resumeNonexistentOtherCwd = { ok: true, result: await p.resumeSession({ sessionId: 'ses_ffffffffffffffffffffffffffff', cwd: otherDir, mcpServers: [] }) };
      } catch (e) { out.resumeNonexistentOtherCwd = { ok: false, error: errShape(e) }; }
    } finally {
      out.shutdown = await p.shutdown();
    }
    return out;
  });

  // ---------- B. no session/close, just close stdin; then resume ----------
  await safeCase('noCloseThenResume', async () => {
    const out = {};
    const b1 = await openProc('edgeB1');
    const sid = await newSession(b1.p);
    out.sessionId = sid;
    summary.persistSessionId = sid;
    const r1 = await b1.p.prompt(sid, 'Remember the word PINEAPPLE-77 and reply with just that word.');
    out.turn1 = { ms: r1.ms, result: r1.result, text: textOf(r1.updates) };
    // Deliberately skip session/close.
    out.turn1Shutdown = await b1.p.shutdown();

    const b2 = await openProc('edgeB2');
    try {
      const resumed = await b2.p.resumeSession({ sessionId: sid, cwd: workdir, mcpServers: [] });
      out.resume = { ok: true, keys: Object.keys(resumed) };
      await b2.p.setConfigOption(sid, 'model', MODEL);
      await b2.p.setMode(sid, 'build');
      const r2 = await b2.p.prompt(sid, 'What word did I ask you to remember a moment ago? Reply with just that word.');
      out.turn2 = { ms: r2.ms, result: r2.result, text: textOf(r2.updates) };
    } catch (e) {
      out.resume = { ok: false, error: errShape(e) };
    }
    out.turn2Close = await closeAndShutdown(b2.p, sid);
    return out;
  });

  // ---------- C. second prompt while active ----------
  await safeCase('secondPromptWhileActive', async () => {
    const out = {};
    const { p } = await openProc('edgeC');
    const sid = await newSession(p);
    let first;
    try {
      first = p.prompt(sid, 'Write an extremely detailed, multi-section, at least 1500-word essay on the history of computing. Do not use any tools.');
      first.catch(() => {});
      await delay(1200);
      try {
        const second = await p.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'Second prompt' }] }, 15000);
        out.secondPromise = { ok: true, result: second };
      } catch (e) {
        out.secondPromise = { ok: false, error: errShape(e) };
      }
      p.cancel(sid);
      try { out.firstPromise = await first; } catch (e) { out.firstPromise = { error: errShape(e) }; }
    } finally {
      out.end = await closeAndShutdown(p, sid);
    }
    return out;
  });

  // ---------- D. cancel via session/cancel and $/cancel_request ----------
  await safeCase('cancelAndRecover', async () => {
    const out = {};
    for (const mode of ['session/cancel', '$/cancel_request']) {
      const m = {};
      const { p } = await openProc(`edgeD-${mode === 'session/cancel' ? 'sc' : 'cr'}`);
      const sid = await newSession(p);
      try {
        let promptReqId;
        const first = p.prompt(sid, 'Write an extremely detailed, multi-section, at least 1500-word essay on the history of computing. Do not use any tools.', {
          onRequestId: (id) => { promptReqId = id; },
        });
        first.catch(() => {});
        await delay(1200);
        const cancelAt = Date.now();
        if (mode === 'session/cancel') p.cancel(sid);
        else p.cancelRequest(promptReqId);
        try {
          const res = await first;
          m.cancelled = { outcome: 'resolved', cancelToResolveMs: Date.now() - cancelAt, result: res.result, text: textOf(res.updates), kinds: [...new Set(res.updates.map((u) => u.kind))] };
        } catch (e) {
          m.cancelled = { outcome: 'rejected', cancelToRejectMs: Date.now() - cancelAt, error: errShape(e) };
        }
        // Recover with a fresh prompt on the same session/process.
        try {
          const rec = await p.prompt(sid, 'Reply with just: RECOVERED', { timeoutMs: 60000 });
          m.recovery = { ok: true, ms: rec.ms, result: rec.result, text: textOf(rec.updates) };
        } catch (e) {
          m.recovery = { ok: false, error: errShape(e) };
        }
      } finally {
        m.end = await closeAndShutdown(p, sid);
      }
      out[mode] = m;
    }
    return out;
  });

  // ---------- E. hard kill mid-prompt, then resume ----------
  await safeCase('killMidPromptThenResume', async () => {
    const out = {};
    const { p: k1 } = await openProc('edgeE1');
    const sid = await newSession(k1);
    out.sessionId = sid;
    const first = k1.prompt(sid, 'Write an extremely detailed, multi-section, at least 1500-word essay on the history of computing. Do not use any tools.');
    first.catch(() => {});
    await delay(1500);
    const killAt = Date.now();
    k1.kill();
    await Promise.race([k1.exitPromise, delay(5000)]);
    out.killed = { afterStartMs: killAt - k1.t0, exit: k1.exitInfo, promptSettled: await Promise.race([first.then(() => 'resolved', () => 'rejected'), delay(300).then(() => 'pending')]) };

    const e2 = await openProc('edgeE2');
    try {
      const resumed = await e2.p.resumeSession({ sessionId: sid, cwd: workdir, mcpServers: [] });
      out.resume = { ok: true, keys: Object.keys(resumed) };
      await e2.p.setConfigOption(sid, 'model', MODEL);
      await e2.p.setMode(sid, 'build');
      const rec = await e2.p.prompt(sid, 'Reply with just: AFTER-KILL', { timeoutMs: 60000 });
      out.recoveryPrompt = { ok: true, ms: rec.ms, result: rec.result, text: textOf(rec.updates), kinds: [...new Set(rec.updates.map((u) => u.kind))] };
    } catch (e) {
      out.resume = { ok: false, error: errShape(e) };
    }
    out.end = await closeAndShutdown(e2.p, sid);
    return out;
  });

  // ---------- F. persistence inspection through CLI ----------
  await safeCase('cliPersistence', async () => {
    const out = {};
    const list = cli(['session', 'list', '--standalone', '--format', 'json']);
    out.list = { ok: list.ok, stdout: list.out.slice(0, 6000), stderr: list.err };
    const ids = [...new Set([summary.seedId, summary.persistSessionId].filter(Boolean))];
    out.exports = {};
    for (const id of ids) {
      const ex = cli(['session', 'export', '--standalone', id]);
      let parsed = null;
      try { parsed = JSON.parse(ex.out); } catch { /* keep raw */ }
      if (parsed) {
        const info = parsed.info || parsed.session || parsed;
        const keys = Object.keys(parsed);
        const msgArr = parsed.messages || parsed.entries || [];
        out.exports[id] = {
          ok: ex.ok,
          keys,
          info: info && typeof info === 'object' ? { id: info.id, title: info.title, directory: info.directory, time: info.time } : info,
          messageCount: Array.isArray(msgArr) ? msgArr.length : undefined,
          messageRoles: Array.isArray(msgArr) ? msgArr.map((m) => m.role || m.type).slice(0, 20) : undefined,
        };
      } else {
        out.exports[id] = { ok: ex.ok, raw: ex.out.slice(0, 1500), err: ex.err };
      }
    }
    return out;
  });

  writeSummary();
  console.log('RESULTS', runDir);
}

main().catch((e) => {
  console.error('FATAL', e);
  writeSummary();
  process.exitCode = 1;
});
