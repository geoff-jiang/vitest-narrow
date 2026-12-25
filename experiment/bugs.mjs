// node experiment/bugs.mjs <hono|query|msw> [--caught N]
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { git, isSource } from './commits.mjs'
import { Checkout, describeMachine, lock, packageManager, run, vitestVersion } from './replay.mjs'
import { REPOS, WORK } from './repos.mjs'

export const SEED = 'vitest-narrow-bugs-1'
export const RULE_VERSION = 1

const SWAPS = {
  comparison: { '>': '>=', '>=': '>', '<': '<=', '<=': '<', '===': '!==', '!==': '===', '==': '!=', '!=': '==' },
  logical: { '&&': '||', '||': '&&' },
  arithmetic: { '+': '-', '-': '+', '*': '/', '/': '*', '%': '*', '+=': '-=', '-=': '+=' },
}
const RUNTIME_TS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion', 'TSInstantiationExpression', 'TSModuleDeclaration', 'TSModuleBlock', 'TSExportAssignment'])
const isText = (node) => node.type === 'TemplateLiteral' || (node.type === 'Literal' && typeof node.value === 'string')

export const parse = (parseAst, file, code) =>
  parseAst(code, { lang: /\.[cm]?ts$/.test(file) ? 'ts' : /\.tsx$/.test(file) ? 'tsx' : 'jsx' })

// Every single-site fault in one file. `group` is the enclosing named function, for spreading the choice.
export function sites(parseAst, file, code) {
  const found = []
  const add = (operator, start, end, replacement, scope) =>
    found.push({
      file, start, end, original: code.slice(start, end), replacement,
      line: code.slice(0, start).split('\n').length,
      function: scope.name, group: `${file}:${scope.at}`, operator,
    })

  const swap = (node, scope) => {
    const [kind, to] = Object.entries(SWAPS).map(([kind, map]) => [kind, map[node.operator]]).find(([, to]) => to) ?? []
    if (!to || (kind === 'arithmetic' && (isText(node.left) || isText(node.right)))) return
    // Comments between the operands may contain the operator.
    const between = code.slice(node.left.end, node.right.start).replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, (c) => ' '.repeat(c.length))
    const at = node.left.end + between.indexOf(node.operator)
    add(kind, at, at + node.operator.length, to, scope)
  }

  const negate = (test, scope) => {
    if (!test) return
    const source = code.slice(test.start, test.end)
    const replacement = test.type === 'UnaryExpression' && test.operator === '!' ? code.slice(test.argument.start, test.argument.end) : `!(${source})`
    add('negate-condition', test.start, test.end, replacement, scope)
  }

  const walk = (node, parent, scope) => {
    if (!node || typeof node.type !== 'string' || node.declare) return
    if (node.type.startsWith('TS') && !RUNTIME_TS.has(node.type)) return
    if (node.type === 'ImportDeclaration') return

    if (/^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(node.type) && node.body) {
      const key = parent?.id ?? parent?.key
      const name = node.id?.name ?? (parent?.init === node || parent?.value === node ? (key?.name ?? key?.value) : undefined)
      if (name) scope = { name: String(name), at: node.start }
      const statements = node.body.type === 'BlockStatement' ? node.body.body.filter((s) => !s.directive) : []
      if (statements.length > 1 && parent?.kind !== 'constructor') {
        add('early-return', statements[0].start, statements[0].start, 'return;', scope)
      }
    }
    if (node.type === 'BinaryExpression' || node.type === 'LogicalExpression' || node.type === 'AssignmentExpression') swap(node, scope)
    if (/^(IfStatement|WhileStatement|DoWhileStatement|ForStatement|ConditionalExpression)$/.test(node.type)) negate(node.test, scope)
    if (node.type === 'Literal' && Number.isSafeInteger(node.value) && /^\d+$/.test(code.slice(node.start, node.end)) && parent?.key !== node) {
      add('off-by-one', node.start, node.end, String(node.value + 1), scope)
    }
    if (node.type === 'ReturnStatement' && node.argument?.type === 'Literal') {
      const { value, start, end } = node.argument
      if (typeof value === 'boolean') add('return-value', start, end, String(!value), scope)
      if (typeof value === 'string') add('return-value', start, end, value ? "''" : "'x'", scope)
    }
    if (node.type === 'ExpressionStatement' && !node.directive) {
      const call = node.expression.type === 'AwaitExpression' ? node.expression.argument : node.expression
      const inner = call.type === 'ChainExpression' ? call.expression : call
      if (inner.type === 'CallExpression' && inner.callee.type !== 'Super') add('remove-call', node.start, node.end, ';', scope)
    }

    for (const key in node) {
      const value = node[key]
      if (Array.isArray(value)) value.forEach((child) => walk(child, node, scope))
      else if (value && typeof value === 'object') walk(value, node, scope)
    }
  }

  walk(parse(parseAst, file, code), null, { name: null, at: 'top' })
  return found
}

