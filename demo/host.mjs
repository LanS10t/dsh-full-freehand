import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const windows = process.platform === 'win32'
// Equivalent to Desktop's bin/dsh.cmd, without a shell between the test and JSON-RPC.
function launcher() {
  if (process.env.DSH_BIN) return [process.env.DSH_BIN]
  if (!windows) return ['dsh']
  const root = process.env.DSH_DESKTOP_DIR
  if (!root) throw Error('请将 DSH_DESKTOP_DIR 设为 DeepSeek Harness 桌面安装目录，或用 DSH_BIN 指定 CLI 可执行文件。')
  return [join(root, 'DeepSeek Harness.exe'), '--expose-internals',
    join(root, 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')]
}

export function sandbox({ dependencies, bun } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ff-'))
  const dir = name => { const path = join(root, name); mkdirSync(path); return path }
  const cwd = dir('work'), home = dir('home'), temp = dir('temp')
  const env = { HOME: home, USERPROFILE: home, APPDATA: dir('app'), LOCALAPPDATA: dir('local'),
    TMPDIR: temp, TEMP: temp, TMP: temp, DSH_HOME: dir('dsh'), DSH_PRIMARY_RUNTIME: '',
    XDG_CONFIG_HOME: dir('config'), XDG_CACHE_HOME: dir('cache'), XDG_DATA_HOME: dir('data'),
    PNPM_HOME: dir('pnpm'), npm_config_cache: dir('npm'), CI: 'true', GIT_CONFIG_NOSYSTEM: '1',
    npm_config_userconfig: join(home, 'empty.npmrc'), npm_config_globalconfig: join(home, 'global.npmrc'),
    npm_config_registry: 'https://registry.npmjs.org/', GIT_CONFIG_GLOBAL: join(home, 'empty.gitconfig'),
    DSH_FF_SYNTHETIC: 'local-only', FREEHAND_HOME: dir('reference') }
  for (const key of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'LANG', 'SHELL', 'USERNAME', 'USER']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  if (bun) env.PATH = `${bun};${env.PATH}`
  const [exe, ...prefix] = launcher()
  const options = { cwd, env: { ...env, ...(prefix.length ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }, windowsHide: true }
  function cli(...args) {
    return execFileSync(exe, [...prefix, ...args], {
      ...options, encoding: 'utf8', timeout: 90000, maxBuffer: 10 << 20, stdio: ['ignore', 'pipe', 'pipe'],
    })
  }
  function install(file, profile = 'sdk-preset') {
    let target = resolve(file)
    if (dependencies && target.endsWith('.tgz')) {
      const unpacked = mkdtempSync(join(root, 'bundle-'))
      execFileSync('tar', ['-xzf', target, '-C', unpacked], options)
      target = join(unpacked, 'package')
      symlinkSync(resolve(dependencies), join(target, 'node_modules'), 'junction')
    }
    cli('plugin', '--profile', profile, 'add', target, ...(dependencies ? ['--offline'] : []), '--ignore-scripts')
    assert(existsSync(join(env.DSH_HOME, 'profiles', profile, 'package.json')))
  }
  function remove(name, profile = 'sdk-preset') { cli('plugin', '--profile', profile, 'remove', name) }
  function web(patches, port, open = false) {
    const overlay = join(root, 'web.yml')
    writeFileSync(overlay, JSON.stringify(patches))
    return spawn(exe, [...prefix, 'web', '--patch', overlay, ...open ? [] : ['--no-open'], '--host', '127.0.0.1', '--port', String(port)], options)
  }
  function sdk(patches, answer = () => ({ outcome: 'rejected' }), profile = 'sdk-preset', fixture = {}) {
    const overlay = join(root, 'overlay.yml')
    writeFileSync(overlay, JSON.stringify(patches))
    const child = spawn(exe, [...prefix, '--profile', profile, '--patch', overlay], { ...options, env: { ...options.env, ...fixture } })
    const events = [], pending = new Map()
    let id = 0, diagnostic = ''
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-3000) })
    const closed = once(child, 'close')
    function send(obj) { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n') }
    function call(method, params) {
      const key = ++id
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { child.kill(); reject(Error(`${method} timeout: ${diagnostic}`)) }, 45000)
        pending.set(key, data => {
          clearTimeout(timer)
          pending.delete(key)
          if (data.error) reject(Error(`${method}: ${data.error.message}; ${diagnostic}`))
          else resolve(data.result)
        })
        send({ id: key, method, params })
      })
    }
    createInterface({ input: child.stdout }).on('line', line => {
      const data = JSON.parse(line)
      if (!data.method) return pending.get(data.id)?.(data)
      events.push(data)
      if (data.id != null) send({ id: data.id, result: answer(data) })
    })
    child.once('close', code => {
      for (const reply of pending.values()) reply({ error: { message: `DSH exited ${code}` } })
    })
    return {
      call, events, diagnostic: () => diagnostic,
      initialize: (model = 'gpt-6-astra', provider = 'loopback') => call('initialize', { cwd, model, provider, approvalRequests: true }),
      async prompt(sessionId, text) {
        const start = events.length
        await call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }] })
        await call('session/wait', { sessionId })
        return events.slice(start).filter(e => e.params?.sessionId === sessionId).map(e => e.params.event).filter(Boolean)
      },
      async close() {
        if (child.exitCode !== null || child.signalCode) return
        try { await call('shutdown') } finally { child.stdin.end(); await closed }
      },
    }
  }
  return { root, cwd, env, cli, install, remove, sdk, web, dispose: () => rmSync(root, { recursive: true, force: true, maxRetries: 5 }) }
}

export async function loopback(respond) {
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const data of req) chunks.push(data)
    const body = JSON.parse(Buffer.concat(chunks))
    requests.push({ path: req.url, body })
    await respond(body, res, requests.length - 1, req.headers['x-freehand-fixture'])
  })
  let upgrades = 0
  server.on('upgrade', (_req, socket) => {
    upgrades++
    socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`
  const route = { api: 'openai-completions', baseURL, apiKeyEnv: 'DSH_FF_SYNTHETIC',
    models: [{ id: 'gpt-6-astra', contextWindow: 128000 }] }
  return { requests, baseURL, patch: { id: 'llm-pi-ai', config: { providers: { loopback: route } } },
    get upgrades() { return upgrades },
    close() { server.closeAllConnections(); server.close() } }
}
