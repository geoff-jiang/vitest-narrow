// Injected first into every test file: reports which functions the file executed.
import { aroundAll } from 'vitest'
import { stripSourceMap } from './strip.js'

// builtins are taken this way so that a test's vi.mock or fake timers cannot replace them
const { Session } = process.getBuiltinModule('node:inspector/promises')
const { readFileSync, writeFileSync } = process.getBuiltinModule('node:fs')
const { createHash, randomUUID } = process.getBuiltinModule('node:crypto')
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

// what Vitest's evaluator puts after a module's code
const SUFFIX = '\n}}'

// How much Vitest put in front of a module's code to evaluate it, or undefined for one that Node loaded as it is.
// Vitest notes 0 for those that it asked Node to load.
const startOf = (path) => worker.moduleExecutionInfo?.get(path)?.startOffset || undefined

// The code of `path` and where it starts in the script of `length` characters that V8 has, or null if that is unclear.
function codeOf(path, length) {
  const start = startOf(path)
  let code
  if (start === undefined) {
    try {
      code = readFileSync(path, 'utf8')
    } catch {}
    return code?.length === length ? { code, start: 0 } : null
  }
  const modules = worker.evaluatedModules.idToModuleMap
  code = (modules.get(path) ?? modules.get(`mock:${path}`))?.meta?.code
  return code !== undefined && start + code.length + SUFFIX.length === length ? { code, start } : null
}

// aroundAll, registered first, is outside every beforeAll, afterAll and file fixture of the test file
// shortcut: cleanup of worker-scoped fixtures runs later and is not recorded, hook the runner if that bites
aroundAll(async (runFile) => {
  await runFile()
  const { result } = await session.post('Profiler.takePreciseCoverage')
  let debugging
  const scripts = []
  for (const { scriptId, url, functions } of result) {
    const path = url.startsWith('file:') ? fileURLToPath(url) : url
    if (!/^(\/|[a-z]:)/i.test(path) || path.includes('node_modules')) continue
    const length = Math.max(...functions.map((f) => f.ranges[0].endOffset))
    let found = codeOf(path, length)
    if (!found) {
      // `vi.resetModules` drops the code. Asking V8 for it is exact but slow: it first hashes every loaded script.
      debugging ??= session.post('Debugger.enable')
      await debugging
      const { scriptSource } = await session.post('Debugger.getScriptSource', { scriptId })
      const start = startOf(path)
      found = start === undefined ? { code: scriptSource, start: 0 } : { code: scriptSource.slice(start, -SUFFIX.length), start }
    }
    const ran = functions.map((f) => f.ranges[0]).filter((r) => r.count > 0).map((r) => [r.startOffset - found.start, r.endOffset - found.start])
    // Node runs a file as it is on disk, so its bytes say all about it
    scripts.push({ path, native: startOf(path) === undefined, hash: createHash('sha1').update(stripSourceMap(found.code)).digest('base64'), ran })
  }
  session.disconnect()
  const { filepath, config } = worker
  writeFileSync(`${dir}/${randomUUID()}.json`, JSON.stringify({ file: filepath, project: config.name ?? '', early, scripts }))
})
