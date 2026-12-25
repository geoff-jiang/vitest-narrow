import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'

const root = join(import.meta.dirname, '..')
const bin = join(root, 'bin.js')
const dirs = []
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

// Fixtures live inside the repo so that they resolve its vitest.
function project(files) {
  mkdirSync(join(root, '.tmp'), { recursive: true })
  const dir = mkdtempSync(join(root, '.tmp', 'p-'))
  dirs.push(dir)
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
    run() {
      rmSync(join(dir, 'ran.log'), { force: true })
      const result = spawnSync(process.execPath, [bin], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, NO_COLOR: '1', CI: '', NODE_TEST_CONTEXT: '' },
        timeout: 60_000,
      })
      let ran = []
      try {
        ran = readFileSync(join(dir, 'ran.log'), 'utf8').trim().split('\n').sort()
      } catch {}
      const out = result.stdout + result.stderr
      return { out, status: result.status, ran, summary: out.match(/^vitest-narrow: \d.*$/m)?.[0] }
    },
  }
}

const summary = (run, removed, fell) =>
  `vitest-narrow: ${run} test file${run === 1 ? '' : 's'} run, ${removed} removed, ${fell} source file${fell === 1 ? '' : 's'} fell back`

// a test file that logs that it ran
const spec = (name, imports, body) => `import { appendFileSync } from 'node:fs'
import { expect, test, vi } from 'vitest'
${imports}
appendFileSync('ran.log', '${name}\\n')
test('${name}', async () => {
  ${body}
})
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

const math = () =>
  project({
    'src/math.js': MATH,
    'add.test.js': spec('add', "import { add } from './src/math.js'", 'expect(add(2, 3)).toBe(5)'),
    'mul.test.js': spec('mul', "import { mul } from './src/math.js'", 'expect(mul(2, 3)).toBe(6)'),
    'other.test.js': spec('other', '', 'expect(1).toBe(1)'),
  })

test('the first run runs everything, and an unchanged project runs nothing', () => {
  const p = math()
  const first = p.run()
  assert.deepEqual(first.ran, ['add', 'mul', 'other'], first.out)
  assert.equal(first.summary, summary(3, 0, 0))
  assert.equal(first.status, 0)
  const second = p.run()
  assert.deepEqual(second.ran, [], second.out)
  assert.equal(second.status, 0)
})

test('an edit inside one function runs only the files that executed it, and removed files are not forgotten', () => {
  const p = math()
  p.run()

  p.edit('src/math.js', 'return a\n', 'return a + 0\n')
  const none = p.run()
  assert.deepEqual(none.ran, [], none.out)
  assert.equal(none.summary, summary(0, 2, 0))
  assert.equal(none.status, 0)

  p.edit('src/math.js', 'a + b', 'b + a')
  const add = p.run()
  assert.deepEqual(add.ran, ['add'], add.out)
  assert.equal(add.summary, summary(1, 1, 0))

  // mul.test.js was removed twice: it still compares against what it last ran with
  p.edit('src/math.js', 'a * b', 'a + b')
  const mul = p.run()
  assert.deepEqual(mul.ran, ['mul'], mul.out)
  assert.equal(mul.status, 1)

  // a failed file runs until it passes, and only that file
  p.edit('src/math.js', 'return a + 0\n', 'return a\n')
  const again = p.run()
  assert.deepEqual(again.ran, ['mul'], again.out)
  assert.equal(again.status, 1)
})

test('every other change keeps every file that loads the changed file', () => {
  const p = math()
  p.write('src/other.js', 'export function one() {\n  return 1\n}\n')
  p.write('one.test.js', spec('one', "import { one } from './src/other.js'", 'expect(one()).toBe(1)'))
  p.edit('src/math.js', 'export function add', '{ function twin() { return 1 /* twin */ } }\n{ function twin() { return 2 } }\nexport function add')
  p.run()
  const loaders = ['add', 'mul']
  const changes = {
    'top-level code': () => p.edit('src/math.js', 'export function add', 'export const zero = 0\nexport function add'),
    'a parameter default': () => p.edit('src/math.js', 'unused(a)', 'unused(a = 1)'),
    'a renamed function': () => p.edit('src/math.js', 'function unused', 'function spare'),
    'a callback outside any named function': () => p.edit('src/math.js', 'export function add', ';[1].forEach((x) => x)\nexport function add'),
    'a function body that shares its name': () => p.edit('src/math.js', 'return 1 /* twin */', 'return 3'),
    'an import': () => p.edit('src/math.js', 'export const zero', "import './side.js'\nexport const zero"),
  }
  p.write('src/side.js', 'globalThis.side = 1\n')
  for (const [what, change] of Object.entries(changes)) {
    change()
    const result = p.run()
    assert.deepEqual(result.ran, loaders, `${what}\n${result.out}`)
    assert.equal(result.summary, summary(2, 0, 1), what)
  }

  // fallback applies to one file: the other changed file is still narrowed
  p.edit('src/math.js', 'const zero = 0', 'const zero = 1')
  p.edit('src/other.js', 'return 1', 'return 2 - 1')
  const both = p.run()
  assert.deepEqual(both.ran, ['add', 'mul', 'one'], both.out)
  assert.equal(both.summary, summary(3, 0, 1))
})

test('files that are not JavaScript, deleted or unparseable fall back', () => {
  const p = project({
    'src/data.json': '{"n":1}',
    'src/a.js': "import data from './data.json'\nexport function read() {\n  return data.n\n}\n",
    'a.test.js': spec('a', "import { read } from './src/a.js'", 'expect(read()).toBeGreaterThan(0)'),
    'b.test.js': spec('b', '', 'expect(1).toBe(1)'),
  })
  p.run()
  p.write('src/data.json', '{"n":2}')
  assert.deepEqual(p.run().ran, ['a'])
  p.edit('src/a.js', 'return data.n', 'return (')
  const broken = p.run()
  assert.equal(broken.summary, summary(1, 0, 1), broken.out)
  assert.equal(broken.status, 1)
  p.write('src/a.js', 'export function read() {\n  return 1\n}\n')
  p.run()
  p.remove('src/a.js')
  assert.equal(p.run().status, 1)
})

// One test file per kind of function: editing its body must select exactly that file.
const SHAPES = `export class Shape {
  field = 1
  constructor(n = 1) {
    this.n = n + 100
  }
  get size() {
    return this.n + 101
  }
  set size(v) {
    this.n = v + 102
  }
  static make() {
    return 103
  }
  #secret() {
    return 104
  }
  reveal() {
    return this.#secret()
  }
  'quoted name'() {
    return 105
  }
  *count() {
    yield 106
  }
  static async later() {
    return 107
  }
}
export class Plain {
  plain() {
    return 108
  }
}
export const arrow = (x) => x + 109
export const expression = function () {
  return 110
}
export const table = {
  method() {
    return 111
  },
  property: () => 112,
}
export function outer() {
  return [1].map((x) => x + 113)
}
export function withDefault(f = () => 1) {
  return f() + 114
}
export default function () {
  return 115
}
`

const KINDS = {
  constructor: ['new Shape()', 'n + 100'],
  getter: ['Object.getOwnPropertyDescriptor(Shape.prototype, "size").get.call({ n: 0 })', 'this.n + 101'],
  setter: ['Object.getOwnPropertyDescriptor(Shape.prototype, "size").set.call({}, 0)', 'v + 102'],
  staticMethod: ['Shape.make()', 'return 103'],
  privateMethod: ['new Shape().reveal()', 'return 104'],
  quoted: ["Shape.prototype['quoted name']()", 'return 105'],
  generator: ['[...Shape.prototype.count()]', 'yield 106'],
  staticAsync: ['await Shape.later()', 'return 107'],
  plainClass: ['new Plain().plain()', 'return 108'],
  arrow: ['arrow(1)', 'x + 109'],
  expression: ['expression()', 'return 110'],
  objectMethod: ['table.method()', 'return 111'],
  objectArrow: ['table.property()', '=> 112'],
  callback: ['outer()', 'x + 113'],
  defaultParameter: ['withDefault()', 'f() + 114'],
  defaultExport: ['anonymous()', 'return 115'],
}

test('every kind of function is recorded and narrowed', () => {
  const p = project({
    'src/shapes.ts': SHAPES,
    ...Object.fromEntries(
      Object.entries(KINDS).map(([name, [call]]) => [
        `${name}.test.ts`,
        spec(name, "import anonymous, { Shape, Plain, arrow, expression, table, outer, withDefault } from './src/shapes'", call),
      ]),
    ),
  })
  assert.equal(p.run().status, 0)
  for (const [name, [, text]] of Object.entries(KINDS)) {
    p.edit('src/shapes.ts', text, `${text} + 0`)
    const result = p.run()
    // the private method is reached through reveal(), and every `new Shape` runs the constructor
    const expected = name === 'constructor' ? ['constructor', 'privateMethod'] : [name]
    assert.deepEqual(result.ran, expected, `${name}\n${result.out}`)
  }
})

test('mock factories, importActual, dynamic imports and top-level setup calls are recorded', () => {
  const p = project({
    'vitest.config.js': "export default { test: { setupFiles: ['./slow.js', './setup.js'] } }\n",
    'slow.js': 'await new Promise((resolve) => setTimeout(resolve, 100))\n',
    'setup.js': "import { boot } from './src/boot.js'\nboot()\n",
    'src/boot.js': 'export function boot() {\n  return 1\n}\nexport function idle() {\n  return 2\n}\n',
    'src/m.js': 'export function real() {\n  return 1\n}\nexport function idle() {\n  return 2\n}\n',
    'src/lazy.js': 'export function lazy() {\n  return 3\n}\n',
    'mock.test.js': spec(
      'mock',
      "import { real } from './src/m.js'\nvi.mock('./src/m.js', async (original) => ({ ...(await original()), extra: 1 }))",
      'expect(real()).toBeGreaterThan(0)',
    ),
    'actual.test.js': spec('actual', '', "const m = await vi.importActual('./src/m.js')\n  expect(m.real()).toBeGreaterThan(0)"),
    'dynamic.test.js': spec('dynamic', '', "const { lazy } = await import('./src/lazy.js')\n  expect(lazy()).toBeGreaterThan(0)"),
  })
  p.run()
  p.edit('src/m.js', 'return 1', 'return 11')
  assert.deepEqual(p.run().ran, ['actual', 'mock'])
  p.edit('src/lazy.js', 'return 3', 'return 33')
  assert.deepEqual(p.run().ran, ['dynamic'])
  p.edit('src/boot.js', 'return 2', 'return 22')
  assert.deepEqual(p.run().ran, [])
  p.edit('src/boot.js', 'return 1', 'return 11')
  assert.deepEqual(p.run().ran, ['actual', 'dynamic', 'mock'])
})

test('the same test file in two projects is recorded per project', () => {
  const p = project({
    'vitest.config.js': `export default { test: { projects: [
  { test: { name: 'one', include: ['t.test.js'], provide: { which: 'f' } } },
  { test: { name: 'two', include: ['t.test.js'], provide: { which: 'g' } } },
] } }\n`,
    'src/a.js': 'export function f() {\n  return 1\n}\nexport function g() {\n  return 2\n}\n',
    't.test.js': `import { appendFileSync } from 'node:fs'
