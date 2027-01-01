// Spike 07 probe: start a real local DSH child agent on the v2 bridge provider (opencode-bridge-next).
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
export const name = 'spike07-e2e-probe';
export const inject = ['tools', 'agents'];
export function apply(ctx, config) {
  const outDir = config.outDir;
  fs.mkdirSync(outDir, { recursive: true });
  const save = (file, obj) => { try { fs.writeFileSync(outDir + '/' + file, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)); } catch (e) { console.error('[spike07] save failed', e); } };
  save('probe-loaded.json', { pid: process.pid, at: new Date().toISOString(), version: config.version ?? null });
  let activeChildId = null;
  let pendingChildPreset = null;
  let childPresetState = null;
  try { ctx.on('agent/created', ({ agent }) => {
    if (!activeChildId || !pendingChildPreset || String(agent.id) !== String(activeChildId)) return;
    try { const pp = ctx.get('permissionPresets'); const before = pp.current(agent.session); pp.set(agent.session, pendingChildPreset); childPresetState = { ok: true, before, after: pp.current(agent.session), approval: ctx.get('approval')?.overrideOf?.(agent.session) ?? null }; } catch (e) { childPresetState = { ok: false, error: String(e && e.stack || e) }; }
    save('child-preset-switch.json', childPresetState);
  }, { global: true }); } catch (e) { save('child-preset-hook-error.json', { error: String(e && e.stack || e) }); }
  const tool = {
    name: 'spike_e2e_probe',
    description: 'Spike07 E2E probe: start a DSH child agent on the opencode-bridge-next provider and return its result.',
    parameters: { type: 'object', properties: { note: { type: 'string' } }, additionalProperties: true },
    output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' }, report: { type: 'string' } }, required: ['ok', 'report'] }, render(args, value) { return [{ type: 'text', text: String((value && value.report) || '') }]; } },
    async execute(args, exec) {
      const childId = 'e2e-' + randomUUID();
      const summary = { childId, stages: [], errors: [] };
      const stage = (name2, value) => { try { summary.stages.push({ name: name2, value: JSON.parse(JSON.stringify(value)) }); } catch { summary.stages.push({ name: name2, value: String(value) }); } save('e2e-report.json', summary); };
      try {
        const subagents = ctx.get('subagents');
        const parent = exec.agent;
        if (!subagents) throw new Error('subagents unavailable');
        if (!parent) throw new Error('no exec.agent');
        const providerId = config.providerId || 'opencode-bridge-next';
        const model = (args && typeof args.model === 'string' && args.model) || config.model || 'opencode/deepseek-v4.1-flash-free';
        stage('args', args);
        stage('parent', { id: String(parent.id), preset: ctx.get('agentPresets')?.presetForSession?.(parent.session) ?? null, permission: ctx.get('permissionPresets')?.current?.(parent.session) ?? null });
        stage('llmProviders', (ctx.get('llm')?.listProviders?.() ?? []).map((p) => p.id));
        stage('modelRequested', { providerId, model });
        let parentPresetPrevious = null;
        if (args && typeof args.parentPreset === 'string' && args.parentPreset) { try { const pp = ctx.get('permissionPresets'); parentPresetPrevious = pp.current(parent.session); pp.set(parent.session, args.parentPreset); stage('parentPresetBeforeStart', { previous: parentPresetPrevious, current: pp.current(parent.session) }); } catch (e) { stage('parentPresetError', String(e && e.stack || e)); } }
        activeChildId = childId;
        pendingChildPreset = (args && typeof args.childPreset === 'string' && args.childPreset) ? args.childPreset : null;
        const started = await subagents.startActivation({ provider: 'spawn', childId, label: 'Spike07 E2E child', prompt: [{ type: 'text', text: config.prompt || 'Please complete the Spike07 E2E task.' }], parent, agentOptions: { provider: providerId, model }, signal: exec.signal, delivery: 'caller' });
        if (parentPresetPrevious !== null && parentPresetPrevious !== undefined) { try { const pp = ctx.get('permissionPresets'); pp.set(parent.session, parentPresetPrevious); stage('parentPresetRestored', { current: pp.current(parent.session) }); } catch (e) { stage('parentPresetRestoreError', String(e && e.stack || e)); } }
        stage('activation', { name: started.name, childId: String(started.childId ?? childId) });
        const child = ctx.get('agents')?.get(started.childId ?? childId);
        if (args && args.childPreset) { await new Promise((r) => setTimeout(r, 1200)); stage('childPresetSwitch', childPresetState || 'pending'); }
        if (child) stage('child', { id: String(child.id), preset: ctx.get('agentPresets')?.presetForSession?.(child.session) ?? null, permission: ctx.get('permissionPresets')?.current?.(child.session) ?? null, approval: ctx.get('approval')?.overrideOf?.(child.session) ?? null });
        if (child && args && typeof args.preset === 'string' && args.preset) { try { const pp = ctx.get('permissionPresets'); pp.set(child.session, args.preset); stage('presetSwitch', { target: args.preset, current: pp.current(child.session), approval: ctx.get('approval')?.overrideOf?.(child.session) ?? null }); } catch (e) { stage('presetSwitchError', String(e && e.stack || e)); } }
        const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('probe timeout waiting for child result')), 100000));
        const result = await Promise.race([started.result, timeout]);
        stage('result', { keys: result ? Object.keys(result) : null, stopReason: result?.stopReason, raw: result ? JSON.stringify(result).slice(0, 6000) : null });
        await Promise.resolve(started.dispose && started.dispose()).catch(() => undefined);
      } catch (e) { summary.errors.push(String(e && e.stack || e)); stage('error', String(e && e.stack || e)); }
      save('e2e-report.json', summary);
      return { ok: summary.errors.length === 0, report: JSON.stringify({ reportPath: outDir + '/e2e-report.json', childId, stages: summary.stages, errors: summary.errors }) };
    },
  };
  const disposeTool = ctx.tools.register(tool);
  try { ctx.effect(() => () => { try { disposeTool(); } catch {} }); } catch {}
}
