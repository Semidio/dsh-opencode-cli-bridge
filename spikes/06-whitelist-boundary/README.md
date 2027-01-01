# Spike 06：PTC 白名单边界（程序包装遮蔽 `tools` 命名空间）

验证 Spike 05 遗留的「`cua` 等 agent own-scope 工具绕过 `tools.restrict` 泄漏进 PTC `tools`」问题能否在真实桌面宿主（DSH 0.4.0-rc.2，`ptc` preset + `Auto` 权限预设）中可靠封堵。

## 做法

- 复用 Spike 05 的适配器 PoC 模式：虚拟 `spike-poc/mock-1` provider 的 `stream()` 依次 yield 两个真实 DSH `run_code` tool-call；子 Agent 仍调用 `restrict({ allow: ["write","pwsh"] })`（因此 `cua` 仍会泄漏进 DSH 的 PTC 绑定）。
- 桥接层在交给 DSH 的 `code` 前**前置一段包装 IIFE**：读取 `globalThis.tools`，只保留 `bridgeWhitelist`（本测试为 `["write"]`）中的函数，用 `Object.defineProperty(globalThis, "tools", { configurable: true, enumerable: true, writable: true, value: Object.freeze(kept) })` 覆盖全局 `tools` 命名空间，再接原始程序。
- 程序 1 检查 `tools`/`globalThis.tools` 键、尝试 `write`/`pwsh`/`cua`；程序 2 在同一子 Agent（同一持久 PTC 环境）中再次运行，验证第二次求值时包装依然生效（DSH 每次求值会重置命名空间）。

## 结果（`results/spike06-report.json`）

- 程序 1：`P1_KEYS [ 'write' ]`、`P1_GLOBAL_KEYS [ 'write' ]`；`pwsh`/`cua`/`read` 均为 `undefined`（`tools.pwsh`、`tools.cua` 抛 `TypeError: ... is not a function`）；`P1_WRITE_OK`，文件 `results/written-1.txt` 内容 `w1`。
- 程序 2（同一持久环境，第二次 `run_code`）：包装重新生效，`P2_KEYS [ 'write' ]`、`P2_WRITE_OK`，`written-2.txt` 内容 `w2`。
- 两次 `write` 均正常经过 auto-review（每次 `run_code` 后各一次 `purpose="auto-review"` 请求，转发给真实 `deepseek-account/deepseek-flash` 通过）。
- 结论：**前置包装可同时遮蔽 `tools.<name>` 与 `globalThis.tools`，且可跨多次 `run_code` 重复应用**。桥接在 DSH 自身 PTC registry 之上实现「按变体白名单」的简单且可验证的方式即此包装；DSH 侧 `restrict` 仍保留作第二层。

## 注意

- 包装保持 `configurable: true`，以便 DSH 下次求值重新 `defineProperty` 注入完整命名空间后再由包装收窄；包装不泄漏原始 `__all` 引用（仅在 IIFE 闭包内）。
- 这不是对抗恶意代码的安全边界：PTC 程序仍可 `import("node:fs")` 或起子进程（受 DSH 的 PTC 进程沙箱与权限模式约束）。它保证的是「OpenCode 通过 `dsh_run_code` 能调用的 DSH 工具集合 = 变体白名单」，以及每次工具调用仍走 DSH 的 `tools/pre-execute` / auto-review / 审批管线。
- 测试后已移除 profile 中的临时 row，`cordis.patch.yml` 与 `results/cordis.patch.backup.yml` 一致。
