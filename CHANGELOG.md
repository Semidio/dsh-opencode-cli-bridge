# Changelog

## 0.1.6-rc.1 (2027-01-02)（预发布）

- 插件管理页新增快速自检页面：Client 半区只注册 `plugins.bundle.config`（key `dsh-opencode-bridge`），直接渲染在 Plugins 页 `dsh-opencode-bridge` 插件的“设置”标签；不注册 `settings.section`、不进入 Settings 导航；不提供深度 ACP/模型探测。
- Host 注册只读路由 `GET /api/opencode-bridge.selfcheck`：检查插件配置、OpenCode CLI 路径与版本、用户环境模型目录、运行目录可写、会话映射、诊断日志、隔离运行时 `auth.json` 副本与最近真实 ACP 错误摘要；不启动 ACP、不调用模型。
- 自检结果精简：移除“插件与提供方”冗余行（版本/providerId 已在页面头部）；模型缓存时长与模型列表合并展示，模型以列表项显示；会话映射显示 DSH 会话 → OpenCode 会话（variant/更新时间）；诊断日志与最近运行仅在存在非 429 的真实错误时显示，429/限流不计为错误/警告。
- `package.json` 增加 `./client` 导出与 `dsh.client.platform=web`；新增 `scripts/build-client.mjs` 将 `src/client.js` 复制到 `lib/client.js`，构建/测试脚本同步执行。单元测试 28 项 + 集成测试 11 项连续两轮全绿（新增自检、路由、Client 槽位与插件接线测试）；以预发布 `0.1.6-rc.1` 打包安装；等待用户确认后再转正式版 `0.1.6`。

## 0.1.5 (2027-01-02)

- 项目统一更名为 `dsh-opencode-bridge`：npm 包名/插件包 `dsh-opencode-bridge`、插件名 `llm-opencode-bridge`、模型 provider id `opencode-bridge`、模型提供方显示名 `OpenCode Bridge`、打包产物 `dsh-opencode-bridge-<version>.tgz`。
- 运行时目录与标识同步更新：状态/运行时目录由 `~/.dsh-opencode-bridge-next` 改为 `~/.dsh-opencode-bridge`（诊断日志 `diagnostics.log`、`sessions.json`、`runtime/<dsh-session>/`），环境变量改为 `DSH_OPENCODE_BRIDGE_HOME`；ACP clientInfo 名称改为 `dsh-opencode-bridge`。
- MCP server 名仍为 `dshbridge`、工具仍为 `dshbridge_run_code`（不变）。README 同步更新安装命令、provider id、配置默认值与路径；GitHub 仓库已更名为 `Semidio/dsh-opencode-bridge`。
- 从旧包 `dsh-opencode-bridge-next` 升级：先移除旧包/旧 provider 引用，再安装 `dsh-opencode-bridge-0.1.5.tgz` 并把模型配置中的 provider 改为 `opencode-bridge`。单元测试 22 项 + 集成测试 11 项连续两轮全绿；正式版 `0.1.5` 已打包安装并热重载。

## 0.1.4 (2027-01-02)

- 正式版发布（由 0.1.4-rc.1 → rc.7 定稿）。
- MCP server 更名为 `dshbridge`（工具 `dshbridge_run_code`），修复免费模型因 MCP server 名为 `dsh` 被 OpenCode 误报 `Free usage limit reached` 的问题；OpenCode agent 权限同步为 `dshbridge_*`，恢复 DSH `web_search`/`web_fetch` 等工具调用。放行 OpenCode 本地只读 `webfetch`/`websearch` 权限（实测 OpenCode v2.7.0 无本地 webfetch 实现，本地 websearch 需 OpenCode 自身 provider），仍禁用写/执行/子代理。
- 429/限流错误：从 ACP `error.data` 提取 `errorName`/`status`/`retryAfterMs`；可见文案显示 `retry after <时长> at <时刻>`（当天 `HH:mm`，跨天 `MM/DD HH:mm`），429/限流统一 `RATE_LIMIT` 并始终透传 `providerRetryAfterMs`（DSH `maxDelayMs` 10s：长冷却直接报错不重试，短冷却等待后重试）；5xx → `SERVER`。
- 补充 Windows GitHub Actions CI（Node 20/22/24，单元+集成测试）与 README badge；README 精简为项目最终呈现并更名为 `dsh-opencode-bridge`（基于 `dsh-opencode-cli-bridge` 重构）；GitHub 仓库更名为 `dsh-opencode-bridge`。单元测试 22 项 + 集成测试 11 项连续两轮全绿，正式版 `0.1.4` 已打包安装并热重载。

## 0.1.4-rc.7 (2027-01-02)（预发布）

