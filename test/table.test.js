import assert from 'node:assert/strict'
import { test } from 'node:test'
import { math, project, spec, summary } from './helper.js'

const reasons = (result) => result.out.split('\n').filter((line) => /^(kept|removed) /.test(line))

// `uses` executes `used`; `idle` only loads the file
const table = () =>
  project({
    'src/m.ts': `export function used(a: number) {
  return [a].map((x) => x + 1)[0]
}
export function spare() {
  return 2
}
export class Box {
  size = 3
  open() {
    return 4
  }
}
export const list = [5].map((x) => x * 1)
`,
    'uses.test.ts': spec('uses', "import { used } from './src/m'", 'used(1)'),
    'idle.test.ts': spec('idle', "import { spare } from './src/m'", 'expect(spare).toBeTypeOf("function")'),
    'none.test.ts': spec('none', '', 'expect(1).toBe(1)'),
  })

test('type, comment and formatting edits run nothing, repeatedly, and a later real edit still counts', () => {
  const p = table()
  p.run()
  const harmless = [
    ['a: number', 'a: number | bigint'],
    ['return 2', 'return 2 // two'],
    ['return 4', 'return (\n      4\n    )'],
    ['export class Box', 'export type Id = string\n/** A box. */\nexport class Box'],
  ]
  for (const [from, to] of harmless) {
    p.edit('src/m.ts', from, to)
    const result = p.run('--explain')
    assert.deepEqual(result.ran, [], result.out)
    assert.deepEqual(reasons(result), [
      'removed idle.test.ts: only types, comments or formatting changed in src/m.ts',
      'removed uses.test.ts: only types, comments or formatting changed in src/m.ts',
    ])
  }
  p.edit('src/m.ts', 'x + 1', 'x + 2')
  const real = p.run('--explain')
  assert.deepEqual(real.ran, ['uses'], real.out)
  assert.deepEqual(reasons(real), [
    'kept    uses.test.ts: executed used in src/m.ts',
    'removed idle.test.ts: did not execute used in src/m.ts',
  ])
})

test('formatting a JavaScript file runs nothing', () => {
  const p = math()
  p.edit('src/math.js', 'return a\n', "return ['x', a]\n")
  p.run()
  p.edit('src/math.js', "return ['x', a]", 'return [ "x", (a) ];')
  p.edit('src/math.js', 'a + b', '(a + b) // sum')
  const result = p.run()
  assert.deepEqual(result.ran, [], result.out)
})

test('a body edit narrows, inside an anonymous callback too', () => {
  const p = table()
  p.run()
  p.edit('src/m.ts', 'return 4', 'return 44')
  const method = p.run('--explain')
  assert.deepEqual(method.ran, [], method.out)
  assert.equal(reasons(method)[0], 'removed idle.test.ts: did not execute Box.open in src/m.ts')
  p.edit('src/m.ts', 'x + 1', 'x + 10')
  assert.deepEqual(p.run().ran, ['uses'])
})

test('each other change to a source file falls back and says why', () => {
  const rows = [
    ['export class Box', "import './side'\nexport class Box", 'imports or exports changed'],
    ['export function spare', 'function spare', 'imports or exports changed'],
    ['export class Box', 'globalThis.top = 1\nexport class Box', 'top-level code, class fields or decorators changed'],
    ['x * 1', 'x * 2', 'top-level code, class fields or decorators changed'],
    ['size = 3', 'size = 33', 'top-level code, class fields or decorators changed'],
    ['export class Box', 'export function extra() {}\nexport class Box', 'functions added, removed, renamed or reordered (extra added)'],
    ['  open() {\n    return 4\n  }\n', '', 'functions added, removed, renamed or reordered (Box.open removed)'],
    ['  open()', '  shut()', 'functions added, removed, renamed or reordered (Box.shut added, Box.open removed)'],
    ['used(a: number)', 'used(a: number, b = 1)', 'parameters or signature of used changed'],
    ['function spare', 'async function spare', 'parameters or signature of spare changed'],
  ]
  for (const [from, to, why] of rows) {
    const p = table()
    p.write('src/side.ts', 'globalThis.side = 1\n')
    p.run()
    p.edit('src/m.ts', from, to)
    const result = p.run('--explain')
    assert.deepEqual(result.ran, ['idle', 'uses'], `${to}\n${result.out}`)
    assert.equal(result.summary, summary(2, 0, 1))
    assert.deepEqual(reasons(result), [`kept    idle.test.ts: src/m.ts: ${why}`, `kept    uses.test.ts: src/m.ts: ${why}`])
  }
})

