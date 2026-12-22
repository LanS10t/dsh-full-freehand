# Git 市场更新（维护者）

[已收录条目](https://awesome-dsh-plugin.com/p/LanS10t/dsh-full-freehand/) 使用仓库根目录，安装源是 `dsh plugin --profile web add github:LanS10t/dsh-full-freehand`。它不是 npm 发布，也不是本地 `.tgz`。保留 `private: true`；不需要再次投稿、发信、Webhook、自更新器或站点部署权限。

## 合入前

1. 核对 `git ls-remote --symref origin HEAD` 的默认分支和完整提交，确认本地 `origin/main` 与之相同。把待发内容和最新 `main` 整合到**本地候选提交**，有冲突先核对旧版修复、配置、许可和测试；不能直接用开发分支覆盖 `main`。
2. 只在用户可见的新版中递增根 `package.json` 稳定版本 `X.Y.Z`，同步 `package-lock.json`。本次已是 **0.1.8 → 0.2.0**，不再加版。保留包名、仓库、`dsh.bundle.patch`、插件和预设 ID。若 `npm run build` 更新了 `src/bash.json`，连同必需源码一起提交。提交标题用用户能看懂的话说明变化，例如「FreeHand 0.2.0：默认启用 OMP 原生工具，可导入 DSH 模型、调整摘要；仅 Bash 请另选预设」。
3. 在仓库根运行（Git、tar、Node/npm、Python 和 Bun；版本见 [README](README.md)）：

   ```sh
   bun --no-install scripts/check-market.mjs origin/main
   ```

   这是离线预检，不拉取远端、安装依赖或发布。只检查 **HEAD**，不包含工作区修改。可将 `origin/main` 换成刚核对过的线上完整 SHA。检查从 `git archive` 解出的源码、身份、稳定版本递增、锁、预设、上游校验、预生成声明、入口加载和禁用脚本的临时打包；输出两端提交与临时包 SHA256，不写现有 `dist/`。同版提交亦拒绝作为新版，不能只改提交说明来触发更新。
4. 用隔离 HOME、`DSH_HOME` 和测试 profile 试装**候选 Git 快照**，不要带工作区 `node_modules` 或借用已有 `dist`。允许联网解析运行依赖，禁用安装脚本。分别验证空白安装及从旧 Git 版本升级，检查原 profile 的 `cordis.patch.yml`、既有会话恢复、模型选择、工具续轮及审批。原 `dsh-full-freehand` 会话升级后使用 OMP；要只用 Bash，另开会话选择「FreeHand · 原版 Bash」。

> **Windows 文件占用**：若升级时文件被占用（如 pnpm 报 `EPERM`），先停止任务，正常退出使用该 profile 的 DSH 实例，待占用解除后再升级。不要强杀 Bun 等进程或强行热更。升级失败后先核对实际安装版本和配置，不要假定已自动回滚。

## 另行批准合入后

由有写权限的维护者审核合入 `main`。核对公开 HEAD 的根清单、全新 Git 安装和旧 Git 用户在 dsh-market「已安装」中检查、确认更新及重启后的版本与配置。此时才可验证公网取包、实际更新按钮、缓存刷新和站点更新说明。目录站[定时刷新](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/.github/workflows/build-site.yml)，不是插件主动通知。不要把本地包用户自动改成 Git 来源。

- [dsh-market 1.88.8 选源](https://github.com/dsh-market/dsh-market/blob/be75b0522dad9c6d3e44f977c625500ab709954e/src/sources.ts#L499-L526)及[判更](https://github.com/dsh-market/dsh-market/blob/be75b0522dad9c6d3e44f977c625500ab709954e/src/updates.ts#L1119-L1147)：GitHub 默认分支或完整提交锁优先比根清单版本；同版新提交不是新版，降级不提示。无法读取或比较版本时可能退到提交差异；明确指定分支或标签则跟随所选 ref。判更不替代身份校验。
- DSH `0.3.0-rc.4` 的 `updateBundle` 原地更新另要求已装来源和目标均为同仓同目录的完整 Git 提交锁、目标版本精确且更高；只有匹配条件才走这条路径。目录站给 DSH「发现」生成的[自定义索引](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/scripts/lib/market-index.mjs)目前只收 npm 项，不是这里的更新渠道。

## 目录描述草案（新版上线后另行授权修改）

**中文**：在 DSH 中运行微软 FreeHand 智能体，保留可编辑的对话记录与滚动摘要。默认使用 OMP 原生工具，跟随 DSH 当前模型和权限审批；也可独立选择模型或切换到仅 Bash 的原版预设。

**English**: Run Microsoft FreeHand in DSH with an editable transcript and rolling summaries. Use native OMP tools with DSH's current model and approval policy by default, choose a separate model, or switch to the original Bash-only preset.
