import { lstat, mkdir, open, readdir, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'

const maxFiles = 256, maxBytes = 16 * 1024 * 1024

function destination(root, name) {
  // A spill name is data, never an absolute path, stream, device or traversal.
  if (typeof name !== 'string' || name.split('/').some(component => !component ||
    /[\\:\0]|[. ]$/.test(component) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(component))) {
    throw new Error('ODSH_ARTIFACT：非法会话文件名。')
  }
  return path.join(root, name)
}

function checkBudget(count, bytes) {
  if (count > maxFiles || bytes > maxBytes) throw new Error('ODSH_ARTIFACT：local:// 快照超过 256 文件或 16 MiB，请减少暂存输出。')
}

// Both paths run inside the already confined worker. No child-provided
// filename is ever opened in the DSH process. Restore before extensions start.
export async function restoreArtifacts(root, files) {
  let size = 0
  for (const [name, content] of files) {
    const file = destination(root, name)
    const bytes = Buffer.from(content, 'base64')
    checkBudget(files.length, size += bytes.length)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, bytes, { flag: 'wx', mode: 0o600 })
  }
}

// Only OMP publications paired with a known child transcript belong beside
// the journal. Do not persist unrelated files/logs from its parent directory.
export function publications(children) {
  return new Set(children.flatMap(([name]) => {
    if (!/^[\w.-]+\.jsonl$/.test(name)) throw new Error('Invalid OMP child id')
    const id = name.slice(0, -6)
    return [`${id}.md`, `${id}.json`]
  }))
}

export async function captureArtifacts(root, only) {
  const files = []
  let size = 0
  const scratch = await realpath(process.env.HOME)
  async function visit(dir, prefix) {
    const canonical = await realpath(dir)
    const relative = path.relative(scratch, canonical)
    if (path.isAbsolute(relative) || relative.startsWith('..') || !relative) throw new Error('ODSH_ARTIFACT：暂存目录不属于当前引擎。')
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const name = prefix + item.name
      if (only && !only.has(name)) continue
      const file = destination(root, name)
      if (item.isSymbolicLink()) throw new Error('ODSH_ARTIFACT：不保存符号链接。')
      if (item.isDirectory()) { await visit(file, name + '/'); continue }
      const info = await lstat(file)
      if (!info.isFile() || info.nlink !== 1) throw new Error('ODSH_ARTIFACT：仅支持无链接的普通文件。')
      checkBudget(files.length + 1, size += info.size)
      const handle = await open(file, 'r')
      try {
        const current = await handle.stat()
        if (current.ino !== info.ino || current.dev !== info.dev || current.size !== info.size) throw new Error('ODSH_ARTIFACT：文件正在变化。')
        files.push([name, await handle.readFile('base64')])
      } finally { await handle.close() }
    }
  }
  try { await lstat(root) } catch (error) {
    if (error.code === 'ENOENT') return files
    throw error
  }
  await visit(root, '')
  return files
}
