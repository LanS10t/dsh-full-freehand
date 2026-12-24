# FreeHand for DSH

[中文](README.md) | **English**

Run [Microsoft FreeHand](https://github.com/microsoft/FreeHand) in DeepSeek Harness (DSH). The single **FreeHand** preset uses `bash` to work with files and run commands. Edit the conversation context directly or summarize long conversations. FreeHand owns the agent loop; standard DSH tools and other presets' instructions are not added.

## First run

Targets DSH Desktop `0.3.0-rc.4`, Web and `sdk-preset`. Install Python 3.10+ and Bash. On Windows, use Git for Windows, not the WSL launcher. There are no npm runtime dependencies. DSH handles model routing and authentication.

- **Git market:** use `github:LanS10t/dsh-full-freehand` for the published default branch. Check for updates in the market if already installed from Git. Do not replace a Git installation with a local archive.
- **Local 0.3.0 build:** run `npm run bundle` in the repository using Node.js 22+, npm and Python. Install with the bundled DSH CLI in a separate test environment:

```powershell
$dsh = '<DSH Desktop installation>\resources\runtime\cli\bin\dsh.cmd'
$pkg = (Resolve-Path '.\dist\dsh-full-freehand-0.3.0.tgz').Path
& $dsh plugin --profile web add $pkg --ignore-scripts
```

Restart the target host. Create a session, choose **FreeHand** and an existing DSH model. Run `/fh-tools` to check for `bash` alone, then try “Count files by extension in this directory without changing anything.” Other presets and standard mode are unchanged. Use `web` for Web or `desktop` for Desktop; these are separate profiles.

## Upgrading from 0.2.x

Stop active work and back up the profile, sessions, plugin state and workspace. If the old mixed preset was your default, first choose the original Bash preset or standard mode instead. The package and plugin are still named `dsh-full-freehand`. **The preset has a different ID.**

| Previous preset ID | After upgrade |
| --- | --- |
| `dsh-full-freehand-bash` | Now called FreeHand. Resume in the same profile with your model, compaction and Bash preferences. One-time grants do not carry over. |
| `dsh-full-freehand` | The mixed preset has been removed. rc.4 resolves the recorded ID and may report `Unknown agent preset`. No history is rewritten and there is no fallback to standard tools. Save a summary before upgrading and start a new FreeHand session. Retired settings are ignored and left on disk for rollback. |

To continue a mixed session, exit the host, reinstall from the original source and reopen the session after restarting. For Git 0.2.1 use `github:LanS10t/dsh-full-freehand#06394b1bada62f75e05a0e45520a31fc114832ac` with `plugin ... add` on the same profile and scripts disabled. For local installs, use the original archive. Rollback requires the older runtime; the market update button does not downgrade. Do not edit history, installed dependencies or commit locks by hand.

## Models and context

| Command | Action |
| --- | --- |
| `/dsh-full-freehand` | Inspect model, usage, permissions and help |
| `/fh-tools` | List active tools and sandbox mode |
| `/fh-import` | Import DSH model references without copying keys or switching models |
| `/fh-model [provider/model] [effort]` | Inspect or select an imported model; `/fh-follow` returns to the session model |
| `/fh-context` | Inspect rolling summaries; `/fh-context on 60000 16384 20000` sets threshold, reserve and recent tokens; `/fh-context reset` restores defaults |
| `/fh-compact` | Try summarizing immediately, keeping recent messages and tool pairs |
| `/fh-settings` | Inspect or change settings, e.g. `/fh-settings bash_timeout_s 60`, `/fh-settings temperature 0.3`; use `reset` instead of a value to restore a setting |

Preferences are per profile. Temperature, output limit and context window are per model and remain subject to host and provider limits. Automatic summaries are off by default, with the upstream overflow fallback still enabled. If a safe summary shortens the history after a context rejection, FreeHand retries once. Unrecoverable overflow fails the turn without saving the warning as an assistant reply. Successful summaries still count toward usage. Shorten oversized inputs or use a larger window.

## Permissions and data

- DSH runs Bash under the session policy. If restricted Windows cannot start Git Bash, workspace-write mode may request **one-time full access** for that command. Review the full command and directory: granting removes workspace restrictions for that invocation. Rejection or no approver prevents execution. Read-only mode and `windowsAccess: restricted` never request elevation. Stopping does not undo completed operations.
- State lives under `DSH_HOME/dsh-full-freehand/`. Writable workspaces keep an editable `transcript.json` and command logs under `.dsh-full-freehand/<session-hash>/`. Read-only mode does not write this mirror. Resume, fork and summary requests may send previous text, images and tool output to the selected model. Use separate homes, workspaces and sessions across trust boundaries. Keep these directories private.
- In the profile's `cordis.patch.yml`, the `id: dsh-full-freehand` row accepts an absolute `python` interpreter path, the `gitBashDir` directory and `windowsAccess: restricted`. `projectInstructions` is off by default. Do not store secrets here. To uninstall, exit the host and run `dsh plugin --profile web remove dsh-full-freehand` for the appropriate profile. History is not deleted.

## Development and license

Run `npm ci --ignore-scripts` for test and preflight dependencies, then `npm run bundle` to verify upstream files and package the plugin. Set `DSH_DESKTOP_DIR` to the installation directory or `DSH_BIN` to the CLI executable. `npm test` uses disposable directories and loopback services; `node demo/start.mjs` starts a local Web demo. Chat, Responses and Messages use DSH by default. `transport: freehand` is reserved for credential-free loopback comparisons. See [MARKET.md](MARKET.md) for Git updates.

- Original adapter code and accompanying materials use the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) (`LicenseRef-MITNC-1.0`). This is source-available, not standard MIT or OSI-approved open source. See Section 2 for exclusions and independent-user terms. Earlier MIT grants [remain in effect](LICENSE-MIT-legacy).
- [Microsoft FreeHand 0.1.5](https://github.com/microsoft/FreeHand/tree/3a712af82a5a0f3f7097563b7dceae0489e2ed9e) in `vendor/` and the generated `src/bash.json` remain under Microsoft's MIT license. See the [upstream lock](upstream.lock.json), [license](vendor/LICENSE), [third-party notices](vendor/THIRD_PARTY_NOTICES.md) and [NOTICE](NOTICE). This is not an official Microsoft or DeepSeek release.
