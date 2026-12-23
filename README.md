# dsh-full-freehand

**中文** | [English](README.en.md)

`dsh-full-freehand` 是 [Microsoft FreeHand](https://github.com/microsoft/FreeHand)（固定提交 `3a712af`）的非官方 DeepSeek Harness（DSH）原生插件。它保留 FreeHand 自身的代理循环、可编辑上下文（`transcript.json`）与滚动摘要策略，并接入 DSH 的模型路由、沙箱和权限审批。

> 本文适用于 **0.2.1 本地构建**，目标环境为 DSH Desktop `0.3.0-rc.4` 随附的 Web 与 `sdk-preset`。升级前请留意：原有 `dsh-full-freehand` 会话现在采用 OMP 工具；要继续只用 Bash，请新建会话选择「FreeHand · 原版 Bash」。安装不会替换 DSH 的标准模式。

## 它能做什么，和 `Oh-My-DSH` 怎么选？

`dsh-full-freehand` 提供两个预设，按需选用：

- **默认预设 `dsh-full-freehand`（FreeHand · OMP 原生工具）**：使用 Microsoft FreeHand `3a712af` 主循环与可编辑上下文，直接声明 **OMP 19.8.2 同版 SDK 全部已启用的原生工具**（`tools.commands=false`，不额外附带 DSH/MCP/扩展工具）。
- **显式预设 `dsh-full-freehand-bash`（FreeHand · 原版 Bash）**：只暴露微软 FreeHand 原版 `bash` 工具，交回 DSH 沙箱与审批策略执行，不加载 OMP 或其他 DSH 工具。

**与 [Oh-My-DSH](https://github.com/LanS10t/Oh-My-DSH) 怎么选？**
- 想要 **FreeHand 的运行循环、可编辑 `transcript.json` 和独立滚动摘要**（并兼得 OMP 19.8.2 原生工具，或随时切回原版纯 Bash），选 **`dsh-full-freehand`**。
- 想要完整的 **Oh My Pi 19.8.2 原生主循环、系统提示、对话树与 OMP 上下文管理**，选 **[Oh-My-DSH](https://github.com/LanS10t/Oh-My-DSH)**。
- 两者可以装在同一个 profile 中并存。

## 安装与第一次使用

### 环境与安装依赖

- **DeepSeek Harness**：DSH Desktop `0.3.0-rc.4`（及其随附 CLI `resources\runtime\cli\bin\dsh.cmd`）
- **Node.js** `>= 22`
- **Python** `>= 3.10`（需可在宿主环境找到 `python`；或于配置中指定解释器绝对路径）
- **Bun** `>= 1.4.4`（默认预设运行 OMP 原生工具所需）
- **Git Bash**（仅在 Windows 使用显式 `dsh-full-freehand-bash` 原版 Bash 预设时需要，不要用 WSL 同名启动器）
- **联网解析依赖**：安装 `.tgz` 时需要联网解析 npm 依赖，**请勿加 `--offline`**。

### 1. 安装插件

```powershell
# $dsh：DSH Desktop 随附 CLI 的绝对路径（已在 PATH 中可直接用 dsh.cmd）
$dsh = '<DSH Desktop 安装目录>\resources\runtime\cli\bin\dsh.cmd'
# 先从当前版本源码打包（见下方高级参考），或使用已构建的本地包。
$pkg = (Resolve-Path '.\dist\dsh-full-freehand-0.2.1.tgz').Path

& $dsh plugin --profile web add $pkg --ignore-scripts
```

> 切勿加 `--offline`。安装后请重启 DSH Web / Desktop 实例并新建会话。

### 2. 开启第一个会话

1. 在 DSH Web 点**新建会话**。
2. 预设选择 **`dsh-full-freehand`**（界面显示为 **FreeHand · OMP 原生工具**）；若只需原版纯 Bash，另选 **`dsh-full-freehand-bash`**（**FreeHand · 原版 Bash**）。
3. 模型直接选你在 DSH 中已配置好的模型即可，插件不保存凭据。
4. 先发一条状态命令确认环境与工具列表：

```text
/dsh-full-freehand
/fh-tools
```

然后可试一条只读任务：`只读统计当前目录顶层各扩展名的文件数量，用表格汇总，不修改任何文件。`

## 模型管理：默认跟随、一键导入与单独细调

### 默认跟随 vs. 一键导入

- **默认跟随 DSH 当前模型**：无需任何额外配置，默认走 DSH 官方模型适配器，协议转换、鉴权与权限均由宿主负责，插件**不保存任何 API Key 或凭据**。
- **一键导入模型引用**（`/fh-import`）：将 DSH 目录里已有的模型引用（`provider/model`）一键导入供 FreeHand 独立选择（不复制密钥、不改动当前选择）。
- **查看或单独切换模型**：`/fh-model`（查看当前状态与已导入列表）；`/fh-model provider/model` 切换到指定独立模型（支持在末尾追加推理强度，如 `/fh-model provider/model high`）。
- **恢复跟随 DSH**：`/fh-follow` 清除本插件在该 profile 的覆盖，切回 DSH 启动会话时的模型，不修改宿主默认值。使用 DSH 自带选择器改选模型时，宿主自己的保存规则仍适用。

> 模型自身特性（上下文窗口、推理档位、多模态等）和调用权限由 DSH 宿主决定。

## 上下文压缩与恢复默认

FreeHand **自主管理自己的上下文与滚动摘要**（不使用 OMP 主循环的上下文管理）：

- **默认策略**：上游自动压缩默认**关闭**，但在接近上下文窗口边缘时仍保留上游兜底摘要。
- **超窗处理**：模型拒绝超长请求时，若有可安全裁剪的历史且摘要能缩短上下文，FreeHand 会压缩后重试一次。无法压缩或重试仍超窗时，本轮报错，不把提示写成助手答复。已成功的摘要和调用仍计入用量。单条输入过长时，请缩短输入或换用更大窗口的模型。
- **查看与调整压缩策略**：`/fh-context` 查看当前开关与阈值；支持直接设置开关和 `threshold_tokens`、`reserve_tokens`、`keep_recent_tokens`（以及在高级设置中按模型覆盖 `compaction.model_overrides`）。
- **立即手动摘要**：`/fh-compact` 按上游算法立刻压缩上下文，保留近期消息与工具调用配对。
- **按模型指定阈值**：例如 `/fh-settings compaction.model_overrides {"provider/model":{"threshold_tokens":60000}}`，请替换为实际引用。摘要使用当前模型；如无法安全裁剪或摘要无效，保留原文。DSH 底栏是宿主计量，并非 FreeHand 的压缩阈值。

### 调整设置与恢复默认（短例）

```text
# 1. 查看当前压缩策略，并开启自动摘要（阈值 / 预留 / 近期保留）
/fh-context
/fh-context on 60000 16384 20000

# 2. 修改单项高级设置（值为合法 JSON；字符串需加双引号）
/fh-settings temperature 0.3

# 3. 恢复单项或恢复压缩默认
/fh-settings temperature reset
/fh-context reset
```

> 更多高级项（含温度、输出上限、窗口、重试、队列以及默认预设下的 `omp.*` 工具选项）请在会话内运行 `/fh-settings` 按需查看；`temperature`、`max_output_tokens`、`context_window` 会按当前模型分别保存。

## 常用命令速查

| 命令 | 说明 |
|---|---|
| `/dsh-full-freehand` | 查看当前模型、会话调用次数、上下文 token 与设置入口 |
| `/fh-import` | 一键导入 DSH 已有模型引用（不复制凭据） |
| `/fh-model [provider/model]` | 查看模型状态，或切换到已导入的独立模型 |
| `/fh-follow` | 恢复默认跟随 DSH 当前会话模型 |
| `/fh-tools` | 查看当前会话实际生效的工具名单与权限模式 |
| `/fh-context [参数]` | 查看、设置或 `reset` 压缩方式与阈值 |
| `/fh-compact` | 立即执行一次 FreeHand 摘要压缩 |
| `/fh-settings [键] [JSON值\|reset]` | 查看高级项、修改单项设置或恢复默认 |

## 风险、边界与限制

- **续接与分叉会发送历史**：续接旧会话或从回答分支时，当前所选模型会收到历史文字、图片与工具结果。跨敏感项目或跨信任域请使用独立 `DSH_HOME` 与工作区并**新建会话**。
- **停止不是撤回**：停止生成或拒绝审批不会撤回已发给模型的内容，也不会回滚已修改的磁盘文件；请使用 Git 或备份恢复。
- **OMP 工具与子进程限制**：默认预设的子任务和工具受 OMP 19.8.2 能力与 DSH 沙箱约束，**不保证 DAP/LSP 等需管道的子进程工具可用**。
- **原版 Bash 预设的 Windows 权限提示**：仅当你显式选用 `dsh-full-freehand-bash` 且 Windows 受限沙箱阻止 Git Bash 启动时，插件会逐条经 DSH 请求「仅本次完整访问」；拒绝或无审批人则不执行（也可在配置中设 `windowsAccess: restricted` 禁止放权）。
- **本地留痕**：插件会在 `DSH_HOME/dsh-full-freehand/` 保存状态与偏好，并在可写工作区 `.dsh-full-freehand/<会话散列>/` 保存 `transcript.json` 和命令日志（只读模式不写工作区副本）。请勿提交或公开这些目录；卸载插件不会删除已有历史。

## 卸载

先停止进行中的任务并退出 DSH 宿主，再执行：

```powershell
& $dsh plugin --profile web remove dsh-full-freehand
```

---

## 高级参考（按需展开）

<details>
<summary><strong>从源码构建、0.1.8 旧版说明与原生直连选项</strong></summary>

- **从源码本地打包**：在源码根目录执行 `npm ci --ignore-scripts` 与 `npm run bundle`，将在 `dist/` 生成 `.tgz`；打包过程会按 [upstream.lock.json](upstream.lock.json) 校验固定的 Microsoft FreeHand `3a712af` 源码摘要。安装该 `.tgz` 时请不要加 `--offline`。
- **0.1.8 公开旧版差异**：`0.1.8` 仅提供微软原版 Bash 预设（不带 OMP 原生工具与 `/fh-*` 命令），并依赖 `cordis.patch.yml` 中的静态 `config` 进行调整。
- **静态配置项（`cordis.patch.yml`）**：仍可在目标 profile 的 `cordis.patch.yml` 的 `id: dsh-full-freehand` 下配置 `python`（解释器路径）、`bun`（Bun 路径）、`gitBashDir`（原版 Bash 预设用）、`windowsAccess: restricted`、`mode`（`interactive` / `web` / `headless`）、`projectInstructions`（默认 `false`）及 `options`。切勿在配置文件中写入密钥。
- **高级选项**：`/fh-settings omp.read` 查看读取设置；`/fh-settings omp.grep.enabled false` 关闭 `grep`，`/fh-settings omp.grep.enabled reset` 恢复。`/fh-settings queue "next-turn"` 将工具执行期间的新输入留到下一轮。`/fh-settings promptSuffix "请简练作答"` 添加自定指令，`/fh-settings promptSuffix reset` 移除。工具行为、任务并发与递归深度按 SDK 校验；不开放解除沙箱、绕过审批、加载项目扩展或切换子任务授权。子任务使用当前 DSH 模型，不运行 OMP 主循环的排队、重试或压缩设置。
- **模型协议**：常规 Chat、Responses 和 Messages 都经 DSH 适配器，无需另装 Python SDK。`transport: freehand` 仅供原版 Bash 预设的无鉴权本机回环测试；不接收 DSH 凭据，不能代替需要密钥的 Messages 服务。
- **免密钥演示与开发测试**：可参考仓库内 `demo/start.mjs` 与 `npm test`（详见 `package.json`）。

</details>

## 许可与归属

- **自有部分**：仅 LanS10t 原创的适配代码及配套材料采用 [MIT + NO CLAUDE License（MITNC-1.0）](LICENSE)（SPDX：`LicenseRef-MITNC-1.0`）。这是源码可见许可，不是普通 MIT，也不是 OSI 认可的开源许可。第 2 条对 Anthropic 等特定主体的排除及独立用户使用条款见许可原文。
- **第三方与上游**：
  - [Microsoft FreeHand](https://github.com/microsoft/FreeHand/tree/3a712af82a5a0f3f7097563b7dceae0489e2ed9e)（`freehand-ai 0.1.5` / 固定提交 `3a712af`）：`vendor/` 与生成的 `src/bash.json` 继续沿用微软原 MIT 许可，见 [vendor/LICENSE](vendor/LICENSE)、[vendor/THIRD_PARTY_NOTICES.md](vendor/THIRD_PARTY_NOTICES.md) 和 [upstream.lock.json](upstream.lock.json)。
  - [Oh My Pi 19.8.2](https://github.com/can1357/oh-my-pi/releases/tag/v19.8.2) 依赖包独立安装、遵循其各自 MIT 及第三方声明；0.2.0 中 `src/omp/` 适配自 [LanS10t/Oh-My-DSH](https://github.com/LanS10t/Oh-My-DSH)。
  - 此前按 MIT 分发的内容仍可依原授权使用（原 MIT 全文保留于 [LICENSE-MIT-legacy](LICENSE-MIT-legacy)）。完整归属见 [NOTICE](NOTICE)。
- **声明**：本项目并非微软、Oh My Pi 或 DeepSeek 官方发行；DeepSeek Harness 由用户自行安装。
