// When evidence may be used: failures, interruptions, damaged or stale stores and unsupported setups.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

const root = join(import.meta.dirname, '..')
const bin = join(root, 'bin.js')
const env = { ...process.env, NO_COLOR: '1', CI: '', NODE_TEST_CONTEXT: '' }
const dirs = []
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

function put(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
}

// Fixtures live inside the repo so that they resolve its vitest.
function project(files, { base = join(root, '.tmp'), prefix = 'p-', cwd = '.' } = {}) {
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, prefix))
  dirs.push(dir)
  put(dir, { 'package.json': '{"type":"module"}', [join(cwd, 'vitest.config.js')]: 'export default {}\n', ...files })
  const at = join(dir, cwd)
  // beside the project, since a file that appears in it makes vitest-narrow compile everything again
  const log = `${dir}.log`
  dirs.push(log)
  const ran = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').sort() : [])
  // Vitest's caches and our recordings
  const stored = (name) => readdirSync(at, { recursive: true }).filter((f) => basename(f) === name).map((f) => join(at, f))

  return {
    dir,
    ran,
    stored,
    write: (name, text) => put(dir, { [name]: text }),
    edit(name, from, to) {
      const text = readFileSync(join(dir, name), 'utf8')
      assert.ok(text.includes(from), `${name} has no ${from}`)
      put(dir, { [name]: text.replace(from, to) })
    },
    remove: (name) => rmSync(join(dir, name)),
    run(from = at) {
      rmSync(log, { force: true })
      const result = spawnSync(process.execPath, [bin], { cwd: from, encoding: 'utf8', env: { ...env, RAN_LOG: log }, timeout: 90_000 })
      const out = result.stdout + result.stderr
      return { out, status: result.status, ran: ran(), summary: out.match(/^vitest-narrow: \d.*$/m)?.[0] }
    },
    // runs until `ready` holds, then signals the command
    async interrupt(signal, ready) {
      rmSync(log, { force: true })
      // its own process group, so that the workers a killed command leaves behind can be stopped
      const child = spawn(process.execPath, [bin], { cwd: at, env: { ...env, RAN_LOG: log }, stdio: 'ignore', detached: true })
      const exited = new Promise((resolve) => child.on('exit', (code, by) => resolve(by ?? code)))
      try {
        for (let waited = 0; !ready(); waited += 50) {
          assert.ok(waited < 60_000 && child.exitCode === null, `not interrupted mid-run: ${ran()}`)
          await sleep(50)
        }
        child.kill(signal)
        return await exited
      } finally {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {}
      }
    },
  }
}

// a test file that logs that it ran
const spec = (name, imports, body) => `import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { expect, test } from 'vitest'
${imports}
appendFileSync(process.env.RAN_LOG, '${name}\\n')
test('${name}', async () => {
  ${body}
}, 60_000)
`

const MATH = `export function add(a, b) {
  return a + b
}
export function mul(a, b) {
  return a * b
}
export function unused(a) {
  return a
}
`

const math = (files = {}, options) =>
  project(
    {
      'src/math.js': MATH,
      'add.test.js': spec('add', "import { add } from './src/math.js'", 'expect(add(2, 3)).toBe(5)'),
      'mul.test.js': spec('mul', "import { mul } from './src/math.js'", 'expect(mul(2, 3)).toBe(6)'),
      'other.test.js': spec('other', '', 'expect(1).toBe(1)'),
      ...files,
    },
    options,
  )

const ALL = ['add', 'mul', 'other']
const unexecuted = (p, to = 'return a + 0\n') => p.edit('src/math.js', 'return a\n', to)

