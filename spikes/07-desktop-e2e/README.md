# Spike 07：v2 桥接插件真实桌面端到端（mock ACP）

在正在运行的真实桌面宿主（DSH 0.4.0-rc.2，profile `desktop`，`ptc` preset + `Auto` 权限预设）中，通过临时 profile patch 热加载**本仓库构建产物 `lib/index.js`** 与探针插件，验证 v2 桥接（`dsh-opencode-bridge-next` 插件本体）的主链路。ACP 侧用 `mock-acp-e2e.mjs` 模拟 OpenCode（不依赖模型额度），但它走完整的 ACP JSON-RPC + MCP HTTP 网关 + DSH 真实 root `run_code` 执行 + auto-review 链路。

## 做法

- profile patch 追加两行（`results/cordis.patch.backup.yml` 为测试前备份，测后已恢复）：
  - `bridge-next-e2e-v1`：`name` 指向 `C:/Users/Semidio/Documents/dsh-opencode-bridge-next/lib/index.js`，config `{ providerId: opencode-bridge-next, opencodeBin: <node.exe>, acpArgs: [spikes/07-desktop-e2e/mock-acp-e2e.mjs], exposeVariants: [chat], diagnosticsFile: results/diagnostics.log }`；
  - `spike07-e2e-probe-v1`：探针工具 `spike_e2e_probe`，用 `subagents.startActivation({ provider: spawn, agentOptions: { provider: opencode-bridge-next, model: opencode/deepseek-v4.1-flash-free }, delivery: caller })` 创建真实本地子 Agent；
- `mock-acp-e2e.mjs`：收到 `session/prompt` 后走 MCP `initialize`/`tools/list`/`tools/call(run_code)`（程序由 mock 生成：`inspect` 输出 + `await tools.write(...)` 写入 `results/mock-write.txt`），拿到 MCP 结果后发 `agent_message_chunk`（含 `E2E-MOCK-RESULT`）并以 `end_turn` 结束。
- 桥接侧实际流程：DSH 调 adapter.stream → 启动 MCP 网关 + ACP 进程 → `session/new(cwd, mcpServers:[dsh http])` → `set_config_option(model)` → `set_mode(dsh)` → `session/prompt` → 网关收到 `tools/call run_code` → adapter yield **真实 DSH `run_code` tool-call**（`call_opencode_...`）→ DSH 执行真实 PTC 程序（其中 `tools.write` 触发 Auto 预设的 auto-review）→ 下一 step adapter 收到 tool 结果并回填 MCP 响应 → mock 输出结果文本 → adapter 以 `finish: stop` 结束。

## 结果（`results/e2e-report.json`、`results/diagnostics.log`）

- 子 Agent 结果：`stopReason: completed`，输出文本含 `E2E-MOCK-RESULT: ...` 与 `E2E_DONE`；`results/mock-write.txt` 内容 `written-by-dsh-root-run-code-via-mock-acp`。
- 诊断日志关键序列：`turn-start`（agent 变体）→ `mcp-listening` → `acp-session-created`（modes 含 `dsh`）→ `acp-mode-set` → `mcp-rpc initialize/tools/list/tools/call` → `yield-root-run-code`（callId `call_opencode_44801c5ed583c053`）→ `aux-forwarded purpose=auto-review → deepseek-account/deepseek-flash` → `turn-continue`（tool 结果，isError=false）→ `acp-prompt-done stopReason=end_turn` → `mcp-closed` → `acp-exit code=0`。
- 证明：**v2 插件在真实桌面 `ptc` + Auto 预设下主链路成立**：MCP 网关 → ACP 流 → 真实 root `run_code` → auto-review（辅助请求转发）→ 跨 step 回填 → 回合收尾干净退出；白名单包装在本 case（agent 变体 all）未触发；下一步用真实 `opencode acp` 与真实模型复验。

## 备注

