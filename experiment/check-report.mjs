// node --test experiment/check-report.mjs   (the last test needs `npm ci` in this repository)
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { parseAst } from 'vitest/node'
import { readJson, readRows, run } from './replay.mjs'
import { analyze, page } from './report.mjs'
import { installTool } from './repos.mjs'
import { checkBugs, classify, editSource, restoreSource } from './safety.mjs'
import { harmless, sample } from './single.mjs'

const bug = (id) => ({ id, status: 'caught', file: 'src/a.js', line: 1, original: '+', replacement: '-', function: 'a', failed: ['a.test.js'] })

// One repo whose two commits take `recorded` and `narrow` seconds each.
function repo({ recorded = 100, narrow = 60, hidden = [], bugs = 100 } = {}) {
  const commits = ['aaaaaaa', 'bbbbbbb']
  const set = Array.from({ length: bugs }, (_, i) => bug(i))
  const timed = (commit, mode, elapsedSec, more) => ({
    kind: 'timed', commit, mode, elapsedSec, cpuUserSec: elapsedSec, cpuSystemSec: 0, filesRun: ['a.test.js'], filesFailed: [], testsFailed: 0, ...more,
  })
  return {
    commits,
    replay: commits.flatMap((c) => [timed(c, 'full', 200), timed(c, 'recorded', recorded), timed(c, 'narrow', narrow)]),
    safety: set.map((b) => ({ kind: 'bug', id: b.id, bug: b, hidden: b.id === 0 ? hidden : [] })),
    single: [],
    bugs: set,
    summary: { tried: bugs + 5, seed: 1, ruleVersion: 1 },
  }
}

const three = (...options) => ({ hono: repo(options[0]), query: repo(options[1]), msw: repo(options[2]) })
const verdicts = (repos) => Object.values(analyze(repos).parts)

