# AGENTS.md —— 本仓库的自动化开发约定

面向在本仓库工作的 AI 编码代理（DeepSeek Harness 等）与人类维护者。
目标：**每次修改都有 git 记录；版本号只在验证彻底完成后才提升。**

## 1. 每次修改都要提交 git

- 一组相关改动完成并验证通过后，立即 `git add` + `git commit`；不要攒多个版本再补记录。
- 提交前先 `git status` 核对；`node_modules/`、`lib/`、`*.tgz` 已在 `.gitignore`，不得提交。
- 提交信息沿用现有风格（Conventional Commits + 简短说明）：
  - `feat: …` 新功能
  - `fix: …` 修复
  - `update: 0.1.x` 版本更新
  - `docs: …` / `chore: …` / `test: …`
- 一组改动可拆成多个原子提交（代码 / 测试 / 文档），但同一版本的相关改动不要遗留未提交。
- 验证未通过时不要提交到 `main`；继续修到全绿，或放到分支。

## 2. 升版本前必须「多次测试 + 实机验证」，确认彻底完成后才改版本号

固定顺序（不要先改版本再测试）：

1. 改代码与测试。
2. 跑 `npm test`（tsc 全量 + client 构建 + 全部单测），必须全绿。
3. 修复失败项后**再次**跑 `npm test`，至少连续两轮全绿；不要只跑一次就放行。
4. 对本次改动做**真实环境冒烟**（本机 `opencode` CLI / DSH 侧数据面），不能只依赖 fake CLI：
   - CLI 参数类改动：用真实 `opencode` 执行并检查事件 / 退出码 / 残留进程；
   - 面板 / 路由类改动：从安装后的 profile 路径实际调用模块或接口验证；
   - 本机免费额度可能受限，若无法完成模型调用，至少验证参数被 CLI 接受（无 `Unrecognized flag`）并在回复中说明边界。
5. 确认需求清单每一项都实现、文档（README / CHANGELOG / docs）同步后，再改版本：
   - `package.json` 的 `version`
   - `src/plugin.ts` 的 `BRIDGE_BUILD`
   - `CHANGELOG.md` 新增对应版本条目
6. 升版本后构建并发布到本机：
   - `npm run build`（或 `tsc` + `scripts/build-client.mjs`）
   - `pnpm pack` 生成 `dsh-opencode-cli-bridge-<ver>.tgz`
   - 用 Desktop 自带 CLI 安装到 desktop profile：
     `& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add .\dsh-opencode-cli-bridge-<ver>.tgz`
   - 核对 `~/.dsh/profiles/desktop/node_modules/dsh-opencode-cli-bridge/package.json` 的版本与 `lib/*.js` 哈希和项目构建产物一致。
7. `git add` 并提交本次版本改动（例如 `update: <ver>`）。最终回复中报告：测试轮次与结果、冒烟结论、安装版本、提交哈希。

## 3. 环境提示

- 若 PATH 中没有 node：用 `C:\Users\Semidio\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe`；
  pnpm 用 `…\dependencies\pnpm\bin\pnpm.mjs` 由该 node 执行。
- 源码目录：`C:\Users\Semidio\Documents\dsh-opencode-cli-bridge`；运行日志 / 会话账本：`~/.dsh-opencode-bridge`。
- 不要覆盖用户未提交的改动；提交前务必 `git status` 确认。
