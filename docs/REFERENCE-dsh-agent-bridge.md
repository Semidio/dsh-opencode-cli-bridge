# 参考：@agents-anywhere/dsh-agent-bridge 的 OpenCode/外部 Agent 桥接实现（本机 v1.2.1）

> 本机安装位置：`C:/Users/Semidio/.dsh/profiles/desktop/node_modules/@agents-anywhere/dsh-agent-bridge`（v1.2.1）。以下基于其 `README.zh.md`、`TECHNICAL.zh.md` 与打包后的 `lib/index.js` 阅读整理，用于对照 dsh-opencode-bridge-next 的接入形态设计。

## 1. 它是什么

- 一个 DSH 插件，提供两类能力：
  - **对外**：通过 ACP / AAP v0.1 把本机 DSH 会话暴露给外部客户端（含 OpenCode/其他 Agent/脚本；本机 MeshCall Router 或 stdio）。
  - **对内（与本项目最相关）**：注册虚拟模型提供方 **`connector`**（模型 id = 本机 Connector 托管的 agent id，例如 `connector/opencode`、`connector/pi`、`connector/claude`、`connector/codex`），并注册 `connector_subagent`、`list_connector_agents`、`list_connector_sessions`、`read_connector_session`、内部工具 `connector_tool_mirror`。
- Connector 的 agent（含 OpenCode）由 Agents Anywhere Connector 托管运行，工具是在外部 Agent 自己的运行时里执行的。DSH 侧做的是**驱动回合、展示工具卡片、转发权限/提问**。

## 2. 核心实现：`connector` 虚拟模型提供方（LlmAdapter）

代码入口（lib/index.js）：`ConnectorLlmAdapter`、`ConnectorTurnDriver`、`ToolMirrorCoordinator` / `createConnectorToolMirrorDefinition`、`ApprovalBridge`、`installConnectorProxy` / `createConnectorTools`。

### 2.1 注册与模型列表

- `ctx.llm.registerAdapter(["connector"], adapter)`；`listModels` 列出 Connector 中已安装且启用的 agent（排除 `dsh`）；`resolveModel` 返回模型 id=agentId、名称显示、`inputModalities: ["text","image"]`、`context: {contextWindow}`。
- 它把多个外部 Agent 暴露成同一个 provider 下的多个模型；用户在 DSH 里选 `connector/<agentId>` 即表示当前会话的主模型由该外部 Agent 提供。
- 非 connector 模型的 agent 会被 `agent.ctx.tools.restrict({ deny: ["connector_tool_mirror"] })` 隐藏内部镜像工具；只对使用 `connector` provider 的 agent 开放。

### 2.2 一次 DSH 回合的跨 step 状态机（关键）

`ConnectorLlmAdapter.stream(options)`：

1. **辅助请求分流**：若 `options.purpose !== undefined`（标题、压缩、auto-review 等非对话请求），调用 `delegateAuxiliaryRequest`：优先转给 `agentDefaultModel`（若其 provider 不是 connector），否则转给 `llm.listProviders()` 中第一个非 connector provider 的第一个模型；转发时替换 provider/model，保留其余 options；失败则回退为一段本地摘要文本并 `finish: stop`。这样避免辅助请求再次进入自己造成递归/额外外部回合。
2. **正常对话**：要求 `options.sessionId`；调用 `turnDriver.streamStep(options)`。

`ConnectorTurnDriver.streamStep`：

- `activeTurns` 按 DSH sessionId 保存正在进行的 Connector 回合；同一 DSH session 再次被模型调用时（DSH 执行完工具后下一 step），**复用 active turn 继续消费事件流**。
- 新回合 `startNewTurn`：从 `ctx.agents.get(dshSessionId)` 取工作目录；创建/复用 Connector 会话（本地 store 绑定 dshSessionId ↔ connectorSessionId、agentId、modelId、reasoningEffort、title、name）；`aap.createSession({agent,cwd,selections})`；`aap.send(...)` 发送最后一条用户消息；`aap.watchSession` 建立长连接事件流（首个 snapshot，后续增量）。
- 同步选择项：DSH 的 permission preset（`permissionPresets.current`）、plan mode、model、effort 通过 `setSelections` 推给外部 agent；回合进行中 DSH 新来的用户消息用 `delivery: "steer"` 发送。
- `consumeStepFromTurn` 读取事件队列：
  - thinking/text delta → `reasoning`/`text` 块流式输出；
  - 外部 agent **tool-start** → 关闭当前文本块，为每个 tool-start 生成一个 **`connector_tool_mirror` 工具调用块**（`blockType: "tool-call"`，`id = mirrorId`，`arguments = aapToolItemToMirrorArgs(...)`，包含 agentId/toolKind/title/command/cwd/path/locations/diffs/rawInput 等），并在发出这些工具调用后 `finish: { kind: "tool-calls" }` 返回给 DSH；本 stream 调用结束，但 active turn/外部事件流继续存活。
  - 多个同时开始的 tool-start 会在同一 step 一起发出（多个 tool-call 块 + `finish: tool-calls`）。
  - `turn-end` → 关闭块、结束 active turn、yield usage 与 finish(stop/aborted/error)；signal abort → `disposeTurn(dshSessionId, true)`（向 Connector `interrupt`）、yield `finish: aborted`。