// Rule 1: hash every site with the seed. Take one site per function (a file's top-level code counts as one)
// before any second one, and within that one function per file before any second one. Ties go by hash.
export function choose(all, seed = SEED) {
  const hashed = all
    .map((site) => ({ site, hash: createHash('sha256').update(`${seed}:${site.file}:${site.start}:${site.operator}:${site.replacement}`).digest('hex') }))
    .sort((a, b) => (a.hash < b.hash ? -1 : 1))
  const inGroup = new Map()
  const inFile = new Map()
  const next = (map, key) => {
    const n = map.get(key) ?? 0
    map.set(key, n + 1)
    return n
  }
  const groupRank = new Map()
  for (const entry of hashed) {
    const { group, file } = entry.site
    entry.round = next(inGroup, group)
    if (entry.round === 0) groupRank.set(group, next(inFile, file))
  }
  return hashed.sort((a, b) => a.round - b.round || groupRank.get(a.site.group) - groupRank.get(b.site.group) || (a.hash < b.hash ? -1 : 1)).map((e) => e.site)
}

export function apply(code, { start, end, original, replacement }) {
  if (code.slice(start, end) !== original) throw new Error(`the site at ${start} does not match the file`)
  return code.slice(0, start) + replacement + code.slice(end)
}

// Writes the bug into the real file for the length of `body`. The returned `restore` is also for signal handlers.
export function inject(path, site) {
  const saved = fs.readFileSync(path)
  fs.writeFileSync(path, apply(saved.toString(), site))
  return () => fs.writeFileSync(path, saved)
}

const readLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { caught: { type: 'string', default: '100' } } })
  const [name] = positionals
  const repo = REPOS[name]
  if (!repo) throw new Error(`usage: bugs.mjs <${Object.keys(REPOS).join('|')}> [--caught N]`)
  const target = Number(values.caught)

  const logs = join(WORK, 'logs', name)
  fs.mkdirSync(logs, { recursive: true })
  const data = join(import.meta.dirname, 'data')
  fs.mkdirSync(data, { recursive: true })
  lock()
  const checkout = new Checkout(name, 'bugs')
  checkout.advance(repo.head)
  const { root, pkg } = checkout

  const status = () => git(root, 'status', '--porcelain', '-z', '--untracked-files=all').split('\0').filter(Boolean).map((l) => l.trim())
  // A killed run can leave its bug, or a snapshot written under it, behind.
  const leftover = git(root, 'diff', '--name-only', 'HEAD').split('\n').filter((f) => isSource(f, repo.source) || f.includes('__snapshots__/'))
  if (leftover.length) git(root, 'checkout', '-q', '--', ...leftover)
  const baseline = new Set(status())
  const cleanUp = () => {
    for (const line of status().filter((l) => !baseline.has(l))) {
      const file = line.slice(line.indexOf(' ') + 1)
      if (line.startsWith('??')) fs.rmSync(join(root, file))
      else git(root, 'checkout', '-q', '--', file)
    }
  }

  const summaryFile = join(data, 'bugs.json')
  const summaries = fs.existsSync(summaryFile) ? JSON.parse(fs.readFileSync(summaryFile, 'utf8')) : {}
  const results = join(data, `${name}.bugs.jsonl`)
  const rows = readLines(results)
  const previous = summaries[name]?.commit === repo.head && summaries[name].ruleVersion === RULE_VERSION ? summaries[name] : undefined
  if (rows.length && !previous) throw new Error(`${results} is from another head or rule; delete it to start over`)

  const interrupted = new AbortController()
  let restore
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      interrupted.abort()
      restore?.()
      process.exit(130)
    })
  }
  const test = (label, files, limitSec) =>
    run(checkout, ['vitest', 'run', ...files.map((f) => relative(pkg, join(root, f)))], join(logs, `${label}.log`),
      limitSec ? AbortSignal.any([interrupted.signal, AbortSignal.timeout(limitSec * 1000)]) : interrupted.signal)

  const cleanRuns = previous?.cleanRuns ?? []
  while (cleanRuns.length < 3) {
    const result = await test(`clean-${cleanRuns.length + 1}`, [])
    cleanUp()
    if (result.filesRun?.length !== repo.expect.files) throw new Error(`a clean run must run ${repo.expect.files} files: ${result.error ?? result.filesRun.length}`)
    const { elapsedSec, filesFailed, testsPassed, testsFailed, loadBefore, loadAfter } = result
    cleanRuns.push({ elapsedSec, filesFailed, testsPassed, testsFailed, loadBefore, loadAfter })
    console.log(`clean run ${cleanRuns.length}: ${elapsedSec.toFixed(1)}s, failed: ${filesFailed.join(' ') || 'none'}`)
  }
  const flaky = new Set(cleanRuns.flatMap((r) => r.filesFailed))
  const limitSec = Math.max(300, Math.ceil(10 * Math.max(...cleanRuns.map((r) => r.elapsedSec))))

  const { parseAst } = await import(pathToFileURL(createRequire(join(pkg, 'package.json')).resolve('vitest/node')))
  const files = git(root, 'ls-files').split('\n').filter((f) => isSource(f, repo.source))
  const candidates = choose(files.flatMap((f) => sites(parseAst, f, fs.readFileSync(join(root, f), 'utf8'))))
  console.log(`${candidates.length} sites in ${files.length} source files, limit ${limitSec}s`)

  const count = (status) => rows.filter((r) => r.status === status).length
  const save = () => {
    summaries[name] = {
      commit: repo.head, seed: SEED, ruleVersion: RULE_VERSION, sites: candidates.length, timeoutSec: limitSec,
      cleanRuns, flakyFiles: [...flaky].sort(),
      tried: rows.length, caught: count('caught'), notCaught: count('not caught'), timeout: count('timeout'), invalid: count('invalid'),
      versions: { tool: git(import.meta.dirname, 'rev-parse', '--short', 'HEAD'), node: process.versions.node, vitest: vitestVersion(pkg), packageManager: packageManager(root) },
      machine: describeMachine(),
    }
    fs.writeFileSync(summaryFile, JSON.stringify(summaries, null, 2) + '\n')
  }
  save()

  for (const [index, { group, ...site }] of candidates.entries()) {
    const id = `${name}-${String(index + 1).padStart(4, '0')}`
    const done = rows[index]
    if (done) {
      if (done.id !== id || done.file !== site.file || done.start !== site.start || done.replacement !== site.replacement) {
        throw new Error(`${results} does not match the chosen order at ${id}`)
      }
      continue
    }
    if (count('caught') >= target) break
    const started = performance.now()
    const path = join(root, site.file)
    let outcome = { status: 'invalid', failed: [], unrepeated: [] }
    let parses = true
    try {
      parse(parseAst, site.file, apply(fs.readFileSync(path, 'utf8'), site))
    } catch {
      parses = false
    }
    if (parses) {
      restore = inject(path, site)
      try {
        const first = await test(id, [], limitSec)
        const failed = first.filesFailed?.filter((f) => !flaky.has(f)) ?? []
        if (first.elapsedSec >= limitSec) outcome.status = 'timeout'
        else if (first.error) console.log(`${id}: ${first.error.slice(-500)}`)
        else if (!failed.length) outcome.status = 'not caught'
        else {
          // Only files that fail twice count: some tests here depend on wall-clock time.
          const again = await test(`${id}-confirm`, failed, limitSec)
          const repeated = failed.filter((f) => again.filesFailed?.includes(f))
          outcome = {
            status: repeated.length ? 'caught' : again.elapsedSec >= limitSec ? 'timeout' : 'not caught',
            failed: repeated,
            unrepeated: failed.filter((f) => !repeated.includes(f)),
          }
        }
      } finally {
        restore()
        restore = undefined
        cleanUp()
      }
    }
    const row = { repo: name, id, commit: repo.head, ...site, ...outcome, elapsedSec: (performance.now() - started) / 1000 }
    fs.appendFileSync(results, JSON.stringify(row) + '\n')
    rows.push(row)
    save()
    console.log(`${id} ${row.status} (${count('caught')}/${target}) ${site.file}:${site.line} ${site.operator} ${row.elapsedSec.toFixed(1)}s`)
  }
  if (count('caught') < target) throw new Error(`only ${count('caught')} caught bugs: no sites left`)
}

if (fs.realpathSync(process.argv[1]) === import.meta.filename) {
  await main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
