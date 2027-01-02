# dsh-opencode-bridge-next 可行性测试现状与发现（Spike 01–04）

> 更新时间：2027-01-01（Asia/Shanghai）。范围：继续既定方案的前期可行性测试，不改动现有 `dsh-opencode-bridge` / `dsh-opencode-cli-bridge` 项目。所有新增内容位于 `C:/Users/Semidio/Documents/dsh-opencode-bridge-next`。

## 0. 已定方案摘要（继承自前期规划）

- OpenCode v2.7.0 纯净运行时，通过 `opencode acp` 接入；**每 DSH 回合一个临时 ACP 进程**，回合结束/取消关 stdin 退出，下一回合重新 spawn 并用 `session/resume(sessionId, cwd, mcpServers)` 续接；首轮 `session/new`。
- 桥接插件统一用 **MCP 单工具网关**：服务名 `dsh`，工具名 `run_code` → OpenCode 模型看到 `dsh_run_code`；PTC 程序内嵌套调用回到 DSH 工具管线（审批/沙箱/审计）。
- 只保留三种 PTC 变体：`agent`（默认）、`chat`（可选）、`minimal`（隐藏）；`standard`/`cordis`/`legacy-native` 不设桥接变体。变体仅在会话创建时固定并写入账本。
- OpenCode 侧：自定义 primary agent `system` = DSH 非工具提示词；`tools:ptc-only` + 按绑定集生成的 `tools:sdk` 放入 `dsh_run_code` 的 MCP 工具描述；本地只读工具保留，本地写/执行/subagent 禁用；配置来源隔离由插件运行时维护。
- 目标基线：DSH `0.4.1+`（本机开发安装仍为 0.4.0-rc.2 桌面版，测试用 0.4.1-alpha.1 独立安装）。

## 1. 测试环境

- DSH `0.4.1-alpha.1` 完整安装：`D:/SYSTEM/Temp/opencode/dsh041-full`（入口 `node_modules/@deepseek-ai/dsh/lib/bin.js`，pnpm 虚拟存储）。
- Node：`C:/Users/Semidio/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe`（v24.21.0）。
- OpenCode：`C:/Users/Semidio/scoop/shims/opencode.exe`（v2.7.0）。
- 测试临时 `DSH_HOME`：`C:/Users/Semidio/Documents/deepseek-harness/dsh-opencode-bridge/_spike04/home`（profile 目录可重生成，副本见 `spikes/04-ptc-bridge/profile/`）。
- 本会话文件沙箱：前期为 workspace-write（`dsh-opencode-bridge` 与 `dsh-opencode-cli-bridge` 可写），运行 DSH 探针时经批准切换到 danger-full-access。

## 2. Spike 01 – ACP 生命周期（已完成）

位置：`spikes/01-acp-lifecycle/`（`acp-client.mjs`、`edge.mjs`、`lifecycle.mjs` 及 `results/`、日志）。已确认：

- `opencode acp` 进程在 `session/prompt` 结束（`end_turn`）后**不会自动退出**，只在客户端关闭 stdin 时退出；因此「每 DSH 回合一个临时进程、主动关 stdin」可行，不是 OpenCode 强制行为。
- `session/resume` 不重放历史消息，适合续轮；`session/load` 会重放，不用于正常续轮；resume 要求同一 cwd/项目目录。
- `session/set_config_option` 可设 `model`/`effort`；`session/set_mode` 设 agent（自定义 primary agent 会出现在 `modes` 列表）；取消、杀进程后 resume、会话持久化均已实测。

## 3. Spike 02 – MCP 网关（已完成）

位置：`spikes/02-mcp-gateway/`（`mcp.mjs`、`results/`、`mcp-run.log`）。已确认：

- ACP `session/new` 的 `mcpServers` 支持 stdio 与 Streamable HTTP；HTTP 模式下自定义 header（Bearer token）可用。
- **命名规则**：OpenCode 暴露 MCP 工具为 `<server>_<tool>`。服务名 `dsh` + 工具名 `run_code` → 模型看到 `dsh_run_code`；若 MCP 工具本身叫 `dsh_run_code` 则得到 `dsh_dsh_run_code`（早期 mock 的教训）。
- 在 agent 权限中禁用 `execute` 后，MCP 工具会直接列出给模型而不是进入 Code Mode（避免双代码执行通道并存）。

## 4. Spike 03 – 配置/权限隔离（已完成数据整理；模型调用补跑待配额）

位置：`spikes/03-config-isolation/`（`isolation.mjs`、`matrix.mjs`、`results/iso-2027-01-01T08-49-42-586Z/`、`results/matrix-2027-01-01T09-38-34-991Z/`、`matrix-rerun.log`）。

### 4.1 隔离结论（已实测，含一处对旧笔记的更正）

隔离环境 = `OPENCODE_DISABLE_PROJECT_CONFIG=true` + 独立 `XDG_CONFIG_HOME`/`XDG_DATA_HOME`/`XDG_CACHE_HOME`/`XDG_STATE_HOME`（`auth.json` 复制到隔离 data 目录）+ `OPENCODE_CONFIG_CONTENT`（受控 agents/policies）+ 隔离 `cfg/opencode/opencode.json`（受控 MCP）。对比 `project-on`（仅 `OPENCODE_CONFIG_CONTENT`，XDG 仍为沙箱目录但不禁用项目配置）：

| 项目 | isolated | project-on |
|---|---|---|
| evil-global / evil-project 插件执行标记 | 未产生 | 全局插件产生 |
| evil MCP（全局/项目/dot） | 均未启动，count=0 | 全局 evil MCP 启动 |
| 宿主 MCP `dsh` 调用 | 14 条记录，`dsh_run_code` 调用成功 | 正常 |
| 额外 agent（evil / evil-file） | 不出现 | 出现 |
| 项目 skill `myskill` | 不可用（模型调用 skill 失败，回复 NO-SKILL） | 可用（返回 nonce） |
| 项目 `AGENTS.md` | **未注入**系统提示：模型用 glob/read 工具自己找到文件后回答（`opencode.db-wal` 中 marker 只出现在 read 工具结果里，不在 system 提示里；旧笔记说仍注入，经数据库内容核对更正） | **已注入**：模型不做工具调用直接回答 marker，db 中出现 AGENTS.md 的 instructions 条目 |
| system marker | 受控 inline agent 的 `CONTROLLED-DSH-AGENT-9f3a` | 同左（inline 覆盖了 hostile agent 文件的 system） |
| 工具面（blockedWrite 测试） | 无 shell/edit/write，回复 TOOLS-BLOCKED | 同左 |

补充：隔离后 OpenCode 本地 `read`/`glob`/`grep` 仍在，模型可以**主动读取**项目里的 `AGENTS.md`/文件（读边界不受 DSH 沙箱约束，属于已接受的取舍）；隔离只保证不自动加载/注入。

### 4.2 权限 / policies / agent 文件优先级（debug 数据）

- `opencode debug agents`：`agent-file-override` 场景下（受控 inline agent + 恶意 `agents/dsh-agent.md` 文件）得到 `system` = 受控 inline 文本，说明 inline `agents` 的 `system` 覆盖敌意 agent md 文件；但恶意定义的 `evil`/`evil-file` 额外 agent 仍会出现（未隔离时）。
- `permissions` 为有序规则数组，合并后数组包含项目/全局 hostile 追加的 `{action:"*",resource:"*",effect:"allow"}` 条目；仅靠 inline `permissions` 无法信任——必须隔离配置来源。
- `policies` 优先级（文档 `references/opencode-policies.md` 与实测合并结果一致）：**与普通设置相反，更广来源后求值并覆盖更窄来源**（managed/system > Console > 全局 `~/.config/opencode` > 项目 `opencode.json(c)` > `.opencode/opencode.json(c)`）；因此敌意全局/项目 `policies` 的 allow 会盖过 inline `policies` 的 deny。不能只靠 inline policies 锁写入口，必须 `OPENCODE_DISABLE_PROJECT_CONFIG=true` + 受控 XDG 配置目录，且唯一配置由插件生成。
- `policies` 是硬拒绝（不弹窗、二值）；`tool.use` deny 会压过 `ask` 与已保存的“Allow always”；`tool.use` allow 只能解除更早的 deny，之后仍按 agent rules 决定（见 policies 文档）。

### 4.3 仍未完成

- matrix 四个 case 的模型调用 prompt（toolCall / read / blockedWrite / question / systemMarker）在 2027-01-01 09:38 UTC 重跑时全部失败：`session/prompt failed: Internal error: Free usage limit reached`（`opencode/deepseek-v4.1-flash-free`）；因此「模型实际调 `dsh_run_code`、写入口被拒、question 工具/elicitation」这些**行为级**断言尚未补齐。debug 配置层结论已成立。待配额可用或换模型补跑 `spikes/03-config-isolation/matrix.mjs`。
- `dsh_*` 通配与逐 action 放行的最终动作名 `dsh_run_code`（server `dsh` + tool `run_code`）在 ACP 模型调用中未验证（mock 曾用 `dsh_run_code` 产生 `dsh_dsh_run_code`，最终实现需注册工具名 `run_code`）。

