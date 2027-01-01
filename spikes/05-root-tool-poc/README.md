# Spike 05：LlmAdapter 真实 DSH root tool call PoC（真实桌面 0.4.0-rc.2）

本目录验证「改造接入方式，让嵌套调用挂在真实 DSH root tool call 之下」的最小可行形态（A1）。
测试在正在运行的真实桌面宿主（`DeepSeek Harness.exe`，DSH 0.4.0-rc.2，profile `desktop`，pid 32004）中通过 `$DSH_HOME/profiles/desktop/cordis.patch.yml` 热加载临时插件完成。测试结束后探针插件行已移除，profile patch 已恢复（与 `results/cordis.patch.backup.yml` 一致）。

## 做法

- `poc-adapter-plugin.mjs` 临时插件（row id `spike05-root-tool-poc-v1`）做四件事：
  1. 注册虚拟 LlmAdapter provider `spike-poc`（模型 `mock-1`）；
  2. 注册临时工具 `spike_root_tool_poc`，通过 `ctx.get("subagents").startActivation({ provider: "spawn", childId, label, prompt, parent: exec.agent, agentOptions: { provider: "spike-poc", model: "mock-1" }, signal: exec.signal, delivery: "caller" })` 创建真实本地可继续子 Agent 会话；
  3. 子 Agent 创建后对其 `agent.ctx.tools.restrict({ allow: ["write","pwsh"] })`（白名单试验）；
  4. 在 `agent/created`（global）和 start 后立即 restrict。
- 子 Agent 的真实会话 preset=`ptc`、permission=`auto`、approval=`never`、sandbox=`danger-full-access`。DSH 的 ReactLoop 调用 adapter `stream()` 时，adapter **yield 真实的 `run_code` tool-call 块**（`block-start` blockType=`tool-call` → `tool-call-delta` → `block-end` → `finish: { kind: "tool-calls" }`），DSH 将其作为真实 root tool call 执行（真实 PTC 程序，`{ code, description }` 参数），下一 step adapter 收到 `role: "tool"` 的真实工具结果（`toolMessages`）后再产出最终文本。
- adapter 的辅助请求（`options.purpose === "auto-review"`）不是自己回答，而是**转发给真实 provider**（本机 `deepseek-account/deepseek-flash`，reasoningEffort high，`ctx.llm.stream(forwarded)`），成功完成 Auto 审查。

## 实测结果（完整见 `results/poc-report.json`）

1. **A1 形态成立**：真实桌面 `ptc` preset + `Auto` 权限预设下，adapter 在第一次 `stream()` 调用 yield 真实 `run_code` tool-call（`id=call_poc_...`），DSH 执行真实 PTC 程序并回到 adapter；第二次（工具结果之后）adapter 输出最终文本 `POC-DONE`。共 3 次 adapter 调用（第 2 次是 `purpose="auto-review"` 辅助请求）。
2. **auto-review 通过**：子 Agent 的程序内 `tools.write`（白名单内）被 auto-review 审查，审查请求进入 adapter 后转发给真实 DeepSeek 模型，审查通过后文件 `results/poc-written.txt` 被写出（内容 `written-by-poc-root-run-code`）。这说明：
   - 由 adapter yield 的真实 root `run_code` 完全满足 auto-review 的「pending root call」要求；
   - 辅助 `purpose` 请求必须由桥接转发给非桥接 provider（模式已验证）；
   - 真实桌面 Auto 预设下，桥接的嵌套 DSH 工具调用可以正常运行。
3. **白名单泄漏**：`restrict({ allow: ["write","pwsh"] })` 生效（`POC_KEYS` 只含 `pwsh`,`write`,`cua`，`read` 等被过滤），但 0.4.0-rc.2 的 `@deepseek-ai/dsh-cua` 通过 `createScope(agent.ctx, agent)` 把 `cua` 注册在 agent 作用域的 own layer，`tools.restrict` 只过滤继承工具（inclusion），因此 **`cua` 仍然出现在 PTC `tools` 绑定中**。需要在实现中解决：包装程序限制 `tools` 可见键、或换子 Agent 预设、或按 DSH 版本处理。

## 关键结论

- 跨 DSH step 保持 ACP/OpenCode 会话是可行的：adapter 每次被调用时读取同一个外部会话状态（在 `stream()` 外维护），按「外部 Agent 调工具 → yield 真实工具调用 → DSH 执行 → 下一 step 继续」循环。
- Auto 预设不再是障碍；不要走「LlmAdapter 内部自己建 registry 执行嵌套工具」的旧路（Spike 04 的失败模式），必须让 DSH 自己执行。
- 辅助请求（`purpose` 非空，如 auto-review / title / compression）绝不能进入桥接自身递归：转发给 `agentDefaultModel` 或第一个非桥接 provider 的真实模型（参考 dsh-agent-bridge 的做法）。

## 遗留

- 白名单边界的强制实现（cua 泄漏）——见 `docs/OPEN-QUESTIONS.md` 与后续实现。
- 真实模型（非 mock）驱动 OpenCode 的 ACP 全链路、审批映射、多 step 取消/清理，在项目实现阶段完成。
