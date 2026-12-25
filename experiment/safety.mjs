// node experiment/safety.mjs <hono|query|msw> [--limit N]
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { parseArgs } from 'node:util'
import { git } from './commits.mjs'
import { context, lock, readJson, readRows, run, Checkout } from './replay.mjs'
import { REPOS, WORK } from './repos.mjs'

export const DATA = process.env.REPLAY_DATA ?? join(import.meta.dirname, 'data')

export function bugSet(name) {
  const file = join(DATA, `${name}.bugs.jsonl`)
  if (!fs.existsSync(file)) throw new Error(`no bug set at ${file}`)
  return readRows(file)
}

export const flakyFiles = (name) => readJson(join(DATA, 'bugs.json'))[name].flakyFiles.map((entry) => entry.file ?? entry)

// Vite's cache holds the records and recordings, the other one Vitest's transformed modules.
const cacheDirs = (checkout) =>
  [...new Set([checkout.pkg, checkout.root])].flatMap((dir) => ['node_modules/.vite', 'node_modules/.vitest-cache'].map((c) => join(dir, c)))

export function recordingsFile(checkout) {
  for (const dir of cacheDirs(checkout).filter((d) => fs.existsSync(d))) {
    const found = fs.readdirSync(dir, { recursive: true }).find((file) => file.endsWith('vitest-narrow.json'))
    if (found) return join(dir, found)
  }
  throw new Error(`no recordings under ${checkout.pkg}`)
}

// `cp -p`, because Node's copy functions round modification times, which Vitest compares.
function copy(from, to) {
  fs.rmSync(to, { recursive: true, force: true })
  execFileSync('cp', ['-Rp', from, to])
}

const status = (root) =>
  fs.existsSync(join(root, '.git')) ? git(root, 'status', '--porcelain', '-z', '-uall').split('\0').filter(Boolean) : []

/** Puts back the edited source file and whatever the tests left in the tree. Safe to call after a kill. */
export function restoreSource(checkout) {
  const marker = `${checkout.root}.edited`
  if (!fs.existsSync(marker)) return []
  const { file, before } = readJson(marker)
  execFileSync('cp', ['-p', `${checkout.root}.original`, join(checkout.root, file)])
  const left = status(checkout.root).filter((entry) => !before.includes(entry))
  for (const entry of left) {
    if (entry.startsWith('??')) fs.rmSync(join(checkout.root, entry.slice(3)), { force: true })
    else git(checkout.root, 'checkout', '-q', '--', entry.slice(3))
  }
  fs.rmSync(marker)
  return left
}

export function editSource(checkout, file, content) {
  const path = join(checkout.root, file)
  const before = status(checkout.root)
  execFileSync('cp', ['-p', path, `${checkout.root}.original`])
  // written after the backup, so a marker always means the backup is whole
  fs.writeFileSync(`${checkout.root}.edited`, JSON.stringify({ file, before }))
  fs.writeFileSync(path, content)
}

/** A clean first run from an empty cache, saved as the state every later run starts from. */
export async function prepare(checkout, command, logFile) {
  restoreSource(checkout)
  for (const dir of cacheDirs(checkout)) fs.rmSync(dir, { recursive: true, force: true })
  const clean = await run(checkout, command, logFile)
  if (clean.error) throw new Error(`the clean first run failed: ${clean.error}`)
  const saved = `${checkout.root}.cache`
  fs.rmSync(saved, { recursive: true, force: true })
  fs.mkdirSync(saved)
  cacheDirs(checkout).forEach((dir, i) => fs.existsSync(dir) && copy(dir, join(saved, String(i))))
  return clean
}

export function reset(checkout) {
  restoreSource(checkout)
  cacheDirs(checkout).forEach((dir, i) => {
    const saved = join(`${checkout.root}.cache`, String(i))
    if (fs.existsSync(saved)) copy(saved, dir)
    else fs.rmSync(dir, { recursive: true, force: true })
  })
}

/** Test files that the clean run ran but left without a recording. */
export function unrecorded(checkout, filesRun) {
  // the first line of the recordings is their checksum
  const { tests } = JSON.parse(fs.readFileSync(recordingsFile(checkout), 'utf8').split('\n')[1])
  const recorded = new Set(
    Object.entries(tests)
      .filter(([, recording]) => recording.deps)
      .map(([key]) => join(checkout.repo.dir, key.split('\0')[1])),
  )
  return filesRun.filter((file) => !recorded.has(file))
}

