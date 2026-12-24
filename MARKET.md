# Git 市场更新（维护者）

[已收录条目](https://awesome-dsh-plugin.com/p/LanS10t/dsh-full-freehand/) 使用仓库根目录，安装源是 `dsh plugin --profile web add github:LanS10t/dsh-full-freehand`。它不是 npm 发布，也不是本地 `.tgz`。保留 `private: true`；不需要再次投稿、发信、Webhook、自更新器或站点部署权限。

## 合入前

1. 核对 `git ls-remote --symref origin HEAD` 的默认分支和完整提交，确认本地 `origin/main` 与之相同。把待发内容和最新 `main` 整合到**本地候选提交**，有冲突先核对旧版修复、配置、许可和测试；不能直接用开发分支覆盖 `main`。
2. 递增 `package.json` 和 `package-lock.json` 的稳定版本 `X.Y.Z`。保留包、仓库、`dsh.bundle.patch` 和原版 Bash 预设 `dsh-full-freehand-bash`。0.3.0 移除了旧混合预设 `dsh-full-freehand`，不可将该 ID 重新绑定给 Bash。提交说明要写明会话影响。若构建更新 `src/bash.json`，一并提交。
3. 在仓库根先 `npm ci --ignore-scripts` 安装开发依赖，再运行（Git、tar、Node/npm 和 Python；版本见 [README](README.md)）：

   ```sh
   node scripts/check-market.mjs origin/main
   ```

   这是离线预检，不拉取远端、安装依赖或发布。只检查 **HEAD**，不包含工作区修改。可将 `origin/main` 换成刚核对过的线上完整 SHA。检查从 `git archive` 解出的源码、身份、稳定版本递增、锁、预设、上游校验、预生成声明、入口加载和禁用脚本的临时打包；输出两端提交与临时包 SHA256，不写现有 `dist/`。同版提交亦拒绝作为新版，不能只改提交说明来触发更新。
4. 用独立的 HOME、`DSH_HOME`、缓存和工作区试装候选 Git 快照。只用真实的本地 Git 地址和提交，不伪造公网来源、不链接已有依赖、禁用安装脚本。检查全新安装以及从 0.2.1 升级：原 Bash 会话重启可续；旧混合 ID 在模型请求前停止，不能改用标准工具。核对 profile 补丁、偏好、旧记录、空白会话切换、审批和压缩。在同仓 0.2.1 完整提交锁上演练回退。升级前先通知用户改选默认预设并保留旧任务的必要摘要，见 [升级说明](README.md#从-02x-升级)。

> **Windows 文件占用**：若升级时文件被占用（如 pnpm 报 `EPERM`），先停止任务，正常退出使用该 profile 的 DSH 实例，待占用解除后再升级。不要强杀 Bun 等进程或强行热更。升级失败后先核对实际安装版本和配置，不要假定已自动回滚。

## 另行批准合入后

由有写权限的维护者审核合入 `main`。核对公开 HEAD 的根清单、全新 Git 安装和旧 Git 用户在 dsh-market「已安装」中检查、确认更新及重启后的版本与配置。此时才可验证公网取包、实际更新按钮、缓存刷新和站点更新说明。目录站[定时刷新](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/.github/workflows/build-site.yml)，不是插件主动通知。不要把本地包用户自动改成 Git 来源。

- [dsh-market 1.88.8 选源](https://github.com/dsh-market/dsh-market/blob/be75b0522dad9c6d3e44f977c625500ab709954e/src/sources.ts#L499-L526)及[判更](https://github.com/dsh-market/dsh-market/blob/be75b0522dad9c6d3e44f977c625500ab709954e/src/updates.ts#L1119-L1147)：GitHub 默认分支或完整提交锁优先比根清单版本；同版新提交不是新版，降级不提示。无法读取或比较版本时可能退到提交差异；明确指定分支或标签则跟随所选 ref。判更不替代身份校验。
- DSH `0.3.0-rc.4` 的 `updateBundle` 原地更新另要求已装来源和目标均为同仓同目录的完整 Git 提交锁、目标版本精确且更高；只有匹配条件才走这条路径。目录站给 DSH「发现」生成的[自定义索引](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/scripts/lib/market-index.mjs)目前只收 npm 项，不是这里的更新渠道。

## 目录描述草案（新版上线后另行授权修改）

**中文**：在 DSH 中运行微软 FreeHand，沿用当前模型和宿主审批。只用 Bash 完成任务，可编辑上下文、压缩长对话。

**English**: Run Microsoft FreeHand using your DSH model and approval policy. Work with Bash alone, edit context and summarize long conversations.
