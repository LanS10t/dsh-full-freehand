// Exercise the real command registry used by Desktop. sdk-preset/session/query
// only dispatches a hardcoded subset of built-in commands in DSH rc.4.
import { writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
export const name = 'freehand-test-control'
export const inject = ['agents', 'commands', 'tools', 'agentPresets']
export function apply(ctx, config) {
  ctx.on('agent/created', async ({ agent, signal }) => {
    if (config.history) {
      const { session } = agent
      const usage = ctx.get('sessionProjections').getProjections(session, ['tokenUsage']).values.tokenUsage
      return writeFile(config.file, JSON.stringify({ usage, messages: session.deriveMessages(),
        ends: session.ownEvents().filter(e => e.type === 'turn/end').map(e => e.data.reason.kind) }))
    }
    if (config.rebind) {
      if (agent.id !== 'roster') return
      // Use published, live blank agents. select() recomposes them in place;
      // no second agent/created, model retry or delay before the first input.
      const run = async (sessionId, initial, target) => {
        const handle = await ctx.agents.create({ sessionId, agentOptions: agent.options,
          meta: { cwd: agent.session.header.cwd, agentPreset: initial },
          setup: async scope => { await ctx.agentPresets.mount(scope, initial) } })
        try {
          if (target) await ctx.agentPresets.select(handle.agent, target)
          handle.agent.followup({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: sessionId }] })
          await handle.agent.whenIdle()
          const end = handle.agent.session.ownEvents().findLast(e => e.type === 'turn/end')
          if (end?.data.reason.kind !== 'completed') throw Error(`${sessionId}: ${JSON.stringify(end?.data.reason)}`)
        } finally { await handle.dispose() }
      }
      await Promise.all([run('blank-rebound', 'standard', config.rebind), run('concurrent-standard', 'standard'),
        run('back-to-standard', config.rebind, 'standard')])
      return
    }
    if (config.select) await ctx.agentPresets.select(agent, config.select)
    const results = []
    for (const line of config.commands ?? []) {
      const response = await ctx.commands.execute(agent, line, [], signal || new AbortController().signal)
      results.push(response?.result ?? { kind: 'missing', text: line })
    }
    if (config.deny) agent.ctx.tools.restrict({ deny: config.deny })
    await writeFile(config.file, JSON.stringify({ results, status: agent.status, model: agent.model.current(), tools: ctx.tools.getAll(agent).map(t => t.name) }))
  })
}