test('a failed file runs until it passes, however it failed and whatever Vitest remembers', () => {
  const load = "import { appendFileSync } from 'node:fs'\nimport { test } from 'vitest'\nappendFileSync(process.env.RAN_LOG, 'load\\n')\nawait import('./src/broken.js')\ntest('load', () => {})\n"
  const p = math({ 'load.test.js': load, 'src/broken.js': "throw new Error('no')\n" })
  p.edit('src/math.js', 'a * b', 'a + b')
  assert.deepEqual(p.run().ran, ['add', 'load', 'mul', 'other'])
  unexecuted(p)
  for (const what of ['after an unrelated edit', 'with no edit']) {
    const result = p.run()
    assert.deepEqual(result.ran, ['load', 'mul'], `${what}\n${result.out}`)
    assert.equal(result.status, 1, what)
  }
  // without its results cache Vitest no longer selects the failed files
  p.stored('results.json').forEach((file) => rmSync(file))
  assert.deepEqual(p.run().ran, ['load', 'mul'])
  p.stored('results.json').forEach((file) => writeFileSync(file, '{'))
  assert.deepEqual(p.run().ran, ['load', 'mul'])
  p.edit('src/math.js', 'a + b\n}\nexport function unused', 'a * b\n}\nexport function unused')
  p.write('src/broken.js', '')
  const fixed = p.run()
  assert.deepEqual(fixed.ran, ['load', 'mul'], fixed.out)
  assert.equal(fixed.status, 0)
  assert.deepEqual(p.run().ran, [])
})

test('an error outside any test keeps the file owed', () => {
  const p = math({ 'late.test.js': spec('late', '', "setTimeout(() => { if (!existsSync('ok')) throw new Error('late') })\n  await new Promise((r) => setTimeout(r, 50))") })
  assert.equal(p.run().status, 1)
  const again = p.run()
  assert.deepEqual(again.ran, ['late'], again.out)
  p.write('ok', '')
  assert.equal(p.run().status, 0)
  assert.deepEqual(p.run().ran, [])
})

test('new and edited test files run', () => {
  const p = math()
  p.run()
  p.write('new.test.js', spec('new', '', ''))
  p.edit('other.test.js', 'toBe(1)', 'toBe(0 + 1)')
  unexecuted(p)
  const result = p.run()
  assert.deepEqual(result.ran, ['new', 'other'], result.out)
  assert.equal(result.summary, 'vitest-narrow: 2 test files run, 2 removed, 0 source files fell back')
})

for (const signal of ['SIGINT', 'SIGKILL']) {
  test(`after ${signal} mid-run, unfinished files run and other recordings survive`, async () => {
    const p = math({
      'slow.test.js': spec('slow', "import { add } from './src/math.js'", "add(1, 1)\n  if (existsSync('hang')) await new Promise((r) => setTimeout(r, 50_000))"),
    })
    p.run()
    p.edit('src/math.js', 'a + b', 'b + a')
    p.write('hang', '')
    const vitestCache = () => ['dependencies.json', 'results.json'].flatMap(p.stored).map((file) => readFileSync(file, 'utf8'))
    const before = vitestCache()
    assert.equal(before.length, 2)
    const ended = await p.interrupt(signal, () => p.ran().length === 2)
    assert.equal(ended, signal === 'SIGINT' ? 130 : 'SIGKILL')
    assert.deepEqual(vitestCache(), before)

    // even with the edit undone, when the old recordings would match again
    p.remove('hang')
    p.edit('src/math.js', 'b + a', 'a + b')
    unexecuted(p)
    const next = p.run()
    assert.deepEqual(next.ran, ['add', 'slow'], next.out)
    // mul and other were not part of the interrupted run
    assert.equal(next.summary, 'vitest-narrow: 2 test files run, 1 removed, 0 source files fell back')
    assert.deepEqual(p.run().ran, [])
  })
}

test('a first run that is killed leaves every file to run', async () => {
  const p = math({ 'slow.test.js': spec('slow', '', "if (existsSync('hang')) await new Promise((r) => setTimeout(r, 50_000))") })
  p.write('hang', '')
  await p.interrupt('SIGKILL', () => p.ran().length === 4)
  p.remove('hang')
  assert.deepEqual(p.run().ran, ['add', 'mul', 'other', 'slow'])
})

test('files cut off by bail run again', () => {
  const p = math({ 'vitest.config.js': 'export default { test: { bail: 1, fileParallelism: false } }\n' })
  p.run()
  p.edit('src/math.js', 'a + b', 'a - b')
  p.edit('src/math.js', 'a * b', 'b * a')
  assert.equal(p.run().status, 1)
  p.edit('src/math.js', 'a - b', 'a + b')
  p.edit('src/math.js', 'b * a', 'a * b')
  const result = p.run()
  assert.deepEqual(result.ran, ['add', 'mul'], result.out)
  assert.equal(result.status, 0)
})