## 5. Spike 04 – DSH 0.4.1-alpha.1 PTC 运行时报文 / 网关闭环（本次重点，已跑通）

位置：`spikes/04-ptc-bridge/`（说明见其 `README.md`；脚本 `probe-plugin.mjs`、`probe-bridge.mjs`、两个 patch；结果 `results-direct/`、`results-bridge/`、`results-basic/`）。

### 5.1 静态事实（源码核对 + 实测）

- `ptc-runtime` 是 `dsh-base` 的宿主行（`@deepseek-ai/dsh-ptc-runtime-node`），`@deepseek-ai/dsh-tool-registry-ptc` 默认 disabled，由各 preset 子行启用；`dsh-ptc-runtime-node` 的 `NodePtcRuntime` 提供 `ctx.ptcRuntime`，`static inject = [fs, subprocess, sandbox, sandboxPolicy]`。
- `PtcRuntime` 契约（`dsh-ptc-runtime`）：`resolve(request)` + `run(spec)`；`PtcRunRequest` 含 `program`、`bindings: PtcBindingNamespace[]`、`cwd`、`timeoutMs`、`sandboxPolicy`、`signal`、`stateOwner`；`PtcBindingNamespace = { global, functions }`；结果 `PtcRunResult = { value?, output, error?, sandbox? }`，失败不 reject `run` 而是以 `error.kind` 等字段返回。
- `PtcToolRegistry`（`@deepseek-ai/dsh-tool-registry-ptc`）可直接构造（`new PtcToolRegistry(ctx, { name, config })`，传入固定 runtime 可选）；`register(tool)` 添加绑定；`get(name)` 返回入口 `ToolDefinition`；`renderSdk(toolStep)` 渲染该绑定集的 TypeScript SDK 段；`mountRoot()` 才会执行 `ctx.tools.setRoot` 并注册系统段。桥接用**非 root**实例即可拿到入口与 SDK，不会和宿主 registry 冲突。
- `dsh-tools` `ToolExecutionPipeline` 为嵌套调用提供 pre-execute/审批/guards/execute/post-execute 管线；`ptc.ts` 中每个嵌套调用以 `exec.agent`、`exec.token` 作为 `parent`、合成 `subCallId = <callId>:ptc:<n>` 调度并写入 `tool/ptc-dispatch-start`/`tool/ptc-dispatch` 会话事件。
- `dsh-agent`：`ctx.agents.get(sessionId)` 可取 `LlmAdapter.stream(options)` 中的 `options.sessionId` 对应 live `Agent`（必填 `agent.session`）。
- `dsh-system-prompt`：`ctx.systemPrompt.assemble({ agent, session, scope: agent })` 返回 `{ sections, tools, ... }`；`tools:ptc-only`（order 800）与 `tools:sdk`（order 5000）由 `PtcToolRegistry` 仅当 `toolStep` 声明了该 entry 时输出（不带 `toolStep` 的 assemble 中它们长度为 0）；`{{model}}`/`{{provider}}` 变量由 agent-loop 注册，取值 `context.modelSelection?... ?? context.agent?.options.model`，所以 assemble 上下文必须带 `agent`（或 `modelSelection`）。

### 5.2 动态实测结果（`results-bridge/bridge-report.json`）

探针 mock LlmAdapter 在 `stream(options)` 内完成整个桥接模拟（等价于真实桥接在模型请求期间收到 OpenCode 的 MCP 调用）：

- `ptcRuntime`: `{language:"typescript", isolation:"process", programFormat:"scoped-repl", retainsState:true, timeout:{defaultMs:120000,maxMs:600000}, sandboxMode:"danger-full-access"}`（sandboxMode 取自探针 env；真实环境随会话权限策略）。
- `ctx.agents.get(options.sessionId)` 返回的 agent id 与 `options.sessionId` 相同（`session-7031509c-...`，status=running）。
- `visibleTools`（宿主 root，headless 无 preset）: `["run_code"]`；`getRegistration` 对 `write`/`pwsh`/`read`/`edit` 均为 true（`bash` 无，Windows 宿主使用 pwsh）。
- 自建 registry（只注册 `write`,`pwsh`）：`bindings=[write,pwsh]`；`get("dsh_run_code")` 入口存在。
- 程序内 `Object.keys(tools)` = `["write","pwsh"]`；`tools.write` 写入测试文件、`tools.pwsh` 输出 `bridge-ok` 均成功；返回 `{logs:[...], sandbox:{mode:"danger-full-access",denied:false}}`。
- 非白名单调用：`tools.read` → 失败 `code run failed (exception): TypeError: tools.read is not a function`（未暴露即不可调用）。
- 程序异常：`Error: probe-boom` → `code run failed (exception): Error: probe-boom ...`。
- 超时：`timeoutMs:800` 配 5 秒忙等循环 → `code run failed (timeout): execution timed out during execution (800ms); retained variables were cleared`。
- 取消/中断：对传入的 `exec.signal` 在 800ms 后 `abort(new Error("probe-cancel"))`：纯程序忙等（run:8）→ `tool call aborted: execution canceled; retained variables were cleared`（AbortError）；嵌套 `tools.pwsh` 正在执行 Start-Sleep（run:9）→ `tool call aborted: execution canceled; retained variables were preserved`，对应的 `tools/result` 收到 `isError:true`（审批先被模拟应答 `allowed-once`）。
- 审批：`tools/pre-execute` 强制对 `pwsh` 返回 `{kind:"ask", reason:"Spike04 simulated approval for pwsh"}`；`approval/request` 监听器依次返回 `allowed-once`、`rejected`。结果：`approval/asked`×2、`approval/decided`×2 出现在会话事件中；第一次 pwsh 成功，第二次程序在 `await tools.pwsh` 处失败 `ToolCallError: the user rejected tool "pwsh"`。
- 管线挂钩：`tools/pre-execute` 在 `write`、`pwsh`（×2）被调用且 `agentId` 为当前 agent；`tools/result` 收到对应结果（拒绝那次 `isError:true`）。
- 会话事件摘要：`tool/ptc-dispatch-start`×3、`tool/ptc-dispatch`×3、`approval/asked`×2、`approval/decided`×2（另含 turn/step/request/header 等常规事件）。注意本探针没有外层 DSH `tool/call` 事件（外层 `dsh_run_code` 是桥接内部入口而非 DSH 模型工具调用）。
- SDK：`registry.renderSdk({ agent })` 输出 5726 字符（`results-bridge/sdk.txt`），声明只包含 `tools.pwsh`、`tools.write`；通用说明段有一句示例提到 `inspect(await tools.read({...}))`，当 `read` 不在白名单时该示例会指代不存在的绑定，建议桥接侧替换该示例文字或确保只读工具也在绑定中（产品决策）。
- 提示词 sections：21 个 section，实测名单：`harness:identity`、`deployment:persona-prefix`、`plan:policy`、`plan:status`、`team:policy`、`tools:ptc-only`、`tool:pwsh`、`tool:read`、`tool:write`、`tool:edit`、`tool:apply_patch`、`tool:glob`、`tool:grep`、`tool:jobs`、`tool:web_search`、`tool:web_fetch`、`tool:goal`、`tool:subagent`、`mcp-resource-servers`、`tools:sdk`、`deployment:persona-suffix`。非工具段可 = 过滤 `tools:*`、`tool:*`、`mcp-resource-servers`；完整原文见 `results-bridge/system-sections.json`。
- 另外直接捕获的 `GenerateOptions`：`options.messages[0]`（system）+ 完整系统提示 24426 字符（`results-direct/system-28ce6abe.txt`）、`options.tools` 仅为 `run_code` schema（`results-direct/tools-28ce6abe.json`）。系统提示中 `tools:ptc-only` 位于约 offset 99、工具 SDK 段开始于约 3191 的 `## Writing code for run_code`（具体随工具集变化，仅作定位参考）。

### 5.3 直通路径也验证过（DSH 自己的 root `run_code`）

`results-direct/`：mock 适配器发出真实 `run_code` tool-call，程序内 `tools.write` 写文件 + `tools.pwsh` 输出 `ptc-pwsh-ok`，DSH headless `tool_result` 返回 `WRITE_RESULT ... PWSH_RESULT ptc-pwsh-ok`，会话事件含 `tool/ptc-dispatch-start`×2、`tool/ptc-dispatch`×2。说明 0.4.1-alpha.1 的 PTC root 管线在 headless 宿主正常；在桥接里我们只是用自建 registry 替代 root entry 以做白名单。

### 5.4 运行环境坑与限制

