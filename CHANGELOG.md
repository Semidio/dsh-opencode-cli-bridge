# Changelog

## 0.1.15（2027-01-02）· 最终版本

> 由预发布 `0.1.15-rc.1` 转正，为本项目最后一个版本；发布后主分支更名为 `legacy`，不再继续迭代。

### 改进：OpenCode 上游 429 等错误详情与冷却时长透传到 DSH

- **根因**：`map-events.ts` 把 OpenCode `type:"error"` 事件压成 generic `"upstream error"`，丢弃了
  v2.7 `error` 对象里的 `type` / `message` / `status` / `retryAfterMs`；`to-dsh-chunks.ts` 又只按
  桥级 `ErrorCode` 查静态文案表，所以 DSH 只能看到 `Upstream model error` + `UPSTREAM_ERROR`。
- **结构化提取**：新增 `src/upstream-error.ts` 白名单读取上述四个字段（缺失 message/type 时回退解析
  `response.body` 的内层错误）；不转发 headers/request/整段 payload，旧式 `error.data` 任意内容仍
  不搬运；清洗 ANSI/控制字符并限长 1000 字符。诊断新增 `upstream-error` 记录（写入 `diagnostics.log`）。
- **DSH 失败对象**：HTTP 429 / rate-limit / free-limit → `RATE_LIMIT`；HTTP 5xx → `SERVER`；其余保留
  上游 `error.type`（如 `provider.no-route`），无 type 回退 `UPSTREAM_ERROR`。`failure.message` 使用
  上游真实说明并附 `(provider.free-limit; HTTP 429; retry after 1h 9m 50s)`，同时传
  `status: 429` 与 `providerRetryAfterMs: 4190000`（来自 OpenCode 实测 `retryAfterMs`）。
- **与 DSH 重试策略的配合**：适配器策略为 `maxRetries: 1`、`maxDelayMs: 3000`；DSH `dsh-llm-retry`
  在 `providerRetryAfterMs > maxDelayMs` 的 normal 模式下不会等待自动重试（本次 419 万 ms 直接展示
  错误与冷却提示）；若冷却 ≤3s 或未给出，429 可按 `RATE_LIMIT` 重试一次。
- 桥级 `runCliBridge.errorCode` 仍为 `UPSTREAM_ERROR`（兼容既有日志/测试）；面向 DSH 的失败对象使用
  上述更具体的 code 与详情。`requests.log` 终结摘要相应记录 `finish=error:RATE_LIMIT`。

## 0.1.14（2027-01-01）

> 由预发布 `0.1.14-rc.2` 经用户实机两轮续聊验收通过后转正。

### 修复：模型切换/续聊第二轮报 `summarization input of about ... leaves fewer than 16384 output tokens`

- **根因（usage 口径）**：OpenCode `step_finish` 的 usage 是每个内部步骤的增量，桥原先跨步骤累加
  （`usageMode: "sum"`）。DSH `tokenMeter` 把 provider usage 的
  `input + cacheRead + cacheWrite + output` 当作**当前上下文压力**。实机一次长 agent 回合跑了 217 个
  内部步骤，桥回传 `input 355,621 + cacheRead 11,286,016 + output 35,068 = total 11,696,247`，
  DSH 下一步裁剪时把 1167 万 tokens 当上下文，压缩请求自然放不进 20 万窗口，报
  `summarization input of about 11676705 tokens leaves fewer than 16384 output tokens in the 200000-token context window of opencode-bridge/opencode/deepseek-v4.1-flash-free`
  （用户侧看到的 244 万是同一问题在另一会话/时刻的值）。
- **修复**：`OpenCodeEventMapper` 默认 `usageMode: "last"`，只把最后一个内部步骤的 usage 交给 DSH；
  该会话最后一步实际为 `input 1,243 + cacheRead 111,104 + output 470`（约 11.3 万 tokens），
  与真实上下文压力一致。`usageMode: "sum"` 仍显式可选（统计整轮内部步骤总消耗）。
