import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { name, inject, apply, resolveWorkspace } from "../../lib/plugin.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("导出合同：name/inject 形态正确", () => {
  assert.equal(name, "llm-opencode-bridge");
  assert.deepEqual(inject, ["llm"]);
});

test("apply 注册 opencode-bridge 路由并返回组合 disposer", () => {
  let registered = null;
  let adapterDisposed = 0;
  const fakeHandle = Object.assign(() => { adapterDisposed++; }, { replace: () => {} });
  const ctx = {
    llm: { registerAdapter: (providers, adapter) => { registered = { providers, adapter }; return fakeHandle; } },
    get: () => undefined,
  };
  const returned = apply(ctx);
  assert.deepEqual(registered.providers, ["opencode-bridge"]);
  assert.equal(typeof registered.adapter.stream, "function");
  assert.equal(typeof returned, "function", "apply 应返回 disposer");
  assert.equal(typeof returned.replace, "function", "replace 代理保留给 loader 热更新");
  returned();
  assert.equal(adapterDisposed, 1, "disposer 应连带注销 adapter 注册");
});

test("apply 经 connection.fetch 注册模型设置路由（inject 等待式）；disposer 注销；无 connection 时安静降级", () => {
  const routes = [];
  const unregistered = [];
  const conn = {
    fetch: { register: (route) => { routes.push(route); return () => { unregistered.push(route.path); }; } },
  };
  let injectedKeys = null;
  const ctx = {
    llm: { registerAdapter: () => () => {} },
    get: () => undefined,
    // cordis 等待式注入：本用例模拟「connection 已就绪」立即回调；
    // 实机上 apply 早于 connection 注册时，正是靠 inject 等到它（ctx.get 即时查询会错过）
    inject: (keys, cb) => {
      injectedKeys = keys;
      cb({ get: (key) => (key === "connection" ? conn : undefined) });
      return { dispose: () => {} };
    },
  };
  const returned = apply(ctx);
  assert.deepEqual(injectedKeys, ["connection"]);
  assert.deepEqual(routes.map((r) => r.path).sort(), ["/api/opencode-bridge.cli-status", "/api/opencode-bridge.filter", "/api/opencode-bridge.models"]);
  for (const r of routes) {
    assert.ok(r.methods.length > 0);
    assert.equal(r.requestBody, "buffered");
    assert.equal(typeof r.fetch, "function");
  }
  returned();
  assert.equal(unregistered.length, 3, "三条路由都应被注销");

  // 无 inject 且无 connection（如纯 host 组合）：不抛异常、apply 正常返回
  const bare = apply({ llm: { registerAdapter: () => () => {} }, get: () => undefined });
  assert.equal(typeof bare, "function");
  bare();
});

test("resolveWorkspace：sessions cwd -> registry path -> process.cwd()", () => {
  const ctxSessions = {
    get: (id) => (id === "ses_1" ? { header: { cwd: "F:/project/A" } } : undefined),
  };
  const ctxRegistry = {
    list: () => [{ path: "F:/project/B", sessionIds: ["ses_2"] }],
  };
  assert.equal(resolveWorkspace({ get: (k) => (k === "sessions" ? ctxSessions : k === "workspaceRegistry" ? ctxRegistry : undefined) }, "ses_1"), "F:/project/A");
  assert.equal(resolveWorkspace({ get: (k) => (k === "sessions" ? ctxSessions : k === "workspaceRegistry" ? ctxRegistry : undefined) }, "ses_2"), "F:/project/B");
  assert.equal(resolveWorkspace({ get: () => undefined }, "ses_3"), process.cwd());
  assert.equal(resolveWorkspace({ get: () => undefined }, undefined), process.cwd());
});

