import { delimiter, join } from 'node:path'

// Only the *already approved*, unconfined mode of dsh-bash-sandbox delegates to
// the local subprocess executor. Bind the login shell itself to the DSH managed
// range: MSYS exec in an intermediate `bash -c` can leave an unowned interpreter.
export function loginShell(ctx, spec, signal) {
  if (process.platform !== 'win32' || spec.sandboxPolicy?.mode !== 'danger-full-access') {
    throw Error('dsh-full-freehand: native login shell requires an explicit full-access grant')
  }
  const executable = join(spec.env.PATH.split(delimiter)[0], 'bash.exe')
  const deadline = AbortSignal.timeout(spec.timeoutMs)
  const lifetime = AbortSignal.any([signal, deadline])
  const proc = ctx.subprocess.spawn({
    argv: [executable, '-lc', `exec 2>&1\n${spec.command}`], cwd: spec.workdir, signal: lifetime,
    env: { NO_COLOR: '1', TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat', ...spec.env, ...spec.dshEnv },
    graceMs: 3000, stdio: { stdin: 'ignore', stdout: { maxBytes: spec.stdoutMaxBytes }, stderr: { maxBytes: 65536 } },
  })
  const collect = reader => {
    const { text, lossy } = reader.readFrom(0)
    return { text, truncated: lossy }
  }
  return {
    kill() { proc.terminate() },
    async result() {
      const result = await proc.done
      if (lifetime.aborted) await proc.waitForExit()
      return { ...result, stdout: collect(proc.collected.stdout), stderr: collect(proc.collected.stderr),
        aborted: signal.aborted, timedOut: deadline.aborted && lifetime.reason === deadline.reason, timeoutMs: spec.timeoutMs }
    },
  }
}
