// node experiment/replay.mjs <hono|query|msw> [--commits N] [--round N]
import { execFileSync, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import os from 'node:os'
import { dirname, join, relative } from 'node:path'
import { parseArgs } from 'node:util'
import { git, mirror } from './commits.mjs'
import { installTool, REPOS, toolHash, VITEST, WORK } from './repos.mjs'

export const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

class UnchangedTreeError extends Error {}

export function parseReport(report, root) {
  const name = (result) => relative(root, result.name)
  return {
    filesRun: report.testResults.map(name).sort(),
    filesFailed: report.testResults.filter((r) => r.status === 'failed').map(name).sort(),
    testsPassed: report.numPassedTests,
    testsFailed: report.numFailedTests,
  }
}

const MANIFEST = /(^|\/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc)$|^patches\//

function childEnv(extraPath = []) {
  // CI and agent variables change what Vitest and some tests do; NO_COLOR fails 12 hono tests.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(CI|NO_COLOR|FORCE_COLOR|AI_AGENT|CLAUDE.*)$/.test(key)),
  )
  env.PATH = [...extraPath, dirname(process.execPath), env.PATH].join(':')
  env.npm_config_store_dir = env.pnpm_config_store_dir = join(WORK, 'store')
  env.npm_config_confirm_modules_purge = env.pnpm_config_confirm_modules_purge = 'false'
  env.NX_DAEMON = 'false'
  return env
}

// in the package or, in a monorepo, above it
export function vitestManifest(dir) {
  for (let at = dir; at !== dirname(at); at = dirname(at)) {
    const file = join(at, 'node_modules/vitest/package.json')
    if (fs.existsSync(file)) return file
  }
}

export function vitestVersion(dir) {
  const file = vitestManifest(dir)
  return file && readJson(file).version
}

export const packageManager = (root) => readJson(join(root, 'package.json')).packageManager.split('+')[0]

export const readRows = (file) =>
  fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []

/** The rows to resume from. Rows of another version of the tool must not be mixed with new ones. */
export function resumeRows(file) {
  const rows = readRows(file)
  if (rows.some((row) => row.versions.toolHash !== toolHash())) throw new Error(`${file} has rows from another version of the tool; move it away to start over`)
  return rows
}

const TOOL_HASH = toolHash()

// what every row of raw data says about where it came from
export function context(checkout) {
  if (toolHash() !== TOOL_HASH) throw new Error('the tool was edited during the run, so it is unclear what was measured')
  return {
    versions: { tool: git(import.meta.dirname, 'rev-parse', '--short', 'HEAD'), toolHash: TOOL_HASH, node: process.versions.node, vitest: vitestVersion(checkout.pkg), packageManager: packageManager(checkout.root) },
    machine: describeMachine(),
    at: new Date().toISOString(),
  }
}

function pnpm(root, args, log) {
  const fd = fs.openSync(log, 'a')
  try {
    execFileSync('npx', ['-y', packageManager(root), ...args], {
      cwd: root,
      // without CI, pnpm asks before it replaces packages that another pnpm version installed
      env: { ...childEnv(), CI: 'true' },
      stdio: ['ignore', fd, fd],
    })
  } catch {
    throw new Error(`pnpm ${args.join(' ')} failed, see ${relative(WORK, log)}`)
  } finally {
    fs.closeSync(fd)
  }
}

export class Checkout {
  constructor(name, label) {
    this.repo = REPOS[name]
    this.root = join(WORK, name, label)
    this.pkg = join(this.root, this.repo.dir)
    this.log = join(WORK, 'logs', name, `install-${label}.log`)
    if (!fs.existsSync(this.root)) execFileSync('git', ['clone', '--no-checkout', mirror(name), this.root], { stdio: 'inherit' })
    this.stateFile = join(this.root, '.git/replay-state.json')
    this.state = fs.existsSync(this.stateFile) ? readJson(this.stateFile) : {}
  }

  save(changes) {
    Object.assign(this.state, changes)
    fs.writeFileSync(this.stateFile, JSON.stringify(this.state))
  }

