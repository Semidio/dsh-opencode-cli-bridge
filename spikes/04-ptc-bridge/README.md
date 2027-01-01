# Spike 04：DSH 0.4.1-alpha.1 PTC 运行时与桥接网关闭环

本目录是在 `dsh-opencode-bridge-next` 方案下，对 DSH `0.4.1-alpha.1` 的 PTC 运行时、工具管线、提示词与 SDK 渲染所做的可行性验证。所有脚本与结果都在本目录，不修改现有 `dsh-opencode-bridge` / `dsh-opencode-cli-bridge` 项目。

## 结论速览

1. **`ctx.ptcRuntime` 在 0.4.1-alpha.1 是宿主级服务**（`ptc-runtime` 是 `dsh-base` 的宿主行，与 preset 无关），插件可 `inject` 或 `ctx.get` 取得。实测属性：`language=typescript`、`isolation=process`、`programFormat=scoped-repl`、`retainsState=true`、`timeout={defaultMs:120000,maxMs:600000}`、`sandboxMode` 跟随会话 sandbox 策略。
2. **插件可以用 `PtcToolRegistry` 作为库自建带白名单的 `run_code` 入口**（不 `mountRoot()`、不替换宿主 root）：注册从 `ctx.tools.getRegistration(name, agent)` 取到的白名单工具定义后，程序里的 `tools` 只包含白名单工具，`Object.keys(tools)` 实测为 `['write','pwsh']`；调用非白名单 `tools.read` 得到 `TypeError: tools.read is not a function`。
3. **嵌套调用真实进入 DSH 工具管线**：`tools/pre-execute`、`tools/result` 挂钩在嵌套 `write`/`pwsh` 调用上被触发，`agentId` 为当前 DSH 会话 agent；强制 `ask` 时 `approval/request` 被调用并记录 `approval/asked`、`approval/decided` 会话事件；`allowed-once` 放行、`rejected` 使程序收到 `ToolCallError: the user rejected tool "pwsh"`。
4. **阻断、取消与错误可透传**：异常 `code run failed (exception): Error: probe-boom`；超时 `code run failed (timeout): execution timed out during execution (800ms); retained variables were cleared`；审批拒绝见上；外部 abort `exec.signal` 时（程序忙等，或嵌套 pwsh 进行中）分别得到 `tool call aborted: execution canceled; retained variables were cleared/preserved`。
5. **`tools:ptc-only` + `tools:sdk` 可由桥接侧生成**：`registry.renderSdk({ agent })` 在写入白名单后渲染出 `sdk.txt`（5726 字符），仅声明 `tools.pwsh` / `tools.write`（通用说明中仍有一句 `inspect(await tools.read(...))` 的示例，需要桥接侧改写或接受该示例）。
6. **DSH 非工具提示词可按 section 提取**：`ctx.systemPrompt.assemble({ agent, session, scope: agent })` 返回 21 个 section（`harness:identity`、`deployment:persona-prefix`、`plan:*`、`team:policy`、`tools:*`、`tool:*`、`mcp-resource-servers`、`deployment:persona-suffix` 等）。非工具段 = 过滤 `tools:*`、`tool:*`、`mcp-resource-servers`；`{{model}}` 等变量需要调用 `renderPrompt` 或携带 `agent` 上下文才能求值。
7. **模型请求侧信息已捕获**：`GenerateOptions.messages` 首条为 system 角色，完整渲染后的系统提示词 24426 字符；`options.tools` 只有 `run_code` 一个工具 schema（3589 字符描述，含 `code`/`description`/`timeoutMs`/`sandbox_permissions`/`justification`）。若桥接直接作为 LlmAdapter 运行，这些就是生成 OpenCode 自定义 agent `system` 与 MCP 工具描述的现成来源（需剔除工具段）。

## 文件清单

