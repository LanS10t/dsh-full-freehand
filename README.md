# FreeHand for DSH

**中文** | [English](README.en.md)

在 DeepSeek Harness（DSH）中运行 [Microsoft FreeHand](https://github.com/microsoft/FreeHand)。只有一个 **FreeHand** 预设：模型通过 `bash` 读写文件、运行命令；你可以直接编辑对话上下文，也可以把长对话压缩成摘要。保留微软的代理循环，不把 DSH 标准工具或其他预设的提示词带进来。

## 开始使用

适用于 DSH Desktop `0.3.0-rc.4`、Web 和 `sdk-preset`。需要 Python 3.10+ 和 Bash；Windows 请安装 Git for Windows，不要使用 WSL 的同名启动器。插件没有 npm 运行依赖，模型和认证沿用 DSH。

- **Git 市场用户**：在目标 profile 使用 Git 来源 `github:LanS10t/dsh-full-freehand`，以默认分支已发布的版本为准。已有 Git 安装请用市场检查更新，不要覆盖为本地包。
- **本地构建 0.3.0**：在源码目录使用 Node.js 22+、npm 和 Python 执行 `npm run bundle`。用 DSH 自带 CLI 安装到独立测试环境，例如：

```powershell
$dsh = '<DSH Desktop 安装目录>\resources\runtime\cli\bin\dsh.cmd'
$pkg = (Resolve-Path '.\dist\dsh-full-freehand-0.3.0.tgz').Path
& $dsh plugin --profile web add $pkg --ignore-scripts
```

重启对应宿主，新建会话，选择 **FreeHand** 和一个已配置的 DSH 模型。输入 `/fh-tools` 核对只有 `bash`，再试试「只读统计当前目录各类文件数量」。标准模式与其他预设不变。Web 的 profile 是 `web`，桌面应用是 `desktop`，不要混装。

## 从 0.2.x 升级

升级前停止任务，备份对应 profile、会话存储、插件数据和工作区。若默认预设指向旧混合版，先把默认改成原版 Bash 或标准模式。包名和插件 ID 仍为 `dsh-full-freehand`，**预设 ID 与包名不同**：

| 旧预设 ID | 升级后 |
| --- | --- |
| `dsh-full-freehand-bash` | 显示为 FreeHand，可在原 profile 续聊，模型、压缩和 Bash 偏好保留。一次性授权不继承。 |
| `dsh-full-freehand` | 混合预设已移除。rc.4 按记录的 ID 恢复，可能显示 `Unknown agent preset`。不会改写旧会话或改用标准工具。请在升级前保存必要摘要，再新建 FreeHand 会话。旧工具选项不生效，保留原数据供回退。 |

需要继续旧混合会话时，退出宿主，用原来源回退，重启后选择原会话。Git 版 0.2.1 的安装目标为 `github:LanS10t/dsh-full-freehand#06394b1bada62f75e05a0e45520a31fc114832ac`（用同一 profile 的 `plugin ... add`，禁用安装脚本）；本地包用户用原包。回退需要旧版运行环境，不能用市场的升级按钮降级。不要手改历史、依赖目录或提交锁。

## 模型与上下文

| 命令 | 用途 |
| --- | --- |
| `/dsh-full-freehand` | 查看模型、用量、权限与帮助 |
| `/fh-tools` | 查看当前可用工具与沙箱模式 |
| `/fh-import` | 导入 DSH 模型引用，不复制密钥或切换模型 |
| `/fh-model [provider/model] [推理强度]` | 查看模型或选择已导入的模型；`/fh-follow` 恢复跟随当前会话 |
| `/fh-context` | 查看滚动摘要开关和阈值；`/fh-context on 60000 16384 20000` 设置阈值、预留和近期保留 token；`/fh-context reset` 恢复默认 |
| `/fh-compact` | 立即尝试摘要，保留近期消息和工具配对 |
| `/fh-settings` | 查看或调整设置，如 `/fh-settings bash_timeout_s 60`、`/fh-settings temperature 0.3`；把值换成 `reset` 可恢复该项 |

偏好按 profile 保存。温度、输出上限和上下文窗口按模型保存；宿主或供应商仍可收紧限制。默认关闭自动摘要，但保留上游溢出兜底。请求超窗时，若能安全缩短历史则压缩后重试一次；仍超窗则报错，不把警告存成助手答复。成功的摘要仍计用量。单条输入过长请缩短或换更大窗口。

## 权限与数据

- Bash 由 DSH 按会话权限执行。Windows 受限沙箱若阻止 Git Bash 启动，工作区写入模式下可能逐条申请**仅本次完整访问**，允许后该命令不再受工作区限制。请核对目录和整条命令；拒绝或无人审批则不执行。只读模式或 `windowsAccess: restricted` 不申请放权。停止不会撤销已执行的操作。
- 插件状态在 `DSH_HOME/dsh-full-freehand/`。可写工作区的 `.dsh-full-freehand/<会话散列>/` 存放可编辑的 `transcript.json` 和命令日志；只读模式不写工作区副本。续聊、分叉和摘要会把历史文字、图片与工具结果发给所选模型。跨信任域请隔离 HOME 和工作区并新建会话，不要提交这些目录。
- 静态配置位于目标 profile 的 `cordis.patch.yml`，条目 `id: dsh-full-freehand`。可按需指定 `python` 解释器绝对路径、`gitBashDir` 所在目录、`windowsAccess: restricted`。`projectInstructions` 默认关闭。不要写入密钥。卸载前先退出宿主，运行 `dsh plugin --profile web remove dsh-full-freehand`（替换为对应 profile），历史不会自动删除。

## 开发与许可

`npm ci --ignore-scripts` 安装测试和预检依赖；`npm run bundle` 校验上游并打包。设置 `DSH_DESKTOP_DIR` 为桌面安装目录或 `DSH_BIN` 为 CLI 可执行文件后，`npm test` 使用独立目录和回环服务，`node demo/start.mjs` 启动本地 Web 示例。Chat、Responses、Messages 默认走 DSH；`transport: freehand` 仅用于无鉴权本机回环对照。市场流程见 [MARKET.md](MARKET.md)。

- 自有适配代码及配套材料采用 [MIT + NO CLAUDE License（MITNC-1.0）](LICENSE)（`LicenseRef-MITNC-1.0`），源码可见，非普通 MIT 或 OSI 认可的开源许可。第 2 条的主体排除和独立用户条款见原文。此前按 MIT 分发的内容保留[原授权](LICENSE-MIT-legacy)。
- [Microsoft FreeHand 0.1.5](https://github.com/microsoft/FreeHand/tree/3a712af82a5a0f3f7097563b7dceae0489e2ed9e) 的 `vendor/` 和生成的 `src/bash.json` 保留微软 MIT 许可，见 [上游锁](upstream.lock.json)、[许可](vendor/LICENSE)、[第三方声明](vendor/THIRD_PARTY_NOTICES.md) 与 [NOTICE](NOTICE)。本插件并非微软或 DeepSeek 官方发行。