test('an edit made while the run is in progress is picked up by the next run', () => {
  const p = math({
    'writer.test.js': spec('writer', "import { add } from './src/math.js'", "add(1, 1)\n  if (existsSync('edit')) writeFileSync('src/math.js', `export function add(a, b) {\\n  return 0\\n}\\nexport function mul(a, b) {\\n  return a * b\\n}\\n`)"),
    'vitest.config.js': 'export default { test: { fileParallelism: false } }\n',
  })
  p.write('edit', '')
  p.run()
  p.remove('edit')
  const next = p.run()
  assert.deepEqual(next.ran, ['add', 'mul', 'writer'], next.out)
})

test('missing or damaged recordings run every file', () => {
  const p = math()
  p.run()
  const damage = {
    missing: (file) => rmSync(file),
    truncated: (file) => writeFileSync(file, readFileSync(file, 'utf8').slice(0, -20)),
    'altered but still parseable': (file) => writeFileSync(file, readFileSync(file, 'utf8').replace('"ran":["', '"ran":["x')),
    garbage: (file) => writeFileSync(file, 'null\n'),
  }
  for (const [what, harm] of Object.entries(damage)) {
    const [file] = p.stored('vitest-narrow.json')
    harm(file)
    const result = p.run()
    assert.deepEqual(result.ran, ALL, `${what}\n${result.out}`)
    assert.equal(result.status, 0, what)
  }
  for (const name of ['dependencies.json', 'results.json']) {
    p.stored(name).forEach((file) => writeFileSync(file, '{"version":'))
    unexecuted(p, name === 'results.json' ? 'return a\n\n' : 'return a + 0\n')
    const result = p.run()
    assert.equal(result.status, 0, `${name}\n${result.out}`)
    // with intact recordings, a damaged results cache alone adds nothing: the unexecuted edit still runs nothing
    assert.deepEqual(result.ran, name === 'dependencies.json' ? ALL : [], result.out)
    p.edit('src/math.js', name === 'results.json' ? 'return a\n\n' : 'return a + 0\n', 'return a\n')
    p.run()
  }
})

test('recordings older or newer than Vitest’s caches never remove a file that needs to run', () => {
  const p = math()
  p.run()
  const copy = (names) => names.flatMap(p.stored).map((file) => [file, readFileSync(file)])
  const restore = (files) => files.forEach(([file, data]) => writeFileSync(file, data))
  const oldOurs = copy(['vitest-narrow.json'])
  const oldVitest = copy(['dependencies.json', 'results.json'])

  // add() now also reaches unused(), and both stores record it
  p.edit('src/math.js', 'return a + b', 'return unused(a) + b')
  p.run()
  const newOurs = copy(['vitest-narrow.json'])
  restore(oldOurs)
  unexecuted(p)
  assert.ok(p.run().ran.includes('add'), 'older recordings')

  restore(newOurs)
  restore(oldVitest)
  p.edit('src/math.js', 'return a + 0\n', 'return a + 1 - 1\n')
  assert.ok(p.run().ran.includes('add'), 'newer recordings')
})

