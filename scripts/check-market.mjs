// 只检查 Git 实物；市场不读取维护者工作区或已有 dist/。
import assert from 'node:assert/strict'
import { execFileSync, execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const name = 'dsh-full-freehand'
const repository = { type: 'git', url: `git+https://github.com/LanS10t/${name}.git` }
const patch = './cordis.patch.yml'

function stable(version) {
  assert(typeof version === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) &&
    version.split('.').every(n => Number.isSafeInteger(Number(n))), `要求稳定版本 X.Y.Z：${version}`)
}

export function checkRelease(previous, pkg, lock, rows) {
  for (const manifest of [previous, pkg]) {
    assert.equal(manifest.name, name, '不得更改市场包名')
    assert.deepEqual(manifest.repository, repository, '不得更改 Git 仓库')
    assert.equal(manifest.private, true, '保留 private: true')
    assert.equal(manifest.dsh?.bundle?.patch, patch, '组合包入口不符')
    stable(manifest.version)
  }
  assert(Bun.semver.order(pkg.version, previous.version) > 0, `候选 ${pkg.version} 必须高于基线 ${previous.version}`)
  assert.equal(lock.name, name)
  assert.equal(lock.version, pkg.version, '锁文件版本不同步')
  for (const key of ['name', 'version', 'dependencies', 'devDependencies', 'engines']) {
    assert.deepEqual(lock.packages[''][key], pkg[key], `锁文件根项 ${key} 不同步`)
  }
  for (const dependency of ['pi-agent-core', 'pi-ai', 'pi-coding-agent', 'pi-utils']) {
    const id = `@oh-my-pi/${dependency}`
    const version = pkg.dependencies[id]
    stable(version)
    assert.equal(version, pkg.dependencies['@oh-my-pi/pi-coding-agent'], `${id} 与 OMP SDK 版本不一致`)
    assert.equal(lock.packages[`node_modules/${id}`]?.version, version, `${id} 未精确锁定`)
  }
  function row(list, id, module) {
    const found = list.filter(r => r.id === id)
    assert.equal(found.length, 1, `必须有唯一的 ${id}`)
    assert.equal(found[0].name, module, `${id} 加载入口不符`)
    return found[0].config
  }
  row(rows, name, name)
  for (const id of [name, `${name}-bash`]) {
    const config = row(rows, `preset-${id}`, '@deepseek-ai/dsh-agent-preset')
    assert.equal(config.id, id, '预设 ID 不符')
    if (id === name) row(config.plugins, `${name}-omp`, `${name}/omp`)
    else row(row(config.plugins, `${name}-shell`, 'cordis:group'), `${name}-tool`, `${name}/tool`)
  }
}

if (import.meta.main) {
  const git = (...args) => execFileSync('git', args, { cwd: join(import.meta.dir, '..'), encoding: 'utf8' }).trim()
  const commit = ref => git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`)
  const base = commit(process.argv[2] ?? 'origin/main'), head = commit('HEAD')
  const previous = JSON.parse(git('show', `${base}:package.json`))
  const cwd = mkdtempSync(join(tmpdir(), 'fh-market-'))
  const read = file => readFileSync(join(cwd, file), 'utf8')
  try {
    const archive = join(cwd, 'source.tar')
    git('archive', '--format=tar', `--output=${archive}`, head)
    execFileSync('tar', ['-xf', archive], { cwd })
    const pkg = JSON.parse(read('package.json'))
    checkRelease(previous, pkg, JSON.parse(read('package-lock.json')), Bun.YAML.parse(read(patch)).flatMap(p => p.insert ?? []))
    const bash = read('src/bash.json')
    execFileSync('python', ['-I', '-B', 'scripts/build.py'], { cwd, stdio: 'inherit' })
    assert.equal(read('src/bash.json'), bash, 'Git 内的 Bash 声明已过期，先运行 npm run build 并提交')
    execFileSync('node', ['--input-type=module', '-e', `for (const s of ['', '/omp', '/tool']) await import('${name}' + s)`], { cwd })
    const [pack] = JSON.parse(execSync('npm pack --prefix . --offline --ignore-scripts --json --pack-destination dist', {
      cwd, encoding: 'utf8', env: { ...process.env, npm_config_cache: join(cwd, '.cache'),
        npm_config_userconfig: join(cwd, 'empty.npmrc'), npm_config_globalconfig: join(cwd, 'global.npmrc') },
    }))
    const packed = new Set(pack.files.map(f => f.path))
    const required = [patch.slice(2), 'icon.svg', 'README.md', 'README.en.md', 'LICENSE', 'LICENSE-MIT-legacy', 'NOTICE',
      'src/driver.py', 'src/omp/worker.mjs', 'src/omp/runtime.mjs', 'src/omp/LICENSE', 'src/omp/LICENSE-MIT', 'src/omp/NOTICE']
    for (const dir of ['src', 'vendor', 'locale']) {
      for (const entry of readdirSync(join(cwd, dir), { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) required.push(join(entry.parentPath, entry.name).slice(cwd.length + 1).replaceAll('\\', '/'))
      }
    }
    for (const file of required) assert(packed.has(file), `Git 快照打包缺少 ${file}`)
    const sha = createHash('sha256').update(readFileSync(join(cwd, 'dist', pack.filename))).digest('hex')
    console.log(`${name}: ${previous.version} (${base}) → ${pkg.version} (${head})\n${pack.filename} SHA256 ${sha}`)
  } finally { rmSync(cwd, { recursive: true, force: true }) }
}
