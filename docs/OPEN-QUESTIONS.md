# dsh-opencode-bridge-next 剩余疑点与待验证问题（2027-01-01）

> 背景：真实桌面实测发现 Auto 权限预设下 auto-review 会拒绝「在 LlmAdapter 流内由桥接自建 registry 发起的嵌套工具调用」。已决定方向：**改造接入方式，让嵌套调用挂在真实 DSH root tool call 之下**。以下为在该方向下仍存在的主要疑点与必须验证的问题。

## A. 接入形态与主链路（最高优先级，决定整体设计）

1. **形态选型尚未定稿**：
   - A1：保留 LlmAdapter（OpenCode 仍是「模型提供方」），但在 OpenCode 调用 MCP `dsh_run_code` 时，桥接从 `stream()` 返回一个真实的 DSH 工具调用（如 `run_code`），让 DSH 执行真实 root tool call，下一 DSH step 再把 tool result 喂回 OpenCode 继续同一轮。
   - A2：把桥接改成/增加一个 DSH 工具（如 `opencode` 工具），由 DSH 自己的主模型（deepseek-account 等）调用，OpenCode 成为子代理式工具；OpenCode 内部的 DSH 工具调用挂在 `opencode` 这个真实 root tool call 之下。
   - A3：作为 DSH 官方外部子代理 provider（类似 dsh-subagent-acp）接入。
   - 需要确认用户想要哪种产品语义：OpenCode 继续充当主模型，还是作为 DSH 主模型可调用的子代理/工具？这决定后续 ACP 生命周期、提示词来源、模型选择入口与审批归属。
2. **若走 A1（LlmAdapter 返回真实 tool-call）**：
   - DSH 对模型声明的工具受 preset 限制：默认 `ptc` 下只有 `run_code` 一个入口。桥接要如何让「OpenCode 发起的 dsh_run_code」变成真实 root tool call？直接发 `run_code` 调用会由 DSH 自己的 PTC registry 执行，绑定的是该 preset 的全部工具，不再是桥接白名单——**白名单如何保持**？是否需要受限 preset / 工具限制 / 自定义工具入口？
   - **跨 step 的 ACP 状态机**：一个 OpenCode `session/prompt` 回合中途可能多次调用 MCP `dsh_run_code`；每次都需要中断 DSH 的模型流、让 DSH 执行工具、下一 step 继续。此时 OpenCode ACP 进程与挂起的 `session/prompt`/MCP 请求必须跨 DSH step 存活，与原定「每 DSH 回合一个临时 ACP 进程、回合结束关 stdin」冲突。需要重新定义「DSH 回合」与 ACP 进程生命周期：跨 step 保活是否可靠？DSH 取消/新用户消息/压缩/会话切换时如何收尾？
   - 多个 tool call、并行工具调用、assistant 文本/思考分片如何映射到 DSH 多 step 的消息；tool-call id 与 OpenCode 请求 id 的对应；DSH UI 上多 step/多工具卡片的呈现与可用性是否可接受。
   - `options.tools` 中没有 `dsh_run_code`/`opencode` 等自定义名字：桥接返回的 tool-call 必须是 DSH 已声明的工具，否则会被判 UNKNOWN_TOOL。是否需要注册/扩展模型可见工具（host 工具在 ptc 下只是 binding，不是直接入口）。
3. **若走 A2（桥接作为 DSH 工具）**：
   - DSH 主模型由谁承担（用户的 DeepSeek 账号模型？），是否接受「DSH 模型 → opencode 工具 → OpenCode」的双层模型/双份系统提示词；用户原本希望 OpenCode 是模型，需确认语义变化。
   - 默认 `ptc` preset 下模型只能直接调用 `run_code`，`opencode` 工具会成为 PTC binding（root run_code 的嵌套调用）；OpenCode 内部再调 DSH 工具就变成「嵌套里的嵌套」。auto-review 目前只认 native root call + 一层 ptc-inner start（`visibleParentKeys` 只加 native 工具块）；**是否能让 DSH/auto-review 认可这种层级**需实测（或需改用 native/standard 预设、或提供合适的 root 归属机制）。
   - 工具定义如何进入用户可见的工具面（host 工具在 ptc 下通过 SDK 绑定；在 standard/native 下作为直接工具）；模型选择/session 账本如何与 DSH 模型选择共存；辅助模型/子代理模型路由。
4. **是否有官方支持的接入 seam**：DSH 0.4.x 是否提供插件发起「带真实 root call 的工具执行」或外部子代理 provider（如 `dsh-subagent-acp` 类）的公共接口，能天然满足 auto-review/审批/审计，而不是自行伪造会话事件；0.4.1+ 的接口是否有变化。

## B. Auto-review（Auto 权限预设）相关