  // Vitest's recorded mode compares modification times, so a patched file is only touched
  // if upstream changed it, and gets its old time back if it ends up with the same bytes.
  advance(sha, { reinstall = false } = {}) {
    const from = this.state.commit
    const interrupted = this.state.advancing
    // the tool can have changed although the commit has not
    if (from === sha && !reinstall && !interrupted) return installTool(this.pkg)
    this.save({ advancing: true })
    const changed = from ? git(this.root, 'diff', '--name-only', '--no-renames', from, sha).split('\n') : []
    reinstall ||= !from || interrupted || changed.some((file) => MANIFEST.test(file))
    const checkedOut = fs.existsSync(join(this.root, 'package.json'))
    const dirty = checkedOut ? git(this.root, 'diff', '--name-only', 'HEAD').split('\n').filter(Boolean) : []
    const restore = dirty.filter((file) => !from || interrupted || changed.includes(file) || (reinstall && MANIFEST.test(file)))
    const saved = snapshot(restore.map((file) => join(this.root, file)))
    if (restore.length) git(this.root, 'checkout', '-q', '--', ...restore)
    git(this.root, 'checkout', '-q', '--detach', ...(from ? [] : ['--force']), sha)
    if (reinstall) this.install()
    this.repo.overlay(this.root)
    installTool(this.pkg)
    this.build(changed)
    restoreTimes(saved)
    this.save({ commit: sha, advancing: false })
  }

  install() {
    pnpm(this.root, ['install', '--frozen-lockfile', '--ignore-scripts'], this.log)
    if (vitestVersion(this.pkg) !== VITEST) pnpm(this.root, ['add', '-Dw', `vitest@${VITEST}`, '--ignore-scripts'], this.log)
    if (vitestVersion(this.pkg) !== VITEST) throw new Error(`vitest ${vitestVersion(this.pkg)} installed, wanted ${VITEST}`)
  }

  build(changed) {
    const { build } = this.repo
    if (!build) return
    const output = join(this.root, build.output)
    const built = fs.existsSync(output)
    if (built && !changed.some((file) => build.input.test(file))) return
    const saved = built
      ? snapshot(fs.readdirSync(output, { recursive: true }).map((file) => join(output, file)).filter((path) => fs.statSync(path).isFile()))
      : []
    pnpm(this.root, ['run', build.script], this.log)
    restoreTimes(saved)
  }
}

const snapshot = (paths) => paths.map((path) => ({ path, content: fs.readFileSync(path), stat: fs.statSync(path) }))

function restoreTimes(saved) {
  for (const { path, content, stat } of saved) {
    if (fs.existsSync(path) && fs.readFileSync(path).equals(content)) fs.utimesSync(path, stat.atime, stat.mtime)
  }
}

// Vite's cache holds the records and recordings, the other one Vitest's transformed modules.
export const cacheDirs = (checkout) =>
  [...new Set([checkout.pkg, checkout.root])].flatMap((dir) => ['node_modules/.vite', 'node_modules/.vitest-cache'].map((c) => join(dir, c)))

// `cp -p`, because Node's copy functions round modification times, which Vitest compares.
function copy(from, to) {
  fs.rmSync(to, { recursive: true, force: true })
  if (fs.existsSync(from)) execFileSync('cp', ['-Rp', from, to])
}

export function saveCaches(checkout) {
  fs.mkdirSync(`${checkout.root}.cache`, { recursive: true })
  cacheDirs(checkout).forEach((dir, i) => copy(dir, join(`${checkout.root}.cache`, String(i))))
}

export function restoreCaches(checkout) {
  cacheDirs(checkout).forEach((dir, i) => copy(join(`${checkout.root}.cache`, String(i)), dir))
}

// The shell's `times` gives the CPU of its children and their waited children, on Linux and macOS.
export const MEASURE = 'out=$1; shift; "$@"; rc=$?; times > "$out"; exit $rc'

export function parseTimes(output) {
  const [user, system] = output.trim().split('\n')[1].split(' ').map((time) => {
    const [, minutes, seconds] = time.match(/^(\d+)m([\d.]+)s$/)
    return 60 * Number(minutes) + Number(seconds)
  })
  return { cpuUserSec: user, cpuSystemSec: system }
}

