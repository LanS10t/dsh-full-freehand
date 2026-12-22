import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { commands, home, sessions } from './settings.mjs'
import { engines, execute } from './omp/channel.mjs'
import { journal } from './omp/journal.mjs'
import { registerDispatcher } from './omp/dispatch.mjs'
import { childReply } from './adapter.mjs'

export const name = 'dsh-full-freehand-omp'
export const inject = ['tools', 'sandboxPolicy', 'llm']

// Register at preset scope so an Agent's allow/deny masks still apply. Only the
// exact SDK definitions can be captured in a model ToolStep, never a host peer.
export function apply(ctx) {
  commands(ctx)
  const entries = agent => sessions.get(agent)?.catalog?.entries
  ctx.tools.include({
    get: (name, agent) => entries(agent)?.get(name) ?? sessions.get(agent)?.pending?.get(name),
    getAll: agent => [...entries(agent)?.values() ?? []],
  })
  let root
  ctx.tools.setRoot({
    include(source) { root = source; return () => { root = undefined } },
    get(name, agent) {
      const entry = entries(agent)?.get(name)
      // Only the guarded, single-use nested dispatch may consult a policy peer.
      if (!entry && !sessions.get(agent)?.pending?.has(name)) return
      const visible = root.get(name, agent)
      return !entry || visible === entry ? visible : undefined
    },
    getAll(agent) { return [...entries(agent)?.values() ?? []].filter(t => root.get(t.name, agent) === t) },
  })
}

function bunPath(configured) {
  const candidates = configured ? [configured] : (process.env.PATH ?? '').split(delimiter)
    .filter(isAbsolute).map(dir => join(dir, process.platform === 'win32' ? 'bun.exe' : 'bun'))
  for (const file of candidates) {
    if (!isAbsolute(file)) continue
    try {
      accessSync(file, constants.X_OK)
      if (statSync(file).isFile()) return file
    } catch { /* continue through PATH */ }
  }
  throw Error('FreeHand：需要 Bun ≥1.4.4，请在插件配置中填写 bun 可执行文件绝对路径。')
}

export function toolEngines(ctx) {
  const active = new Map()
  const pool = engines(ctx, active)
  const dispatch = registerDispatcher(ctx, agent => sessions.get(agent))
  return state => {
    const { agent, profile } = state
    state.pending = new Map()
    let current
    async function operation(config, operation, signal) {
      if (active.has(agent)) throw Error('FreeHand：上一次工具操作尚未完成。')
      const controller = new AbortController()
      active.set(agent, controller)
      const lifetime = AbortSignal.any([controller.signal, signal])
      try {
        const policy = ctx.sandboxPolicy.resolve({ session: agent.session })
        if (!isDeepStrictEqual(config.policy, policy)) throw Error('DSH 权限已变化，请重新发起工具调用。')
        const log = await journal(config, agent, policy.workspaceRoot)
        await log.begin()
        const request = { operation, model: config.model, settings: config.settings,
          interactive: !!ctx.get('userQuestions'), snapshot: pool.live(agent) ? undefined : log.snapshot }
        let result
        for await (const frame of execute(ctx, agent, config, request, lifetime, dispatch, log, pool,
          (frame, signal) => childReply(ctx, state, frame, signal))) {
          if (frame.type === 'snapshot') await log.save(frame.text)
          else if (frame.type === 'catalog' || frame.type === 'result') result = frame
          else throw Error('FreeHand：工具通道收到未知响应。')
        }
        if (!result) throw Error('FreeHand：工具进程没有返回结果。')
        return result
      } finally { active.delete(agent) }
    }
    function definition(spec) {
      return { ...spec, host: 'bound',
        output: { schema: { type: 'array', items: {} }, render: (_, content) => content },
        async execute(args, exec) {
          const turn = state.turn
          if (exec.agent !== agent || exec.host || !turn || turn.callId !== exec.callId || turn.call?.name !== spec.name ||
              !isDeepStrictEqual(args, turn.call.args)) throw Error('FreeHand：未绑定或已改变的工具参数。')
          turn.call = undefined
          const signal = AbortSignal.any([exec.signal, turn.signal])
          const result = await operation(current, { kind: 'invoke', id: exec.callId, name: spec.name, args }, signal)
          const blocks = []
          for (const part of result.content) {
            if (part.type === 'text') blocks.push({ type: 'text', text: part.text })
            else if (part.type === 'image') {
              const attachment = await ctx.attachments.saveImage({ mediaType: part.mimeType, data: Buffer.from(part.data, 'base64') })
              blocks.push({ type: 'image', attachment })
            } else throw Error(`FreeHand：DSH 不支持的工具结果类型 ${part.type}`)
          }
          if (result.isError) throw Error(blocks.map(block => block.text).filter(Boolean).join('\n') || 'OMP 工具执行失败')
          return blocks
        },
      }
    }
    return {
      async prepare(config, selection, info, signal) {
        const policy = ctx.sandboxPolicy.resolve({ session: agent.session })
        const model = { id: selection.model, name: info.name ?? selection.model, input: info.inputModalities ?? ['text'],
          reasoning: !!info.reasoning, contextWindow: config.options.context_window ?? info.context?.contextWindow ?? 128000,
          maxTokens: config.options.max_output_tokens ?? info.defaultMaxTokens ?? 8192,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
        const candidate = { model, provider: selection.provider, settings: config.omp, policy,
          bun: bunPath(config.bun), approvalTools: config.approvalTools ?? [], profile,
          stateDir: join(home, 'omp', encodeURIComponent(profile)) }
        if (isDeepStrictEqual(current, candidate) && pool.live(agent)) return state.catalog
        if (current) await pool.drop(agent)
        const result = await operation(candidate, { kind: 'catalog' }, signal)
        const entries = new Map(result.tools.map(spec => {
          const previous = state.catalog?.entries.get(spec.name)
          return [spec.name, previous?.description === spec.description && isDeepStrictEqual(previous.parameters, spec.parameters)
            ? previous : definition(spec)]
        }))
        if (!entries.size || entries.size !== result.tools.length) throw Error('FreeHand：OMP 工具目录为空或有重名。')
        return { candidate, entries, values: result.values }
      },
      publish(catalog) {
        current = catalog.candidate
        ctx.emit('tools/change')
      },
      changed: () => !pool.live(agent) || !isDeepStrictEqual(current?.policy, ctx.sandboxPolicy.resolve({ session: agent.session })),
      dispose: () => pool.drop(agent),
    }
  }
}