test('a changed decorator falls back, a decorated method body narrows', () => {
  const p = project({
    'tsconfig.json': '{"compilerOptions":{"experimentalDecorators":true}}',
    'src/m.ts': `const tag = (n: number) => (..._: unknown[]) => {}
export class A {
  @tag(1)
  one() {
    return 1
  }
}
export class B {
  two() {
    return 2
  }
}
`,
    'a.test.ts': spec('a', "import { A } from './src/m'", 'new A().one()'),
    'b.test.ts': spec('b', "import { B } from './src/m'", 'new B().two()'),
  })
  p.run()
  p.edit('src/m.ts', 'return 1', 'return 11')
  assert.deepEqual(p.run().ran, ['a'])
  p.edit('src/m.ts', '@tag(1)', '@tag(2)')
  const result = p.run('--explain')
  assert.deepEqual(result.ran, ['a', 'b'], result.out)
  assert.match(reasons(result)[0], /decorators changed$/)
})

test('one file falls back while another changed file still narrows', () => {
  const p = math()
  p.write('src/other.js', 'export function one() {\n  return 1\n}\nexport function two() {\n  return 2\n}\n')
  p.write('one.test.js', spec('one', "import { one } from './src/other.js'", 'expect(one()).toBe(1)'))
  p.write('two.test.js', spec('two', "import { two } from './src/other.js'", 'expect(two()).toBe(2)'))
  p.run()
  p.edit('src/math.js', 'export function add', 'export const zero = 0\nexport function add')
  p.edit('src/other.js', 'return 1', 'return 2 - 1')
  const result = p.run()
  assert.deepEqual(result.ran, ['add', 'mul', 'one'], result.out)
  assert.equal(result.summary, summary(3, 1, 1))
})

test('an added, deleted or non-script source file falls back', () => {
  const p = project({
    'src/data.json': '{"n":1}',
    'src/gone.js': 'export const gone = 1\n',
    'src/a.js': "import data from './data.json'\nexport function read() {\n  return data.n\n}\n",
    'a.test.js': spec('a', "import { read } from './src/a.js'", 'read()'),
    'g.test.js': spec('g', "import * as g from './src/gone.js'", 'expect(g).toBeDefined()'),
  })
  p.run()
  p.write('src/data.json', '{"n":2}')
  assert.deepEqual(reasons(p.run('--explain')), ['kept    a.test.js: src/data.json: not a JavaScript or TypeScript file'])

  p.write('src/new.js', 'export const n = 1\n')
  p.edit('src/a.js', 'export function read', "import './new.js'\nexport function read")
  const added = p.run('--explain')
  assert.deepEqual(reasons(added), ['kept    a.test.js: src/a.js: imports or exports changed'], added.out)

  p.remove('src/gone.js')
  const deleted = p.run('--explain')
  assert.deepEqual(reasons(deleted), ['kept    g.test.js: src/gone.js: file deleted'], deleted.out)
  assert.equal(deleted.status, 1)
})

test('a file added under import.meta.glob changes its unedited importer', () => {
  const p = project({
    'src/all.js': "const all = import.meta.glob('./plugins/*.js', { eager: true })\nexport const count = () => Object.keys(all).length\n",
    'src/plugins/one.js': 'export default 1\n',
    'src/b.js': 'export function b() {\n  return 1\n}\n',
    'a.test.js': spec('a', "import { count } from './src/all.js'\nimport './src/b.js'", 'expect(count()).toBe(1)'),
  })
  p.run()
  p.write('src/plugins/two.js', 'export default 2\n')
  p.edit('src/b.js', 'return 1', 'return 2')
  const result = p.run('--explain')
  assert.match(reasons(result)[0], /^kept    a\.test\.js: src\/all\.js: compiles differently, /)
  assert.deepEqual(result.ran, ['a'], result.out)
  assert.equal(result.status, 1)
})

