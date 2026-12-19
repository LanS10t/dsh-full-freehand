import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { Projection } from './projection.mjs'
import { checkpoint, historySeed } from './history.mjs'
import { adapterReply } from './adapter.mjs'

export const name = 'dsh-full-freehand'
export const inject = ['agentPresets', 'agents', 'llm', 'credentials', 'workingDirectory', 'fs', 'sandboxPolicy']
const driver = fileURLToPath(new URL('./driver.py', import.meta.url))
const protocols = new Map([['openai-completions', 'openai-chat'], ['openai-responses', 'openai-responses'],
  ['anthropic-messages', 'anthropic']])

function modelRoute(ctx, config, request) {
  const settingsRows = ctx.get('settings')?.describe({ redactSecrets: true }) ?? []
  const providers = settingsRows.find(d => d.ns === 'llm-pi-ai')?.value?.providers
  const route = config.routes?.[request.provider] ?? providers?.[request.provider]
  const model = route?.models?.find(m => m.id === request.model)
  const provider = protocols.get(route?.api)
  const custom = Object.keys(route?.headers ?? {}).length || Object.keys(model?.headers ?? {}).length
  const transport = config.transport ?? 'auto'
  if (!['auto', 'dsh', 'freehand'].includes(transport)) throw Error(`${name}: transport 须为 auto、dsh 或 freehand`)
  if (transport === 'dsh' || (transport === 'auto' && (custom || !provider || !route?.baseURL))) {
    const extra = config.options?.request_extra ?? {}
    if (Object.keys(extra).some(k => k !== 'temperature') ||
        ('temperature' in extra && !Number.isFinite(extra.temperature))) {
      throw Error(`${name}: DSH 适配器的 request_extra 仅支持数值 temperature。其他专属字段请通过宿主配置，或在兼容 Chat 路由上使用微软传输。`)
    }
    // No provider credentials, URL or adapter-owned headers cross the Python boundary.
    const scope = createHash('sha256').update(JSON.stringify([route?.api, route?.baseURL])).digest('hex')
    return { native: true, scope, temperature: extra.temperature,
      settings: { ...model?.contextWindow && { context_window: model.contextWindow },
      ...config.options, provider: 'openai-responses', model: request.model, auth: 'none', api_key_env: null, api_base: '' } }
  }
  if (!provider || !route.baseURL || custom) throw Error(`${name}: 当前模型需要 DSH 适配器，请将 transport 改为 auto 或 dsh。`)
  const url = new URL(route.baseURL)
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash || !(url.protocol === 'https:' || local && url.protocol === 'http:')) {
    throw Error(`${name}: 模型地址需要 HTTPS 或本地回环地址，不允许 URL 凭据`)
  }
  if (config.options?.request_extra && Object.keys(config.options.request_extra).some(key => ['tools', 'tool_choice', 'messages', 'input', 'model'].includes(key))) {
    throw Error(`${name}: request_extra 不可覆盖模型、工具或历史`)
  }
  const settings = {
    ...model?.contextWindow && { context_window: model.contextWindow },
    ...config.options,
    ...request.reasoningEffort && { reasoning_effort: request.reasoningEffort },
    provider, model: request.model, api_base: url.href.replace(/\/$/, ''), auth: 'api_key', api_key_env: null,
  }
  return { settings, ref: route.apiKeyEnv }
}

async function userInputs(ctx, messages, signal) {
  const inputs = []
  for (const message of messages) {
    const text = [], images = []
    for (const block of message.content) {
      if (block.type === 'text') text.push(block.text)
      if (block.type === 'image') {
        const attachments = ctx.get('attachments')
        if (!attachments) throw Error(`${name}: 当前 profile 未提供附件存储，无法读取图片。`)
        const item = await attachments.readImage(block.attachment, signal)
        images.push({ type: 'input_image', detail: 'auto', image_url: `data:${block.attachment.mediaType};base64,${Buffer.from(item.data).toString('base64')}` })
      }
    }
    if (text.length || images.length) inputs.push({ text: text.join('\n'), images })
  }
  return inputs
}

