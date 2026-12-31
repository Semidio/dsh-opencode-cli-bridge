import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearInferenceMetadataMemo,
  fetchInferenceMetadata,
  lookupInferenceMetadata,
  opencodeModelsCachePath,
  parseInferenceModels,
  readModalityMap,
  readModelMetadata,
  withInputModalities,
  withModelMetadata,
} from "../../lib/model-modalities.js";
import { DEFAULT_CONTEXT_WINDOW } from "../../lib/catalog.js";

function tmp() { return mkdtempSync(join(tmpdir(), "ocbridge-mod-")); }

test("opencodeModelsCachePath: OPENCODE_MODELS_CACHE 覆盖 / XDG_CACHE_HOME / 默认 ~/.cache", () => {
  assert.equal(opencodeModelsCachePath({ OPENCODE_MODELS_CACHE: "C:/x/m.json" }), "C:/x/m.json");
  assert.equal(opencodeModelsCachePath({ XDG_CACHE_HOME: "C:/xdg" }), join("C:/xdg", "opencode", "models.json"));
  assert.match(opencodeModelsCachePath({ USERPROFILE: "C:/Users/u" }), /opencode[\\/]models\.json$/);
});

test("readModalityMap: models.dev 快照 -> provider/model 模态；缺失/坏文件为空表", () => {
  const dir = tmp();
  try {
    const path = join(dir, "models.json");
    writeFileSync(path, JSON.stringify({
      opencode: { models: {
        "vision-one": { modalities: { input: ["text", "image", "pdf"] } },
        "text-one": { modalities: { input: ["text"] } },
        "bare": {},
      } },
      "opencode-go": { models: { "vision-go": { modalities: { input: ["image"] } } } },
    }));
    const map = readModalityMap(path);
    assert.deepEqual(map.get("opencode/vision-one"), ["text", "image"]);
    assert.deepEqual(map.get("opencode/text-one"), ["text"]);
    assert.deepEqual(map.get("opencode/bare"), ["text"]);
    assert.deepEqual(map.get("opencode-go/vision-go"), ["text", "image"]);

    assert.equal(readModalityMap(join(dir, "missing.json")).size, 0);
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{not json");
    assert.equal(readModalityMap(bad).size, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("withInputModalities: 已知纯文本保持 text；带 image 的加 image；未知模型默认图文", () => {
  const dir = tmp();
  try {
    const path = join(dir, "models.json");
    writeFileSync(path, JSON.stringify({
      opencode: { models: {
        "vision-one": { modalities: { input: ["text", "image"] } },
        "text-one": { modalities: { input: ["text"] } },
      } },
    }));
    const out = withInputModalities([
      { id: "opencode/vision-one", name: "V" },
      { id: "opencode/text-one", name: "T" },
      { id: "opencode/free-unknown", name: "U" },
    ], readModalityMap(path));
    assert.deepEqual(out.map((m) => [m.id, m.inputModalities]), [
      ["opencode/vision-one", ["text", "image"]],
      ["opencode/text-one", ["text"]],
      ["opencode/free-unknown", ["text", "image"]],
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("withModelMetadata: 已知取 limit.context；未知回退默认；已有 contextWindow 保留", () => {
  const dir = tmp();
  try {
    const path = join(dir, "models.json");
    writeFileSync(path, JSON.stringify({
      opencode: { models: {
        "known": { modalities: { input: ["text"] }, limit: { context: 131072 } },
      } },
    }));
    const out = withModelMetadata([
      { id: "opencode/known", name: "K" },
      { id: "opencode/cached", name: "C", contextWindow: 300000 },
      { id: "opencode/dynamic-free", name: "F" },
    ], readModelMetadata(path));
    assert.deepEqual(out.map((m) => [m.id, m.contextWindow]), [
      ["opencode/known", 131072],
      ["opencode/cached", 300000],
      ["opencode/dynamic-free", DEFAULT_CONTEXT_WINDOW],
    ]);
    assert.deepEqual(out.map((m) => m.inputModalities), [["text"], ["text", "image"], ["text", "image"]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("parseInferenceModels: 网关清单的 image/* 归一为 image，limit.context 作为 contextWindow", () => {
  const map = parseInferenceModels({
    object: "list",
    data: [
      { id: "muse-ember-1.1-free", modalities: { input: ["text", "image/jpeg", "image/png", "video/mp4", "application/pdf"] }, limit: { context: 1048576, output: 270000 } },
      { id: "text-only", modalities: { input: ["text"] }, limit: { context: 131072 } },
      { id: "bad-context", modalities: { input: ["text"] }, limit: { context: 0 } },
      { id: "" },
      null,
    ],
  });
  assert.deepEqual(map.get("muse-ember-1.1-free"), { inputModalities: ["text", "image"], contextWindow: 1048576 });
  assert.deepEqual(map.get("text-only"), { inputModalities: ["text"], contextWindow: 131072 });
  assert.deepEqual(map.get("bad-context"), { inputModalities: ["text"] });
  assert.equal(map.has(""), false);
  assert.equal(parseInferenceModels(null).size, 0);
  assert.equal(parseInferenceModels({ data: "bad" }).size, 0);
});

test("lookupInferenceMetadata: opencode/<id> 与端点裸 id 对齐；其它 provider 不误配", () => {
  const map = parseInferenceModels({
    data: [{ id: "muse-ember-1.1-free", modalities: { input: ["text", "image/png"] }, limit: { context: 1048576 } }],
  });
  assert.equal(lookupInferenceMetadata("opencode/muse-ember-1.1-free", map)?.contextWindow, 1048576);
  assert.equal(lookupInferenceMetadata("opencode-go/muse-ember-1.1-free", map)?.contextWindow, 1048576);
  assert.equal(lookupInferenceMetadata("other/muse-ember-1.1-free", map), undefined);
  assert.equal(lookupInferenceMetadata("muse-ember-1.1-free", map)?.contextWindow, 1048576);
});

test("fetchInferenceMetadata: 成功结果 memo/TTL、force 绕过、失败降级空表且不抛错", async () => {
  clearInferenceMetadataMemo();
  let calls = 0;
  let now = 1_000_000;
  const payload = {
    object: "list",
    data: [{ id: "muse-ember-1.1-free", modalities: { input: ["text", "image/png"] }, limit: { context: 1048576 } }],
  };
  const fetchImpl = async (url, init) => {
    calls += 1;
    assert.equal(url, "https://example.test/models");
    assert.equal(init?.headers?.accept, "application/json");
    return { ok: true, status: 200, json: async () => payload };
  };
  const opts = { url: "https://example.test/models", fetchImpl, now: () => now, ttlMs: 1000 };
  try {
    const a = await fetchInferenceMetadata(opts);
    assert.equal(a.get("muse-ember-1.1-free")?.contextWindow, 1048576);
    await fetchInferenceMetadata(opts);
    assert.equal(calls, 1, "TTL 内命中进程内 memo，不重复请求");
    now += 1001;
    await fetchInferenceMetadata(opts);
    assert.equal(calls, 2, "TTL 过期后重新请求");
    await fetchInferenceMetadata({ ...opts, force: true });
    assert.equal(calls, 3, "force 绕过 memo（面板重新加载）");

    // 失败：非 2xx / 网络异常都不抛错，返回空表并短时缓存失败
    clearInferenceMetadataMemo();
    let failCalls = 0;
    const failing = async () => { failCalls += 1; throw new Error("network down"); };
    const f1 = await fetchInferenceMetadata({ url: "https://example.test/fail", fetchImpl: failing, now: () => now });
    assert.equal(f1.size, 0);
    const f2 = await fetchInferenceMetadata({ url: "https://example.test/fail", fetchImpl: failing, now: () => now + 10 });
    assert.equal(f2.size, 0);
    assert.equal(failCalls, 1, "失败 memo 在 60 秒内生效");
    clearInferenceMetadataMemo();
    const httpFail = await fetchInferenceMetadata({
      url: "https://example.test/http",
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      now: () => now,
    });
    assert.equal(httpFail.size, 0);
  } finally {
    clearInferenceMetadataMemo();
  }
});

test("withModelMetadata: models.dev 优先；缺失模型（含付费模型）用 inference 清单补全；本地缺 context 时也补", () => {
  const local = new Map([
    ["opencode/known", { inputModalities: ["text"], contextWindow: 131072 }],
    ["opencode/partial", { inputModalities: ["text"] }],
  ]);
  const remote = parseInferenceModels({
    data: [
      { id: "known", modalities: { input: ["text", "image/png"] }, limit: { context: 999999 } },
      { id: "partial", modalities: { input: ["text", "image/png"] }, limit: { context: 262144 } },
      { id: "mimo-v2.6-flash-free", modalities: { input: ["text", "image/png"] }, limit: { context: 200000 } },
      { id: "muse-ember-1.1-free", modalities: { input: ["text", "image/png"] }, limit: { context: 1048576 } },
      { id: "text-free", modalities: { input: ["text"] }, limit: { context: 65536 } },
      { id: "gpt-5", modalities: { input: ["text", "image/png"] }, limit: { context: 400000 } },
    ],
  });
  const out = withModelMetadata([
    { id: "opencode/known", name: "K" },
    { id: "opencode/partial", name: "P" },
    { id: "opencode/mimo-v2.6-flash-free", name: "M" },
    { id: "opencode/muse-ember-1.1-free", name: "Muse" },
    { id: "opencode/text-free", name: "T" },
    { id: "opencode/gpt-5", name: "GPT-5" },
    { id: "opencode/unknown-free", name: "U" },
  ], local, remote);
  const byId = Object.fromEntries(out.map((m) => [m.id, m]));
  // models.dev 有完整定义时严格优先，不被 inference 端点覆盖
  assert.equal(byId["opencode/known"].contextWindow, 131072);
  assert.deepEqual(byId["opencode/known"].inputModalities, ["text"]);
  // models.dev 有输入模态但缺 contextWindow：模态按本地、窗口按 inference
  assert.deepEqual(byId["opencode/partial"].inputModalities, ["text"]);
  assert.equal(byId["opencode/partial"].contextWindow, 262144);
  // models.dev 缺失的动态免费模型由 inference 端点给出真实能力
  assert.equal(byId["opencode/mimo-v2.6-flash-free"].contextWindow, 200000);
  assert.deepEqual(byId["opencode/mimo-v2.6-flash-free"].inputModalities, ["text", "image"]);
  assert.equal(byId["opencode/muse-ember-1.1-free"].contextWindow, 1048576);
  assert.deepEqual(byId["opencode/muse-ember-1.1-free"].inputModalities, ["text", "image"]);
  assert.equal(byId["opencode/text-free"].contextWindow, 65536);
  assert.deepEqual(byId["opencode/text-free"].inputModalities, ["text"]);
  // 付费模型同样从 inference 端点得到元数据（不是写死给 3 个免费模型）
  assert.equal(byId["opencode/gpt-5"].contextWindow, 400000);
  assert.deepEqual(byId["opencode/gpt-5"].inputModalities, ["text", "image"]);
  // 两处都没有：保留乐观默认（图文 + 200k）
  assert.equal(byId["opencode/unknown-free"].contextWindow, DEFAULT_CONTEXT_WINDOW);
  assert.deepEqual(byId["opencode/unknown-free"].inputModalities, ["text", "image"]);
});
