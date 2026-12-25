#!/usr/bin/env node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import vitestPackage from 'vitest/package.json' with { type: 'json' }

const args = process.argv.slice(2)
if (args.some((arg) => arg !== '--explain')) {
  console.error('vitest-narrow takes only --explain. Run it from the project root.')
  process.exit(1)
}

// older versions lack APIs that the imports below need, so they come after this check
const [major, minor] = vitestPackage.version.split('.').map(Number)
if (major < 5 || (major === 5 && minor < 1)) {
  console.error(`vitest-narrow: stopped: Vitest ${vitestPackage.version} is not supported, 5.1 or later is required`)
  process.exit(1)
}
const { createVitest } = await import('vitest/node')
const { Evidence, inject, unsupported } = await import('./src/evidence.js')

// what `vitest run` sets before it creates Vitest
process.env.TEST = 'true'
process.env.VITEST = 'true'
process.env.NODE_ENV ??= 'test'
const dir = mkdtempSync(join(tmpdir(), 'vitest-narrow-'))
process.env.VITEST_NARROW_DIR = dir
// Vitest ends the process itself on SIGINT and SIGTERM, which skips `finally`
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

const files = (n) => `${n} test file${n === 1 ? '' : 's'}`

let vitest
try {
  // `watch` cannot be passed as an option: that would hide that the config asks for it
  let watch
  const noWatch = {
    name: 'vitest-narrow',
    enforce: 'pre',
    config(config) {
      watch = config.test?.watch
      return { test: { watch: false } }
    },
  }
  vitest = await createVitest({ sinceLastRun: true }, { plugins: [noWatch] })
  await vitest.standalone()
  for (const project of vitest.projects) {
    const why = watch ? 'watch mode is set in config, running once' : unsupported(vitest, project)
    if (why) console.log(`vitest-narrow: not narrowing ${project.name || 'this project'} (${why}), using the baseline selection`)
    else inject(project)
    if (project.config.typecheck.enabled) console.log('vitest-narrow: not narrowing type-checking tests, using the baseline selection')
  }

  // edits from here on may or may not reach the tests, so they are not trusted as recorded
  const startTime = Date.now()
  const baseline = await vitest.getRelevantTestSpecifications()
  const evidence = new Evidence(vitest, watch)
  await vitest.cache._dependencies.read()
  const run = []
  const fallbacks = new Set()
  const reasons = []
  const label = (spec) => relative(vitest.config.root, spec.moduleId) + (vitest.projects.length > 1 ? ` [${spec.project.name}]` : '')
  for (const spec of baseline) {
    const decision = await evidence.decide(spec)
    if (decision.keep) run.push(spec)
    reasons.push(`${decision.keep ? 'kept   ' : 'removed'} ${label(spec)}: ${decision.reason}`)
    decision.fallbacks.forEach((file) => fallbacks.add(file))
  }
  const removed = baseline.length - run.length
  const owed = await evidence.owed(run)
  run.push(...owed)
  owed.forEach((spec) => reasons.push(`kept    ${label(spec)}: no trusted recording of it passing`))
  // the run must transform what is on disk then, not what was compared just now
  for (const project of vitest.projects) {
    for (const env of Object.values(project.vite.environments)) {
      env.moduleGraph.invalidateAll()
      vitest.cache._modules.invalidateAllCachePaths(env)
    }
  }
  console.log(
    `vitest-narrow: ${files(run.length)} run, ${removed} removed, ${fallbacks.size} source file${fallbacks.size === 1 ? '' : 's'} fell back`,
  )
  if (args.length) reasons.sort().forEach((line) => console.log(line))

  if (run.length) {
    evidence.expect(run)
    await vitest.runTestSpecifications(run, true)
    await evidence.record(run, dir, startTime)
  } else if (!baseline.length && !vitest.config.passWithNoTests && !(await vitest.globTestSpecifications()).length) {
    console.error('No test files found, exiting with code 1')
    process.exitCode = 1
  }
} catch (error) {
  if (/requires the "cache" option/.test(error.message)) {
    console.error('vitest-narrow: stopped: `cache: false` is set, and Vitest needs its cache to select affected test files')
  } else console.error(error)
  process.exitCode = 1
} finally {
  await vitest?.exit()
}
