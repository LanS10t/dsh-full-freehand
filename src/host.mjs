import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { Projection } from './projection.mjs'
import { checkpoint, historySeed } from './history.mjs'
import { adapterReply } from './adapter.mjs'
import { toolEngines } from './omp.mjs'
import { bashPreset, configuring, home, initializeSettings, openSettings, sessionRoot, sessions } from './settings.mjs'

export const name = 'dsh-full-freehand'
export const inject = ['agentPresets', 'agents', 'llm', 'tools', 'workingDirectory', 'fs', 'sandboxPolicy', 'sandbox', 'subprocess',
  'approval', 'attachments', 'userQuestions']
const driver = fileURLToPath(new URL('./driver.py', import.meta.url))
const protocols = new Map([['openai-completions', 'openai-chat'], ['openai-responses', 'openai-responses'],
  ['anthropic-messages', 'anthropic']])

function modelRoute(ctx, config, request, owner) {
  const { options, transport = 'auto' } = config
  if (!['auto', 'dsh', 'freehand'].includes(transport)) throw Error(`${name}: transport 须为 auto、dsh 或 freehand`)
  const rows = ctx.get('settings')?.describe({ redactSecrets: true }) ?? []
  const route = rows.find(d => d.ns === 'llm-pi-ai')?.value?.providers?.[request.provider]
  const model = route?.models?.find(m => m.id === request.model)
  const api = model?.api ?? route?.api
  const context_window = options.context_window ?? owner.info?.context?.contextWindow ?? model?.contextWindow
  // DSH provider/model overrides were resolved before the private Responses
  // projection. Never apply budgets for a different provider with the same id.
  const { model_overrides, ...compaction } = options.compaction
  const settings = { ...options, compaction, context_window, model: request.model, auth: 'none', api_key_env: null,
    ...(request.reasoningEffort && { reasoning_effort: request.reasoningEffort }) }
  if (transport === 'freehand') {
    const url = route?.baseURL && new URL(route.baseURL)
    if (!owner.bash || !url || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
        !protocols.has(api) || Object.keys(route.headers ?? {}).length || Object.keys(model?.headers ?? {}).length) {
      throw Error('FreeHand 直连仅用于原版 Bash 的无鉴权本机回环服务。已配置模型请用默认 DSH 适配器。')
    }
    return { settings: { ...settings, provider: protocols.get(api), api_base: url.href.replace(/\/$/, '') } }
  }
  const extra = options.request_extra ?? {}
  if (Array.isArray(extra) || typeof extra !== 'object' || Object.keys(extra).some(k => k !== 'temperature') ||
      ('temperature' in extra && !Number.isFinite(extra.temperature))) {
    throw Error(`${name}: DSH 适配器的 request_extra 仅支持数值 temperature，不能覆盖模型、提示、工具或历史。`)
  }
  // Only the DSH adapter may dereference authentication or construct the wire protocol.
  const scope = createHash('sha256').update(JSON.stringify([api, route?.baseURL])).digest('hex')
  return { native: true, scope, temperature: extra.temperature,
    settings: { ...settings, provider: 'openai-responses', api_base: '', max_output_tokens: options.max_output_tokens ?? request.maxTokens } }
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
  const { owner } = state
  if (!state.worker) {
    if (!inputs.length && !state.retry && !state.compact) throw Error(`${name}: 没有用户输入`)
    const { settings, native, scope, temperature } = modelRoute(ctx, config, request, owner)
    const id = createHash('sha256').update(request.sessionId).digest('hex')
    const root = sessionRoot(request.sessionId)
    const tools = request.tools ?? []
    if (owner.bash ? tools.length !== 1 || tools[0].name !== 'bash' : !tools.length || tools.some(t => !owner.catalog.entries.has(t.name))) {
      throw Error('FreeHand：宿主捕获的工具集与当前预设不一致或不可用，未发送请求。')
    }
    await mkdir(root, { recursive: true, mode: 0o700 })
    Object.assign(state, { home, root, settled: false, scope, temperature })
    const seed = await historySeed(state, request.messages, async message => (await userInputs(ctx, [message], signal))[0])
    const cwd = await ctx.workingDirectory.ensure(agent, signal)
    const view = new Projection(ctx, agent, signal, cwd, id)
    state.view = view
    signal.throwIfAborted()
    state.worker = startWorker(config.python || (process.platform === 'win32' ? 'python' : 'python3'), home, signal)
    state.worker.send({ root, cwd, visible: view.file, mode: config.mode || 'interactive', user: userInfo().username, httpOnly: httpOnly.has(agent),
      tools: owner.bash ? undefined : tools.map(({ name, description, parameters }) => ({ type: 'function', name, description, parameters })),
      config: { ...settings, workdir: cwd }, trusted: config.projectInstructions === true, inputs, seed, native,
      promptSuffix: config.promptSuffix, compact: state.compact, retry: state.retry && !inputs.length })
  } else {
    const result = request.messages.findLast(m => m.role === 'tool' && m.toolCallId === state.callId)
    if (!result) throw Error(`${name}: missing host tool result`)
    const text = result.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
    const images = result.content.some(b => b.type === 'image') ? (await userInputs(ctx, [result], signal))[0].images : undefined
    state.worker.send({ kind: owner.bash ? 'bash' : 'tool', text, images, stats: state.stats, queued: inputs })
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
      state.live = config.queue !== 'next-turn'
      forwardSteers(state)
    } else if (kind === 'consumed') {
      acceptSteers(state, packet.ids)
    } else if (kind === 'checkpoint') {
      await checkpoint(state, true)
      worker.send({ kind })
    } else if (kind === 'read' || kind === 'publish' || kind === 'image') {
      worker.send({ kind, ...await view.exchange(packet) })
    } else if (kind === 'usage') {
      // The first packet restores session totals; only account() sends subsequent ones.
      if (!state.baseline) state.baseline = packet.totals
      else usage = packet.totals
    } else if (kind === 'delta' || kind === 'assistant') {
      if (kind === 'assistant') committed += packet.text
      const text = kind === 'delta' ? packet.text : committed.startsWith(output) ? committed.slice(output.length) : ''
      if (!text) continue
      if (!output) yield { type: 'block-start', index, blockType: 'text' }
      output += text
      yield { type: 'text-delta', index, text }
    } else if (kind === 'bash' || kind === 'tool' || kind === 'end') {
      releaseSteers(state)
      if (kind === 'end') {
        await worker.stop()
        state.worker = undefined
        if (packet.status === 'error' || packet.status === 'context_full') {
          // Preserve successful work (e.g. a summary) on the failed attempt. Throw
          // rather than returning a retryable finish: FreeHand owns overflow recovery.
          if (usage) yield { type: 'usage', usage: deltaUsage(state.baseline, usage) }
          const hint = packet.status === 'context_full' ? '上下文超出模型窗口，请缩短输入或换用更大窗口的模型。' : ''
          throw Error(`${name}: ${hint}${packet.text}`)
        }
        state.settled = true
        if (packet.text && (!committed || !['replied', 'done'].includes(packet.status))) {
          committed += packet.text
          if (!output) yield { type: 'block-start', index, blockType: 'text' }
          output += packet.text
          yield { type: 'text-delta', index, text: packet.text }
        }
      } else {
        state.callId = packet.callId || randomUUID()
        call = { type: 'tool-call', id: state.callId, name: packet.name ?? 'bash', arguments: JSON.stringify(packet.args) }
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

export function apply(ctx, config) {
  const active = new Map()
  const tools = toolEngines(ctx)
  function release(agent) {
    const owner = sessions.get(agent)
    const state = owner?.turn
    if (!state) return
    owner.turn = undefined
    active.delete(agent.session.id)
    return state.worker?.stop()
  }
  function start(owner, signal) {
    const state = { owner, agent: owner.agent, signal, gitBashDir: config.gitBashDir, sent: new Map(), saved: owner.saved,
      shellProbe: owner.probes, restrictedOnly: config.windowsAccess === 'restricted' }
    owner.turn = state
    active.set(owner.agent.session.id, state)
    return state
  }
  async function mount(agent, signal = new AbortController().signal) {
    const preset = ctx.agentPresets.composedPreset(agent.ctx)
    const previous = sessions.get(agent)
    if (previous) {
      if (preset === (previous.bash ? bashPreset : name)) return
      sessions.delete(agent)
      if (previous.prefs.override && previous.initial) agent.model.select(previous.initial)
      await previous.tools?.dispose()
    }
    if (preset !== name && preset !== bashPreset) return
    const owner = await openSettings(ctx, config, agent, signal, preset === bashPreset)
    owner.saved = new Set()
    owner.probes = new Map()
    if (!owner.bash) owner.tools = tools(owner)
    owner.compact = async signal => {
      if (owner.turn) throw Error('当前会话正在运行，不能同时压缩。')
      await owner.sync(agent.model.current(), signal)
      const state = start(owner, signal)
      Object.assign(state, { compact: true, claimed: [] })
      try {
        let text = ''
        const request = { ...owner.selection, signal, sessionId: agent.session.id,
          tools: ctx.tools.getAll(agent), messages: agent.session.deriveMessages() }
        for await (const chunk of stream(ctx, owner.config, state, request)) {
          if (chunk.type === 'block-end') text += chunk.block.text
        }
        await checkpoint(state)
        return text
      } finally { await release(agent) }
    }
    await initializeSettings(owner, signal)
  }
  ctx.on('agent/created', ({ agent, signal }) => mount(agent, signal), { prepend: true })
  // A blank agent can be rebound without another creation event. ToolStep is
  // captured *before* pre-step, so latch a pending prompt behind DSH maintenance.
  // The creation announcement itself can still own a maintenance slot.
  function refresh(agent) {
    if (configuring.has(agent)) return
    const task = agent.whenIdle().then(() => {
      if (ctx.agents.get(agent.id) !== agent) return
      return agent.runMaintenance(async signal => {
        let preset
        do {
          preset = ctx.agentPresets.composedPreset(agent.ctx)
          await mount(agent, signal)
          const owner = sessions.get(agent)
          if (owner && !owner.error) await owner.sync(agent.model.current(), signal)
          signal.throwIfAborted()
        } while (preset !== ctx.agentPresets.composedPreset(agent.ctx))
      })
    }).finally(() => configuring.delete(agent))
    configuring.set(agent, task)
    task.catch(() => ctx.logger.warn('FreeHand：预设或模型初始化失败，请查看设置。'))
  }
  ctx.on('agent-preset/selected', (id, preset) => {
    const agent = ctx.agents.get(id)
    if (!agent || agent.status === 'running' || !sessions.has(agent) && preset !== name && preset !== bashPreset) return
    refresh(agent)
  })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'model/selection') return
    const agent = ctx.agents.get(session.id)
    const state = sessions.get(agent)
    if (state?.config && !state.busy && agent.status === 'idle') refresh(agent)
  })
  ctx.on('agent/pre-step', async (event, next) => {
    const { agent, signal, messages, modelSelection } = event
    const owner = sessions.get(agent)
    const preset = ctx.agentPresets.composedPreset(agent.ctx)
    const recorded = ctx.agentPresets.presetForSession(agent.session)
    if (!owner && ![name, bashPreset].includes(recorded) && ![name, bashPreset].includes(preset)) return next()
    if (!owner || preset !== (owner.bash ? bashPreset : name) || recorded && recorded !== preset) {
      throw Error('FreeHand：会话记录与当前预设不匹配，请用原预设恢复或新建会话。')
    }
    if (owner.busy) throw Error('FreeHand：设置或摘要操作尚未完成。')
    let state = owner.turn
    if (!state || state.signal !== signal) {
      await release(agent)
      await owner.sync(modelSelection, signal)
      const previous = agent.session.deriveMessages().findLast(m => m.role === 'assistant')?.source?.provider
        ?? agent.session.requestHeader()?.config?.provider
      if (previous && previous !== modelSelection.provider) ctx.logger.warn('FreeHand：继续旧会话将向新供应商发送历史，包含工具结果；如需隔离请新建会话。')
      state = start(owner, signal)
      state.route = modelSelection
    } else if (state.route.provider !== modelSelection.provider || state.route.model !== modelSelection.model ||
        state.route.reasoningEffort !== modelSelection.reasoningEffort) {
      throw Error('FreeHand：工具执行期间模型已切换，请确认操作结果后继续。')
    }
    state.retry = messages.some(message => message.source.kind === 'retry')
    // Preserve all host admission checks. Only admitted user text, not the host
    // runtime context, is projected into the private FreeHand conversation.
    const decision = await next()
    if (decision.kind === 'enter') {
      state.claimed = decision.messages.filter(m => m.source.kind === 'user')
      if (state.worker && owner.config.queue === 'next-turn' && state.claimed.length) {
        agent.inbox.splice('next-turn', 0, 0, state.claimed)
        state.claimed = []
        return { ...decision, messages: decision.messages.filter(m => m.source.kind !== 'user') }
      }
    }
    return decision
  }, { prepend: true })
  ctx.on('agent/request', async ({ agent }, next) => {
    const request = await next()
    const options = sessions.get(agent)?.config?.options
    if (!options) return request
    const { maxTokens, temperature, ...route } = request
    return { ...route, ...(agent.options.maxTokens && { maxTokens: agent.options.maxTokens }),
      ...(options.max_output_tokens && { maxTokens: options.max_output_tokens }),
      ...(options.request_extra?.temperature !== undefined && { temperature: options.request_extra.temperature }) }
  })
  ctx.on('agent/turn-stopping', async ({ agent }) => checkpoint(sessions.get(agent)?.turn))
  ctx.on('agent/inbox/inserted', ({ agent }) => {
    const owner = sessions.get(agent)
    if (owner?.config?.queue !== 'next-turn') forwardSteers(owner?.turn)
  })
  ctx.on('llm/stream', (request, next) => {
    const state = active.get(request.sessionId)
    if (request.purpose === 'compaction' && sessions.has(ctx.agents.get(request.sessionId))) {
      throw Error('FreeHand：请用 /fh-compact 压缩上下文，不混用 DSH 摘要。')
    }
    if (!state || request.purpose || request === state.dispatch || state.owner.children?.has(request)) return next()
    if (state.dispatch || request.signal !== state.signal) throw Error(`${name}: 会话请求与当前调用不匹配。`)
    return stream(ctx, state.owner.config, state, request)
  }, { prepend: true })
  ctx.on('agent/status', ({ agent, status }) => { if (status === 'idle') void release(agent) })
  ctx.on('agent/disposed', ({ agent }) => {
    void release(agent)
    void sessions.get(agent)?.tools?.dispose()
    sessions.delete(agent)
  })
  ctx.on('dispose', () => Promise.all([...active.values()].map(({ agent }) => release(agent))))
}
