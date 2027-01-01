// Spike 04 probe plugin: fake LLM adapter that captures the DSH request and calls run_code.
import fs from 'node:fs';
import crypto from 'node:crypto';
export const name = 'spike04-probe';
export const inject = ['llm'];

function writeResult(file, obj) {
  try { fs.mkdirSync(file.replace(/[\\/][^\\/]+$/, ''), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj, null, 2)); } catch (e) { console.error('[probe] writeResult failed', e); }
}

export function apply(ctx, config) {
  const outDir = config.outDir;
  const state = { calls: 0, records: [], events: [], currentTurnCalls: 0 };
  ctx.on('session/event', (session, event) => {
    try {
      if (['tool/ptc-dispatch-start', 'tool/ptc-dispatch', 'tool/call', 'tool/result', 'approval/requested', 'approval/resolved', 'turn/end', 'turn/start', 'step/end', 'agent/error'].includes(event.type)) {
        state.events.push({ seq: event.seq, type: event.type, data: event.type === 'tool/result' ? { isError: event.data?.message?.isError } : undefined });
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
      const hasAssistant = msgs.some(m => m.role === 'assistant');
      const toolMsgs = msgs.filter(m => m.role === 'tool');
      const lastToolText = toolMsgs.length ? (toolMsgs[toolMsgs.length - 1].content || []).map(c => c.text || '').join('').slice(0, 4000) : undefined;
      const record = {
        call, purpose: options.purpose, provider: options.provider, model: options.model, sessionId: options.sessionId,
        roleList: msgs.map(m => m.role),
        systemTextLength: systemText.length,
        toolNames: (options.tools || []).map(t => t.name),
        tools: (options.tools || []).map(t => ({ name: t.name, descriptionLength: (t.description || '').length, parametersKeys: Object.keys(t.parameters || {}), schema: t.parameters })),
        messageCount: msgs.length,
        lastToolText,
        lastMsgRoles: msgs.slice(-4).map(m => ({ role: m.role, types: (m.content || []).map(c => c.type) })),
      };
      state.records.push(record);
      try {
        const h = crypto.createHash('sha1').update(systemText).digest('hex').slice(0, 8);
        const sf = outDir + '/system-' + h + '.txt';
        if (!fs.existsSync(sf)) fs.writeFileSync(sf, systemText);
        const tf = outDir + '/tools-' + h + '.json';
        if (!fs.existsSync(tf)) fs.writeFileSync(tf, JSON.stringify(options.tools || [], null, 2));
      } catch {}
      writeResult(outDir + '/probe-state.json', { records: state.records, events: state.events });
      // Auxiliary calls (title generation etc.) get a trivial answer.
      if (options.purpose !== undefined) {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: 'Probe title' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Probe title' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      if (!hasAssistant && state.calls < 20) {
        const id = 'call_probe_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        const code = config.program || 'return { sum: 1 + 1, toolKeys: Object.keys(tools) };';
        const args = JSON.stringify({ code, description: 'Probe run_code runtime' });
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
}