- 本会话 pwsh 沙箱下运行 DSH 时：`workspace-write` 的 PTC worker 启动失败（`sandbox-local: windows-acl temp grant materialization failed ... SetNamedSecurityInfoW ... Win32 5`）；`danger-full-access` 下 `spawn EPERM`（会话沙箱对命名管道/带 stdio 管道的子进程限制）。最终经批准以**不受限 run_code / 会话 danger-full-access** 运行成功。真实宿主进程不受这个嵌套限制，但测试脚本/CI 需要在非沙箱环境或非 Windows 注意。
- 探针中 `entry.execute(args, exec)` 的 `exec` 是手动构造的 `ToolRunContext`：`{callId, rootCallId, name, arguments, agent, token: Symbol(...), signal, deferContext(){}, concludeTurn(){}}`；这依赖 `PtcToolRegistry`/`ToolExecutionPipeline` 目前导出的 API，属于「内部但可复用」接口，升级 DSH 需版本适配/回归。
- `entry.execute` 返回值只有 `{logs, outputTruncated?, sandbox?}`；程序的最终完成值（最后表达式）**不在**返回的外层 value 中（需用 `inspect(...)`/console 输出到 logs 才能被外层看到——`results-bridge` 的 run:3 返回 logs 为空）。桥接若要把结果回传 OpenCode，应渲染 logs/inspect 输出，并在 MCP 结果中给出清晰的完成/错误文本；若希望直接返回 JSON 结果，需要另行设计（例如在程序中 `inspect` 或修改输出渲染）。
- `PtcToolRegistry` 构造会自动注册 `agent/pre-step` 等监听与 `ctx.effect` 清理；按会话/变体创建多个实例时需管理 dispose，避免重复/泄漏。
- `tool/ptc-dispatch` 事件以合成的 rootCallId 写入会话；Web/桌面 UI 是否会显示为嵌套调用、是否与 OpenCode 侧 `tool_call_update` 重复展示，需要后续产品验证。


## 5.6 0.4.0-rc.2 兼容性实测（2027-01-01 补测）

本机桌面版 DSH 为 `0.4.0-rc.2`（`app.asar` 内嵌，非 0.4.1-alpha.1）。已用同一份桥接模拟探针在本机 0.4.0-rc.2 上实跑，证明「按 0.4.1 适配写的核心代码在 0.4.0 上同样可运行」。

### 运行方式

- 0.4.0 的 CLI 包位于桌面安装的 `app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`；用 Electron 的 Node 模式启动：`ELECTRON_RUN_AS_NODE=1 "C:/Users/Semidio/AppData/Local/Programs/DeepSeek Harness/DeepSeek Harness.exe" "<asar>/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js" --profile headless --patch <patch.yml> --approval-policy ask --json "probe bridge sim rc2"`，`DSH_HOME=D:/SYSTEM/Temp/opencode/dsh040-home`、`DSH_PERMISSION_MODE=danger-full-access`。
- 探针内 `PtcToolRegistry` 从宿主自身安装位置导入：`file:///C:/Users/Semidio/AppData/Local/Programs/DeepSeek%20Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-registry-ptc/lib/index.js`（Electron 的 ESM loader 可直接读 asar 内文件）。
- 结果与脚本已存入 `spikes/04-ptc-bridge/rc2-040/`（`results/bridge-report.json`、`sdk.txt`、`system-sections.json`、`probe-bridge.mjs`、patch、`profile/`）。

### 实测结果（与 0.4.1-alpha.1 对比）

- 9 个 run 结果逐条一致：run1 白名单 write+pwsh 成功且 `Object.keys(tools)=["write","pwsh"]`；run2 `tools.read is not a function`；run4 `probe-boom`；run5 800ms 超时；run6 审批拒绝 `the user rejected tool "pwsh"`；run8/run9 abort 报错同文案；approvals×3、pipeline pre-execute/result 8 条、session 事件 `tool/ptc-dispatch-start`×4、`approval/asked`×3 等与 0.4.1 完全同构。
- `ptcRuntime` 属性一致：typescript / process / scoped-repl / retainsState=true / timeout 120000–600000。
- `registry.renderSdk({ agent })` 长度同为 5726 字符（仅声明白名单工具；`tools.read` 示例句同 0.4.1）。
- 差异点（均不影响桥接核心路径）：
  - 0.4.0 headless 宿主 root 仍是 native 工具集（`visibleTools` 为 22 个原生工具，无 `run_code`），0.4.1 headless root 是 `run_code`；但 `ptc-runtime` 在 `dsh-base` 宿主行两版本都有且源码一致，桥接自建 `PtcToolRegistry` 不依赖宿主 root 形态。
  - 0.4.0 的 `systemSections` 为 19 个（无 `tools:ptc-only`/`tools:sdk`，因为宿主 root 非 PTC），0.4.1 headless 为 21 个；非工具段两者一致（`harness:identity`、`deployment:persona-prefix`、`plan:*`、`team:policy`、`deployment:persona-suffix`）。
  - 源码 diff：`dsh-ptc-runtime`、`dsh-ptc-runtime-node`、`dsh-tool-registry-ptc`、`dsh-tools`、`dsh-system-prompt`、`dsh-llm` 的 `src` 完全一致；`dsh-user-approval` 仅一处 `fiber.uid === null`→`fiber.isDisposed`；`dsh-agent`/`dsh-agent-loop` 为内部 fiber 状态 API 调整；`dsh-agent-preset-registry`/`dsh-agent-preset` 与 presets 有差异（见下）。
  - preset/roster 差异：0.4.0 的 `dsh-sdk-preset` 默认 `standard`（0.4.1 改为 `ptc`）；0.4.0 ptc preset 无 `tool-cua`/`tool-cordis`、`tool-plugin-market` 固定 disabled；web/sdk ptc preset `order` 不同。桥接不应假设宿主默认 preset 是 ptc，也不应依赖 `tool-cua`/`tool-cordis` 等 0.4.1 才进入 ptc preset 的工具（白名单按 `ctx.tools.getRegistration(name, agent)` 解析得到才注册，缺失即停用/开关关闭）。
  - `dsh-web-app/cordis.patch.yml` 等界面层行有增删（0.4.1 多了 `dsh-client-ui-*` 等），与桥接无关。

### 结论与写法建议

- **核心 PTC 接入层按 0.4.1 写即可在 0.4.0-rc.2 运行**：`ctx.ptcRuntime`、`PtcToolRegistry`（`.register`/`.bindings`/`.renderSdk`/`.get`）、`ToolRunContext`/`ToolExecutionPipeline`、`ctx.agents.get(sessionId)`、`ctx.systemPrompt.assemble`、`approval/request` 事件、`tool/ptc-dispatch` 事件两版本一致。
- 需要加的兼容保护：不依赖宿主默认 preset（0.4.0 默认 `standard`）；不假设宿主 root 是 `run_code`；系统提示词按 section 名过滤而非按数量/位置；工具白名单逐个解析注册、缺失工具静默跳过或按变体开关处理；版本差异集中在 preset/roster 与 UI 宿主层，作为能力探测/降级处理即可。
- 尚未覆盖的 0.4.0 验证：真实桌面 Web 宿主（而非 headless）下的 preset 子作用域、真实审批 answerer、以及作为 LlmAdapter 在桌面会话内嵌运行（本次是 headless mock 模型宿主）。


## 5.7 真实桌面宿主实测（0.4.0-rc.2 桌面 Web 进程，2027-01-01 补测）

本机**正在运行的桌面应用**（`DeepSeek Harness.exe`，Electron，DSH `0.4.0-rc.2`，profile `desktop`）中通过 profile patch 的 HMR 热加载临时探针插件 `spike-desktop-probe.mjs` 做了真实宿主实测（测试后已移除该行并恢复 patch 到备份内容，会话权限预设也从临时的 `workspace-write` 恢复为 `auto`）。全部脚本/结果见 `spikes/04-ptc-bridge/desktop-probe/`（`README.md`、`results/desktop-summary.json`、`desktop-report.json`、`desktop-system-sections.json`、`desktop-sdk.txt`）。

### 5.7.1 通过项

- 探针以宿主 scope 工具形式被真实桌面 `ptc` preset 会话调用（真实 `exec.agent`、`ctx.agents.get(agent.id)===agent`、presetForSession=`ptc`、agent 路由 `deepseek-account/deepseek-flash`）。
- `ctx.ptcRuntime` 在真实桌面宿主可用（typescript/process/scoped-repl/retainsState=true/120s–600s）；`ctx.systemPrompt.assemble({agent, session, scope:agent})` 在真实 preset 下返回 33 个 section（`tools:ptc-only`/`tools:sdk` 不带 toolStep 为空），新增 section 包括 `behavior:progress-updates`、`timeline:planning`、`context:file-reference`、`computer-use:dsh-cua`、`mcp-resource-servers`、`mcp:agent-hud`、`ui:deliverable-file-references`、`harness:source`、`app:web-surface` 等；`computer-use:dsh-cua` 是工具 guidance 但命名不带 `tool:` 前缀，非工具段过滤不能只看前缀。
- 自建白名单 `PtcToolRegistry`（从宿主 `app.asar` 动态导入）在同一次真实会话内：`renderSdk` 5726 字符（只声明 write/pwsh）；非白名单 `tools.read` 不可用；异常/超时透传；管线挂钩与 `tool/ptc-dispatch*` 事件产生。
- **真实审批**：在 `workspace-write`（approval=`ask`）预设下对嵌套 `pwsh` 强制 `ask`，真实桌面 answerer 产生 `approval/asked`（seq 1717，toolName=pwsh）与 `approval/decided`（seq 1718，`allowed-once`），嵌套调用执行成功。
- 在 `workspace-write` 预设下核心链路全通过：`tools.write` 写 workspace 文件 + `tools.pwsh` 输出成功，沙箱 `workspace-write; enforcement: partial`；`tools.read` 仍不可用；异常/超时透传。

