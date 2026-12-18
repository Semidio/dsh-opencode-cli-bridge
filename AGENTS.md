# AGENTS.md —— 本仓库的自动化开发约定

面向在本仓库工作的 AI 编码代理（DeepSeek Harness 等）与人类维护者。
目标：**每次修改都有 git 记录并推送到远端 `origin/main`；版本号按「预发布（beta/rc）→ 用户确认 → 正式版」推进，不因实现细节来回修正而连升多个版本。**

## 1. 每次修改都要提交 git

- 一组相关改动完成并验证通过后，立即 `git add` + `git commit`；不要攒多个版本再补记录。
- 提交前先 `git status` 核对；`node_modules/`、`lib/`、`*.tgz` 已在 `.gitignore`，不得提交。
- 提交信息沿用现有风格（Conventional Commits + 简短说明）：
  - `feat: …` 新功能
  - `fix: …` 修复
  - `update: 0.1.x` / `update: 0.1.x-rc.N` 版本更新
  - `docs: …` / `chore: …` / `test: …`
- 一组改动可拆成多个原子提交（代码 / 测试 / 文档），但同一版本的相关改动不要遗留未提交。
- 验证未通过时不要提交到 `main`；继续修到全绿，或放到分支。
- **提交后立即 `git push`**（默认远端 `origin`、分支 `main`），确保本地提交与 GitHub 上的记录同步；不要在本地攒多个未推送的提交。
  - push 失败（网络 / 认证等）属可恢复情况：在回复中说明「已提交但未推送」、给出提交哈希与原因，并在下一次有机会时重试，不要丢弃或重写提交。
  - push 被拒（远端有新提交）时先 `git pull --rebase` 再 push，**禁止 force push**。
- 迭代修正期间改动版本号以外的一切都可以提交；**版本号保持不变**（见 §3）。

## 2. 版本变更前的验证：多次测试 + 实机冒烟

以下只决定「能否发布一个预发布版本」，不直接决定升正式版。

1. 改代码与测试。
2. 跑 `npm test`（tsc 全量 + client 构建 + 全部单测），必须全绿。
3. 修复失败项后**再次**跑 `npm test`，至少连续两轮全绿；不要只跑一次就放行。
4. 对本次改动做**真实环境冒烟**（本机 `opencode` CLI / DSH 侧数据面），不能只依赖 fake CLI：
   - CLI 参数类改动：用真实 `opencode` 执行并检查事件 / 退出码 / 残留进程；
   - 面板 / 路由类改动：从安装后的 profile 路径实际调用模块或接口验证；
   - 本机免费额度可能受限，若无法完成模型调用，至少验证参数被 CLI 接受（无 `Unrecognized flag`）并在回复中说明边界。
5. 确认需求清单每一项都实现、文档（README / CHANGELOG / docs）同步。

## 3. 版本约定：先发 beta/rc，用户确认后再转正式版

**禁止**：测试一通过就直接升成正式版；**禁止**因实现细节来回修正而连续升出多个正式版本号。

### 3.1 发布预发布版本（新功能 / 修复验证通过后）

- 把版本升到下一个 patch（大改动用下一个 minor）的预发布形式，例如
  `0.1.11 → 0.1.12-rc.1`（也可用 `-beta.1`，同一特性保持一致）。
- 同步修改：
  - `package.json` 的 `version`
  - `src/plugin.ts` 的 `BRIDGE_BUILD`（如 `0.1.12-rc.1-2026-12-18.1`）
  - `CHANGELOG.md` 新增条目并标注「预发布 / rc」
- 构建 → `pnpm pack` 生成 `dsh-opencode-cli-bridge-<ver>.tgz` → 用 Desktop 自带 CLI 安装到 `desktop` profile → 核对安装版本与 `lib/*.js` 哈希一致。
- `git commit`（如 `update: 0.1.12-rc.1`）并 `git push`。
- 最终回复中报告：测试轮次与结果、冒烟结论、安装的预发布版本、提交哈希，并提示「等待用户确认后再转正式版」。

### 3.2 迭代修正（用户反馈或自查发现的问题）

- 只改代码 / 测试 / 文档，各自提交 git 并 `git push`；**保持同一个预发布版本号不变**，不递增 rc 序号，不转正式版。
- 重新构建 + `pnpm pack`，若同版本内容已变，`dsh plugin … add <tgz>` 可能报 `Already up to date`：
  先 `dsh plugin --profile desktop remove dsh-opencode-cli-bridge`，再 `add <tgz>` 覆盖安装。
- 回复中说明「仍是 <同一个 rc 版本>」。

### 3.3 转为正式版（仅当用户明确确认该版本没问题后）

- 去掉预发布后缀：`0.1.12-rc.1 → 0.1.12`。
- 更新 `BRIDGE_BUILD`、`CHANGELOG.md`（去掉预发布标注，定稿）。
- 构建 / pack / 安装（可选），提交 `update: 0.1.12` 或 `chore(release): 0.1.12` 并 `git push`。
- **未经用户明确确认，不得把 rc 转正式版**；测试额度 / 网络等边界也不能当作转正依据。

### 3.4 提交历史

- rc 迭代期间的每次修改都保留为独立 git 提交，不要 squash 掉用户反馈的修正记录。

## 4. 环境提示

- 若 PATH 中没有 node：用 `C:\Users\Semidio\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe`；
  pnpm 用 `…\dependencies\pnpm\bin\pnpm.mjs` 由该 node 执行。
- 源码目录：`C:\Users\Semidio\Documents\dsh-opencode-cli-bridge`；运行日志 / 会话账本：`~/.dsh-opencode-bridge`。
- 不要覆盖用户未提交的改动；提交前务必 `git status` 确认。