// neither has a recording of its functions
for (const [what, file, request] of [
  ['that is not JavaScript', 'src/all.box', './src/all.box'],
  ['that is imported with a query', 'src/all.js', './src/all.js?v=1'],
]) {
  test(`a file added under import.meta.glob changes its unedited importer ${what}`, () => {
    const p = project({
      'vitest.config.js': "export default { plugins: [{ name: 'box', enforce: 'pre', transform: (code, id) => id.endsWith('.box') ? { code, map: null } : undefined }] }\n",
      [file]: "const all = import.meta.glob('./plugins/*.js', { eager: true })\nexport const count = () => Object.keys(all).length\n",
      'src/plugins/one.js': 'export default 1\n',
      'src/b.js': 'export function b() {\n  return 1\n}\n',
      'a.test.js': spec('a', `import { count } from '${request}'\nimport './src/b.js'`, 'expect(count()).toBe(1)'),
      'b.test.js': spec('b', "import { b } from './src/b.js'", 'b()'),
    })
    assert.deepEqual(p.run().ran, ['a', 'b'])
    // the same code as before is still enough to remove it
    p.edit('src/b.js', 'return 1', 'return 2')
    const narrowed = p.run('--explain')
    assert.deepEqual(narrowed.ran, ['b'], narrowed.out)
    p.write('src/plugins/two.js', 'export default 2\n')
    p.edit('src/b.js', 'return 2', 'return 3')
    const result = p.run('--explain')
    assert.deepEqual(result.ran, ['a', 'b'], result.out)
    assert.equal(result.status, 1)
  })
}

test('a file added where a dynamic import with a template looks changes its unedited importer', () => {
  const p = project({
    'src/load.js': 'export const load = (name) => import(`./plugins/${name}.js`)\n',
    'src/plugins/one.js': 'export default 1\n',
    'src/b.js': 'export function b() {\n  return 1\n}\n',
    'a.test.js': spec('a', "import { load } from './src/load.js'\nimport './src/b.js'", "await expect(load('two')).rejects.toThrow()"),
  })
  p.run()
  p.write('src/plugins/two.js', 'export default 2\n')
  p.edit('src/b.js', 'return 1', 'return 2')
  const result = p.run('--explain')
  assert.deepEqual(result.ran, ['a'], result.out)
  assert.equal(result.status, 1)
})

for (const [what, key] of Object.entries({
  'never cached': 'false',
  'cached by other state': "readFileSync('data.txt', 'utf8')",
})) {
  test(`a file that a plugin has ${what} is compiled again to compare it`, () => {
    const p = project({
      'data.txt': '1',
      // the plugin puts data.txt in src/a.js, and tells Vitest so
      'vitest.config.js': `import { readFileSync } from 'node:fs'
export default {
  plugins: [{
    name: 'inline',
    transform: (code, id) => id.endsWith('src/a.js') ? code.replace('VALUE', readFileSync('data.txt', 'utf8')) : undefined,
    configureVitest: ({ defineCacheKeyGenerator }) => defineCacheKeyGenerator(({ id }) => id.endsWith('src/a.js') ? ${key} : undefined),
  }],
}
`,
      'src/a.js': 'export function a() {\n  return VALUE\n}\n',
      'src/b.js': 'export function b() {\n  return 1\n}\n',
      'a.test.js': spec('a', "import { a } from './src/a.js'\nimport './src/b.js'", 'expect(a()).toBe(1)'),
    })
    p.run()
    p.write('data.txt', '2')
    p.edit('src/b.js', 'return 1', 'return 2')
    const result = p.run('--explain')
    assert.deepEqual(result.ran, ['a'], result.out)
    assert.equal(result.status, 1)
  })
}

