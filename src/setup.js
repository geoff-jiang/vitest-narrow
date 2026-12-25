// Injected first into every test file: reports which functions the file executed.
import { aroundAll } from 'vitest'

// builtins are taken this way so that a test's vi.mock or fake timers cannot replace them
const { Session } = process.getBuiltinModule('node:inspector/promises')
const { writeFileSync } = process.getBuiltinModule('node:fs')
const { randomUUID } = process.getBuiltinModule('node:crypto')
const { fileURLToPath } = process.getBuiltinModule('node:url')

const dir = process.env.VITEST_NARROW_DIR
// Source evaluated before recording starts (snapshot serializers, custom runners) can have run unseen.
// A custom environment loads its source out of sight altogether, so then everything counts.
const worker = globalThis.__vitest_worker__
const builtin = ['node', 'jsdom', 'happy-dom', 'edge-runtime'].includes(worker.ctx.environment.name)
const early = !builtin || [...worker.evaluatedModules.idToModuleMap.values()].map((m) => m.file)

const session = new Session()
session.connect()
await session.post('Profiler.enable')
await session.post('Profiler.startPreciseCoverage', { callCount: false, detailed: false })

// aroundAll, registered first, is outside every beforeAll, afterAll and file fixture of the test file
// shortcut: cleanup of worker-scoped fixtures runs later and is not recorded, hook the runner if that bites
aroundAll(async (runFile) => {
  await runFile()
  const { result } = await session.post('Profiler.takePreciseCoverage')
  await session.post('Debugger.enable')
  const scripts = []
  for (const { scriptId, url, functions } of result) {
    const path = url.startsWith('file:') ? fileURLToPath(url) : url
    if (!/^(\/|[a-z]:)/i.test(path) || path.includes('node_modules')) continue
    const { scriptSource } = await session.post('Debugger.getScriptSource', { scriptId })
    const ran = functions.map((f) => f.ranges[0]).filter((r) => r.count > 0).map((r) => [r.startOffset, r.endOffset])
    scripts.push({ path, source: scriptSource, ran })
  }
  session.disconnect()
  const { filepath, config } = worker
  writeFileSync(`${dir}/${randomUUID()}.json`, JSON.stringify({ file: filepath, project: config.name ?? '', early, scripts }))
})