5. **Auto-review 在新架构下的行为**：若 OpenCode 的每次 `dsh_run_code` 变成 DSH 真实 root `run_code` 调用，auto-review 会跳过 root run_code 本身，但会逐一审核其内部的嵌套 PTC 工具调用（调用 reviewer 模型，必要时弹用户审批卡）。需要实测：延迟/卡片数量是否可用、拒绝/超时如何回传 OpenCode、用户连续审批体验；`dsh_run_code` 内多个工具调用是否每个都触发 review。
6. **Reviewer 模型路由/递归风险**：auto-review 的 auxiliary slot 默认 `defaultModel: "primary"`。如果主模型是桥接（A1 形态），审查请求 `purpose="auto-review"` 可能再次进入桥接自身 → 递归/死锁；如果走用户桌面 profile 的 `auxiliary-model`（当前配置指向 `opencode-bridge/opencode/deepseek-v4.1-flash-free`），标题/压缩/审查等辅助请求也可能经桥接。需要确定：哪些 `purpose` 必须由桥接代理到真实 DeepSeek 模型或直接拒绝；或调整 profile 配置；并在真实 Auto 模式验证不会自循环。
7. **合成/真实 root 调用的一致性**：如果新方案仍需自行合成 `tool/ptc-dispatch-start` 等会话事件来满足 auto-review，是否会被 DSH 的会话校验/后续版本/其他插件（session-query、token-meter、UI、rewind、team）判定不一致；优先使用真实 DSH 执行链路，不做欺骗性伪造。

## C. OpenCode 侧模型行为（Spike 03 遗留，配额阻塞）

8. **模型级隔离验证尚未补跑**：`opencode/deepseek-v4.1-flash-free` 等免费模型在 09:38 UTC 全部 `Free usage limit reached`；matrix 的模型级用例（实际调 `dsh_run_code`、`blockedWrite`、`question`/elicitation、`systemMarker`）未完成。需配可稳定跑完的模型。
9. **受控自定义 agent 是否真正按设计工作**：`agents.<id>.system` 替换后的最终模型行为（模型是否确认拿到受控 system）；`permissions` 数组（`execute deny`、`* deny` 后再放行只读 + `dsh_run_code`）与 `policies`（`mcp.use`、`plugin.use`、`tool.use`）组合下，本地 shell/edit/write/subagent/execute/其它 MCP 是否全部被挡；`dsh_run_code`/`dsh_*` 动作名在真实模型调用时的匹配；`question` 工具与 elicitation 行为。
10. **`session/request_permission` 兜底路径未真实触发**：目前真实桌面审批是探针通过 `tools/pre-execute` 强制 `ask` 触发的嵌套工具审批，不是 OpenCode 主动发出的权限请求。需要验证：当 OpenCode 仍发起 permission（如读 `*.env` 的 ask 规则或本地只读工具触发）时，ACP `session/request_permission` → DSH `ctx.approval.request` 映射，只回 `once`、不保存 always、取消/fail-closed。
11. **模型通过 MCP 调用 `dsh_run_code` 的可用性**：MCP 工具描述包含 PTC 说明 + ~5.7KB SDK 时免费/常用模型能否稳定按 SDK 写程序（尤其 `tools.write` 的 `inspect` 输出约定、`{{model}}` 等的差异）；不同模型/上下文窗口的兼容性；结果只有 logs（最终表达式值不返回外层）的提示与约定。
12. **实时流式与逐轮可见**：`session/update` 到 DSH 消息/思考块/工具卡片的映射（是否真流式、逐轮输出）、思考/工具调用展示与 DSH 侧是否去重；OpenCode 工具调用 `tool_call`/`tool_call_update` 与 DSH `tool/ptc-dispatch` 合并问题。

## D. 生命周期、性能与 MCP 网关实现

13. **ACP 生命周期需按新形态重测**：跨 DSH step 保活 ACP 进程（`session/prompt` 挂起中让 DSH 执行工具再回填）是否可靠；若改为每 step spawn + `session/resume`，OpenCode 回合上下文与进行中的 MCP 请求是否可恢复/中断；每轮/每 step 冷启动耗时（spawn + initialize + resume + mcpServers）。
14. **MCP 网关真实实现缺失**：Spike 02 只验证了 mock MCP server 与命名规则（server `dsh` + tool `run_code` → 模型看到 `dsh_run_code`）；真实 HTTP/stdin server、每轮 token 鉴权、端口/进程清理、`mcpServers` 在 resume 中的重新绑定尚未用真实 DSH 插件闭环验证。
15. **取消/超时/恢复**：DSH 取消/用户打断 → 挂起的嵌套工具审批与 OpenCode `session/cancel` 的联动；进程异常退出后下一轮 resume；孤儿进程/端口/临时文件清理；`session/close`/旧会话数据保留；标题、压缩等自动任务被提前中断的影响。
16. **多会话并发**：多个 DSH 会话同时各跑 OpenCode ACP + 每轮 MCP 网关的进程/端口/token/临时目录隔离；同 cwd 目录级 `mcpServers` 作用域的副作用；一个会话的 DSH 工具调用不能误归属到其他 agent。

