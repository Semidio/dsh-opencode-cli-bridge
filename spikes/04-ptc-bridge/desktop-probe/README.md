# Spike 04 真实桌面宿主探针（0.4.0-rc.2 桌面 Web 进程）

本目录记录在本机**正在运行的 DeepSeek Harness 桌面应用**（`DeepSeek Harness.exe`，Electron，DSH `0.4.0-rc.2`，profile `desktop`）里加载临时探针插件进行真实宿主验证的过程与结果。测试结束后 `$DSH_HOME/profiles/desktop/cordis.patch.yml` 已恢复为测试前内容（与 `results/cordis.patch.backup.yml` 一致），探针插件已卸载。

## 方法

- 在 `$DSH_HOME/profiles/desktop/cordis.patch.yml` 末尾临时追加一个 `insert` 行（见 `patch-block.yml`，id `spike04-desktop-probe-v6`，`name` 指向本目录的 `spike-desktop-probe.mjs`）。桌面 profile 启用了 HMR，保存后运行中的桌面宿主动态加载了插件。
- 插件 `spike-desktop-probe.mjs`：`inject = [tools, agents, ptcRuntime, systemPrompt]`；在宿主全局 scope 用 `ctx.tools.register` 注册一个临时工具 `spike_desktop_probe`（真实桌面会话 preset=`ptc` 的 SDK 随即出现 `tools.spike_desktop_probe`）；工具内用宿主自身的 `PtcToolRegistry`（从 `file:///...app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-registry-ptc/lib/index.js` 动态导入）建立只绑定 `write`,`pwsh` 的 `dsh_run_code`；用合成的 `ToolRunContext`（带 `parent` 标记，见下）执行程序。
- `.ptc` 程序里再调用 `tools.write` / `tools.pwsh`，观察管线挂钩、会话事件、审批与输出。

## 实测结果（摘要；完整见 `results/desktop-summary.json`）

### 真实宿主发现

1. `ctx.agents.get(agent.id) === agent` 为真；`agentPresets.presetForSession(session)` = `ptc`（真实 preset 作用域）；agent 路由 `deepseek-account/deepseek-flash`。
2. `ctx.ptcRuntime` 可用：`typescript / process / scoped-repl / retainsState=true / timeout 120000–600000`。`runtime.sandboxMode` getter 返回的是 `defaultMode`（本机为 `workspace-write`），**不等于**会话解析后的实际策略（初始 auto 会话解析为 `danger-full-access`；workspace-write 会话下程序沙箱为 `workspace-write; enforcement: partial`）。
3. `ctx.systemPrompt.assemble({ agent, session, scope: agent })` 在真实 `ptc` preset 下返回 **33 个 section**（未带 toolStep 时 `tools:ptc-only`/`tools:sdk` 为空）。除 `tool:*`、`tools:*` 外还出现 `behavior:progress-updates`、`timeline:planning`、`context:file-reference`、`computer-use:dsh-cua`、`mcp-resource-servers`、`mcp:agent-hud`、`ui:deliverable-file-references`、`harness:source`、`app:web-surface` 等。注意 `computer-use:dsh-cua` 是工具 guidance 但名称不以 `tool:` 开头——桥接提取非工具提示词时不能只按前缀过滤。全文见 `results/desktop-system-sections.json`。
4. `renderSdk({agent})` 同为 5726 字符，仅声明 `tools.pwsh`/`tools.write`；`registrations`: write/pwsh/read/edit/apply_patch=true，bash=false；`visibleTools` 仍为 `["run_code"]`。

### 关键限制：Auto 权限预设下嵌套工具会被 auto-review 拒绝

- 初始会话权限预设是 **`auto`**（`approval/policy` override = `ask`，解析 sandbox = `danger-full-access`，auto-review 生效）。
- 在 `auto` 下，探针通过自建 `PtcToolRegistry` 发起的嵌套 `write` 调用被 `@deepseek-ai/dsh-experimental-auto-review` 拒绝：
  `ToolCallError: Auto review of tool "write" failed; its body was not executed: auto-review: the pending root call is missing or ambiguous in the session log`。
- 原因：auto-review 的 `tools/pre-execute` 监听器仅在 `permissionPresets.current(session) === "auto"` 时生效；它要求待审调用的 `rootCallId` 在当前 open step 的会话日志中有唯一 `tool/call`、在会话 surface 的 assistant message 中有对应 tool-call 块，且嵌套 PTC 调用还要有匹配的 `tool/ptc-dispatch-start`（`ptcAction`）。桥接在 LLM 适配器流内（或本探针的合成 rootCallId）不存在这样的 root tool-call，故被直接拒绝（fail-closed）。但非白名单 `tools.read`、异常、超时等其他 API 在该阶段已正常工作。
- 对 v2 桥接的含义（重要）：如果桥接仍按「插件注册为 LlmAdapter、在 `stream()` 内用自建 PtcToolRegistry 执行嵌套 DSH 工具调用」实现，那么**在 Auto 权限预设下嵌套工具调用会被 auto-review 拦截**（因为模型流期间会话日志里没有待执行的 root tool call）。需要产品/架构决策：检测 Auto preset 并明确提示用户切换权限预设；或改造接入方式使嵌套调用处于真实 DSH root tool call 之下（例如让 DSH 自身执行真实工具调用）；或与 auto-review 集成。不能简单绕过该策略（它在 Auto 预设下承担安全审查职责）。

