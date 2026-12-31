import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  opencodeModelsCachePath,
  readModalityMap,
  withInputModalities,
} from "../../lib/model-modalities.js";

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