import { inject, test } from 'vitest'
import * as a from './src/a.js'
appendFileSync('ran.log', inject('which') + '\\n')
test('t', () => { a[inject('which')]() })
`,
  })
  const first = p.run()
  assert.deepEqual(first.ran, ['f', 'g'], first.out)
  p.edit('src/a.js', 'return 2', 'return 22')
  const result = p.run()
  assert.deepEqual(result.ran, ['g'], result.out)
  assert.equal(result.summary, summary(1, 1, 0))
})

test('worker threads and VM pools record too', () => {
  for (const pool of ['threads', 'vmForks', 'vmThreads']) {
    const p = math()
    // one reused worker: a function reported for one file must still be reported for the next
    p.write('vitest.config.js', `export default { test: { pool: '${pool}', maxWorkers: 1 } }\n`)
    p.write('again.test.js', spec('again', "import { add } from './src/math.js'", 'add(1, 1)'))
    p.run()
    p.edit('src/math.js', 'a + b', 'b + a')
    const result = p.run()
    assert.deepEqual(result.ran, ['add', 'again'], `${pool}\n${result.out}`)
  }
})

test('selection only removes: a change to setup files or config keeps everything', () => {
  const p = math()
  p.write('setup.js', '')
  p.write('vitest.config.js', "export default { test: { setupFiles: ['./setup.js'] } }\n")
  p.run()
  p.write('setup.js', 'globalThis.x = 1\n')
  assert.deepEqual(p.run().ran, ['add', 'mul', 'other'])
  p.write('vitest.config.js', "export default { test: { setupFiles: ['./setup.js'], testTimeout: 9000 } }\n")
  assert.deepEqual(p.run().ran, ['add', 'mul', 'other'])
})

test('isolate: false is not narrowed', () => {
  const p = math()
  p.write('vitest.config.js', 'export default { test: { isolate: false } }\n')
  p.run()
  p.edit('src/math.js', 'a + b', 'b + a')
  const result = p.run()
  assert.match(result.out, /not narrowing this project \(`isolate: false`\)/)
  assert.deepEqual(result.ran, ['add', 'mul'])
})
