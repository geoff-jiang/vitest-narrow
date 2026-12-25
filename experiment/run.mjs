// node experiment/run.mjs [--trial]   The whole experiment. Run it again to resume.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { REPOS, WORK } from './repos.mjs'

const { values } = parseArgs({ options: { trial: { type: 'boolean' } } })
// one timing per commit is noisy
const ROUNDS = values.trial ? 1 : 3
// a trial's rows must not count as the experiment's
const env = { ...process.env, REPLAY_WORK: values.trial ? join(WORK, 'trial') : WORK }
const names = Object.keys(REPOS)
const limit = values.trial ? ['--limit', '3'] : []
const steps = [
  ...Array.from({ length: ROUNDS }, (_, i) =>
    names.map((name) => ['replay.mjs', name, '--round', String(i + 1), ...(values.trial ? ['--commits', '2'] : [])]),
  ).flat(),
  ...names.map((name) => ['safety.mjs', name, ...limit]),
  ...names.map((name) => ['single.mjs', name, ...limit]),
  ['report.mjs'],
]

const failed = []
for (const [script, ...args] of steps) {
  console.log(`\n== ${script} ${args.join(' ')}`)
  const { status, signal } = spawnSync(process.execPath, [join(import.meta.dirname, script), ...args], { env, stdio: 'inherit' })
  if (signal) process.exit(1)
  if (status) failed.push(`${script} ${args.join(' ')}`)
}
if (failed.length) {
  console.error(`\nfailed: ${failed.join('; ')}`)
  process.exitCode = 1
}
