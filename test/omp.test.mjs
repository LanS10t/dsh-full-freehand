import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { loopback, sandbox } from '../demo/host.mjs'
import manifest from '../package.json' with { type: 'json' }
import { messages } from './protocols.mjs'

const plugin = manifest.name, archive = resolve(`dist/${plugin}-${manifest.version}.tgz`)
const preset = { id: 'agent-preset-registry', config: { default: plugin } }
const dependencies = process.env.FREEHAND_DEPS ?? 'node_modules'
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const tool = (name, args) => ({ name, arguments: JSON.stringify(args) })
const control = (box, commands = [], extra) => ({ insert: [{ id: 'fh-test-controls', name: pathToFileURL(resolve('test/control.mjs')).href,
  config: { commands, file: join(box.root, 'control.json'), ...extra } }] })
function chat(body, res, i, result, input = 500, output = 20) {
  const text = typeof result === 'string'
  const delta = text ? { content: result } : { tool_calls: [result].flat().map((fn, index) => ({ index, id: `tool_${i}_${index}`, type: 'function', function: fn })) }
  const chunk = { id: `local-${i}`, object: 'chat.completion.chunk', model: body.model,
    choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: text ? 'stop' : 'tool_calls' }],
    usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output } }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
}
async function prompt(sdk, id, text) {
  const events = await sdk.prompt(id, text)
  assert.equal(events.at(-1)?.data.reason.kind, 'completed', `${JSON.stringify(events.at(-1))} ${sdk.diagnostic()}`)
  return events
}
function lab(t) {
  const box = sandbox({ dependencies: process.env.FREEHAND_NETWORK === '1' ? undefined : dependencies })
  t.after(() => box.dispose())
  return box
}

// Tests are deliberately split by user journey: command state, calls and
// registration are checked against HTTP, not the plugin's own metadata.
test('default preset keeps OMP schemas, executes ordered native tools, respects DSH approval and restores standard', async t => {
  const box = lab(t)
  t.diagnostic(`DSH ${box.cli('--version').trim()}`)
  box.install(archive)
  writeFileSync(join(box.cwd, 'sample.txt'), 'ORIGINAL-FILE\n')
  const foreign = { insert: [{ id: 'foreign', name: pathToFileURL(resolve('test/foreign.mjs')).href }] }
  const provider = await loopback((body, res, i) => chat(body, res, i, [
    [tool('read', { path: 'sample.txt' }), tool('write', { path: 'result.txt', content: 'SAVED-VALUE' })],
    tool('read', { path: 'result.txt' }), 'ordered-result', tool('write', { path: 'blocked.txt', content: 'MUST-NOT-WRITE' }),
    'denied-result', 'standard-result',
  ][i] ?? 'unexpected'))
  let sdk
  try {
    const open = () => box.sdk([provider.patch, preset, foreign, control(box, ['/fh-tools', '/fh-model', '/fh-context']),
      { id: plugin, config: { approvalTools: ['write'] } }], ({ method, params }) => ({ outcome: method === 'approval/request' &&
        params.toolName === 'write' && params.reason.includes('result.txt') ? 'allowed-once' : 'rejected' }))
    sdk = open()
    await sdk.initialize()
    const events = await prompt(sdk, 'omp', 'first user request')
    const init = read(join(box.root, 'control.json'))
    assert(init.results.every(r => r.kind === 'success'), JSON.stringify(init.results))
    assert.equal(provider.requests.length, 3)
    const first = provider.requests[0].body
    const names = first.tools.map(t => t.function.name)
    t.diagnostic(`OMP ${names.length}: ${names.join(',')} sha256=${hash(first.tools)}`)
    assert(names.length > 9)
    assert.deepEqual(names.toSorted(), init.tools.toSorted())
    for (const name of ['read', 'write', 'bash', 'edit', 'grep', 'glob', 'eval', 'task', 'wait', 'todo']) assert(names.includes(name), name)
    assert(!names.some(name => ['foreign_echo', 'pwsh', 'str_replace_editor', 'todo_write', 'run_code'].includes(name)))
    assert.equal(first.model, 'gpt-6-astra')
    for (const request of provider.requests) {
      assert.deepEqual(request.body.tools, first.tools)
      assert.doesNotMatch(JSON.stringify(request.body.messages), /FOREIGN_|Tool: bash\.|commands run in bash -lc|<available_skills>/)
      assert.match(JSON.stringify(request.body.messages), /Your editable context is stored/)
    }
    const header = events.find(e => e.type === 'request/header').data.header
    assert.deepEqual(header.tools.map(t => t.name), names)
    const readSpec = first.tools.find(t => t.function.name === 'read').function
    assert(readSpec.description && readSpec.parameters.properties.path && !readSpec.parameters.properties.file_path)
    assert.match(JSON.stringify(provider.requests[1].body.messages), /ORIGINAL-FILE/)
    assert(existsSync(join(box.cwd, 'result.txt')), JSON.stringify(provider.requests[1].body.messages.filter(m => m.role === 'tool')))
    assert.equal(readFileSync(join(box.cwd, 'result.txt'), 'utf8'), 'SAVED-VALUE')
    assert.match(provider.requests[2].body.messages.findLast(m => m.role === 'tool').content, /SAVED-VALUE/)
    await sdk.close()
    sdk = open()
    await sdk.initialize()
    await sdk.call('session/resume', { sessionId: 'omp' })
    await prompt(sdk, 'omp', 'try denied write')
    assert.equal(existsSync(join(box.cwd, 'blocked.txt')), false)
    assert.match(JSON.stringify(provider.requests[4].body.messages), /ordered-result.*approval|ordered-result.*rejected/)
    await sdk.close()
    sdk = box.sdk([provider.patch, foreign])
    await sdk.initialize()
    await prompt(sdk, 'standard-after', 'ordinary')
    assert(provider.requests.at(-1).body.tools.some(t => t.function.name === 'foreign_echo'))
    await sdk.close()
    // Live blank session, not a launch default. The first prompt must not
    // capture an empty registry while the scoped Bun session is loading.
    sdk = box.sdk([provider.patch, foreign, control(box, [], { select: plugin })])
    await sdk.initialize()
    const before = provider.requests.length
    await prompt(sdk, 'at-creation', 'use selected preset immediately')
    assert.equal(provider.requests.length, before + 1)
    assert.deepEqual(provider.requests.at(-1).body.tools, first.tools)
    await sdk.close()
    sdk = box.sdk([provider.patch, foreign, control(box, [], { rebind: plugin })])
    await sdk.initialize()
    const live = provider.requests.length
    await prompt(sdk, 'roster', 'standard baseline')
    const requests = provider.requests.slice(live).map(r => r.body)
    assert.equal(requests.length, 4)
    const baseline = requests.at(-1)
    assert(baseline.tools.some(t => t.function.name === 'foreign_echo'))
    for (const id of ['blank-rebound', 'concurrent-standard', 'back-to-standard']) {
      const matches = requests.filter(r => JSON.stringify(r.messages).includes(id))
      assert.equal(matches.length, 1, id)
      assert.deepEqual(matches[0].tools, id === 'blank-rebound' ? first.tools : baseline.tools)
      assert.equal(JSON.stringify(matches[0].messages).includes('Your editable context is stored'), id === 'blank-rebound')
    }
    await sdk.close()
    box.remove(plugin)
    assert.doesNotMatch(box.cli('sdk-preset', '--dump-config'), /preset-dsh-full-freehand/)
  } finally { await sdk?.close(); provider.close() }
})

