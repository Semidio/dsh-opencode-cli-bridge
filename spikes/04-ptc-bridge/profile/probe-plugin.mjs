// Spike 04 probe plugin: fake LLM adapter that captures the DSH request and calls run_code.
import fs from 'node:fs';
export const name = 'spike04-probe';
export const inject = ['llm'];

function writeResult(file, obj) {
  try { fs.mkdirSync(file.replace(/[\\/][^\\/]+$/, ''), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj, null, 2)); } catch (e) { console.error('[probe] writeResult failed', e); }
}

export function apply(ctx, config) {
  const outDir = config.outDir;
  const state = { calls: 0, records: [], events: [] };
  ctx.on('session/event', (session, event) => {
    try {
      if (['tool/ptc-dispatch-start', 'tool/ptc-dispatch', 'tool/call', 'tool/result', 'approval/requested', 'approval/resolved', 'turn/end', 'turn/start', 'step/end', 'agent/error'].includes(event.type)) {
        state.events.push({ seq: event.seq, type: event.type });
      }
    } catch {}
  });
  const adapter = {
    providerInfo(provider) { return { id: provider, name: 'Spike04 Mock' }; },
    providerRetryPolicy() { return undefined; },
    async listModels() { return [{ id: 'mock-1', name: 'Mock 1' }]; },
    async resolveModel(provider, model) { return { provider, id: model, name: model }; },
    async prepareCall(provider, model, signal) { return { model: await this.resolveModel(provider, model, signal), stream: (options) => this.stream(options) }; },
    async *stream(options) {
      state.calls += 1;
      const call = state.calls;
      const msgs = Array.isArray(options.messages) ? options.messages : [];
      const systemMsgs = msgs.filter(m => m.role === 'system');
      const systemText = options.system ?? systemMsgs.map(m => (m.content || []).filter(c => c.type === 'text').map(c => c.text).join('')).join('\n');
      const toolResultCount = msgs.reduce((n, m) => n + (Array.isArray(m.content) ? m.content.filter(c => c.type === 'tool-result').length : 0), 0);
      const record = {
        call, purpose: options.purpose, provider: options.provider, model: options.model, sessionId: options.sessionId,
        roleList: msgs.map(m => m.role),
        systemTextLength: systemText.length,
        toolNames: (options.tools || []).map(t => t.name),
        tools: (options.tools || []).map(t => ({ name: t.name, descriptionLength: (t.description || '').length, parametersKeys: Object.keys(t.parameters || {}) })),
        messageCount: msgs.length,
        lastRoles: msgs.slice(-4).map(m => ({ role: m.role, contentType: (m.content || []).map(c => c.type) })),
      };
      state.records.push(record);
      writeResult(outDir + '/probe-state.json', { records: state.records, events: state.events, systemTextLength: systemText.length });
      try { fs.writeFileSync(outDir + '/system-' + call + '.txt', systemText); fs.writeFileSync(outDir + '/tools-' + call + '.json', JSON.stringify(options.tools || [], null, 2)); } catch {}
      // Auxiliary calls (title generation etc.) get a trivial answer.
      if (options.purpose !== undefined) {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: 'Probe title' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Probe title' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      if (toolResultCount === 0) {
        const id = 'call_probe_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        const args = JSON.stringify({ code: 'return { sum: 1 + 1, toolKeys: Object.keys(tools) };', description: 'Probe run_code runtime' });
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index: 0, id, name: 'run_code', argumentsDelta: args };
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'run_code', arguments: args } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      } else {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: 'PROBE-COMPLETE' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'PROBE-COMPLETE' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    },
  };
  ctx.llm.registerAdapter(['mock'], adapter);
  state.events.push({ note: 'adapter-registered' });
}
