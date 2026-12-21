# dsh-full-freehand

本项目是 [Microsoft FreeHand](https://github.com/microsoft/FreeHand) 的 DeepSeek Harness（DSH）原生插件版，并非微软或 DeepSeek 官方发行，也不是同名社区预设。它直接接入固定版本的上游 Python 运行时，将其会话、模型流与工作区文件挂到 DSH 宿主上，所有 `bash` 命令都交回 DSH 按当前沙箱策略执行；Windows 受限沙箱阻止 Git Bash 启动时，每条命令会先经 DSH 审批请求「仅本次完整访问」，拒绝或无审批人则不执行。

## 上手只需三步

**需要准备**：Git、Node.js 22+（含 npm）、Python 3.10+（`python --version` 指向 Python 3）、Bash（Windows 装 Git for Windows，别用 WSL 的同名启动器），以及 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) `>=0.3.0-rc.3 <0.4.0`（已在内置 CLI `0.3.0-rc.3` 的 `web` 与 `sdk-preset` 实测）。

### 1. 克隆并打包（PowerShell）

当前仓库没有预编译 Release，先本地打包。打包会校验固定的微软源码，并在 `dist/` 生成 `dsh-full-freehand-0.1.8.tgz`，请留好固定路径供 profile 解析。

```powershell
git clone https://github.com/LanS10t/dsh-full-freehand.git
Set-Location dsh-full-freehand
npm ci --ignore-scripts
npm run bundle
Set-Location dist
```

### 2. 安装到 DSH Web 并启动

```powershell
$env:DSH_DESKTOP_DIR = (Resolve-Path (Read-Host '输入包含 DeepSeek Harness.exe 的目录')).Path
$dsh = Join-Path $env:DSH_DESKTOP_DIR 'resources\runtime\cli\bin\dsh.cmd'
$pkg = (Resolve-Path .\dsh-full-freehand-0.1.8.tgz).Path
& $dsh plugin --profile web add $pkg --offline --ignore-scripts
& $dsh web --dump-config | Select-String 'preset-dsh-full-freehand'
& $dsh web
```

机器上 `dsh` 已在 `PATH` 时直接用 `dsh` 代替 `& $dsh`。想用独立环境，首次安装前先设置 `$env:DSH_HOME` 并在后续启动沿用。桌面 GUI 是另一个 profile：可在桌面「插件」选该 `.tgz`，或彻底退出 Desktop 后把 `web` 换成 `desktop` 安装再重启。

### 3. 开新会话试一下

在「插件 → 已安装」确认 `dsh-full-freehand`，配好模型后点**新建会话**，把模式切到 **`dsh-full-freehand`**，发：

`请只读统计当前目录顶层各扩展名的文件数量，用表格汇总，不修改项目文件。`

完成后发 `/dsh-full-freehand` 查看调用次数、上下文大小与文件位置。DSH 界面显示的上下文事件与 FreeHand 实际请求不完全一致；DSH 另外发的自动标题请求不计入其中，命令成败以终端退出码为准。

**发给模型的内容**：主对话只声明微软原版 `bash`，使用原版提示、环境块和逐轮用量说明；自动摘要不声明工具。DSH 的工具目录、MCP、技能列表和正文、插件指南不会自动附加。用户原文、已存历史（含旧版已写入的文字）和实际工具结果不按关键词删改。宿主适配器会给输入图片加预览元数据；若需要原版图片消息格式，使用下方的 `freehand` 直连。

## 风险与限制

- **历史会带过去**：续接旧会话或从回答分支时，当前所选模型可能收到旧文字、图片和工具结果；切换供应商、模式或 profile 不是清空历史。要隔离请新建会话；跨信任域请另开终端设独立 `DSH_HOME`、换工作区并单独安装。
- **Windows 权限弹窗**：受限沙箱阻止 Git Bash 启动时（插件先用 `printf dsh-bash-ready` 检测），连只读命令也会逐条询问「仅本次完整访问」。批准后该命令**不受工作区沙箱限制**（即使会话显示「仅可查看」），拒绝或无审批人则不执行；想禁止放权可设 `windowsAccess: restricted`（见下）。
- **停止不是撤回**：待审批点「拒绝」，运行中点「停止生成」。停止或报错不撤回已发文字、不回滚文件改动，也不自动重跑中断命令。旧版 `/rewind` 已在 DSH `0.3.0-rc.3` 移除入口，恢复文件请用 Git 或备份。
- **本地留痕**：DSH 保留审计记录；插件在 `DSH_HOME/dsh-full-freehand/` 保存 `sessions/`、`revisions/`、`trace/`，并在可写工作区 `.dsh-full-freehand/<会话散列>/` 保存 `transcript.json` 和命令日志（首次获批前就可能创建，仅带 `*` 的 `.gitignore`，不是访问控制；只读模式不写该副本）。不要共享、提交或上传这些目录，停止或卸载不会删除它们。