// An abort kills the command with everything it started, which needs its own process group.
export async function run(checkout, command, logFile, signal) {
  const report = `${logFile}.json`
  const times = `${logFile}.times`
  fs.rmSync(report, { force: true })
  fs.rmSync(times, { force: true })
  const [bin, ...args] = command
  const env = childEnv([join(checkout.pkg, 'node_modules/.bin'), join(checkout.root, 'node_modules/.bin')])
  env.REPLAY_REPORT = report
  const fd = fs.openSync(logFile, 'w')
  const loadBefore = os.loadavg()[0]
  const started = performance.now()
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', MEASURE, 'sh', times, bin, ...args], { cwd: checkout.pkg, env, stdio: ['ignore', fd, fd], detached: !!signal })
    const kill = () => {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {} // it has just ended
    }
    signal?.addEventListener('abort', kill)
    if (signal) process.on('exit', kill)
    child.on('error', reject).on('exit', (code, killed) => {
      signal?.removeEventListener('abort', kill)
      process.off('exit', kill)
      resolve(code ?? killed)
    })
  })
  const elapsedSec = (performance.now() - started) / 1000
  fs.closeSync(fd)
  const measured = {
    elapsedSec,
    ...(fs.existsSync(times) ? parseTimes(fs.readFileSync(times, 'utf8')) : {}),
    loadBefore,
    loadAfter: os.loadavg()[0],
    exitCode,
  }
  const output = fs.readFileSync(logFile, 'utf8')
  const decisions = output.split('\n').filter((line) => /^(vitest-narrow: |kept    |removed )/.test(line))
  if (decisions.length) measured.decisions = decisions
  if (fs.existsSync(report)) return { ...measured, ...parseReport(readJson(report), fs.realpathSync(checkout.root)) }
  // Vitest writes no report when it selects nothing.
  if (exitCode === 0 && /No (affected )?test files found|^vitest-narrow: 0 test files run/m.test(output)) {
    return { ...measured, filesRun: [], filesFailed: [], testsPassed: 0, testsFailed: 0 }
  }
  return { ...measured, error: `no test report: ${output.slice(-2000)}` }
}