### 5.7.2 关键限制：Auto 权限预设下嵌套工具被 auto-review 拒绝（影响 v2 桥接架构）

- 真实会话初始权限预设为 **`auto`**（approval override=`ask`，解析 sandbox=`danger-full-access`，`@deepseek-ai/dsh-experimental-auto-review` 生效）。
- 探针在 Auto 下通过自建 registry 发起的嵌套 `write` 调用被拒绝：
  `ToolCallError: Auto review of tool "write" failed; its body was not executed: auto-review: the pending root call is missing or ambiguous in the session log`。
- 根因（源码核对）：auto-review 的 `tools/pre-execute` 监听器仅在 `permissionPresets.current(session)==="auto"` 时生效，要求待审调用的 `rootCallId` 在当前 open step 的会话日志中对应唯一 `tool/call`、在会话 surface 的 assistant message 中有对应 tool-call 块，且嵌套 PTC 调用有匹配的 `tool/ptc-dispatch-start`。桥接在 LLM 适配器 `stream()` 内执行时（模型响应尚未落盘，没有待执行的 root DSH tool call），同样无法满足这些条件 → **Auto 预设会自动拒绝嵌套 DSH 工具调用**。
- 这意味着 v2 桥接若沿用「LlmAdapter + 流内自建 PtcToolRegistry」架构，在用户的 Auto 权限预设下不可用（被安全策略 fail-closed 拦截）。可选方向：①检测 `permissionPresets.current(session)==="auto"` 并明确提示用户切换权限预设（不作为静默降级）；②改造接入方式，让嵌套调用挂在真实 DSH root tool call 之下；③与 auto-review 集成/改造。核心工作需与用户确认方向。

### 5.7.3 实现注意

- PTC 环境互斥：真实会话 `run_code` 进行中再用同一 `exec.agent` 发起不带 `parent` 的独立 program 会报 `persistent PTC does not accept concurrent runs for one state owner`；加 `parent: {token, host: undefined}` 后按嵌套处理并改用临时环境（输出带临时环境提示）。真实桥接在模型流内无外层运行，`stateOwner=agent` 持久环境可用；但若在别的 tool 执行期间调用需注意互斥。
- `ctx.ptcRuntime.sandboxMode` getter 返回的是 `sandboxPolicy.defaultMode`（本机为 `workspace-write`），不等于会话解析后的实际策略（auto 下为 `danger-full-access`）；程序输出中的 `File sandbox:` 以会话策略为准。
- Profile HMR：同一 row id 下只改插件模块路径/版本号，配置会更新但不会重新加载新模块；需要新 row id。
- `ctx.tools.register` 的 `output.schema` 必须是原生 JSON Schema（`required:["..."]`），不能使用 `defineTool` 的 ValueSchemaSpec 风格；`approval/request` 监听器在真实桌面未能观察到请求（UI answerer 先应答），应以 `approval/asked`/`approval/decided` 会话事件为准。
- 探针工具的调用链路本身是在真实会话的外层 `run_code` 内（因此需要 `parent` 标记、外层执行期间模拟 rootCallId 不被 auto-review 认可）。真实桥接的 LlmAdapter 流内场景更贴近「无 root call」：Auto 预设问题仍成立，且 `stateOwner=agent` 可用性更好。

## 5.8 Spike 05：A1 形态真实桌面 PoC（LlmAdapter yield 真实 DSH root tool call）

目录：`spikes/05-root-tool-poc/`（`poc-adapter-plugin.mjs`、`README.md`、`results/`）。在正在运行的真实桌面宿主（DSH 0.4.0-rc.2，pid 32004，profile `desktop`）中通过 profile patch 热加载临时插件验证，测后已移除并恢复 profile。

- 插件注册虚拟 LlmAdapter provider `spike-poc/mock-1`，用 `subagents.startActivation({ provider: "spawn", ..., agentOptions: { provider: "spike-poc", model: "mock-1" } })` 创建真实本地子 Agent 会话（preset=`ptc`、permission=`auto`、approval=`never`、sandbox=`danger-full-access`）。
- **A1 成立**：adapter 在第一次 `stream()` yield 真实 `run_code` tool-call 块（`{ code, description }`）→ DSH 当作真实 root tool call 执行真实 PTC 程序 → 下一 step adapter 收到 `role:"tool"` 结果 → 输出最终文本 `POC-DONE`。跨 DSH step 的桥接状态机在结构上可行。
- **auto-review 通过**：adapter 收到的辅助请求（`options.purpose === "auto-review"`）转发 `ctx.llm.stream({...forwarded, provider: "deepseek-account", model: "deepseek-flash", reasoningEffort: "high"})` 成功完成审查；程序内 `tools.write` 被放行并写出文件。桥接必须把非空 `purpose` 请求转发到非桥接 provider（否则递归/失败）；该转发模式已验证。
- **白名单泄漏**：`agent.ctx.tools.restrict({ allow: ["write","pwsh"] })` 正确过滤继承工具（`read` 等不可见），但 `POC_KEYS` 仍含 `cua`。原因：0.4.0-rc.2 的 `@deepseek-ai/dsh-cua`（`installCuaTools`）为 `agentPreset: "ptc"` 的 Agent 通过 `createScope(agent.ctx, agent)` 在 agent own layer 注册 `cua`，`ToolsService.restrict` 明确只过滤继承/inclusion，own 注册与 inclusion 保持可见（`dsh-tools` 源码注释与实现）。实现时需用程序包装（遮蔽 `tools` 可访问键）或换子 Agent 预设/版本适配来保证白名单边界。
- 实现注意：adapter 必须在每个 DSH step 之间保持同一个外部会话/进程状态（`stream()` 之外维护），因为 DSH 会在工具调用后再次调用 `stream()`；`finish: { kind: "tool-calls" }` 结束当前 step。

## 5.9 Spike 06：白名单边界（程序包装）真实桌面验证

目录 `spikes/06-whitelist-boundary/`。真实桌面 0.4.0-rc.2、`ptc` + Auto 预设下，桥接在 yield 的 `run_code` 程序前前置包装 IIFE：读取 `globalThis.tools`，仅保留白名单函数，`Object.defineProperty(globalThis, "tools", { configurable: true, enumerable: true, writable: true, value: Object.freeze(kept) })`。

- 即使 DSH 侧 `restrict({ allow: ["write","pwsh"] })` 下 `cua` 仍被 DSH 绑定，程序内 `tools` 与 `globalThis.tools` 都只剩 `write`；`pwsh`/`cua`/`read` 均 undefined。
- 同一持久 PTC 环境的第二次 `run_code` 求值，包装再次生效（DSH 每次求值重新注入完整命名空间，包装随后收窄）；两次 `write` 都经 auto-review 通过并写出文件。
- 结论：v2 桥接采用「DSH `restrict`（能过滤的部分） + 程序前置包装（最终白名单）」双保险；包装不是抗恶意代码沙箱（PTC 程序仍可用 node API，受 DSH 进程沙箱/权限模式约束），白名单边界语义成立。

## 5.10 v2 实现与 Spike 07：真实桌面端到端（mock ACP）

项目骨架与核心实现已建立于 `C:/Users/Semidio/Documents/dsh-opencode-bridge-next`：
- `package.json`/`tsconfig.json`/`cordis.patch.yml`/`scripts/run-tests.mjs`；`src/` 下：`dsh-types.ts`（DSH 合同镜像）、`acp-client.ts`（ACP stdio JSON-RPC）、`mcp-gateway.ts`（Streamable HTTP MCP，server `dsh` + 工具 `run_code`）、`turn.ts`（跨 DSH step 的回合状态机：ACP 进程 + MCP 网关 + 等待 root run_code 结果）、`adapter.ts`（LlmAdapter：模型目录/变体解析/对话回合/辅助请求分流）、`variants.ts`（agent/chat/minimal 白名单与 OpenCode 权限/策略）、`wrapper.ts`（白名单包装）、`prompt.ts`（从 DSH system 消息的 `source.sections` 提取非工具段与 `tools:sdk` 段、新用户输入/工具结果提取）、`opencode-config.ts`（隔离 XDG + auth 复制 + 受控 env）、`catalog.ts`（`opencode --standalone models` 目录缓存 + 静态保底）、`plugin.ts`（注册 provider `opencode-bridge-next`、辅助请求转发、`session/event turn/end` 清理）。
- 单元/集成测试：`test/unit`（5 通过）、`test/integration`（mock ACP + 真实 MCP 网关 + `OpenCodeTurn`，1 通过）。