## 更多内容

<details>
<summary>免密钥本地演示与 macOS / Linux 命令</summary>

**免密钥演示**（仅需 `.tgz`、DSH Desktop、Python 3.10+、Git for Windows 和 Node 22+；不要填真实密钥）：

```powershell
$env:DSH_DESKTOP_DIR = (Resolve-Path (Read-Host '输入包含 DeepSeek Harness.exe 的目录')).Path
$pkg = (Resolve-Path .\dsh-full-freehand-0.1.8.tgz).Path
$demo = Join-Path ([IO.Path]::GetTempPath()) ('freehand-demo-' + [guid]::NewGuid())
New-Item -ItemType Directory $demo | Out-Null
tar -xf $pkg -C $demo
node "$demo\package\demo\start.mjs" $pkg
```

没有单独装 Node 时，最后一行改用 `& "$env:DSH_DESKTOP_DIR\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" "$demo\package\demo\start.mjs" $pkg`。欢迎页选「添加 API Key → 稍后配置」；请用自动打开的页面且别分享登录链接。选中临时用户目录下的 `Documents\deepseek-harness\default-workspace`，切到 `dsh-full-freehand` 与 `loopback / gpt-6-astra`，可试 `统计 sample.txt 的行数`、`缺失文件`、`拒绝测试`、`长命令` 或 `/dsh-full-freehand`。它只响应固定样本；按 `Ctrl+C` 清除临时会话，解压目录自行删除。

**macOS / Linux**（命令写法，未在这些系统实跑）：

```sh
dsh plugin --profile web add "$PWD/dsh-full-freehand-0.1.8.tgz" --offline --ignore-scripts
dsh web
```

</details>

<details>
<summary>进阶配置、分支与插话</summary>

直接走微软原生 Anthropic Messages 客户端时才需额外依赖（[requirements-anthropic.txt](requirements-anthropic.txt)，在 CPython 3.14 win32 x64 测过）：

```powershell
uv venv --python 3.14 --no-project .venv
uv pip install --python .\.venv\Scripts\python.exe -r .\requirements-anthropic.txt
```

在目标 profile 的 `cordis.patch.yml`（参考 [cordis.patch.yml](cordis.patch.yml)）的 `id: dsh-full-freehand` 下按需补充 `config`，不要写密钥或重复同 id：

```yaml
- id: dsh-full-freehand
  config:
    # python: '虚拟环境 python 绝对路径（仅原生 Messages 需要）'
    # windowsAccess: restricted  # 禁止 Windows 临时申请完整访问
    mode: interactive
    projectInstructions: false
    options:
      max_turns: 30
      max_cost_usd: 1
      compaction:
        enabled: false
```

- `windowsAccess: restricted`：受限 Bash 无法启动时直接报错，不申请放权也不转调其他工具。只看文件可改用「标准模式」+「仅可查看」。
- `mode`：`interactive`（默认，不限轮数）、`web`（加网页本地图片展示说明）、`headless`（短提示与单次预算，仍走 DSH 会话）。
- `projectInstructions`：默认 `false`。仅在可信目录开启，才会读取项目的 `AGENTS.md`/`CLAUDE.md`；不扫描项目技能，也不从插件状态目录加载个人指令或技能。`gitBashDir` 可手动指定 Windows Git `bin` 绝对目录。
- `options`：透传给上游 `session.new_config`（如 `max_turns`、`max_cost_usd`、`pricing_per_token`、`compaction`、`bash_timeout_s`、`tool_output_max_chars`）。费用上限不是服务端硬限额；自动摘要默认关，但窗口快满时上游仍可能请求一次兜底摘要。
- `request_extra`：须为 JSON 对象。不能借它替换模型、提示、历史或工具（包括旧式 `functions`/`function_call`）；发现冲突时会在发送主请求前报错，请移除对应字段。直连 Chat 仍可传 `temperature` 等推理参数。
- `transport`：`auto`（默认）、`dsh`（强制走宿主适配器，适合组织代理与专属鉴权，`request_extra` 仅收数值 `temperature`）、`freehand`（直连 `openai-completions`/`openai-responses`/`anthropic-messages`，需 HTTPS 或本地回环且无自定义头）。`config.routes` 可配受信的 `{api, baseURL, apiKeyEnv}`。
- **在途插话**：仅微软 Responses WebSocket 在交互模式支持（默认仅 OpenAI 官方 GPT-6+，兼容服务可设 `options.mid_turn_steering: true` 或 `"on"`）。撤回只限仍在队列中的消息；发出后停止不撤销传输，硬退出不保证恢复。
- **分支与旧历史**：Web 中悬停已完成助手回答可「在新对话中分支」，新分支不继承后续消息但共用工作区文件。换供应商继续旧会话时插件仅尝试写宿主警告，不能靠它拦住发送。SDK 用 `sdk-preset`（设 `agent-preset-registry` 的 `config.default: dsh-full-freehand`，重启后 `session/resume` 传原 `sessionId`），普通 `session/prompt` 是下一轮排队。