test('files that cannot have changed are not compiled again', () => {
  const p = project({
    'vitest.config.js': `import { appendFileSync } from 'node:fs'
export default {
  plugins: [{ name: 'log', transform: (code, id) => { if (/src.[ab]\\.js/.test(id)) appendFileSync(process.env.RAN_LOG, id.split('/').pop() + '\\n') } }],
}
`,
    'src/a.js': 'export function a() {\n  return 1\n}\n',
    'src/b.js': 'export function b() {\n  return 1\n}\n',
    'a.test.js': "import { test } from 'vitest'\nimport { a } from './src/a.js'\nimport './src/b.js'\ntest('a', () => { a() })\n",
  })
  assert.deepEqual([...new Set(p.run().ran)], ['a.js', 'b.js'])
  p.edit('src/b.js', 'return 1', 'return 2')
  const result = p.run()
  assert.deepEqual(result.ran, ['b.js'], result.out)
  assert.equal(result.summary, summary(0, 1, 0))
})

test('without Vitest’s module cache, unedited files are compiled again to compare them', () => {
  const p = project({
    // compiles to something else when an environment variable changes, which nothing else notices
    'vitest.config.js': `export default {
  plugins: [{ name: 'env', transform: (code, id) => id.endsWith('src/a.js') ? code.replace('VALUE', process.env.VALUE ?? '1') : undefined }],
  test: { fsModuleCache: false },
}
`,
    'src/a.js': 'export function a() {\n  return VALUE\n}\n',
    'src/b.js': 'export function b() {\n  return 1\n}\n',
    'a.test.js': spec('a', "import { a } from './src/a.js'\nimport './src/b.js'", 'expect(a()).toBe(1)'),
  })
  p.run()
  p.edit('src/b.js', 'return 1', 'return 2')
  process.env.VALUE = '2'
  const result = p.run('--explain')
  delete process.env.VALUE
  assert.deepEqual(result.ran, ['a'], result.out)
  assert.equal(result.status, 1)
})

// each loads and calls `boot` somewhere the recording cannot see
for (const [what, files] of Object.entries({
  'a snapshot serializer': {
    'vitest.config.js': "export default { test: { snapshotSerializers: ['./serializer.js'] } }\n",
    'serializer.js': `import { writeFileSync } from 'node:fs'
import { boot } from './src/boot.js'
writeFileSync('booted', String(boot()))
export default { test: () => false, serialize: () => '' }
`,
  },
  'a custom environment': {
    'vitest.config.js': "export default { test: { environment: './env.js' } }\n",
    'env.js': `import { writeFileSync } from 'node:fs'
import { boot } from './src/boot.js'
export default { name: 'own', viteEnvironment: 'ssr', setup() { writeFileSync('booted', String(boot())); return { teardown() {} } } }
`,
  },
})) {
  test(`a function called by ${what} is not narrowed away`, () => {
    const p = project({
      ...files,
      'src/boot.js': 'export function boot() {\n  return 1\n}\nexport function other() {\n  return 2\n}\n',
      'a.test.js': spec(
        'a',
        "import { readFileSync } from 'node:fs'\nimport { other } from './src/boot.js'",
        "other(); expect(readFileSync('booted', 'utf8')).toBe('1')",
      ),
    })
    const first = p.run()
    assert.equal(first.status, 0, first.out)
    p.edit('src/boot.js', 'return 1', 'return 3')
    const result = p.run()
    assert.deepEqual(result.ran, ['a'], result.out)
    assert.equal(result.status, 1)
  })
}

test('--explain names the project, is off by default, and is the only argument', () => {
  const p = project({
    'vitest.config.js': `export default { test: { projects: [
  { test: { name: 'one', include: ['t.test.js'] } },
  { test: { name: 'two', include: ['t.test.js'] } },
] } }\n`,
    't.test.js': spec('t', '', 'expect(1).toBe(1)'),
  })
  const first = p.run('--explain')
  assert.deepEqual(reasons(first), ['kept    t.test.js [one]: no recording', 'kept    t.test.js [two]: no recording'], first.out)
  p.edit('t.test.js', 'toBe(1)', 'toEqual(1)')
  const quiet = p.run()
  assert.deepEqual(reasons(quiet), [], quiet.out)
  assert.equal(quiet.out.match(/^vitest-narrow.*$/gm).length, 1)

  const bad = p.run('--explain', '--watch')
  assert.equal(bad.status, 1)
  assert.match(bad.out, /takes only --explain/)
  assert.deepEqual(bad.ran, [])
})