- 简化 429 可见错误文案：去掉 `session/prompt failed: ` 包装前缀（直接显示上游 `Internal error: ...`）；有冷却时长时括号内只保留 `retry after 1h 8m 5s at 14:43`（当天 `HH:mm`，跨天 `MM/DD HH:mm`，本地时区），不再重复 `errorName`、`HTTP 429` 与原始 `retryAfterMs=...`。无冷却时长时仍保留 `(errorName; HTTP 状态)`。结构化字段（`errorName`/`status`/`retryAfterMs`/`providerRetryAfterMs`）仍记录在 `acp-prompt-error` 诊断日志与 DSH failure 的 `status`/`providerRetryAfterMs` 中。
- 单元测试 22 项 + 集成测试 11 项连续两轮全绿（新增同日/跨天可重试时刻格式化、上游报文前缀剥离与“去重冗余字段”断言）；以预发布 `0.1.4-rc.7` 重新打包并安装；等待用户确认后再转正式版 `0.1.4`。

## 0.1.4-rc.6 (2027-01-02)（预发布）

- 修复真实 429 长冷却时 DSH 仍自动重试 5 次才报错的问题：根因是失败码 `RATE_LIMIT` 命中 DSH 默认重试策略（`dsh-llm` 的 `retry-policy.ts`：`maxRetries: 5`，`retryableCodes` 默认包含 `RATE_LIMIT`/`SERVER`/`TRANSPORT`/`TIMEOUT` 等）；`dsh-llm-retry` 插件逻辑：`providerRetryAfterMs > maxDelayMs`（默认 10s）时直接不重试并报错，否则按 `providerRetryAfterMs` 等待后重试；只有缺失 `providerRetryAfterMs` 时才用本地退避（约 0.5s→1s→2s→4s→8s，带抖动）重试 5 次。
- 调整：429/限流统一映射失败码 `RATE_LIMIT`，并**始终透传有效的 `providerRetryAfterMs`**（不再设 60s 阈值；rc.4 的“>60s 不透传”与中间版 rc.5 的 `QUOTA` 方案均撤销）。效果：冷却 > DSH `maxDelayMs`（默认 10s）→ 不重试、立即报错，冷却时长仍显示在可见 message 中；冷却 <=10s → 等待后重试；无 `retryAfterMs` 的 429 → 走 DSH 默认本地重试。5xx 仍为 `SERVER`。
- 单元测试 22 项 + 集成测试 11 项连续两轮全绿（长冷却 3978000 → `code=RATE_LIMIT` 且透传 `providerRetryAfterMs=3978000`；短冷却 30000 → 透传 30000）；以预发布 `0.1.4-rc.6` 重新打包并安装；等待用户确认后再转正式版 `0.1.4`。
## 0.1.4-rc.4 (2027-01-02)（预发布）

- 真实 429（`provider.free-limit`）时从 ACP JSON-RPC 错误 `error.data` 提取 `errorName`/`status`/`retryAfterMs`（白名单校验，非法值丢弃），并追加到可见错误文案，例如：`session/prompt failed: Internal error: Free usage limit reached. ... (provider.free-limit; HTTP 429; retry after 1h 6m 18s; retryAfterMs=3978000)`；诊断日志 `acp-prompt-error` 同步记录 `errorName`/`status`/`retryAfterMs`/`providerRetryAfterMs`。
- 失败码映射：HTTP 429 或 `errorName` 匹配限流/免费额度 → `RATE_LIMIT`；5xx → `SERVER`；其余回退 `OPENCODE_ERROR`；并透传 `failure.status`。
- `providerRetryAfterMs` 仅在 `retryAfterMs <= 60000`（1 分钟）时透传；超过 1 分钟只在可见错误文案中展示冷却时长（`retry after ...; retryAfterMs=...`），避免 DSH 因长冷却等待/挂起而不正常报错。
- 单元测试 22 项 + 集成测试 11 项连续两轮全绿；真实 ACP 冒烟确认 429 错误文案与字段；以预发布 `0.1.4-rc.4` 重新打包并安装；等待用户确认后再转正式版 `0.1.4`。

## 0.1.4-rc.3 (2027-01-02)（预发布）

