# 图片发送支持（DSH 0.4 + OpenCode v2.7.0）

> 2026-12-31。依据会话「插件无法发送图片排查」的结论实现并实测；经用户确认后随 **0.1.13 正式版**发布
> （先发 `0.1.13-rc.1`，面板「图片」徽标在同一周期内追加，经用户同意直接转正）。

## 之前为什么发不出图片（三层）

1. **能力声明**：`catalog.ts` 的 `toModelInfo()` 对所有模型写死 `inputModalities: ["text"]`，
   `adapter.resolveModel()` 的未知模型回退也是 `["text"]`。DSH `LlmRuntime.adapterStream()`
   见 `inputModalities` 已定义且不含 `image` 时，会先把图片块投影成
   `[image omitted because this model accepts text only; attachment sha256:…]` 文本，图片块根本到不了 adapter。
2. **prompt 压平**：`prompt.ts` 的 `buildPrompt` / `buildDeltaPrompt` 只收集 `type === "text"` 的块，
   图片块被忽略；纯图片消息被当作空消息跳过。
3. **CLI 调用**：`cli-bridge.ts` 从未传 `opencode run --file <path>`（OpenCode v2 支持 `--file, -f string`，
   可重复）。

`imageRequestTarget` 只是 DSH 用来问「图片请求目标尺寸/字节预算」，本桥原样透传，不是发图通路。

## 现在的实现

| 层 | 改动 |
|---|---|
| 能力声明 | 新增 `src/model-modalities.ts`：读取 OpenCode 的 models.dev 缓存 `~/.cache/opencode/models.json`（`provider.models[model].modalities.input`），带 mtime 内存 memo，不 spawn CLI。`catalog-store.loadCatalog()` 的所有返回路径（memo / 磁盘缓存 / 新抓取 / 静态保底）都用 `withInputModalities()` 补齐：缓存明确 `text` 的保持 `["text"]`；含 `image` 的为 `["text","image"]`；缓存里没有的动态免费模型按图文处理（实测可读图）。`toModelInfo()` 透传 `model.inputModalities`；`resolveModel()` 未知模型回退 `["text","image"]`。 |
| prompt | `prompt.ts` 新增 `collectImages(messages, fromIndex)`；`buildPrompt` / `buildDeltaPrompt` 对带附件的 `image` 块输出 `[Image: name]`（无 name 则 `[Image]`），纯图片消息不再为空；`DeltaPrompt.images` 返回 `[sentCount, end)` 内新增的图片引用（按消息、块顺序）。DSH 标记 `offloaded: true` 的图片块只输出 `[Image omitted]`、不再附带。 |
| 附件读取 | `plugin.ts` 在构造 adapter 时注入 `readAttachment`：懒取 `ctx.get("attachments")?.readImage(ref, signal)` 的 `.data`（DSH 0.4 `AttachmentStore.readImage(ref)` → `{ ref, data: Uint8Array }`）。服务缺失或字节为空抛错。 |
| 落盘与 CLI | `adapter.ts` 的 `#materializeImages()` 把每个 ref 的字节写到 `mkdtempSync(tmpdir()/ocbridge-img-)` 下的 `image-<n>.<ext>`（扩展名按 `mediaType`：png/jpg/webp/gif，否则按 name 或 `img`）；`CliBridgeOptions.files` → `buildArgs()` 逐个追加 `--file <path>`（`cli-bridge.ts`）。流结束/失败/取消后在 `finally` 里删除整个临时目录；`stream()` 被提前中断也走 finally。 |
| 失败路径 | 读取失败/无读取器 → 不 spawn CLI，直接 `finish(error, ATTACHMENT_FAILED)`。 |
| 会话/增量 | 图片只随新消息增量携带；OpenCode 会话历史本身保留图片（实测第二轮不带 `--file` 仍答出上一轮截图内容），所以不重发历史图片，也不额外改 `sentCount` 语义。会话失效重建/全量重放时按增量全量重新附带历史图片（`sentCount=0`）。辅助调用（`purpose`）走无绑定路径，同样支持附件但不触碰账本。 |

未改动：`imageRequestTarget` 仍原样透传宽高与字节上限；`imageRequestPricing` 仍返回 `undefined`。

## 能力来源的边界（是否严格按 OpenCode 模型定义）

- **OpenCode 的模型目录（models.dev 缓存 `~/.cache/opencode/models.json`）里有定义的模型**：
  按定义的 `modalities.input` 判定（含 `image` 才声明 image）——这是 OpenCode 自己的模型能力定义。
- **缓存里没有的模型**（如 `opencode/mimo-v2.6-flash-free`、`deepseek-v4.1-flash-free`、
  `muse-ember-1.1-free`）：从 OpenCode 网关清单
  `https://opencode.ai/inference/v1/models` 的 `modalities.input` 判定（`image/*` 归一为 `image`）；
  2027-01-01 实测三者都含 image。该清单同时补全 `limit.context`：`muse-ember-1.1-free` 为 1048576，
  `mimo-v2.6-flash-free` / `deepseek-v4.1-flash-free` 为 200000。模型目录仍以 `opencode models` 为准，
  用户在 OpenCode 后台关闭的模型不会被加回；目录里的付费/免费模型通用补全。
- 两处都没有的模型才按**未知即图文放行**（`withInputModalities()` 默认 `["text","image"]`）并回退 20 万窗口；
  `withInputModalities()` 旧接口保留，新路径用 `withModelMetadata()`。
- 如需严格按目录定义：把未知缺省改为 `["text"]`；目前未加配置覆盖项。

## 设置面板模型标记

- `readModelSettingsState()` 返回的 `models[]` 已带 `inputModalities`（`loadCatalog()` 的所有路径都经
  `withInputModalities()` 补齐）；`client.js` 在模型行名称后，若 `inputModalities.includes("image")`
  则渲染 `.obm-vision` 徽标（zh「图片」/ en「Image」，title「支持图片输入」）。样式走主题 token。

## 实测记录（OpenCode v2.7.0 / DSH 0.4.0-rc.1）

- `opencode run --standalone --model opencode/<free> --format json --auto --file docs/screenshots/oc-bridge-panel.png`：
  `mimo-v2.6-flash-free`、`deepseek-v4.1-flash-free`、`muse-ember-1.1-free` 都能准确描述截图中的 OC-bridge 面板。
- 两次 `--file` 传同一文件：模型正常回答「是同一张」。
- 会话记忆：首轮 `--file` 问主色调（答「黑色」），第二轮 `--session <id>` 不带 `--file` 问标题名称（答「OC-bridge」）。
- 用真实 DSH 0.4.0-rc.1 `Cordis + LlmRuntime` 加载本插件 adapter，发一条带 image block（`attachmentId: att_test_1`）
  的 `createUserMessage`：`prepareCall` 返回 `inputModalities: ["text","image"]`，`adapter.readAttachment` 被调用 1 次，
  `--file` 路径在 CLI 运行期存在，模型返回对截图的准确描述，finish `stop`，`%TEMP%` 下 `ocbridge-img-*` 前后均为 0（已清理）。
- 单测：新增 prompt/附件/模态用例后共 262 条，连续两轮全绿。
