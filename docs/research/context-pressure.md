# 上下文压力误判：DSH usage 口径与 OpenCode 多 step 累计（2027-01-01）

> 关联问题：`修复模型切换压缩失败`（0.1.14-rc.1 先补了 `context.contextWindow`），
> 随后用户报告「任何对话现在都只能使用 `opencode-bridge/opencode/deepseek-v4.1-flash-free` 完成一轮，
> 第二轮报 `summarization input of about 2445166 tokens leaves fewer than 16384 output tokens in the
> 200000-token context window of opencode-bridge/opencode/deepseek-v4.1-flash-free`」。

## 现象与第一层原因（0.1.14-rc.1）

- DSH `compaction-basic` 在模型切换/每步压力检查时调用 `ctx.llm.resolveModelInfo()`，要求
  `info.context.contextWindow`；缺失时抛
  `no context capacity for <provider>/<model>; configure contextWindow on that adapter model`。
- 0.1.14-rc.1 让 `resolveModel()` 返回 `context: { contextWindow }`（models.dev `limit.context` 或默认 200000），
  这个错误消失。

## 第二层原因（本次修复）：usage 被跨内部步骤累加

- 一个 DSH 回合对应一次 `adapter.stream()`；OpenCode 在**一轮内部可能执行很多 step**（工具调用/推理/最终回答），
  每个 `step_finish` 携带该 step 的 `tokens` 增量。
- 旧实现 `OpenCodeEventMapper` 默认 `usageMode: "sum"`，把这轮所有 step 的 usage 累加后交给 DSH。
- DSH `dsh-token-meter` 的 `measure()` 用最近一次成功回复的 usage 作为上下文压力基线：
  `usageTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens`，且当它不低于估算值时直接采信。
- 实机会话 `session-929f92af-7c62-4cee-8c99-ecfadc1fa0f3`（对应 OC 会话
  `ses_d33d5cd97fferJyTWdhnzE7cYm`）第 5 轮记录：

  ```text
  桥回传 usage: inputTokens=355621  outputTokens=35068  reasoningTokens=19542
                cacheReadTokens=11286016  totalTokens=11696247
  DSH 记录的 assistant usage 同样为 totalTokens=11696247
  DSH 下一步压缩报错：
  summarization input of about 11676705 tokens leaves fewer than 16384 output tokens
  in the 200000-token context window of opencode-bridge/opencode/deepseek-v4.1-flash-free
  ```

  `355621 + 11286016 + 35068 = 11676705`，与报错的 summarization input 完全一致，
  说明 DSH 的摘要输入放大系数正是被这个虚高的 usage 基线推高的。
- 导出该 OC 会话核对：217 条内部 assistant 消息；最后一步的 tokens 为
  `input=1243, output=470, reasoning=564, cache.read=111104`（约 11.3 万，而不是 1169 万）。
- 结果：任何经过较长内部工具回合的桥模型，下一轮都会被 DSH 误判为上下文爆炸；模型切换时
  `compactPressure` 直接报 `Cannot switch ... context compaction failed: summarization input ...`，
  表现为「只能用一轮」「只能换回别的 provider」。

## 修复

- `src/map-events.ts`：`OpenCodeEventMapper` 的 `usageMode` 默认从 `"sum"` 改为 `"last"`。
  - DSH 侧只看到最后一个内部 step 的 usage（真实当前上下文压力）；
  - `usageMode: "sum"` 保留为显式选项（整轮 API 消耗统计）；
  - 单元测试覆盖默认 last、显式 sum、finish 事件 usage、v2 缺 `tokens.total` 回算。
- `src/model-modalities.ts` / `src/catalog-store.ts`：models.dev 缓存缺失或缺少 `limit.context` 的模型，
  从 `https://opencode.ai/inference/v1/models` 的 `limit.context` / `modalities.input` 补全
  （10 分钟成功 memo、60 秒失败 memo、8 秒超时、失败降级不阻塞目录）。
  - 2027-01-01 实测：`mimo-v2.6-flash-free` 200000、`deepseek-v4.1-flash-free` 200000、
    `muse-ember-1.1-free` 1048576；三者 `modalities.input` 都含 image/*。
  - 目录仍以 `opencode models`（用户未在 OpenCode 后台关闭的模型）为准；inference 清单仅补元数据，
    不把被关闭/不可路由的模型重新暴露。`opencode models` 之外但清单里有的模型（如 `big-pickle`）
    经 CLI 实测 `Model unavailable`。
  - `resolveModel` 使用完整目录（`resolveModelEntries`），被设置面板过滤掉的模型仍能解析到真实能力。
- 文档：`docs/CLI-BEHAVIOR.md` §12.1 更新 usage 口径说明。

## 验证

- 单测：`npm test`（tsc + client build + 273 条）连续两轮全绿。
- 真实 `opencode run`：三个动态免费模型各自两轮续聊、同一 DSH 会话 `deepseek → mimo → deepseek` 切换、
  压缩辅助调用后继续对话，均 `finish=stop`（0.1.14-rc.2 构建前的桥接层验证）。
- 真实 CLI 多 step 回合（读取文件后回答）：`streamCliBridge` 的最终 usage 为最后一步的值，不再累加。
- 安装 rc.2 后设置面板数据：三个模型 `contextWindow` 分别为 200000 / 200000 / 1048576，
  `inputModalities` 均含 image；诊断日志出现 `BRIDGE_LOADED build=0.1.14-rc.2-2027-01-01.1`。
- 用户实机验收（0.1.14-rc.2）：旧会话切回 bridge 模型后续聊两轮，首轮 `promptChars=152269` 新建 OpenCode
  会话，次轮 `promptChars=1861` 复用同一会话；DSH 记录首轮 usage `totalTokens=65082`
  （最后一步，4 个内部 step 累加会是 251,472）；OpenCode 导出确认历史消息与首轮助手回复完整保存并被第二轮取回。
- 安装正式版 0.1.14 后核对：版本号 `0.1.14`，`lib/*.js` 哈希与项目构建一致，诊断日志出现
  `BRIDGE_LOADED build=0.1.14-2027-01-01.1`。

## 备注

- `OpenCode` 的 free usage limit（`Free usage limit reached`）是另一个独立问题：上游免费额度用尽时
  桥会如实返回 `UPSTREAM_ERROR`，与本修复无关；额度恢复后同一会话可继续。
- DSH 的 `tokenMeter` 把 usage 当上下文压力是宿主语义；桥无法改宿主，只能按此口径回传最后一个 step 的 usage。
  代价是 DSH 的用量/费用统计只反映最后一个内部 step，不含 OpenCode 内部所有 step 的累计消耗。
