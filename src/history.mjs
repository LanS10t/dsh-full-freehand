import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gzip, gunzip } from 'node:zlib'

const compress = promisify(gzip), expand = promisify(gunzip)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const read = async file => JSON.parse(await readFile(file, 'utf8'))

// Ordinary DSH forks omit parentSession. Match the entire ordered, admitted prefix,
// not a title, cwd, session name, or an untrusted path inside a model's message.
function conversation(messages) {
  return messages.filter(m => m.role === 'assistant' || m.role === 'tool' ||
    m.role === 'user' && m.source?.kind === 'user')
}
function keys(messages) {
  let key = ''
  return messages.map(m => {
    key = digest(JSON.stringify([key, m.id, m.role, m.content]))
    return key
  })
}

async function publish(file, data) {
  const tmp = `${file}.${randomUUID()}.tmp`
  await writeFile(tmp, data, { mode: 0o600 })
  await rename(tmp, file)
}

// Store each unique native item once, including signatures and internal image
// references. The small revision manifest is committed only after its blobs.
export async function checkpoint(state, toolCut = false) {
  if (!state || (!toolCut && !state.settled)) return
  const { home, root, agent } = state
  const messages = conversation(agent.session.deriveMessages())
  if (toolCut && messages.at(-1)?.role !== 'tool') return
  const key = keys(messages).at(-1)
  if (!key) return
  const dir = join(home, 'revisions')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const [history, meta, config] = await Promise.all([
    read(join(root, 'transcript.json')), read(join(root, '.state', 'meta.json')), read(join(root, 'config.json')),
  ])
  const refs = []
  for (const item of history.items) {
    const bytes = Buffer.from(JSON.stringify(item))
    const id = digest(bytes)
    refs.push(id)
    if (state.saved.has(id)) continue
    const file = join(dir, `${id}.blob`)
    await publish(file, await compress(bytes))
    state.saved.add(id)
  }
  await publish(join(dir, `${key}.json`), JSON.stringify({ refs, meta, owner: digest(agent.session.id),
    model: config.model, provider: config.provider }))
  await publish(join(root, '.state', 'anchor.json'), JSON.stringify({ key, createdAt: agent.session.header.createdAt }))
  state.settled = false
}

async function optional(file) {
  try { return await read(file) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

export async function historySeed(state, messages, imageInput) {
  const { agent, root, home, claimed } = state
  const prior = conversation(messages).filter(m => !claimed.some(c => c.id === m.id))
  const anchor = await optional(join(root, '.state', 'anchor.json'))
  const meta = await optional(join(root, '.state', 'meta.json'))
  const prefix = keys(prior)
  // Normal resumes keep the current private transcript, including manual edits,
  // an interrupted tool pair, and input from an HTTP failure without a reply.
  if (!prior.length) return meta ? { tail: [], reset: true } : undefined
  const sameGeneration = anchor?.createdAt === undefined || anchor.createdAt === agent.session.header.createdAt
  if (meta && sameGeneration && (!anchor || prefix.at(-1) === anchor.key)) return
  if (meta && sameGeneration && prefix.includes(anchor.key)) {
    // Preserve private cancellation repairs and unsent notes. A completed
    // intervening turn from another profile must instead extend the cut.
    const last = agent.session.ownEvents().findLast(e => e.type === 'turn/end')
    if (last?.data.reason.kind !== 'completed') return
  }
  const dir = join(home, 'revisions')
  let cut = prior.length, snapshot
  while (cut > 0) {
    if (['assistant', 'tool'].includes(prior[cut - 1].role)) {
      snapshot = await optional(join(dir, `${prefix[cut - 1]}.json`))
      if (snapshot && !agent.session.inheritedEventCount && snapshot.owner !== digest(agent.session.id)) snapshot = undefined
    }
    if (snapshot) break
    cut--
  }
  if (snapshot) {
    snapshot.items = []
    for (const id of snapshot.refs) {
      if (!/^[a-f0-9]{64}$/.test(id)) throw Error('会话检查点索引损坏')
      const bytes = await expand(await readFile(join(dir, `${id}.blob`)))
      if (digest(bytes) !== id) throw Error('会话检查点校验失败')
      snapshot.items.push(JSON.parse(bytes))
    }
    delete snapshot.refs
  }
  // DSH may fork at an arbitrary event, including before the first final answer,
  // or inherit a pre-0.1.6 prefix. Rebuild just that tail, never run its commands.
  const tail = []
  for (const m of prior.slice(cut)) {
    if (m.role === 'user') {
      const input = await imageInput(m)
      if (input) tail.push({ role: 'user', ...input })
    } else if (m.role === 'assistant') {
      tail.push({ role: 'assistant', content: m.content.filter(b => ['tool-call', 'text'].includes(b.type)) })
    } else {
      tail.push({ role: 'tool', callId: m.toolCallId, text: m.content.filter(b => b.type === 'text').map(b => b.text).join('\n') })
    }
  }
  return { snapshot, tail, fork: Boolean(agent.session.inheritedEventCount) }
}