function startWorker(python, root, signal) {
  const env = { FREEHAND_HOME: root }
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'SHELL', 'USERNAME', 'USER']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  const child = spawn(python, ['-I', '-B', '-u', '-X', 'utf8', driver], { env, cwd: root, windowsHide: true })
  const closed = new Promise(resolve => child.once('close', resolve))
  let failure
  child.once('error', error => {
    failure = error.code === 'ENOENT' ? Error(`${name}: 找不到 Python。安装 Python 3.10+，或将插件的 python 设为解释器绝对路径后重启 DSH。`) : error
  })
  child.stdin.on('error', error => { failure = error })
  child.stderr.resume() // Never echo raw provider diagnostics into a DSH log.
  const frames = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
  const send = data => child.stdin.write(JSON.stringify(data) + '\n')
  function stop() {
    if (child.stdin.writable) child.stdin.end('{"kind":"cancel"}\n')
    const timer = setTimeout(() => child.kill(), 3500)
    timer.unref()
    return closed.finally(() => { clearTimeout(timer); signal.removeEventListener('abort', stop) })
  }
  signal.addEventListener('abort', stop, { once: true })
  return { send, stop, async next() {
    const line = await frames.next()
    if (line.done) throw failure ?? Error(`${name}: Python 运行时提前结束（${await closed}）。请检查版本和依赖。`)
    return JSON.parse(line.value)
  } }
}

function deltaUsage(before, after) {
  const cached = after.cached_tokens - before.cached_tokens
  const written = after.cache_write_tokens - before.cache_write_tokens
  return { inputTokens: Math.max(0, after.input_tokens - before.input_tokens - cached - written),
    outputTokens: after.output_tokens - before.output_tokens, cacheReadTokens: cached, cacheWriteTokens: written,
    reasoningTokens: after.reasoning_tokens - before.reasoning_tokens }
}

const httpOnly = new WeakSet()

// Only an explicit next-step user message may steer. A follow-up belongs to the
// next turn, and an image must not be overtaken by later text (Agent.queue_message).
function forwardSteers(state) {
  if (!state?.live || !state.worker || state.signal.aborted) return
  for (const message of state.agent.inbox.nextStep) {
    if (message.source.kind !== 'user') continue
    if (message.content.some(b => b.type !== 'text')) break
    if (state.sent.has(message.id)) continue
    const text = message.content.map(b => b.text).join('\n')
    if (!text) break
    // DSH's queue RPC acknowledges any edit to a pending item. Reserve it
    // synchronously before handing text to the transport, never after the ACK.
    if (!state.agent.inbox.remove(message.id)) continue
    state.sent.set(message.id, message)
    state.worker.send({ kind: 'steer', id: message.id, text })
  }
}

function acceptSteers(state, ids) {
  const { agent, sent } = state
  for (const id of ids) {
    const original = sent.get(id)
    if (!original) throw Error(`${name}: 未知插话回执`)
    agent.session.append('user/message', original, { surfaceOp: 'append' })
    sent.delete(id)
  }
}

function releaseSteers(state) {
  state.live = false
  if (!state.sent.size) return
  // Rejected, failed or tool-ending chain: restore the unconsumed prefix
  // ahead of pending images. Explicit cancellation must not start a new turn.
  if (!state.signal.aborted) state.agent.inbox.splice('next-step', 0, 0, [...state.sent.values()])
  state.sent.clear()
}

async function* stream(ctx, config, state, request) {
  try {
    yield* driveStream(ctx, config, state, request)
  } finally {
    releaseSteers(state)
  }
}

