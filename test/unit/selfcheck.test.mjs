import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSelfCheckRoute, runSelfCheck, SELF_CHECK_ROUTE_PATH } from '../../lib/selfcheck.js';
import { apply } from '../../lib/plugin.js';

function baseOptions(home, diag) {
  return { providerId: 'opencode-bridge', build: '0.1.6-rc.1', bin: 'opencode', configuredBin: 'opencode', acpArgs: ['acp'], diagnosticsFile: diag, bridgeHome: home, modelCacheTtlMs: 600000 };
}

test('selfcheck: healthy environment passes, 429 is ignored, models/sessions are listed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-selfcheck-'));
  try {
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const diag = join(home, 'diagnostics.log');
    const lines = [
      { t: '2027-01-02T06:00:00.000Z', event: 'plugin-loaded', providerId: 'opencode-bridge', build: '0.1.6-rc.1' },
      { t: '2027-01-02T06:00:01.000Z', event: 'catalog-loaded', count: 3, source: 'user-opencode-env' },
      { t: '2027-01-02T06:00:02.000Z', event: 'acp-prompt-error', error: 'Error: rate limited', errorName: 'provider.free-limit', status: 429, retryAfterMs: 3600000 },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n';
    writeFileSync(diag, lines, 'utf8');
    writeFileSync(join(home, 'sessions.json'), JSON.stringify({ s1: { opencodeSessionId: 'ses_abc', variant: 'chat', updatedAt: '2027-01-02T06:00:00.000Z' } }), 'utf8');
    mkdirSync(join(home, 'runtime', 's1', 'data', 'opencode'), { recursive: true });
    const report = await runSelfCheck(baseOptions(home, diag), {
      env: {},
      now: () => new Date('2027-01-02T06:00:10.000Z'),
      probeVersion: async () => ({ ok: true, version: '2.7.0' }),
      runModels: async () => [{ id: 'opencode/deepseek-v4.1-flash-free', name: 'Test' }],
    });
    assert.equal(report.ok, true);
    assert.equal(report.counts.fail, 0);
    assert.equal(report.counts.warn, 0, '429/limit is not counted as a warning');
    assert.equal(report.generatedAt, '2027-01-02T06:00:10.000Z');
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId.plugin, undefined, 'redundant plugin/provider row removed');
    assert.equal(byId.config.status, 'ok');
    assert.equal(byId.config.detail, 'acpArgs=["acp"]');
    assert.equal(byId.cli.status, 'ok');
    assert.match(byId.cli.detail, /2\.7\.0/);
    assert.match(byId.cli.detail, /配置 opencodeBin/);
    assert.match(byId.models.detail, /1 个模型/);
    assert.match(byId.models.detail, /模型缓存 10 分钟/);
    assert.deepEqual(byId.models.items, ['opencode/deepseek-v4.1-flash-free']);
    assert.match(byId.sessions.detail, /已记录 1 个会话/);
    assert.ok(Array.isArray(byId.sessions.items));
    assert.match(byId.sessions.items[0], /s1 → ses_abc \[chat · 2027-01-02T06:00:00\.000Z\]/);
    assert.match(byId.runtime.detail, /未发现 auth\.json 副本/);
    assert.equal(byId.diagnostics, undefined, 'no diagnostics row when there is no real error');
    assert.equal(byId.recent, undefined, 'no recent-error row for 429-only log');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('selfcheck: missing CLI, failed model catalog, corrupt sessions and auth copy are reported', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-selfcheck-bad-'));
  try {
    const home = join(dir, 'home');
    mkdirSync(join(home, 'runtime', 's1', 'data', 'opencode'), { recursive: true });
    writeFileSync(join(home, 'sessions.json'), '{broken', 'utf8');
    writeFileSync(join(home, 'runtime', 's1', 'data', 'opencode', 'auth.json'), '{}', 'utf8');
    const report = await runSelfCheck(baseOptions(home, join(home, 'diagnostics.log')), {
      env: {},
      probeVersion: async () => ({ ok: false, error: 'spawn opencode ENOENT' }),
      runModels: async () => null,
    });
    assert.equal(report.ok, false);
    assert.ok(report.counts.fail >= 1);
    assert.ok(report.counts.warn >= 4);
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId.cli.status, 'fail');
    assert.match(byId.cli.hint || '', /opencodeBin/);
    assert.equal(byId.models.status, 'warn');
    assert.equal(byId.sessions.status, 'warn');
    assert.equal(byId.diagnostics.status, 'warn');
    assert.equal(byId.runtime.status, 'warn');
    assert.match(byId.runtime.detail, /auth\.json 副本/);
    assert.equal(byId.recent, undefined);
    assert.equal(byId.diagnostics.status, 'warn');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('selfcheck: route serves JSON report over GET', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-selfcheck-route-'));
  try {
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const options = baseOptions(home, join(home, 'diagnostics.log'));
    const route = buildSelfCheckRoute(options, {
      env: {},
      probeVersion: async () => ({ ok: true, version: '2.7.0' }),
      runModels: async () => [{ id: 'opencode/deepseek-v4.1-flash-free', name: 'Test' }],
    });
    assert.equal(route.path, SELF_CHECK_ROUTE_PATH);
    assert.deepEqual(route.methods, ['GET']);
    const response = await route.fetch(new Request('http://localhost' + route.path));
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.providerId, 'opencode-bridge');
    assert.equal(data.build, '0.1.6-rc.1');
    assert.ok(Array.isArray(data.checks));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('selfcheck: real non-429 errors show recent row and diagnostics row', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-selfcheck-err-'));
  try {
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const diag = join(home, 'diagnostics.log');
    writeFileSync(diag, JSON.stringify({ t: '2027-01-02T06:00:03.000Z', event: 'turn-start-failed', error: 'Error: ACP process exited (code=1)' }) + '\n', 'utf8');
    const report = await runSelfCheck(baseOptions(home, diag), {
      env: {},
      probeVersion: async () => ({ ok: true, version: '2.7.0' }),
      runModels: async () => [{ id: 'opencode/deepseek-v4.1-flash-free', name: 'Test' }],
    });
    assert.equal(report.ok, true);
    assert.equal(report.counts.warn, 1);
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId.recent.status, 'warn');
    assert.match(byId.recent.detail, /ACP process exited/);
    assert.equal(byId.diagnostics.status, 'ok');
    assert.match(byId.diagnostics.detail, /存在错误记录/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('plugin: apply registers the self-check route on connection.fetch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocb-selfcheck-wire-'));
  try {
    const routes = [];
    let cleanup;
    const ctx = {
      llm: { registerAdapter: () => () => {}, stream: async function* () {} },
      get: () => undefined,
      on: () => () => {},
      effect: (factory) => { cleanup = factory(); },
      inject: (deps, callback) => {
        callback({ get: (key) => key === 'connection' ? { fetch: { register: (route) => { routes.push(route); return () => {}; } } } : undefined });
        return () => {};
      },
    };
    const registration = apply(ctx, { opencodeBin: 'opencode', diagnosticsFile: join(dir, 'diagnostics.log') });
    assert.equal(typeof registration, 'function');
    assert.equal(routes.length, 1);
    assert.equal(routes[0].path, SELF_CHECK_ROUTE_PATH);
    assert.deepEqual(routes[0].methods, ['GET']);
    assert.equal(typeof cleanup, 'function');
    cleanup();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