test('context overflow: only FreeHand retries, failed attempts retain only successful usage across restart', async t => {
  const box = lab(t)
  box.install(archive)
  writeFileSync(join(box.cwd, 'sample.txt'), 'READ-AFTER-COMPACTION')
  const overflow = { code: 'context_length_exceeded', message: 'maximum context length exceeded' }
  const replies = []
  const m = await loopback((body, res, i) => {
    const result = replies.shift()
    if (result === overflow) {
      res.writeHead(400, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: overflow }))
    }
    if (!body.tools?.length) return chat(body, res, i, result ?? 'unexpected summary', 180, 8)
    return chat(body, res, i, result ?? 'unexpected retry')
  })
  Object.assign(m.patch.config.providers.loopback.models[0], { contextWindow: 4096, maxTokens: 512 })
  let sdk = box.sdk([m.patch, preset])
  const run = async (id, input, ...plan) => {
    const before = m.requests.length
    replies.push(...plan)
    const events = await sdk.prompt(id, input)
    const wire = m.requests.slice(before).map(r => r.body)
    const reason = events.at(-1).data.reason
    t.diagnostic(`${id}: ${wire.map(r => r.tools?.length ? 'main' : 'summary').join(' → ')}: ${reason.kind}`)
    assert.equal(wire.length, plan.length, JSON.stringify(reason))
    assert(!events.some(e => e.type === 'llm/retry-started'))
    const attempts = events.filter(e => e.type === 'assistant/attempt')
    const messages = events.filter(e => e.type === 'assistant/message')
    if (plan.at(-1) === overflow) {
      assert.equal(reason.kind, 'error')
      assert.match(reason.error.message, /上下文超出模型窗口.*context no longer fits.*4,096/)
      assert.equal(attempts.length, 1)
      assert.equal(messages.length, 0)
      assert(!JSON.stringify(attempts).includes('context no longer fits'))
    } else {
      assert.equal(reason.kind, 'completed', JSON.stringify(reason))
      assert.equal(attempts.length, 0)
    }
    const usage = [...attempts, ...messages].flatMap(e => e.data.stream.filter(s => s.chunk?.type === 'usage')
      .map(s => [s.chunk.usage.inputTokens, s.chunk.usage.outputTokens]))
    return { wire, usage }
  }
  try {
    await sdk.initialize()
    // A controlled HTTP rejection, not a claim about how the model tokenizes these characters.
    const single = await run('single', 'x'.repeat(4100), overflow)
    assert.deepEqual(single.usage, [])
    assert.match(JSON.stringify(single.wire[0].messages), /x{4100}/)
    await sdk.close()
    // Use the previous successful request's small usage checkpoint to stay below
    // pre-step pressure, then force recovery with an actual HTTP 400.
    const compaction = { enabled: true, reserve_tokens: 512, keep_recent_tokens: 0 }
    sdk = box.sdk([m.patch, preset, { id: plugin, config: { options: { compaction } } }])
    await sdk.initialize()
    for (const id of ['still-full', 'recovered']) {
      const seed = await run(id, 'old-prefix '.repeat(100), 'first answer')
      assert.deepEqual(seed.usage, [[500, 20]])
      const stuck = id === 'still-full'
      const result = await run(id, 'current question', overflow, 'short checkpoint', stuck ? overflow : 'recovered answer')
      const [first, summary, retry] = result.wire
      assert.match(JSON.stringify(first.messages), /old-prefix.*current question/)
      assert.equal(summary.tools?.length ?? 0, 0)
      assert.match(JSON.stringify(summary.messages), /context summarization assistant.*old-prefix/)
      assert.deepEqual(retry.tools, first.tools)
      assert.match(JSON.stringify(retry.messages), /<summary>.*short checkpoint.*current question/)
      assert.doesNotMatch(JSON.stringify(retry.messages), /old-prefix/)
      assert.deepEqual(result.usage, stuck ? [[180, 8]] : [[680, 28]])
    }
    const next = await run('recovered', 'read the sample', tool('read', { path: 'sample.txt' }), 'finished')
    assert.match(JSON.stringify(next.wire[0].messages), /short checkpoint.*recovered answer.*read the sample/)
    assert.match(JSON.stringify(next.wire[1].messages.findLast(m => m.role === 'tool')), /READ-AFTER-COMPACTION/)
    assert.deepEqual(next.usage, [[500, 20], [500, 20]])
    await sdk.close()
    sdk = box.sdk([m.patch, preset, control(box, [], { history: true })])
    await sdk.initialize()
    for (const [sessionId, ends, input, output] of [['single', ['error'], 0, 0],
      ['still-full', ['completed', 'error'], 680, 28], ['recovered', ['completed', 'completed', 'completed'], 2180, 88]]) {
      await sdk.call('session/resume', { sessionId })
      const saved = read(join(box.root, 'control.json'))
      assert.deepEqual(saved.ends, ends)
      assert.deepEqual(saved.usage, { uncachedInputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 })
      const dir = join(box.env.DSH_HOME, plugin, 'sessions', createHash('sha256').update(sessionId).digest('hex'))
      const meta = read(join(dir, '.state', 'meta.json'))
      assert.deepEqual([meta.input_tokens, meta.output_tokens], [input, output])
      assert.equal(meta.status, ends.at(-1) === 'error' ? 'context_full' : 'idle')
      assert.doesNotMatch(JSON.stringify([saved.messages, read(join(dir, 'transcript.json')).items]), /context no longer fits|上下文超出模型窗口/)
      if (meta.status === 'context_full') assert.equal(saved.messages.at(-1).role, 'user')
      t.diagnostic(`${sessionId}: restored ${ends.join(',')}, usage ${input}/${output}`)
    }
  } finally { await sdk.close(); m.close() }
})

