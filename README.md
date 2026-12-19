# dsh-full-freehand

在 DeepSeek Harness 的新会话里使用 [Microsoft FreeHand](https://github.com/microsoft/FreeHand) 的智能体。模型只有一个 `bash` 工具，可以编辑 `transcript.json`，逐次看到用量、费用与上下文大小。**不是微软或 DeepSeek 官方发行，也不是同名社区预设。**

**先决定是否带历史。** 续接旧 ID 或从回答分叉时，当前所选模型可能收到旧用户文字、助手回答、图片以及工具结果；可写工作区还会留下对话副本。切换供应商、预设或 profile 不是清空历史。只要新对话：点「新建会话」，不选分叉、不传旧 ID。跨信任域：另开终端，设置独立 `DSH_HOME`，另选工作区和新 ID，按下面步骤单独安装。

## 从源码构建 0.1.7

准备 Git、Node.js 22+（含 npm）、Python 3.10+，确认 `python --version` 指向 Python 3。安装和集成测试另需 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH `>=0.3.0-rc.3 <0.4.0`）及 Bash，Windows 使用 Git for Windows。以下为 PowerShell 示例：

```powershell
git clone https://github.com/LanS10t/dsh-full-freehand.git
Set-Location dsh-full-freehand
npm ci --ignore-scripts
npm run bundle
```

构建会核验固定的微软源码并生成 `dist/dsh-full-freehand-0.1.7.tgz`。`private: true` 防止误发 npm，不影响本地打包。测试见下方「排错与复验」。安装或演示前执行 `Set-Location dist`；请保留压缩包。Windows Desktop 用户在当前终端设置：

```powershell
$env:DSH_DESKTOP_DIR = (Resolve-Path (Read-Host '输入包含 DeepSeek Harness.exe 的安装目录')).Path
```

## 手里只有 `dsh-full-freehand-0.1.7.tgz`？

**不用密钥的第一次体验**：准备 DSH Desktop、Python 3.10+、Git for Windows 和 Node 22+（可用 Desktop 内置 Node）。在压缩包所在目录打开 PowerShell：

```powershell
$pkg = (Resolve-Path .\dsh-full-freehand-0.1.7.tgz).Path
$demo = Join-Path ([IO.Path]::GetTempPath()) ('freehand-demo-' + [guid]::NewGuid())
New-Item -ItemType Directory $demo | Out-Null
tar -xf $pkg -C $demo
# 先按上节设置 DSH_DESKTOP_DIR
node "$demo\package\demo\start.mjs" $pkg
```

未单独安装 Node 时，最后一行改为 `& "$env:DSH_DESKTOP_DIR\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" "$demo\package\demo\start.mjs" $pkg`。脚本把原压缩包离线安装到临时 Web profile，自动配置环回合成模型、三行样本和隔离的默认工作区，并启动真正的 DSH Web。它只支持固定样本，不评估模型质量。应用首次启动如出现欢迎页，请选「添加 API Key → 稍后配置」并继续预览说明；演示不需要登录或填写密钥。浏览器要使用 DSH 自动打开的页面，手动访问根地址可能要求连接到 Host，不要分享登录链接。

1. 选择「默认工作区」，通常是**临时用户目录**下的 `Documents\deepseek-harness\default-workspace`，不是执行脚本的目录。点「标准模式」，选择 **dsh-full-freehand**。模型选择 `loopback / gpt-6-astra`（本机演示标签）。
2. 发送 `统计 sample.txt 的行数`。Windows 本机限制令牌阻止 Git Bash 启动，**连这条只读命令也要批准一次完整访问**。核对卡片中的临时目录和 `wc -l sample.txt`，仅在接受本次命令不受工作区沙箱限制时才点「允许一次」，否则点「拒绝」。展开 Bash 查看 `3 sample.txt` 和退出码 0。也可发 `缺失文件` 验证非零退出，或发 `拒绝测试` 并选择拒绝。
3. 在已有会话发送 `/dsh-full-freehand` 查看计量和权限，不发模型请求。初始页若还没有打开会话，帮助结果可能要到第一次发送任务后才显示。`长命令` 会请求写入短标记后等待 25 秒，可在启动后点「停止生成」；待审批时请用「拒绝」。结束演示按 Ctrl+C，临时 profile 和会话会被清除，解压目录可自行删除。

**日常使用**不需要运行演示或解压；直接用下面的安装命令。

## 日常安装

已实测内置 CLI **0.3.0-rc.3** 的 `web` 和 `sdk-preset`。运行需要 Python 和 Bash；Windows 插件会查找 Git for Windows 的 `bin/bash.exe`，不改系统 PATH。微软原生 Chat Completions、Responses 和通过 DSH 适配器的路由只需 Python 标准库，直接使用微软 Messages 客户端需要下节的额外依赖。只在打算使用的 profile 安装；已在 PATH 的机器可用 `dsh` 代替 `& $dsh`。请在压缩包所在目录执行（源码树中为 `dist/`）：

```powershell
$dsh = Join-Path $env:DSH_DESKTOP_DIR 'resources\runtime\cli\bin\dsh.cmd'
$pkg = (Resolve-Path .\dsh-full-freehand-0.1.7.tgz).Path
# 仅需独立环境时，在首次安装前执行下一行，后续启动沿用该目录：
# $env:DSH_HOME = Join-Path $env:LOCALAPPDATA 'FreeHand-Isolated'
& $dsh --version
& $dsh plugin --profile web add $pkg --offline --ignore-scripts
& $dsh web --dump-config | Select-String 'preset-dsh-full-freehand'
& $dsh web
```

macOS / Linux（命令写法，未在这些系统实跑）：

```sh
dsh plugin --profile web add "$PWD/dsh-full-freehand-0.1.7.tgz" --offline --ignore-scripts
dsh web
```

**桌面 GUI 与 Web 是不同 profile。** 在桌面「插件」里选择本地压缩包；或先初始化并彻底退出 Desktop，再将安装命令中的 `web` 改为 `desktop`，随后重启 GUI。安装包请保留在固定路径，以便该 profile 的包管理器重新解析本地依赖。

「插件 → 已安装」确认 `dsh-full-freehand`，新会话切换模式，再选择已配置模型。首次模型配置在「设置 → 模型 → 添加模型提供商」；不要将真实密钥填入本地演示。可试 `请只读统计当前目录顶层各扩展名的文件数量，用表格汇总，不修改项目文件。` 宿主显示的上下文事件与 FreeHand 的实际请求不同；DSH 还可能另发自动标题请求（可含首条用户文本），不计入 FreeHand 主循环。终端退出码才是命令结果，回合完成不代表任务成功。

### Messages 依赖与可选设置

仅在直接使用微软原生 Messages 传输时需要。单包用户可在上述 `$demo\package` 目录、源码用户在项目目录创建独立虚拟环境，保留该环境路径：

```powershell
uv venv --python 3.14 --no-project .venv
uv pip install --python .\.venv\Scripts\python.exe -r .\requirements-anthropic.txt
(Resolve-Path .\.venv\Scripts\python.exe).Path
```

将上一步路径写入目标 profile 的 `cordis.patch.yml` 中下列条目的 `python`；保留其他条目，不重复添加同 id。不要在 YAML 写密钥。没用到的选项省略即可。

```yaml
- id: dsh-full-freehand
  config:
    python: '替换为上一步输出的解释器绝对路径'
    mode: interactive
    projectInstructions: false
    options:
      max_turns: 30
      max_cost_usd: 1
      compaction:
        enabled: false
```

- `mode` 默认 `interactive`（微软交互说明、进度提醒、默认无限轮）；`web` 增加微软网页图片展示说明；`headless` 使用原始短提示和单次任务预算，仍通过 DSH 会话运行，不是 `dsh headless` profile。
- `projectInstructions` 默认 `false`；仅对可信工作区启用后才读取微软约定的项目指令与技能。`gitBashDir` 可指定 Windows 上包含 `bash.exe` 的 Git `bin` 绝对目录。`options` 是原版 `session.new_config` 的覆盖项，支持 `max_turns`、`max_cost_usd`、`pricing_per_token`、`status_line`、`compaction`、`tool_output_max_chars`、`bash_timeout_s`、`retry_budget_s` 等。费用上限依赖可用价格，**不是服务端硬限额**。默认不定时总结，但原版在窗口不足时仍可能请求一次摘要。
- `transport: auto` 默认：有明确端点、标准协议且没有自定义头的 API 路由由微软客户端执行；账号型、目录型、带自定义请求头等由 DSH 适配器运行。`transport: dsh` 强制走宿主，适合依赖组织代理、专属鉴权和审计的场景。`transport: freehand` 要求明确的 `api` 和 `baseURL`，不支持专属头时直接拒绝。微软客户端支持 `openai-completions`、`openai-responses`、`anthropic-messages`；宿主传输使用 Responses 格式管理历史，由宿主生成实际请求，不保证私有字段等价。
- 宿主传输保留模型选定的推理级别和可表示的输出上限；`options.request_extra` 只接受数值 `temperature`，其他额外字段会在发出主请求前报错。原版 Chat 可携带兼容的额外字段。宿主适配器保管请求头；历史编辑、摘要替换、切模型或分叉后不能假定原私有签名会继续使用。
- 仅微软 Responses 客户端在交互模式、目标服务支持 WebSocket 时可在途插话。上游默认仅对 OpenAI 官方 GPT-6 及以上开启；兼容服务可设 `options.mid_turn_steering: true`。Web 要选择插话而非普通排队。不支持的传输继续在 DSH 的下一步处理。可用 `config.routes` 按提供方 id 明确配置受信的 `{api, baseURL, apiKeyEnv}`；该路由将收到会话，不得将密钥指向不受信端点。

## 审批、隐私、暂停与恢复

- Windows 先通过宿主当前受限执行器运行固定 `printf dsh-bash-ready` 检查 Bash 是否可启动，不用模型命令试探。仅识别到 Git Bash 启动失败（退出码 `0xc0000142`，信号管道或 MSYS 命名对象被拒绝）才逐条询问**仅本次完整访问**；没有审批人或拒绝都不运行。相同被拒命令本轮不再弹窗，允许一次不会放行下一条。`windowsAccess: restricted` 禁止申请完整访问，此时若受限 Bash 不可用就不执行。不要为减少弹窗扩大默认权限。
- **禁止临时放权时**：在上方 `config` 下和 `mode` 同级加 `windowsAccess: restricted`，重启。此时启动受阻会明确失败，绝不转调其他工具。如果只要查看文件，可新建标准模式、设「仅可查看」并要求 `read`。批准一次的命令将**不再受工作区沙箱约束**，即使会话仍显示「仅可查看」。
- 待授权时选择「拒绝」，已运行时点「停止生成」。停止、报错不是撤回；已经提交的用户文字会保留并可能再次发给模型。停止不回滚文件改动，继续同一会话也不会自动重跑被中断命令。切换任务请点历史会话，或从已完成回答分叉。SDK 用 `sdk-preset`，在专用 profile 设 `agent-preset-registry` 的 `config.default: dsh-full-freehand`，重启后 `session/resume` 传原 `sessionId`。SDK 普通 `session/prompt` 是下一轮排队，不是 Web 插话或自定义斜杠命令。
- DSH 保留审计；插件在 DSH 主目录的 `dsh-full-freehand/` 下保存 `sessions/`、`revisions/`（分叉检查点）和 `trace/`。工作区 `.dsh-full-freehand/<会话散列>/` 保存可编辑对话与命令日志，首次命令获批**前**就可能创建；只读模式不更新副本。`.gitignore` 不是访问控制；请勿共享、提交、上传或打包状态目录。停止和卸载不会清除这些数据。

### 选择旧历史的方式

|目的|实际操作与范围|
|---|---|
|接着原任务|点历史会话，检查当前供应商、模型和目录再发消息。载入本身不是发送，但下一次推理可能带上此前可见的工具返回；不会据此重做命令或继承单次批准。换供应商时插件尝试写宿主警告；它不是 Web 弹窗，SDK 也不一定显示。不能依靠它阻止发送。|
|从某次回答另开一支|在 Web 打开原对话，找到**已完成的助手回答**，悬停显示操作栏，点「在新对话中分支」，确认继承的内容及所选模型，在新对话发新问题。验证时可先让原对话多回答一轮，再从较早的回答分支。父对话保留后续消息；新分支不继承这些消息，但共用工作区文件。|
|编辑下次请求的上下文|可写工作区内，回合间先备份 `/dsh-full-freehand` 所示的 `transcript.json`，再修改 `items`，保持工具配对和格式。微软核心处理编辑、保留尾部和错误回退。它不删除 DSH 审计记录，不撤回已经发给服务的内容，不恢复磁盘文件。|
|撤回待发插话|只可对仍在队列中的消息撤回或编辑。Responses 在途插话发往传输层前就从待发队列移出。服务未消费且没有停止时交还下一步。点击停止不能撤销传输，硬退出也不保证恢复在途输入。|
|旧版 rewind 历史|DSH `0.3.0-rc.3` 已移除原会话 rewind 公开入口，旧 `origin: rewind` 历史仅兼容读取。测试构造旧元数据，而非实际执行该操作。不要输入 `/rewind` 尝试回退；普通输入可能直接送模。需要恢复文件时请用自己的版本控制或备份。|

## 停用、卸载与回滚

新会话改选「标准模式」即可停用本预设。正式卸载前停掉当前任务，退出对应宿主。Web 示例：

```powershell
& $dsh plugin --profile web remove dsh-full-freehand
& $dsh web --dump-config | Select-String 'preset-dsh-full-freehand'
```

第二条应无匹配。若手工添加了覆盖项，先备份并只移除该条；不要删除其他插件或清空 profile。保留原本的历史和私有状态，旧会话依赖原预设，需重装同一包再恢复。回滚换回以前保存的 `.tgz`，先卸后装并重启。

## 排错与复验

- 看不见预设：确认安装和启动的是同一 profile，重启；确认 DSH 0.3 并使用 Web/桌面或 `sdk-preset`。不要豁免版本检查。
- 找不到 Python 或 Messages 模块：检查插件 `python` 指向的解释器；在该解释器安装锁定依赖。`Git Bash` 未找到：设置 `gitBashDir`，不要用 WSL 的同名启动器代替。
- 未配置模型或密钥：在「设置 → 模型」中检查协议、地址与密钥引用。不要把错误日志中的会话内容或认证信息贴到问题报告。

**在源码仓库根目录执行**，不是在 `dist` 或解压后的目录执行。测试依赖 `ws` 已固定在 `package-lock.json`；首次安装需访问 npm。Windows 先按上文设置 `DSH_DESKTOP_DIR`，或用 `DSH_BIN` 指定可直接执行的 CLI 二进制（不是 `.cmd`）。其他系统默认使用 PATH 中的 `dsh`。

```powershell
# 仅在 Windows 运行对比测试时：给微软参考实现提供 Git Bash（只影响当前终端）
$gitRoot = Split-Path (Split-Path (Get-Command git.exe).Source)
$gitBin = Join-Path $gitRoot 'bin'
if (-not (Test-Path (Join-Path $gitBin 'bash.exe'))) { throw '请将 $gitBin 指向 Git for Windows 的 bin 目录' }
$env:Path = "$gitBin;$env:Path"
npm ci --ignore-scripts
npm run bundle
npm test
```

`npm test` 自动启动临时 SDK 宿主，用合成输入对比打包插件和已校验的微软源码；默认跳过可选 Messages 用例。要用独立的官方检出和全部三种协议，先完成上面的 Python 虚拟环境，再在本次 PowerShell 中执行：

```powershell
$ref = Join-Path ([IO.Path]::GetTempPath()) ('freehand-ref-' + [guid]::NewGuid())
git -c core.autocrlf=false clone https://github.com/microsoft/FreeHand.git $ref
git -C $ref checkout --detach 3a712af82a5a0f3f7097563b7dceae0489e2ed9e
$env:FREEHAND_SOURCE = Join-Path $ref 'src'
$env:FREEHAND_PYTHON = (Resolve-Path .\.venv\Scripts\python.exe).Path
npm test
```

`python -IB scripts/vendor.py $ref` 只从固定 Git 对象重新提取允许列表；`npm run build` 检查每个文件的 SHA-256，并由微软 `tool_specs()` 生成 DSH 工具声明。没有 npm 运行时依赖，没有安装脚本。

## 来源与许可

- [Microsoft FreeHand 正式版 v0.1.5](https://github.com/microsoft/FreeHand/tree/50ffa8842478ff61982d1b2b543fe8486412566c) / [PyPI freehand-ai 0.1.5](https://pypi.org/project/freehand-ai/0.1.5/)。使用核定时较新的 [main 3a712af](https://github.com/microsoft/FreeHand/tree/3a712af82a5a0f3f7097563b7dceae0489e2ed9e)，内部版本仍为 0.1.5；详见 `upstream.lock.json`。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：使用宿主提供的 Cordis、agent-preset、SDK、shell、文件系统、授权服务。未打包宿主。
- 本插件自有部分采用 [MIT](LICENSE)。微软子集、生成的 Bash 工具声明及第三方材料见 [NOTICE](NOTICE)、[微软 MIT 许可](vendor/LICENSE) 和 [上游第三方声明](vendor/THIRD_PARTY_NOTICES.md)，原版权与许可保留。
