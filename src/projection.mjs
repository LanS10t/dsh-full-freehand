import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// Private provider state is never sourced from the workspace. Only the editable items cross it.
export class Projection {
  constructor(ctx, agent, signal, cwd, id) {
    this.ctx = ctx
    this.session = agent.session
    this.cwd = cwd
    this.signal = signal
    this.dir = join(cwd, '.dsh-full-freehand', id)
    this.file = join(this.dir, 'transcript.json')
  }
  policy() { return this.ctx.sandboxPolicy.resolve({ session: this.session }) }
  async target(path) {
    const { fs } = this.ctx
    const options = { cwd: this.cwd, signal: this.signal }
    if (path.startsWith('file:')) path = fileURLToPath(path)
    let current = this.cwd
    const local = relative(this.cwd, resolve(this.cwd, path))
    if (isAbsolute(local)) throw Error('dsh-full-freehand: outside volume')
    for (const part of local.split(sep)) {
      if (part === '..') throw Error('dsh-full-freehand: outside workspace')
      current = join(current, part)
      if ((await fs.lstat(current, options, this.signal))?.type === 'symlink') throw Error('dsh-full-freehand: symlink')
    }
    const root = await fs.resolve(this.cwd, options)
    const target = await fs.resolve(path, options)
    if (!fs.contains(root, target)) throw Error('dsh-full-freehand: outside workspace')
    return target
  }
  async write(path, text) {
    const target = await this.target(path)
    await this.ctx.fs.writeText(target, text, undefined, this.signal, this.policy())
  }
  async exchange(packet) {
    const { fs } = this.ctx
    if (packet.kind === 'image') {
      try {
        const data = await fs.readBytes(await this.target(packet.path), this.signal, packet.limit)
        return { data: Buffer.from(data).toString('base64') }
      } catch { return {} }
    }
    if (this.policy().mode === 'read-only') return {}
    if (packet.kind === 'publish') {
      if (!this.initialized) {
        await this.write(join(this.dir, '.gitignore'), '*\n')
        this.initialized = true
      }
      await this.write(this.file, packet.text)
      return { written: true }
    } else {
      const file = await this.target(this.file)
      if (await fs.stat(file, this.signal)) return { text: await fs.readText(file, this.signal) }
    }
    return {}
  }
}
