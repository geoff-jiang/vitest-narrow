// node --test experiment/check.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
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
