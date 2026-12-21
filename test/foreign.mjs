// Global contributions: visible to the standard preset, not FreeHand's model.
export const name = 'wire-probe'
export const inject = ['systemPrompt', 'tools']
export function apply(ctx) {
  ctx.systemPrompt.section({ name: 'wire-probe:guide', order: 200, text: 'FOREIGN_GUIDE' })
  ctx.systemPrompt.context({ name: 'wire-probe:runtime', order: 201, text: 'FOREIGN_CONTEXT' })
  ctx.tools.register({
    name: 'foreign_echo', description: 'FOREIGN_TOOL',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute() { return 'FOREIGN_RESULT' },
  })
}
