import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { existsSync } from 'node:fs'
import schema from './bash.json' with { type: 'json' }
import { turns } from './host.mjs'
import { loginShell } from './windows.mjs'

export const name = 'dsh-full-freehand-tool'
export const inject = ['tools', 'shell', 'shellEnv', 'sandboxPolicy', 'workingDirectory', 'subprocess']

function windowsPath(configured) {
  const path = process.env.PATH || ''
  const candidates = configured ? [configured] : [
    join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'bin'),
    ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin')] : []),
    ...path.split(delimiter).filter(dir => /[\\/]Git[\\/](usr[\\/])?bin$/i.test(dir)),
  ]
  const bin = candidates.find(dir => isAbsolute(dir) && existsSync(join(dir, 'bash.exe')))
  if (!bin) throw Error('未找到 Git Bash。请安装 Git for Windows，或将 dsh-full-freehand 的 gitBashDir 设为包含 bash.exe 的绝对目录并重启 DSH。')
  // Git's bin/bash.exe is a launcher. Make the managed child the actual
  // interpreter rather than a launcher whose lifetime differs from its shell.
  const direct = join(bin, '..', 'usr', 'bin')
  const bashDir = existsSync(join(direct, 'bash.exe')) ? direct : bin
  return `${bashDir}${delimiter}${path}`
}

function truncate(text, limit, path) {
  if (limit <= 0 || text.length <= limit) return text
  const chars = Array.from(text)
  if (chars.length <= limit) return text
  const mid = Math.floor(limit / 2)
  const marker = `\n…[${chars.length - limit} chars truncated${path ? `; full output: ${path}` : ''}]…\n`
  return chars.slice(0, mid).join('') + marker + chars.slice(mid - limit).join('')
}

// Probe the real DSH restricted executor. Never use the model's command as a
// probe, and never retry an attempted command with broader permissions.
async function restrictedBashFailure(ctx, state, policy, cwd, env, signal) {
  const key = JSON.stringify([policy.mode, cwd, env.PATH])
  if (state.shellProbe.has(key)) return state.shellProbe.get(key)
  const probe = ctx.shell.resolve({ command: 'printf dsh-bash-ready', signal, workdir: cwd,
    timeoutMs: 8000, env, sandboxPolicy: policy })
  const result = await (await ctx.shell.execute(probe)).result()
  signal.throwIfAborted()
  if (result.exitCode === 0 && result.stdout.text === 'dsh-bash-ready') {
    state.shellProbe.set(key, false)
    return false
  }
  const detail = result.stderr.text + result.stdout.text
  let cause
  if (/couldn't create signal pipe, Win32 error 5\b/i.test(detail)) cause = '创建信号管道'
  if (/NtCreateDirectoryObject\(\\BaseNamedObjects\\msys-[^)]+\): 0xC0000022/i.test(detail)) cause = '创建 MSYS 命名对象'
  if (!cause || result.exitCode !== 0xc0000142) {
    throw Error(`DSH 受限 Bash 启动检查失败（退出码 ${result.exitCode}），未运行命令。请检查 Git for Windows 和宿主沙箱。`)
  }
  state.shellProbe.set(key, cause)
  return cause
}

