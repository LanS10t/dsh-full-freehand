import { createHash, randomUUID } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

// Adapter-private replay state never enters the workspace transcript. Reuse it
// only for the exact route, prompt, tools, prefix and unedited assistant group.
function replayFile(state, prefix, group) {
  const key = prefix.copy().update(JSON.stringify(group)).digest('hex')
  return join(state.root, '.state', 'adapter', `${key}.json`)
}

async function content(ctx, parts) {
  if (typeof parts === 'string') return [{ type: 'text', text: parts }]
  const blocks = []
  for (const p of parts ?? []) {
    if (typeof p.text === 'string') blocks.push({ type: 'text', text: p.text })
    else if (p.type === 'input_image') {
      const data = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/.exec(p.image_url)
      const store = ctx.get('attachments')
      if (!data || !store) throw Error('DSH 适配器只能接收本地已准入的图像，不能下载外部图片。')
      const attachment = await store.saveImage({ mediaType: data[1], data: Buffer.from(data[2], 'base64') })
      blocks.push({ type: 'image', attachment })
    } else throw Error(`DSH 无法投影内容块：${p.type}`)
  }
  return blocks
}

async function project(ctx, state, request, items, prefix) {
  const messages = []
  for (let i = 0; i < items.length; i++) {
    const start = i
    const item = items[i]
    const id = item.id || randomUUID()
    if (item.type === 'function_call_output') {
      messages.push({ id, role: 'tool', toolCallId: item.call_id, source: { kind: 'tool', callId: item.call_id },
        content: await content(ctx, item.output) })
    } else if (item.role === 'assistant' || item.type === 'function_call') {
      const group = [item]
      while (items[i + 1]?.type === 'function_call') group.push(items[++i])
      const blocks = []
      for (const part of group) {
        if (part.type === 'function_call') blocks.push({ type: 'tool-call', id: part.call_id, name: part.name, arguments: part.arguments })
        else blocks.push(...await content(ctx, part.content))
      }
      const source = { kind: 'model', provider: request.provider, model: request.model }
      try {
        const saved = JSON.parse(await readFile(replayFile(state, prefix, group), 'utf8'))
        if (saved.replayState) source.replayState = saved.replayState
        for (const { index, block } of saved.reasoning) blocks.splice(index, 0, block)
      } catch (err) { if (err.code !== 'ENOENT') throw err }
      messages.push({ id, role: 'assistant', content: blocks, source })
    } else if (item.role === 'user' || item.role === 'developer') {
      // DSH developer blocks are tool deltas, not arbitrary text. Use the same
      // user-role note projection as FreeHand's Chat transport.
      messages.push({ role: 'user', content: await content(ctx, item.content) })
    } else if (item.type !== 'reasoning') throw Error(`DSH 无法投影历史项：${item.type}`)
    for (let j = start; j <= i; j++) prefix.update(JSON.stringify(items[j])).update('\n')
  }
  return messages
}

function usageOf(u) {
  const cached = u.cacheReadTokens || 0, written = u.cacheWriteTokens || 0
  return { input_tokens: (u.inputTokens || 0) + cached + written, output_tokens: u.outputTokens || 0,
    input_tokens_details: { cached_tokens: cached, cache_write_tokens: written },
    output_tokens_details: { reasoning_tokens: u.reasoningTokens || 0 } }
}

