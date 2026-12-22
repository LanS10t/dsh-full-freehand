// Interactive smoke in a new temporary web profile. Ctrl+C disposes the server and all synthetic state.
import { sandbox, loopback } from './host.mjs'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import manifest from '../package.json' with { type: 'json' }
const file = resolve(process.argv[2] || `dist/${manifest.name}-${manifest.version}.tgz`)
const box = sandbox()
const m = await loopback((body, res, i) => {
  const task = body.messages?.findLastIndex(x => x.role === 'user' && !String(x.content).startsWith('[harness]')) ?? -1
  const query = JSON.stringify(body.messages?.[task]?.content || '')
  const last = body.messages?.slice(task + 1).findLast(x => x.role === 'tool')
  let command = 'wc -l sample.txt', description = '统计示例文件行数'
  if (query.includes('缺失文件')) { command = 'wc -l absent.txt'; description = '验证非零退出' }
  if (query.includes('拒绝测试')) { command = 'printf denied > denied.txt'; description = '拒绝测试，请选择拒绝' }
  if (query.includes('长命令')) { command = 'printf started > started.txt; sleep 25; printf finished > finished.txt'; description = '等待 25 秒，期间可点击停止' }
  const title = !body.tools?.length
  const omp = body.tools?.some(t => t.function.name === 'read')
  let summary
  if (title) summary = '本地演示'
  else if (query.includes('恢复核对')) summary = '已继续本地会话。'
  else if (last) {
    if (omp ? /red[\s\S]*green[\s\S]*blue/.test(last.content) : /^\s*3\s+sample\.txt/m.test(last.content)) summary = '示例文件共有 3 行。'
    else if (last.content.includes('approval')) summary = '没有批准，命令未执行。'
    else summary = last.content.includes('[exit 0,') ? '命令执行成功。' : '命令未成功，请展开终端卡核对退出码。'
  }
  const delta = summary ? { content: summary } : { tool_calls: [{ index: 0, id: `sample${i}`, type: 'function',
    function: omp ? { name: 'read', arguments: JSON.stringify({ path: query.includes('缺失文件') ? 'absent.txt' : 'sample.txt' }) }
      : { name: 'bash', arguments: JSON.stringify({ command, description }) } }] }
  const chunk = { id: `sample-${i}`, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: summary ? 'stop' : 'tool_calls' }],
    usage: { prompt_tokens: 500, completion_tokens: 20 } }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
})
let child
try {
  writeFileSync(join(box.cwd, 'sample.txt'), 'red\ngreen\nblue\n')
  const workspace = join(box.env.HOME, 'Documents', 'deepseek-harness', 'default-workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'sample.txt'), 'red\ngreen\nblue\n')
  box.install(file, 'web')
  child = box.web([m.patch, { id: 'agent-default-model', config: { provider: 'loopback', model: 'gpt-6-astra' } }], 0, !process.send)
  if (process.send) process.on('message', msg => { if (msg === 'close') child.kill() })
  process.once('SIGINT', () => child.kill())
  process.once('SIGTERM', () => child.kill())
  console.log(`临时默认工作区：${workspace}。选择「FreeHand · OMP 原生工具」和 loopback / gpt-6-astra，发送「统计 sample.txt」。`)
  console.log('仅连接本机。若出现审批，先核对目录与命令；Windows Git Bash 可能需要仅本次完整访问。Ctrl+C 删除演示会话。')
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => {
    const address = data.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
    const login = data.toString().match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/)?.[0]
    if (login) process.send?.({ login, cwd: workspace })
    if (address) console.log(address)
  })
  await once(child, 'close')
} finally {
  m.close()
  box.dispose()
  if (process.connected) process.disconnect()
}