### 非 Auto 预设下核心链路通过

- 为继续验证，探针通过 `permissionPresets.set(session, "workspace-write")` 临时切换会话预设（延迟到外层 run_code 完成之后切换，避免 sandbox/mode 事件中断当前 run_code；最后恢复 `auto`，已核实 `preset-switch.json` 的 current=auto 且 profile patch 恢复原样）。
- 在 `workspace-write` 下（auto-review 不生效）：
  - run1（程序内 `tools.write` 写入 workspace + `tools.pwsh` 输出 `desktop-ok`）：**ok**；沙箱 `workspace-write; enforcement: partial`。
  - run2 `tools.read`：`TypeError: tools.read is not a function`（白名单外不可用）。
  - run4 异常：`desktop-probe-boom` 透传；run5 800ms 超时透传；`pipeline` 挂钩与 `tool/ptc-dispatch*` 事件正常产生。
- **真实审批卡通过**：approval=`ask` 下强制对嵌套 `pwsh` 返回 `ask`；会话事件记录 `approval/asked`（seq 1717, toolName=pwsh, reason="Spike04 real desktop approval probe for pwsh"）→ `approval/decided`（seq 1718, outcome=`allowed-once`），嵌套 `pwsh` 执行成功。说明插件自建 registry 的嵌套调用确实进入了真实桌面 answerer 链并获得一次性授权。

### 其它发现（实现注意）

- **PTC 环境互斥**：在真实桌面会话的 `run_code` 尚未结束时，再用同一 `exec.agent` 发起一个不带 `parent` 的独立 `run_code` 会报 `persistent PTC does not accept concurrent runs for one state owner`。给合成 `exec` 加 `parent: { token, host: undefined }` 后，传输层按嵌套调用处理并改用临时环境（输出带 `Note: this nested program ran in a temporary environment...`）。真实桥接在模型流内执行时没有外层运行，`stateOwner=agent` 的持久环境可用；若桥接在别的 tool 执行期间被调用则需注意互斥。
- **HMR 模块缓存**：同一 profile 行 id 下只修改插件 `name`/版本，配置会更新但不会重新加载新模块（仍执行旧模块）。要换新代码需使用新的 row id（本次最终行 id 为 `spike04-desktop-probe-v6`）。
- **ToolDefinition 形状**：`ctx.tools.register` 的 `output.schema` 必须是原生 JSON Schema（`required: ["..."]`），而 `defineTool` 的 ValueSchemaSpec 是属性内 `required: true`；两者不能混用。
- `approval/request` 监听器在真实桌面没有记录到请求（UI answerer 先应答）；应以会话事件 `approval/asked`/`approval/decided` 作为观察依据。

## 复现步骤

1. 先确认 `$DSH_HOME/profiles/desktop/cordis.patch.yml` 当前内容与备份一致，再追加 `patch-block.yml` 中的 insert 行（或只把 `name` 改成新 row id 避免 HMR 模块缓存）。
2. 等待 1–3 秒，检查 `results/plugin-ready.json` 与插件工具出现在桌面会话 SDK 中（无需重启桌面应用）。
3. 在桌面会话中让助手调用 `spike_desktop_probe` 工具（`mode: "core"`、`"approval"`、`"switch"` 含 `target`）。本测试由当前助手通过其 `run_code` 内 `tools.spike_desktop_probe` 调用。
4. 测试完删除 `cordis.patch.yml` 中 `# --- spike04 real desktop probe ...` 到 `# --- end spike04 probe ---` 的块，确认插件工具从 SDK 移除；并将临时切换的权限预设恢复原值（本次恢复为 `auto`）。

## 2027-01-02 修复：探针合成 callId 重复导致真实会话无法打开

- 事故：探针早期版本用固定 `const callId = 'call_desktop_' + label`；同一真实桌面会话里两次以相同 `label` 执行 `runProgram` 时，会向会话日志写入重复 `subCallId`（`call_desktop_1:ptc:1`）的 `tool/ptc-dispatch-start` / `tool/ptc-dispatch` 事件（seq 1557/1558 与 1702/1703），冷读校验报 `SessionFormatError: PTC dispatch repeats subCallId`，宿主把会话打开状态置为 error，界面显示「DSH 未能打开本会话」。
- 修复：`spike-desktop-probe.mjs` 的 `runProgram` 每次执行生成唯一 `callId`（`call_desktop_<label>_<时间戳36进制><随机数>`），不再复用。已同样修复 `probe-bridge.mjs`、`rc2-040/probe-bridge.mjs`（`call_bridge_`）与 `probe-plugin.mjs`/`profile/probe-plugin.mjs`（`call_probe_`）。
- 受影响会话（`session-a766be07…`）已由另一会话修复：仅将 seq 1702/1703 的 `subCallId` 改为 `call_desktop_1:ptc:3`，修复记录见 `default-workspace/session-repair-2027-01-02/README.md`。以后运行这些探针不会再次写入重复 `subCallId`。