// OMP subagents and model-backed tools may only use the owning session's
// resolved DSH route. Never forward SDK provider settings or credentials.
export async function childReply(ctx, owner, frame, signal) {
  const { context } = frame
  const messages = []
  for (const item of context.messages) {
    const parts = typeof item.content === 'string' ? [{ type: 'text', text: item.content }] : item.content
    const blocks = []
    for (const part of parts) {
      if (part.type === 'text') blocks.push({ type: 'text', text: part.text })
      else if (part.type === 'toolCall') blocks.push({ type: 'tool-call', id: part.id, name: part.name, arguments: JSON.stringify(part.arguments) })
      else if (part.type === 'image') blocks.push({ type: 'image', attachment: await ctx.attachments.saveImage({ mediaType: part.mimeType, data: Buffer.from(part.data, 'base64') }) })
      else if (part.type !== 'thinking') throw Error('FreeHand：子任务内容类型不受支持。')
    }
    if (item.role === 'toolResult') messages.push({ id: randomUUID(), role: 'tool', toolCallId: item.toolCallId,
      source: { kind: 'tool', callId: item.toolCallId }, content: blocks })
    else if (item.role === 'assistant') messages.push({ id: randomUUID(), role: 'assistant', content: blocks,
      source: { kind: 'model', provider: owner.selection.provider, model: owner.selection.model } })
    else if (item.role === 'user') messages.push({ role: 'user', content: blocks })
    else throw Error('FreeHand：子任务消息角色不受支持。')
  }
  const request = { ...owner.selection, messages, signal, sessionId: owner.agent.id,
    system: Array.isArray(context.systemPrompt) ? context.systemPrompt.join('\n') : context.systemPrompt,
    tools: context.tools?.map(({ name, description, parameters }) => ({ name, description, parameters })),
    ...(frame.limit && { maxTokens: frame.limit }) }
  owner.children ??= new WeakSet()
  owner.children.add(request)
  const result = { content: [] }
  try {
    for await (const chunk of ctx.llm.stream(request)) {
      if (chunk.type === 'block-end') {
        const block = chunk.block
        if (block.type === 'text') result.content.push({ type: 'text', text: block.text })
        else if (block.type === 'tool-call') result.content.push({ type: 'toolCall', id: block.id, name: block.name, arguments: JSON.parse(block.arguments) })
      } else if (chunk.type === 'usage') {
        const u = chunk.usage
        result.usage = { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadTokens ?? 0,
          cacheWrite: u.cacheWriteTokens ?? 0, totalTokens: u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0) }
      } else if (chunk.type === 'finish') {
        if (chunk.reason.failure) throw Error('DSH 子任务模型请求失败。')
        result.stopReason = ({ 'tool-calls': 'toolUse', 'max-tokens': 'length', stop: 'stop' })[chunk.reason.kind]
      }
    }
    if (!result.stopReason) throw Error('DSH 子任务模型未正常结束。')
    return result
  } finally { owner.children.delete(request) }
}

// Re-enter the public LLM seam with an explicit FreeHand projection, never the
// frozen loop request (which contains unrelated persona and runtime context).
export async function* adapterReply(ctx, state, request, packet) {
  const prefix = createHash('sha256').update(JSON.stringify([state.scope, request.provider, request.model,
    request.reasoningEffort, packet.prompt, packet.tools]))
  const messages = await project(ctx, state, request, packet.items, prefix)
  const options = { provider: request.provider, model: request.model, signal: state.signal,
    sessionId: request.sessionId, system: packet.prompt, messages,
    ...(request.reasoningEffort && { reasoningEffort: request.reasoningEffort }),
    ...(state.temperature !== undefined && { temperature: state.temperature }),
    ...(packet.limit && { maxTokens: packet.limit }),
    ...(packet.tools.length && { tools: packet.tools.map(({ name, description, parameters }) => ({ name, description, parameters })) }) }
  const output = [], reasoning = []
  let finish, usage = {}, replayState, position = 0
  state.dispatch = options
  try {
    for await (const chunk of ctx.llm.stream(options)) {
      state.signal.throwIfAborted()
      if (chunk.type === 'text-delta' && !packet.summary) yield chunk.text
      if (chunk.type === 'usage') usage = usageOf(chunk.usage)
      if (chunk.type === 'finish') {
        finish = chunk.reason
        replayState = chunk.replayState
      }
      if (chunk.type !== 'block-end') continue
      const b = chunk.block
      if (b.type === 'text') {
        if (output.at(-1)?.role !== 'assistant') output.push({ type: 'message', role: 'assistant', id: randomUUID(), content: [] })
        output.at(-1).content.push({ type: 'output_text', text: b.text })
      } else if (b.type === 'tool-call') {
        output.push({ type: 'function_call', id: randomUUID(), call_id: b.id, name: b.name, arguments: b.arguments })
      } else if (b.type === 'reasoning') reasoning.push({ index: position, block: b })
      else throw Error(`DSH 不支持的模型输出：${b.type}`)
      position++
    }
  } finally { state.dispatch = undefined }
  if (!finish) throw Error('DSH 模型流缺少终止标记。')
  if (finish.failure) {
    const { code, message, status } = finish.failure
    state.worker.send({ kind: 'adapter', failure: { code, message, status } })
    return
  }
  if (!packet.summary && output.length && (replayState || reasoning.length)) {
    await mkdir(join(state.root, '.state', 'adapter'), { recursive: true, mode: 0o700 })
    await writeFile(replayFile(state, prefix, output), JSON.stringify({ replayState, reasoning }), { mode: 0o600 })
  }
  const status = finish.kind === 'max-tokens' ? 'incomplete' : 'completed'
  state.worker.send({ kind: 'adapter', response: { status, model: request.model, usage, output,
    ...(status === 'incomplete' && { incomplete_details: { reason: 'max_output_tokens' } }) } })
}
