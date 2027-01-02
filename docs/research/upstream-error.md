# OpenCode 上游错误透传到 DSH（2027-01-01）

> 关联版本：`0.1.15`（最终正式版，由 `0.1.15-rc.1` 转正）。用户现场：OpenCode 免费模型额度用尽返回 HTTP 429，DSH 里只看到
> `Upstream model error` / `UPSTREAM_ERROR`，看不到真实原因与可再次尝试的冷却时间。

## 现象与真实事件

OpenCode v2.7 的 `type:"error"` 事件（用户实机）：

```json
{"type":"error","timestamp":1798791274308,"sessionID":"ses_d2faf6ebbffefMW29fpXFn333P","error":{
  "type":"provider.free-limit",
  "message":"Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
  "status":429,
  "response":{"body":"{\"type\":\"error\",\"error\":{\"type\":\"FreeUsageLimitError\",\"message\":\"Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go?utm_source=gateway&utm_medium=refusal&utm_campaign=free-limit\"}}"},
  "retryAfterMs":4190000}}
```

`retryAfterMs=4190000` ≈ 1 小时 9 分 50 秒。

根因：

1. `src/map-events.ts` 收到 `type:"error"` 只产出 `{ code:"UPSTREAM_ERROR", message:"upstream error" }`，
   丢弃了整个 `error` 对象；
2. `src/to-dsh-chunks.ts` 的 `toFailure(code)` 只查静态文案表，DSH `LlmFailure.message` 被写成
   `Upstream model error`，没有 `status` / `providerRetryAfterMs`；
3. 诊断里也没有记录上游错误详情。

## 修复

- **白名单提取**（`src/upstream-error.ts`）：只读取 `error.type`、`error.message`、`error.status`、
  `error.retryAfterMs`；仅当外层缺 `message`/`type` 时解析 `response.body` 内层错误。
  ANSI/控制字符清洗、message 上限 1000 字符、type 上限 100 字符；`status` 必须为 100–599 整数，
  `retryAfterMs` 必须为 >0 有限数，非法值丢弃。不转发 headers/request/整段 payload，旧式
  `error.data` 任意内容仍不搬运（旧式样本继续只报 generic，避免把任意上游 payload 带进会话）。
- **桥级事件**：`code` 仍为 `UPSTREAM_ERROR`（`runCliBridge.errorCode` 不变），新增可选
  `upstream: { type?, message?, status?, retryAfterMs? }`，并产出 `{ kind:"upstream-error", error }`
  诊断（写入 `diagnostics.log`）。
- **DSH 失败对象映射**（`src/to-dsh-chunks.ts`）：

  | 上游情况 | `failure.code` |
  |---|---|
  | HTTP 429 / `rate-limit` / `free-limit`（含 `FreeUsageLimitError`） | `RATE_LIMIT` |
  | HTTP 5xx | `SERVER` |
  | 其他带 `error.type` 的错误（如 `provider.no-route`） | 保留 `error.type` |
  | 无 type / 旧式无结构错误 | `UPSTREAM_ERROR` |

  `failure.message` 使用上游真实说明；若 code 与上游 type 不同或带 status/冷却，追加括号详情：
  `Free usage limit reached. ... (provider.free-limit; HTTP 429; retry after 1h 9m 50s)`。
  同时透传 `failure.status` 与 `failure.providerRetryAfterMs`。

## DSH 宿主的实际使用（0.4.0-rc.1 asar 核对）

- `dsh-llm` 的 `LlmFailure` 校验：`message`/`code` 非空字符串；`status` 可选且为 100–599 整数；
  `providerRetryAfterMs` 可选且为 >0 有限数。桥的输出满足这些约束。
- DSH 聊天界面 `dsh-client-ui-chat` 的 `TurnErrorItem` 会渲染 `failure.message` 与 `failure.code`
  （`code` 单独显示在 `<code>` 区域）；`providerRetryAfterMs` 不直接在聊天里显示，因此桥把冷却时长
  也写进可见 message。
- DSH `dsh-llm-retry` 只在 `failure.code ∈ retryableCodes` 时重试。适配器当前策略：
  `maxRetries: 1`、`retryableCodes: [RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT]`、
  `maxDelayMs: 3000`。当 `providerRetryAfterMs > maxDelayMs` 时，`normal` 模式直接结束不再自动重试，
  因此本次 4,190,000ms 的冷却不会被 DSH 挂起 70 分钟等待，而是立即把错误和冷却提示展示给用户；
  若冷却 ≤3s 或未给出，429 最多自动重试一次。

## 验证

- 单测：新增用例覆盖 v2.7 样本结构化提取、`response.body` 内层回退、非法 status/retry 丢弃、旧式
  payload 仍不搬运、DSH 映射（429→RATE_LIMIT / 5xx→SERVER / 其他 type）、冷却文案格式、fake CLI
  端到端 `streamDshChunks` 与 adapter 终结摘要记录 `RATE_LIMIT`；全量 280 条连续两轮全绿。
- 真实 OpenCode CLI（2027-01-01 16:26 现场仍是 429）：`streamDshChunks` 返回
  `{"kind":"error","failure":{"message":"Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models. (provider.free-limit; HTTP 429; retry after 1h 12m 14s)","code":"RATE_LIMIT","status":429,"providerRetryAfterMs":4334000}}`，
  并产出 `upstream-error` 诊断；同一探针用不可用模型 `opencode/big-pickle` 返回真实
  `Model unavailable: opencode/big-pickle` 与 code `provider.no-route`。
- 安装 `0.1.15-rc.1` 后，真实 DSH 0.4 `Cordis + LlmRuntime` 调用已安装 adapter 发真实 OpenCode 请求：
  chunk 序列 `["usage","finish"]`，finish 为
  `{"kind":"error","failure":{"message":"... (provider.free-limit; HTTP 429; retry after 1h 5m 45s)","code":"RATE_LIMIT","status":429,"providerRetryAfterMs":3945000}}`，
  运行时接受并原样保留全部字段。
- 安装核对：desktop profile 为 `0.1.15-rc.1`，6 个核心 `lib` 文件（含 `upstream-error.js`）哈希与
  项目一致；`diagnostics.log` 出现 `BRIDGE_LOADED build=0.1.15-rc.1-2027-01-01.1`。
- 受上游免费额度 429 限制，正常对话的真实 CLI 集成测试无法在 rc.1 当天完整复跑；桥接层用真实
  429 事件、fake CLI 单测与真实 DSH runtime 覆盖。
- **最终版 `0.1.15`（2027-01-02）复验**：上游免费额度恢复后，真实 OpenCode CLI 正常返回
  `finish=stop` / `"OK"`；不可用模型仍返回 `provider.no-route` 与真实 message；真实 CLI 集成测试
  `9/9` 全通过；安装 `0.1.15` 后真实 DSH 0.4 runtime 用已安装 adapter 返回完整
  `block-start/reasoning-delta/text-delta/usage/finish(stop)` 流。desktop profile 为 `0.1.15`，
  6 个核心 `lib` 哈希一致，`diagnostics.log` 出现 `BRIDGE_LOADED build=0.1.15-2027-01-02.1`。