- **效果**：经桥的多轮续聊不再因为 usage 累计虚高触发 DSH 压缩失败；模型切换/压缩按真实上下文判断。
  用户实机验收：旧会话切到 bridge 后首轮最后一步 `totalTokens=65082`（4 个内部 step 若累加为 251,472，
  会超过 20 万窗口），第二轮复用同一 OpenCode 会话且只发送 1861 字符增量，正确取回首轮历史并完成回复。

### 改进：models.dev 缺失模型的元数据从 OpenCode inference 清单补全

- models.dev 快照（`~/.cache/opencode/models.json`）缺失或缺少 `limit.context` 的模型，查询
  `https://opencode.ai/inference/v1/models`（10 分钟成功 memo / 60 秒失败缓存；网络或解析失败不阻塞目录）。
- 按 `limit.context` 补 `contextWindow`（2027-01-01 实测：`muse-ember-1.1-free` 1048576，
  `mimo-v2.6-flash-free` / `deepseek-v4.1-flash-free` 200000），按 `modalities.input` 补 `inputModalities`
  （`image/*` 归一为 `image`）。
- **通用覆盖 `opencode models` 目录里的全部模型（付费/免费），不是只针对 3 个免费模型**；模型目录仍以
  `opencode models`（即用户在 OpenCode 后台未关闭的模型）为准，被关闭的模型不会被重新暴露。
- `resolveModel` 改用未经过滤的完整目录（`resolveModelEntries`）：被设置面板隐藏但仍在会话里的模型，也能拿到
  准确的 `inputModalities` / `contextWindow`，不会回退 20 万默认值而误触发压缩。

## 0.1.14-rc.1（2027-01-01，预发布）

### 修复：切换模型 / 上下文压缩报 `no context capacity`

- **`resolveModel` / `prepareCall` 返回 `context: { contextWindow }`**（DSH `LlmResolvedModelInfo.context` 合同字段），
  修复 DSH `compaction-basic` 因拿不到上下文容量，在切换旧会话模型或 `/compact` 时抛
  `no context capacity for <provider>/<model>; configure contextWindow on that adapter model`。
- **上下文窗口来源**：`catalog-store` 读取 OpenCode models.dev 缓存（`~/.cache/opencode/models.json`）的
  `limit.context`，补齐目录条目的 `contextWindow`；缓存未收录的动态免费模型（如
  `opencode/deepseek-v4.1-flash-free`）以及非法值回退 `DEFAULT_CONTEXT_WINDOW = 200000`。
- `listModels` 仍只返回 `LlmModelInfo`（不含 `context`）；不设置 `defaultMaxTokens`（不把目录
  `limit.output` 当作每次请求的默认输出上限）。

## 0.1.13（2026-12-31）

### 新功能：发送图片

- **模型能力不再写死纯文本**：`catalog-store` 读取 OpenCode 的 models.dev 缓存
  （`~/.cache/opencode/models.json`），按 `modalities.input` 声明 `inputModalities`：
  含 `image` 的模型为 `["text","image"]`，明确纯文本的保持 `["text"]`；缓存中不存在的
  动态免费模型（如 `opencode/mimo-v2.6-flash-free`）按图文处理——OpenCode CLI 实测可经
  `--file` 正确读图。DSH 因此不会再提前把图片投影成 `[image omitted …]` 文本。
- **附件通路**：`prompt.ts` 识别 `image` 块（正文输出 `[Image: name]` 占位，纯图片消息不再被
  当作空消息丢弃）；`adapter` 通过 DSH `ctx.attachments.readImage(ref)` 读取字节，按 mediaType
  写入临时图片文件，逐个以 `opencode run --file <path>` 附加；流结束/失败/取消后清理临时目录。
  图片只随增量新消息携带（OpenCode 会话自身保留历史图片，不重复发送）；读取失败返回
  `ATTACHMENT_FAILED`，不 spawn CLI。
- 新增 `src/model-modalities.ts`：只读 OpenCode 模型缓存（mtime memo，不额外 spawn CLI）；
  缓存缺失/损坏时未知模型仍默认图文。
