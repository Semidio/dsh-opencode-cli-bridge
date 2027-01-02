# dsh-opencode-bridge-next

[![ci](https://github.com/semidio/dsh-opencode-cli-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/semidio/dsh-opencode-cli-bridge/actions/workflows/ci.yml)

DeepSeek Harness (DSH) ↔ OpenCode 的 v2 桥接插件：**OpenCode 作为 DSH 的模型提供方（LlmAdapter）**，但**工具执行全部回到 DSH**——OpenCode 通过 MCP 调用 `dshbridge_run_code` 时，桥接从 DSH 模型流里 yield 一个**真实的 DSH `run_code` root tool call**，由 DSH 自己的 PTC 运行时执行；权限、审批、沙箱与 auto-review 都按 DSH 原生管线生效。

> 与 v1 `dsh-opencode-cli-bridge` 的差别：v1 把 OpenCode 的工具留在 OpenCode 里执行；v2 把写文件、执行命令等动作迁回 DSH（PTC 工具），OpenCode 本地只保留只读工具，写/执行/子代理被 OpenCode 权限与策略禁用。

## 特性

- **真实 DSH root tool call**：适配器在 OpenCode 调用 MCP `dshbridge_run_code` 时中断当前 step、yield 真实 `run_code` 工具调用；DSH 执行 PTC 程序后，下一 step 把真实 tool 结果回填 MCP 响应，OpenCode 继续同一轮。因此 **Auto 权限预设**下 auto-review 能正常审查每个嵌套 DSH 工具调用，不再报 `pending root call is missing`。
- **白名单边界**：DSH `tools.restrict` 之上再加一层程序前置包装（收窄 `globalThis.tools` 命名空间），解决 `dsh-cua` 等 agent own-scope 工具泄漏；不同变体可精确控制 OpenCode 能调用哪些 DSH 工具。
- **三变体（随 DSH preset 自动切换）**：`agent`（默认；`ptc` preset 以及 `standard` 等 legacy preset 映射到 ptc/agent）、`chat`（`chat` preset）、`minimal`（`minimal` preset）；变体由 DSH 会话当前 agent preset 自动决定，**不再通过模型 id 后缀选择**，模型选择器只显示基础模型。DSH 0.4.1 已弃用 `cordis` preset，不做兼容。`ptc` 走真实 DSH root `run_code`；0.4.0 的非 PTC 原生 preset 走插件内回退兼容（见下）。
- **受控 OpenCode 运行时**：每 DSH 会话独立 XDG 目录；**从不复制真实 OpenCode `auth.json`**（不把付费 provider 凭据带入隔离运行时）；`OPENCODE_DISABLE_PROJECT_CONFIG=true`；`OPENCODE_CONFIG_CONTENT` 注入受控 primary agent（system = DSH 非工具系统提示段）、权限与硬策略；不加载用户/项目 OpenCode 插件、MCP、skills、AGENTS.md。
- **辅助请求分流**：`purpose` 非空（auto-review、标题、压缩等）的模型请求转发到 `agentDefaultModel` 或第一个非桥接 provider，避免递归进桥接自身。
- **模型目录跟随用户 OpenCode**：在**用户真实 OpenCode 环境**中运行 `opencode --standalone models`（只读查询、不隔离、不复制任何凭据），与用户在 OpenCode / OpenCode 后台允许的模型列表一致；**免费与付费模型都原样暴露，不按 free 过滤、无开关切换**（10 分钟缓存；查询失败时回退到静态免费模型列表）。
- **回合状态机**：每 DSH 回合一个 `opencode acp` 进程（跨多个 DSH step 存活）；回合结束关闭会话/网关/进程，下一回合重新 spawn 并用 `session/resume` 续接；取消/超时/新请求会中断回合并清理。
- **MCP 网关**：Streamable HTTP（127.0.0.1 随机端口 + Bearer token），server 名 `dshbridge` + **唯一工具 `run_code`** → OpenCode 模型看到 `dshbridge_run_code`；工具描述 = DSH PTC 程序说明 + 按变体过滤后的 TypeScript SDK（来自 DSH 请求中 `tools:sdk` section）。0.4.0 非 PTC preset（会话没有 `run_code`）时仍只暴露 `dshbridge_run_code`：插件按标准 run_code SDK 格式把当前会话可用 DSH 原生工具注入其描述，解析程序里的单个 `tools.<name>(args)` 调用并回退为真实 DSH 原生 tool call；没有对应工具/无法解析时返回 MCP 错误。
- **图片与文件附件**：用户图片输入以 base64 随 `session/prompt` 传入 OpenCode（ACP `image` content block）；用户上传的其它文件（含音频/视频）由 DSH 投影为文件句柄文本，桥接解析后以 ACP `resource_link`（准确 MIME）附给 OpenCode——音频/视频/PDF/图片作为媒体附件交给支持的模型，其它文件由 OpenCode 内联文本或保存可读副本；DSH 工具结果中的图片（如 `read_image`、cua 截图）通过 MCP `image` 内容块回传给 OpenCode 模型。

## 前置要求

| 依赖 | 要求 |
|---|---|
| DeepSeek Harness | 0.4.x（本机实测 0.4.0-rc.2 桌面版；0.4.1-alpha.1 headless 的 PTC 行为在 spikes 04 验证过） |
| DSH 会话模式 | 支持所有 DSH preset：`ptc`（0.4.1 默认）走真实 DSH root `run_code`；`chat`/`minimal`/`standard` 等原生 preset（无 `run_code`）由插件内兼容回退到对应的 DSH 原生工具调用。`standard` 等 legacy preset 视同 `ptc`（agent 变体）；0.4.1 已弃用的 `cordis` 不兼容 |
| Node.js | ≥ 20（DSH 自带的运行时就够） |
| OpenCode CLI | v2.x，实测 v2.7.0（`opencode acp` 与 `opencode models` 可用；模型目录取自用户真实 OpenCode 环境允许的模型） |
| 构建工具 | TypeScript 5.6+（仅开发构建需要；`lib/` 已提交时运行期不需要） |

## 安装

```sh
# 在项目根目录构建（需要 typescript 与 @types/node）
npm install
npm run build

# 打包并安装到 DSH profile（Desktop 的 profile 名是 desktop）
npm pack
dsh plugin --profile desktop add ./dsh-opencode-bridge-next-0.1.4-rc.7.tgz
```

仓库根目录已附预构建 tarball `dsh-opencode-bridge-next-0.1.4-rc.7.tgz`（可用 `node scripts/pack.mjs` 重建，不依赖 npm）（`package/` 顶层结构，与 `npm pack` 产物一致），可直接 `dsh plugin --profile desktop add ./dsh-opencode-bridge-next-0.1.4-rc.7.tgz`。

也可以在 profile 的 `cordis.patch.yml` 手动加入（开发期热加载可直接指向构建产物）：

```yaml
- insert:
    - id: llm-opencode-bridge-next
      name: 'dsh-opencode-bridge-next'
      config:
        # 可选配置见下表
```

安装/重载后，模型选择器出现 **OpenCode Bridge (Next)**（provider id `opencode-bridge-next`）分组，模型来自本机 OpenCode 目录（只显示基础模型 id）。变体由会话的 DSH agent preset 自动决定：`ptc`→`agent`、`chat`→`chat`、`minimal`→`minimal`、`standard` 等 legacy→`agent`；`ptc` 走真实 root `run_code`，其他原生 preset 走插件内回退兼容。

## 配置

| 配置项 | 默认 | 说明 |
|---|---|---|
| `providerId` | `opencode-bridge-next` | DSH 模型提供方 id；避免与本机 v1 的 `opencode-bridge` 冲突 |
| `opencodeBin` | 自动发现（`OPENCODE_BIN` / scoop / PATH） | OpenCode CLI 路径 |
| `acpArgs` | `['acp']` | 传给 OpenCode 的参数（测试时可用 mock ACP 脚本） |
| `modelCacheTtlMs` | 600000（10 分钟） | 模型目录缓存 |
| `diagnosticsFile` | `~/.dsh-opencode-bridge-next/diagnostics.log` | JSONL 诊断日志 |
| `systemNote` | 无 | 附加到 OpenCode agent system 的说明 |

> **模型列表与职责边界**：插件的模型目录直接采用用户在 OpenCode 中允许的模型列表（与 `opencode models` 一致），**免费与付费模型都暴露、不做免费过滤、无需任何开关**。插件**从不复制** `~/.local/share/opencode/auth.json`，也不配置任何 provider。插件只保证**免费模型**在隔离运行时内可用（OpenCode 未带用户凭据时仍提供免费模型）；付费模型的可用性取决于用户自己的 OpenCode 后端/凭据，插件不保证其可用。若要在 DSH 里直接接入其它付费 provider，按 DSH 自己的模型接入方式配置即可，不属于本插件职责。

模型 id：选择器只显示用户 OpenCode 允许的**基础模型 id**（无 `@chat`/`@minimal` 后缀）；具体变体与执行模式由当前 DSH 会话的 agent preset 自动决定。

## 工作原理

```text
DSH 会话（主模型 = opencode-bridge-next/<model>；变体/执行模式由当前 agent preset 自动决定）
  └─ DSH agent-loop: stream(GenerateOptions)  [每 DSH step 调一次]
      ├─ 第 1 个 step：桥接启动 MCP 网关 + opencode acp 进程 → session/new|resume(cwd, mcpServers:[dsh]) →
      │               set_config_option(model) → set_mode(dsh) → session/prompt(新用户输入)
      │   OpenCode 处理中：
      │     ├─ 文本/思考更新 → DSH text-delta / reasoning-delta
      │     └─ 调 MCP dshbridge_run_code { code, description } →
      │           [有 run_code] 桥接按变体加白名单包装 → yield 真实 DSH run_code tool-call → finish(tool-calls)
      │           [无 run_code] 解析程序中的单个 tools.<name>(args) → yield 对应 DSH 原生 tool-call（无对应工具/无法解析 → 返回 MCP 错误）
      ├─ DSH 执行真实 root tool call（PTC 程序或原生工具；权限/审批/auto-review 按 DSH 原生管线）
      │   └─ auto-review 等 purpose 请求 → 桥接转发给 agentDefaultModel（真实 DeepSeek 模型）
      ├─ 下一个 step：stream(GenerateOptions) 末尾出现真实 tool 结果 →
      │     回填 MCP 响应 → OpenCode 继续 → 可能再次调 dshbridge_run_code（循环）
      └─ OpenCode 结束（end_turn）→ 桥接输出 usage + finish(stop) → 关闭 MCP 网关 / session/close / 退出 ACP
```

- **OpenCode 本地工具**：只读 `read`/`glob`/`grep`/`skill`/`websearch` 等保留（直接执行，不经过 DSH 沙箱，这是已接受的取舍）；`webfetch`/`websearch` 的权限均已放行，但 OpenCode v2.7.0 源码中**没有本地 `webfetch` 工具实现**（模型侧不会出现该工具），本地 `websearch` 需要 OpenCode 自身的搜索 provider/额度（隔离环境不复制用户 provider 凭据/付费额度）；`edit`/`shell`/`subagent`/`execute`/`external_directory` 被 OpenCode 硬策略禁用。通过 `dshbridge_run_code` 调用 DSH 的 `web_search`/`web_fetch` 仍可用（受当前 preset 声明的工具限制），联网实际走这里。
- **DSH 工具**：OpenCode 只能通过 `dshbridge_run_code` 程序内的 `await tools.<name>(args)` 调用。`ptc` preset 下程序由 DSH 的 PTC 运行时在会话沙箱内执行，`agent` 变体暴露 DSH 绑定的全部工具（含 `cua` 与对应指引段）；`chat` 仅只读集合；`minimal` 仅 `pwsh`/`bash`/`read_image`。会话没有 `run_code` 时（0.4.0 的 `chat`/`minimal`/`standard` 等原生 preset）：兼容模式每次程序只支持一个 `await tools.<name>({...})` 调用（不支持变量/多调用/结果后处理）；可用工具 = 当前 preset 声明的工具 ∩ 变体白名单，按标准 run_code SDK 格式列在 `dshbridge_run_code` 描述中；桥接解析后 yield 对应的真实 DSH 原生 tool call；无对应工具、多个调用或无法解析时返回 MCP 错误。
- **系统提示**：从 DSH 请求的 system 消息 `source.sections` 按 section 名提取——工具指引段（`tool:*`/`tools:*`/`mcp*`，按变体决定是否保留 `computer-use:*`）不进入 OpenCode agent system；`tools:sdk` 段进入 MCP 工具描述并按白名单过滤工具声明块。
- **隔离**：`~/.dsh-opencode-bridge-next/runtime/<dsh-session>/` 下独立 `home`/`cfg`/`data`/`cache`/`state`；**不复制真实 OpenCode `auth.json`**（不把用户 OpenCode 凭据带进隔离运行时）；模型目录来自用户真实 OpenCode 环境（见「模型目录」）；项目配置、AGENTS.md 自动注入、项目/全局插件、非 `dshbridge` MCP、skills 均被压制（spikes 03 实测）。
- **会话绑定**：`~/.dsh-opencode-bridge-next/sessions.json` 记录 DSH 会话 → OpenCode 会话 id 与变体；适配器内存中的活动回合状态跨 DSH step 存活。

## 变体

| 变体 | DSH preset 映射 | DSH 工具白名单 | OpenCode 本地工具 |
|---|---|---|---|
| `agent`（默认） | `ptc`（0.4.1 默认）、`standard` 等 legacy（视同 `ptc`） | 全部 DSH 绑定（含 `cua`） | 只读保留；写/执行/子代理禁用 |
| `chat` | `chat` | read/glob/grep/web_search/web_fetch/session_* / read_image / skill / present 等只读集合 | 只读保留 |
| `minimal` | `minimal` | `pwsh`/`bash`/`read_image` | 只读保留 |


变体在每轮 DSH 请求时按当前会话的 agent preset 解析（`ptc`/`standard`→agent，`chat`→chat，`minimal`→minimal）；当变体或执行模式（PTC ↔ 兼容回退）变化时桥接会结束旧 OpenCode 会话并新建。

## 开发与测试

```sh
npm run build          # tsc → lib/
npm test               # 单元测试（test/unit）
npm run test:integration  # mock ACP + 真实 MCP 网关 + 适配器跨 step/多轮/变体测试
```

测试不依赖 DSH 宿主或 OpenCode 模型额度：`test/fixtures/mock-acp-server.mjs` 模拟 ACP 端并通过真实 MCP HTTP 调回桥接网关。真实桌面端到端与各阶段可行性证据见 `spikes/` 与 `docs/FINDINGS.md`：Spike 07 用 mock ACP 验证了真实桌面 0.4.0-rc.2 + PTC + Auto 预设下 `lib/index.js` 的完整链路（含 agent 变体写文件与 chat 变体白名单拒绝 `tools.write`）；Spike 08 验证了 DSH 0.4.1-alpha.1 headless（danger-full-access）的完整链路；真实 OpenCode ACP 已验证到 `session/new`/`set_mode(dsh)`/`tools/list`；真实模型 E2E 已通过（见下）。

### 目录

- `src/`：插件实现（见 `src/index.ts` 导出）。
- `test/`：单元/集成测试与 mock ACP fixture。
- `spikes/`：01–07 可行性 spike（ACP 生命周期、MCP 网关、配置隔离、PTC 探针、真实桌面 PoC、白名单边界、v2 端到端）。
- `docs/`：FINDINGS（发现与证据）、OPEN-QUESTIONS、REFERENCE-dsh-agent-bridge（参考实现分析）。
- `references/`：OpenCode v2.7.0 文档/源码摘录。

## 已知限制与注意事项

- **429/限流错误展示与重试**：ACP prompt 失败时，桥接从 JSON-RPC 错误 `data` 提取 `errorName`/`status`/`retryAfterMs` 追加到可见错误文案（如 `... (retry after 1h 6m 18s at 14:41)`，当天显示 `HH:mm`、跨天显示 `MM/DD HH:mm`；不再重复 `errorName`/`HTTP 429`/原始 `retryAfterMs`，也不显示 `session/prompt failed: ` 包装前缀），并透传 `status`；429/限流统一映射失败码 `RATE_LIMIT`。有效的 `providerRetryAfterMs` **始终透传**：DSH 默认重试策略为 `maxRetries: 5`、`maxDelayMs: 10000`，当 `providerRetryAfterMs > maxDelayMs` 时直接不重试并报错（因此长冷却会立即报错、冷却时长显示在文案中）；`<= maxDelayMs` 时等待后重试；没有 `retryAfterMs` 时才走本地退避重试 5 次。5xx → `SERVER`。
- **MCP server 名**：桥接的 MCP server 名为 `dshbridge`（OpenCode 模型看到 `dshbridge_run_code`）。不要改回 `dsh`：OpenCode 对名为 `dsh` 的 MCP server 会把免费模型请求报成 `Free usage limit reached`（同一隔离环境/同一模型下 A/B 验证；与额度、凭据无关）。 OpenCode agent 权限 allow 规则也必须是 `dshbridge_*`（不是旧的 `dsh_*`），否则 `dshbridge_run_code` 会被 agent 的 `* deny` 挡住，模型只能使用本地 read/glob，无法调用 DSH 的 web_search/web_fetch 等工具。
- **DSH preset 兼容**：`ptc` 下走真实 root `run_code`（PTC 程序、auto-review 正常）。0.4.0 的非 PTC 原生 preset（`chat`/`minimal`/`standard`）没有 `run_code`，桥接采用插件内回退：每次 `dshbridge_run_code` 仅支持单个 `tools.<name>({...})` 调用（不支持变量/多调用/结果后处理），解析后 yield 对应 DSH 原生工具调用；可用工具受当前 preset 声明与变体白名单交集限制，缺失工具/解析失败/多个调用返回 MCP 错误。0.4.1 已弃用的 `cordis` preset 不兼容。
- **真实模型 E2E 已通过（2027-01-02）**：真实桌面 Auto 预设下跑通：模型调 MCP `dshbridge_run_code` → 真实 root `run_code` → 嵌套 `tools.write` 写出文件 → 结果回传 → `REAL2-DONE` 收尾（Spike 07）。该次验证因免费模型当时被短期探测限流，临时用了 `deepseek/deepseek-flash`（OpenCode `auth.json` 的凭据）；**此后插件不复制任何 OpenCode 凭据**。模型目录跟随用户在 OpenCode 中允许的模型列表（免费/付费均暴露），但只保证免费模型在隔离运行时可用；`opencode/*` 免费模型高频调用会报 `Free usage limit reached`，属 OpenCode 侧限流。
- **审批映射**：OpenCode 本地工具权限使用 allow/deny 规则（无 `ask`），避免 OpenCode 弹出客户端权限卡；DSH 工具的审批/auto-review 仍由 DSH 原生管线弹出与决定。OpenCode 的 `session/request_permission` 尚未映射到 DSH 审批 UI（缺省 fail-closed）。
- **展示**：OpenCode 的 `tool_call`/`tool_call_update` 更新（包括本地只读工具卡）当前不转成 DSH 工具卡；DSH 侧只显示真实 `run_code` 卡片与文本/思考。OpenCode 本地工具的展示与审计需要在后续版本补充。
- **白名单包装非安全沙箱**：PTC 程序仍可使用 Node API（受 DSH PTC 进程沙箱/权限模式约束）；包装解决的是「OpenCode 通过 `tools.*` 可调用的 DSH 工具集合」与 SDK 一致性。
- **媒体与附件**：用户上传的图片以 `image` 块转发；其它文件（含音频/视频）以 ACP `resource_link`（带准确 MIME）附给 OpenCode。OpenCode 将下列音频/视频视为媒体附件并按模型能力转发：`audio/wav`、`audio/mpeg`、`audio/aiff`、`audio/aac`、`audio/ogg`、`audio/flac`、`audio/mp4` 以及 `video/mp4`、`video/mpeg`、`video/quicktime`、`video/x-msvideo`、`video/x-flv`、`video/webm`、`video/x-ms-wmv`、`video/3gpp`（对应扩展名 `.wav/.mp3/.aif/.aiff/.aac/.ogg/.flac/.m4a`、`.mp4/.mpeg/.mpg/.mov/.avi/.flv/.webm/.wmv/.3gp`）；其它容器会按普通文件保存副本，由模型用工具按需读取。能否理解音视频/PDF 取决于所选 OpenCode 模型。DSH 工具结果中的图片（如 `read_image`、cua 截图）通过 MCP `image` 内容块回传 OpenCode（OpenCode 的 MCP 结果仅对 `image/png|jpeg|gif|webp` 与 `application/pdf` 内联为模型可见媒体；其它二进制为文件路径文本）。工具结果中的 `file` 块仍为占位文本。
- **会话语义**：新回合只把新增的真实用户消息（`source.kind === 'user'`）发给 OpenCode；DSH 压缩/改写历史或消息数回退时 OpenCode 会话绑定可能过期，目前会自动新建会话（历史上下文可能丢失）。
- **DSH 版本**：真实桌面 0.4.0-rc.2（ptc + Auto，mock ACP）与 DSH 0.4.1-alpha.1 headless（danger-full-access，mock ACP）均已端到端通过（Spike 07/08）；0.4.1 桌面 Auto 的 auto-review 行为尚未复验。
- **非 Auto 权限预设**：DSH headless danger-full-access 与真实桌面 ptc 会话（子 Agent 预设 danger-full-access、无 auto-review 参与）均已通过（Spike 07/08）。

## 许可

MIT