Spike 07（`spikes/07-desktop-e2e/`）：把 `lib/index.js` 以临时 profile 行热加载进真实桌面（0.4.0-rc.2，`ptc` + Auto），子 Agent model = `opencode-bridge-next/opencode/deepseek-v4.1-flash-free`，ACP 用 mock 脚本（不耗模型额度）走完整链路：
- `session/prompt` → MCP `initialize/tools/list/tools/call` → 桥接 yield 真实 root `run_code`（为 mock 生成的程序，含 `await tools.write(...)`）→ DSH 执行 PTC 程序，期间 auto-review 辅助请求被桥接转发到 `deepseek-account/deepseek-flash` 并通过 → 下一 step `turn-continue` 回填结果 → mock 输出 `E2E-MOCK-RESULT: ... E2E_DONE` → `acp-prompt-done end_turn` → 网关/ACP 清理退出（code 0）。
- 文件 `spikes/07-desktop-e2e/results/mock-write.txt` 被写出，内容 `written-by-dsh-root-run-code-via-mock-acp`；证据在 `results/diagnostics.log`、`results/e2e-report.json`。测后 profile 已恢复原样。
- 结论：A1 形态在真实桌面 Auto 预设下的完整实现链路成立（MCP 网关 → 真实 root run_code → auto-review 辅助转发 → 跨 step 回填 → 干净收尾）。下一步：真实 `opencode acp`（真实模型/额度允许时）复验、多轮 resume、chat/minimal 变体、0.4.1 兼容与打包文档。

## 5.11 DSH 0.4.1-alpha.1 headless 兼容性验证（Spike 08）

目录 `spikes/08-041-headless/`。在独立安装的 DSH 0.4.1-alpha.1 headless profile 中加载 v2 插件 `lib/index.js`，`agent-default-model` 设为 `opencode-bridge-next/opencode/deepseek-v4.1-flash-free`，ACP 用 mock 脚本（不耗额度），权限模式 `danger-full-access`（headless 无 auto-review 插件）：
- 完整链路通过：`turn_start → step1 tool_call(run_code) → 真实 PTC 执行（含嵌套 tools.write 写文件）→ tool_result → step2 文本(MCP 结果回填) → usage → turn_end(completed)`；`results/mock-write-041.txt` 被写出（`written-by-dsh-root-run-code-via-mock-acp`）。
- 诊断日志：`acp-session-created modes=[build,dsh]`、`set_mode(dsh)`、`yield-root-run-code`、`turn-continue isError=false`、`acp-prompt-done end_turn`、`acp-exit 0`、`plugin-disposed`。
- 辅助请求：headless 无非桥接 provider，`session-title` 得到 `aux-route-missing` 并错误收尾，不影响主回合（桌面环境转发到 deepseek-account 正常）。
- 另：真实桌面第二轮验证（`spikes/07-desktop-e2e/`）确认 **chat 变体**：模型后缀 `@chat` 被解析为 `variant=chat`，yield 的 root 程序被前置白名单包装（`wrapped=true`，仅只读工具），mock 程序中的 `tools.write` 抛 `TypeError: tools.write is not a function`，DSH tool result `isError=true` 回传 MCP，OpenCode 正常结束（`results/e2e-report-chat.json`、`diagnostics-round2.log`）。再次验证 agent 变体在 Auto 下正常。
- 尝试在父会话工具调用中途通过 `permissionPresets.set(parent.session, 'danger-full-access')` 切换父会话预设以验证桌面非 Auto 路径：该工具调用在切换后挂起（115s 超时），不建议在工具执行中途切换父会话权限预设；桌面非 Auto 预设的直接复验仍待补（0.4.1 headless danger-full-access 已覆盖无 auto-review 路径）。

## 5.12 桌面非 Auto 权限预设与 chat 变体白名单复验（2027-01-01 第二轮）

- **非 Auto 路径**：probe 插件在 `agent/created` 监听器内把子 Agent 会话从 `auto` 切到 `danger-full-access`（`approval=never`，发生在子 Agent 首次模型调用前，不动父会话），随后 mock ACP E2E 完整通过：`tool_call(run_code) → tool_result(isError=false) → step2 → end_turn`，嵌套 `tools.write` 成功；诊断中无 `aux-forwarded purpose=auto-review`。即真实桌面 ptc 会话在非 Auto 预设下桥接链路成立（`spikes/07-desktop-e2e/results/e2e-report-nonauto.json`、`diagnostics-round3.log`）。
- **chat 变体**：桌面 Auto 预设下 `model=...@chat` → `variant=chat`、root 程序被白名单包装（`wrapped=true`）；mock 程序里的 `tools.write` 抛 `TypeError: tools.write is not a function`，DSH tool result `isError=true` 经 MCP 回传，OpenCode 正常结束（`e2e-report-chat.json`、`diagnostics-round2.log`）。
- **注意**：在父会话工具调用执行中途调用 `permissionPresets.set(parent.session, ...)` 会使该工具调用挂起（请勿这样做；在 `agent/created` 中切换子会话预设是可靠做法）。
- **真实 OpenCode 额度探测（本轮）**：`opencode run --standalone -m opencode/mimo-v2.6-flash-free ...` 仍返回 `Free usage limit reached`；`auth.json` 中有 `deepseek`、`google` 的 API key（type=api），但 `opencode models` 只列出 3 个 `opencode/*` 免费模型，`deepseek/deepseek-chat` 报 `Model unavailable`（用户环境未把这两个 provider 配成 OpenCode 模型）。真实模型级工具调用（OpenCode 真实 model 调 MCP `dsh_run_code`）仍待额度恢复或配置可用 provider。
- **可安装包**：用系统 `tar` 生成 `dsh-opencode-bridge-next-0.1.0.tgz`（`package/` 顶层，含 `package.json`/`lib/`/`cordis.patch.yml`/`README.md`/`CHANGELOG.md`/`LICENSE`），结构与 `dsh-opencode-cli-bridge` 的 npm pack 产物一致；本机无 npm/pnpm 可执行文件，未能实际执行 `dsh plugin add`，但 tarball 清单已核对。

## 5.13 探针工具故障与会话修复（2027-01-02）

- 事故：`spikes/04-ptc-bridge/desktop-probe/spike-desktop-probe.mjs` 早期用固定 `call_desktop_<label>` 合成 rootCallId；在同一真实会话里两次同 label 执行后，会话日志出现重复 `subCallId`（`call_desktop_1:ptc:1`）的 `tool/ptc-dispatch-start`/`tool/ptc-dispatch` 事件，DSH 冷读校验抛 `SessionFormatError: PTC dispatch repeats subCallId`，导致该会话打不开（界面由 `dsh-cost-meter` 显示「DSH 未能打开本会话」）。
- 修复（本工作区）：`runProgram` 每次执行生成唯一 callId（`call_desktop_<label>_<时间戳+随机>`）；`probe-bridge.mjs` / `rc2-040/probe-bridge.mjs` 的 `call_bridge_` 与 `probe-plugin.mjs` / `profile/probe-plugin.mjs` 的 `call_probe_1` 一并改为每次唯一。
- 受影响会话已由另一个会话修复（仅改 seq 1702/1703 的 subCallId，其余不动），修复记录与文件备份在 `C:/Users/Semidio/Documents/deepseek-harness/default-workspace/session-repair-2027-01-02/`。
- v2 桥接插件本身生成的 DSH root `run_code` callId 为 `call_opencode_<随机 hex>`（每次唯一），不受此问题影响。

## 5.14 真实 OpenCode 模型级 E2E 通过（2027-01-02）

用户恢复 OpenCode 可用后，在真实桌面（0.4.0-rc.2，ptc + Auto）重跑 Spike 07 真实模型 E2E：
- 使用模型 `deepseek/deepseek-flash`（OpenCode 隔离环境从复制来的 `auth.json` 导入了 deepseek API key，`catalog-loaded count=31`）；`opencode/deepseek-v4.1-flash-free` 等免费模型在本次测试期间因免费额度/速率限制返回 `Free usage limit reached`（与桥接无关，CLI 同样报错；短时间多次探测会耗尽）。
- 结果：子 Agent（DSH 会话 `e2e-7a7b477e-…`）最终输出 `REAL2-DONE`（`stopReason: completed`）；诊断日志显示真实 OpenCode 模型调 MCP `dsh_run_code`（多次 `mcp-rpc tools/call` → `yield-root-run-code` → `turn-continue`，含 auto-review 辅助请求转发），DSH 执行真实 root `run_code` 程序；文件 `spikes/07-desktop-e2e/results/real-write-2.txt` 被写出，内容 `real-opencode-model-via-dsh-root-run-code`。
- 真实模型多次调用 `dsh_run_code`（模型自行迭代调用同一工具直至收尾），证明 MCP 工具命名 `dsh_run_code`、工具描述、结果回传、auto-review 审批与嵌套 `write` 在真实模型下全部工作。
- 调试增强：`turn.ts` 增加 `mcp-tool-call`（code 预览）与 `dsh-tool-result`（结果文本预览）诊断日志（lib 已重新构建；上线前加载的新模块生效）。
- 备注：免费 `opencode/*` 模型可用性不稳定（短时间请求过多即被限流），建议真实使用优先选择用户在 OpenCode 中已配置凭据的 provider 模型（如 `deepseek/deepseek-flash`）。

## 5.15 默认改为「不复制付费 provider 凭据、只用免费模型」（2027-01-02）