test('upgrade, import, Messages, second configuration, automatic + manual summary, reset and follow', async t => {
  const box = lab(t)
  const old = resolve('dist/dsh-full-freehand-0.1.8.tgz')
  if (existsSync(old)) box.install(old)
  const m = await loopback((body, res, i) => {
    if (body.system) return messages('message-result', res, i)
    return chat(body, res, i, body.tools?.length ? `chat-answer-${i}` : 'short-checkpoint')
  })
  const routes = m.patch.config.providers
  routes.anth = { ...routes.loopback, api: 'anthropic-messages', baseURL: m.baseURL.replace(/\/v1$/, ''),
    models: [{ id: 'claude-sonnet-4-6', contextWindow: 128000 }] }
  const commandFile = join(box.root, 'control.json')
  let sdk
  const sessionId = 'upgrade'
  async function open(commands, resume) {
    await sdk?.close()
    sdk = box.sdk([m.patch, preset, control(box, commands)])
    await sdk.initialize()
    if (resume) await sdk.call('session/resume', { sessionId })
  }
  try {
    if (existsSync(old)) {
      sdk = box.sdk([m.patch, preset])
      await sdk.initialize()
      await prompt(sdk, sessionId, 'legacy-turn')
      assert.deepEqual(m.requests.at(-1).body.tools.map(t => t.function.name), ['bash'])
      await sdk.close()
    }
    box.install(archive)
    await open(['/fh-import', '/fh-model anth/claude-sonnet-4-6', '/fh-settings max_output_tokens 1210', '/fh-settings omp.grep.enabled false', '/fh-settings omp.grep.enabled 99'], existsSync(old))
    await prompt(sdk, sessionId, 'after upgrade')
    const first = read(commandFile)
    assert.deepEqual(first.results.map(r => r.kind), ['success', 'success', 'success', 'success', 'error'], JSON.stringify(first.results))
    const chosen = m.requests.at(-1)
    assert.equal(chosen.path.split('?')[0], '/v1/messages')
    assert.equal(chosen.body.model, 'claude-sonnet-4-6')
    assert.equal(chosen.body.max_tokens, 1210)
    assert(!chosen.body.tools.some(t => t.name === 'grep'))
    if (existsSync(old)) assert.match(JSON.stringify(chosen.body.messages), /legacy-turn/)
    await open(['/fh-settings max_output_tokens 1750', '/fh-settings omp.grep.enabled reset', '/fh-settings progress_updates false', '/fh-settings promptSuffix "OPERATOR-NOTE"'], true)
    await prompt(sdk, sessionId, 'second configuration')
    assert.equal(m.requests.at(-1).body.max_tokens, 1750)
    assert.equal(m.requests.at(-1).body.model, 'claude-sonnet-4-6')
    assert(m.requests.at(-1).body.tools.some(t => t.name === 'grep'))
    assert.match(JSON.stringify(m.requests.at(-1).body.system), /OPERATOR-NOTE/)
    assert.doesNotMatch(JSON.stringify(m.requests.at(-1).body.system), /Progress updates/)
    await open(['/fh-follow', '/fh-settings temperature 0.21', '/fh-settings max_output_tokens 2499', '/fh-context on 100 16384 0', '/fh-context on -1', '/fh-settings promptSuffix reset'], true)
    await prompt(sdk, sessionId, 'long-prefix '.repeat(220))
    await prompt(sdk, sessionId, 'keep this question')
    const [summary, last] = m.requests.slice(-2)
    assert.equal(last.path, '/v1/chat/completions')
    assert.equal(last.body.model, 'gpt-6-astra')
    assert.equal(last.body.temperature, 0.21)
    assert.equal(last.body.max_tokens ?? last.body.max_completion_tokens, 2499)
    assert.equal(summary.body.tools?.length ?? 0, 0)
    assert.match(JSON.stringify(summary.body.messages), /context summarization assistant.*long-prefix/)
    assert.match(JSON.stringify(last.body.messages), /<summary>.*short-checkpoint.*keep this question/)
    assert.doesNotMatch(JSON.stringify(last.body.messages), /OPERATOR-NOTE|long-prefix/)
    await open(['/fh-context off null 16384 0', '/fh-settings temperature reset', '/fh-settings max_output_tokens reset'], true)
    await prompt(sdk, sessionId, 'manual-prefix '.repeat(250))
    await prompt(sdk, sessionId, 'retained-tail')
    const beforeManual = m.requests.length
    await open(['/fh-compact', '/fh-context reset', '/fh-settings compaction'], true)
    await prompt(sdk, sessionId, 'resume after manual')
    // A cut inside a task produces separate history and task-prefix summaries.
    const summaries = m.requests.slice(beforeManual, -1)
    assert(summaries.every(r => !r.body.tools?.length))
    assert.match(JSON.stringify(summaries.map(r => r.body.messages)), /context summarization assistant.*manual-prefix/)
    assert.match(JSON.stringify(read(commandFile).results), /已压缩上下文.*compaction.enabled = false/)
    assert.doesNotMatch(JSON.stringify(m.requests.at(-1).body.messages), /manual-prefix/)
    assert.match(JSON.stringify(m.requests.at(-1).body.messages), /short-checkpoint.*resume after manual/)
    const prefs = read(join(box.env.DSH_HOME, plugin, 'preferences', 'sdk-preset.json'))
    assert.doesNotMatch(JSON.stringify(prefs), /apiKey|DSH_FF_SYNTHETIC|local-only|http:|authorization|override/)
    t.diagnostic(`HTTP ${m.requests.map(({ path, body }) => `${path}:${body.model}:${body.tools?.length ?? 0}`).join(' ')}`)
  } finally { await sdk?.close(); m.close() }
})