## E. 配置、提示词与版本差异

17. **真实桌面 preset 下非工具提示词的过滤规则**：真实桌面 33 个 sections 中哪些进入 OpenCode `system`（`behavior:progress-updates`、`timeline:planning`、`context:file-reference`、`ui:deliverable-file-references`、`harness:source`、`app:web-surface` 等 DSH 宿主专属段是否排除）；工具 guidance 名字不总是 `tool:` 前缀（如 `computer-use:dsh-cua`）；`mcp-resource-servers`/`mcp:agent-hud` 是否排除；`{{model}}` 应渲染为 OpenCode 模型还是 DSH 外层模型名。
18. **三变体与提示词组合验证**：`agent`（默认）/`chat`（web_search/web_fetch）/`minimal`（shell）的绑定集、`system`、权限模板；`chat`/`minimal` 的 `complete: true` persona 提取；`tools:ptc-only` + `tools:sdk` 放入 `dsh_run_code` MCP 描述后的最终模型行为；`tools.read` 示例句在 read 未绑定时是否需改写。
19. **版本差异**：真实桌面是 0.4.0-rc.2；0.4.1-alpha.1 只在 headless 测过。0.4.1 的 auto-review/权限预设/preset 默认值（ptc）是否与 0.4.0-rc.2 行为一致（尤其 0.4.1 提到 "Auto 模式改为执行前审查整套程序" 是否改变 auto-review 条件与粒度）；目标基线（0.4.1+）上的真实桌面验证仍需补做。
20. **本机 profile 特有配置的影响**：桌面 profile 安装了 `@deepseek-ai/dsh-experimental-auto-review`、rewind、session-search、agent-team、timeline 等，`auxiliary-model` 指向 `opencode-bridge`，`subagent-model-selection-settings.allowedModels` 含 `opencode-bridge`。需要确认真实使用时这些功能（auto-review、标题/压缩、子代理、rewind 等）与桥接生成的会话事件是否兼容，及是否需要避开这些配置（干净 profile 验证）。
21. **配置隔离在真实桌面完整环境的复验**：Spike 03 的 `OPENCODE_DISABLE_PROJECT_CONFIG=true` + 隔离 XDG + 受控配置 + `policies` 优先级结论（AGENTS.md 不自动注入、项目插件/MCP/skill/agent 被压制、policies 更广来源覆盖更窄来源）目前只在独立 spike 环境验证；在真实桌面宿主（含已有 OpenCode 全局配置/凭据、托管/Console policies）下需要复验；OpenCode 本地只读工具读边界是否接受（目前是取舍）。

## F. 结果、展示与用户环境

22. **会话历史/投影一致性**：真实桌面宿主里，桥接产生的工具调用/结果/嵌套 dispatch 事件与 DSH 的 session-query、token-meter、rewind、timeline、UI 消息投影是否一致；若采用真实 root tool call 方案，OpenCode 侧历史与 DSH 侧历史的对应、恢复、压缩、标题如何映射。
23. **展示去重与交互**：OpenCode 的 `session/update` 工具/思考块映射与 DSH 原生工具卡片是否重复；审批卡在多层嵌套（root run_code / opencode 工具 / 内层 DSH 工具）下的文案、归属与可操作性；DSH 一轮被拆成多个 model step 时 UI 是否可接受。
24. **性能与额度**：每轮/每 step 启动开销、run_code worker 启动、auto-review 模型调用额外延迟与 token；OpenCode 免费模型配额不稳定（已被 blocked 一次），非免费凭据路径与费用可见性。

## 建议优先验证顺序

1. 先做接入形态的最小 PoC 并拍板（A1 vs A2/A3）：重点验证真实 Auto 权限预设下「真实 root tool call + 嵌套/多层调用」能否通过 auto-review，以及跨 DSH step 的 ACP 状态机是否成立（A1）或桥接工具的层级能否被 auto-review 认可（A2）。
2. 清理辅助模型/审查模型路由（B6），确保桥接活跃时不会自循环或重复消耗配额。
3. 用稳定模型补跑 Spike 03 的模型级隔离矩阵（C8–C11）。
4. 按新形态重测生命周期/性能/MCP 真实网关（D13–D16）。
5. 最后收敛提示词过滤、三变体与真实桌面/0.4.1 版本回归（E17–E21）和展示一致性（F22–F24）。