test('changes that alter what an unchanged file means discard its recordings', () => {
  const p = project({
    'package-lock.json': '{"lockfileVersion":3}',
    'tsconfig.json': '{"compilerOptions":{}}',
    'src/util/index.js': 'export function util() {\n  return 1\n}\n',
    'src/math.js': MATH,
    'add.test.js': spec('add', "import { add } from './src/math.js'\nimport { util } from './src/util'", 'expect(add(util(), 1)).toBe(2)'),
    'other.test.js': spec('other', '', ''),
  })
  p.run()
  const changes = {
    lockfile: () => p.write('package-lock.json', '{"lockfileVersion":3,"packages":{}}'),
    'package.json dependencies': () => p.write('package.json', '{"type":"module","dependencies":{}}'),
    'a new nested package.json': () => p.write('src/package.json', '{"type":"module"}'),
    'an install that keeps the lockfile': () => p.write('node_modules/.package-lock.json', '{}'),
    tsconfig: () => p.write('tsconfig.json', '{"compilerOptions":{"strict":true}}'),
  }
  let n = 0
  for (const [what, change] of Object.entries(changes)) {
    change()
    // an edit nothing executed, so that Vitest selects the file and only trust can keep it
    p.edit('src/math.js', n ? `return a + ${n}\n` : 'return a\n', `return a + ${++n}\n`)
    const result = p.run()
    assert.deepEqual(result.ran, ['add'], `${what}\n${result.out}`)
  }
  p.edit('src/math.js', `return a + ${n}\n`, 'return a\n')
  assert.deepEqual(p.run().ran, [])
  // the import of './src/util' now resolves to the new file
  p.write('src/util.js', 'export function util() {\n  return 1\n}\n')
  p.edit('src/math.js', 'return a\n', 'return a + 0\n')
  const result = p.run()
  assert.deepEqual(result.ran, ['add'], result.out)
})

test('a version bump or a pnpm reinstall of the same packages keeps recordings', () => {
  const p = project({ 'package.json': '{"type":"module","version":"1.0.0"}', 'src/math.js': MATH, 'other.test.js': spec('other', "import { mul } from './src/math.js'", 'expect(mul(2, 3)).toBe(6)') })
  p.write('node_modules/.modules.yaml', 'prunedAt: 1\n')
  p.write('node_modules/.pnpm/lock.yaml', 'packages: 1\n')
  p.run()
  p.write('package.json', '{"type":"module","version":"1.0.1"}')
  p.write('node_modules/.modules.yaml', 'prunedAt: 2\n')
  p.edit('src/math.js', 'return a\n', 'return a + 0\n')
  assert.deepEqual(p.run().ran, [])
  p.write('node_modules/.pnpm/lock.yaml', 'packages: 2\n')
  p.edit('src/math.js', 'return a + 0\n', 'return a\n')
  assert.deepEqual(p.run().ran, ['other'])
})

test('recordings from another Vitest or Node version are not used', () => {
  const p = math()
  p.run()
  let n = 0
  for (const key of ['vitest', 'node']) {
    const [file] = p.stored('vitest-narrow.json')
    const body = readFileSync(file, 'utf8').split('\n')[1].replaceAll(new RegExp(`"${key}":"[^"]+"`, 'g'), `"${key}":"0"`)
    writeFileSync(file, `${createHash('sha1').update(body).digest('base64')}\n${body}`)
    p.edit('src/math.js', n ? `return a + ${n}\n` : 'return a\n', `return a + ${++n}\n`)
    const result = p.run()
    assert.deepEqual(result.ran, ['add', 'mul'], `${key}\n${result.out}`)
  }
})

test('unsupported setups say why and use the baseline selection', () => {
  const provider = `export default { getProvider: () => ({ name: 'custom', initialize() {}, resolveOptions: () => ({ enabled: true, reporter: [], clean: false, reportsDirectory: '.cov' }), clean() {}, onAfterSuiteRun() {}, generateCoverage() {}, reportCoverage() {} }), startCoverage() {}, takeCoverage() {}, stopCoverage() {} }\n`
  const setups = {
    'coverage is enabled': "{ coverage: { enabled: true, provider: 'custom', customProviderModule: './provider.js' } }",
    'watch mode is set in config': '{ watch: true }',
    'sharding is set in config': "{ shard: '1/2' }",
    'a test-name filter is set in config': "{ testNamePattern: 'add|mul|other' }",
    '`isolate: false`': '{ isolate: false }',
  }
  setups['a test-name filter is set in config '] = "{ tags: [{ name: 'x' }], tagsFilter: ['!x'] }"
  for (const [why, config] of Object.entries(setups)) {
    const p = math({ 'provider.js': provider, 'vitest.config.js': `export default { test: ${config} }\n` })
    p.run()
    unexecuted(p)
    const result = p.run()
    assert.ok(result.out.includes(`not narrowing this project (${why.trim()}`), `${why}\n${result.out}`)
    // Vitest records no dependencies for a name-filtered run, so its own selection stays everything
    assert.deepEqual(result.ran, why.includes('filter') ? ALL : ['add', 'mul'], `${why}\n${result.out}`)
    assert.equal(result.status, 0, `${why}\n${result.out}`)
  }
})