- 下一次 DSH step 再调用 `stream` 时：`active` 仍存在且未 settled → 不再新建 turn，继续 `consumeStepFromTurn` 从上次事件队列位置读取（工具结果回来后的后续事件）；直到 turn-end 或下一次 tool-start。

### 2.3 真实 root tool call：`connector_tool_mirror`

- `connector_tool_mirror` 是插件在宿主 scope 用 `ctx.tools.register` 注册的普通工具（raw ToolDefinition：`parameters` JSON Schema、`output { schema, render, presentationMeta }`、`presentCall`/`presentResult`、`isConcurrencySafe: true`）。
- 它的 `execute` 不执行外部工具，只调用 `ToolMirrorCoordinator.awaitCompletion(mirrorId, exec.signal)` **等待外部 Agent 把该工具执行完成**，再把外部 tool item 的 `status/summary/meta`（kind/title/output/diffs/locations 等）作为标准工具返回值交给 DSH。DSH 由此把这次外部工具调用渲染为原生工具卡片（终端输出、diff、文件读等）。
- 外部工具**真正执行在外部 Agent 侧**（OpenCode/其他 Agent），DSH 并不执行它、也不套 DSH 沙箱/工具白名单；DSH 只做了模型 tool-call 的落地（用于卡片、审批/权限交互、步骤推进）。镜像工具在 DSH tool pipeline 中仍会经过 policy/auto-review 等（按其被调用的形态）。
- 注意：这是模型直接发出的 tool-call（`name = connector_tool_mirror`）。**在默认 `ptc` 预设下，模型直接可见的根工具只有 `run_code`**（我们真实桌面实测 `visibleTools = ["run_code"]`）；按 DSH 的 `ToolsService.execute` 的 `reject` 逻辑，`connector_tool_mirror` 这种 host 注册工具在 ptc 下是 PTC binding，模型直呼会被判 `UNKNOWN_TOOL`。该插件代码中未见针对 `ptc` 预设的特殊处理，文档也未提及 PTC。推测它在 native/standard 等预设下工作；若要在 PTC 预设使用，需要额外解决。**这是借鉴它时需要自行验证/适配的点。**

### 2.4 权限/提问映射

- 外部 Agent 通过 AAP 的 `Interaction`（permission / question 等）发起阻塞交互；`ApprovalBridge.syncInteractions` 在 watch 快照中同步阻塞 interactions。
- 对 permission：若当前 DSH 会话权限为全访问（`danger-full-access`/auto 等判定 `isFullAccessPermission`），自动选允许动作 `aap.interact(...)`；否则转换为 DSH `userQuestions.ask({ agent: targetRoot, questions: plan.questions, signal })`，由 DSH 原生提问/卡表单 UI 回答（root agent：若当前是 subagent，用 `ctx.subagents.rootOf` 找 root），答案 `aap.interact` 回传外部 Agent。即**外部权限请求最终以 DSH `ask_user_question` 风格 UI 呈现，而不是走 DSH `ctx.approval.request`**（与我们的 DSH 执行工具时的原生审批不同）。
- 外部 Agent 的 Ask/Question 同样映射为 userQuestions 表单/选项。

### 2.5 其它相关模式

- `connector_subagent`：用 DSH 原生 `ctx.subagents.startActivation({ provider: "spawn", childId, parent, prompt, agentOptions: { provider: "connector", model: agentId }, ... })` 创建一个**标准可继续子 Agent 会话**，其模型就是外部 agent；子会话里的工具镜像/审批走同一套。
- `connector_subagent` 同样拒绝 `agent = "dsh"`（避免把 DSH 自己再代理回 DSH）。
- 外部会话/回合异常、取消、模型切换、agent disposed 都会清理 active turn、interrupt 外部 Agent、取消镜像等待和审批等待。
- DSH 侧的 `ApprovalBridge` 与 AAP `InteractionHub` 是两个不同方向的交互桥：AAP InteractionHub 用于对外 ACP/AAP 客户端展示 DSH 的审批/提问；proxy 的 ApprovalBridge 用于把外部 Agent 的权限/提问呈现在 DSH 里。

## 3. 对 dsh-opencode-bridge-next 的启示

