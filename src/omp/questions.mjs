// OMP parses the HTML form, validates each field and builds the final answer.
// DSH owns each human interaction, including withdrawal and client lifetime.
import { randomUUID } from 'node:crypto'

export function questionUI(send, actions) {
  async function ask(question, choices, options) {
    const id = randomUUID()
    const answer = Promise.withResolvers()
    const signal = options?.signal
    signal?.throwIfAborted()
    const cancel = () => {
      send({ type: 'withdraw', id })
      answer.reject(signal.reason)
    }
    actions.set(id, answer)
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      send({ type: 'question', id, question, choices })
      const response = await answer.promise
      if (response.error) throw new Error(response.error)
      return response.value
    } finally {
      signal?.removeEventListener('abort', cancel)
      actions.delete(id)
    }
  }
  return {
    select: ask,
    input: (question, _, options) => ask(question, undefined, options),
    editor: (question, _, options) => ask(question, undefined, options),
    confirm: async (title, message, options) => await ask(`${title}\n${message}`, ['拒绝', '同意'], options) === '同意',
  }
}

export async function askUser(ctx, agent, signal, frame, send) {
  const { id, question, choices } = frame
  try {
    const { answers } = await ctx.userQuestions.ask({
      agent, signal, questions: [{ id, question, options: choices?.map(label => ({ label })) }],
    })
    const answer = answers.find(item => item.id === id)
    const value = answer?.selected[0] ?? answer?.custom
    if (typeof value !== 'string' || choices && !choices.includes(value)) throw new Error('Invalid answer')
    send({ type: 'answer', value, id })
  } catch (error) {
    const code = /^[A-Z_]+$/.test(error.code) ? error.code : 'INVALID_ANSWER'
    send({ type: 'answer', error: `DSH 未取得有效回答，未使用默认选项。(${code})`, id })
  }
}