</details>

<details>
<summary>卸载、排查与开发测试</summary>

停用：新会话改回「标准模式」。卸载前先停任务并退出宿主：

```powershell
& $dsh plugin --profile web remove dsh-full-freehand
& $dsh web --dump-config | Select-String 'preset-dsh-full-freehand'
```

第二条应无匹配；手工改过的配置先备份再只删该条。旧会话依赖本预设，历史与状态会保留，重装同 `.tgz` 可恢复，回滚则先卸后装旧包。

- 看不到预设：确认安装与启动同一 profile 并重启，且 DSH 满足 `>=0.3.0-rc.3 <0.4.0`。
- 缺 Python 或 `anthropic`：核对 `python` 路径并在该环境安装依赖；缺 Git Bash 请设 `gitBashDir`。
- 模型/密钥报错：在「设置 → 模型」核对协议、地址与密钥引用，提 issue 别贴会话内容或认证日志。

开发对比测试请在**源码仓库根目录**运行（Windows 需先把 Git for Windows 的 `bin` 放进当前终端 `PATH`，并设 `DSH_DESKTOP_DIR` 或直接指向 CLI 的 `DSH_BIN`）：

```powershell
npm ci --ignore-scripts
npm run bundle
npm test
```

`npm test` 默认跳过可选 Messages 用例。要用全部三种协议对照固定上游 `3a712af82a5a0f3f7097563b7dceae0489e2ed9e`，先检出该提交并建好 `.venv`，再把 `FREEHAND_SOURCE` 设为 `<ref>/src`、`FREEHAND_PYTHON` 设为 `.venv` 中 `python.exe` 的绝对路径后重跑 `npm test`。`npm run build` 会按 [upstream.lock.json](upstream.lock.json) 校验 SHA-256 并生成 `src/bash.json`；插件无 npm 运行时依赖和安装脚本。

</details>

## 来源与许可

- [Microsoft FreeHand v0.1.5](https://github.com/microsoft/FreeHand/tree/50ffa8842478ff61982d1b2b543fe8486412566c)（[PyPI `freehand-ai 0.1.5`](https://pypi.org/project/freehand-ai/0.1.5/)），实际固定于核定时较新的 [main `3a712af`](https://github.com/microsoft/FreeHand/tree/3a712af82a5a0f3f7097563b7dceae0489e2ed9e)，见 [upstream.lock.json](upstream.lock.json)。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：使用宿主服务，未打包宿主。
- **自有部分**：仅 LanS10t 原创的适配代码及配套材料采用 [MIT + NO CLAUDE License（MITNC-1.0）](LICENSE)（`LicenseRef-MITNC-1.0`）。这是源码可用许可，不是普通 MIT，也不是 OSI 认可的开源许可。对 Anthropic 等特定主体的授权排除及独立用户选择工具的条件见许可第 2 条。
- **第三方部分**：`vendor/`、由上游生成的 `src/bash.json` 和其他第三方材料仍按各自原许可授权，不适用 MITNC。微软 MIT 全文和第三方声明见 [vendor/LICENSE](vendor/LICENSE)、[vendor/THIRD_PARTY_NOTICES.md](vendor/THIRD_PARTY_NOTICES.md) 和 [NOTICE](NOTICE)。
- **既有授权**：此前按 MIT 分发的内容仍可依原授权使用。[原 MIT 全文](LICENSE-MIT-legacy) 随包保留，不代表新增的 MITNC 内容也可按 MIT 使用。
