export function responses(spec, res, i) {
  const output = typeof spec === 'string'
    ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: spec }] }]
    : spec.tool_calls.map(c => ({ type: 'function_call', call_id: c.id, ...c.function }))
  const response = { id: `resp_${i}`, status: 'completed', model: 'gpt-6-astra', output,
    usage: { input_tokens: 300, output_tokens: 10, input_tokens_details: { cached_tokens: 100 } } }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response })}\n\n`)
}

export function messages(spec, res, i) {
  const text = typeof spec === 'string'
  const message = { id: `msg_${i}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [],
    usage: { input_tokens: 500, output_tokens: 0 }, stop_reason: null, stop_sequence: null }
  const call = spec.tool_calls?.[0]
  const frames = [
    { type: 'message_start', message },
    { type: 'content_block_start', index: 0, content_block: text ? { type: 'text', text: '' }
      : { type: 'tool_use', name: call.function.name, id: call.id, input: {} } },
    { type: 'content_block_delta', index: 0, delta: text ? { type: 'text_delta', text: spec }
      : { type: 'input_json_delta', partial_json: call.function.arguments } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: text ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 40 } },
    { type: 'message_stop' },
  ]
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''))
}
