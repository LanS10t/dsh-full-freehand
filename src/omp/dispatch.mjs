import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

// The selected DSH root still decides visibility (including inherited masks).
// Only the current Agent's execution host substitutes a one-use capability for
// a visible definition. Never invoke a native body as a permission probe.
function bindHost(agent, entries) {
  let root
  const project = (tool, scope) => scope === agent && tool ? entries.get(tool.name)?.definition ?? tool : tool
  return agent.ctx.tools.setHosts({
    include(source) { root = source; return () => { root = undefined } },
    get(name, scope) { return project(root.get(name, scope), scope) },
    getAll(scope) { return root.getAll(scope).map(tool => project(tool, scope)) },
  })
}

function declaration(name, pending) {
  return {
    name, description: `Oh My Pi · ${name}（仅本次已准备的调用）`,
    parameters: { type: 'object', properties: {}, additionalProperties: true },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const entry = pending.get(exec.callId)
      if (!entry || name !== entry.name || exec.agent !== entry.agent || !isDeepStrictEqual(args, entry.args)) {
        throw new Error('Oh-My-DSH: unmatched invocation')
      }
      pending.delete(exec.callId)
      exec.signal.throwIfAborted()
      return entry.invoke(exec)
    },
  }
}

// A command transport and the command it runs are independent policy subjects.
// Tool wire aliases and the host's platform shell cannot grant one another.
function subjects(frame) {
  const aliases = { bash: process.platform === 'win32' ? 'pwsh' : 'bash', todo: 'todo_write' }
  const peer = frame.tool === 'write' && /^agent:\/\//i.test(frame.input?.path ?? '')
  return [...new Set([frame.tool, frame.wire, peer && 'task', Object.hasOwn(aliases, frame.tool) && aliases[frame.tool]].filter(Boolean))]
}

export function registerDispatcher(ctx, scopeOf) {
  const hosts = new WeakMap()
  const pending = new Map()
  // A policy peer is scoped to this agent and cannot leak into another preset.
  function acquire(agent, name) {
    if (!/^[a-zA-Z_][\w.-]*$/.test(name) || name === 'ohmydsh_execute') throw new Error('Invalid OMP tool name')
    let host = hosts.get(agent)
    if (!host) {
      const entries = new Map()
      host = { entries, remove: bindHost(agent, entries) }
      hosts.set(agent, host)
    }
    let unpublish
    try {
      let entry = host.entries.get(name)
      if (!entry) {
        const definition = declaration(name, pending)
        // Plugin-only names must be inherited too; an Agent-local registration
        // would be exempt from the scope's restrict({deny}) and allow-list.
        const scope = scopeOf(agent)
        if (!scope.catalog.entries.has(name)) {
          scope.pending.set(name, definition)
          unpublish = () => scope.pending.delete(name)
        }
        if (!ctx.tools.get(name, agent)) throw new Error(`DSH denied masked tool: ${name}`)
        entry = { definition, count: 0, unpublish }
        host.entries.set(name, entry)
      }
      entry.count++
      return () => {
        if (--entry.count === 0) {
          host.entries.delete(name)
          entry.unpublish?.()
        }
        if (!host.entries.size) { hosts.delete(agent); host.remove() }
      }
    } catch (err) {
      unpublish?.()
      if (!host.entries.size) { hosts.delete(agent); host.remove() }
      throw err
    }
  }
  return async (agent, signal, policy, frame, run, journal) => {
    const names = subjects(frame)
    const args = { ...frame.input }
    if (typeof args.path === 'string') args.file_path = args.path
    const audit = (stage, data) => journal.audit({ stage, tool: frame.tool, ...data })
    function check() {
      signal.throwIfAborted()
      if (!isDeepStrictEqual(ctx.sandboxPolicy.resolve({ session: agent.session }), policy)) throw new Error('DSH sandbox policy changed')
      for (const name of names) {
        if (ctx.tools.get(name, agent) !== hosts.get(agent)?.entries.get(name)?.definition) throw new Error('DSH tool policy changed')
      }
    }
    async function dispatch(index, parentSignal) {
      const name = names[index], id = randomUUID()
      audit('request', { name, callId: id, invocation: frame.id })
      let release, value, accepted = false
      try {
        release = acquire(agent, name)
        pending.set(id, { name, agent, args, async invoke(exec) {
          const active = AbortSignal.any([exec.signal, parentSignal])
          if (index + 1 < names.length) value = await dispatch(index + 1, active)
          else {
            check()
            if (journal.approvalTools.some(item => item === '*' || names.includes(item))) {
              const outcome = await ctx.approval.request({
                agent, toolName: frame.tool, callId: id, signal: active,
                reason: `Oh My Pi: ${frame.tool} ${JSON.stringify(args)}`,
              })
              if (outcome !== 'allowed-once') throw new Error(`DSH approval: ${outcome}`)
            }
            active.throwIfAborted()
            check()
            value = await run(active)
          }
          if (!value.ok) throw new Error(value.text || 'OMP tool error')
          return { text: value.text }
        } })
        const batch = await ctx.tools.execute({
          agent, signal: parentSignal, calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
        })
        const result = batch.results[0]?.result
        const content = result?.content
        const text = content?.filter(block => block.type === 'text').map(block => block.text).join('\n')
        if (pending.has(id) || !value || !result || result.isError) {
          // Preserve OMP's own error formatting only when DSH did not replace it.
          if (value && !value.ok && result?.isError && (text === value.text || text === `Error: ${value.text}`)) return value
          throw new Error(text || 'DSH denied tool dispatch')
        }
        if (!value.ok || !content || content.some(block => block.type !== 'text')) throw new Error('Unsupported DSH tool result')
        accepted = true
        const contexts = (result.additionalContexts ?? []).flatMap(message => message.content)
        if (contexts.some(block => block.type !== 'text')) throw new Error('Unsupported DSH tool context')
        return { ...value, text, replacement: text === value.text ? value.replacement : content,
          contexts: [...value.contexts ?? [], ...contexts.map(block => block.text)] }
      } finally {
        pending.delete(id)
        release?.()
        audit(accepted ? 'accepted' : value && !value.ok ? 'error' : 'denied', { name, callId: id, invocation: frame.id })
      }
    }
    return dispatch(0, signal)
  }
}