function alive(pid) {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

export function lock() {
  const file = join(WORK, 'lock')
  if (fs.existsSync(file)) {
    const pid = Number(fs.readFileSync(file, 'utf8'))
    if (alive(pid)) throw new Error(`another replay is running (pid ${pid})`)
    fs.rmSync(file)
  }
  fs.writeFileSync(file, String(process.pid), { flag: 'wx' })
  // No signal handlers: a kill must end the process at once, not be recorded as a failed commit.
  process.on('exit', () => fs.rmSync(file, { force: true }))
}

// a container's own limit, which `os` does not see
function memoryLimit() {
  try {
    return Number(fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8')) || Infinity
  } catch {
    return Infinity
  }
}

export const describeMachine = () => ({
  platform: os.platform(),
  release: os.release(),
  cpu: os.cpus()[0].model,
  // what this process may use, which in a container is less than the host has
  cores: os.availableParallelism(),
  hostCores: os.cpus().length,
  memoryGb: Math.round(Math.min(os.totalmem(), memoryLimit()) / 2 ** 30),
})

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { commits: { type: 'string' }, round: { type: 'string' } } })
  const round = Number(values.round ?? 1)
  const [name] = positionals
  const repo = REPOS[name]
  if (!repo || !(round >= 1)) throw new Error(`usage: replay.mjs <${Object.keys(REPOS).join('|')}> [--commits N] [--round N]`)
  const modes = Object.entries(readJson(new URL('modes.json', import.meta.url)))
  const series = readJson(new URL('commits.json', import.meta.url))[name]
  if (series.head !== repo.head) throw new Error('commits.json is for a different head; run commits.mjs')
  const commits = series.commits.slice(0, Number(values.commits ?? series.commits.length))

  fs.mkdirSync(join(WORK, 'logs', name), { recursive: true })
  fs.mkdirSync(join(WORK, 'results'), { recursive: true })
  lock()
  const results = join(WORK, 'results', `${name}.jsonl`)
  const rows = resumeRows(results)

  const record = (checkout, row) => {
    const full = { repo: name, round, ...row, ...context(checkout) }
    fs.appendFileSync(results, JSON.stringify(full) + '\n')
    rows.push(full)
    const summary = full.error
      ? `FAILED ${full.error.split('\n')[0]}`
      : `${full.elapsedSec.toFixed(1)}s, ${full.filesRun.length} files (${full.filesFailed.length} failed), ${full.testsPassed} passed, exit ${full.exitCode}`
    console.log(`${full.kind} ${full.commit.slice(0, 7)} ${full.mode}: ${summary}`)
    return full
  }
  const label = (mode) => (round === 1 ? mode : `${mode}-r${round}`)
  const log = (kind, sha, mode) => join(WORK, 'logs', name, `${kind}-${sha.slice(0, 7)}-${label(mode)}.log`)
  // Reapplying the overlay over an unchanged tree must select nothing but earlier failures.
  const checkUnchanged = async (checkout, mode, command, seed) => {
    const sha = seed.commit
    checkout.advance(sha, { reinstall: true })
    const again = record(checkout, { kind: 'unchanged', commit: sha, mode, ...(await run(checkout, command, log('unchanged', sha, mode))) })
    const extra = again.filesRun?.filter((file) => !seed.filesFailed.includes(file))
    if (!extra || extra.length) {
      checkout.save({ seeded: false })
      throw new UnchangedTreeError(`${mode} selected files on an unchanged tree: ${extra ?? again.error}`)
    }
  }

  if (!rows.some((row) => row.kind === 'gate' && row.commit === repo.head && !row.gateFailed)) {
    const checkout = new Checkout(name, 'gate')
    checkout.advance(repo.head)
    const result = await run(checkout, ['vitest', 'run'], log('gate', repo.head, 'full'))
    const ok = result.exitCode === 0 && result.filesRun?.length === repo.expect.files && result.testsPassed === repo.expect.passed
    record(checkout, { kind: 'gate', commit: repo.head, mode: 'full', ...result, ...(ok ? {} : { gateFailed: true }) })
    if (!ok) throw new Error(`the pinned head must pass ${repo.expect.files} files and ${repo.expect.passed} tests before timing`)
  }

  for (const [step, { sha }] of commits.entries()) {
    const order = modes.map((_, i) => modes[(i + step + round - 1) % modes.length])
    const pending = order.filter(([mode]) => !rows.some((r) => r.kind === 'timed' && r.commit === sha && r.mode === mode && (r.round ?? 1) === round))
    const ready = []
    // Checkouts, installs and seeding all finish before the first timed run of the step.
    for (const [mode, command] of pending) {
      const checkout = new Checkout(name, label(mode))
      const position = order.findIndex(([m]) => m === mode)
      // Untimed first run, so the mode has records from the previous commit. If that commit
      // cannot run, this one is timed without records and marked `unseeded`.
      if (!checkout.state.seeded) {
        const base = step === 0 ? series.start : commits[step - 1].sha
        try {
          checkout.advance(base)
          const seed = record(checkout, { kind: 'seed', commit: base, mode, ...(await run(checkout, command, log('seed', base, mode))) })
          if (!seed.error) {
            checkout.save({ seeded: true })
            if (mode !== 'full') await checkUnchanged(checkout, mode, command, seed)
          }
        } catch (error) {
          if (error instanceof UnchangedTreeError) throw error
          record(checkout, { kind: 'seed', commit: base, mode, error: error.message })
        }
      }
      try {
        checkout.advance(sha)
        ready.push({ checkout, mode, command, position })
      } catch (error) {
        record(checkout, { kind: 'timed', commit: sha, mode, order: position, error: error.message })
      }
    }
    const unchecked = []
    for (const { checkout, mode, command, position } of ready) {
      // An interrupted run may have updated the recordings without saving a row.
      if (checkout.state.running === sha) restoreCaches(checkout)
      else saveCaches(checkout)
      checkout.save({ running: sha })
      const unseeded = checkout.state.seeded ? {} : { unseeded: true }
      const result = await run(checkout, command, log('timed', sha, mode))
      const row = record(checkout, { kind: 'timed', commit: sha, mode, order: position, ...unseeded, ...result })
      if (unseeded.unseeded && !result.error && mode !== 'full') unchecked.push([checkout, mode, command, row])
      checkout.save({ running: null, ...(result.error ? {} : { seeded: true }) })
    }
    // A mode whose seed could not run gets the check here, after the step's timed runs.
    for (const args of unchecked) await checkUnchanged(...args)
  }
}

if (fs.realpathSync(process.argv[1]) === import.meta.filename) {
  await main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
