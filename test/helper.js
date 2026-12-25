import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { after } from 'node:test'

const root = join(import.meta.dirname, '..')
const bin = join(root, 'bin.js')
const dirs = []
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

// Fixtures live inside the repo so that they resolve its vitest.
export function project(files) {
  mkdirSync(join(root, '.tmp'), { recursive: true })
  const dir = mkdtempSync(join(root, '.tmp', 'p-'))
  // beside the project, since a file that appears in it makes vitest-narrow compile everything again
  const log = `${dir}.log`
  dirs.push(dir, log)
  const write = (name, text) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  for (const [name, text] of Object.entries({ 'package.json': '{"type":"module"}', 'vitest.config.js': 'export default {}\n', ...files })) write(name, text)

  return {
    dir,
    write,
    edit(name, from, to) {
      const text = readFileSync(join(dir, name), 'utf8')
      assert.ok(text.includes(from), `${name} has no ${from}`)
      write(name, text.replace(from, to))
    },
    remove: (name) => rmSync(join(dir, name)),
    run(...args) {
      rmSync(log, { force: true })
      const result = spawnSync(process.execPath, [bin, ...args], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, NO_COLOR: '1', CI: '', NODE_TEST_CONTEXT: '', RAN_LOG: log },
        timeout: 60_000,
      })
      let ran = []
      try {
        ran = readFileSync(log, 'utf8').trim().split('\n').sort()
      } catch {}
      const out = result.stdout + result.stderr
      return { out, status: result.status, ran, summary: out.match(/^vitest-narrow: \d.*$/m)?.[0] }
    },
  }
}

export const summary = (run, removed, fell) =>
  `vitest-narrow: ${run} test file${run === 1 ? '' : 's'} run, ${removed} removed, ${fell} source file${fell === 1 ? '' : 's'} fell back`

// a test file that logs that it ran
export const spec = (name, imports, body) => `import { appendFileSync } from 'node:fs'
import { expect, test, vi } from 'vitest'
${imports}
appendFileSync(process.env.RAN_LOG, '${name}\\n')
test('${name}', async () => {
  ${body}
})
`

export const MATH = `export function add(a, b) {
  return a + b
}
export function mul(a, b) {
  return a * b
}
export function unused(a) {
  return a
}
`

export const math = () =>
  project({
    'src/math.js': MATH,
    'add.test.js': spec('add', "import { add } from './src/math.js'", 'expect(add(2, 3)).toBe(5)'),
    'mul.test.js': spec('mul', "import { mul } from './src/math.js'", 'expect(mul(2, 3)).toBe(6)'),
    'other.test.js': spec('other', '', 'expect(1).toBe(1)'),
  })
