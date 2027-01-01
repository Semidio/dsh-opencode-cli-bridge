// Spike 04 bridge simulation: plugin-owned PtcToolRegistry + whitelist bindings, executed inside the model stream.
import fs from 'node:fs';
import { PtcToolRegistry } from "file:///D:/SYSTEM/Temp/opencode/dsh041-full/node_modules/.pnpm/@deepseek-ai+dsh-tool-regis_230b2610f93b513fc5ba468e01244bd4/node_modules/@deepseek-ai/dsh-tool-registry-ptc/lib/index.js";
export const name = 'spike04-bridge-sim';
export const inject = ['llm', 'tools', 'agents', 'ptcRuntime', 'systemPrompt'];

const sleep = ms => new Promise(r => setTimeout(r, ms));

export function apply(ctx, config) {
  const outDir = config.outDir;
  const report = { steps: [], errors: [], pipelineEvents: [], approvals: [], sessionEvents: [] };
  const save = () => { try { fs.mkdirSync(outDir, { recursive: true }); fs.writeFileSync(outDir + '/bridge-report.json', JSON.stringify(report, null, 2)); } catch (e) { console.error('[bridge-sim] save failed', e); } };
  const step = (name, value) => { try { report.steps.push({ name, value: JSON.parse(JSON.stringify(value)) }); } catch { report.steps.push({ name, value: String(value) }); } save(); };
  ctx.on('session/event', (session, event) => { try { report.sessionEvents.push({ seq: event.seq, type: event.type }); } catch {} });
  ctx.on('tools/pre-execute', async (exec, next) => {
    try { report.pipelineEvents.push({ hook: 'pre-execute', name: exec.name, agentId: exec.agent?.id ?? null, callId: String(exec.callId) }); save(); } catch {}
    const decision = await next();
    const force = Array.isArray(config.forceAskFor) ? config.forceAskFor : [];
    if (decision.kind === 'allow' && exec.agent !== undefined && force.includes(exec.name)) return { kind: 'ask', reason: 'Spike04 simulated approval for ' + exec.name };
    return decision;
  });
  ctx.on('tools/result', (exec, result) => { try { report.pipelineEvents.push({ hook: 'tools/result', name: exec.name, isError: result.isError === true, agentId: exec.agent?.id ?? null }); save(); } catch {} return undefined; });
  ctx.on('approval/request', async (req, next) => {
    const plan = Array.isArray(config.approvalPlan) ? config.approvalPlan : ['allowed-once'];
    const outcome = plan[Math.min(report.approvals.length, plan.length - 1)];
    try { report.approvals.push({ toolName: req.toolName, callId: String(req.callId ?? ''), reason: req.reason ?? null, displayReason: req.displayReason ?? null, answer: outcome }); save(); } catch {}
    return outcome;
  });

  const adapter = {
    providerInfo(provider) { return { id: provider, name: 'Spike04 Bridge Sim Mock' }; },
    providerRetryPolicy() { return undefined; },
    async listModels() { return [{ id: 'mock-1', name: 'Mock 1' }]; },
    async resolveModel(provider, model) { return { provider, id: model, name: model }; },
    async prepareCall(provider, model, signal) { return { model: await this.resolveModel(provider, model, signal), stream: (options) => this.stream(options) }; },
    async *stream(options) {
      if (options.purpose !== undefined) {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: 'Probe title' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Probe title' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      if (!report.done) {
        report.done = true;
        try { await bridgeSim(ctx, config, report, step, save, options.sessionId); } catch (e) { report.errors.push(String(e && e.stack || e)); step('fatal', String(e && e.stack || e)); }
      }
      const text = report.errorCount === 0 ? 'BRIDGE-SIM-DONE' : 'BRIDGE-SIM-DONE-WITH-ERRORS';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  ctx.llm.registerAdapter(['mock'], adapter);
}

async function bridgeSim(ctx, config, report, step, save, optionSessionId) {
  const outDir = config.outDir;
  const agents = ctx.get('agents');
  const sessionId = optionSessionId;
  let agent = sessionId ? agents?.get(sessionId) : undefined;
  if (!agent) { const live = agents?.list?.() ?? []; agent = live[0]; }
  step('agent', agent ? { id: agent.id, status: agent.status, hasSession: !!agent.session } : null);
  if (!agent) return;
  const runtime = ctx.get('ptcRuntime');
  step('ptcRuntime', runtime ? { language: runtime.language, isolation: runtime.isolation, programFormat: runtime.programFormat, retainsState: runtime.retainsState, timeout: runtime.timeout, sandboxMode: runtime.sandboxMode } : null);
  const toolsSvc = ctx.tools;
  step('visibleTools', toolsSvc.getAll(agent).map(t => t.name));
  step('registrations', { write: !!toolsSvc.getRegistration('write', agent), pwsh: !!toolsSvc.getRegistration('pwsh', agent), read: !!toolsSvc.getRegistration('read', agent), edit: !!toolsSvc.getRegistration('edit', agent) });
  const whitelist = Array.isArray(config.whitelist) ? config.whitelist : ['write', 'pwsh'];
  let RegistryCtor;
  try { const mod = await import("file:///D:/SYSTEM/Temp/opencode/dsh041-full/node_modules/.pnpm/@deepseek-ai+dsh-tool-regis_230b2610f93b513fc5ba468e01244bd4/node_modules/@deepseek-ai/dsh-tool-registry-ptc/lib/index.js"); RegistryCtor = mod.PtcToolRegistry ?? mod.default; } catch (e) { report.errors.push('import registry: ' + String(e && e.stack || e)); step('importError', String(e && e.stack || e)); return; }
  const registry = new RegistryCtor(ctx, { name: 'dsh_run_code', config: { maxSubCallsPerMinute: 100, maxParallelSubCalls: 2 } });
  const disposers = [];
  for (const name of whitelist) { const def = toolsSvc.getRegistration(name, agent); if (!def) { step('missingTool:' + name, true); continue; } disposers.push(registry.register(def)); }
  step('registryBindings', registry.bindings(agent, undefined).map(t => t.name));
  try { const sdk = registry.renderSdk({ agent }); fs.writeFileSync(outDir + '/sdk.txt', sdk); step('sdkInfo', { length: sdk.length, head: sdk.slice(0, 400) }); } catch (e) { step('sdkError', String(e && e.stack || e)); }
  try { const sp = ctx.get('systemPrompt'); const assembly = await sp.assemble({ agent, session: agent.session, scope: agent }); step('systemSections', { count: assembly.sections.length, sections: assembly.sections.map(s => ({ name: s.name, order: s.order, len: (s.text || '').length, complete: s.complete === true, sample: (s.text || '').slice(0, 90) })), tools: (assembly.tools || []).map(t => t.name) }); fs.writeFileSync(outDir + '/system-sections.json', JSON.stringify(assembly.sections, null, 2)); } catch (e) { step('systemSectionsError', String(e && e.stack || e)); }
  const entry = registry.get('dsh_run_code');
  if (!entry) { report.errors.push('no entry'); save(); return; }
  const runProgram = async (label, code, extra, abortAfterMs) => {
    const controller = new AbortController();
    if (abortAfterMs) setTimeout(() => controller.abort(new Error('probe-cancel')), abortAfterMs);
    const callId = 'call_bridge_' + label + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const token = Symbol(callId);
    const args = { code, description: 'Bridge sim ' + label, ...(extra || {}) };
    const exec = { callId, rootCallId: callId, name: 'dsh_run_code', arguments: args, agent, token, signal: controller.signal, deferContext() {}, concludeTurn() {} };
    let out;
    try { const value = await entry.execute(args, exec); out = { label, ok: true, value }; step('run:' + label, out); }
    catch (e) { out = { label, ok: false, error: String(e && e.message || e) }; step('run:' + label, { ...out, stack: String(e && e.stack || e).slice(0, 1200) }); }
    report.results = report.results || []; report.results.push(out); report.errorCount = report.results.filter(r => !r.ok).length; save();
    await sleep(100);
    return out;
  };
  const wl = (config.writeTarget || '').replace(/\\/g, '/');
  await runProgram('1', "const w = await tools.write({ file_path: '" + wl + "', content: 'written-by-bridge-registry' }); const s = await tools.pwsh({ description: 'bridge echo', command: \"Write-Output 'bridge-ok'\" }); inspect('BRIDGE_WRITE', w); inspect('BRIDGE_PWSH', s); inspect('BRIDGE_TOOL_KEYS', Object.keys(tools)); ({ keys: Object.keys(tools) });");
  await runProgram('2', "const r = await tools.read({ file_path: 'C:/Windows/win.ini' }); inspect('READ_RESULT', r); ({ readOk: true });");
  await runProgram('3', "({ keys: Object.keys(tools) });");
  await runProgram('4', "throw new Error('probe-boom');");
  await runProgram('5', "const start = Date.now(); while (Date.now() - start < 5000) {} ; 'finished-too-late';", { timeoutMs: 800 });
  await runProgram('6', "const a = await tools.pwsh({ description: 'approval allowed', command: \"Write-Output 'approved-1'\" }); inspect('APPROVED', a); const b = await tools.pwsh({ description: 'approval rejected', command: \"Write-Output 'should-not-run'\" }); inspect('AFTER_REJECT', b); ({ ok: true });");
  await runProgram('7', "try { await tools.read({ file_path: 'C:/Windows/win.ini' }); 'read-ok'; } catch (e) { 'caught:' + e.message; }", { });
  await runProgram('8', "const start = Date.now(); while (Date.now() - start < 5000) {} ; inspect('SHOULD_NOT_FINISH');", { }, 800);
  await runProgram('9', "const r = await tools.pwsh({ description: 'cancel me', command: 'Start-Sleep -Seconds 10' }); inspect('SHOULD_NOT_FINISH', r);", { }, 800);
  await sleep(300);
  report.sessionEventSummary = {};
  for (const e of report.sessionEvents) report.sessionEventSummary[e.type] = (report.sessionEventSummary[e.type] || 0) + 1;
  for (const d of disposers) { try { d(); } catch (e) { report.errors.push('dispose: ' + String(e)); } }
  save();
}
