# dsh-full-freehand

[中文](README.md) | **English**

`dsh-full-freehand` is an unofficial DeepSeek Harness (DSH) native plugin for [Microsoft FreeHand](https://github.com/microsoft/FreeHand) (pinned commit `3a712af`). It preserves FreeHand's own agent loop, editable transcript (`transcript.json`), and compaction strategy while integrating with DSH model routing, sandboxing, and permission approvals.

> This guide covers the **local 0.2.1 build** for the Web and `sdk-preset` profiles bundled with DSH Desktop `0.3.0-rc.4`. Existing `dsh-full-freehand` sessions now use OMP tools. To keep Bash only, start a new session with **FreeHand · 原版 Bash**. Installation does not replace standard mode.

## What It Does & How to Choose

`dsh-full-freehand` ships two presets:

- **Default preset `dsh-full-freehand` (FreeHand · Native OMP tools)**: Runs Microsoft FreeHand `3a712af`'s loop and editable context while directly declaring **all enabled native tools from the Oh My Pi 19.8.2 SDK** (`tools.commands=false`; no extra DSH/MCP/extension tools attached).
- **Explicit preset `dsh-full-freehand-bash` (FreeHand · Original Bash)**: Exposes only Microsoft FreeHand's original `bash` tool under DSH sandbox and approval policies, without loading OMP or other DSH tools.

**Choosing between `dsh-full-freehand` and [Oh-My-DSH](https://github.com/LanS10t/Oh-My-DSH):**
- Choose **`dsh-full-freehand`** if you want **FreeHand's loop, editable `transcript.json`, and independent compaction**—paired with OMP 19.8.2 native tools by default, or switchable to original Bash-only mode.
- Choose **[Oh-My-DSH](https://github.com/LanS10t/Oh-My-DSH)** if you want the full **Oh My Pi 19.8.2 native main loop, system prompts, conversation tree, and OMP compaction**.
- Both plugins can live side by side in the same DSH profile.

## Install & First Run

### Prerequisites & Install Dependencies

- **DeepSeek Harness**: DSH Desktop `0.3.0-rc.4` (and its bundled CLI `resources\runtime\cli\bin\dsh.cmd`)
- **Node.js** `>= 22`
- **Python** `>= 3.10` (`python` discoverable on `PATH`, or configure its absolute path)
- **Bun** `>= 1.4.4` (required by the default preset for OMP native tools)
- **Git Bash** (Windows only, needed when using the explicit `dsh-full-freehand-bash` preset; do not use WSL's `bash.exe`)
- **Online dependency resolution**: Installing the `.tgz` requires network access to resolve npm dependencies—**do not pass `--offline`**.

### 1. Install the Plugin

```powershell
# $dsh: absolute path to DSH Desktop's bundled CLI (or `dsh.cmd` if on PATH)
$dsh = '<DSH Desktop install dir>\resources\runtime\cli\bin\dsh.cmd'
# Build from this revision first (see Advanced Reference) or use the local package.
$pkg = (Resolve-Path '.\dist\dsh-full-freehand-0.2.1.tgz').Path

& $dsh plugin --profile web add $pkg --ignore-scripts
```

> Do **not** pass `--offline`. Restart your DSH Web / Desktop instance after installing and start a new session.

### 2. Start Your First Session

1. Open DSH Web and click **New Session**.
2. Select **`dsh-full-freehand`** (displayed as **FreeHand · OMP 原生工具**), or **`dsh-full-freehand-bash`** (**FreeHand · 原版 Bash**) for the original Bash-only mode.
3. Choose any model already configured in DSH—the plugin stores no credentials.
4. Run status and tool checks first:

```text
/dsh-full-freehand
/fh-tools
```

Then try a read-only task such as: `Count top-level files by extension in the current directory in a table without modifying any files.`

## Model Setup: Follow DSH, One-Click Import & Fine-Tuning

### Follow DSH vs. One-Click Import

- **Follow current DSH model (default)**: Works out of the box through DSH's official model adapter. Wire protocols, authentication, and permissions stay with the host; the plugin **stores no API keys or credentials**.
- **One-click import** (`/fh-import`): Imports model references (`provider/model`) from the DSH catalog so you can select them independently inside FreeHand (no credentials copied, active selection unchanged).
- **Inspect or override model**: `/fh-model` shows current status and imported references; `/fh-model provider/model` switches to an imported model (optionally append reasoning effort, e.g. `/fh-model provider/model high`).
- **Return to following DSH**: `/fh-follow` clears this plugin's override for the profile and restores the session's starting DSH model without changing host defaults. The built-in DSH picker still follows the host's own persistence rules.

> Model capabilities (context window, reasoning levels, modalities) and access controls remain governed by the DSH host.

## Context Compaction & Resetting to Defaults

FreeHand **manages its own context and rolling compaction** rather than delegating to OMP's main loop:

- **Default policy**: Upstream auto-compaction is **off by default**, while an overflow fallback remains active near the context window limit.
- **Context overflow**: If the model rejects a request and a safe history summary reduces the context, FreeHand retries once. If compaction is impossible or the retry still overflows, the turn fails without saving the warning as an assistant reply. Successful calls, including summaries, still count toward usage. Shorten an oversized single input or select a model with a larger context window.
- **Inspect & tune compaction**: `/fh-context` displays the current mode and thresholds; supports `threshold_tokens`, `reserve_tokens`, `keep_recent_tokens`, and per-model overrides (`compaction.model_overrides` via `/fh-settings`).
- **Compact immediately**: `/fh-compact` summarizes context on demand using FreeHand's algorithm while keeping recent messages and tool-call pairs intact.
- **Per-model thresholds**: `/fh-settings compaction.model_overrides {"provider/model":{"threshold_tokens":60000}}` (replace the reference). Summaries use the current model. Unsafe cuts or invalid summaries leave the original intact. The DSH footer shows host usage, not the FreeHand threshold.

### Adjust Settings and Reset (Short Example)

```text
# 1. Check current compaction settings and enable auto-compaction (threshold / reserve / keep_recent)
/fh-context
/fh-context on 60000 16384 20000

# 2. Tune a single advanced option (valid JSON value; wrap strings in double quotes)
/fh-settings temperature 0.3

# 3. Reset a single option or reset compaction back to defaults
/fh-settings temperature reset
/fh-context reset
```

> Run `/fh-settings` in-session to inspect all advanced options (temperature, max output tokens, context window, retries, queue mode, and `omp.*` tool options in the default preset). `temperature`, `max_output_tokens`, and `context_window` are saved per model.

## Common Commands

| Command | Purpose |
|---|---|
| `/dsh-full-freehand` | Show active model, call counts, context tokens, and entry points |
| `/fh-import` | One-click import of DSH model references (no credentials copied) |
| `/fh-model [provider/model]` | View model status or switch to an imported model override |
| `/fh-follow` | Resume following the current DSH session model |
| `/fh-tools` | List active tools and sandbox mode for this session |
| `/fh-context [args]` | View, update, or `reset` compaction mode and thresholds |
| `/fh-compact` | Run FreeHand context compaction immediately |
| `/fh-settings [key] [JSONValue\|reset]` | Inspect advanced options, set a key, or reset to default |

## Risks & Limitations

- **Resuming or branching sends history**: Resuming a session or branching from a reply may send prior text, images, and tool results to the active model. Use a separate `DSH_HOME`, workspace, and **new session** across trust boundaries.
- **Stopping is not undo**: Stopping a run or denying an approval does not unsend content or roll back files written to disk; use Git or backups to revert changes.
- **OMP tools & subprocess limits**: Subagents and tools in the default preset depend on OMP 19.8.2 capabilities and DSH sandbox rules; piped subprocess tools such as **DAP/LSP are not guaranteed to work**.
- **Windows permission prompts (original Bash preset)**: Only when explicitly using `dsh-full-freehand-bash` and a restricted Windows sandbox blocks Git Bash startup will the plugin ask DSH per command for one-time full access; denying or running without an approver blocks execution (set `windowsAccess: restricted` to forbid elevation).
- **Local state**: Preferences and session state are written under `DSH_HOME/dsh-full-freehand/`, and writable workspaces also keep `.dsh-full-freehand/<session-hash>/transcript.json` and command logs (skipped in read-only mode). Do not share or commit these directories; uninstalling does not delete existing history.

## Uninstall

Stop active runs and exit the DSH host first, then run:

```powershell
& $dsh plugin --profile web remove dsh-full-freehand
```

---

## Advanced Reference (Expand as Needed)

<details>
<summary><strong>Building from source, 0.1.8 differences, and static config</strong></summary>

- **Build from source**: Run `npm ci --ignore-scripts` and `npm run bundle` in the repository root to produce the `.tgz` in `dist/`. The build verifies the pinned Microsoft FreeHand `3a712af` sources against [upstream.lock.json](upstream.lock.json). Do not pass `--offline` when installing the `.tgz`.
- **Published 0.1.8 differences**: `0.1.8` ships only the original Microsoft Bash preset (without OMP native tools or `/fh-*` commands) and relies on static `cordis.patch.yml` settings.
- **Static profile config (`cordis.patch.yml`)**: You can still configure `python`, `bun`, `gitBashDir` (for the Bash preset), `windowsAccess: restricted`, `mode` (`interactive` / `web` / `headless`), `projectInstructions` (default `false`), and `options` under `id: dsh-full-freehand`. Never store API keys in profile config.
- **Advanced settings**: `/fh-settings omp.read` shows read settings. `/fh-settings omp.grep.enabled false` disables `grep`; `/fh-settings omp.grep.enabled reset` restores it. `/fh-settings queue "next-turn"` defers input during tool calls. `/fh-settings promptSuffix "Be concise"` adds instructions; `/fh-settings promptSuffix reset` removes them. SDK settings cover tool behavior, task concurrency and recursion, not sandbox or approval bypasses, project extensions or new credentials. Child tasks use the current DSH model. OMP main-loop queue, retry and compaction settings do not apply.
- **Protocols**: DSH handles Chat, Responses and Messages without a separate Python SDK. `transport: freehand` is reserved for unauthenticated loopback tests in the original Bash preset. It cannot receive DSH credentials or replace an authenticated Messages service.
- **Keyless demo & tests**: See `demo/start.mjs` and `npm test` in `package.json`.

</details>

## License & Attribution

- **Original contributions**: Only LanS10t's original adapter code and accompanying materials are licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) (`SPDX-License-Identifier: LicenseRef-MITNC-1.0`). This is a source-available license—not standard MIT and not an OSI-approved open-source license. See Section 2 for Anthropic exclusions and independent-user terms.
- **Third-party & upstream**:
  - [Microsoft FreeHand](https://github.com/microsoft/FreeHand/tree/3a712af82a5a0f3f7097563b7dceae0489e2ed9e) (`freehand-ai 0.1.5` / pinned commit `3a712af`): `vendor/` and the generated `src/bash.json` remain under Microsoft's MIT license; see [vendor/LICENSE](vendor/LICENSE), [vendor/THIRD_PARTY_NOTICES.md](vendor/THIRD_PARTY_NOTICES.md), and [upstream.lock.json](upstream.lock.json).
  - [Oh My Pi 19.8.2](https://github.com/can1357/oh-my-pi/releases/tag/v19.8.2) dependencies are installed separately under their own MIT and third-party notices; in 0.2.0, `src/omp/` adapts components from [LanS10t/Oh-My-DSH](https://github.com/LanS10t/Oh-My-DSH).
  - Material previously distributed under MIT remains available under those terms ([LICENSE-MIT-legacy](LICENSE-MIT-legacy)). Full notices are in [NOTICE](NOTICE).
- **Disclaimer**: Unofficial plugin not affiliated with Microsoft, Oh My Pi, or DeepSeek. DeepSeek Harness is installed separately by the user.