async function* driveStream(ctx, config, state, request) {
  const { agent, signal } = state
  signal.throwIfAborted()
  const inputs = await userInputs(ctx, state.claimed, signal)
  if (!request.tools?.some(tool => tool.name === 'bash')) throw Error(`${name}: 宿主未挂载 bash 或策略不允许此工具`)
  if (!state.worker) {
    if (!inputs.length && !state.retry) throw Error(`${name}: 没有用户输入`)
    const { settings, ref, native, scope, temperature } = modelRoute(ctx, config, request)
    const id = createHash('sha256').update(request.sessionId).digest('hex')
    const home = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'), name)
    const root = join(home, 'sessions', id)
    await mkdir(root, { recursive: true, mode: 0o700 })
    Object.assign(state, { home, root, settled: false, scope, temperature })
    const seed = await historySeed(state, request.messages, async message => (await userInputs(ctx, [message], signal))[0])
    const cwd = await ctx.workingDirectory.ensure(agent, signal)
    const view = new Projection(ctx, agent, signal, cwd, id)
    state.view = view
    state.ref = ref
    signal.throwIfAborted()
    state.worker = startWorker(config.python || (process.platform === 'win32' ? 'python' : 'python3'), home, signal)
    state.worker.send({ root, cwd, visible: view.file, mode: config.mode || 'interactive', user: userInfo().username, httpOnly: httpOnly.has(agent),
      config: { ...settings, workdir: cwd }, trusted: config.projectInstructions === true, inputs, seed, native, retry: state.retry && !inputs.length })
  } else {
    const result = request.messages.findLast(m => m.role === 'tool' && m.toolCallId === state.callId)
    if (!result) throw Error(`${name}: missing host tool result`)
    const text = result.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
    state.worker.send({ kind: 'bash', text, stats: state.stats, queued: inputs })
    state.stats = undefined
  }
  const { worker, view } = state
  // DSH deltas are append-only previews; block-end is the canonical message.
  // Only FreeHand's journal commits an answer after transport retries/refusals.
  let output = '', committed = '', index = 0, usage, call
  while (true) {
    const packet = await worker.next()
    signal.throwIfAborted()
    const { kind } = packet
    if (kind === 'failure') {
      if (packet.name === 'ModuleNotFoundError' && packet.message.includes('anthropic')) {
        throw Error(`${name}: 当前模型使用 Messages 协议。请在插件的 Python 环境安装 requirements-anthropic.txt，或切换到 Responses / Chat 模型。`)
      }
      throw Error(`${name}: ${packet.name}: ${packet.message}`)
    }
    if (kind === 'adapter') {
      for await (const text of adapterReply(ctx, state, request, packet)) {
        if (!output) yield { type: 'block-start', index, blockType: 'text' }
        output += text
        yield { type: 'text-delta', index, text }
      }
    } else if (kind === 'fallback') {
      httpOnly.add(agent)
      releaseSteers(state)
    } else if (kind === 'steerable') {
      state.live = true
      forwardSteers(state)
    } else if (kind === 'consumed') {
      acceptSteers(state, packet.ids)
    } else if (kind === 'credential') {
      const value = state.ref ? (await ctx.credentials.resolve(state.ref))?.value : undefined
      if (state.ref && !value) throw Error(`${name}: 当前模型没有可用密钥。请在 DSH「设置 → 模型」配置后重试。`)
      worker.send({ kind, value })
    } else if (kind === 'checkpoint') {
      await checkpoint(state, true)
      worker.send({ kind })
    } else if (kind === 'read' || kind === 'publish' || kind === 'image') {
      worker.send({ kind, ...await view.exchange(packet) })
    } else if (kind === 'usage') {
      state.baseline ??= packet.totals
      usage = packet.totals
    } else if (kind === 'delta' || kind === 'assistant') {
      if (kind === 'assistant') committed += packet.text
      const text = kind === 'delta' ? packet.text : committed.startsWith(output) ? committed.slice(output.length) : ''
      if (!text) continue
      if (!output) yield { type: 'block-start', index, blockType: 'text' }
      output += text
      yield { type: 'text-delta', index, text }
    } else if (kind === 'bash' || kind === 'end') {
      releaseSteers(state)
      if (kind === 'end') {
        await worker.stop()
        state.worker = undefined
        if (packet.status === 'error') throw Error(`${name}: ${packet.text}`)
        state.settled = true
        if (packet.text && (!committed || !['replied', 'done'].includes(packet.status))) {
          committed += packet.text
          if (!output) yield { type: 'block-start', index, blockType: 'text' }
          output += packet.text
          yield { type: 'text-delta', index, text: packet.text }
        }
      } else {
        state.callId = packet.callId || randomUUID()
        call = { type: 'tool-call', id: state.callId, name: 'bash', arguments: JSON.stringify(packet.args) }
        state.call = packet
      }
      break
    } else throw Error(`${name}: unexpected runtime packet`)
  }
  if (output) yield { type: 'block-end', index: index++, block: { type: 'text', text: committed } }
  if (call) {
    yield { type: 'block-start', index, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments }
    yield { type: 'block-end', index, block: call }
  }
  if (usage) {
    yield { type: 'usage', usage: deltaUsage(state.baseline, usage) }
    state.baseline = usage
  }
  yield { type: 'finish', reason: { kind: call ? 'tool-calls' : 'stop' } }
}

