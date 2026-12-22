import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const plugin = 'dsh-full-freehand'
export const bashPreset = `${plugin}-bash`
export const sessions = new WeakMap()
export const configuring = new WeakMap()
export const home = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'), plugin)
export const sessionRoot = id => join(home, 'sessions', createHash('sha256').update(id).digest('hex'))
const fullName = ({ provider, model }) => `${provider}/${model}`
const same = (left, right) => left?.provider === right?.provider && left?.model === right?.model && left?.reasoningEffort === right?.reasoningEffort
const defaults = { mode: 'interactive', projectInstructions: false, promptSuffix: '', queue: 'next-step',
  max_turns: null, max_cost_usd: null, progress_updates: true, status_line: true,
  request_max_retries: 4, retry_budget_s: null, context_window: null, max_output_tokens: null,
  temperature: null, 'compaction.enabled': false, 'compaction.threshold_tokens': null,
  'compaction.reserve_tokens': 16384, 'compaction.keep_recent_tokens': 20000, 'compaction.model_overrides': {} }
const original = { bash_timeout_s: 120, tool_output_max_chars: 40000 }
const isInt = (n, min = 0) => Number.isSafeInteger(n) && n >= min
const validators = {
  mode: x => ['interactive', 'web', 'headless'].includes(x),
  queue: x => ['next-step', 'next-turn'].includes(x),
  promptSuffix: x => typeof x === 'string' && x.length <= 32000,
  temperature: x => Number.isFinite(x) && x >= 0 && x <= 2,
  max_turns: x => isInt(x, 1), max_cost_usd: x => Number.isFinite(x) && x > 0,
  retry_budget_s: x => Number.isFinite(x) && x >= 0, request_max_retries: x => isInt(x) && x <= 100,
  context_window: x => isInt(x, 1), max_output_tokens: x => isInt(x, 1),
  bash_timeout_s: x => isInt(x, 1) && x <= 86400, tool_output_max_chars: isInt,
  'compaction.threshold_tokens': x => x === null || isInt(x, 1),
  'compaction.reserve_tokens': isInt, 'compaction.keep_recent_tokens': isInt,
  'compaction.model_overrides': x => x && typeof x === 'object' && !Array.isArray(x) &&
    Object.entries(x).every(([key, item]) => /^.+\/.+/.test(key) && item && typeof item === 'object' && !Array.isArray(item) &&
      Object.entries(item).every(([k, v]) => ['threshold_tokens', 'reserve_tokens', 'keep_recent_tokens'].includes(k) && validators[`compaction.${k}`](v))),
}

function validate(key, value, bash) {
  if (key.startsWith('omp.') && !bash) return // validated by OMP Setting.assertWritable before storage
  if (!(Object.hasOwn(defaults, key) || bash && Object.hasOwn(original, key))) throw Error(`不支持的选项：${key}`)
  const test = validators[key] ?? (x => typeof x === 'boolean')
  if (!test(value)) throw Error(`${key} 值无效，请查看 /fh-settings 或用 reset 恢复。`)
}