- 复测时 profile 里旧 `opencode-bridge-next` 行已被移除；lib 改动后需换新 row id 或重载 probe 才能让宿主重新加载模块。

## 真实 OpenCode ACP 复验（2027-01-01）

- 同一 profile 行把 `opencodeBin` 换成真实 `C:/Users/Semidio/scoop/shims/opencode.exe`（`acp` 默认参数），模型 `opencode/mimo-v2.6-flash-free`，真实宿主运行结果（`results/real-diagnostics.log`）：
  - `catalog-loaded count=31`（真实 `opencode --standalone models` 成功）；
  - ACP 进程启动、MCP 网关监听 1431；`server/discover`（桥接按 MCP 规范返回 -32601，OpenCode 回退 `initialize`）、`initialize`、`tools/list`、`prompts/list` 均正常；
  - `session/new` 成功：`sessionId=ses_d2ebaec35ffeB02Nx7mP3ORvaL`，`modes=["build","plan","dsh"]`（受控自定义 agent `dsh` 生效）、`configOptions=["model","effort","mode"]`；
  - `set_mode(dsh)` 成功；随后 `session/prompt` 返回 `Internal error: Free usage limit reached...`——**被 OpenCode 账号免费额度阻塞**，不是桥接错误。
- 结论：真实 OpenCode 的隔离配置/自定义 agent/模式/模型设置链路在桌面宿主里成立；真实模型工具调用级 E2E 待配额可用或接入 provider 后补跑（`spikes/03-config-isolation/matrix.mjs` 同因）。

## 第二轮验证（2027-01-01）：chat 变体白名单 / 非 Auto 权限预设

- **chat 变体（Auto 预设）**：`args.model = opencode/deepseek-v4.1-flash-free@chat` → 诊断显示 `variant=chat`、`wrapped=true`（程序前置白名单包装）；mock 程序的 `tools.write` 抛 `TypeError: tools.write is not a function`，DSH tool result `isError=true` 回传 MCP，OpenCode 正常 end_turn（`results/e2e-report-chat.json`、`results/diagnostics-round2.log`）。
- **非 Auto 权限预设（桌面）**：探针在 `agent/created` 监听器内把目标子 Agent 会话预设从 `auto` 切到 `danger-full-access`（`before:auto → after:danger-full-access, approval:never`，在子 Agent 首次模型调用前完成，不触碰父会话）。结果：子 Agent `permission=danger-full-access`；完整链路完成（`tool_call → tool_result(isError=false) → step2 → turn_end completed`），嵌套 `tools.write` 成功写出文件；诊断中**没有** `aux-forwarded purpose=auto-review`（Auto 审查未参与），证明非 Auto 预设路径在真实桌面同样成立（`results/e2e-report-nonauto.json`、`results/diagnostics-round3.log`）。
- 经验：不要在工具调用执行中途切换**父**会话权限预设（该工具调用会挂起）；在 `agent/created` 里切换子会话预设是可靠做法。

## 第五轮（2027-01-02 10:4x）：真实 OpenCode 模型 E2E 通过

- 使用 `deepseek/deepseek-flash`（OpenCode 隔离环境从复制的 `auth.json` 导入 DeepSeek 凭据）：子 Agent `e2e-7a7b477e-…` 输出 `REAL2-DONE`，`stopReason: completed`；`results/real-write-2.txt` 内容 `real-opencode-model-via-dsh-root-run-code`。
- 诊断 `results/real2-diagnostics.log`：真实模型调 MCP `dsh_run_code`（多次 `mcp-rpc tools/call` → `yield-root-run-code` → `turn-continue`，中间 auto-review 辅助请求转发 `deepseek-account/deepseek-flash`），DSH 执行真实 root `run_code`，嵌套 `tools.write` 成功；最终 OpenCode `end_turn` → `acp-exit 0`。
- `opencode/*` 免费模型在短时间多次探测后会报 `Free usage limit reached`（CLI 同样如此），与桥接无关；真实使用建议选已配置凭据的 provider 模型。
