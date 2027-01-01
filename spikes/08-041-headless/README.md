# Spike 08：DSH 0.4.1-alpha.1 headless 兼容性验证（v2 桥接 + mock ACP）

验证 v2 插件 `lib/index.js` 在 **DSH 0.4.1-alpha.1**（独立完整安装 `D:/SYSTEM/Temp/opencode/dsh041-full`）的 headless profile 下端到端工作。ACP 侧用 mock 脚本（`mock-acp-041.mjs`），不依赖 OpenCode 模型额度；DSH 侧是真实 0.4.1 宿主（无 auto-review 插件、`DSH_PERMISSION_MODE=danger-full-access`）。

## 做法

- 临时 `DSH_HOME=D:/SYSTEM/Temp/opencode/bridge-next-041/home`，`node <dsh041>/lib/bin.js --profile headless --dump-config` 生成 headless profile。
- `patch.yml`（`--patch` 叠加）：`agent-default-model` 改为 `opencode-bridge-next/opencode/deepseek-v4.1-flash-free`；insert `bridge-next-041` 行加载 `C:/Users/Semidio/Documents/dsh-opencode-bridge-next/lib/index.js`，`opencodeBin` = 自带 Node，`acpArgs` = `mock-acp-041.mjs`，`diagnosticsFile` = `results/diagnostics.log`，`providerId` = `opencode-bridge-next`。
- 运行：`DSH_HOME=... DSH_TELEMETRY_DISABLED=1 DSH_PERMISSION_MODE=danger-full-access MOCK_ACP_LOG=... node <dsh041>/lib/bin.js --profile headless --patch patch.yml --json "hello from headless 041"`。
- `mock-acp-041.mjs` 收到 `session/prompt` 后：MCP `initialize/tools/list/tools/call(run_code)` → 程序 `inspect` + `await tools.write(results/mock-write-041.txt)` + `inspect` → 输出 `041-MOCK-RESULT: <tool output>` 并 `end_turn`。

## 结果（`results/`）

- headless 输出完整 JSON 事件流：`step_start(1)` → `tool_call(run_code, call_opencode_3069a2ce01bc7ee0)` → `tool_result`（含 `041_PROMPT hello from headless 041`、`041_KEYS [...]`、`041_DONE`）→ `step_start(2)` → 文本 `041-MOCK-RESULT: ...` → `step_end`（usage 11/7/18）→ `turn_end(completed)` → `final`。
- `results/mock-write-041.txt` 内容 `written-by-dsh-root-run-code-via-mock-acp`：嵌套 `tools.write` 在 0.4.1 的 PTC root `run_code` 下真实执行成功。
- `results/diagnostics.log`：`turn-start variant=agent model=opencode/deepseek-v4.1-flash-free` → `mcp-listening` → `acp-session-created(modes: [build, dsh])` → `acp-mode-set` → `yield-root-run-code` → `turn-continue(isError=false)` → `acp-prompt-done` → `mcp-closed` → `acp-exit(0)` → `plugin-disposed`。
- 注意：headless profile 没有配置非桥接 provider，`session-title` 辅助请求得到 `aux-route-missing` 并以错误收尾（不影响主回合）；在桌面（deepseek-account 可用）辅助请求正常转发。

## 结论

- v2 桥接在 0.4.1-alpha.1（无 preset、默认 root 为 `run_code`）与 0.4.0-rc.2 桌面（`ptc` preset）两端均可完成：MCP 网关 → 真实 root `run_code` → 跨 step 回填 → 收尾。
- 0.4.1 headless 没有 auto-review 插件、权限模式为 `danger-full-access`，相当于「非 Auto」路径也走通（但桌面非 Auto 预设的直接复验仍待补；尝试在父会话工具调用中途切换父会话权限预设导致该工具调用挂起，不建议这样做）。
