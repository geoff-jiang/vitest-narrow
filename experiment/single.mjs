// node experiment/single.mjs <hono|query|msw> [--limit N]
// The best case: one harmless edit inside one function. Also measures what recording costs.
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { context, lock, readJson, resumeRows, run } from './replay.mjs'
import { REPOS, WORK } from './repos.mjs'
import { bugSet, checkoutAtHead, editSource, prepare, recordingsFile, reset, restoreSource } from './safety.mjs'

const SEED = 1
const SAMPLE = 30
const COST_RUNS = 3
const MODES = ['recorded', 'narrow']

export const sample = (bugs, size) =>
  bugs
    .filter((bug) => bug.function != null)
    .map((bug) => [createHash('sha1').update(`${SEED}:${bug.id}`).digest('hex'), bug])
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, size)
    .map(([, bug]) => bug)

/** `code` with a statement that does nothing in the innermost function around `start`..`end`. */
export function harmless(code, program, start, end) {
  let fn
  const visit = (node) => {
    if (!node || typeof node !== 'object') return
    if (/^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(node.type) && node.body && node.start <= start && end <= node.end) {
      if (!fn || node.end - node.start < fn.end - fn.start) fn = node
    }
    Object.values(node).forEach(visit)
  }
  visit(program)
  if (!fn) throw new Error(`no function around ${start}-${end}`)
  const { body } = fn
  if (body.type !== 'BlockStatement') return `${code.slice(0, body.start)}(void 0, ${code.slice(body.start, body.end)})${code.slice(body.end)}`
  // after any directive, which stops being one if something comes before it
  const at = body.body.findLast((s) => s.directive !== undefined)?.end ?? body.start + 1
  return `${code.slice(0, at)};void 0;${code.slice(at)}`
}

// the repo's own Vite, which parses and compiles the source as its tests do
async function viteOf(pkg) {
  const vitest = fs.realpathSync(join(pkg, 'node_modules/vitest/package.json'))
  return import(pathToFileURL(createRequire(vitest).resolve('vite')))
}

async function edit(vite, checkout, bug) {
  const path = join(checkout.root, bug.file)
  const code = fs.readFileSync(path, 'utf8')
  const lang = bug.file.match(/[jt]sx?$/)[0]
  const changed = harmless(code, vite.parseAst(code, { lang }), bug.start, bug.end)
  const compiled = async (source) => (await vite.transformWithOxc(source, path)).code
  if ((await compiled(code)) === (await compiled(changed))) throw new Error(`the edit does not change what ${bug.file} compiles to`)
  return changed
}

const size = (path) => {
  const stat = fs.statSync(path)
  return stat.isDirectory() ? fs.readdirSync(path).reduce((sum, name) => sum + size(join(path, name)), 0) : stat.size
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { limit: { type: 'string' } } })
  const [name] = positionals
  if (!REPOS[name]) throw new Error(`usage: single.mjs <${Object.keys(REPOS).join('|')}> [--limit N]`)
  const bugs = sample(bugSet(name), SAMPLE).slice(0, Number(values.limit ?? SAMPLE))
  const commands = readJson(new URL('modes.json', import.meta.url))
  const logs = join(WORK, 'logs', name, 'single')
  const results = join(WORK, 'results', `${name}.single.jsonl`)
  fs.mkdirSync(logs, { recursive: true })
  fs.mkdirSync(join(WORK, 'results'), { recursive: true })
  lock()

  const rows = resumeRows(results)
  const has = (mode, id) => rows.some((r) => r.kind === 'single' && r.mode === mode && r.id === id && !r.error)
  const pending = bugs.filter((bug) => !MODES.every((mode) => has(mode, bug.id)))
  const costRuns = values.limit ? 1 : COST_RUNS
  const costs = Math.min(...MODES.map((mode) => rows.filter((r) => r.kind === 'cost' && r.mode === mode).length))
  if (!pending.length && costs >= costRuns) return

  const checkouts = Object.fromEntries(MODES.map((mode) => [mode, checkoutAtHead(name, `single-${mode}`)]))
  const record = (mode, row) => {
    fs.appendFileSync(results, JSON.stringify({ repo: name, mode, ...row, ...context(checkouts[mode]) }) + '\n')
    console.log(`${row.kind} ${row.id ?? ''} ${mode}: ${row.error ? `FAILED ${row.error.split('\n')[0]}` : `${row.elapsedSec.toFixed(1)}s, ${row.filesRun.length} files`}`)
  }
  const order = (i) => (i % 2 ? [...MODES].reverse() : MODES)

  // Both modes run everything from an empty cache, so the difference is what recording adds.
  // The last of these runs also leaves the state every edit starts from.
  for (let i = Math.min(costs, costRuns - 1); i < costRuns; i++) {
    for (const [position, mode] of order(i).entries()) {
      const checkout = checkouts[mode]
      const clean = await prepare(checkout, commands[mode], join(logs, `cost${i}-${mode}.log`))
      if (costs >= costRuns) continue
      // Vite's cache, which without recordings holds Vitest's own records
      const cacheBytes = size(join(checkout.pkg, 'node_modules/.vite'))
      record(mode, { kind: 'cost', order: position, ...clean, cacheBytes, ...(mode === 'narrow' ? { storageBytes: size(recordingsFile(checkout)) } : {}) })
    }
  }

  const vite = await viteOf(checkouts.narrow.pkg)
  for (const bug of pending) {
    const i = bugs.indexOf(bug)
    const row = { kind: 'single', id: bug.id, file: bug.file, function: bug.function }
    try {
      for (const mode of MODES) {
        reset(checkouts[mode])
        editSource(checkouts[mode], bug.file, await edit(vite, checkouts[mode], bug))
      }
      for (const [position, mode] of order(i).entries()) {
        const measured = await run(checkouts[mode], commands[mode], join(logs, `${String(bug.id).replace(/[^\w.-]/g, '_')}-${mode}.log`))
        record(mode, { ...row, order: position, ...measured })
      }
    } catch (error) {
      for (const mode of MODES) record(mode, { ...row, error: error.message })
    }
    MODES.forEach((mode) => restoreSource(checkouts[mode]))
  }
}

if (fs.realpathSync(process.argv[1]) === import.meta.filename) {
  await main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
