import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { sandbox as isolated, loopback } from '../demo/host.mjs'
import { responses, messages } from './protocols.mjs'
import { WebSocketServer } from 'ws'
import { pathToFileURL } from 'node:url'

const plugin = 'dsh-full-freehand'
const archive = resolve(process.env.FREEHAND_ARCHIVE || `dist/${plugin}-${JSON.parse(readFileSync('package.json')).version}.tgz`)
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const preset = { id: 'agent-preset-registry', config: { default: `${plugin}-bash` } }
// Use the upstream transport on unauthenticated loopback for differential cases.
function sandbox() {
  const box = isolated()
  const sdk = box.sdk
  box.sdk = (patches, ...args) => {
    const route = patches.find(p => p.id === 'llm-pi-ai')?.config.providers
    const local = route && !Object.values(route).some(r => r.headers || r.api === 'anthropic-messages')
    if (local && patches.includes(preset)) {
      const existing = patches.find(row => row.id === plugin)
      patches = existing ? patches.map(row => row === existing ? { ...row, config: { transport: 'freehand', ...row.config } } : row)
        : [...patches, { id: plugin, config: { transport: 'freehand' } }]
    }
    return sdk(patches, ...args)
  }
  return box
}
const privateRoot = (box, id) => join(box.env.DSH_HOME, plugin, 'sessions', createHash('sha256').update(id).digest('hex'))
const call = (id, command, extra) => ({ type: 'function', id,
  function: { name: 'bash', arguments: JSON.stringify({ description: 'Run the synthetic sample', command, ...extra }) } })

// Never grant a dynamic command or respond to a non-tool request.
function allow(commands) {
  return ({ method, params }) => ({ outcome: method === 'approval/request' && params.toolName === 'bash' &&
    commands.includes(params.reason.split('命令：').at(-1)) ? 'allowed-once' : 'rejected' })
}

function answer(spec, response, index) {
  if (spec?.error) {
    response.writeHead(spec.status ?? 400, { 'content-type': 'application/json' })
    return response.end(JSON.stringify({ error: { message: spec.error, code: spec.code } }))
  }
  const message = typeof spec === 'string' ? { content: spec } : spec
  const delta = { role: 'assistant', ...message }
  if (delta.tool_calls) delta.tool_calls = delta.tool_calls.map((tool, i) => ({ ...tool, index: i }))
  const chunk = { id: `local-${index}`, object: 'chat.completion.chunk', model: 'gpt-6-astra',
    choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 500, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens: 40 } }
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
}

function reference(box, config, inputs, mode, steer, fork = false) {
  const source = process.env.FREEHAND_SOURCE
  // Upstream discovers Bash directly. The Windows PATH may contain only Git's
  // cmd directory, while the DSH executor already resolves the interpreter.
  const git = process.env.FREEHAND_GIT || (process.env.ProgramFiles && join(process.env.ProgramFiles, 'Git'))
  const env = process.platform === 'win32' && git ? { ...box.env, PATH: `${join(git, 'bin')};${box.env.PATH}` } : box.env
  return new Promise((ok, fail) => {
    const args = ['-I', '-B', '-X', 'utf8', resolve('test/reference.py'), ...(source ? [resolve(source)] : [])]
    const proc = execFile(process.env.FREEHAND_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), args,
      { cwd: box.cwd, env, windowsHide: true, timeout: 30000, maxBuffer: 8 << 20 },
      (err, stdout) => err ? fail(err) : ok(JSON.parse(stdout)))
    proc.stdin.end(JSON.stringify({ config, inputs, mode, steer, fork }))
  })
}

function normalize(value, path) {
  // Preserve order, every field of the envelopes and every character except clocks and session-specific paths/IDs.
  return JSON.parse(JSON.stringify(value, (key, x) => {
    if (key === 'prompt_cache_key') return '<session>'
    if (typeof x !== 'string') return x
    return x.replaceAll(path, '<session>').replaceAll(path.replaceAll('\\', '\\\\'), '<session>')
      .replace(/(\[exit -?\d+, )\d+\.\d+s\]/g, '$1<duration>s]')
      .replace(/\d+\.\d+ min elapsed/g, '<elapsed> min elapsed')
  }))
}

async function compare(box, id, replies, { inputs = ['synthetic input'], mode = 'interactive', options = {}, resume = false,
  provider = 'openai-chat', respond = answer } = {}) {
  let index = 0
  const model = await loopback((_, response) => {
    const i = index++
    return respond(replies[i] ?? { error: 'Unexpected extra call' }, response, i)
  })
  const route = model.patch.config.providers.loopback
  if (provider === 'openai-responses') route.api = 'openai-responses'
  const config = { context_window: 128000, ...options, model: route.models[0].id, provider,
    auth: 'api_key', api_base: route.baseURL, api_key_env: 'DSH_FF_SYNTHETIC' }
  const commands = replies.flatMap(r => r.tool_calls ?? []).map(c => JSON.parse(c.function.arguments).command)
  const open = () => box.sdk([model.patch, preset, { id: plugin, config: { options, mode, python: process.env.FREEHAND_PYTHON } }], allow(commands))
  let sdk
  try {
    const ref = await reference(box, config, inputs, mode)
    const expected = model.requests.splice(0)
    assert.equal(index, replies.length, `Microsoft Agent: ${JSON.stringify(ref.results).slice(-350)}`)
    index = 0
    const events = []
    for (const [i, text] of inputs.entries()) {
      if (!i || resume) {
        await sdk?.close()
        sdk = open()
        await sdk.initialize(route.models[0].id)
        if (i) await sdk.call('session/resume', { sessionId: id })
      }
      const turn = await sdk.prompt(id, text)
      events.push(...turn)
      const end = turn.at(-1)?.data.reason
      assert.equal(end?.kind, ref.results[i][0] === 'error' ? 'error' : 'completed', JSON.stringify(end))
    }
    const root = privateRoot(box, id)
    const view = join(box.cwd, '.dsh-full-freehand', root.split(/[\\/]/).at(-1))
    const actual = read(join(root, '.state', 'meta.json'))
    const norm = v => normalize(v, view)
    assert.equal(index, expected.length, `${id}: unexpected model calls`)
    for (let i = 0; i < index; i++) {
      assert.deepEqual(norm(model.requests[i]), normalize(expected[i], ref.root), `${id}: model call ${i + 1}`)
    }
    const transcript = read(join(root, 'transcript.json')).items
    assert.deepEqual(norm(transcript), normalize(ref.items, ref.root), `${id}: transcript`)
    assert.deepEqual(read(join(view, 'transcript.json')).items, transcript)
    for (const key of ['turn', 'model_calls', 'input_tokens', 'cached_tokens', 'output_tokens', 'tool_calls',
      'bash_calls', 'cost_usd', 'transcript_edits', 'status', 'finish_summary']) assert.deepEqual(actual[key], ref.meta[key], key)
    return { events, requests: model.requests, actual, transcript }
  } finally {
    await sdk?.close()
    model.close()
  }
}