export function apply(ctx) {
  ctx.inject(['commands'], child => {
    child.commands.register({
      definitionId: 'dsh-full-freehand/status', name: 'dsh-full-freehand',
      description: '查看 FreeHand 会话用量、上下文与权限说明（不调用模型）',
      async handler({ agent, rawInput }) {
        if (rawInput.trim()) return { kind: 'error', text: '请直接输入 /dsh-full-freehand，无需参数。' }
        const id = createHash('sha256').update(agent.session.id).digest('hex')
        const root = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-full-freehand', 'sessions', id)
        const policy = child.sandboxPolicy.resolve({ session: agent.session })
        let meter = '还没有完成的调用。可试试：统计当前目录各扩展名的文件数，不修改文件。'
        try {
          const m = JSON.parse(await readFile(join(root, '.state', 'meta.json'), 'utf8'))
          meter = `模型调用 ${m.model_calls} 次 · 上下文 ${m.last_context_tokens.toLocaleString()} tokens · 已执行 Bash ${m.bash_calls} 次`
        } catch (error) {
          if (error.code !== 'ENOENT') return { kind: 'error', text: '会话状态暂不可读，请稍后重试。' }
        }
        const mode = policy.mode === 'read-only' ? '只读模式不写入上下文副本。' : `上下文副本：.dsh-full-freehand/${id}/transcript.json`
        const tip = process.platform === 'win32' && policy.mode !== 'danger-full-access'
          ? '若 Windows 限制令牌阻止 Git Bash 启动，连只读命令也会逐条询问本次完整访问。' : ''
        return { kind: 'success', text: [meter, `权限：${policy.mode}。调用数不含 DSH 自动标题。`, tip,
          '续接或分叉会把历史和可能的工具结果发给当前模型。换供应商需隔离请新建。',
          '待审批可拒绝；运行中可停止，不撤回已发消息。', mode].filter(Boolean).join('\n\n') }
      },
    })
  })
  // Mark unsuccessful process exits without changing the original tool text.
  ctx.on('tools/execute', async (exec, next) => {
    const result = await next()
    const state = turns.get(exec.agent)
    if (result.isError || exec.name !== 'bash' || state?.callId !== exec.callId || !state.stats) return result
    const { exit_code, killed } = state.stats
    if (!killed && exit_code === 0) return result
    const message = killed ? 'Bash 命令超时' : `Bash 退出码：${exit_code ?? '未知'}`
    return { isError: true, error: { message }, content: result.content }
  })
  ctx.tools.register({
    ...schema, description: schema.description.replace('{account}', userInfo().username), host: 'bound',
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    presentCall: args => ({ card: 'terminal', title: args.command, description: args.description || '运行 Bash 命令' }),
    presentResult(_, result) {
      if (result.isError) return undefined
      const text = result.content[0]?.text ?? ''
      const status = /\[exit (-?\d+), [\d.]+s\]$/.exec(text)
      return status ? { card: 'terminal', output: text.slice(0, status.index).trimEnd(), exitCode: Number(status[1]) }
        : { card: 'terminal', output: text }
    },
    async execute(args, exec) {
      const state = turns.get(exec.agent)
      if (!state || state.callId !== exec.callId || exec.host || args.command !== state.call?.args.command) {
        throw Error('dsh-full-freehand: unbound or changed command')
      }
      const { timeout, limit, output } = state.call
      state.call = undefined
      const { signal, agent } = exec
      const cwd = await ctx.workingDirectory.ensure(agent, signal)
      const env = { FREEHAND_SESSION: state.view.dir }
      if (process.platform === 'win32') env.PATH = windowsPath(state.gitBashDir)
      let policy = ctx.sandboxPolicy.resolve({ session: agent.session })
      const cause = process.platform === 'win32' && policy.mode !== 'danger-full-access'
        ? await restrictedBashFailure(ctx, state, policy, cwd, env, signal) : undefined
      if (cause) {
        if (state.restrictedOnly) throw Error(`Windows 受限 Bash 无法${cause}，未执行命令。当前配置不申请完整访问。`)
        state.denied ??= new Set()
        if (state.denied.has(args.command)) throw Error('bash: 已拒绝本轮的相同命令，未重复请求授权。')
        const reason = `仅本次允许完整访问（danger-full-access）？Windows 已阻止受限 Git Bash ${cause}。允许后此命令将不受工作区沙箱限制；拒绝则不执行。\n目录：${cwd}\n命令：${args.command}`
        const outcome = await ctx.get('approval')?.request({ agent, toolName: 'bash', callId: exec.callId, signal, reason })
        signal.throwIfAborted()
        if (outcome !== 'allowed-once') {
          state.denied.add(args.command)
          throw Error(`bash: DSH approval ${outcome ?? 'unavailable'}；未执行命令，请勿重试已拒绝的操作。`)
        }
        policy = { ...policy, mode: 'danger-full-access' }
      }
      // DSH executes the complete argv under the effective policy, including cancellation.
      const direct = process.platform === 'win32' && policy.mode === 'danger-full-access'
      const quoted = args.command.replaceAll("'", "'\\''")
      const spec = ctx.shell.resolve({ command: direct ? args.command : `exec bash -lc '${quoted}' 2>&1`, workdir: cwd,
        timeoutMs: timeout * 1000, stdoutMaxBytes: 4000000, signal, sandboxPolicy: policy,
        env, dshEnv: ctx.shellEnv.collect(exec) })
      const start = performance.now()
      const job = direct ? loginShell(ctx, spec, signal) : await ctx.shell.execute(spec)
      // Keep the process handle bound to both scopes: the host may replace a
      // per-tool signal; the owning turn still has an independent stop action.
      const stop = () => job.kill()
      const lifetime = AbortSignal.any([signal, state.signal])
      if (lifetime.aborted) stop()
      else lifetime.addEventListener('abort', stop, { once: true })
      if (!lifetime.aborted) state.worker.send({ kind: 'started', timeout: spec.timeoutMs / 1000 })
      const result = await job.result().finally(() => lifetime.removeEventListener('abort', stop))
      lifetime.throwIfAborted()
      signal.throwIfAborted()
      if (result.aborted) throw Error('dsh-full-freehand: aborted')
      const duration = Number(((performance.now() - start) / 1000).toFixed(1))
      const text = result.stdout.text + result.stderr.text
      const logfile = join(state.view.dir, 'log', 'outputs', output)
      const saved = state.view.policy().mode !== 'read-only' && !result.stdout.truncated && !result.stderr.truncated
      if (saved) await state.view.write(logfile, `$ ${args.command}\n${text}`)
      const shown = truncate(text, limit, saved ? logfile : undefined)
      const tail = result.timedOut ? `[killed after ${result.timeoutMs / 1000}s timeout]` : `[exit ${result.exitCode}, ${duration.toFixed(1)}s]`
      state.stats = { exit_code: result.exitCode, duration_s: duration, killed: result.timedOut,
        chars: Array.from(text).length, output: saved ? logfile : null }
      return (shown.trim() ? shown.replace(/\n+$/, '') + '\n' : '') + tail
    },
  })
}