- `imageRequestTarget` 继续原样透传宽高与字节上限（不缩放图片）。
- **设置面板图片标记**：模型行名称后显示「图片」徽标（悬停提示「支持图片输入」），依据该模型的
  `inputModalities` 是否包含 `image`；Web 与 Desktop 面板一致。
- 能力来源说明：**在 OpenCode 的 models.dev 缓存中有定义的模型**按 `modalities.input` 判定；
  缓存中没有的动态免费模型（如 `opencode/mimo-v2.6-flash-free`）不在该目录里，按图文处理
  （实测 OpenCode CLI 可用 `--file` 正确读图）。若希望严格按目录定义把未知模型视为纯文本，
  改 `src/model-modalities.ts` 的 `withInputModalities()` 默认值即可。

> 2026-12-31：`0.1.13-rc.1`（含面板「图片」徽标，build `.2`）经用户确认图片识别无误后转正式版 `0.1.13`。
> 按 `AGENTS.md` §3.2 的新约定：同一预发布周期内若新增可感知功能/行为，应先递增预发布序号（如 `rc.2`），
> 本次经用户明确同意直接由 rc.1 转正。

## 0.1.12（2026-12-28）

### DSH 0.4 兼容（实测宿主 0.4.0-rc.1）

- **`engines.dsh` 放宽到 `>=0.2.1-0 <0.5.0`**：旧范围 `<0.3.0` 让 0.4 宿主以
  `incompatible-version` 整包跳过插件（`skippedBundles` / 面板无 provider）。
- **`imageRequestTarget` 适配 0.4 的新 `ImageRequestTarget`**：`maxBytes` 已拆为
  `maxImageBytes`（硬上限）与 `imageTargetBytes`（软目标）；现在同时返回新字段与旧
  `maxBytes`，新旧宿主都可用（本桥不缩放图片，两者都等于原图字节数）。
- **保存勾选的路由方法改为 `POST`**：DSH 0.4 的 `ConnectionFetchRoute.methods` 只允许
  `GET/HEAD/POST`（`PUT` 已移除类型）；`/api/opencode-bridge.filter` 与客户端同步改 POST，
  旧宿主同样支持。
- **`resolveWorkspace` 适配 0.4 工作区模型**：`Workspace.path` 已移除，改为
  `defaultEnvironmentId` + `workspaceRegistry.environments.mainDirectory()` 解析目录；
  旧 `workspace.path` 回退保留。首选仍是 `sessions.get(id).header.cwd`。
- 已核对未变：`LlmAdapter` 方法集合与签名、`GenerateOptions.purpose`（`session-title` 等辅助
  调用隔离继续有效）、`StreamChunk` / `TokenUsage` / `FinishReason`、`settings.section` /
  `sidebar.panellist` / `main` 槽位、`dshDesktop` 载体、主题 token、`dsh.client.platform = "web"`。

> 2026-12-28：`0.1.12-rc.1` 经用户确认无误后转为正式版 `0.1.12`（代码与 rc.1 一致，仅版本号去预发布后缀）。

## 0.1.11（2026-11-30）

### 调整

- 所有 OpenCode CLI 调用加 **`--standalone`**（私有 server），避免复用/拉起不会自动退出的
  后台 `opencode serve --service` 进程：
  - `opencode run --standalone ...`；
  - `opencode --standalone models`（目录刷新）；
  - `opencode --standalone --version`（CLI 状态探测）。
- 实测 v2.4.3：`run --standalone` 正常返回事件流，命令退出后无新增常驻进程。

## 0.1.10（2026-11-23）

### 修复

- **模型列表不更新**：目录缓存有 24h TTL + 进程内 memo，面板此前只重读缓存，「重新加载」也不会重跑
  `opencode models`。现在面板**首次打开**与点「重新加载」都会带 `?refresh=1` 强制重抓目录：
  - `catalog-store.loadCatalog({ refresh: true })` 跳过 memo 与磁盘缓存；
  - host 路由 `/api/opencode-bridge.models` 解析 `?refresh=1` 并透传；
  - 抓取失败仍回退旧缓存，不会把列表清空。
