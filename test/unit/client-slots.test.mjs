import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function loadClient() {
  const src = readFileSync(resolve(root, 'lib', 'client.js'), 'utf8');
  let definition;
  const windowStub = { __ModuleLoader__: { load: (def) => { definition = def; } } };
  const navigatorStub = { language: 'zh-CN' };
  new Function('window', 'navigator', src)(windowStub, navigatorStub);
  assert.ok(definition, 'client 必须向模块表注册');
  return definition;
}

const reactStub = { createElement: () => null };

test('client: registers plugins.bundle.config for the bundle Settings tab only (no settings.section)', () => {
  const definition = loadClient();
  assert.equal(definition.id, 'dsh-opencode-bridge');
  const injected = [];
  const registered = [];
  const ctx = {
    slots: {
      inject: (name, callback) => { injected.push(name); return callback ? callback() : undefined; },
      register: (descriptor, component) => { registered.push({ descriptor, component }); return () => {}; },
    },
  };
  const dispose = definition.factory(() => reactStub).apply(ctx);
  assert.deepEqual(injected, ['plugins.bundle.config'], '只注册插件管理页 bundle 配置槽位');
  assert.equal(registered.length, 1);
  assert.equal(registered[0].descriptor.name, 'plugins.bundle.config');
  assert.equal(registered[0].descriptor.key, 'dsh-opencode-bridge');
  assert.equal(typeof registered[0].component, 'function');
  assert.ok(!injected.includes('settings.section'), '不注册 Settings 导航页面');
  assert.equal(typeof dispose, 'function');
  dispose();
});