test('type-checking test files are not narrowed, and say so', () => {
  const p = math({
    'checker.js': "#!/usr/bin/env node\n",
    'types.test-d.ts': "import { test } from 'vitest'\ntest('types', () => {})\n",
    'vitest.config.js': "export default { test: { typecheck: { enabled: true, checker: './checker.js' } } }\n",
  })
  spawnSync('chmod', ['+x', join(p.dir, 'checker.js')])
  const result = p.run()
  assert.match(result.out, /not narrowing type-checking tests, using the baseline selection/)
  assert.deepEqual(result.ran, ALL, result.out)
})

test('`cache: false` stops with a reason', () => {
  const p = math({ 'vitest.config.js': 'export default { test: { cache: false } }\n' })
  const result = p.run()
  assert.match(result.out, /stopped: `cache: false` is set/)
  assert.deepEqual(result.ran, [])
  assert.equal(result.status, 1)
})

test('an older Vitest stops with its version before anything else is imported', () => {
  const p = project({
    'node_modules/vitest/package.json': '{"name":"vitest","version":"5.0.9","type":"module","exports":{"./package.json":"./package.json","./node":"./node.js"}}',
    'node_modules/vitest/node.js': '',
    'node_modules/vitest-narrow/package.json': '{"type":"module"}',
    'node_modules/vitest-narrow/bin.js': readFileSync(bin, 'utf8'),
  })
  const result = spawnSync(process.execPath, ['node_modules/vitest-narrow/bin.js'], { cwd: p.dir, encoding: 'utf8', env })
  assert.equal(result.stderr.trim(), 'vitest-narrow: stopped: Vitest 5.0.9 is not supported, 5.1 or later is required')
  assert.equal(result.status, 1)
})

function narrows(p, from, src = 'src/math.js') {
  const first = p.run(from)
  assert.deepEqual(first.ran, ALL, first.out)
  p.edit(src, 'a + b', 'b + a')
  const result = p.run(from)
  assert.deepEqual(result.ran, ['add'], result.out)
}

test('narrows in a folder that is not a git repository and has spaces in its path', () => {
  const p = math({}, { base: tmpdir(), prefix: 'vitest narrow ' })
  symlinkSync(join(root, 'node_modules'), join(p.dir, 'node_modules'))
  assert.notEqual(spawnSync('git', ['rev-parse'], { cwd: p.dir }).status, 0)
  narrows(p)
})

test('narrows from a symlinked project root', () => {
  const p = math()
  const link = `${p.dir}-link`
  symlinkSync(p.dir, link)
  dirs.push(link)
  narrows(p, link)
})

test('narrows through a symlinked source folder', () => {
  const p = math()
  const real = realpathSync(mkdtempSync(join(root, '.tmp', 'shared-')))
  dirs.push(real)
  put(real, { 'math.js': MATH })
  rmSync(join(p.dir, 'src'), { recursive: true })
  symlinkSync(real, join(p.dir, 'src'))
  narrows(p)
})

test('narrows from a monorepo package folder and trusts the workspace lockfile', () => {
  const test = (name, fn, value) => spec(name, `import { ${fn} } from '../lib/math.js'`, `expect(${fn}(2, 3)).toBe(${value})`)
  const p = project(
    {
      'package.json': '{"private":true,"workspaces":["packages/*"]}',
      'package-lock.json': '{}',
      'packages/lib/package.json': '{"type":"module"}',
      'packages/lib/math.js': MATH,
      'packages/app/package.json': '{"type":"module"}',
      'packages/app/add.test.js': test('add', 'add', 5),
      'packages/app/mul.test.js': test('mul', 'mul', 6),
      'packages/app/other.test.js': spec('other', '', ''),
    },
    { cwd: 'packages/app' },
  )
  narrows(p, undefined, 'packages/lib/math.js')
  p.write('package-lock.json', '{"packages":{}}')
  p.edit('packages/lib/math.js', 'return a\n', 'return a + 0\n')
  assert.deepEqual(p.run().ran, ['add', 'mul'])
})
