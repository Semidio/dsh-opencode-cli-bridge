import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  readCache, writeCache, runModelsCli, loadCatalog, CACHE_TTL_MS, MODELS_ARGS,
} from "../../lib/catalog-store.js";
import { DEFAULT_CONTEXT_WINDOW } from "../../lib/catalog.js";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_MODELS = resolve(here, "..", "fixtures", "fake-models.mjs");

test("MODELS_ARGS 必须带 --standalone（避免后台常驻 serve 进程）", () => {
  assert.deepEqual([...MODELS_ARGS], ["--standalone", "models"]);
});

function tmp() { return mkdtempSync(join(tmpdir(), "ocbridge-cat-")); }

test("writeCache/readCache 原子往返", () => {
  const dir = tmp();
  try {
    const path = join(dir, "models.json");
    writeCache(path, { source: "cli", fetchedAt: "2026-10-17T00:00:00.000Z", models: [{ id: "a/b", name: "a/b" }] });
    assert.ok(existsSync(path));
    assert.ok(!existsSync(path + ".tmp"));
    const back = readCache(path);
    assert.equal(back.source, "cli");
    assert.deepEqual(back.models, [{ id: "a/b", name: "a/b" }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("readCache: 不存在/损坏 -> null 不抛错", () => {
  const dir = tmp();
  try {
    assert.equal(readCache(join(dir, "missing.json")), null);
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{not json");
    assert.equal(readCache(bad), null);
    const wrong = join(dir, "wrong.json");
    writeFileSync(wrong, JSON.stringify({ source: "cli" }));
    assert.equal(readCache(wrong), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("runModelsCli: 异步获取仍走发现路径并解析输出", async () => {
  const models = await runModelsCli({ command: process.execPath, args: [FAKE_MODELS] });
  assert.deepEqual(models.map((m) => m.id), ["opencode/fake-one", "opencode/fake-two"]);
});

test("runModelsCli: 命令失败 -> null", async () => {
  assert.equal(await runModelsCli({ command: resolve(tmp(), "no-such-exe") }), null);
});

test("loadCatalog: 新鲜缓存直接命中，不触发 fetch", async () => {
  const dir = tmp();
  try {
    const path = join(dir, "models.json");
    writeCache(path, { source: "cli", fetchedAt: new Date().toISOString(), models: [{ id: "cached/one", name: "cached/one" }] });
    let fetched = false;
    const models = await loadCatalog({
      cachePath: path,
      fetchModels: () => { fetched = true; return null; },
    });
    assert.equal(fetched, false);
    assert.ok(models.some((m) => m.id === "cached/one"));
    assert.ok(models.some((m) => m.id === "opencode/mimo-v2.6-flash-free"), "mergeVerified 生效");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loadCatalog: static 缓存不算新鲜，立即重试并升级为 cli 缓存", async () => {
  const dir = tmp();
  try {
    const path = join(dir, "models.json");
    writeCache(path, {
      source: "static",
      fetchedAt: new Date().toISOString(),
      models: [{ id: "opencode/mimo-v2.6-flash-free", name: "MiMo v2.6 Flash (free)" }],
    });
    let fetched = false;
    const models = await loadCatalog({
      cachePath: path,
      fetchModels: () => { fetched = true; return [{ id: "opencode/fresh-one", name: "opencode/fresh-one" }]; },
    });
    assert.equal(fetched, true, "static 快照后必须重新抓取，不能按 24h TTL 命中");
    assert.ok(models.some((m) => m.id === "opencode/fresh-one"));
    assert.equal(readCache(path).source, "cli");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loadCatalog: refresh=true 跳过新鲜缓存并重新抓取（面板刷新）", async () => {  const dir = tmp();
  try {
    const path = join(dir, "models.json");
    writeCache(path, { source: "cli", fetchedAt: new Date().toISOString(), models: [{ id: "cached/one", name: "cached/one" }] });
    let calls = 0;
    const models = await loadCatalog({
      cachePath: path,
      refresh: true,
      fetchModels: () => { calls += 1; return [{ id: "new/one", name: "new/one" }]; },
    });
    assert.equal(calls, 1, "refresh=true 必须真正重跑 fetch，即使缓存未过期");
    assert.ok(models.some((m) => m.id === "new/one"));
    assert.equal(readCache(path).models.some((m) => m.id === "new/one"), true, "抓取结果要写回缓存");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loadCatalog: 过期缓存触发 fetch，成功后写回缓存", async () => {
  const dir = tmp();
  try {
    const path = join(dir, "models.json");
    const stale = new Date(Date.now() - CACHE_TTL_MS - 1000).toISOString();
    writeCache(path, { source: "cli", fetchedAt: stale, models: [{ id: "stale/one", name: "stale/one" }] });
    const models = await loadCatalog({
      cachePath: path,
      fetchModels: () => [{ id: "fresh/one", name: "fresh/one" }],
    });
    assert.ok(models.some((m) => m.id === "fresh/one"));
    assert.equal(readCache(path).models.some((m) => m.id === "fresh/one"), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loadCatalog: fetch 失败 memo 生效，5 分钟窗口内不重复 fetch", async () => {
  const dir = tmp();
  try {
    const path = join(dir, "models.json");
    const stale = new Date(Date.parse("2026-10-16T00:00:00.000Z")).toISOString();
    writeCache(path, { source: "cli", fetchedAt: stale, models: [{ id: "stale/one", name: "stale/one" }] });
    let calls = 0;
    const now = () => Date.parse("2026-10-17T00:00:00.000Z");
    const options = { cachePath: path, now, fetchModels: () => { calls += 1; return null; } };

    const first = await loadCatalog(options);
    const second = await loadCatalog(options);
    assert.equal(calls, 1, "失败后的 5 分钟窗口内应直接走陈旧缓存，不再调用 fetch");
    assert.ok(first.some((m) => m.id === "stale/one"));
    assert.ok(second.some((m) => m.id === "stale/one"));

    const expired = await loadCatalog({ ...options, now: () => now() + 5 * 60 * 1000 + 1 });
    assert.equal(calls, 2, "超过 5 分钟失败窗口后应允许重新 fetch");
    assert.ok(expired.some((m) => m.id === "stale/one"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loadCatalog: fetch 成功 memo 生效，TTL 内不重复 fetch", async () => {
  const dir = tmp();
  try {
    const path = join(dir, "models.json");
    const stale = new Date(Date.parse("2026-10-16T00:00:00.000Z")).toISOString();
    writeCache(path, { source: "cli", fetchedAt: stale, models: [{ id: "stale/one", name: "stale/one" }] });
    let calls = 0;
    const now = () => Date.parse("2026-10-17T00:00:00.000Z");
    const options = { cachePath: path, now, fetchModels: () => { calls += 1; return [{ id: "fresh/one", name: "fresh/one" }]; } };

    const first = await loadCatalog(options);
    const second = await loadCatalog(options);
    assert.equal(calls, 1, "成功结果在 TTL 内应命中进程内 memo");
    assert.ok(first.some((m) => m.id === "fresh/one"));
    assert.ok(second.some((m) => m.id === "fresh/one"));

    const expired = await loadCatalog({ ...options, now: () => now() + CACHE_TTL_MS + 1 });
    assert.equal(calls, 2, "超过成功 TTL 后应允许重新 fetch");
    assert.ok(expired.some((m) => m.id === "fresh/one"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loadCatalog: fetch 失败回退陈旧缓存；全无 -> STATIC", async () => {
  const dir = tmp();
  try {
    const path = join(dir, "models.json");
    const stale = new Date(Date.now() - CACHE_TTL_MS - 1000).toISOString();
    writeCache(path, { source: "cli", fetchedAt: stale, models: [{ id: "stale/one", name: "stale/one" }] });
    const a = await loadCatalog({ cachePath: path, fetchModels: () => null });
    assert.ok(a.some((m) => m.id === "stale/one"));
    const b = await loadCatalog({ cachePath: join(dir, "none.json"), fetchModels: () => null });
    assert.ok(b.some((m) => m.id === "opencode/mimo-v2.6-flash-free"));
    assert.equal(readCache(join(dir, "none.json")).source, "static");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loadCatalog: 按 OpenCode 缓存补 inputModalities 与 contextWindow（未知回退默认）", async () => {
  const dir = tmp();
  const prev = process.env.OPENCODE_MODELS_CACHE;
  try {
    const cacheFile = join(dir, "opencode-models.json");
    writeFileSync(cacheFile, JSON.stringify({
      opencode: { models: {
        "vision-one": { modalities: { input: ["text", "image"] }, limit: { context: 262144, output: 8192 } },
        "text-one": { modalities: { input: ["text"] }, limit: { context: 131072 } },
        "bad-context": { limit: { context: 0 } },
      } },
    }));
    process.env.OPENCODE_MODELS_CACHE = cacheFile;
    const models = await loadCatalog({
      cachePath: join(dir, "models.json"),
      refresh: true,
      fetchModels: () => [
        { id: "opencode/vision-one", name: "V" },
        { id: "opencode/text-one", name: "T" },
        { id: "opencode/bad-context", name: "B" },
        { id: "opencode/unknown-free", name: "U" },
      ],
    });
    const byId = Object.fromEntries(models.map((m) => [m.id, m]));
    assert.deepEqual(byId["opencode/vision-one"].inputModalities, ["text", "image"]);
    assert.deepEqual(byId["opencode/text-one"].inputModalities, ["text"]);
    assert.deepEqual(byId["opencode/unknown-free"].inputModalities, ["text", "image"]);
    assert.equal(byId["opencode/vision-one"].contextWindow, 262144);
    assert.equal(byId["opencode/text-one"].contextWindow, 131072);
    assert.equal(byId["opencode/bad-context"].contextWindow, DEFAULT_CONTEXT_WINDOW);
    assert.equal(byId["opencode/unknown-free"].contextWindow, DEFAULT_CONTEXT_WINDOW);
    // 写回磁盘的缓存也带 contextWindow（下次进程无 OpenCode 缓存时仍可用）
    assert.equal(readCache(join(dir, "models.json")).models.find((m) => m.id === "opencode/vision-one").contextWindow, 262144);
  } finally {
    if (prev === undefined) delete process.env.OPENCODE_MODELS_CACHE;
    else process.env.OPENCODE_MODELS_CACHE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadCatalog: models.dev 缺失/缺 contextWindow 的模型用 inference 清单补全；付费模型同样生效、models.dev 定义仍优先", async () => {
  const dir = tmp();
  const prev = process.env.OPENCODE_MODELS_CACHE;
  try {
    const cacheFile = join(dir, "opencode-models.json");
    writeFileSync(cacheFile, JSON.stringify({
      opencode: { models: {
        "known-text": { modalities: { input: ["text"] }, limit: { context: 131072 } },
        "partial": { modalities: { input: ["text"] } },
      } },
    }));
    process.env.OPENCODE_MODELS_CACHE = cacheFile;
    let inferenceCalls = 0;
    const models = await loadCatalog({
      cachePath: join(dir, "models.json"),
      refresh: true,
      fetchModels: () => [
        { id: "opencode/known-text", name: "K" },
        { id: "opencode/partial", name: "P" },
        { id: "opencode/mimo-v2.6-flash-free", name: "MiMo" },
        { id: "opencode/muse-ember-1.1-free", name: "Muse" },
        { id: "opencode/gpt-5", name: "GPT-5" },
      ],
      fetchInferenceMetadata: () => {
        inferenceCalls += 1;
        return new Map([
          ["mimo-v2.6-flash-free", { inputModalities: ["text", "image"], contextWindow: 200000 }],
          ["muse-ember-1.1-free", { inputModalities: ["text", "image"], contextWindow: 1048576 }],
          ["gpt-5", { inputModalities: ["text", "image"], contextWindow: 400000 }],
          ["partial", { inputModalities: ["text", "image"], contextWindow: 262144 }],
          ["known-text", { inputModalities: ["text", "image"], contextWindow: 999999 }],
        ]);
      },
    });
    assert.equal(inferenceCalls, 1, "目录有 models.dev 缺失模型时拉取一次 inference 清单");
    const byId = Object.fromEntries(models.map((m) => [m.id, m]));
    assert.equal(byId["opencode/muse-ember-1.1-free"].contextWindow, 1048576);
    assert.deepEqual(byId["opencode/muse-ember-1.1-free"].inputModalities, ["text", "image"]);
    assert.equal(byId["opencode/mimo-v2.6-flash-free"].contextWindow, 200000);
    assert.equal(byId["opencode/known-text"].contextWindow, 131072, "models.dev 定义优先");
    assert.deepEqual(byId["opencode/known-text"].inputModalities, ["text"]);
    // 本地缺 contextWindow 时由 inference 补；模态仍按 models.dev
    assert.equal(byId["opencode/partial"].contextWindow, 262144);
    assert.deepEqual(byId["opencode/partial"].inputModalities, ["text"]);
    // 任意 opencode 模型（含付费）都通用补全，不限于 3 个免费模型
    assert.equal(byId["opencode/gpt-5"].contextWindow, 400000);
    assert.deepEqual(byId["opencode/gpt-5"].inputModalities, ["text", "image"]);
    // 磁盘缓存也带上 inference 补全后的元数据
    assert.equal(readCache(join(dir, "models.json")).models.find((m) => m.id === "opencode/muse-ember-1.1-free").contextWindow, 1048576);
  } finally {
    if (prev === undefined) delete process.env.OPENCODE_MODELS_CACHE;
    else process.env.OPENCODE_MODELS_CACHE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadCatalog: 目录模型全部已有 models.dev 定义与 contextWindow 时不请求 inference 端点", async () => {
  const dir = tmp();
  const prev = process.env.OPENCODE_MODELS_CACHE;
  try {
    const cacheFile = join(dir, "opencode-models.json");
    writeFileSync(cacheFile, JSON.stringify({
      opencode: { models: {
        "mimo-v2.6-flash-free": { modalities: { input: ["text", "image"] }, limit: { context: 200000 } },
      } },
    }));
    process.env.OPENCODE_MODELS_CACHE = cacheFile;
    let inferenceCalls = 0;
    const models = await loadCatalog({
      cachePath: join(dir, "models.json"),
      refresh: true,
      fetchModels: () => [{ id: "opencode/mimo-v2.6-flash-free", name: "MiMo" }],
      fetchInferenceMetadata: () => {
        inferenceCalls += 1;
        return new Map();
      },
    });
    assert.equal(inferenceCalls, 0, "本地元数据完整时不应访问外部 inference 接口");
    const mimo = models.find((m) => m.id === "opencode/mimo-v2.6-flash-free");
    assert.equal(mimo.contextWindow, 200000);
    assert.deepEqual(mimo.inputModalities, ["text", "image"]);
  } finally {
    if (prev === undefined) delete process.env.OPENCODE_MODELS_CACHE;
    else process.env.OPENCODE_MODELS_CACHE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
