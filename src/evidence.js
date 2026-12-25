// Recordings: what each test file executed and the source it ran against, and the decision they support.
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, matchesGlob, relative, resolve } from 'node:path'
import { compare, executed, sha, stripSourceMap, summarize, version } from './source.js'

const FORMAT = 2
const SETUP = join(import.meta.dirname, 'setup.js')
const SCRIPT = /\.[cm]?[jt]sx?$/

function hashFile(file, before = Infinity) {
  try {
    // modified during the run: what ran is unknown, so the hash must never match
    return statSync(file).mtimeMs > before ? null : sha(readFileSync(file))
  } catch {
    return 'missing'
  }
}

// Why a project cannot be recorded or narrowed, or null.
export function unsupported(vitest, project) {
  if (vitest.config.coverage.enabled) return 'coverage is enabled'
  if (project.config.browser.enabled) return 'browser mode'
  // VM pools isolate each file in a context, whatever `isolate` says
  if (project.config.isolate === false && !project.config.pool.startsWith('vm')) return '`isolate: false`'
  return null
}

export function inject(project) {
  project.config.setupFiles = [SETUP, ...project.config.setupFiles]
  // parallel setup files could execute functions before recording starts
  project.config.sequence = { ...project.config.sequence, setupFiles: 'list' }
}

export class Evidence {
  constructor(vitest) {
    this.vitest = vitest
    this.path = join(vitest.viteConfig.cacheDir, 'vitest-narrow.json')
    this.tests = {}
    this.versions = {}
    this.current = new Map()
    try {
      const stored = JSON.parse(readFileSync(this.path, 'utf8'))
      if (stored.format === FORMAT) ({ tests: this.tests, versions: this.versions } = stored)
    } catch {
      // none yet, or damaged: every test file is kept
    }
  }

  key(spec) {
    return `${spec.project.name}\0${relative(this.vitest.config.root, spec.moduleId)}`
  }

  // the modules Vitest recorded for a test file, which is what its baseline selection looks at
  dependencies(spec) {
    const cache = this.vitest.cache._dependencies.get(spec.project)
    const record = cache?.files.get(relative(this.vitest.config.root, spec.moduleId))
    return record?.deps.map((i) => cache.modules[i]).filter((file) => file !== SETUP)
  }

  // files whose change discards a project's recordings
  globalFiles(project) {
    const { envDir, mode } = project.vite.config
    const env = typeof envDir === 'string' ? ['.env', '.env.local', `.env.${mode}`, `.env.${mode}.local`] : []
    const cache = this.vitest.cache._dependencies.get(project)
    return [
      ...this.vitest.vite.config.configFileDependencies,
      ...project.vite.config.configFileDependencies,
      ...env.map((name) => resolve(envDir, name)),
      ...[project.config.globalSetup].flat(),
      ...(cache?.globalSetup?.deps.map((i) => cache.modules[i]) ?? []),
      ...project.config.setupFiles,
    ].filter((file) => file !== SETUP)
  }

  trusted(spec, recording) {
    return (
      recording.vitest === this.vitest.version &&
      this.globalFiles(spec.project).every((file) => file in recording.globals) &&
      Object.entries(recording.globals).every(([file, hash]) => hashFile(file) === hash)
    )
  }

  // the transformed code of `file`, kept for the whole decision because most test files share their modules
  compile(spec, environment, file) {
    const id = `${spec.project.name}\0${environment}\0${file}`
    if (!this.current.has(id)) {
      const compiled = spec.project.vite.environments[environment].transformRequest(file).then(({ code }) => {
        const stripped = stripSourceMap(code)
        let parsed
        // few files differ, so most never need parsing
        return { hash: sha(stripped), version: () => (parsed ??= version(summarize(stripped))) }
      })
      compiled.catch(() => {}) // handled by whoever awaits it
      this.current.set(id, compiled)
    }
    return this.current.get(id)
  }

  // what differs in `file` since `recorded`, transformed the way the test file executed it
  async change(spec, environment, file, recorded) {
    // same bytes can still compile differently (`import.meta.glob`, resolution), so compare those too
    if (hashFile(file) === recorded.hash && !recorded.version) return { changed: [] }
    if (!SCRIPT.test(file)) return { fallback: 'not a JavaScript or TypeScript file' }
    if (!recorded.version) return { fallback: 'no recording of its functions' }
    try {
      const now = await this.compile(spec, environment, file)
      const before = this.versions[recorded.version]
      if (now.hash === before.code) return { changed: [] }
      const result = compare(before, now.version())
      // what ran that early is not in the recording
      return recorded.early && result.changed?.length ? { fallback: 'it can run before recording starts' } : result
    } catch {
      return { fallback: hashFile(file) === 'missing' ? 'file deleted' : 'cannot be parsed' }
    }
  }