### 可直接借鉴/已被验证可行的

1. **LlmAdapter 在 stream 中返回真实 DSH tool-call、并在多个 DSH step 间保持外部会话状态**：这正是我们选定的「让嵌套调用挂在真实 root tool call 之下」的 A1 形态。它的实现证明 `stream()` 可以 yield tool-call 块并以 `finish: {kind:"tool-calls"}` 结束当前 step，DSH 执行工具后下一 step 再次调用 adapter；adapter 用 sessionId 关联 active turn 继续消费外部事件。跨 step 的 ACP 会话/`session/prompt` 保持可以通过（我们需用 ACP 而非 AAP，但模式相同）。
2. **辅助请求分流**：`options.purpose !== undefined` 时转给主/其他非桥接 provider（或本地回退），防止标题/压缩/auto-review 请求递归进桥接自身——直接解决我们列出的疑点（auxiliary/auto-review 审查模型路由）。
3. **用宿主工具注册 + `output/presentationMeta/presentCall/presentResult`** 接入 DSH 原生工具卡片/展示，用 `ctx.tools.restrict` 隐藏内部工具；按 `session/event` 的 `model/selection` 动态同步可见性。
4. **外部回合中断/取消/清理**：active turn 按 DSH session 管理，signal aborted 时中断外部会话、结束事件队列；模型切换时释放旧 turn；agent disposed 时清理。
5. **会话账本/模型目录**：store 绑定 DSH session ↔ 外部 session；模型列表来自外部 agent 目录，支持模型切换与策略。

### 不能直接照搬、需要调整的点

1. **它的工具是「镜像」而非 DSH 执行**：`connector_tool_mirror` 只等待外部 Agent 自己执行工具的结果，DSH 的沙箱、工具白名单、DSH 审批策略不会作用到这些工具上；权限只通过 userQuestions 弹窗并由外部 Agent 自己强制执行。本项目目标是让 OpenCode 的修改/写入/执行回到 DSH 真正执行（遵守 DSH 权限/沙箱/auto-review），因此我们的 yielded tool-call 必须落到**真实 DSH 执行的工具**上（DSH 的 `run_code` 或我们自己注册并真正执行 PTC/受控工具的桥接工具），而不是纯等待的 mirror；或者借鉴它的「外部 Agent 执行 + 镜像」形态作为另一条可选路线（需要接受权限不归 DSH 管）。
2. **PTC 预设下的模型直调工具问题**：在 ptc 预设下模型直接可见根工具只有 `run_code`；若要 yield 自定义桥接工具（如 `dsh_run_code` 或 mirror-like bridge tool），在 ptc 下可能无法被 DSH 接受（`UNKNOWN_TOOL`）。需要实验确定：是把桥接工具放进模型可见工具面（受限 preset/自定义 root），还是让 yielded tool-call 就是 `run_code`（由 DSH root PTC registry 执行，但需解决白名单/权限工具集限制），又或者让桥接会话使用 native/standard 预设。
3. **auto-review**：它的 mirror 工具是 native 工具调用，会受 auto-review/权限策略约束（按其形态）；我们的 DSH 执行路径若用真实 root run_code / 真实工具，auto-review 也会按 DSH 的规则审查内部调用；具体在 Auto 预设下的行为需按我们的工具集实测。
4. **ACP vs AAP**：它使用 Agents Anywhere Connector 的 AAP（`watchSession`/`send`/`interact`）作为外部 Agent 控制协议（Connector 内部也支持 ACP 客户端/反向适配）。我们计划通过 `opencode acp` 直接控制 OpenCode，需要把 ACP 的 `session/prompt`、`session/update`、`session/request_permission`、`session/cancel` 映射到等价的跨 step 状态机，不能直接复用其 AAP 代码。

## 4. 建议下一步（结合参考实现）

- 先做一个最小 PoC 验证我们在 ptc 预设下的 A1 形态：adapter 在 OpenCode 需要执行 DSH 工具时 yield 一个**真实 DSH 执行的工具调用**（候选：DSH 的 `run_code`，或一个在模型工具面中可见的桥接工具），保持 ACP session/prompt 跨 step 存活；在真实桌面 Auto 预设下验证 auto-review 通过、审批卡正常、白名单/权限范围正确。
- 同时照搬它的 `options.purpose` 分流策略（把标题/压缩/auto-review 等辅助请求转到 `agentDefaultModel` 等非桥接 provider）。
- 若「真实 DSH 执行 + 白名单」在 ptc 预设下不可行，再评估：(a) 复制 connector 的 mirror 路线（OpenCode 自己执行工具，DSH 仅镜像+权限确认），或 (b) 使用 custom preset/受限 root 让模型直接调用桥接工具。