- 修复 rc.2 重命名 MCP server 后的权限遗漏：OpenCode agent 的 permissions allow 规则由 `dsh_*` 改为 **`dshbridge_*`**（原规则只匹配旧的 `dsh_run_code`；新的 `dshbridge_run_code` 被首条 `* deny` 挡住，模型无法调用任何 DSH 工具，只能用本地 read/glob 并回答“无法联网”）。`mcp.use` allow 保持 `resource: dshbridge`。
- 按原计划恢复 OpenCode 本地只读网络工具：agent permissions 增加 `webfetch`/`websearch` allow；从硬策略中移除 `tool.use webfetch:*`、`tool.use websearch:*`、`websearch.use *` 的拒绝规则。仍禁用本地 `edit`/`shell`/`subagent`/`execute`/`external_directory`、`plugin.use` 与非桥接 `mcp.use`。说明：OpenCode v2.7.0 源码中没有本地 `webfetch` 工具实现（权限动作名存在但模型侧无该工具），本地 `websearch` 工具可见但需要 OpenCode 自身的搜索 provider/额度（隔离环境不复制用户 provider 凭据或 OpenCode 付费额度）；实际联网通过 `dshbridge_run_code` 调用 DSH 的 `web_search`/`web_fetch`（chat/agent 等 preset 声明了这些工具）已验证可用。
- 单元测试 20 项 + 集成测试 9 项连续两轮全绿；真实模型冒烟：fallback 聊天模式模型通过 `dshbridge_run_code` 调用 DSH `tools.web_search`/`tools.web_fetch`，本地 `webfetch`/`websearch` 已放开。以预发布 `0.1.4-rc.3` 重新打包并安装；等待用户确认后再转正式版 `0.1.4`。

## 0.1.4-rc.2 (2027-01-02)（预发布）

- 修复 DSH 会话中免费模型（`opencode/*-free`）稳定报 `session/prompt failed: Internal error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.` 的问题：根因是 **OpenCode 对名为 `dsh` 的 MCP server 存在冲突/特殊处理**（同一隔离环境、同一模型、同一 config 下：MCP server 名 `dsh` → 429；`bar`/`dshbridge`/`dsh2` 或无 MCP → 正常）。
- 将桥接的 MCP server 名由 `dsh` 改为 **`dshbridge`**（OpenCode 模型看到的工具名由 `dsh_run_code` 变为 `dshbridge_run_code`）；同步更新 `policies` 中 `mcp.use` 的 allow 规则、工具描述与 README。
- 说明：排查过程中验证过把真实 OpenCode DB 的 `credential` 行（integration_id=`opencode`）同步到隔离 DB 可使请求成功，但对照实验证明**无需复制任何凭据**（无凭据时非 `dsh` 名称也正常），最终未引入凭据同步，仍只暴露免费模型/不复制 `auth.json`。
- 单元测试 18 项 + 集成测试 9 项连续两轮全绿；以预发布 `0.1.4-rc.2` 重新打包并安装到 desktop profile；等待用户确认后再转正式版 `0.1.4`。

## 0.1.4-rc.1 (2027-01-02)（预发布）

- 变体改为随 DSH 会话的 agent preset 自动切换：`ptc`→`agent`，`chat`→`chat`，`minimal`→`minimal`，`standard` 等 legacy→视同 `ptc`→`agent`；DSH 0.4.1 已弃用的 `cordis` 不做兼容。移除模型 id 后缀选择（不再暴露 `@chat`/`@minimal` 模型）与 `exposeVariants` 配置；模型选择器只显示基础模型 id。
- 新增 `resolvePreset`（通过 `ctx.agents.get(sessionId)` + `ctx.agentPresets.presetForSession/composedPreset`/session header 读取当前 preset），日志 `turn-started` 记录 `variant`/`mode`/`preset`；变体或执行模式变化时重建 OpenCode 会话。
- 不再要求 DSH 必须提供 `run_code`（移除 `PTC_PRESET_REQUIRED`）：有 `run_code` 时直接 yield 真实 DSH root `run_code`（0.4.1 ptc 方式）；没有 `run_code`（0.4.0 的 chat/minimal/standard 等原生 preset）时走插件内兼容——OpenCode 仍只看到 `dsh_run_code`，桥接把当前会话可用 DSH 原生工具按标准 `Available run_code tool <name>:` SDK 格式注入工具描述（含参数 TS 类型），解析程序中的单个 `tools.<name>({...})` 调用并 yield 对应的真实 DSH 原生 tool call；无对应工具/多个调用/参数无法解析时返回 MCP 错误（`fallback-rejected` 日志），全部可用工具由当前 preset 声明 ∩ 变体白名单决定。
- 兼容模式只做静态解析，不执行模型生成的程序；单个工具调用的结果（文本/图片）直接作为 MCP 工具结果回传 OpenCode。
- 测试：单元 18 项（新增 preset→变体映射、fallback 解析器/SDK 描述）与集成 9 项（新增 preset 选变体、fallback 工具回退、缺失工具报错、模型列表无后缀）全部通过；以预发布 `0.1.4-rc.1` 重新打包并重装 desktop profile。
- 按 `dsh-opencode-bridge` 会话的版本约定，0.1.4 先作为预发布 `0.1.4-rc.1` 推送与验证；**等待用户确认后**再转正式版 `0.1.4`。

## 0.1.3 (2027-01-02)

