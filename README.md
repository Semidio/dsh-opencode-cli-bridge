# dsh-opencode-bridge

[![ci](https://github.com/semidio/dsh-opencode-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/semidio/dsh-opencode-bridge/actions/workflows/ci.yml)

DeepSeek Harness (DSH) ↔ OpenCode 桥接插件：OpenCode 作为 DSH 的模型提供方（`LlmAdapter`），工具调用通过 MCP 回到 DSH 执行。OpenCode 调用 `dshbridge_run_code` 时，桥接从模型流中 yield 真实的 DSH `run_code` tool call，由 DSH 的 PTC 运行时执行；权限、审批、沙箱与 auto-review 均走 DSH 原生管线。本项目基于 [dsh-opencode-cli-bridge](https://github.com/Semidio/dsh-opencode-bridge/tree/legacy) 重构。

## 特性

- **工具在 DSH 执行**：OpenCode 通过 MCP 工具 `dshbridge_run_code` 调用 DSH 工具；`ptc` preset 下 yield 真实 root `run_code`，非 PTC preset（无 `run_code`）自动回退为单个 DSH 原生 tool call。
- **按 DSH preset 自动切换变体**：`ptc` → `agent`，`chat` → `chat`，`minimal` → `minimal`，`standard` 等 legacy preset 视同 `ptc`；模型选择器只显示基础模型 id。
- **受控 OpenCode 运行时**：每个 DSH 会话使用独立 XDG 目录与受控配置；不复制真实 OpenCode 的 `auth.json`，不加载用户/项目插件、MCP 与 AGENTS.md；只挂载桥接的 `dshbridge` MCP 网关。
- **模型目录跟随 OpenCode**：读取用户真实 OpenCode 环境允许的模型列表（免费/付费均展示，缓存 10 分钟）；免费模型在隔离运行时可直接使用，付费模型取决于用户自己的 OpenCode 配置。
- **辅助请求分流**：auto-review、标题、压缩等 `purpose` 非空请求转发给 `agentDefaultModel` 或第一个非桥接 provider。
- **附件与媒体**：用户图片以 ACP `image` 转发，其它文件（含音频/视频）以 ACP `resource_link` 转发；DSH 工具结果中的图片以 MCP `image` 回传。
- **插件管理页自检**：在 DSH 的 Plugins 页打开 `dsh-opencode-bridge` 插件的 **设置** 标签，可查看快速自检结果（插件配置、OpenCode CLI 路径与版本、模型列表与缓存、运行目录、会话映射、隔离运行时；诊断日志与最近运行仅在存在真实错误时显示，429/限流不计为错误）；只读检查，不启动 ACP、不调用模型。
- **限流错误**：429/限流错误显示冷却时长与具体可重试时刻（如 `retry after 1h 6m 18s at 14:41`）；长冷却直接报错不重试。

## 前置要求

| 依赖 | 要求 |
|---|---|
| DeepSeek Harness | 0.4.x |
| Node.js | ≥ 20（DSH 自带运行时即可） |
| OpenCode CLI | v2.x（`opencode acp`、`opencode models` 可用） |
| 构建工具 | TypeScript 5.6+（仅构建需要） |

## 安装

```sh
npm install
npm run build
node scripts/pack.mjs
dsh plugin --profile desktop add ./dsh-opencode-bridge-0.1.6-rc.1.tgz
```

仓库根目录也提供预构建的 `dsh-opencode-bridge-0.1.6-rc.1.tgz`，可直接安装。安装后在模型选择器中选择 **OpenCode Bridge**（provider id `opencode-bridge`）下的模型。

## 配置

| 配置项 | 默认 | 说明 |
|---|---|---|
| `providerId` | `opencode-bridge` | DSH 模型提供方 id |
| `opencodeBin` | 自动发现（`OPENCODE_BIN` / scoop / PATH） | OpenCode CLI 路径 |
| `acpArgs` | `['acp']` | 传给 OpenCode 的参数 |
| `modelCacheTtlMs` | `600000` | 模型目录缓存时间 |
| `diagnosticsFile` | `~/.dsh-opencode-bridge/diagnostics.log` | JSONL 诊断日志 |
| `systemNote` | 无 | 附加到 OpenCode agent system 的说明 |

## 工作原理

```text
DSH 会话（模型 = opencode-bridge/<model>）
  └─ stream(GenerateOptions)
      ├─ 启动 MCP 网关 + opencode acp → session/new|resume → 设置 model/mode → session/prompt
      ├─ OpenCode 调 MCP dshbridge_run_code
      │    ├─ 有 run_code：按变体白名单包装 → yield 真实 DSH run_code tool call
      │    └─ 无 run_code：解析 tools.<name>(args) → yield 对应 DSH 原生 tool call
      ├─ DSH 执行 tool call；下一 step 回填 MCP 响应，OpenCode 继续
      └─ 结束 → 输出 usage + finish → 关闭会话、网关与 ACP 进程
```

- **DSH 工具**：只能通过 `dshbridge_run_code` 程序内的 `await tools.<name>(args)` 调用；PTC 程序在 DSH 会话沙箱内执行。非 PTC preset 每次程序仅支持单个 `await tools.<name>({...})` 调用（不支持变量、多调用或结果后处理）。
- **OpenCode 本地工具**：保留只读 `read`/`glob`/`grep`/`skill`/`websearch`；`edit`/`shell`/`subagent`/`execute`/`external_directory` 被硬策略禁用。
- **系统提示**：从 DSH system 消息的 sections 中提取非工具段作为 OpenCode agent system；`tools:sdk` 段按变体白名单过滤后作为 MCP 工具描述。
- **隔离与会话**：运行时目录 `~/.dsh-opencode-bridge/runtime/<dsh-session>/`；`sessions.json` 记录 DSH 会话与 OpenCode 会话的映射，下一回合用 `session/resume` 续接。

## 变体

| 变体 | DSH preset | DSH 工具白名单 | OpenCode 本地工具 |
|---|---|---|---|
| `agent`（默认） | `ptc`、`standard` 等 | 全部 DSH 绑定工具（含 `cua`） | 只读保留 |
| `chat` | `chat` | read/glob/grep/web_search/web_fetch/session_*/read_image/skill/present 等只读集合 | 只读保留 |
| `minimal` | `minimal` | `pwsh`/`bash`/`read_image` | 只读保留 |

变体在每轮请求时按当前 DSH agent preset 解析；变体或执行模式变化时结束旧 OpenCode 会话并新建。`cordis` preset 不兼容。

## 开发与测试

```sh
npm run build
npm test                    # 单元测试
npm run test:integration    # mock ACP + MCP 网关集成测试
```

CI（GitHub Actions，Windows，Node 20/22/24）运行上述单元与集成测试；测试不依赖 DSH 宿主、真实 OpenCode CLI 或网络。

- `src/`：插件实现。
- `test/`：单元/集成测试与 mock ACP fixture。
- `scripts/`：测试运行与打包脚本。
- `docs/`、`references/`：调研记录与 OpenCode 文档摘录。

## 已知限制与注意事项

- **MCP 名称**：使用 server 名 `dshbridge`（工具 `dshbridge_run_code`），OpenCode agent 权限需允许 `dshbridge_*`。
- **429/限流**：错误文案显示冷却时长与可重试时刻（当天 `HH:mm`，跨天 `MM/DD HH:mm`）；冷却 >10s 时 DSH 直接报错不重试，≤10s 时等待后重试；5xx 映射为 `SERVER`。
- **本地联网**：OpenCode v2.7.0 没有本地 `webfetch` 工具；本地 `websearch` 需要 OpenCode 自身的搜索 provider。联网请通过 `dshbridge_run_code` 调用 DSH 的 `web_search`/`web_fetch`。
- **审批与展示**：OpenCode 本地工具使用 allow/deny 规则，其 `session/request_permission` 未映射到 DSH 审批 UI（缺省拒绝）；OpenCode 本地工具卡不显示在 DSH 中。
- **白名单包装不是安全沙箱**：PTC 程序仍可使用 Node API，受 DSH 进程沙箱与权限模式约束。
- **会话语义**：新回合只发送新增的真实用户消息；上下文被压缩或改写时可能自动新建 OpenCode 会话，历史上下文可能丢失。
- **媒体**：音频/视频/PDF 等能否理解取决于所选 OpenCode 模型。

## 许可

MIT
