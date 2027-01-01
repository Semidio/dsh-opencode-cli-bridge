// Spike 04 real-desktop probe plugin (loaded into the running DSH desktop profile via HMR).
import fs from 'node:fs';
export const name = 'spike04-desktop-probe';
export const inject = ['tools', 'agents', 'ptcRuntime', 'systemPrompt'];

export function apply(ctx, config) {
  const outDir = config.outDir;
  fs.mkdirSync(outDir, { recursive: true });
  const save = (name, obj) => { try { fs.writeFileSync(outDir + '/' + name, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)); } catch (e) { console.error('[spike-desktop] save failed', name, e); } };
  save('plugin-loaded.json', { pid: process.pid, version: config.version ?? null, at: new Date().toISOString(), execPath: process.execPath, argv: process.argv, dshHome: process.env.DSH_HOME ?? null, dshProfile: process.env.DSH_PROFILE ?? null });
  let stage = 'loaded';
  const mark = (s) => { stage = s; try { fs.writeFileSync(outDir + '/apply-stage.txt', JSON.stringify({ stage: s, version: config.version ?? null, at: new Date().toISOString() })); } catch {} };
  try {
  const state = { forceAsk: false, pipeline: [], approvals: [], events: [], targetSessionId: null };
  ctx.on('session/event', (session, event) => {
    try {
      if (!state.targetSessionId || session?.id !== state.targetSessionId) return;
      if (['approval/asked', 'approval/decided', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch', 'tool/call', 'tool/result', 'turn/start', 'turn/end', 'agent/error'].includes(event.type)) {
        state.events.push({ seq: event.seq, type: event.type, data: event.type === 'approval/asked' ? { toolName: event.data?.toolName, reason: event.data?.reason } : event.type === 'approval/decided' ? { outcome: event.data?.outcome } : undefined });
      }
    } catch {}
  });
  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next();
    if (state.forceAsk && exec.agent !== undefined && exec.name === 'pwsh' && decision.kind === 'allow') {
      try { state.pipeline.push({ hook: 'force-ask', name: exec.name, callId: String(exec.callId), agentId: exec.agent.id }); } catch {}
      return { kind: 'ask', reason: 'Spike04 real desktop approval probe for pwsh' };
    }
    return decision;
  });
  ctx.on('tools/result', (exec, result) => {
    try { if (state.targetSessionId && exec.agent?.id === state.targetSessionId) state.pipeline.push({ hook: 'tools/result', name: exec.name, isError: result.isError === true, callId: String(exec.callId), agentId: exec.agent?.id ?? null }); } catch {}
    return undefined;
  });
  ctx.on('approval/request', async (req, next) => {
    try { state.approvals.push({ toolName: req.toolName, callId: String(req.callId ?? ''), reason: req.reason ?? null, agentId: req.agent?.id ?? null }); } catch {}
    return next();
  });

    mark('tool-def');
  const tool = {
    name: 'spike_desktop_probe',
    description: 'Spike 04 real-desktop probe: verifies host PTC runtime, whitelisted PtcToolRegistry and DSH pipeline inside the running desktop host.',
    parameters: { type: 'object', properties: { mode: { type: 'string', description: 'core, approval, or switch' }, target: { type: 'string', description: 'preset target for switch mode' } }, required: ['mode'] },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' }, report: { type: 'string' } }, required: ['ok', 'report'] },
      render(args, value) { return [{ type: 'text', text: String((value && value.report) || '') }]; },
    },
    async execute(args, exec) {
      const mode = args && args.mode ? args.mode : 'core';
      const report = { mode, pid: process.pid, version: config.version ?? null, steps: [], results: [], errors: [], pipeline: [], approvals: [], events: [], startedAt: new Date().toISOString() };
      const step = (n, v) => { try { report.steps.push({ name: n, value: JSON.parse(JSON.stringify(v)) }); } catch { report.steps.push({ name: n, value: String(v) }); } save('desktop-report.json', report); };
      let ok = false;
      try {
        const agent = exec.agent;
        state.targetSessionId = agent?.session?.id ?? null;
        try { report.pipeline = state.pipeline.slice(); report.approvals = state.approvals.slice(); report.events = state.events.slice(); } catch {}
        step('exec', { callId: String(exec.callId), rootCallId: String(exec.rootCallId), agentId: agent?.id ?? null, hasToolStep: exec.toolStep !== undefined, hasParent: exec.parent !== undefined, sessionKeys: agent?.session?.header ? Object.keys(agent.session.header) : null });
        if (!agent) { report.errors.push('no exec.agent'); save('desktop-report.json', report); return { ok: false, report: JSON.stringify({ reportPath: outDir + '/desktop-report.json', error: 'no exec.agent' }) }; }
        step('agentLookup', { sameByGet: ctx.agents.get(agent.id) === agent, status: agent.status, options: agent.options ? { provider: agent.options.provider, model: agent.options.model } : null });
        try { const pp = ctx.get('permissionPresets'); step('permission', { current: typeof pp?.current === 'function' ? pp.current(agent.session) : null }); } catch (e) { step('permissionError', String(e)); }
        try { const ap = ctx.get('agentPresets'); let presetForSession = null; try { presetForSession = typeof ap?.presetForSession === 'function' ? ap.presetForSession(agent.session) : null; } catch (e) { presetForSession = 'err:' + String(e); } let composed = null; try { composed = typeof ap?.composed === 'function' ? ap.composed(agent) : null; } catch {} step('agentPresets', { has: !!ap, presetForSession, composed, keys: ap ? Object.keys(ap).slice(0, 20) : null }); } catch (e) { step('agentPresetsError', String(e)); }
        try { const approval = ctx.get('approval'); step('approvalService', { has: !!approval, override: typeof approval?.overrideOf === 'function' ? (approval.overrideOf(agent.session) ?? null) : null }); } catch (e) { step('approvalServiceError', String(e)); }
        try { const sp = ctx.get('sandboxPolicy'); let resolved = null; try { resolved = typeof sp?.resolve === 'function' ? sp.resolve({ session: agent.session }) : null; } catch (e) { resolved = 'err:' + String(e); } step('sandboxPolicy', { defaultMode: sp?.defaultMode ?? null, resolved }); } catch (e) { step('sandboxPolicyError', String(e)); }
        const runtime = ctx.ptcRuntime;
        step('ptcRuntime', { language: runtime.language, isolation: runtime.isolation, programFormat: runtime.programFormat, retainsState: runtime.retainsState, timeout: runtime.timeout, sandboxMode: runtime.sandboxMode });
        try {
          const assembly = await ctx.systemPrompt.assemble({ agent, session: agent.session, scope: agent });
          save('desktop-system-sections.json', assembly.sections);
          step('systemSections', { count: assembly.sections.length, names: assembly.sections.map(s => s.name), nonEmpty: assembly.sections.filter(s => s.text && s.text.trim()).map(s => s.name), tools: (assembly.tools || []).map(t => t.name), nonToolPreview: assembly.sections.filter(s => !/^(tools?:|mcp-resource-servers$)/.test(s.name) && s.text && s.text.trim()).map(s => ({ name: s.name, sample: s.text.slice(0, 200) })) });
        } catch (e) { step('systemSectionsError', String(e && e.stack || e)); }
        const toolsSvc = ctx.tools;
        step('visibleTools', toolsSvc.getAll(agent).map(t => t.name));
        const regs = {}; for (const n of ['write', 'pwsh', 'read', 'edit', 'apply_patch', 'bash']) regs[n] = !!toolsSvc.getRegistration(n, agent);
        step('registrations', regs);
        const mod = await import(config.registryLib);
        const RegistryCtor = mod.PtcToolRegistry ?? mod.default;
        const registry = new RegistryCtor(ctx, { name: 'dsh_run_code', config: { maxSubCallsPerMinute: 100, maxParallelSubCalls: 2 } });
        const whitelist = Array.isArray(config.whitelist) ? config.whitelist : ['write', 'pwsh'];
        const disposers = [];
        for (const n of whitelist) { const def = toolsSvc.getRegistration(n, agent); if (!def) { step('missingTool:' + n, true); continue; } disposers.push(registry.register(def)); }
        step('registryBindings', registry.bindings(agent, undefined).map(t => t.name));
        const entry = registry.get('dsh_run_code');
        step('entry', entry ? { name: entry.name, descriptionLength: entry.description.length } : null);
        try { const sdk = registry.renderSdk({ agent }); save('desktop-sdk.txt', sdk); step('sdkInfo', { length: sdk.length, declares: sdk.split('\n').filter(l => /^tools\./.test(l)).map(l => l.split(':')[0]) }); } catch (e) { step('sdkError', String(e && e.stack || e)); }
        if (!entry) { report.errors.push('no entry'); save('desktop-report.json', report); return { ok: false, report: JSON.stringify({ reportPath: outDir + '/desktop-report.json', error: 'no entry' }) }; }
        const runProgram = async (label, code, extra, abortAfterMs, forceAsk) => {
          const controller = new AbortController();
          if (abortAfterMs) setTimeout(() => controller.abort(new Error('probe-cancel')), abortAfterMs);
          // Unique per execution: a repeated synthetic rootCallId in the same real session would reuse
          // `${callId}:ptc:n` subCallIds, which DSH's cold-read validation rejects (SessionFormatError).
          const callId = 'call_desktop_' + label + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
          const token = Symbol(callId);
          const pArgs = { code, description: 'Real desktop probe ' + label, ...(extra || {}) };
          const pExec = { callId, rootCallId: callId, name: 'dsh_run_code', arguments: pArgs, agent, token, signal: controller.signal, parent: { token: Symbol('probe-outer'), host: undefined }, deferContext() {}, concludeTurn() {} };
          state.forceAsk = forceAsk === true;
          let out;
          try { const value = await entry.execute(pArgs, pExec); out = { label, ok: true, value }; step('run:' + label, out); }
          catch (e) { out = { label, ok: false, error: String(e && e.message || e) }; step('run:' + label, out); }
          finally { state.forceAsk = false; }
          report.results.push(out);
          await new Promise(r => setTimeout(r, 100));
          report.pipeline = state.pipeline.slice(); report.approvals = state.approvals.slice(); report.events = state.events.slice();
          save('desktop-report.json', report);
          return out;
        };
        const wlPath = (config.writeTarget || (outDir + '/written-by-desktop.txt')).replace(/\\/g, '/');
        if (mode === 'switch') {
          const pp = ctx.get('permissionPresets');
          const target = args && args.target ? args.target : 'workspace-write';
          const delayMs = 1500;
          setTimeout(() => { try { pp.set(agent.session, target); save('preset-switch.json', { target, ok: true, current: pp.current(agent.session), at: new Date().toISOString() }); } catch (e) { save('preset-switch.json', { target, ok: false, error: String(e && e.stack || e) }); } }, delayMs);
          step('switchScheduled', { target, delayMs });
        } else if (mode === 'core') {
          await runProgram('1', "const w = await tools.write({ file_path: '" + wlPath + "', content: 'written-by-real-desktop' }); const s = await tools.pwsh({ description: 'real desktop echo', command: \"Write-Output 'desktop-ok'\" }); inspect('REAL_WRITE', w); inspect('REAL_PWSH', s); inspect('REAL_TOOL_KEYS', Object.keys(tools)); ({ keys: Object.keys(tools) });");
          await runProgram('2', "const r = await tools.read({ file_path: 'C:/Windows/win.ini' }); inspect('READ_RESULT', r); ({ readOk: true });");
          await runProgram('3', "({ keys: Object.keys(tools) });");
          await runProgram('4', "throw new Error('desktop-probe-boom');");
          await runProgram('5', "const start = Date.now(); while (Date.now() - start < 5000) {} ; 'finished-too-late';", { timeoutMs: 800 });
        } else if (mode === 'approval') {
          await runProgram('a1', "const r = await tools.pwsh({ description: 'real approval probe', command: \"Write-Output 'desktop-approved'\" }); inspect('APPROVAL_RESULT', r);", {}, 50000, true);
        }
        for (const d of disposers) { try { d(); } catch {} }
        report.pipeline = state.pipeline.slice(); report.approvals = state.approvals.slice(); report.events = state.events.slice();
        ok = true;
      } catch (e) { report.errors.push(String(e && e.stack || e)); step('fatal', String(e && e.stack || e)); }
      save('desktop-report.json', report);
      return { ok, report: JSON.stringify({ reportPath: outDir + '/desktop-report.json', mode, results: report.results.map(r => ({ label: r.label, ok: r.ok, error: r.error })), errors: report.errors, approvals: report.approvals.slice(-3), pipelineCount: report.pipeline.length, events: report.events.slice(-8) }) };
    },
  };
    mark('registering');
  const disposeTool = ctx.tools.register(tool);
    mark('registered');
  save('plugin-ready.json', { at: new Date().toISOString(), toolName: tool.name, version: config.version ?? null });
  } catch (e) { save('plugin-error.txt', String(e && e.stack || e)); mark('caught'); }
  try { ctx.effect(() => () => { try { disposeTool(); } catch {} }); } catch (e) { console.error('[spike-desktop] effect register failed', e); save('plugin-effect-error.txt', String(e && e.stack || e)); }
}
