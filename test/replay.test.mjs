import assert from 'node:assert/strict'
import test from 'node:test'
import { sandbox } from '../demo/host.mjs'
import { adapterReply } from '../src/adapter.mjs'

// This tests the adapter seam (not a real vendor signature or an HTTP server).
test('private replay preserves interleaved blocks only for the issuing history and destination', async t => {
  const box = sandbox()
  t.after(() => box.dispose())
  const entries = []
  const blocks = [
    { type: 'text', text: 'answer' }, { type: 'reasoning', text: 'private-thought' },
    { type: 'tool-call', id: 'id1', name: 'bash', arguments: '{}' },
  ]
  const ctx = { llm: { async *stream(options) {
    entries.push(options.messages)
    for (const block of blocks) yield { type: 'block-end', block }
    yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { opaque: 'private-signature' } }
  } } }
  let result
  const request = { provider: 'provider', model: 'model' }
  const state = { scope: 'endpoint', root: box.root, signal: new AbortController().signal, worker: { send(msg) { result = msg } } }
  async function project(items, route = {}, options = {}) {
    for await (const _ of adapterReply(ctx, { ...state, ...options }, { ...request, ...route }, { items, prompt: 'prompt', tools: [] })) {}
    assert.doesNotMatch(JSON.stringify(result), /private-/)
    return entries.at(-1).at(-1)
  }
  const first = { role: 'user', content: 'task' }
  await project([first])
  const answer = result.response.output
  const full = [first, ...answer]
  const same = await project(full)
  assert.deepEqual(same.content, blocks)
  assert.equal(same.source.replayState.opaque, 'private-signature')
  for (const args of [[[{ role: 'user', content: 'summary' }, ...answer]], [full, { provider: 'other' }],
    [full, { model: 'other' }], [full, {}, { scope: 'new-endpoint' }], [full, {}, { root: box.cwd }]]) {
    const foreign = await project(...args)
    assert.doesNotMatch(JSON.stringify(foreign), /private-/)
    assert.deepEqual(foreign.content, [blocks[0], blocks[2]])
  }
})
