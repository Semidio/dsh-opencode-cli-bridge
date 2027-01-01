// Spike 05 PoC: virtual LlmAdapter yields a real DSH run_code tool-call; child agent created with delivery=caller.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
export const name = 'spike06-whitelist-poc';
function wrapProgram(program, allow) {
  const allowed = JSON.stringify(Array.isArray(allow) ? allow : []);
  return [
    ';(() => {',
    '  const __all = globalThis.tools;',
    '  const __kept = Object.create(null);',
    '  for (const __k of ' + allowed + ') {',
    '    if (__all && typeof __all[__k] === "function") __kept[__k] = __all[__k];',
    '  }',
    '  Object.defineProperty(globalThis, "tools", { configurable: true, enumerable: true, writable: true, value: Object.freeze(__kept) });',
    '})();',
    program,
  ].join('\n');
}
export const inject = ['llm', 'tools', 'agents'];

export function apply(ctx, config) {
  const outDir = config.outDir;
  fs.mkdirSync(outDir, { recursive: true });
  const save = (name, obj) => { try { fs.writeFileSync(outDir + '/' + name, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)); } catch (e) { console.error('[poc] save failed', e); } };
  const log = { pid: process.pid, version: config.version ?? null, startedAt: new Date().toISOString(), adapterCalls: [], childInfo: [], restrictions: [], errors: [] };
  save('spike06-loaded.json', { version: config.version, pid: process.pid, at: log.startedAt });
  const saveLog = () => save('spike06-report.json', log);
  let activeChildId = null;
  ctx.on('agent/created', ({ agent }) => {
    if (!activeChildId || String(agent.id) !== String(activeChildId)) return;
    try {
      const dispose = agent.ctx.tools.restrict({ allow: config.whitelist });
      log.restrictions.push({ childId: String(agent.id), at: new Date().toISOString(), ok: true, whitelist: config.whitelist });
      saveLog();
    } catch (e) { log.restrictions.push({ childId: String(agent.id), ok: false, error: String(e && e.stack || e) }); saveLog(); }
  }, { global: true });

  const adapter = {
    providerInfo(provider) { return { id: provider, name: 'Spike05 PoC Adapter' }; },
    providerRetryPolicy() { return undefined; },
    async listModels() { return [{ id: 'mock-1', name: 'Spike05 Mock' }]; },
    async resolveModel(provider, model) { return { provider, id: model, name: 'Spike05 Mock', inputModalities: ['text'], context: { contextWindow: 128000 } }; },
    async prepareCall(provider, model, signal) { return { model: await this.resolveModel(provider, model, signal), stream: (options) => this.stream(options) }; },
    async *stream(options) {
      const rec = { at: new Date().toISOString(), provider: options.provider, model: options.model, purpose: options.purpose ?? null, sessionId: options.sessionId !== undefined ? String(options.sessionId) : null, roles: (options.messages || []).map(m => m.role), toolNames: (options.tools || []).map(t => t.name) };
      log.adapterCalls.push(rec); saveLog();
      if (options.purpose !== undefined) {
        try {
          const dm = ctx.get('agentDefaultModel')?.currentSelection?.();
          let route = (dm && dm.provider && dm.provider !== 'spike-poc' && dm.model) ? dm : undefined;
          if (!route) {
            const llm = ctx.get('llm');
            for (const p of llm.listProviders()) {
              if (p.id === 'spike-poc') continue;
              const models = await llm.listModels(p.id).catch(() => []);
              if (models && models[0]) { route = { provider: p.id, model: models[0].id }; break; }
            }
          }
          if (route) {
            rec.route = route; rec.delegated = true; saveLog();
            const { provider: _p, model: _m, reasoningEffort: _r, ...rest } = options;
            const forwarded = { ...rest, provider: route.provider, model: route.model, ...(route.reasoningEffort !== undefined ? { reasoningEffort: route.reasoningEffort } : {}) };
            yield* ctx.llm.stream(forwarded);
            rec.delegatedDone = true; saveLog(); return;
          }
        } catch (e) { rec.delegateError = String(e && e.stack || e); saveLog(); }
        rec.fallback = true; saveLog();
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: 'Spike05 auxiliary unavailable' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Spike05 auxiliary unavailable' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      const sid = rec.sessionId;
      let s = state.bySession.get(sid);
      if (!s) { s = { index: 0 }; state.bySession.set(sid, s); }
      const programs = Array.isArray(config.programs) ? config.programs : [];
      const toolMsgs = (options.messages || []).filter(m => m.role === 'tool');
      if (s.index < programs.length) {
        const idx = s.index++;
        const wrapped = wrapProgram(programs[idx], config.bridgeWhitelist || ['write']);
        const args = { code: wrapped, description: 'Spike06 wrapped run_code call #' + (idx + 1) };
        const argsJson = JSON.stringify(args);
        const id = 'call_poc_' + Math.random().toString(36).slice(2, 10);
        rec.yielded = { name: 'run_code', id, argsLen: argsJson.length, programIndex: idx, codePreview: wrapped.slice(0, 400) };
        rec.toolMessagesSoFar = toolMsgs.map(m => ({ role: m.role, contentTypes: (m.content || []).map(c => c.type), raw: JSON.stringify(m.content || []).slice(0, 8000) }));
        saveLog();
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index: 0, id, name: 'run_code', argumentsDelta: argsJson };
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'run_code', arguments: argsJson } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      rec.toolMessages = toolMsgs.map(m => ({ role: m.role, contentTypes: (m.content || []).map(c => c.type), raw: JSON.stringify(m.content || []).slice(0, 12000) }));
      s.index = 0; saveLog();
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: 'SPIKE06-DONE' };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'SPIKE06-DONE' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const state = { bySession: new Map() };
  ctx.llm.registerAdapter(['spike-poc'], adapter);
  try { ctx.effect(() => () => { saveLog(); }); } catch {}

  const tool = {
    name: 'spike_whitelist_poc',
    description: 'Spike06: run a child DSH agent on the virtual spike-poc model that yields wrapped run_code tool-calls to test whitelist boundary.',
    parameters: { type: 'object', properties: { note: { type: 'string' } }, additionalProperties: true },
    output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' }, report: { type: 'string' } }, required: ['ok', 'report'] }, render(args, value) { return [{ type: 'text', text: String((value && value.report) || '') }]; } },
    async execute(args, exec) {
      const childId = 'poc-' + randomUUID();
      activeChildId = childId;
      const summary = { childId, stages: [] };
      const stage = (name, value) => { try { summary.stages.push({ name, value: JSON.parse(JSON.stringify(value)) }); } catch { summary.stages.push({ name, value: String(value) }); } saveLog(); };
      try {
        const subagents = ctx.get('subagents');
        const parent = exec.agent;
        if (!subagents) throw new Error('subagents service unavailable');
        if (!parent) throw new Error('no exec.agent');
        const whitelist = config.whitelist || ['write', 'pwsh'];
        stage('parent', { id: String(parent.id), preset: ctx.get('agentPresets')?.presetForSession?.(parent.session) ?? null, permission: ctx.get('permissionPresets')?.current?.(parent.session) ?? null, approval: ctx.get('approval')?.overrideOf?.(parent.session) ?? null });
        const started = await subagents.startActivation({ provider: 'spawn', childId, label: 'Spike06 whitelist PoC', prompt: [{ type: 'text', text: 'Please complete the Spike06 whitelist task.' }], parent, agentOptions: { provider: 'spike-poc', model: 'mock-1' }, signal: exec.signal, delivery: 'caller' });
        stage('activation', { name: started.name, childId: String(started.childId ?? childId), messageId: started.messageId !== undefined ? String(started.messageId) : null });
        const child = ctx.get('agents')?.get(started.childId ?? childId);
        if (child) {
          activeChildId = String(child.id);
          try { const d = child.ctx.tools.restrict({ allow: whitelist }); stage('restrictAfterStart', { ok: true }); } catch (e) { stage('restrictAfterStart', { ok: false, error: String(e && e.stack || e) }); }
          stage('child', { id: String(child.id), preset: ctx.get('agentPresets')?.presetForSession?.(child.session) ?? null, permission: ctx.get('permissionPresets')?.current?.(child.session) ?? null, approval: ctx.get('approval')?.overrideOf?.(child.session) ?? null, sandbox: (() => { try { return ctx.get('sandboxPolicy')?.resolve?.({ session: child.session }) ?? null; } catch (e) { return String(e); } })() });
        }
        const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('poc timeout waiting for child result')), 90000));
        const result = await Promise.race([started.result, timeout]);
        stage('result', { status: result && result.status, stopReason: result && result.stopReason, keys: result ? Object.keys(result) : null, finalText: result && typeof result.finalText === 'string' ? result.finalText.slice(0, 500) : null, raw: result ? JSON.stringify(result).slice(0, 2000) : null });
        await Promise.resolve(started.dispose && started.dispose()).catch(() => undefined);
      } catch (e) { log.errors.push(String(e && e.stack || e)); stage('error', String(e && e.stack || e)); }
      finally { activeChildId = null; }
      const rec = log.adapterCalls.slice();
      stage('adapterCallSummary', rec.map(c => ({ purpose: c.purpose, sessionId: c.sessionId, toolNames: c.toolNames, yielded: c.yielded, route: c.route, delegated: c.delegated, fallback: c.fallback, toolMessages: c.toolMessages })));
      stage('restrictions', log.restrictions);
      stage('errors', log.errors);
      saveLog();
      return { ok: log.errors.length === 0, report: JSON.stringify({ reportPath: outDir + '/spike06-report.json', childId, stages: summary.stages, adapterCalls: rec.length, restrictions: log.restrictions, errors: log.errors }) };
    },
  };
  const disposeTool = ctx.tools.register(tool);
  try { ctx.effect(() => () => { try { disposeTool(); } catch {} }); } catch {}
}