test('all three parts pass', () => {
  assert.deepEqual(verdicts(three()), ['pass', 'pass', 'pass'])
  assert.match(page(three()), /\*\*PASS\*\*/)
  assert.match(page(three()), /## Changes to the tool after trial runs/)
})

test('a confirmed Miss fails safety and is shown', () => {
  const hidden = [{ file: 'a.test.js', class: 'confirmed miss', decision: 'removed a.test.js: did not execute a in src/a.js' }]
  const repos = three({ hidden })
  assert.deepEqual(verdicts(repos), ['fail', 'pass', 'pass'])
  assert.match(page(repos), /\*\*Miss\*\*: bug 0, src\/a\.js:1/)
})

test('other hidden failures do not fail safety', () => {
  const hidden = ['unrepeatable', 'vitest skipped', 'flaky'].map((kind) => ({ file: `${kind}.test.js`, class: kind }))
  assert.equal(analyze(three({ hidden })).overall, 'pass')
})

test('one repo more than 5% slower fails', () => {
  assert.deepEqual(verdicts(three({ narrow: 106 })), ['pass', 'pass', 'fail'])
})

test('exactly 30% less and exactly 5% slower pass, a little past either does not', () => {
  const exact = { recorded: 0.3, narrow: 0.21 }
  assert.deepEqual(verdicts(three(exact, exact, { narrow: 105 })), ['pass', 'pass', 'pass'])
  const short = { narrow: 70.01 }
  assert.deepEqual(verdicts(three(short, short, { narrow: 105.01 })), ['pass', 'fail', 'fail'])
})

test('an incomplete repo is never a pass', () => {
  const repos = three()
  repos.msw.replay = repos.msw.replay.filter((r) => !(r.commit === 'bbbbbbb' && r.mode === 'narrow'))
  assert.deepEqual(verdicts(repos), ['pass', 'incomplete', 'incomplete'])
  repos.msw.safety.pop()
  assert.deepEqual(verdicts(repos), ['incomplete', 'incomplete', 'incomplete'])
  repos.msw = { commits: repos.msw.commits, replay: [], safety: [], single: [], bugs: null }
  assert.equal(analyze(repos).overall, 'incomplete')
})

test('fewer than 300 checked bugs is incomplete', () => {
  assert.equal(verdicts(three({ bugs: 99 }))[0], 'incomplete')
})

test('commits that did not run in both modes are listed and left out; repeats use the median', () => {
  const repos = three()
  const { replay } = repos.hono
  replay.find((r) => r.commit === 'bbbbbbb' && r.mode === 'narrow').error = 'no test report: boom'
  const first = replay.find((r) => r.commit === 'aaaaaaa' && r.mode === 'narrow')
  replay.push({ ...first, round: 2, elapsedSec: 90 }, { ...first, round: 3, elapsedSec: 62 })
  const { recorded, left } = analyze(repos).stats.hono.speed
  assert.equal(recorded.commits, 1)
  assert.equal(recorded.elapsed.narrow, 62)
  assert.match(left[0].why, /could not run/)
  // only the tool could not run it, so this repo cannot count as measured
  assert.deepEqual(verdicts(repos), ['pass', 'incomplete', 'incomplete'])
  for (const row of replay.filter((r) => r.commit === 'bbbbbbb')) row.error = 'no test report: boom'
  assert.deepEqual(verdicts(repos), ['pass', 'pass', 'pass'])
  assert.match(page(repos), /bbbbbbb \| full, recorded, narrow \| 1 \| could not run: no test report: boom \| left out/)
})

test('decisions become selection figures', () => {
  const repos = three()
  Object.assign(repos.hono.replay.find((r) => r.mode === 'recorded'), { filesRun: ['a.test.js', 'b.test.js', 'd.test.js'] })
  Object.assign(repos.hono.replay.find((r) => r.mode === 'narrow'), {
    decisions: [
      'vitest-narrow: 3 test files run, 1 removed, 1 source file fell back',
      'kept    a.test.js: src/a.js: imports or exports changed',
      'kept    b.test.js: src/a.js: imports or exports changed',
      'kept    c.test.js: no trusted recording of it passing',
      'removed d.test.js: did not execute x in src/b.js',
    ],
    filesRun: ['a.test.js', 'b.test.js', 'c.test.js'],
  })
  const { selection } = analyze(repos).stats.hono
  assert.equal(selection.baseline, 4)
  assert.equal(selection.shares['no gain'], 1)
  assert.equal(selection.shares['partly narrowed'], 1)
  assert.deepEqual(selection.reasons, { 'imports or exports changed': 1 })
})

test('a file still selected because it was removed at an earlier commit is not a gain', () => {
  const repos = three()
  Object.assign(repos.hono.replay.find((r) => r.mode === 'narrow'), {
    decisions: ['vitest-narrow: 1 test file run, 1 removed, 0 source files fell back', 'kept    a.test.js: test file changed', 'removed old.test.js: did not execute x in src/b.js'],
  })
  const { selection } = analyze(repos).stats.hono
  assert.equal(selection.baseline, 2)
  assert.equal(selection.shares['no gain'], 2)
})

test('fallback reasons are counted once per changed file, with and without details', () => {
  const repos = three()
  Object.assign(repos.hono.replay.find((r) => r.mode === 'narrow'), {
    decisions: [
      'kept    a.test.js: src/a.js: functions added, removed, renamed or reordered (x added)',
      'kept    b.test.js: configuration, setup files, dependencies or Vitest version changed',
      'kept    c.test.js: configuration, setup files, dependencies or Vitest version changed',
    ],
  })
  assert.deepEqual(analyze(repos).stats.hono.selection.reasons, {
    'functions added, removed, renamed or reordered': 1,
    'configuration, setup files, dependencies or Vitest version changed': 1,
  })
})

test('hidden failures are classed', async () => {
  const outcomes = { 'pkg/miss.test.ts': [true, true, true], 'pkg/flip.test.ts': [true, false, true] }
  const hidden = await classify({
    failed: ['pkg/miss.test.ts', 'pkg/flip.test.ts', 'pkg/gone.test.ts', 'pkg/known.test.ts', 'pkg/ran.test.ts'],
    ran: ['pkg/ran.test.ts'],
    decisions: ['removed miss.test.ts [node]: x', 'removed flip.test.ts: y', 'kept    ran.test.ts: z', 'removed known.test.ts: w'],
    flaky: ['pkg/known.test.ts'],
    dir: 'pkg',
    rerun: async (file) => outcomes[file].shift(),
  })
  assert.deepEqual(
    hidden.map((h) => [h.file, h.class]),
    [['pkg/miss.test.ts', 'confirmed miss'], ['pkg/flip.test.ts', 'unrepeatable'], ['pkg/gone.test.ts', 'vitest skipped'], ['pkg/known.test.ts', 'flaky']],
  )
})

test('the harmless edit goes inside the innermost function', () => {
  const at = (code, text) => harmless(code, parseAst(code), code.indexOf(text), code.indexOf(text) + text.length)
  assert.equal(at('function f() {\n  return [1].map((x) => x + 1)\n}', 'x + 1'), 'function f() {\n  return [1].map((x) => (void 0, x + 1))\n}')
  assert.equal(at("function f() { 'use strict'; return 1 }", '1'), "function f() { 'use strict';;void 0; return 1 }")
  assert.equal(at('const f = () => ({ a: 1 })', '1'), 'const f = () => ((void 0, { a: 1 }))')
  assert.equal(sample([bug(1), { ...bug(2), function: null }], 30).length, 1)
})

test('the tree is put back in a real git repository, whatever sorts first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'restore-'))
  const root = join(dir, 'repo')
  const file = (name) => join(root, name)
  mkdirSync(root)
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args])
  git('init', '-q')
  for (const name of ['a snapshot.snap', 'overlay.ts', 'src.js']) writeFileSync(file(name), 'committed')
  git('add', '.')
  git('commit', '-qm', 'x')
  writeFileSync(file('overlay.ts'), 'overlaid')
  const checkout = { root, pkg: root }

  editSource(checkout, 'src.js', 'bug')
  writeFileSync(file('a snapshot.snap'), 'written by a test')
  writeFileSync(file('left behind.txt'), 'written by a test')
  assert.equal(restoreSource(checkout).length, 2)

  assert.equal(readFileSync(file('a snapshot.snap'), 'utf8'), 'committed')
  assert.equal(readFileSync(file('overlay.ts'), 'utf8'), 'overlaid')
  assert.equal(readFileSync(file('src.js'), 'utf8'), 'committed')
  assert.equal(existsSync(file('left behind.txt')), false)
  rmSync(dir, { recursive: true, force: true })
})

