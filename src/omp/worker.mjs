import { questionUI } from './questions.mjs'
import { createInterface } from 'node:readline'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

// Only stdout frames with the per-process random prefix are protocol messages.
// Never use argv, inherited environment, or files for the provider credential.
const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
let next = Promise.withResolvers()
let controller = new AbortController()
const actions = new Map()
let busy = false
input.on('line', line => {
  const frame = JSON.parse(line)
  if (frame.type === 'turn') {
    if (busy) throw new Error('Concurrent OMP turn')
    busy = true
    controller = new AbortController()
    next.resolve(frame)
  } else if (frame.type === 'abort') controller.abort()
  else actions.get(frame.id)?.resolve(frame)
})
input.on('close', () => { controller.abort(); next.resolve(null) })
const request = await next.promise
if (!request) process.exit(0)
const send = frame => process.stdout.write(request.tag + JSON.stringify(frame) + '\n')
const scratch = join(tmpdir(), `freehand-omp-${randomUUID()}`)
const home = request.readOnly ? scratch : mkdtempSync(scratch)
Object.assign(process.env, {
  ...(!request.readOnly && { TEMP: home, TMP: home, TMPDIR: home }),
  HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
  PI_CODING_AGENT_DIR: join(home, 'agent'), XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
})
const version = Bun.version.split('.').map(Number)
if (version[0] < 1 || (version[0] === 1 && (version[1] < 4 || (version[1] === 4 && version[2] < 4)))) {
  send({ type: 'failure', error: 'ODSH_BUN：请更新到 Bun ≥1.4.4。' })
  input.close()
  throw new Error('Bun version')
}
try { process.chdir(request.cwd) } catch {
  send({ type: 'failure', error: 'ODSH_WORKSPACE：沙箱不可访问工作区。请检查工作区及父目录的私有 ACL（如 mkdir 0700），改用普通继承权限的工作目录；勿升权。' })
  input.close()
  throw new Error('Workspace not accessible')
}