async function load(file) {
  try { return JSON.parse(await readFile(file, 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error; return {} }
}
async function store(file, prefs) {
  const temp = `${file}.${randomUUID()}.tmp`
  await mkdir(join(home, 'preferences'), { recursive: true, mode: 0o700 })
  await writeFile(temp, JSON.stringify(prefs), { flag: 'wx', mode: 0o600 })
  await rename(temp, file)
}

// Never copy a provider, headers or credential into our preferences. The catalog's
// provider/model pair is the host-owned, revocable authorization reference.
async function resolveRoute(ctx, selection, signal) {
  if (!selection || selection.provider === 'ohmydsh' || !await ctx.llm.isModelInCatalog(selection.provider, selection.model)) {
    throw Error(`模型 ${selection ? fullName(selection) : ''} 不可用，请在 DSH 选择有效模型或用 /fh-follow 恢复跟随。`)
  }
  await ctx.llm.resolveCallConfig(selection, signal)
  return ctx.llm.resolveModelInfo(selection.provider, selection.model, signal)
}

function effective(base, prefs, selection, bash) {
  const options = { ...base.options, compaction: { ...base.options?.compaction } }
  const config = { ...base, mode: base.mode ?? defaults.mode, options, omp: { ...base.omp } }
  const controls = prefs.controls?.[fullName(selection)] ?? {}
  for (const [key, value] of Object.entries({ ...prefs.values, ...controls })) {
    if (bash && key.startsWith('omp.') || !bash && Object.hasOwn(original, key)) continue
    validate(key, value, bash)
    if (key.startsWith('omp.')) config.omp[key.slice(4)] = value
    else if (key.startsWith('compaction.')) options.compaction[key.slice(11)] = value
    else if (['mode', 'projectInstructions', 'queue', 'promptSuffix'].includes(key)) config[key] = value
    else if (key === 'temperature') options.request_extra = { ...options.request_extra, temperature: value }
    else options[key] = value
  }
  // The private transcript grammar is Responses on every host adapter. Resolve
  // user-facing DSH provider/model budgets before handing off to FreeHand.
  const modelBudgets = options.compaction.model_overrides?.[fullName(selection)]
  if (modelBudgets) Object.assign(options.compaction, modelBudgets)
  return config
}

function values(state) {
  const { options, mode, projectInstructions, promptSuffix, queue } = state.config
  const result = { ...defaults, ...(state.bash && original), mode, projectInstructions: !!projectInstructions,
    promptSuffix: promptSuffix ?? '', queue: queue ?? 'next-step',
    ...(mode === 'headless' && { max_turns: 1000, progress_updates: false }),
    context_window: state.info?.context?.contextWindow ?? null, max_output_tokens: state.info?.defaultMaxTokens ?? null,
    temperature: options.request_extra?.temperature ?? null }
  for (const key of Object.keys(result)) {
    const src = key.startsWith('compaction.') ? options.compaction : options
    const id = key.split('.').at(-1)
    if (Object.hasOwn(src, id)) result[key] = src[id]
  }
  for (const [key, value] of Object.entries(state.catalog?.values ?? {})) result[`omp.${key}`] = value
  return result
}

export async function openSettings(ctx, base, agent, signal, bash) {
  const profile = ctx.get('profileContext')?.name || 'default'
  const file = join(home, 'preferences', `${encodeURIComponent(profile)}.json`)
  const prefs = await load(file)
  const initial = agent.model.current()
  const state = { agent, profile, prefs, file, bash, base, initial }
  sessions.set(agent, state)
  if (prefs.override && !same(prefs.override, initial)) agent.model.select(prefs.override)
  state.configure = async (selection, next, signal) => {
    const config = effective(base, next, selection, bash)
    const info = await resolveRoute(ctx, selection, signal)
    const catalog = await state.tools?.prepare(config, selection, info, signal)
    if (next !== state.prefs) await store(file, next)
    Object.assign(state, { prefs: next, config, info, selection, catalog, error: undefined })
    state.tools?.publish(catalog)
  }
  state.sync = async (selection, signal) => {
    if (!same(selection, state.selection) || state.error || state.tools?.changed()) {
      let next = state.prefs
      if (next.override && !same(next.override, selection)) {
        next = { ...state.prefs }
        delete next.override
      }
      await state.configure(selection, next, signal)
    }
  }
  return state
}

export async function initializeSettings(state, signal) {
  const selection = state.agent.model.current()
  try { await state.configure(selection, state.prefs, signal) }
  catch (error) {
    signal?.throwIfAborted()
    // Keep the command surface available even if a model was removed or Bun is missing.
    state.error = error
  }
}

function modelStatus(state) {
  const selected = state.agent.model.current()
  const current = values(state)
  const label = state.prefs.override ? 'FreeHand 独立覆盖' : '跟随 DSH 当前会话'
  const efforts = state.info?.reasoning?.efforts.map(e => e.id) ?? []
  return `${label}：${fullName(selected)} · 推理 ${selected.reasoningEffort ?? state.info?.reasoning?.defaultEffort ?? '宿主默认'} · 输出上限 ${current.max_output_tokens ?? '宿主默认'} · 温度 ${current.temperature ?? '宿主默认'}\n` +
    `可选推理：${efforts.join('、') || '宿主默认'}。协议与鉴权：DSH 原路由。\n/fh-model provider/model [推理或 -]；/fh-settings temperature 0.3；/fh-follow 恢复跟随。`
}

export function commands(ctx) {
  ctx.inject(['commands'], scope => {
    const add = (name, description, hint, run) => scope.commands.register({
      name, definitionId: `${plugin}/${name}`, description, recordInput: false,
      ...(hint && { input: { hint } }),
      async handler({ agent, rawInput, signal }) {
        const pending = configuring.get(agent)
        if (pending) await pending
        const state = sessions.get(agent)
        if (!state || agent.status === 'running' || state.busy) return { kind: 'error', text: '请在空闲的 FreeHand 会话中操作。' }
        state.busy = true
        try {
          const text = await run(state, rawInput.trim(), signal ?? new AbortController().signal)
          return { kind: 'success', text }
        } catch (error) { return { kind: 'error', text: error.message } }
        finally { state.busy = false }
      },
    })
    add('fh-import', 'FreeHand · 一键导入 DSH 已有模型引用，不复制密钥、不改当前选择', null, async state => {
      const models = []
      for (const { id } of ctx.llm.listProviders()) {
        if (id === 'ohmydsh') continue
        for (const { provider, id: model } of await ctx.llm.listModels(id)) models.push({ provider, model })
      }
      const next = { ...state.prefs, models }
      await store(state.file, next)
      state.prefs = next
      return `已导入 ${models.length} 个 DSH 模型引用。用 /fh-model provider/model 切换；/fh-follow 恢复跟随。\n${models.map(fullName).join('\n')}`
    })
    add('fh-model', 'FreeHand · 查看或选择独立模型、推理强度；先用 /fh-import 导入', 'provider/model [推理或 -]', async (state, input, signal) => {
      if (input) {
        const [id, effort, ...rest] = input.split(/\s+/)
        const ref = state.prefs.models?.find(item => fullName(item) === id)
        if (!ref || rest.length) throw Error('请先 /fh-import，再使用 /fh-model provider/model [推理或 -]。')
        const override = { ...ref, ...(effort && effort !== '-' && { reasoningEffort: effort }) }
        await state.configure(override, { ...state.prefs, override }, signal)
        state.agent.model.select(override)
      }
      if (state.error) throw state.error
      return [modelStatus(state), ...(state.prefs.models ?? []).map(fullName)].join('\n')
    })
    add('fh-follow', 'FreeHand · 恢复跟随 DSH 模型，不改宿主默认值', null, async (state, _, signal) => {
      const { provider, model, reasoningEffort } = state.agent.options
      const selected = provider && model ? { provider, model, ...(reasoningEffort && { reasoningEffort }) } : state.initial
      const next = { ...state.prefs }
      delete next.override
      await state.configure(selected, next, signal)
      state.agent.model.select(selected)
      return modelStatus(state)
    })
    add('fh-tools', 'FreeHand · 查看本会话实际可用工具及权限', null, state => {
      if (state.error) throw state.error
      const tools = ctx.tools.getAll(state.agent).map(t => t.name)
      return `${state.bash ? '微软 FreeHand 原版' : 'OMP 19.8.2'} · ${tools.length} 项 · ${ctx.sandboxPolicy.resolve({ session: state.agent.session }).mode}\n${tools.join('、')}`
    })
    add('fh-settings', 'FreeHand · 高级选项、实际值、按项修改或恢复默认', '键 [JSON 值或 reset]，例如 omp.read.defaultLimit 50', async (state, input, signal) => {
      const [, key, raw] = /^(\S*)(?:\s+([\s\S]+))?$/.exec(input)
      const model = fullName(state.agent.model.current())
      const local = ['temperature', 'max_output_tokens', 'context_window'].includes(key)
      if (raw !== undefined) {
        const next = structuredClone(state.prefs)
        const target = local ? ((next.controls ??= {})[model] ??= {}) : (next.values ??= {})
        if (raw === 'reset') delete target[key]
        else {
          let value
          try { value = JSON.parse(raw) } catch { throw Error('选项值必须是 JSON；字符串请加双引号，或填 reset 恢复默认。') }
          validate(key, value, state.bash)
          target[key] = value
        }
        await state.configure(state.agent.model.current(), next, signal)
      }
      if (state.error) throw state.error
      const current = values(state)
      const rows = Object.keys(current).filter(k => !key || k === key || k.startsWith(`${key}.`))
      if (!rows.length) throw Error('选项不存在或不适用于当前模式。')
      return ['FreeHand 高级设置 · * 为覆盖；温度、输出上限和窗口按模型保存。/fh-settings 键 JSON值 或 键 reset。',
        ...rows.map(k => `${Object.hasOwn(state.prefs.controls?.[model] ?? {}, k) || Object.hasOwn(state.prefs.values ?? {}, k) ? '* ' : ''}${k} = ${JSON.stringify(current[k])}`)].join('\n')
    })
    add('fh-context', 'FreeHand · 上下文自动摘要与阈值；关闭仍保留上游溢出兜底', 'on|off [阈值或 null] [预留] [近期保留]；reset', async (state, input, signal) => {
      const keys = ['compaction.enabled', 'compaction.threshold_tokens', 'compaction.reserve_tokens', 'compaction.keep_recent_tokens']
      if (input) {
        const next = structuredClone(state.prefs)
        const target = next.values ??= {}
        if (input === 'reset') for (const key of [...keys, 'compaction.model_overrides']) delete target[key]
        else {
          const [mode, ...numbers] = input.split(/\s+/)
          if (!['on', 'off'].includes(mode) || numbers.length > 3) throw Error('用法：/fh-context on|off [阈值或 null] [预留] [近期保留]，或 reset。')
          target[keys[0]] = mode === 'on'
          numbers.forEach((raw, index) => {
            const n = raw === 'null' ? null : Number(raw)
            validate(keys[index + 1], n, state.bash)
            target[keys[index + 1]] = n
          })
        }
        await state.configure(state.agent.model.current(), next, signal)
      }
      if (state.error) throw state.error
      const v = values(state)
      return `FreeHand 滚动摘要：${v[keys[0]] ? '开启' : '关闭（仍有溢出兜底）'} · 窗口 ${v.context_window ?? '模型默认'} · 阈值 ${v[keys[1]] ?? '窗口减预留'} · 预留 ${v[keys[2]]} · 近期保留 ${v[keys[3]]} tokens。\n/fh-compact 立即压缩 · /fh-context on 60000 16384 20000 · /fh-context reset`
    })
    add('fh-compact', 'FreeHand · 立即按上游算法压缩上下文，保留近期消息和调用配对', null, (state, _, signal) => state.compact(signal))
    add('dsh-full-freehand', 'FreeHand · 当前模型、会话用量、权限和设置入口', null, async state => {
      if (state.error) throw state.error
      const meta = await load(join(sessionRoot(state.agent.id), '.state', 'meta.json'))
      return [modelStatus(state), `调用 ${meta.model_calls ?? 0} 次 · 上下文 ${meta.last_context_tokens ?? 0} tokens · 工具调用 ${meta.tool_calls ?? 0} 次 · 权限 ${ctx.sandboxPolicy.resolve({ session: state.agent.session }).mode}`,
        '/fh-import 导入已有模型 · /fh-tools 工具列表 · /fh-context 压缩策略 · /fh-compact 立即摘要 · /fh-settings 高级选项',
        '续接或分叉会向当前模型发送历史；跨信任域请新建会话。停止不会撤回已发送的内容或回滚文件。'].join('\n')
    })
  })
}