用户要求：桥接不复制 OpenCode 的付费 provider 凭据（`auth.json`），默认只用 `opencode/*` 免费模型；付费 provider 由用户通过 API 直接接入。实现：
- `prepareRuntime` 默认 `copyAuth: false`：不复制真实 `auth.json`，并删除隔离目录中旧版本复制过的 `auth.json` 副本。
- `catalog`：`freeModelsOnly` 默认 true，只保留 id 含 `free` 的模型；`opencode --standalone models` 在无 auth 的隔离环境实测返回 8 个免费模型（deepseek-v4.1-flash-free、flint-v1.1-free、hy4-flash-free、iceman-free、mimo-v2.6-flash-free、muse-ember-1.1-free、nemotron-3.5-lightning-free、nemotron-3.5-super-vl-free）。
- 新增插件配置：`copyAuth`（默认 false）、`freeModelsOnly`（默认 true）、`opencodeConfig`（追加到 `OPENCODE_CONFIG_CONTENT`，可配置通过 API 接入的付费 provider；配合 `freeModelsOnly: false`）。
- 清理：删除 `~/.dsh-opencode-bridge-next/runtime/` 下全部旧 session 的 `auth.json` 副本，并清除旧隔离 DB 中导入的 deepseek/google credential 行（`credential WHERE integration_id != 'opencode'`，已清零）；源文件 `~/.local/share/opencode/auth.json`、`~/.config/opencode/opencode.jsonc` 未改动（mtime 仍为 2026-05-31）。
- 说明：真实模型 E2E（5.14）使用了 `deepseek/deepseek-flash`（来自当时 `auth.json` 的 DeepSeek key），已向用户说明可能消耗少量 DeepSeek API 额度；后续验证默认只使用免费模型。

## 5.16 按用户澄清最终简化：只暴露免费模型，不涉及付费 provider（2027-01-02）

用户澄清：**「付费 provider 可以直接 API 接入」是指用户可以在 DSH 中直接接入来自 OpenCode Go/Zen 的付费模型，不是指插件要完成这些任务；插件自己就像免费模型一样暴露给 DSH 即可，不需要保证付费模型可用。** 据此把 5.15 的实现进一步简化：
- 移除插件配置 `copyAuth`、`freeModelsOnly`、`opencodeConfig` 及 `buildOpenCodeConfigContent` 的 extraConfig 合并逻辑；`TurnDeps`/`AdapterDeps` 同步去掉相关字段。
- `prepareRuntime(paths)` 永远不复制真实 OpenCode 的 `auth.json`（也不再存在「真实凭据候选路径」逻辑），并删除隔离目录中已有的 `auth.json` 副本；返回 `{ paths }`。
- `createCatalogLoader` 无条件调用 `filterFreeModels`，仅暴露 id 含 `free` 的 `opencode/*` 免费模型（实测 8 个：deepseek-v4.1-flash-free、flint-v1.1-free、hy4-flash-free、iceman-free、mimo-v2.6-flash-free、muse-ember-1.1-free、nemotron-3.5-lightning-free、nemotron-3.5-super-vl-free）；`STATIC_MODELS` 同样只含这些免费模型。
- `buildOpenCodeConfigContent(variant, system)` 只生成 `agents.dsh` 与 `policies`，不配置任何 `provider`。
- 测试更新为 7 项单元（免费模型过滤、prepareRuntime 永不保留 auth.json、buildOpenCodeConfigContent 不含 provider 配置）+ 3 项集成，全部通过。
- 版本升至 0.1.1，重新 `scripts/pack.mjs` 打包并重装 desktop profile；原版 `dsh-opencode-cli-bridge` 保持停用。用户源 `~/.local/share/opencode/auth.json` 与 `~/.config/opencode/opencode.jsonc` 未改动。
- 结论：插件职责边界 =「把 OpenCode 的 `opencode/*-free` 免费模型作为 DSH LlmAdapter 暴露」；付费 provider 的接入与可用性完全由用户通过 DSH 侧 API 自行负责，不在插件范围。
## 5.17 模型目录改为跟随用户 OpenCode 允许的模型列表（2027-01-02）

用户指出：插件模型列表没有遵循用户在 OpenCode 后台设置的可用模型列表；而且要求不是「只暴露免费模型」，而是**只暴露用户在 OpenCode 后台允许的那些模型，免费付费都暴露、不需要开关切换，只需保证免费模型可用**。
- 根因：旧 catalog 在**隔离环境**（无用户 OpenCode 凭据/设置）中运行 `opencode --standalone models`，返回默认 8 个免费模型；用户真实环境中 `opencode models`（以及真实环境 ACP `session/new` 的 model 选项）只返回用户允许的 3 个：`opencode/deepseek-v4.1-flash-free`、`opencode/mimo-v2.6-flash-free`、`opencode/muse-ember-1.1-free`。用户 auth.json 虽有 deepseek/google key，但 OpenCode 允许列表里未启用它们。
- 修复：`runOpencodeModels` 改为在**用户真实 OpenCode 环境**运行（`userOpencodeEnv`：移除 DSH 注入的 `OPENCODE_CONFIG_CONTENT` 等覆盖项，HOME/USERPROFILE 指向真实用户；不隔离、不复制凭据），cwd 为用户 home；返回内容与 `opencode models` 一致。
- 移除 `filterFreeModels` 与 `freeModelsOnly` 概念：免费与付费模型全部按 OpenCode 允许列表暴露，无开关；静态保底仍为免费模型（`opencode/*-free`），保证免费模型可用。
- 诊断日志 `catalog-loaded` 改为 `source=user-opencode-env` 并记录模型 id；全新进程实测返回 3 个模型。
- 插件职责边界不变：不复制 OpenCode `auth.json`、不配置 provider；仅保证免费模型在隔离 ACP 运行时可用，付费模型可用性由用户自己的 OpenCode 后端/凭据决定。
## 5.18 音频/视频按文件转发 + DSH 工具结果图片回传（2027-01-02）

用户要求：① 音频和视频就作为文件处理，具体由支持的模型负责；② 图片回传也要，比如 DSH 的截图在 OpenCode 里的模型前要能看到。代码级核实与实现：
- 用户上传文件：DSH 0.4 在调用适配器前用 `projectFilesToText` 把所有 `file` 块投影成文件句柄文本（`[File "name" (N bytes, sha256:xxxxxxxx): verbatim read-only copy saved at "path". ...]`，`quoted` = `JSON.stringify`），适配器收不到原始 `file` 块，因此桥接解析用户文本中的句柄，生成 ACP `resource_link`（`pathToFileURL(path)` + 文件名 + 按扩展名推断的 MIME）；原始 `file` 块路径由 `ctx.get("attachments").fileHostPath(ref)` 提供，作为兼容分支。
- OpenCode ACP 源码确认（`packages/cli/src/acp/content.ts`）：`resource_link` 指向 `file:` URI 时转为 `{type:"file"}` 部分；`packages/core/src/session/runner/to-llm-message.ts` 中 `isMediaAttachment = image/png|jpeg|gif|webp || application/pdf || Mime.audioVideo`，媒体附件以 `MediaPart`（base64 + mime）交给模型；`packages/core/src/mime.ts` 的 `audioVideo` 集合为 audio/wav、mpeg、aiff、aac、ogg、flac、mp4 与 video/mp4、mpeg、quicktime、x-msvideo、x-flv、webm、x-ms-wmv、3gpp。注意 `resourceLinkToPart` 在缺省 mimeType 时会用 `text/plain`，所以必须传准确 MIME。
- 桥接 `src/attachments.ts`：`extractFileHandles`（解析句柄）+ `mimeTypeForFilename`（audio/video/pdf/image/text/office 等映射，未知 → application/octet-stream）+ `fileResourceLink`。`buildNewTurnPrompt` 对文本中的句柄和原始 `file` 块都追加 `resource_link`（保留原文本句柄）；`PromptBuildDeps.filePath` 由插件用 attachments 服务实现。
- 工具结果图片：`lastToolResult` 现在收集 `role=tool` 消息里的 `image` 块引用；适配器 `readToolResultImages` 用 `readImage` 读字节并转 base64；`resolveAwaiting(..., images)` → MCP `tools/call` 结果 `content` 追加 `{type:"image", data, mimeType}`。OpenCode MCP 客户端源码确认（`packages/core/src/tool/mcp.ts` 的 `toContent`）：image 内容块若 MIME 在 `ReadToolFileSystem.MEDIA_MIMES`（image/png|jpeg|gif|webp、application/pdf）会转为模型可见的 `file`（data URI）；其它二进制保存文件并以路径文本返回。`toolResultText` 不再输出 `[image result omitted]`，读图失败时附加 `[image result unavailable: ...]` 占位。
- 测试：单元 13 项（新增句柄解析/MIME/`resource_link`、原始 file 块、工具结果图片收集）与集成 5 项（新增用户音频附件 → ACP `resource_link`；工具结果图片 → MCP `image` 内容块）全部通过。版本 0.1.3 重打包并重装 desktop profile。
## 5.19 变体随 DSH agent preset 自动切换 + 0.4.0 非 PTC preset 的插件内回退兼容（2027-01-02）