- 目录缓存 TTL 由 24h 收紧到 **10 分钟**：模型选择器等不经过面板的场景也能较快看到变化。

## 0.1.8（2026-11-23）

### 修复

- **同一会话再次提问只返回标题**。根因：DSH 的「Conversation-following titles」
  （`@deepseek-ai/dsh-experimental-session-titles-bundle`，每次用户消息都会刷新标题）
  通过 `ctx.llm.prepareCall()` 发起标题请求，带 `purpose: "session-title"` 且复用对话的
  同一个 `sessionId`。桥此前把它当普通回合处理，于是标题请求会抢占 OC 会话绑定、
  把标题生成指令写进交互会话；下一轮续接就拿着标题指令去回答，只回一个标题。
- 修复方式：`adapter` 识别 `GenerateOptions.purpose`，所有辅助调用（session-title、
  timeline-report、压缩等）走**无绑定路径**：不查/不写会话账本、不传 `--session`、
  不推进 `sentCount`、不写取证摘要；请求按完整 `system + messages` 发送，新建归档会话。
  对话回合（无 `purpose`）行为不变。

> 若不需要每轮刷新标题，可在 DSH「插件 → 官方」关闭 **Conversation-following titles**；
> 但插件侧已不依赖该开关，开着也不会再破坏续接。

## 0.1.7（2026-11-23）

### 调整

- `opencode run` 默认加 **`--thinking`**：v2 的 `--format json` 只有带该开关才会输出
  `reasoning` 事件；插件已把 `reasoning` 映射为 DSH 原生思考块，模型不思考时无副作用。
- 新建会话时加 **`--archived`**：桥创建的 OC 会话默认归档，不再刷 OpenCode 会话列表；
  归档不影响 `--session` 续接，因此仅在无 `--session`（新建）时传。
- 已按本机 OpenCode **v2.4.0** 的 `run --help` 复核：所有在用参数均存在，未使用已移除的
  `--dir` / `--variant`。

## 0.1.6（2026-11-18）

### 调整

- 设置导航与设置面板标题由 `OpenCode Bridge` 改为 **OpenCode**（Web 侧栏卡片仍叫 OpenCode Bridge）。
- **深浅外观适配**：面板样式全部改用 DSH 皮肤 token（`--dsw-alias-label-*`、`--dsw-alias-bg-*`、
  `--dsw-alias-border-*`、`--dsw-alias-state-*`），不再硬编码深色专用白字，浅色模式下可正常阅读。
- 设置分区形态去掉整页居中外壳，交给设置对话框内容列滚动。

### 仓库

- 源码工作目录迁移到 `C:\Users\Semidio\Documents\dsh-opencode-cli-bridge`。

## 0.1.4（2026-11-17）

### 调整

- **Desktop 版改为设置面板**：检测到 Desktop 载体（`globalThis.dshDesktop`）时，
  面板注册进「设置」对话框的 `settings.section`（设置 → **OpenCode Bridge**），
  不再占用左侧栏；Web 版保持原左侧栏卡片 + 主面板。
- 设置分区内使用独立的紧凑样式（去掉整页背景与居中外壳，交给设置内容列滚动）。

## 0.1.2（2026-11-17）

### 修复

- **模型列表只剩一个模型**：`models.json` 的 `static` 保底快照此前按 24h TTL 当作新鲜缓存，
  一次瞬时抓取失败会把目录锁成 `STATIC_MODELS`（只有 `opencode/mimo-v2.6-flash-free`）。
  现在 `static` 缓存一律视为过期，下次加载立即重试 CLI，成功后升级为 `cli` 缓存。
- **面板显示名**：`OC-bridge` → **OpenCode Bridge**（侧栏卡片、面板标题、零文本兜底提示语同步）。

## 0.1.1（2026-11-17）

### 兼容性