  /** Whether a baseline test file has to run, with the reason and the source files that fell back. */
  async decide(spec) {
    const fallbacks = []
    const keep = (reason) => ({ keep: true, reason, fallbacks })
    const recording = this.tests[this.key(spec)]
    const dependencies = this.dependencies(spec)
    const why = spec.pool === 'typescript' ? 'type-checking tests' : unsupported(this.vitest, spec.project)
    if (why) return keep(why)
    if (!recording || !dependencies) return keep('no recording')
    if (this.vitest.cache.getTestSpecificationResult(spec)?.failed) return keep('failed last time')
    if (!this.trusted(spec, recording)) return keep('configuration, setup files or Vitest version changed')

    const related = new Set(this.vitest.config.related)
    const triggers = this.vitest.config.forceRerunTriggers
    if ([...related].some((file) => triggers.some((glob) => matchesGlob(file, glob)))) return keep('forceRerunTriggers')

    let reason = dependencies.some((file) => related.has(file)) ? null : 'selected for a reason unknown to vitest-narrow'
    const missed = []
    let recompiled
    for (const [file, { version }] of Object.entries(recording.deps)) if (version) this.compile(spec, recording.environment, file)
    for (const file of new Set([...dependencies, ...Object.keys(recording.deps)])) {
      const recorded = recording.deps[file]
      const path = relative(this.vitest.config.root, file)
      if (!recorded) {
        reason ??= `${path} is not in the recording`
      } else if (file === spec.moduleId && hashFile(file) !== recorded.hash) {
        reason ??= 'test file changed'
      } else {
        const { changed, fallback } = await this.change(spec, recording.environment, file, recorded)
        if (fallback && hashFile(file) === recorded.hash) {
          // an edit elsewhere did this, so that edit is the better reason if there is one
          if (file !== spec.moduleId) fallbacks.push(file)
          recompiled ??= `${path}: compiles differently, ${fallback}`
        } else if (fallback) {
          fallbacks.push(file)
          reason ??= `${path}: ${fallback}`
        } else {
          const hit = changed.find((name) => recorded.ran.includes(name))
          if (hit) reason ??= `executed ${hit} in ${path}`
          else if (changed.length) missed.push(`did not execute ${changed.join(', ')} in ${path}`)
          else if (hashFile(file) !== recorded.hash) missed.push(`only types, comments or formatting changed in ${path}`)
          else if (related.has(file)) missed.push(`contents of ${path} unchanged`)
        }
      }
    }
    reason ??= recompiled
    return reason ? keep(reason) : { keep: false, reason: missed.join('; '), fallbacks }
  }

  /** Replace the recordings of the test files that ran with what the workers reported in `dir`. */
  async record(specs, dir, startTime) {
    const reports = new Map()
    for (const name of readdirSync(dir)) {
      const report = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      reports.set(`${report.project}\0${relative(this.vitest.config.root, report.file)}`, report)
    }
    const summaries = new Map()
    for (const spec of specs) {
      const key = this.key(spec)
      delete this.tests[key]
      const report = reports.get(key)
      const dependencies = this.dependencies(spec)
      const module = spec.testModule
      // a run that skips tests by name cannot show what the whole file executes
      if (!report || !dependencies || this.vitest.isCancelling || this.vitest.config.testNamePattern || this.vitest.config.tagsFilter?.length) continue
      if (module?.state() !== 'passed') continue
      const environment = module.viteEnvironment?.name
      if (!spec.project.vite.environments[environment]) continue

      const deps = {}
      for (const file of dependencies) {
        const scripts = report.scripts.filter((s) => s.path.split('?')[0] === file)
        const recorded = { hash: hashFile(file, startTime), version: null, ran: [] }
        deps[file] = recorded
        if (report.early === true || report.early.includes(file)) recorded.early = true
        if (!recorded.hash || !scripts.length || !SCRIPT.test(file)) continue
        const id = `${spec.project.name}\0${environment}\0${file}`
        try {
          if (!summaries.has(id)) {
            const { code } = await spec.project.vite.environments[environment].transformRequest(file)
            const stripped = stripSourceMap(code)
            summaries.set(id, summarize(stripped))
          }
        } catch {
          continue
        }
        const summary = summaries.get(id)
        const ran = new Set()
        const matched = scripts.every(({ path, source, ran: ranges }) => {
          // the executed source is the transformed code inside Vitest's wrapper
          const offset = source.indexOf(summary.code)
          if (offset < 0 || path !== file) return false
          const inside = ranges.map(([start, end]) => [start - offset, end - offset])
          executed(summary.functions, inside).forEach((name) => ran.add(name))
          return true
        })
        if (!matched) continue
        const stored = version(summary)
        recorded.version = sha(JSON.stringify(stored))
        recorded.ran = [...ran]
        this.versions[recorded.version] = stored
      }
      this.tests[key] = {
        vitest: this.vitest.version,
        environment,
        globals: Object.fromEntries(this.globalFiles(spec.project).map((file) => [file, hashFile(file, startTime)])),
        deps,
      }
    }
    this.save()
  }

  save() {
    const used = new Set(Object.values(this.tests).flatMap((t) => Object.values(t.deps).map((d) => d.version)))
    const versions = Object.fromEntries(Object.entries(this.versions).filter(([id]) => used.has(id)))
    mkdirSync(dirname(this.path), { recursive: true })
    writeFileSync(`${this.path}.tmp`, JSON.stringify({ format: FORMAT, tests: this.tests, versions }))
    renameSync(`${this.path}.tmp`, this.path)
  }
}
