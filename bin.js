#!/usr/bin/env node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { createVitest } from 'vitest/node'
import { Evidence, inject, unsupported } from './src/evidence.js'

const args = process.argv.slice(2)
if (args.some((arg) => arg !== '--explain')) {
  console.error('vitest-narrow takes only --explain. Run it from the project root.')
  process.exit(1)
}

// what `vitest run` sets before it creates Vitest
process.env.TEST = 'true'
process.env.VITEST = 'true'
process.env.NODE_ENV ??= 'test'
const dir = mkdtempSync(join(tmpdir(), 'vitest-narrow-'))
process.env.VITEST_NARROW_DIR = dir

const files = (n) => `${n} test file${n === 1 ? '' : 's'}`

let vitest
try {
  vitest = await createVitest({ watch: false, sinceLastRun: true })
  await vitest.standalone()
  for (const project of vitest.projects) {
    const why = unsupported(vitest, project)
    if (why) console.log(`vitest-narrow: not narrowing ${project.name || 'this project'} (${why}), using the baseline selection`)
    else inject(project)
  }

  // edits from here on may or may not reach the tests, so they are not trusted as recorded
  const startTime = Date.now()
  const baseline = await vitest.getRelevantTestSpecifications()
  const evidence = new Evidence(vitest)
  await vitest.cache._dependencies.read()
  const run = []
  const fallbacks = new Set()
  const reasons = []
  for (const spec of baseline) {
    const decision = await evidence.decide(spec)
    if (decision.keep) run.push(spec)
    const project = vitest.projects.length > 1 ? ` [${spec.project.name}]` : ''
    const file = relative(vitest.config.root, spec.moduleId)
    reasons.push(`${decision.keep ? 'kept   ' : 'removed'} ${file}${project}: ${decision.reason}`)
    decision.fallbacks.forEach((file) => fallbacks.add(file))
  }
  // the run must transform what is on disk then, not what was compared just now
  for (const project of vitest.projects) {
    Object.values(project.vite.environments).forEach((env) => env.moduleGraph.invalidateAll())
  }
  console.log(
    `vitest-narrow: ${files(run.length)} run, ${baseline.length - run.length} removed, ${fallbacks.size} source file${fallbacks.size === 1 ? '' : 's'} fell back`,
  )
  if (args.length) reasons.sort().forEach((line) => console.log(line))

  if (run.length) {
    await vitest.runTestSpecifications(run, true)
    await evidence.record(run, dir, startTime)
  } else if (!baseline.length && !vitest.config.passWithNoTests && !(await vitest.globTestSpecifications()).length) {
    console.error('No test files found, exiting with code 1')
    process.exitCode = 1
  }
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  await vitest?.exit()
  rmSync(dir, { recursive: true, force: true })
}