- **OpenCode v2 适配**（实测 v2.3.0）：
  - 移除 `--dir`：工作区改由 `spawn` 的 `cwd` 承载（v2 传 `--dir` 直接报
    `Unrecognized flag: --dir in command opencode run`，曾导致全部请求 `PROTOCOL_ERROR`）；
  - 移除 `--variant`：思考强度改为写进 `--model provider/model#variant`；
  - `tokens.total` 在 v2 的 `step_finish` 中不再输出，改为按
    `input + output + reasoning + cache.read` 回算，避免 usage/cost 归零；
  - 事件流 `step_start / text / reasoning / tool_use / tool_result / step_finish` 形状未变，
    映射与 chunk 转换逻辑保持。
- **DSH Desktop 兼容**：
  - 插件可安装到 Desktop 的独立 `desktop` profile（`~/.dsh/profiles/desktop`）；
  - 客户端声明保持 `dsh.client.platform = "web"`（Desktop 与 Web 共用同一套前端）；
  - README / RELEASE 补充 Desktop 安装方式（图形界面插件管理器或 Desktop 自带
    `dsh.cmd plugin --profile desktop add`）。

### 文档

- `docs/CLI-BEHAVIOR.md` 增补 OpenCode v2.3.0 复验（参数表、argv 形态、事件流差异）；
- `opencode-docs/cli.md` 的 `run` 参数按 v2 实测重写；
- README 增加 Web / Desktop 双安装说明与版本兼容表。

## 0.1.0（首个公开版，2026-10-19 发布）

### 功能

- **原生 LlmAdapter 桥接**：DSH → `opencode run --format json` → OpenCode 兼容模型，
  模型选择器出现 `opencode-bridge` provider（Adapter 合同 + 七方法实现）
- **会话一对一续接**：DSH chat ↔ OpenCode session 绑定，增量 prompt 透传，
  绑定漂移/失效自动回退全量重放
- **切块模拟流式**：OC 整段 text 切块 + 22ms 节奏层（打字机效果），
  reasoning/工具回传映射（reasoning 皮镜像，防双重执行）
- **模型暴露筛选**：OC-bridge 侧边卡片勾选面板，写回 `~/.dsh-opencode-bridge/config.json`
- **CLI 环境检测**：面板常驻状态卡（版本/路径/来源），未安装时给按环境推荐的
  安装命令（npm/scoop/choco 探测）+ 一键复制 + GitHub Releases 下载链接，
  `CLI_NOT_FOUND` 报错与面板建议同口径
- **健壮性**：五层超时、AbortSignal 取消 + Windows 进程树清理（taskkill /T）、
  12 类错误分类、JSON Lines 协议解析（半行/超长行/污染行防护）

### 测试

- `node --test` 单测 239 条全绿（含真实子进程 spawn 路径）
- 真实 CLI 集成测试（`OCBRIDGE_IT=1` 手动开启）R01–R08、R11

### 发布待办（发布前清零，完整操作单见 docs/RELEASE.md）

- [x] 包名定案：**`dsh-opencode-cli-bridge`**（2026-10-19，裸名；因 npm 上已有同赛道
      `dsh-opencode-bridge` / `dsh-opencode-cli` 而弃用近似名），`package.json` /
      `client.js` 模块 id / `cordis.patch.yml` 三处已同步（单测守护一致性）
- [x] 建 GitHub 仓库 **`home-river/dsh-opencode-cli-bridge`**（与包名同），已补
      `repository` / `homepage` / `bugs` 字段
- [x] DSH 版本兼容声明：顶层 `engines.dsh: ">=0.2.1-0 <0.3.0"`（查证结论：宿主只认顶层
      `engines.dsh`、声明后忽略 peer；caret 跨 minor 必拒；`dsh.plugin.json` 属已移除旧机制，无需准备）
- [x] README 截图 + 仓库 `screenshots.json`（已含脱敏处理的 OC-bridge 面板图）
- [ ] 市场收录：GitHub topic `dsh-plugin` + 向 awesome-dsh-plugin 提 YAML 条目 PR
