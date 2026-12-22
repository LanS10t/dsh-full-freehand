// Test-only DSH plugin. The SDK prompt method is followup-only; exercise the same
// Agent.steer/Inbox API used by the Web controller without impersonating a user RPC.
import { randomUUID } from 'node:crypto'
export const name = 'freehand-test-interaction'
export const inject = ['agents']
export function apply(ctx, config) {
  const message = text => ({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  let liveId
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (!liveId || frame.chunk?.text !== 'before') return
    const removed = agent.inbox.remove(liveId)
    const replaced = agent.inbox.replace(liveId, message('stale edit'))
    liveId = undefined
    agent.followup(message(`withdraw=${removed},edit=${replaced}`))
  })
  let retry = config.retry
  ctx.on('agent/status', ({ agent, status }) => {
    if (!retry || status !== 'idle' || agent.session.id !== 'retry-empty') return
    retry = false
    agent.followup({ id: randomUUID(), role: 'user', content: [], source: { kind: 'retry', rpcId: randomUUID() } })
  })
  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    if (!config.branch || turn !== 2 || agent.session.id !== (config.parent || 'parent')) return
    const events = await agent.session.readEvents()
    const boundary = events.find(event => event.type === (config.cut || 'turn/end')).seq
    for (const id of config.children || ['fork', 'rewind']) {
      const child = await agent.session.readonlyView().fork(id, {
        at: boundary, meta: { agentPreset: 'dsh-full-freehand-bash',
          ...(id === 'rewind' ? { origin: 'rewind', parentSession: agent.session.id } : {}) },
      })
      await child.close()
    }
  })
  ctx.on('agent/pre-step', async ({ agent, turn, step }, next) => {
    if (step !== 1 || turn !== 1) return next()
    if (config.queue) agent.followup(message(config.queue))
    if (config.steer) {
      const steer = message(config.steer)
      if (config.withdraw) {
        const earlier = message('withdraw before transport')
        agent.steer(earlier)
        if (!agent.inbox.remove(earlier.id)) throw Error('pending steer must be removable')
        liveId = steer.id
      }
      agent.steer(steer)
    }
    return next()
  })
}
