// node --test experiment/check.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { choose, inject, sites } from './bugs.mjs'
import { COUNT, isSource } from './commits.mjs'
import { MEASURE, parseReport, parseTimes } from './replay.mjs'
import { REPOS } from './repos.mjs'

test('which files make a commit count', () => {
  const yes = [
    ['hono', 'src/jsx/dom/render.ts'],
    ['query', 'packages/query-core/src/query.ts'],
    ['query', 'packages/react-query/src/useQuery.tsx'],
    ['msw', 'src/core/utils/testing.mjs'],
  ]
  const no = [
    ['hono', 'src/index.test.ts'],
    ['hono', 'src/types.d.ts'],
    ['hono', 'src/test-utils/index.ts'],
    ['hono', 'src/test/helper.ts'],
    ['hono', 'src/readme.md'],
    ['hono', 'build/build.ts'],
    ['query', 'packages/query-core/src/__tests__/utils.ts'],
    ['query', 'packages/react-query/src/a.test-d.tsx'],
    ['query', 'packages/vue-query/src/useQuery.ts'],
    ['msw', 'src/a.d.mts'],
    ['msw', 'src/__mocks__/a.ts'],
    ['msw', 'src/a.stories.jsx'],
  ]
  for (const [repo, file] of yes) assert.ok(isSource(file, REPOS[repo].source), file)
  for (const [repo, file] of no) assert.ok(!isSource(file, REPOS[repo].source), file)
})

test('the committed series matches the pinned heads', () => {
  const series = JSON.parse(readFileSync(new URL('commits.json', import.meta.url), 'utf8'))
  for (const [name, { head }] of Object.entries(REPOS)) {
    assert.equal(series[name].head, head)
    assert.equal(series[name].commits.length, COUNT)
  }
})

test('a Vitest JSON report becomes files and test counts', () => {
  const report = {
    numPassedTests: 3,
    numFailedTests: 1,
    testResults: [
      { name: '/repo/src/b.test.ts', status: 'failed' },
      { name: '/repo/src/a.test.ts', status: 'passed' },
    ],
  }
  assert.deepEqual(parseReport(report, '/repo'), {
    filesRun: ['src/a.test.ts', 'src/b.test.ts'],
    filesFailed: ['src/b.test.ts'],
    testsPassed: 3,
    testsFailed: 1,
  })
})

test('CPU time includes grandchildren and keeps the exit code', () => {
  const dir = mkdtempSync(join(tmpdir(), 'replay-'))
  const times = join(dir, 'times')
  const burn = 'const end = process.cpuUsage().user + 3e5; while (process.cpuUsage().user < end); process.exit(3)'
  const parent = `process.exit(require('node:child_process').spawnSync(process.execPath, ['-e', ${JSON.stringify(burn)}]).status)`
  assert.throws(
    () => execFileSync('/bin/sh', ['-c', MEASURE, 'sh', times, process.execPath, '-e', parent]),
    (error) => error.status === 3,
  )
  assert.ok(parseTimes(readFileSync(times, 'utf8')).cpuUserSec >= 0.25)
  rmSync(dir, { recursive: true })
})

test('both shells\' `times` formats parse', () => {
  const expected = { cpuUserSec: 61.5, cpuSystemSec: 0.25 }
  assert.deepEqual(parseTimes('0m0.000s 0m0.000s\n1m1.500s 0m0.250s\n'), expected)
  assert.deepEqual(parseTimes('0m0.000000s 0m0.000000s\n1m1.500000s 0m0.250000s\n'), expected)
})

test('bug sites are realistic, chosen the same way every time, and spread', async () => {
  const { parseAst } = await import('vitest/node')
  const code = [
    "import x from './x'",
    "type A = 1 | 2",
    "export const limit = 10",
    "export function f(a: number, b = 'é') {",
    "  'use strict'",
    "  if (a /* > */ > 1) log(a)",
    "  return true",
    "}",
  ].join('\n')
  const found = sites(parseAst, 'src/a.ts', code)
  assert.deepEqual(found.map((s) => [s.operator, s.original, s.replacement, s.function]), [
    ['off-by-one', '10', '11', null],
    ['early-return', '', 'return;', 'f'],
    ['negate-condition', 'a /* > */ > 1', '!(a /* > */ > 1)', 'f'],
    ['comparison', '>', '>=', 'f'],
    ['off-by-one', '1', '2', 'f'],
    ['remove-call', 'log(a)', ';', 'f'],
    ['return-value', 'true', 'false', 'f'],
  ])
  assert.equal(found[3].start, code.indexOf('> 1'))
  const chosen = choose(found)
  assert.deepEqual(chosen, choose([...found].reverse()))
  assert.deepEqual(new Set(chosen.slice(0, 2).map((s) => s.function)), new Set([null, 'f']))
})

test('a bug is applied, then removed byte for byte', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bugs-'))
  const file = join(dir, 'a.js')
  const bytes = Buffer.from('const é = "\u00e9"\r\nif (a > 1) {}\r\n\xff')
  writeFileSync(file, bytes)
  const text = bytes.toString()
  const at = text.indexOf('>')
  assert.throws(() => inject(file, { start: at, end: at + 1, original: '<', replacement: '>=' }))
  const restore = inject(file, { start: at, end: at + 1, original: '>', replacement: '>=' })
  assert.match(readFileSync(file, 'utf8'), /a >= 1/)
  restore()
  assert.deepEqual(readFileSync(file), bytes)
  rmSync(dir, { recursive: true })
})
