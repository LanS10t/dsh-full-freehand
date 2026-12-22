// Exercise the real command registry used by Desktop. sdk-preset/session/query
// only dispatches a hardcoded subset of built-in commands in DSH rc.4.
import { writeFile } from 'node:fs/promises'
export const name = 'freehand-test-control'
export const inject = ['agents', 'commands', 'tools']
export function apply(ctx, config) {
  ctx.on('agent/created', async ({ agent, signal }) => {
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