// Only scoped registrations may execute a packet admitted by this turn's driver.
export const turns = new WeakMap()

export function apply(ctx, config) {
  const active = new Map()
  const saved = new WeakMap()
  const probes = new WeakMap()
  function release(agent) {
    const state = turns.get(agent)
    if (!state) return
    turns.delete(agent)
    active.delete(agent.session.id)
    return state.worker?.stop()
  }
  ctx.on('agent/pre-step', async (event, next) => {
    const { agent, signal, messages } = event
    if (ctx.agentPresets.composedPreset(agent.ctx) === name) {
      let state = turns.get(agent)
      if (!state || state.signal !== signal) {
        await release(agent)
        const previous = agent.session.deriveMessages().findLast(m => m.role === 'assistant')?.source?.provider
          ?? agent.session.requestHeader()?.config?.provider
        const selected = event.modelSelection
        if (previous && selected && previous !== selected.provider) {
          // rc.3's model-selection notice is model-visible. Use a host warning
          // instead of changing the prompt, inventing a message or asking twice.
          const destination = String(selected.provider).replace(/[\r\n\x1b]/g, '').slice(0, 120)
          ctx.logger.warn(`FreeHand：继续旧会话会向 ${destination} 发送历史，可能包含工具结果；如需隔离请新建会话。`)
        }
        if (!saved.has(agent)) saved.set(agent, new Set())
        if (!probes.has(agent)) probes.set(agent, new Map())
        state = { agent, signal, gitBashDir: config.gitBashDir, sent: new Map(), saved: saved.get(agent),
          shellProbe: probes.get(agent), restrictedOnly: config.windowsAccess === 'restricted' }
        turns.set(agent, state)
        active.set(agent.session.id, state)
      }
      state.claimed = messages.filter(message => message.source.kind === 'user')
      state.retry = messages.some(message => message.source.kind === 'retry')
    }
    return next()
  })
  ctx.on('agent/turn-stopping', async ({ agent }) => checkpoint(turns.get(agent)))
  ctx.on('agent/inbox/inserted', ({ agent }) => forwardSteers(turns.get(agent)))
  ctx.on('llm/stream', (request, next) => {
    const state = active.get(request.sessionId)
    if (!state || request.purpose || request === state.dispatch) return next()
    if (state.dispatch) throw Error(`${name}: 适配器嵌套请求与已发出的调用不匹配。`)
    if (request.signal !== state.signal) throw Error(`${name}: unexpected session stream`)
    return stream(ctx, config, state, request)
  })
  ctx.on('agent/status', ({ agent, status }) => { if (status === 'idle') void release(agent) })
  ctx.on('agent/disposed', ({ agent }) => { void release(agent) })
  ctx.on('dispose', () => Promise.all([...active.values()].map(({ agent }) => release(agent))))
}