/** Why each test file that the bug fails, but that did not run, was not run. */
export async function classify({ failed, ran, decisions, flaky, dir, rerun }) {
  // --explain names files from the package directory, everything else from the repository root
  const baseline = new Map()
  for (const line of decisions) {
    const match = line.match(/^(?:kept|removed) +(.+?)(?: \[[^\]]*\])?: /)
    if (match) baseline.set(join(dir, match[1]), line)
  }
  const hidden = []
  for (const file of failed.filter((f) => !ran.includes(f))) {
    const decision = baseline.get(file)
    if (flaky.includes(file)) hidden.push({ file, class: 'flaky', decision })
    else if (!decision) hidden.push({ file, class: 'vitest skipped' })
    else {
      const reruns = []
      for (let i = 0; i < 3; i++) reruns.push(await rerun(file))
      hidden.push({ file, class: reruns.every(Boolean) ? 'confirmed miss' : 'unrepeatable', decision, reruns })
    }
  }
  return hidden
}

/** Runs every bug that has no result yet, one row each. */
export async function checkBugs({ checkout, bugs, flaky, commands, results, logs }) {
  const done = new Set(readRows(results).filter((row) => row.kind === 'bug' && !row.error).map((row) => row.id))
  const pending = bugs.filter((bug) => !done.has(bug.id))
  if (!pending.length) return
  const record = (row) => fs.appendFileSync(results, JSON.stringify({ repo: checkout.name, ...row, ...context(checkout) }) + '\n')
  fs.mkdirSync(logs, { recursive: true })
  fs.mkdirSync(dirname(results), { recursive: true })

  const clean = await prepare(checkout, commands.narrow, join(logs, 'clean.log'))
  const missing = unrecorded(checkout, clean.filesRun)
  record({ kind: 'clean', ...clean, unrecorded: missing })
  console.log(`clean: ${clean.filesRun.length} files, ${missing.length} without a recording`)

  for (const bug of pending) {
    const log = (step) => join(logs, `bug-${String(bug.id).replace(/[^\w.-]/g, '_')}-${step}.log`)
    let row
    try {
      reset(checkout)
      const content = fs.readFileSync(join(checkout.root, bug.file), 'utf8')
      if (content.slice(bug.start, bug.end) !== bug.original) throw new Error(`${bug.file} does not have the original text at ${bug.start}-${bug.end}`)
      editSource(checkout, bug.file, content.slice(0, bug.start) + bug.replacement + content.slice(bug.end))
      const narrow = await run(checkout, commands.narrow, log('narrow'))
      if (narrow.error) throw new Error(narrow.error)
      let reruns = 0
      const hidden = await classify({
        failed: bug.failed,
        ran: narrow.filesRun,
        decisions: narrow.decisions ?? [],
        flaky,
        dir: checkout.repo.dir,
        rerun: async (file) => {
          const again = await run(checkout, [...commands.full, relative(checkout.repo.dir, file)], log(`rerun${++reruns}`))
          if (again.error || !again.filesRun.includes(file)) throw new Error(`rerun did not run ${file}: ${again.error ?? ''}`)
          return again.filesFailed.includes(file)
        },
      })
      row = { kind: 'bug', id: bug.id, bug, ...narrow, hidden }
    } catch (error) {
      row = { kind: 'bug', id: bug.id, bug, error: error.message }
    }
    const treeChanged = restoreSource(checkout)
    record({ ...row, ...(treeChanged.length ? { treeChanged } : {}) })
    const found = row.hidden?.map((h) => `${h.class} ${h.file}`).join(', ')
    console.log(`bug ${bug.id}: ${row.error ? `FAILED ${row.error.split('\n')[0]}` : `${row.filesRun.length} files ran${found ? `, hidden: ${found}` : ''}`}`)
  }
}

export function checkoutAtHead(name, label) {
  const checkout = new Checkout(name, label)
  checkout.name = name
  checkout.advance(REPOS[name].head)
  return checkout
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { limit: { type: 'string' } } })
  const [name] = positionals
  if (!REPOS[name]) throw new Error(`usage: safety.mjs <${Object.keys(REPOS).join('|')}> [--limit N]`)
  const caught = bugSet(name).filter((bug) => bug.status === 'caught')
  const bugs = caught.slice(0, Number(values.limit ?? caught.length))
  const flaky = flakyFiles(name)
  fs.mkdirSync(join(WORK, 'logs', name), { recursive: true })
  lock()
  await checkBugs({
    checkout: checkoutAtHead(name, 'safety'),
    bugs,
    flaky,
    commands: readJson(new URL('modes.json', import.meta.url)),
    results: join(WORK, 'results', `${name}.safety.jsonl`),
    logs: join(WORK, 'logs', name, 'safety'),
  })
}

if (fs.realpathSync(process.argv[1]) === import.meta.filename) {
  await main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