用户要求：变体不再通过模型 id 后缀选择，而是随 DSH 中选定的模式（agent preset）自动切换；`standard` 等 legacy 对应到 `ptc`（该判断来自 0.4.1；0.4.1 中 `cordis` 已弃用、无需兼容）。若当前会话没有 `run_code`，桥接按 `run_code` 内容回退到对应 DSH 原生工具；没有对应工具就报错；同时把当前会话可用工具按标准 run_code SDK 包装发给 OpenCode，避免它胡乱尝试。
- DSH preset 组成核实（0.4.0-rc.2 app.asar 与 0.4.1-alpha.1 安装）：`ptc` 启用 `tool-registry-ptc`（模型只得到 `run_code`）；`chat`（`tool-registry-native` allow web_search/web_fetch）、`minimal`（tool-fs 仅 read_image + 持久 pwsh/bash）、`standard` 使用宿主 `tool-registry-native`（原生工具，没有 `run_code`）。0.4.1 无 `cordis` preset；`standard` 是 legacy。
- 变体映射：`variantForPreset(preset)`：`ptc`→`agent`、`chat`→`chat`、`minimal`→`minimal`、`standard` 等 legacy/未知→`agent`（视同 ptc）。插件 `resolvePreset` 用 `ctx.get("agents").get(sessionId).session` + `ctx.get("agentPresets").presetForSession(session)`（回退 `composedPreset(agent.ctx)`、session header `agentPreset`）读取；`listModels` 只返回基础模型 id（无 `@chat`/`@minimal`），移除 `exposeVariants`。
- 执行模式：每轮由 `options.tools` 是否包含 `run_code` 决定：有 → PTC 模式（原逻辑：yield 真实 DSH root `run_code`）；无 → fallback 模式（插件内兼容）。
- fallback 兼容：OpenCode 侧仍只暴露 MCP 工具 `dsh_run_code`（server `dsh` + `run_code`）。桥接把当前会话声明且通过变体白名单的 DSH 原生工具，按 DSH 标准 `tools:sdk` 格式（`Available `run_code` tool `<name>:` + 工具描述 + `tools.<name>: (args: {...}) => Promise<unknown>`；JSON Schema 转 TS 类型）生成 SDK，与兼容说明一起放入 `dsh_run_code` 工具描述（经 `buildToolDescription`/`filterSdk` 变体过滤）。OpenCode 调用时，桥接用静态扫描器（跳过字符串/注释，支持 `tools.name(...)`/`tools?.name?.(...)` 及 JS 字面量参数：单双引号、模板字符串、未加引号 key、尾逗号、嵌套对象/数组）解析程序：仅允许一个 `tools.<name>(args)` 调用；若工具不在可用列表、调用数≠1、参数无法解析或不是对象字面量 → 立即以 MCP `isError` 结果返回错误（不 yield DSH 工具调用，OpenCode 可据此修正）；否则 yield 对应的真实 DSH 原生 root tool call（`yield-root-native-tool`），下一个 DSH step 的 tool 结果（含图片）按现有 `resolveAwaiting` 回填 MCP。
- 兼容边界：fallback 不执行模型生成的任意程序（避免在宿主进程运行不可信代码），只做单工具调用静态回退；不支持变量、循环、条件、多工具调用、结果后处理。fallback 下产物是真实 DSH 原生 root tool call（审批/auto-review 按 DSH 原生管线生效）。变体/执行模式变化时桥接重建 OpenCode 会话（`turn-mode-changed`）。
- 测试：单元 18 项（新增 `variantForPreset` 映射、fallback 扫描/字面量解析/SDK 描述、工具白名单过滤/错误矩阵）+ 集成 9 项（新增 DSH preset chat → chat 变体（PTC 请求）、fallback 把 `await tools.web_search({query})` 回退为原生 `web_search` 调用并回填结果、缺失工具返回 MCP 错误不 yield、`listModels` 无后缀）全部通过；按 `dsh-opencode-bridge` 会话的版本约定，以预发布 `0.1.4-rc.1` 重打包并重装 desktop profile，等待用户确认后再转正式版 `0.1.4`。
## 5.20 免费模型 429 根因：OpenCode 对名为 `dsh` 的 MCP server 冲突（2027-01-02）

现象：用户 cmd 中 `opencode run --standalone --model opencode/deepseek-v4.1-flash-free` 正常返回；但 DSH 今日新闻会话（chat preset / fallback）与另一 agent 会话（ptc）在桥接隔离运行时中均报 `session/prompt failed: Internal error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.`。
- 隔离 DB 排查：真实 `~/.local/share/opencode/opencode.db` 有 1 条 `credential` 行（integration_id=`opencode`，label=Personal，OpenCode 登录），隔离运行时 DB 的 `credential` 为空；隔离环境无 `auth.json`（桥接有意不复制）。
- 凭据同步实验：在隔离 ACP 启动后把真实 DB 中 `integration_id=opencode` 的行同步进隔离 DB，用 `opencode/deepseek-v4.1-flash-free` 冒烟可成功（stopReason=end_turn）。但进一步对照实验（不复制任何凭据、同一隔离环境、full config `agents.dsh`+policies、model 相同）显示：
  - MCP server 名 `dsh` → 429；无 MCP server → 成功；MCP server 名 `bar` → 成功；`bridge`/`dshbridge`/`dsh2` → 成功；
  - 即使没有凭据同步（无 `credential` 行、无 auth.json），`bar` 与无 MCP 仍然成功，只有 `dsh` 失败。
- 结论：根因不是免费额度、不是凭据、也不是桥接 config/policies，而是 **MCP server 名为 `dsh` 与 OpenCode 冲突**（具体内部原因未深究；A/B 可稳定复现）。因此不需要也不应复制 OpenCode 登录凭据。
- 修复：`McpGateway` 默认 `serverName` 与 `serverInfo.name` 由 `dsh` 改为 `dshbridge`（`acpServerEntry()` 的 `name` 同步）；OpenCode 模型看到的工具名变为 `dshbridge_run_code`；`variants.ts` 的 `mcp.use` allow 规则改为 `resource: dshbridge`；`buildToolDescription`/`fallback` 描述与 README 中的工具名同步更新；未引入凭据复制（turn.ts 恢复为不读真实 OpenCode DB）。
- 按原计划修正只读工具策略（rc.3）：`webfetch`/`websearch` 加入 OpenCode agent permissions allow，移除硬策略 `tool.use webfetch:*`、`tool.use websearch:*`、`websearch.use *` 的 deny；仍禁 edit/shell/subagent/execute/external_directory。之前把本地 webfetch/websearch 一并禁用属于偏离“只读工具不拦截”的计划。
- 实测补充：OpenCode v2.7.0 源码树无本地 `webfetch` 工具实现（仅权限动作名/文档提及；工具列表只有 `websearch` 插件等），放行 webfetch 权限不会凭空出现该工具；本地 `websearch` 放开后工具可见，但隔离环境没有 OpenCode 的搜索 provider 凭据/额度，调用失败（OpenCode Web Search 依赖 exa/firecrawl/parallel/perplexity/tavily/tinyfish 或 OpenCode 付费额度）。DSH 的 `web_search`/`web_fetch` 通过 `dshbridge_run_code` 调用在 fallback 聊天模式下实测成功（模型生成 `tools.web_search({query})`/`tools.web_fetch({url})`）。
- 验证：桥接真实冒烟（`OpenCodeTurn` + 真实 `opencode acp` + `opencode/deepseek-v4.1-flash-free`）在 server 名 `dshbridge` 下正常返回；`dsh` 名称可复现 429。按预发布约定版本升为 `0.1.4-rc.2`（rc.1→rc.2：同周期新增可感知行为修复）。
- 后续发现（用户反馈“能回复但提示无法联网”）：重命名 server 后 OpenCode agent 的 permissions allow 规则仍是 `dsh_*`，只匹配旧工具名（`dsh_run_code`），新的 `dshbridge_run_code` 被首条 `* deny` 挡住；模型只能用本地 `read`/`glob`，无法调用 DSH 的 `web_search`/`web_fetch`。修复：`BASE_LOCAL_RULES` 的 allow 规则改为 `dshbridge_*`（`mcp.use` allow 已是 `dshbridge`）。日志中该回合只有 `read`/`glob` 的 `acp-tool-update`、没有任何 `mcp-tool-call`/`yield-root-native-tool`，与权限被挡一致。
## 5.21 真实 429 错误详情与冷却时长透传（2027-01-02）

- **现象**：真实 429 时 CLI 可见 `"retryAfterMs":4470000`，桥接的可见错误原先只有 `session/prompt failed: Internal error: Free usage limit reached...`，没有冷却时长。
- **ACP 原始错误（实测）**：`session/prompt` 失败返回 JSON-RPC error `{"code":-32603,"message":"Internal error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.","data":{"service":"session","errorName":"provider.free-limit","status":429,"retryAfterMs":3978000}}`；`AcpClient` 抛出的 Error 已把整份 `msg.error` 挂在 `err.rpc` 上，桥接能看到 `rpc.data`（不需要改 OpenCode）。
- **实现**：新增 `src/acp-error.ts`：从 `error.rpc.data` 白名单提取 `errorName`(非空字符串)/`status`(100–599 整数)/`retryAfterMs`(>0 有限数)；`appendAcpErrorDetails` 在可见文案追加 `(provider.free-limit; HTTP 429; retry after 1h 6m 18s; retryAfterMs=3978000)`；`acpFailureCode` 将 429 或限流/免费额度 `errorName` 映射 `RATE_LIMIT`、5xx → `SERVER`、其余 `OPENCODE_ERROR`；`errorStream` 增加可选 `status`/`providerRetryAfterMs` 透传。
- **冷却阈值**：按用户要求 `providerRetryAfterMs` 仅在 `retryAfterMs <= 60000`（1 分钟）时透传；超过 1 分钟只在可见 message 中显示（避免 DSH 依据 `providerRetryAfterMs` 做长时间等待/重试而阻塞会话正常报错）。`turn.ts` 错误事件携带 `code/status/providerRetryAfterMs/errorName/retryAfterMs`，`acp-prompt-error` 日志同步记录。
- **验证**：单元测试 22 项 + 集成测试 11 项连续两轮全绿（新增 ACP 错误解析/阈值/5xx/非法值单测，以及 mock ACP 注入真实 429 error.data 的集成测试：长冷却 3978000 不传 `providerRetryAfterMs`、短冷却 30000 透传）；真实 ACP 冒烟（免费模型仍 429）观测到可见错误 `... (provider.free-limit; HTTP 429; retry after 1h 3m 32s; retryAfterMs=3812000)`、`code=RATE_LIMIT`、`status=429`，且未透传 `providerRetryAfterMs`。
## 5.22 长冷却 429 仍被 DSH 重试 5 次：RATE_LIMIT 命中默认重试策略（2027-01-02）

- **现象**：`0.1.4-rc.4` 对 `retryAfterMs > 60000` 不透传 `providerRetryAfterMs`，但会话“今日新闻”的真实 429 仍触发 5 次重试（诊断日志：短时间内 5 次 `turn-start`，每次新建/恢复 ACP 后 1–2s 内 `acp-prompt-error`，间隔约 1–11s；日志中 `providerRetryAfterMs` 均未透传）。
- **DSH 源码证据（解包 app.asar）**：`@deepseek-ai/dsh-llm/src/retry-policy.ts` 默认策略 `mode: normal, maxRetries: 5, retryableCodes: [EMPTY_RESPONSE, INVALID_TOOL_ARGUMENTS, RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT], initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1`；`@deepseek-ai/dsh-llm-retry/src/index.ts` 的 `recover()`：失败码不在 `retryableCodes` → 直接 `next()`（不重试）；有 `providerRetryAfterMs` 且 `> policy.maxDelayMs`（normal 模式）→ `next()`（**不重试、不等待**）；否则按 `providerRetryAfterMs` 等待后重试，或缺失时用本地退避重试，直到 `previousRetry >= maxRetries`。
- **结论（与最初直觉相反）**：重试由失败码 `RATE_LIMIT` 触发；**不透传** `providerRetryAfterMs` 时 DSH 会用本地退避重试 5 次（约 0.5+1+2+4+8s，带抖动）；**透传一个大于 10s 的 `providerRetryAfterMs`** 时 DSH 反而直接不重试并立即报错。
- **最终修复（0.1.4-rc.6）**：撤销 60s 阈值与中间版 `QUOTA` 方案；`src/acp-error.ts`：429/限流统一 `RATE_LIMIT`，`providerRetryAfterMsFor` 始终返回有效的 `retryAfterMs`；`turn.ts`/`adapter.ts` 透传 `providerRetryAfterMs`。因此长冷却（如 1h）→ DSH 判定 > `maxDelayMs` 10s → 不重试直接报错（message 仍含 `(provider.free-limit; HTTP 429; retry after ...; retryAfterMs=...)`）；短冷却（<=10s）→ 等待后重试；无 `retryAfterMs` → DSH 默认本地重试。5xx 仍 `SERVER`。
- **验证**：单元测试 22 项 + 集成测试 11 项连续两轮全绿（长冷却 3978000 → `code=RATE_LIMIT`、`providerRetryAfterMs=3978000` 透传；短冷却 30000 → 透传 30000；5xx → `SERVER`；非法字段丢弃）；真实 ACP 429 冒烟确认 `code=RATE_LIMIT`、`status=429`、`providerRetryAfterMs=retryAfterMs`、message 含冷却信息。
## 5.23 429 可见错误文案简化与具体可重试时间（2027-01-02）

- **问题**：`0.1.4-rc.6` 的 429 可见文案为 `session/prompt failed: Internal error: Free usage limit reached. ... (provider.free-limit; HTTP 429; retry after 1h 8m 5s; retryAfterMs=4085000)`，上游说明与 `provider.free-limit`/`HTTP 429`/`retryAfterMs` 语义重复。
- **调整**：`src/acp-error.ts`：`acpErrorMessage` 取 `error.rpc.message` 原文（去掉 `session/prompt failed: ` 包装前缀）；`appendAcpErrorDetails` 在存在 `retryAfterMs` 时只追加 `retry after <时长> at <时刻>`，其中 `formatRetryAtMs` 按本地时区计算目标时刻——当天 `HH:mm`，跨天 `MM/DD HH:mm`；无 `retryAfterMs` 时才追加 `(errorName; HTTP 状态)`。可见文案变为 `Internal error: Free usage limit reached. ... (retry after 1h 8m 5s at 14:43)`。
- **保留信息**：结构化 `errorName`/`status`/`retryAfterMs`/`providerRetryAfterMs` 仍记录在 `acp-prompt-error` 诊断日志，并透传 `failure.status` 与 `failure.providerRetryAfterMs`（DSH 重试判断仍生效；长冷却 > `maxDelayMs` 10s 不重试）。
- **验证**：单元测试 22 项 + 集成测试 11 项连续两轮全绿（同日/跨天时刻格式化、前缀剥离、可见文案不含冗余字段与 `retryAfterMs=` 断言）；真实 ACP 429 冒烟可见文案为 `Internal error: Free usage limit reached. ... (retry after ... at HH:mm)`，`code=RATE_LIMIT`、`providerRetryAfterMs=retryAfterMs` 仍透传。
## 6. 下一步

1. **端到端原型**（bridge-next 代码骨架）：DSH 插件注册 LlmAdapter（provider 如 `opencode-bridge`）→ 每轮 spawn `opencode acp` → `session/new|resume(cwd, mcpServers:[dsh])` → 运行期 HTTP/stdin MCP 网关（工具名 `run_code`，带每轮 token）→ 网关内用本次验证的 `PtcToolRegistry` 白名单入口执行 → 收集 logs/错误回传 OpenCode → 把 OpenCode 最终文本作为模型输出流回 DSH；首轮 `set_config_option(model/effort)` + `set_mode(<custom agent>)`。
2. **桌面审批验证**：在桌面 Web 宿主内让 `approval/request` 由真实 answerer 弹出审批卡（本 spike 用模拟 answerer 验证了管线侧行为）；同时验证审批等待期间超时暂停与取消传播。
3. **配置生成/隔离实现**：按变体生成 `agents[<id>].system`（从 `systemPrompt.assemble` 过滤非工具段并用 `renderPrompt` 渲染）、`permissions`/`policies`、自定义 agent 注册；OpenCode 环境使用 `OPENCODE_DISABLE_PROJECT_CONFIG=true` + 运行时隔离 XDG 目录 + 运行时生成配置；项目 AGENTS.md 不自动注入（用户已接受最低确认）。
4. **MCP 工具描述组装**：`run_code` 的基础描述（可参考 `PtcToolRegistry` entry 的 description 或 `createRunCodeTransport` 文案）+ `tools:ptc-only` 文案 + `registry.renderSdk` 的 SDK 段；注意替换其中引用未绑定工具的示例。
5. **补跑 Spike 03 模型级用例**：配额可用后运行 `matrix.mjs`（或换可用模型），验证 `dsh_run_code` 调用、blockedWrite、question/elicitation、systemMarker。
6. **生命周期/清理**：每轮 ACP spawn→resume 耗时测量、崩溃后 resume、临时 MCP 网关/令牌清理、探针与产物目录清理脚本。

## 7. 既有产物索引

- `spikes/01-acp-lifecycle/`：ACP 生命周期与边界（`edge.mjs`、`lifecycle.mjs`、`results/`）。
- `spikes/02-mcp-gateway/`：MCP 网关（`mcp.mjs`、`results/`）。
- `spikes/03-config-isolation/`：配置隔离与权限矩阵（`isolation.mjs`、`matrix.mjs`、`results/`、`matrix-rerun.log`）。
- `spikes/04-ptc-bridge/`：DSH 0.4.1-alpha.1 PTC 运行时探针与结果（README、脚本、`results-*`）。
- `references/opencode-*.md`：OpenCode v2.7.0 文档摘录（policies/permissions/agents/mcp-servers/config 等）。