test("resolveWorkspace：DSH 0.4 工作区改用 defaultEnvironmentId + environments.mainDirectory", () => {
  const ctxSessions = { get: () => ({ header: {} }) }; // 0.4 的 header 可能没有 cwd
  const registry = {
    list: () => [{ defaultEnvironmentId: "env_1", sessionIds: ["ses_4"] }],
    environments: { mainDirectory: (id) => (id === "env_1" ? "F:/project/Env" : "") },
  };
  const ctx = { get: (k) => (k === "sessions" ? ctxSessions : k === "workspaceRegistry" ? registry : undefined) };
  assert.equal(resolveWorkspace(ctx, "ses_4"), "F:/project/Env");

  // environment 查不到时抛出 -> 回退 process.cwd()，不得影响请求
  const broken = {
    list: () => [{ defaultEnvironmentId: "env_missing", sessionIds: ["ses_5"] }],
    environments: { mainDirectory: () => { throw new Error("unknown environment"); } },
  };
  const ctxBroken = { get: (k) => (k === "sessions" ? ctxSessions : k === "workspaceRegistry" ? broken : undefined) };
  assert.equal(resolveWorkspace(ctxBroken, "ses_5"), process.cwd());
});

test("打包合同：package.json 声明 bundle patch + client 面，cordis.patch.yml 含插件行", () => {
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml");
  assert.equal(pkg.dsh.client.platform, "web", "client 半区声明 platform:web 才会被装载");
  assert.equal(pkg.engines.dsh, ">=0.2.1-0 <0.5.0", "engines.dsh 必须覆盖 0.4.x（含 0.4.0-rc.1），同时保留旧 0.2.x 支持");
  assert.equal(pkg.exports["./client"], "./lib/client.js");
  const patch = readFileSync(resolve(root, "cordis.patch.yml"), "utf8");
  assert.match(patch, /id:\s*llm-opencode-bridge/);

  // client 半区产物形态守卫：模块表注册 + id 等于包名 + 语法可编译
  const client = readFileSync(resolve(root, "lib", "client.js"), "utf8");
  assert.match(client, /window\.__ModuleLoader__\.load\(/);
  assert.ok(client.includes(`id: "${pkg.name}"`), "client 模块 id 必须等于包名");
  assert.doesNotThrow(() => new Function(client), "client.js 必须语法可编译");
  // Desktop 走「设置」分区，Web 走侧栏；两条注册路径都必须保留。
  assert.match(client, /settings\.section/, "Desktop 需要注册 settings.section");
  assert.match(client, /sidebar\.panellist/, "Web 需要保留 sidebar.panellist");
  assert.match(client, /isDesktopShell/, "需要桌面载体判定");
  assert.match(client, /dshDesktop/, "桌面判定首选 dshDesktop 载体");
  // 深浅外观：颜色走 DSH 皮肤 token，禁止再硬编码深色专用白字。
  assert.match(client, /--dsw-alias-label-primary/, "文字色必须使用宿主主题 token");
  assert.match(client, /--dsw-alias-bg-skeleton/, "底色必须使用宿主主题 token");
  assert.match(client, /--dsw-alias-border-l2/, "描边必须使用宿主主题 token");
  assert.ok(!/\.obm-wrap\s*\{[^}]*color:#fff/.test(client), ".obm-wrap 不得硬编码白色前景");
  // 面板打开/重新加载必须绕过 24h 目录缓存，真正重跑 `opencode models`。
  assert.match(client, /\?refresh=1/, "client 需要携带强制刷新参数");
  assert.match(client, /load\(true\)/, "首次打开与重新加载都要强制刷新");
  // 设置面板：支持图片的模型名称后要有「图片」徽标（数据来自 inputModalities）。
  assert.match(client, /obm-vision/, "设置面板需要图片徽标样式/元素");
  assert.match(client, /inputModalities/, "图片徽标必须依据模型的 inputModalities 判断");
  assert.match(client, /vision: "图片"/, "zh 词典需要图片标记文案");
  assert.match(patch, /name:\s*'dsh-opencode-cli-bridge'/);
});