- 用户上传的文件（含音频/视频）转发：解析 DSH 文件句柄文本（`[File "name" (...): verbatim read-only copy saved at "path"...]`），以 ACP `resource_link`（`file:` URI + 准确 MIME）附给 OpenCode；同时支持原始 DSH `file` 块（通过附件服务 `fileHostPath`）。音频/视频按 OpenCode 支持的媒体类型映射（mp3/mp4/mov/webm/ogg/wav/flac/...），PDF/图片/文本也会正确映射。
- 音频/视频“作为文件处理”：OpenCode 对 `audio/*`、`video/*` 媒体附件按其模型能力转发给模型（Gemini 等支持的模型可直接理解），不支持的容器作为普通文件保存路径文本，由模型自行处理。
- DSH 工具结果图片回传：`lastToolResult` 收集工具结果里的 `image` 块（如 `read_image`、cua 截图），适配器读取字节后作为 MCP `image` 内容块（base64 + mimeType）随 `dsh_run_code` 工具结果返回，OpenCode 转为模型可见的图片附件；读取失败附占位文本不中断。`toolResultText` 不再输出 `[image result omitted]`。
- 诊断：`dsh-tool-result` 增加 `imageCount`；损坏图片读取记录 `tool-image-read-failed`。
- 单元测试 13 项 + 集成测试 5 项全部通过；版本 0.1.3 重打包并重装 desktop profile。

## 0.1.2 (2027-01-02)

- 模型目录改为在**用户真实 OpenCode 环境**中查询 `opencode --standalone models`（只读、不隔离、不复制凭据），与用户在 OpenCode 后台允许的模型列表一致（实测 3 个，而非隔离环境默认的 8 个）。
- 移除 `filterFreeModels`：模型列表**不再只保留免费模型**，免费与付费均原样暴露、无开关切换；静态保底仍为免费模型。
- 新增 `userOpencodeEnv`：只移除 DSH 注入的 `OPENCODE_*` 覆盖项，保留用户 HOME/XDG/凭据/配置；目录查询失败时回退静态免费列表。
- `catalog-loaded` 诊断改为 `source=user-opencode-env` 并记录模型 id 列表。
- 单元测试 9 项 + 集成测试 3 项通过；版本 0.1.2 重打包并重装 desktop profile（原版 `dsh-opencode-cli-bridge` 保持停用）。

## 0.1.1 (2027-01-02)

- 按用户澄清简化职责：插件**只把 OpenCode 免费模型像普通模型一样暴露给 DSH**，不承担付费 provider 的接入/可用性保证。
- 移除 `copyAuth`、`freeModelsOnly`、`opencodeConfig` 配置项与合并逻辑；`prepareRuntime` 永远不复制真实 `auth.json`，并删除隔离目录中已有的 `auth.json` 副本。
- 模型目录始终只保留 id 含 `free` 的 `opencode/*` 免费模型（实测 8 个）；不再暴露/配置任何付费 provider。
- 清理旧运行时与临时目录中的 `auth.json` 凭据副本；用户源 `~/.local/share/opencode/auth.json` 与 `~/.config/opencode/opencode.jsonc` 未改动。
- 单元测试 7 项 + 集成测试 3 项全部通过；重新打包并重装到 desktop profile（原版 `dsh-opencode-cli-bridge` 保持停用）。

## 0.1.0 (2027-01-01)

- 首个 v2 桥接实现：LlmAdapter provider `opencode-bridge-next`，OpenCode ACP（`opencode acp`）+ MCP Streamable HTTP 网关（server `dsh`，工具 `run_code`）。
- 真实 DSH `run_code` root tool call 映射：MCP `dsh_run_code` → 真实 root tool-call → 下一 step 回填结果；通过 Auto 权限预设 auto-review（辅助请求转发到非桥接 provider）。
- 白名单包装（程序前置 IIFE 收窄 `globalThis.tools`）+ 三变体 agent/chat/minimal（`@chat`/`@minimal` 模型后缀）。
- 隔离 OpenCode 运行时（独立 XDG + auth 复制 + `OPENCODE_DISABLE_PROJECT_CONFIG` + `OPENCODE_CONFIG_CONTENT` 受控 agent/权限/策略），系统提示与 SDK 从 DSH system section 提取并过滤。
- 回合状态机、`session/resume` 续轮、会话绑定持久化、MCP 网关 token 鉴权、取消/清理、诊断日志。
- 单元测试 5 项 + 集成测试 3 项（mock ACP 驱动真实 MCP 网关与适配器）；真实桌面 Spike 07 E2E（mock ACP）通过。
- 2027-01-02：真实桌面 + 真实 OpenCode 模型（`deepseek/deepseek-flash`）工具调用级 E2E 通过；`turn.ts` 增加 MCP 调用/DSH 结果预览诊断日志。
- 2027-01-02：默认改为不复制 OpenCode `auth.json`、只暴露免费模型（该版本的 `copyAuth`/`freeModelsOnly`/`opencodeConfig` 选项已在 0.1.1 移除）。