// Pin direct, mounted command and programmatic eval dispatch separately.
// Private tool arguments stay on this side of the channel.
let installed = false, mounted = false, bridged = false, revival = false
Bun.plugin({
  name: 'ohmydsh-tool-boundary',
  setup(builder) {
    // Some pnpm installs omit the zero-byte 19.8.2 dashboard archive. Match
    // the published empty text asset exactly, without touching node_modules.
    builder.onResolve({ filter: /^\.\/embedded-client\.generated\.txt$/ }, ({ importer, path }) => {
      if (!/[\\/]omp-stats[\\/]src[\\/]server\.ts$/.test(importer)) return
      if (!existsSync(join(dirname(importer), path))) return { path, namespace: 'omp-empty-archive' }
    })
    builder.onLoad({ filter: /.*/, namespace: 'omp-empty-archive' }, () => ({ exports: { default: '' }, loader: 'object' }))
    // The CLI cold reviver otherwise enables project discovery on a child
    // independently of its owning root. Constrain the rehydration as well.
    builder.onLoad({ filter: /[\\/]pi-coding-agent[\\/]src[\\/]task[\\/]persisted-revive\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text()
      const digest = new Bun.CryptoHasher('sha256').update(source.replaceAll('\r\n', '\n')).digest('hex')
      const anchor = 'enableLsp: restrictToolNames ? false : spec.enableLsp,'
      const mcp = 'enableMCP: !mcpManager && mcpServers === undefined,'
      if (digest !== 'bd7a506b289a6ee2b8e54ee891e5c4d7b08fc2283ff1e3a3eb385703530fa006' || source.split(anchor).length !== 2 || source.split(mcp).length !== 2) {
        throw new Error('Unverified OMP child revival')
      }
      revival = true
      const trusted = request.trusted === true
      return { loader: 'ts', contents: source
        .replace(anchor, trusted ? anchor : `${anchor} disableExtensionDiscovery: true, preloadedCustomToolPaths: [],`)
        .replace(mcp, trusted && request.sdk?.enableMCP !== false ? mcp : 'enableMCP: false,') }
    })
    builder.onLoad({ filter: /[\\/]pi-coding-agent[\\/]src[\\/]eval[\\/]js[\\/]tool-bridge\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text()
      const digest = new Bun.CryptoHasher('sha256').update(source.replaceAll('\r\n', '\n')).digest('hex')
      const anchor = 'return await tool.execute('
      if (digest !== 'c2be97fbbf721e38806b900c4b327e9e872ed034dce6e4346bb621f81b187dc2' || source.split(anchor).length !== 2) {
        throw new Error('Unverified OMP eval bridge')
      }
      bridged = true
      return { loader: 'ts', contents: source.replace(anchor,
        'return await globalThis.__ohmydshDispatch(name, validatedArgs, tool, name)(') }
    })
    builder.onLoad({ filter: /[\\/]pi-coding-agent[\\/]src[\\/]tools[\\/]tool-commands\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text()
      const digest = new Bun.CryptoHasher('sha256').update(source.replaceAll('\r\n', '\n')).digest('hex')
      const anchor = 'const result = await executable.execute('
      if (digest !== 'a52d2c849073f750193b6468c2e21ce82f7ad1c603cf9340aad23c2618237383' || source.split(anchor).length !== 2) {
        throw new Error('Unverified OMP command transport')
      }
      mounted = true
      return { loader: 'ts', contents: source.replace(anchor,
        'const result = await globalThis.__ohmydshDispatch(canonical.name, validated, executable, name)(') }
    })
    builder.onLoad({ filter: /[\\/]pi-agent-core[\\/]src[\\/]agent-loop\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text()
      const digest = new Bun.CryptoHasher('sha256').update(source.replaceAll('\r\n', '\n')).digest('hex')
      if (digest !== '4a435b876766a14c00e0e3193780cc1dd4422650646bb70961eef3e49b8af1ce') {
        throw new Error('Unverified OMP agent loop; expected version 19.8.2')
      }
      const anchor = 'rawResult = await tool.execute('
      if (source.split(anchor).length !== 2) throw new Error('Unsupported OMP dispatch source')
      installed = true
      return {
        loader: 'ts',
        contents: source.replace(anchor,
          'rawResult = await globalThis.__ohmydshDispatch(tool.name, observableArgs, tool, toolCall.name)('),
      }
    })
  },
})
globalThis.__ohmydshDispatch = (tool, args, instance, wire) => async (...params) => {
  if (!busy) throw new Error('No active DSH turn')
  const id = randomUUID()
  const wait = async frame => {
    controller.signal.throwIfAborted()
    const response = Promise.withResolvers()
    actions.set(id, response)
    const abort = () => response.reject(controller.signal.reason)
    controller.signal.addEventListener('abort', abort, { once: true })
    try {
      send({ ...frame, id })
      const decision = await response.promise
      if (decision.type !== (frame.type === 'call' ? 'run' : 'commit')) {
        throw new Error(decision.error || 'DSH rejected tool execution')
      }
      return decision
    } finally {
      controller.signal.removeEventListener('abort', abort)
      actions.delete(id)
    }
  }
  await wait({ type: 'call', tool, wire, input: args })
  let result, failure
  try {
    params[2]?.throwIfAborted()
    result = await instance.execute(...params)
  } catch (error) { failure = error }
  if (request.readOnly && tool === 'read' && typeof args.path === 'string' && !failure) {
    const id = /^agent:\/\/([\w.-]+)(?:[/?#]|$)/i.exec(args.path)?.[1]
    if (id && request.snapshot?.outputs?.some(([file]) => file === `${id}.md`)) {
      result = { content: [{ type: 'text', text: 'ODSH_UNLOADED：此子任务有已发布的结果，当前只读模式未载入文件。这不是正在运行或仍需等待的标志。可查 history:// 了解记录；不要重跑旧任务。' }], isError: true }
    }
  }
  const blocks = Array.isArray(result?.content) ? result.content : []
  const text = failure ? String(failure.message ?? failure) : blocks.map(b => b.type === 'text' ? b.text : `[${b.type}]`).join('\n')
  const ok = !!result && !result.isError && result.details?.success !== false
  const denied = !ok && (['EPERM', 'EACCES', 'EROFS'].includes(failure?.code) || /\b(EPERM|EACCES|EROFS)\b/.test(text))
  const decision = await wait({ type: 'settled', ok, text, bytes: Buffer.byteLength(text), denied })
  for (const context of decision.contexts ?? []) params[4]?.addAdditionalContext?.(context)
  if (decision.replacement) return { content: decision.replacement }
  if (failure) throw failure
  return result
}

let runtime
try {
  const { openRuntime } = await import('./runtime.mjs')
  if (!installed || !mounted || !bridged || !revival) throw new Error('OMP dispatch interception unavailable')
  runtime = await openRuntime(request, send, controller.signal, request.interactive ? questionUI(send, actions) : undefined, actions)
  let turn = request
  while (turn) {
    await runtime.turn(turn.operation, controller.signal)
    if (!request.resident || controller.signal.aborted) break
    next = Promise.withResolvers()
    busy = false
    send({ type: 'idle' })
    turn = await next.promise
  }
} catch (error) {
  const message = String(error.message ?? error)
  send({ type: 'failure', error: message.slice(0, 1024) })
} finally {
  await runtime?.dispose()
  if (!request.readOnly) {
    try { rmSync(home, { recursive: true, force: true, maxRetries: 3 }) }
    catch (error) {
      // The SDK logger may retain an open handle until exit on Windows. The
      // DSH sandbox owns and removes its private temporary root at teardown.
      if (!['EPERM', 'EBUSY'].includes(error.code)) throw error
    }
  }
  process.stdout.write(request.tag + '{"type":"done"}\n', () => process.exit(0))
}
