# DSH 0.4.0-rc.1 升级影响（插件适配记录）

> 实测日期：2026-12-28；本机 Desktop 0.4.0-rc.1（文件版本 0.4.0-rc.1）。
> 来源：`app.asar/dsh/node_modules/@deepseek-ai/*/src` 与 `docs/upgrade-guide/README.md`（0.2.1-rc.4 → 0.4.0-alpha.3 逐项核对）。

## 结论

插件被 0.4 宿主**整包跳过**的直接原因只有版本声明：

```text
error.code = incompatible-version
engines.dsh = ">=0.2.1-0 <0.3.0"    runtimeVersion = "0.4.0-rc.1"
```

DSH 的判定用 `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`
（`dsh-app-boot/src/plugin-compatibility.ts:52`），所以放宽为
`>=0.2.1-0 <0.5.0` 即可覆盖 0.4 预发布，同时保留旧 0.2.x 支持。

除版本声明外，0.4 有三处会真正影响本插件的接口变更，已适配：

| 表面 | 0.4 变更 | 适配 |
|---|---|---|
| `LlmAdapter.imageRequestTarget` | 返回 `ImageRequestTarget` 改为 `{ width, height, maxImageBytes, imageTargetBytes }`（`maxBytes` 移除，见 `dsh-attachment/src/types.ts:144`）；软目标自 v0.2.2-rc.5 起存在 | 同时返回新字段与旧 `maxBytes`（本桥不缩放：三者都等于原图字节数），新旧宿主都可用 |
| `connection.fetch.register` 路由 | `ConnectionFetchMethod = 'GET' \| 'HEAD' \| 'POST'`，PUT 不再在类型里（`dsh-client-connection/src/rpc.ts:140`） | `/api/opencode-bridge.filter` 与客户端保存请求由 `PUT` 改为 `POST`；旧宿主也支持 POST |
| `workspaceRegistry` | `workspace` 存储域 v3：`Workspace.path`/`status()` 移除，改为 `defaultEnvironmentId` + `workspaceRegistry.environments.mainDirectory(id)`（`dsh-workspace/src/entity.ts`、`environments.ts:163`） | `resolveWorkspace` 先读 `sessions.get(id).header.cwd`（0.4 仍保留），回退时兼容旧 `workspace.path` 与新 `defaultEnvironmentId → mainDirectory`；异常回退 `process.cwd()` |

## 核对未变的接口

- `LlmAdapter` 方法集合/签名：`providerInfo`、`providerRetryPolicy`、`imageRequestPricing`、
  `imageRequestTarget`、`listModels`、`resolveModel`、`prepareCall`、`stream`（`dsh-llm/src/index.ts:198-293`）。
- `GenerateOptions.purpose` 仍存在；`session-title-llm` 仍以 `purpose: 'session-title'` 调用
  （`dsh-session-title-llm/src/index.ts:244`），辅助调用隔离逻辑继续有效。0.4 新增
  `auxiliary-model` 设置面（v0.4.0-alpha.1 guide），若用户把辅助模型改到别的 provider，则标题请求不再经过本插件。
- `StreamChunk`、`TokenUsage`、`FinishReason` 形状未变；`reasoning.efforts` 校验规则未变（仍只校验非空/唯一/默认值归属，顺序为文档约定）。
- 客户端：`dsh.client.platform: "web"` 检查仍在（`dsh-client-modules/src/index.ts:833`）；
  `settings.section`（list，owner props `{close}`）、`sidebar.panellist`、`main`、`settings.section.icon` 槽位仍在；
  `globalThis.dshDesktop` 载体仍在（`dsh-client-ui-settings-general/src/client/index.ts`）；所用主题 token
  （`--dsw-alias-label-*` / `bg-*` / `border-*` / `state-*` / `--dsw-alias-link` 等）在 0.4 `design-platform.css` 仍有定义。
- 客户端 React 19（v0.2.3-alpha.2 起）对本插件无影响：只用 `createElement` 与基础 hooks，`require("react")` 仍来自模块表。

## 未改动/无需改动的 guide

- `llm-type-map-declarations`（0.4.0-alpha.3）：type-only 的 `@deepseek-ai/dsh-llm/types` 声明位置，本插件不 import DSH 类型（本地结构镜像）。
- `agent-loop-create`、`cordis-std-timer`、`session/searchStream`、`forge`、`workspace-files` 等：本插件不触及。
- `workspace-environment`（0.4.0-alpha.1）：影响 `workspaceRegistry` 回退路径，已适配（见上表）。

## 验证方式

1. 单测两轮全绿（251 条）。
2. 用 Electron 的 Node 模式加载 **0.4.0-rc.1 的真实 Cordis + LlmRuntime**，注册本插件 `OpencodeBridgeAdapter`：
   `prepareCall({provider:"opencode-bridge", model})` 通过 `normalizeModelInfo` 校验；
   `prepared.stream(...)` 真实调用本机 OpenCode CLI，返回 `DSH040_OK`，chunk 序列
   `block-start, reasoning-delta, block-end, text-delta, usage, finish` 全部被 0.4 LlmRuntime 接受。
3. 安装 0.1.12-rc.1 到 desktop profile 后，运行中的 0.4 Desktop 热重载成功：
   `diagnostics.log` 出现 `BRIDGE_LOADED build=0.1.12-rc.1-2026-12-28.1` 与三条
   `/api/opencode-bridge.*` 路由注册记录。
4. 2026-12-28 用户确认 rc.1 无误，转为正式版 `0.1.12`（代码相同，仅版本号去 `-rc.1`）。