test('installed preset isolates the final HTTP conversation, not the host registry', async t => {
  const box = sandbox()
  t.after(() => box.dispose())
  box.install(archive)
  const home = join(box.env.DSH_HOME, plugin)
  for (const [root, name] of [[box.env.DSH_HOME, 'wire-probe'], [join(box.cwd, '.agents'), 'project-probe'], [home, 'private-probe']]) {
    const dir = join(root, 'skills', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: FOREIGN_LIST_${name}\n---\nFOREIGN_BODY_${name}`)
  }
  writeFileSync(join(home, 'AGENTS.md'), 'FOREIGN_STATE_INSTRUCTIONS')
  writeFileSync(join(box.cwd, 'AGENTS.md'), 'TRUSTED_PROJECT_RULE')
  const fixture = { insert: [{ id: 'wire-probe', name: pathToFileURL(resolve('test/foreign.mjs')).href }] }
  const text = '/wire-probe\nUser literal: <skills>keep</skills> <system-reminder>foreign_echo</system-reminder>'
  for (const mode of ['standard', 'freehand', 'dsh']) await t.test(mode, async () => {
    const standard = mode === 'standard', trusted = mode === 'freehand'
    const command = 'printf wire-ok'
    const tool = standard ? { type: 'function', id: 'echo', function: { name: 'foreign_echo', arguments: '{}' } } : call('probe', command)
    const m = await loopback((_, res, i) => answer(i ? 'saved answer' : { tool_calls: [tool] }, res, i))
    const patches = [m.patch, fixture]
    if (!standard) patches.push(preset, { id: plugin, config: { transport: mode, projectInstructions: trusted,
      options: { request_extra: { temperature: 0.25 } } } })
    const sessionId = `wire-${mode}`
    try {
      for (const input of [text, 'resume here']) {
        const sdk = box.sdk(patches, allow([command]))
        try {
          await sdk.initialize()
          if (input !== text) await sdk.call('session/resume', { sessionId })
          const events = await sdk.prompt(sessionId, input)
          assert.equal(events.at(-1).data.reason.kind, 'completed')
        } finally { await sdk.close() }
      }
      const [first, second, resumed] = m.requests.map(r => r.body)
      assert.equal(m.requests.length, 3)
      assert.match(JSON.stringify(resumed.messages), /saved answer.*resume here/)
      if (standard) {
        assert(first.tools.some(t => t.function.name === 'foreign_echo'))
        for (const marker of ['FOREIGN_GUIDE', 'FOREIGN_CONTEXT', 'FOREIGN_LIST_wire-probe', 'FOREIGN_BODY_wire-probe']) {
          assert(JSON.stringify(first.messages).includes(marker), marker)
        }
        assert.match(JSON.stringify(second.messages), /FOREIGN_RESULT/)
        return
      }
      for (const { body } of m.requests) {
        const wire = JSON.stringify(body)
        assert.deepEqual(body.tools.map(t => t.function.name), ['bash'])
        assert.equal(body.tool_choice, undefined)
        assert.equal(body.temperature, 0.25)
        assert.equal(wire.split('Your editable context is stored in').length - 1, 1)
        assert.equal(wire.split(JSON.stringify(text).slice(1, -1)).length - 1, 1)
        assert.equal(wire.includes('TRUSTED_PROJECT_RULE'), trusted)
        assert.doesNotMatch(wire, /FOREIGN_|<available_skills>|<skill_content/)
      }
      for (const body of [second, resumed]) assert.match(JSON.stringify(body.messages), /wire-ok.*exit 0/)
    } finally { m.close() }
  })

  await t.test('reject conversation overrides after merging settings, before any provider request', async () => {
    const m = await loopback((_, res, i) => answer('unexpected', res, i))
    try {
      for (const [id, extra] of Object.entries({
        legacy: { functions: [{ name: 'foreign_echo' }] }, prompt: { instructions: 'FOREIGN_GUIDE' },
        pairs: [['tools', []]], inherited: undefined,
      })) {
        if (id === 'inherited') writeFileSync(join(home, 'config.json'), JSON.stringify({
          provider: 'openai-chat', request_extra: { tools: [], tool_choice: 'required' },
        }))
        const sdk = box.sdk([m.patch, preset, { id: plugin, config: { options: { request_extra: extra } } }])
        try {
          await sdk.initialize()
          const events = await sdk.prompt(`wire-${id}`, 'keep native tools')
          assert.match(events.at(-1).data.reason.error?.message ?? '', /request_extra/, id)
          assert.equal(m.requests.length, 0)
        } finally { await sdk.close() }
      }
    } finally { m.close() }
  })
})

test('DSH installed Microsoft Agent differential', async t => {
  const box = sandbox()
  t.after(() => box.dispose())
  t.diagnostic(`DSH ${box.cli('--version').trim()}`)
  box.install(archive)
  const dump = () => box.cli('sdk-preset', '--dump-config')
  assert.match(dump(), /preset-dsh-full-freehand/)
  await t.test('accepted Responses steering consumes only next-step; SDK followup stays separate', async () => {
    const ws = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise(resolve => ws.once('listening', resolve))
    const frames = []
    const steer = 'midway change'
    const queue = 'normal followup'
    ws.on('connection', socket => {
      const send = data => socket.send(JSON.stringify(data))
      const created = id => send({ type: 'response.created', response: { id } })
      const finish = (id, text) => send({ type: 'response.completed', response: { id, status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
        usage: { input_tokens: 50, output_tokens: 5 } } })
      socket.on('message', data => {
        const msg = JSON.parse(data)
        frames.push(msg)
        if (msg.type === 'response.create') {
          created('one')
          if (msg.input.length > 1) finish('one', 'second turn')
        } else {
          send({ type: 'response.steer.accepted' })
          finish('one', 'before')
          created('two')
          finish('two', 'after')
        }
      })
    })
    const endpoint = `http://127.0.0.1:${ws.address().port}/v1`
    const options = { mid_turn_steering: true, stream_idle_timeout_ms: 4000, stream_max_retries: 0 }
    const route = { api: 'openai-responses', baseURL: endpoint, apiKeyEnv: 'DSH_FF_SYNTHETIC', models: [{ id: 'gpt-6-astra', contextWindow: 128000 }] }
    const interaction = { id: 'fixture', name: pathToFileURL(resolve('test/interaction.mjs')).href, config: { queue, steer } }
    let sdk
    try {
      const ref = await reference(box, { ...options, context_window: 128000, model: 'gpt-6-astra',
        provider: 'openai-responses', api_base: endpoint, auth: 'api_key', api_key_env: route.apiKeyEnv }, ['start', queue], 'interactive', steer)
      const expected = frames.splice(0)
      assert.deepEqual(expected.map(f => f.type), ['response.create', 'response.steer', 'response.create'])
      sdk = box.sdk([{ id: 'llm-pi-ai', config: { providers: { loopback: route } } }, preset,
        { id: plugin, config: { options } }, { insert: [interaction] }])
      await sdk.initialize()
      const events = await sdk.prompt('ws', 'start')
      const root = privateRoot(box, 'ws')
      const view = join(box.cwd, '.dsh-full-freehand', root.split(/[\\/]/).at(-1))
      assert.equal(events.at(-1)?.data.reason?.kind, 'completed', JSON.stringify(events.at(-1)))
      assert.deepEqual(normalize(frames, view), normalize(expected, ref.root))
      assert.deepEqual(normalize(read(join(root, 'transcript.json')).items, view), normalize(ref.items, ref.root))
      assert.equal(events.filter(e => e.type === 'user/message' && e.data.content[0]?.text === steer).length, 1)
    } finally {
      await sdk?.close()
      for (const client of ws.clients) client.terminate()
      ws.close()
    }
  })
  for (const accepted of [true, false]) await t.test(`withdraw boundary and ${accepted ? 'accepted' : 'failed'} steering`, async () => {
    const ws = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise(resolve => ws.once('listening', resolve))
    const frames = []
    ws.on('connection', socket => {
      const send = data => socket.send(JSON.stringify(data))
      const created = id => send({ type: 'response.created', response: { id } })
      const finish = (id, text) => send({ type: 'response.completed', response: { id, status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
        usage: { input_tokens: 50, output_tokens: 5 } } })
      socket.on('message', data => {
        const msg = JSON.parse(data)
        frames.push(msg)
        if (msg.type === 'response.create') {
          created('one')
          if (frames.length > 1) finish('one', 'continued')
        } else {
          send({ type: 'response.output_text.delta', delta: 'before' })
          send({ type: `response.steer.${accepted ? 'accepted' : 'failed'}` })
          finish('one', 'before')
          if (accepted) { created('two'); finish('two', 'after') }
        }
      })
    })
    const steer = 'reserved-text'
    const options = { mid_turn_steering: true, stream_idle_timeout_ms: 4000, stream_max_retries: 0 }
    const route = { api: 'openai-responses', baseURL: `http://127.0.0.1:${ws.address().port}/v1`, apiKeyEnv: 'DSH_FF_SYNTHETIC',
      models: [{ id: 'gpt-6-astra', contextWindow: 128000 }] }
    const fixture = { id: 'fixture', name: pathToFileURL(resolve('test/interaction.mjs')).href, config: { steer, withdraw: true } }
    const sdk = box.sdk([{ id: 'llm-pi-ai', config: { providers: { loopback: route } } }, preset,
      { id: plugin, config: { options } }, { insert: [fixture] }])
    try {
      await sdk.initialize()
      const id = `withdraw-${accepted}`
      const events = await sdk.prompt(id, 'start')
      assert.equal(events.at(-1).data.reason.kind, 'completed', JSON.stringify(events.at(-1)))
      assert.deepEqual(frames.filter(f => f.type === 'response.steer').map(f => f.input), [steer])
      const text = JSON.stringify(frames.at(-1).input)
      assert.match(text, /withdraw=false,edit=false/)
      assert.doesNotMatch(text, /withdraw before transport|stale edit/)
      assert.equal(text.split(steer).length, 2)
      assert.equal(events.filter(e => e.type === 'user/message' && e.data.content[0]?.text === steer).length, 1)
    } finally {
      await sdk.close()
      for (const client of ws.clients) client.terminate()
      ws.close()
    }
  })
  await t.test('WebSocket refusal switches to HTTP for the rest of this live session', async () => {
    const m = await loopback((_, res, i) => responses('fallback', res, i))
    m.patch.config.providers.loopback.api = 'openai-responses'
    const options = { mid_turn_steering: true }
    const sdk = box.sdk([m.patch, preset, { id: plugin, config: { options } }])
    try {
      const ref = await reference(box, { ...options, context_window: 128000, model: 'gpt-6-astra',
        provider: 'openai-responses', api_base: m.baseURL, auth: 'api_key', api_key_env: 'DSH_FF_SYNTHETIC' }, ['one', 'two'], 'interactive')
      const expected = m.requests.splice(0)
      assert.equal(m.upgrades, 1)
      await sdk.initialize()
      await sdk.prompt('no-ws', 'one')
      await sdk.prompt('no-ws', 'two')
      assert.equal(m.upgrades, 2)
      const root = privateRoot(box, 'no-ws')
      const view = join(box.cwd, '.dsh-full-freehand', root.split(/[\\/]/).at(-1))
      assert.deepEqual(normalize(m.requests, view), normalize(expected, ref.root))
    } finally { await sdk.close(); m.close() }
  })
  await t.test('fork and simulated legacy rewind metadata inherit only the selected native turn', async () => {
    const m = await loopback((body, res, i) => answer(body.messages.at(-1).content.includes('parent only') ? 'excluded' : 'answer', res, i))
    const config = { context_window: 128000, model: 'gpt-6-astra', provider: 'openai-chat',
      auth: 'api_key', api_base: m.baseURL, api_key_env: 'DSH_FF_SYNTHETIC' }
    const fixture = { id: 'fixture', name: pathToFileURL(resolve('test/interaction.mjs')).href, config: { branch: true } }
    let sdk
    try {
      const ref = await reference(box, config, ['retained', 'child only'], 'interactive', null, true)
      const expected = m.requests.splice(0).at(-1)
      sdk = box.sdk([m.patch, preset, { insert: [fixture] }])
      await sdk.initialize()
      await sdk.prompt('parent', 'retained')
      const events = await sdk.prompt('parent', 'parent only')
      assert.equal(events.at(-1).data.reason.kind, 'completed', JSON.stringify(events.at(-1)))
      await sdk.close()
      sdk = box.sdk([m.patch, preset])
      await sdk.initialize()
      for (const sessionId of ['fork', 'rewind']) {
        await sdk.call('session/resume', { sessionId })
        const turn = await sdk.prompt(sessionId, 'child only')
        assert.equal(turn.at(-1).data.reason.kind, 'completed', JSON.stringify(turn.at(-1)))
        const root = privateRoot(box, sessionId)
        const view = join(box.cwd, '.dsh-full-freehand', root.split(/[\\/]/).at(-1))
        assert.deepEqual(normalize(m.requests.at(-1), view), normalize(expected, ref.root))
        assert.deepEqual(normalize(read(join(root, 'transcript.json')).items, view), normalize(ref.items, ref.root))
        assert.equal(read(join(root, '.state', 'meta.json')).model_calls, 2)
      }
      const parent = read(join(privateRoot(box, 'parent'), 'transcript.json'))
      assert.match(JSON.stringify(parent), /parent only/)
      assert.doesNotMatch(JSON.stringify(parent), /child only/)
    } finally { await sdk?.close(); m.close() }
  })
  await t.test('tool-boundary fork restores native notes and usage without parent suffix or approvals', async () => {
    const command = 'printf x >> branch-count.txt; printf retained-output'
    const m = await loopback((_, res, i) => answer(i ? (i < 3 ? 'parent suffix' : 'child complete') :
      { tool_calls: [call('branch-once', command)] }, res, i))
    const fixture = { id: 'fixture', name: pathToFileURL(resolve('test/interaction.mjs')).href,
      config: { branch: true, parent: 'before-cut', cut: 'tool/result', children: ['after-cut'] } }
    let sdk = box.sdk([m.patch, preset, { insert: [fixture] }], allow([command]))
    try {
      await sdk.initialize()
      await sdk.prompt('before-cut', 'first task')
      const boundary = m.requests[1].body.messages
      assert.match(JSON.stringify(boundary), /retained-output.*\[harness\] turn 1/)
      await sdk.prompt('before-cut', 'private suffix')
      await sdk.close()
      sdk = box.sdk([m.patch, preset])
      await sdk.initialize()
      await sdk.call('session/resume', { sessionId: 'after-cut' })
      const events = await sdk.prompt('after-cut', 'child task')
      assert.equal(events.at(-1).data.reason.kind, 'completed', JSON.stringify(events.at(-1)))
      assert.equal(events.some(e => e.type === 'tool/call' || e.type === 'approval/asked'), false)
      const actual = m.requests.at(-1).body.messages
      assert.doesNotMatch(JSON.stringify(actual), /parent suffix|private suffix/)
      assert.deepEqual(actual.slice(1, -1), boundary.slice(1))
      assert.equal(read(join(privateRoot(box, 'after-cut'), '.state', 'meta.json')).model_calls, 2)
      assert.equal(readFileSync(join(box.cwd, 'branch-count.txt'), 'utf8'), 'x')
    } finally { await sdk.close(); m.close() }
  })
  await t.test('adapter route keeps private headers, original prompt and one approved tool', async () => {
    const headers = []
    const command = 'printf adapter'
    const m = await loopback((body, res, i, header) => {
      headers.push(header)
      return answer(i ? 'complete' : { tool_calls: [call('native', command)] }, res, i)
    })
    m.patch.config.providers.loopback.headers = { 'x-freehand-fixture': 'native-header' }
    const sdk = box.sdk([m.patch, preset], allow([command]))
    try {
      await sdk.initialize()
      const events = await sdk.prompt('adapter', 'use one tool')
      assert.equal(events.at(-1).data.reason.kind, 'completed', JSON.stringify(events.at(-1)))
      assert.deepEqual(headers, ['native-header', 'native-header'])
      const [first, second] = m.requests.map(r => r.body)
      assert.deepEqual(first.tools.map(t => t.function.name), ['bash'])
      assert.match(JSON.stringify(first.messages), /Your editable context is stored/)
      assert.match(JSON.stringify(second.messages), /adapter.*exit 0/)
      assert.doesNotMatch(JSON.stringify(second.messages), /native-header/)
      const meta = read(join(privateRoot(box, 'adapter'), '.state', 'meta.json'))
      assert.equal(meta.model_calls, 2)
      assert.equal(meta.bash_calls, 1)
    } finally { await sdk.close(); m.close() }
  })
  await t.test('adapter compression honors output limits and explicit temperature after restart', async () => {
    const headers = []
    const m = await loopback((body, res, i, header) => {
      headers.push(header)
      return answer(body.tools?.length ? `answer${i}` : 'short checkpoint', res, i)
    })
    m.patch.config.providers.loopback.headers = { 'x-freehand-fixture': 'adapter-only' }
    const options = { compaction: { enabled: true, threshold_tokens: 100, keep_recent_tokens: 0 },
      max_output_tokens: 2345, request_extra: { temperature: 0.25 } }
    const open = () => box.sdk([m.patch, preset, { id: plugin, config: { options } }])
    let sdk = open()
    try {
      await sdk.initialize()
      await sdk.prompt('adapter-summary', 'long-prefix '.repeat(250))
      await sdk.close()
      sdk = open()
      await sdk.initialize()
      await sdk.call('session/resume', { sessionId: 'adapter-summary' })
      const events = await sdk.prompt('adapter-summary', 'retain this question')
      assert.equal(events.at(-1).data.reason.kind, 'completed', JSON.stringify(events.at(-1)))
      assert.deepEqual(headers, Array(3).fill('adapter-only'))
      const [first, summary, final] = m.requests.map(r => r.body)
      assert.equal(summary.tools?.length ?? 0, 0)
      assert.match(JSON.stringify(summary.messages), /context summarization assistant.*long-prefix/)
      assert.match(JSON.stringify(final.messages), /<summary>.*short checkpoint.*retain this question/)
      assert.doesNotMatch(JSON.stringify(final.messages), /adapter-only|long-prefix/)
      assert.deepEqual(final.tools, first.tools)
      assert.equal(final.max_tokens ?? final.max_completion_tokens, 2345)
      assert.equal(final.temperature, 0.25)
    } finally { await sdk.close(); m.close() }
  })
  await t.test('adapter rejects raw vendor overrides it cannot represent before sending', async () => {
    const m = await loopback((_, res, i) => answer('unexpected', res, i))
    const config = { transport: 'dsh', options: { request_extra: { custom_policy: 'not-a-wire-field' } } }
    const sdk = box.sdk([m.patch, preset, { id: plugin, config }])
    try {
      await sdk.initialize()
      const events = await sdk.prompt('vendor-extra', 'do not silently drop')
      assert.equal(m.requests.length, 0)
      assert.match(events.at(-1).data.reason.error.message, /request_extra/)
    } finally { await sdk.close(); m.close() }
  })
  await t.test('restarted native compaction retains the exact upstream checkpoint', async () => {
    await compare(box, 'rolling-restart', ['a1', 's1', 'a2', 's2', 'a3'], {
      inputs: ['long '.repeat(300), 'work '.repeat(300), 'last question'], resume: true,
      options: { compaction: { enabled: true, threshold_tokens: 100, keep_recent_tokens: 0 } },
    })
  })
  await t.test('multiple ordered bash calls, status meter and resume', async () => {
    const run = await compare(box, 'ordered', [
      { content: 'work', tool_calls: [call('a', "printf 'first'"), call('b', "printf 'second' >&2; exit 7")] },
      'finished', 'remembered',
    ], { inputs: ['work', 'recall'], resume: true })
    assert.deepEqual(run.events.filter(e => e.type === 'tool/result').map(e => e.data.message.toolCallId), ['a', 'b'])
    assert.deepEqual(run.events.filter(e => e.type === 'tool/result').map(e => Boolean(e.data.message.isError)), [false, true])
    assert.match(run.requests[1].body.messages.find(m => m.tool_call_id === 'b').content, /second\n\[exit 7,/)
    assert.deepEqual(run.requests[0].body.tools.map(t => t.function.name), ['bash'])
  })
  await t.test('editable transcript, tail preservation and provider rejection rollback', async () => {
    const command = `printf '%s' '{"items":[{"role":"user","content":"curated"}]}' > "$FREEHAND_SESSION/transcript.json"`
    const run = await compare(box, 'edit', [{ tool_calls: [call('edit', command)] }, { error: 'invalid messages' }, 'restored'])
    assert.equal(run.actual.transcript_edits, 1)
    assert.equal(run.requests[1].body.messages[1].content, 'curated')
    assert.match(JSON.stringify(run.requests[2]), /last accepted transcript was restored/)
  })
  await t.test('rolling summary without tools and retained recent history', async () => {
    const run = await compare(box, 'compact', ['answer', 'summary', 'final'], {
      inputs: ['abc '.repeat(500), 'continue'], options: { compaction: { enabled: true, threshold_tokens: 100, keep_recent_tokens: 0 } },
    })
    assert.match(JSON.stringify(run.requests[1]), /context summarization assistant/)
    assert.match(JSON.stringify(run.requests[2]), /<summary>/)
  })
  await t.test('max turns and cost budget stop before another model call', async () => {
    const replies = [{ tool_calls: [call('p', 'printf 1234567890')] }]
    for (const [key, value] of [['max_turns', 1], ['max_cost_usd', 0.000001]]) {
      const result = await compare(box, key, replies, { options: { [key]: value, tool_output_max_chars: 6 } })
      assert.equal(result.actual.status, key === 'max_turns' ? 'stopped_max_turns' : 'stopped_max_cost')
      assert.match(JSON.stringify(result.transcript), /chars truncated/)
    }
  })
  await t.test('empty reply retries, provider failure, new turn recovery', async () => {
    await compare(box, 'failure', ['', '', '', 'recovered'], { inputs: ['start', 'retry'], resume: true })
    await compare(box, 'invalid', [{ error: 'bad reasoning_effort' }, 'valid'], { inputs: ['start', 'retry'] })
  })
  await t.test('web prompt and headless task', async () => {
    await compare(box, 'web', ['rendered'], { mode: 'web' })
    await compare(box, 'headless', ['done'], { mode: 'headless' })
  })
  await t.test('Responses native input, call pairing and cache affinity', async () => {
    const run = await compare(box, 'responses', [{ tool_calls: [call('resp', 'printf responses')] }, 'ok'], {
      provider: 'openai-responses', respond: responses,
    })
    assert.equal(run.requests[1].body.prompt_cache_key, run.requests[0].body.prompt_cache_key)
    assert.equal(run.requests[1].body.input.find(item => item.type === 'function_call_output').call_id, 'resp')
  })
  await t.test('Messages keeps the original prompt, Bash schema and tool pair through the DSH adapter', async () => {
    const command = 'printf messages', tool = call('msg', command)
    const m = await loopback((_, res, i) => messages(i % 2 ? 'ok' : { tool_calls: [tool] }, res, i))
    const route = m.patch.config.providers.loopback
    route.api = 'anthropic-messages'
    route.baseURL = m.baseURL.replace(/\/v1$/, '')
    route.models[0].id = 'claude-sonnet-4-6'
    const model = route.models[0].id, input = 'run one Bash tool', id = 'messages'
    const sdk = box.sdk([m.patch, preset, { id: plugin, config: { options: { max_output_tokens: 2048 } } }], allow([command]))
    try {
      await sdk.initialize(model)
      const events = await sdk.prompt(id, input)
      assert.equal(events.at(-1).data.reason.kind, 'completed')
      assert.equal(m.requests.length, 2)
      const [first, second] = m.requests.map(r => r.body)
      const prompt = body => typeof body.system === 'string' ? body.system : body.system.map(b => b.text).join('')
      const schema = body => body.tools.map(({ name, description, input_schema }) => ({ name, description, input_schema }))
      const use = body => body.messages.flatMap(m => m.content).find(b => b.type === 'tool_use')
      const result = body => body.messages.flatMap(m => m.content).find(b => b.type === 'tool_result')
      for (const { path, body } of m.requests) {
        assert.equal(path.split('?')[0], '/v1/messages')
        assert.equal(body.model, model)
        assert.equal(body.max_tokens, 2048)
        assert.deepEqual(body.tools.map(t => t.name), ['bash'])
        assert.match(prompt(body), /Tool: bash\./)
        assert.match(JSON.stringify(body.messages), /run one Bash tool/)
      }
      assert.deepEqual(use(second), { type: 'tool_use', id: 'msg', name: 'bash', input: JSON.parse(tool.function.arguments) })
      assert.equal(result(second).tool_use_id, 'msg')
      assert.match(JSON.stringify(result(second).content), /messages.*exit 0/)
      const root = privateRoot(box, id)
      const meta = read(join(root, '.state', 'meta.json'))
      assert.deepEqual([meta.bash_calls, meta.model_calls, meta.input_tokens, meta.output_tokens], [1, 2, 1000, 80])
      const view = join(box.cwd, '.dsh-full-freehand', root.split(/[\\/]/).at(-1))
      assert.deepEqual(read(join(view, 'transcript.json')), read(join(root, 'transcript.json')))
      if (process.env.FREEHAND_PYTHON) {
        // DSH owns the Messages envelope, caching and reasoning. Compare the
        // native input and tool semantics, not SDK-specific cache breakpoints.
        const ref = await reference(box, { model, provider: 'anthropic', api_base: route.baseURL, auth: 'api_key',
          api_key_env: route.apiKeyEnv, context_window: 128000, max_output_tokens: 2048 }, [input], 'interactive')
        assert.equal(m.requests.length, 4)
        const native = m.requests[2].body, followup = m.requests[3].body
        // The editable file uses Responses items even when DSH sends Messages.
        // Each prompt must tell the model the image syntax for its own file.
        assert.match(prompt(native), /add it as an image block/)
        assert.equal(normalize(prompt(first), view),
          normalize(prompt(native), ref.root).replace('add it as an image block', 'add it as an input_image part'))
        assert.deepEqual(schema(first), schema(native))
        assert.deepEqual(use(second), use(followup))
        assert.equal(result(second).tool_use_id, result(followup).tool_use_id)
        for (const key of ['turn', 'model_calls', 'input_tokens', 'output_tokens', 'tool_calls', 'bash_calls', 'status', 'finish_summary']) {
          assert.equal(meta[key], ref.meta[key], key)
        }
      }
    } finally { await sdk.close(); m.close() }
  })
  await t.test('last-resort compaction after server overflow despite disabled settings', async () => {
    const run = await compare(box, 'overflow', ['ready', { error: 'maximum context length', code: 'context_length_exceeded' }, 'brief', 'done'], {
      inputs: ['many '.repeat(500), 'new question'], options: { compaction: { enabled: false, keep_recent_tokens: 0 } },
    })
    assert.match(JSON.stringify(run.requests[3]), /<summary>/)
  })
  await t.test('isolated concurrent sessions', async () => {
    const m = await loopback((_, res, i) => answer('ok', res, i))
    const sdk = box.sdk([m.patch, preset])
    try {
      await sdk.initialize()
      await Promise.all([sdk.prompt('left', 'left-only'), sdk.prompt('right', 'right-only')])
      for (const id of ['left', 'right']) {
        const items = read(join(privateRoot(box, id), 'transcript.json')).items
        assert.match(JSON.stringify(items), new RegExp(`${id}-only`))
        assert.doesNotMatch(JSON.stringify(items), id === 'left' ? /right-only/ : /left-only/)
      }
    } finally { await sdk.close(); m.close() }
  })
  await t.test('SDK shutdown cancels a stalled request and resume preserves the interrupt', async () => {
    const started = Promise.withResolvers()
    const m = await loopback((_, res, i) => {
      if (i === 0) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': pending\n\n'); started.resolve() }
      else answer('continued', res, i)
    })
    let sdk = box.sdk([m.patch, preset])
    try {
      await sdk.initialize()
      const sessionId = 'interrupt'
      await sdk.call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: 'waiting' }] })
      await Promise.race([started.promise, new Promise((_, fail) => setTimeout(() => fail(Error('missing initial request')), 8000).unref())])
      await sdk.close()
      sdk = box.sdk([m.patch, preset])
      await sdk.initialize()
      await sdk.call('session/resume', { sessionId })
      const events = await sdk.prompt(sessionId, 'continue')
      assert.equal(events.at(-1).data.reason.kind, 'completed')
      assert.match(JSON.stringify(m.requests[1].body), /user interrupted your previous turn/)
    } finally { await sdk.close(); m.close() }
  })
  await t.test('in-flight Bash cancellation closes the tool pair and resumes without executing it again', async () => {
    const command = 'printf ready > bash-running.txt; sleep 10; printf late > bash-finished.txt'
    const model = await loopback((_, res, i) => answer(i ? 'resumed' : { tool_calls: [call('active', command)] }, res, i))
    const started = Promise.withResolvers()
    const watcher = watch(box.cwd, (_, file) => { if (file === 'bash-running.txt') started.resolve() })
    const sessionId = 'bash-cancel'
    let sdk = box.sdk([model.patch, preset], allow([command]))
    try {
      await sdk.initialize()
      await sdk.call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: 'long task' }] })
      await Promise.race([started.promise, new Promise((_, reject) => setTimeout(() => reject(Error('Bash never started')), 12000).unref())])
      const startedAt = Date.now()
      await sdk.close()
      assert.equal(readFileSync(join(box.cwd, 'bash-running.txt'), 'utf8'), 'ready')
      sdk = box.sdk([model.patch, preset])
      await sdk.initialize()
      await sdk.call('session/resume', { sessionId })
      const events = await sdk.prompt(sessionId, 'continue safely')
      assert.equal(events.at(-1).data.reason.kind, 'completed')
      assert.equal(events.some(e => e.type === 'tool/call'), false)
      assert.equal(model.requests.length, 2)
      const after = model.requests[1].body.messages
      assert.match(after.find(m => m.tool_call_id === 'active').content, /interrupted by the user/)
      assert.match(JSON.stringify(after), /long task/)
      // A detached MSYS child used to write after the host reported a cancelled turn.
      // Verify after the command's normal deadline, not only immediately at resume.
      await new Promise(resolve => setTimeout(resolve, Math.max(0, startedAt + 11000 - Date.now())))
      assert(!existsSync(join(box.cwd, 'bash-finished.txt')))
    } finally { watcher.close(); await sdk.close(); model.close() }
  })
  await t.test('Windows native confined shells and restricted FreeHand run the same wc probe without grants', { skip: process.platform !== 'win32' }, async () => {
    const native = { id: 'preset-native-bash', name: '@deepseek-ai/dsh-agent-preset', config: {
      id: 'native-bash', name: 'native-bash', order: 74, plugins: [{ id: 'native-shell', name: 'cordis:group', group: true,
        isolate: { shell: true }, config: [{ id: 'native-executor', name: '@deepseek-ai/dsh-bash-sandbox' },
          { id: 'native-bash-tool', name: '@deepseek-ai/dsh-tool-bash' }] }],
    } }
    writeFileSync(join(box.cwd, 'sample.txt'), 'one\ntwo\nthree\n')
    const git = process.env.FREEHAND_GIT || join(process.env.ProgramFiles, 'Git')
    for (const mode of ['workspace-write', 'read-only']) {
      for (const [kind, bin] of [['standard', 'usr/bin'], ['native-bash', 'bin'], ['native-bash', 'usr/bin'], [`${plugin}-bash`, 'usr/bin']]) {
        const tool = call('wc', 'wc -l sample.txt')
        if (kind === 'standard') tool.function.name = 'pwsh'
        const m = await loopback((_, res, i) => answer(i === 1 ? { tool_calls: [tool] } : 'ok', res, i))
        const patches = [m.patch, { insert: [native] }, { id: 'agent-preset-registry', config: { default: kind } },
          { id: plugin, config: { windowsAccess: 'restricted' } }]
        const open = () => box.sdk(patches, undefined, 'sdk-preset', { PATH: `${join(git, bin)};${join(git, 'usr/bin')};${box.env.PATH}` })
        let sdk = open()
        const sessionId = `shell-${kind}-${mode}-${bin.replace('/', '-')}`
        try {
          await sdk.initialize()
          await sdk.prompt(sessionId, 'prepare')
          await sdk.close()
          sdk = open()
          await sdk.initialize()
          await sdk.call('session/resume', { sessionId, permissionMode: mode })
          const events = await sdk.prompt(sessionId, 'count')
          assert.equal(events.at(-1).data.reason.kind, 'completed', JSON.stringify(events.at(-1)))
          assert(!events.some(e => e.type === 'approval/asked'))
          const result = events.find(e => e.type === 'tool/result')?.data.message
          const content = result?.content.map(b => b.text).join('\n') ?? ''
          const count = /\b3\s+sample\.txt/.test(content)
          const denied = content.match(/MSYS 命名对象|信号管道|signal pipe, Win32 error 5|0xc0000022|0xc0000142|3221225794/i)?.[0]
          t.diagnostic(`${mode} ${kind} ${bin}: ${count ? '3 lines' : denied ?? 'other error'}`)
          assert(count || denied, content.slice(0, 400))
        } finally { await sdk.close(); m.close() }
      }
    }
  })
  await t.test('Windows restricted-only policy denies instead of offering full access', { skip: process.platform !== 'win32' }, async () => {
    const m = await loopback((_, res, i) => answer(i ? 'done' : { tool_calls: [call('no-grant', 'printf test')] }, res, i))
    const sdk = box.sdk([m.patch, preset, { id: plugin, config: { windowsAccess: 'restricted' } }])
    try {
      await sdk.initialize()
      const events = await sdk.prompt('restricted', 'try a read-only command')
      assert.equal(events.some(e => e.type === 'approval/asked'), false)
      const result = events.find(e => e.type === 'tool/result').data.message
      if (result.isError) assert.match(result.content[0].text, /信号管道|MSYS 命名对象/)
      else assert.match(result.content[0].text, /test\n\[exit 0,/)
    } finally { await sdk.close(); m.close() }
  })
  await t.test('rejected approval returns a tool error without writing the target', { skip: process.platform !== 'win32' }, async () => {
    const m = await loopback((_, res, i) => answer(i > 1 ? 'denied' : { tool_calls: [call(`d${i}`, 'printf no > denied.txt')] }, res, i))
    const sdk = box.sdk([m.patch, preset])
    try {
      await sdk.initialize()
      const events = await sdk.prompt('deny', 'denied sample')
      assert.equal(events.find(e => e.type === 'approval/decided')?.data.outcome, 'rejected')
      assert.equal(events.filter(e => e.type === 'approval/asked').length, 1)
      assert.equal(events.filter(e => e.type === 'tool/result' && e.data.message.isError).length, 2)
      assert.match(JSON.stringify(m.requests[1]), /DSH approval rejected/)
      assert(!existsSync(join(box.cwd, 'denied.txt')))
    } finally { await sdk.close(); m.close() }
  })
  await t.test('read-only session never projects transcript or offers full access to write', async () => {
    const command = 'printf forbidden > read-only-check.txt'
    const m = await loopback((_, res, i) => answer(i === 1 ? { tool_calls: [call('no-write', command)] } : 'ok', res, i))
    let sdk = box.sdk([m.patch, preset])
    const sessionId = 'readonly'
    try {
      await sdk.initialize()
      await sdk.prompt(sessionId, 'before')
      await sdk.close()
      const file = join(box.cwd, '.dsh-full-freehand', privateRoot(box, sessionId).split(/[\\/]/).at(-1), 'transcript.json')
      const before = read(file)
      sdk = box.sdk([m.patch, preset])
      await sdk.initialize()
      await sdk.call('session/resume', { sessionId, permissionMode: 'read-only' })
      const events = await sdk.prompt(sessionId, 'private input')
      assert.equal(events.at(-1).data.reason.kind, 'completed')
      assert.deepEqual(read(file), before)
      assert.match(JSON.stringify(m.requests.at(-1)), /private input/)
      assert(events.some(e => e.type === 'tool/result' && e.data.message.isError))
      assert(!events.some(e => e.type === 'approval/asked'))
      assert(!existsSync(join(box.cwd, 'read-only-check.txt')))
    } finally { await sdk.close(); m.close() }
  })
  await t.test('provider switch converts the prior conversation on session resume', async () => {
    const m = await loopback((_, res, i) => i === 0 ? answer('chat result', res, i) : responses('responses result', res, i))
    let sdk = box.sdk([m.patch, preset])
    const sessionId = 'switch'
    try {
      await sdk.initialize()
      await sdk.prompt(sessionId, 'first message')
      await sdk.close()
      m.patch.config.providers.loopback.api = 'openai-responses'
      sdk = box.sdk([m.patch, preset])
      await sdk.initialize()
      await sdk.call('session/resume', { sessionId })
      const events = await sdk.prompt(sessionId, 'second message')
      assert.equal(events.at(-1).data.reason.kind, 'completed')
      const history = JSON.stringify(m.requests[1].body.input)
      assert.match(history, /first message/)
      assert.match(history, /chat result/)
      assert.match(history, /was converted/)
      assert.match(history, /second message/)
    } finally { await sdk.close(); m.close() }
  })
  await t.test('cross-profile native and FreeHand resume preserve admitted history; fresh and separate homes do not', async () => {
    const from = await loopback((_, res, i) => answer(i % 2 ? 'prior-marker' : { tool_calls: [{ type: 'function', id: `origin${i}`,
      function: { name: 'read', arguments: JSON.stringify({ file_path: 'prior.txt' }) } }] }, res, i))
    const destination = await loopback((_, res, i) => answer('continued', res, i))
    const route = destination.patch.config.providers
    route.target = route.loopback
    delete route.loopback
    const separate = sandbox()
    let sdk
    try {
      writeFileSync(join(box.cwd, 'prior.txt'), 'old-tool-value')
      for (const selected of [false, true]) {
        const sessionId = selected ? 'native-to-freehand' : 'native-to-standard'
        sdk = box.sdk([from.patch], undefined, 'sdk')
        await sdk.initialize()
        const first = await sdk.prompt(sessionId, 'old-user-marker')
        assert.equal(first.at(-1).data.reason.kind, 'completed', JSON.stringify(first.at(-1)))
        assert.match(JSON.stringify(from.requests.at(-1)), /old-tool-value/)
        await sdk.close()
        sdk = box.sdk([destination.patch, ...(selected ? [preset] : [])])
        await sdk.initialize('gpt-6-astra', 'target')
        await sdk.call('session/resume', { sessionId })
        const events = await sdk.prompt(sessionId, 'continue')
        assert.equal(events.at(-1).data.reason.kind, 'completed', JSON.stringify(events.at(-1)))
        assert.equal(events.some(e => e.type === 'tool/call' || e.type === 'approval/asked'), false)
        const body = destination.requests.at(-1).body
        const history = JSON.stringify(body.messages)
        assert.match(history, /old-user-marker.*old-tool-value.*prior-marker/)
        if (selected) {
          assert.deepEqual(body.tools.map(t => t.function.name), ['bash'])
          assert.doesNotMatch(history, /model changed:|继续旧会话/)
          const notice = events.some(e => e.type === 'user/message' && e.data.source.kind === 'model-selection')
          t.diagnostic(`cross-provider SDK model-selection event: ${notice}; warning visible: ${sdk.diagnostic().includes('继续旧会话')}`)
        }
        await sdk.prompt(`${sessionId}-new`, 'new history')
        assert.doesNotMatch(JSON.stringify(destination.requests.at(-1)), /old-user-marker|old-tool-value|prior-marker/)
        await sdk.close()
      }
      separate.install(archive)
      sdk = separate.sdk([destination.patch, preset])
      await sdk.initialize('gpt-6-astra', 'target')
      const count = destination.requests.length
      await assert.rejects(sdk.call('session/resume', { sessionId: 'native-to-freehand' }), /not found/)
      assert.equal(destination.requests.length, count)
    } finally { await sdk?.close(); separate.dispose(); from.close(); destination.close() }
  })
  await t.test('one-shot permission is not restored with an old preset or inherited by another session', { skip: process.platform !== 'win32' }, async () => {
    const command = 'printf x >> once.txt'
    const m = await loopback((_, res, i) => answer(i % 2 ? 'finished' : { tool_calls: [call(`grant${i}`, command)] }, res, i))
    let sdk = box.sdk([m.patch, preset], allow([command]))
    try {
      await sdk.initialize()
      const first = await sdk.prompt('grant', 'write once')
      assert.equal(first.find(e => e.type === 'approval/decided')?.data.outcome, 'allowed-once')
      await sdk.close()
      sdk = box.sdk([m.patch])
      await sdk.initialize()
      await sdk.call('session/resume', { sessionId: 'grant' })
      const restored = await sdk.prompt('grant', 'same command again')
      assert.equal(restored.find(e => e.type === 'approval/decided')?.data.outcome, 'rejected')
      await sdk.close()
      sdk = box.sdk([m.patch, preset])
      await sdk.initialize()
      const other = await sdk.prompt('new-grant', 'try that command')
      assert.equal(other.find(e => e.type === 'approval/decided')?.data.outcome, 'rejected')
      assert.equal(readFileSync(join(box.cwd, 'once.txt'), 'utf8'), 'x')
    } finally { await sdk.close(); m.close() }
  })
  await t.test('missing Python reports an actionable error without any provider traffic', async () => {
    const m = await loopback((_, res, i) => answer('unexpected', res, i))
    const sdk = box.sdk([m.patch, preset, { id: plugin, config: { python: join(box.root, 'missing-python') } }])
    try {
      await sdk.initialize()
      const events = await sdk.prompt('missing-runtime', 'do not call a provider')
      assert.match(events.at(-1).data.reason.error.message, /找不到 Python/)
      assert.equal(m.requests.length, 0)
    } finally { await sdk.close(); m.close() }
  })
  await t.test('DSH timeout stops a long command; a subsequent call still succeeds', async () => {
    const command = 'sleep 6; printf late > late.txt'
    const m = await loopback((_, res, i) => answer(i === 0 ? { tool_calls: [call('slow', command, { timeout_s: 1 })] } : 'handled', res, i))
    const sdk = box.sdk([m.patch, preset], allow([command]))
    try {
      await sdk.initialize()
      const events = await sdk.prompt('timeout', 'bound this command')
      assert.equal(events.at(-1).data.reason.kind, 'completed')
      assert.match(JSON.stringify(m.requests[1].body.messages), /killed after 1s timeout/)
      await new Promise(resolve => setTimeout(resolve, 6200))
      assert(!existsSync(join(box.cwd, 'late.txt')))
    } finally { await sdk.close(); m.close() }
  })
  await t.test('classifier refusal never runs a discarded command', async () => {
    const run = await compare(box, 'refusal', ['declined'], { provider: 'openai-responses', respond: (_, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'completed', output: [
        { type: 'function_call', name: 'bash', call_id: 'discarded', arguments: '{"command":"printf discarded"}' },
        { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'synthetic refusal' }] },
      ] }))
    } })
    assert.equal(run.actual.status, 'stopped_refusal')
    assert.equal(run.events.some(e => e.type === 'tool/call'), false)
  })
  await t.test('partial stream after a committed tool retries without stale text or duplicate execution', async () => {
    const command = 'printf x >> retry-count.txt; printf committed'
    const run = await compare(box, 'retry-stream', [{ tool_calls: [call('committed', command)] }, 'partial', 'only final'], {
      options: { stream_max_retries: 1 }, respond(spec, res, i) {
        if (i !== 1) return answer(spec, res, i)
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'discarded fragment' } }] })}\n\n`)
      },
    })
    assert.equal(readFileSync(join(box.cwd, 'retry-count.txt'), 'utf8'), 'xx') // one per engine
    assert.equal(run.events.filter(e => e.type === 'tool/result').length, 1)
    assert.deepEqual(run.events.filter(e => e.type === 'assistant/message').at(-1).data.message.content,
      [{ type: 'text', text: 'only final' }])
  })
  await t.test('empty retry after provider failure retains the committed tool pair without a new prompt', async () => {
    const command = 'printf x >> continuation-count.txt; printf done'
    const replies = [{ tool_calls: [call('once', command)] }, { error: 'bad reasoning_effort' }, 'continued']
    const m = await loopback((_, res, i) => answer(replies[i] ?? { error: 'extra' }, res, i))
    const fixture = { id: 'fixture', name: pathToFileURL(resolve('test/interaction.mjs')).href, config: { retry: true } }
    const sdk = box.sdk([m.patch, preset, { insert: [fixture] }], allow([command]))
    try {
      await sdk.initialize()
      const events = await sdk.prompt('retry-empty', 'start once')
      const ends = events.filter(e => e.type === 'turn/end').map(e => e.data.reason)
      assert.deepEqual(ends.map(e => e.kind), ['error', 'completed'], JSON.stringify({ ends, calls: m.requests.length }))
      assert.equal(readFileSync(join(box.cwd, 'continuation-count.txt'), 'utf8'), 'x')
      assert.equal(m.requests.length, 3)
      assert.deepEqual(m.requests[2].body.messages, m.requests[1].body.messages)
      assert.equal(m.requests[2].body.messages.filter(m => m.tool_call_id === 'once').length, 1)
    } finally { await sdk.close(); m.close() }
  })
  await t.test('invalid timeout is repaired without executing; server retry does not repeat a tool', async () => {
    const run = await compare(box, 'retry', [{ tool_calls: [call('bad', 'printf unexpected', { timeout_s: 0 })] },
      { error: 'temporary error', status: 503 }, 'recovered'])
    assert.equal(run.actual.bash_calls, 0)
    assert.equal(run.events.some(e => e.type === 'approval/asked'), false)
    assert.match(JSON.stringify(run.requests[1].body), /timeout_s must be between/)
  })
  await t.test('real DSH image admission reaches the provider as an image', async () => {
    const m = await loopback((_, res, i) => answer('image received', res, i))
    m.patch.config.providers.loopback.models[0].input = ['text', 'image']
    const sdk = box.sdk([m.patch, preset])
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const sessionId = 'image'
    try {
      await sdk.initialize()
      await sdk.call('session/prompt', { sessionId, contentBlocks: [
        { type: 'text', text: 'inspect sample' }, { type: 'image', data, mimeType: 'image/png' },
      ] })
      await sdk.call('session/wait', { sessionId })
      const end = sdk.events.find(e => e.params.event?.type === 'turn/end')?.params.event.data.reason
      assert.equal(end?.kind, 'completed', JSON.stringify(end))
      // DSH normalizes incoming PNGs (to WebP on the tested host) before the preset sees them.
      const ref = sdk.events.map(e => e.params.event).filter(e => e?.type === 'user/message')
        .flatMap(e => e.data.content).find(c => c.type === 'image').attachment
      const url = m.requests[0].body.messages.at(-1).content.find(c => c.type === 'image_url').image_url.url
      assert.deepEqual([ref.width, ref.height], [1, 1])
      assert.equal(url.split(',')[0], `data:${ref.mediaType};base64`)
      const bytes = Buffer.from(url.split(',')[1], 'base64')
      assert.equal(bytes.length, ref.bytes)
      if (ref.mediaType === 'image/webp') assert.equal(bytes.subarray(8, 12).toString(), 'WEBP')
      else assert.equal(url, `data:image/png;base64,${data}`)
    } finally { await sdk.close(); m.close() }
  })
  await t.test('a different preset still uses the host adapter and its own tools', async () => {
    const m = await loopback((_, res, i) => answer('native', res, i))
    const sdk = box.sdk([m.patch])
    try {
      await sdk.initialize()
      const events = await sdk.prompt('standard', 'ordinary host task')
      assert.equal(events.at(-1).data.reason.kind, 'completed')
      assert(m.requests[0].body.tools.some(t => t.function.name === 'read'))
      assert(!existsSync(privateRoot(box, 'standard')))
    } finally { await sdk.close(); m.close() }
  })
  await t.test('unselected bundle leaves standard and independent preset requests, approvals and resumed history alone', async () => {
    const lab = sandbox()
    const independent = { id: 'preset-independent', name: '@deepseek-ai/dsh-agent-preset', config: {
      id: 'independent', name: 'independent', order: 75, plugins: [
        { id: 'other-persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'independent persona', complete: true, includeRuntimeContext: false } },
        { id: 'other-fs', name: '@deepseek-ai/dsh-tool-fs', config: { write: false, edit: false, readImage: false } },
        { id: 'other-policy', name: pathToFileURL(resolve('test/approval.mjs')).href },
      ],
    } }
    writeFileSync(join(lab.cwd, 'public.txt'), 'public-value')
    writeFileSync(join(lab.cwd, 'blocked.txt'), 'not-approved-value')
    try {
      const before = new Map()
      for (const installed of [false, true]) {
        if (installed) lab.install(archive)
        for (const kind of ['standard', 'independent']) {
          const id = `${kind}-${installed}`
          const m = await loopback((_, res, i) => {
            const file_path = i ? 'blocked.txt' : 'public.txt'
            const read = { type: 'function', id: `read${i}`, function: { name: 'read', arguments: JSON.stringify({ file_path }) } }
            answer(!i || i === 1 && kind === 'independent' ? { tool_calls: [read] } : 'prior-answer', res, i)
          })
          const patches = [m.patch, ...(kind === 'standard' ? [] : [{ insert: [independent] },
            { id: 'agent-preset-registry', config: { default: kind } }])]
          const open = () => lab.sdk(patches)
          let sdk = open()
          try {
            await sdk.initialize()
            const events = await sdk.prompt(id, 'read the sample')
            assert.equal(events.at(-1).data.reason.kind, 'completed', JSON.stringify(events.at(-1)))
            assert.equal(events.filter(e => e.type === 'approval/asked').length, kind === 'independent' ? 1 : 0)
            const first = m.requests[0].body
            assert.equal(first.model, 'gpt-6-astra')
            if (installed) assert.deepEqual(first.tools, before.get(kind))
            else before.set(kind, first.tools)
            await sdk.close()
            sdk = open()
            await sdk.initialize()
            await sdk.call('session/resume', { sessionId: id })
            await sdk.prompt(id, 'continue')
            const history = JSON.stringify(m.requests.at(-1).body.messages)
            assert.match(history, /public-value.*prior-answer/)
            assert.doesNotMatch(history, /not-approved-value|Your editable context is stored/)
            if (kind === 'independent') assert.match(history, /independent persona/)
            assert(!existsSync(privateRoot(lab, id)))
          } finally { await sdk.close(); m.close() }
        }
      }
      assert(!existsSync(join(lab.cwd, '.dsh-full-freehand')))
    } finally { lab.dispose() }
  })
  await t.test('unmodified Web profile admits a new optional preset and restores on removal', () => {
    const roster = () => box.cli('web', '--dump-config')
    assert.doesNotMatch(roster(), /preset-dsh-full-freehand/)
    box.install(archive, 'web')
    assert.match(roster(), /preset-dsh-full-freehand/)
    box.remove(plugin, 'web')
    assert.doesNotMatch(roster(), /preset-dsh-full-freehand/)
  })
  await t.test('uninstall restores roster', () => {
    box.remove(plugin)
    assert.doesNotMatch(dump(), /preset-dsh-full-freehand/)
  })
})