- `probe-plugin.mjs` + `probe.patch.yml`：最小探针（mock LlmAdapter），让 DSH 自己把 `run_code` 当作模型工具调用，程序内调用 `tools.write` / `tools.pwsh`，验证宿主 root PTC 路径；`results-direct/` 为对应输出（含完整系统提示词 `system-28ce6abe.txt` 与 `tools-28ce6abe.json`）。
- `probe-bridge.mjs` + `probe-bridge.patch.yml`：桥接模拟探针。它在 mock 适配器的 `stream(options)` 内用 `options.sessionId` 取到 live Agent，自建白名单 `PtcToolRegistry`，以合成的 `ToolRunContext` 调用 `dsh_run_code` 入口，覆盖白名单、非白名单拒绝、异常、超时、审批允许/拒绝，并记录管线挂钩、审批请求、SDK 与提示词 sections；`results-bridge/` 为输出（`bridge-report.json`、`sdk.txt`、`system-sections.json`）。
- `results-basic/`：基础探针（只验证 `run_code` 执行与参数格式）的结果。
- `profile/`：本次使用的 headless profile 模板文件（`$DSH_HOME/profiles/headless/` 下的 `package.json`、`cordis.patch.yml` 等）。

## 复现步骤

依赖：Node `C:/Users/Semidio/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe`（v24.21.0）；DSH `0.4.1-alpha.1` 完整安装于 `D:/SYSTEM/Temp/opencode/dsh041-full`（pnpm 安装，入口 `node_modules/@deepseek-ai/dsh/lib/bin.js`）；OpenCode v2.7.0 在 `C:/Users/Semidio/scoop/shims/opencode.exe`。

1. 建临时 `DSH_HOME`（例如 `C:/Users/Semidio/Documents/deepseek-harness/dsh-opencode-bridge/_spike04/home`），首次执行 `node <dsh>/lib/bin.js --profile headless --dump-config` 会生成 headless profile。
2. 将本目录 `probe-plugin.mjs`/`probe-bridge.mjs`/patch 文件放到 `$DSH_HOME` 上一级目录（相对 `name` 按 patch 文件所在目录解析），配置中的 `outDir`、`writeTarget` 改为自己的可写目录。
3. 运行（命令行参数顺序：`--patch` 必须在 headless 应用参数之前）：
   `node <dsh>/lib/bin.js --profile headless --patch <probe-bridge.patch.yml> --approval-policy ask --json "probe bridge sim"`
   环境变量：`DSH_HOME=<临时home>`、`DSH_TELEMETRY_DISABLED=1`、`DSH_PERMISSION_MODE=danger-full-access`。
4. 查看 `results-bridge/bridge-report.json`。

### 环境注意（重要）

- 在本次会话的受限 pwsh 沙箱里运行 DSH 探针时：`workspace-write` 下 PTC worker 报 `sandbox-local: windows-acl temp grant materialization failed`；`danger-full-access` 下仍报 `spawn EPERM`（会话沙箱禁止带管道的 child_process）。最终以**不受限模式**运行探针成功。真实桌面/CLI 宿主进程不受这个嵌套沙箱限制；在 CI 或沙箱化测试环境复现时需注意。
- 探针中 `dsh_run_code` 是桥接侧自建入口名（`PtcToolRegistry` 构造参数 `name`），不是 DSH 宿主 root 的 `run_code`；`exec` 的 `token` 是合成 Symbol，`callId`/`rootCallId` 为 `call_bridge_*` 合成值。嵌套调用仍会写入 `tool/ptc-dispatch-start` / `tool/ptc-dispatch` 会话事件。
- 探针的批准流程由插件的 `approval/request` 监听器模拟应答（`allowed-once` / `rejected`），暂未在桌面 Web UI 上验证真实审批卡。

## 0.4.0-rc.2 兼容性实测

`rc2-040/` 是在本机桌面版 DSH 0.4.0-rc.2（app.asar 内嵌 CLI，以 Electron Node 模式启动）上运行同一份探针的输出：9 个 run 结果与 0.4.1-alpha.1 完全一致；差异仅在宿主 root 形态（0.4.0 headless root 为 native 工具集）、system sections 数量（19 vs 21）与 preset/roster。详见 `docs/FINDINGS.md` 第 5.6 节。

## 真实桌面宿主测试

`desktop-probe/` 记录在正在运行的桌面应用（0.4.0-rc.2，Electron）中通过 HMR 热加载探针插件的实测：真实 ptc preset 作用域、33 个系统 sections、真实审批卡（`allowed-once`）通过；但发现 **Auto 权限预设下的 auto-review 会拒绝桥接式嵌套工具调用**（`pending root call is missing or ambiguous`），这是 v2 架构需决策的关键限制。详见 `desktop-probe/README.md` 与 `docs/FINDINGS.md` 第 5.7 节。
