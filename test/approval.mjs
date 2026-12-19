// Only loaded inside the independent test preset. Exercise the real DSH approval service.
export const name = 'independent-read-policy'
export const inject = ['tools', 'approval']
export function apply(ctx) {
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'read' || exec.callId !== 'read1') return next()
    const { agent, signal, callId } = exec
    const decision = await ctx.approval.request({ agent, signal, callId, toolName: 'read', reason: 'Read blocked.txt?' })
    if (decision !== 'allowed-once') throw Error('independent preset rejected the read')
    return next()
  })
}