test('a run past its time limit is killed with everything it started', async () => {
  const root = mkdtempSync(join(tmpdir(), 'limit-'))
  const { exitCode, elapsedSec } = await run({ root, pkg: root }, ['sh', '-c', 'sleep 60 & wait'], join(root, 'log'), AbortSignal.timeout(300))
  assert.equal(exitCode, 'SIGKILL')
  assert.ok(elapsedSec < 10)
  rmSync(root, { recursive: true, force: true })
})

test('a real run finds a Miss, restores everything, and cleans up after a kill', async () => {
  const root = mkdtempSync(join(tmpdir(), 'safety-'))
  const project = join(root, 'project')
  const write = (name, text) => {
    mkdirSync(dirname(join(project, name)), { recursive: true })
    writeFileSync(join(project, name), text)
  }
  const source = 'export function shown() {\n  return 1 + 1\n}\nexport function other() {\n  return 0\n}\n'
  const spec = (body) => `import { expect, test } from 'vitest'\nimport { other, shown } from './src/a.js'\ntest('t', () => { ${body} })\n`
  write('package.json', '{"type":"module","packageManager":"none"}')
  write('src/a.js', source)
  write('vitest.config.js', "export default { test: { reporters: ['default', ['json', { outputFile: process.env.REPLAY_REPORT }]] } }\n")
  // reading a function's text without calling it is the tool's documented way to miss
  write('inspects.test.js', spec("expect(String(shown)).toContain('1 + 1'); other()"))
  write('passes.test.js', spec('expect(other()).toBe(0)'))
  mkdirSync(join(project, 'node_modules/.bin'), { recursive: true })
  const vitest = dirname(import.meta.resolve('vitest/package.json').slice('file://'.length))
  symlinkSync(vitest, join(project, 'node_modules/vitest'))
  symlinkSync(join(vitest, 'vitest.mjs'), join(project, 'node_modules/.bin/vitest'))
  installTool(project)
  writeFileSync(join(project, '.gitignore'), 'node_modules\n')
  execFileSync('git', ['-C', project, 'init', '-q'])

  const checkout = { name: 'fake', root: project, pkg: project, repo: { dir: '.' } }
  const mtime = statSync(join(project, 'src/a.js'), { bigint: true }).mtimeNs
  // as if an earlier run had been killed with a bug in place
  editSource(checkout, 'src/a.js', 'broken(')
  const start = source.indexOf('1 + 1')
  const planted = { id: 'p1', status: 'caught', file: 'src/a.js', start, end: start + 5, original: '1 + 1', replacement: '1 - 1', line: 2, function: 'shown', failed: ['inspects.test.js', 'passes.test.js'] }
  const results = join(root, 'results.jsonl')
  process.env.REPLAY_REPORT = ''
  const commands = readJson(new URL('modes.json', import.meta.url))
  await checkBugs({ checkout, bugs: [planted], flaky: [], commands, results, logs: join(root, 'logs') })

  const [clean, row] = readRows(results)
  assert.deepEqual(clean.unrecorded, [])
  assert.equal(row.error, undefined)
  // passes.test.js is in the made-up `failed` list but does not fail
  assert.deepEqual(row.hidden.map((h) => [h.file, h.class]), [['inspects.test.js', 'confirmed miss'], ['passes.test.js', 'unrepeatable']])
  assert.equal(readFileSync(join(project, 'src/a.js'), 'utf8'), source)
  // rows measured with another version of the tool are not added to
  writeFileSync(results, JSON.stringify({ ...row, versions: { ...row.versions, toolHash: 'other' } }) + '\n')
  await assert.rejects(checkBugs({ checkout, bugs: [planted], flaky: [], commands, results, logs: join(root, 'logs') }), /another version of the tool/)
  assert.equal(statSync(join(project, 'src/a.js'), { bigint: true }).mtimeNs, mtime)
  rmSync(root, { recursive: true, force: true })
})
