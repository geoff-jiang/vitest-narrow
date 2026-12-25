// Recordings: what each test file executed and the source it ran against, and the decision they support.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, matchesGlob, relative, resolve } from 'node:path'
import { compare, executed, sha, stripSourceMap, summarize, version } from './source.js'

const FORMAT = 6
const SETUP = join(import.meta.dirname, 'setup.js')
// what this tool adds to every test file
const OWN = [SETUP, join(import.meta.dirname, 'strip.js')]
const SCRIPT = /\.[cm]?[jt]sx?$/
// files that change how a module resolves, installs or transforms without being loaded by a test
const MANIFEST = /^(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-(lock|workspace)\.yaml|bun\.lockb?|deno\.lock|[jt]sconfig.*\.json|\.pnp\.cjs)$/
// what is installed, for installs that leave the lockfile alone
const INSTALLED = ['.package-lock.json', '.yarn-integrity', '.pnpm/lock.yaml']

// the manifests in the directories of `files` and every directory above them
function manifests(files, listed) {
  const found = new Set()
  const seen = new Set()
  for (const file of files) {
    for (let dir = dirname(file); !seen.has(dir); dir = dirname(dir)) {
      seen.add(dir)
      if (!listed.has(dir)) {
        let names = []
        try {
          names = readdirSync(dir).filter((name) => MANIFEST.test(name))
        } catch {}
        const installed = INSTALLED.map((name) => join('node_modules', name)).filter((name) => existsSync(join(dir, name)))
        listed.set(dir, [...names, ...installed].map((name) => join(dir, name)))
      }
      listed.get(dir).forEach((manifest) => found.add(manifest))
    }
  }
  return found
}

function hashFile(file, before = Infinity) {
  try {
    // modified during the run: what ran is unknown, so the hash must never match
    return statSync(file).mtimeMs > before ? null : sha(readFileSync(file))
  } catch {
    return 'missing'
  }
}

// a release bumps `version`, which changes nothing for the tests
function hashManifest(file, before) {
  const hash = hashFile(file, before)
  if (!hash || hash === 'missing' || basename(file) !== 'package.json') return hash
  try {
    const { version, ...rest } = JSON.parse(readFileSync(file, 'utf8'))
    return sha(JSON.stringify(rest))
  } catch {
    return hash
  }
}

// Why a project cannot be recorded or narrowed, or null.
export function unsupported(vitest, project) {
  if (vitest.config.coverage.enabled) return 'coverage is enabled'
  if (vitest.config.shard) return 'sharding is set in config'
  if (project.config.testNamePattern || vitest.config.testNamePattern || vitest.config.tagsFilter?.length) return 'a test-name filter is set in config'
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
  constructor(vitest, watch) {
    this.vitest = vitest
    this.watch = watch
    this.path = join(vitest.viteConfig.cacheDir, 'vitest-narrow.json')
    this.tests = {}
    this.versions = {}
    this.current = new Map()
    this.listed = new Map()
    this.hashes = new Map()
    this.listings = new Map()
    this.stored = new Map()
    this.lost = true
    try {
      // a checksum, since damage that still parses could remove a test file
      const [checksum, body] = readFileSync(this.path, 'utf8').split('\n')
      const stored = checksum === sha(body) && JSON.parse(body)
      if (stored.format === FORMAT) {
        ;({ tests: this.tests, versions: this.versions } = stored)
        this.lost = false
      }
    } catch {
      // none yet, or damaged: every test file runs
    }
  }

  key(spec) {
    return `${spec.project.name}\0${relative(this.vitest.config.root, spec.moduleId)}`
  }

  // the modules Vitest recorded for a test file, which is what its baseline selection looks at
  dependencies(spec) {
    const cache = this.vitest.cache._dependencies.get(spec.project)
    const record = cache?.files.get(relative(this.vitest.config.root, spec.moduleId))
    return record?.deps.map((i) => cache.modules[i]).filter((file) => !OWN.includes(file))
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
    ].filter((file) => !OWN.includes(file))
  }

  manifestsFor(project, dependencies) {
    return manifests([join(project.config.root, 'package.json'), ...dependencies], this.listed)
  }

  trusted(spec, recording) {
    const same = (recorded, files, hash) => {
      const current = (file) => {
        const id = `${hash.name}\0${file}`
        if (!this.hashes.has(id)) this.hashes.set(id, hash(file))
        return this.hashes.get(id)
      }
      return [...files].every((file) => file in recorded) && Object.entries(recorded).every(([file, value]) => current(file) === value)
    }
    return (
      recording.vitest === this.vitest.version &&
      recording.node === process.version &&
      same(recording.globals, this.globalFiles(spec.project), hashFile) &&
      same(recording.manifests, this.manifestsFor(spec.project, Object.keys(recording.deps)), hashManifest)
    )
  }

  hash(file) {
    const id = `${hashFile.name}\0${file}`
    if (!this.hashes.has(id)) this.hashes.set(id, hashFile(file))
    return this.hashes.get(id)
  }

  // The names in every directory an import of one of `files` can look in, since a new file can take an import over.
  // Null if one changed after `before`: what the run saw is unknown.
  layout(files, before = Infinity) {
    const { root } = this.vitest.config
    const dirs = new Set()
    for (const file of files) {
      for (let dir = dirname(file); !dirs.has(dir) && (dir === root || !`${root}/`.startsWith(`${dir}/`)); dir = dirname(dir)) {
        dirs.add(dir)
        if (dir === root) break
      }
    }
    const listings = []
    for (const dir of [...dirs].sort()) {
      if (!this.listings.has(dir)) {
        let listing = null
        try {
          listing = { changed: statSync(dir).mtimeMs, names: readdirSync(dir).sort() }
        } catch {}
        this.listings.set(dir, listing)
      }
      const listing = this.listings.get(dir)
      if (!listing || listing.changed > before) return null
      listings.push([dir, listing.names])
    }
    return sha(JSON.stringify(listings))
  }

  // Whether imports still lead to the files they led to for `recording`.
  settled(recording) {
    return recording.layout !== null && recording.layout === this.layout(Object.keys(recording.deps))
  }

  // The name of the code that Vitest has in its module cache for `module`, a file or a file with a query, as it is now,
  // and will run instead of compiling it. Null if it will compile it: the cache is off or was cleared, or a glob import or a plugin rules it out.
  storedCode(project, environment, module) {
    const id = `${project.name}\0${environment}\0${module}`
    if (!this.stored.has(id)) {
      let path = null
      try {
        const { config } = project
        const env = project.vite.environments[environment]
        if (config.fsModuleCache === true) path = this.vitest.cache._modules.generateCachePath(config, env, module, readFileSync(module.split('?')[0], 'utf8'))
      } catch {}
      this.stored.set(id, path && existsSync(path) ? basename(path) : null)
    }
    return this.stored.get(id)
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

  // What the modules of a file without a recording of its functions compiled to: `[module, hash, name in Vitest's cache]`.
  // The hash is null if what ran is not what the module compiles to now, so that no comparison can clear it.
  async compiled(spec, environment, file, scripts) {
    if (scripts.length && scripts.every(({ native }) => native)) return []
    const ran = new Map(scripts.map(({ path, hash }) => [path, hash]))
    if (!ran.size) ran.set(file, undefined)
    return Promise.all(
      [...ran].map(async ([module, executed]) => {
        const hash = await this.hashOfCode(spec, environment, module)
        return [module, executed === undefined || executed === hash ? hash : null, this.storedCode(spec.project, environment, module)]
      }),
    )
  }

  // 'none' for a file that does not compile, such as a binary one
  hashOfCode(spec, environment, module) {
    return this.compile(spec, environment, module).then(
      ({ hash }) => hash,
      () => 'none',
    )
  }

  async sameCode(spec, environment, { codes }, settled) {
    for (const [module, hash, stored] of codes) {
      if (hash && stored && settled && this.storedCode(spec.project, environment, module) === stored) continue
      if (!hash || (await this.hashOfCode(spec, environment, module)) !== hash) return false
    }
    return true
  }

  // Whether `file`, with the same bytes, has to be compiled to know that it still compiles to the same.
  recompiles(spec, environment, file, recorded, settled) {
    const stored = settled && this.storedCode(spec.project, environment, file)
    return !stored || !this.versions[recorded.version].stored.includes(stored)
  }

  // what differs in `file` since `recorded`, transformed the way the test file executed it
  async change(spec, environment, file, recorded, settled) {
    // same bytes can still compile differently (`import.meta.glob`, resolution), so compare those too
    if (this.hash(file) === recorded.hash) {
      const same = recorded.version
        ? !this.recompiles(spec, environment, file, recorded, settled)
        : await this.sameCode(spec, environment, recorded, settled)
      if (same) return { changed: [] }
    }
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
      return { fallback: this.hash(file) === 'missing' ? 'file deleted' : 'cannot be parsed' }
    }
  }

  /** Whether a baseline test file has to run, with the reason and the source files that fell back. */
  async decide(spec) {
    const fallbacks = []
    const keep = (reason) => ({ keep: true, reason, fallbacks })
    const recording = this.tests[this.key(spec)]
    const dependencies = this.dependencies(spec)
    const why = spec.pool === 'typescript' ? 'type-checking tests' : this.unsupported(spec.project)
    if (why) return keep(why)
    if (recording?.owed) return keep('did not pass or finish last time')
    if (!recording || !dependencies) return keep('no recording')
    if (this.vitest.cache.getTestSpecificationResult(spec)?.failed) return keep('failed last time')
    if (!this.trusted(spec, recording)) return keep('configuration, setup files, dependencies or Vitest version changed')

    const related = new Set(this.vitest.config.related)
    const triggers = this.vitest.config.forceRerunTriggers
    if ([...related].some((file) => triggers.some((glob) => matchesGlob(file, glob)))) return keep('forceRerunTriggers')

    let reason = dependencies.some((file) => related.has(file)) ? null : 'selected for a reason unknown to vitest-narrow'
    const missed = []
    let recompiled
    const settled = this.settled(recording)
    for (const [file, recorded] of Object.entries(recording.deps)) {
      const same = this.hash(file) === recorded.hash
      if (recorded.version && (!same || this.recompiles(spec, recording.environment, file, recorded, settled))) this.compile(spec, recording.environment, file)
    }
    for (const file of new Set([...dependencies, ...Object.keys(recording.deps)])) {
      const recorded = recording.deps[file]
      const path = relative(this.vitest.config.root, file)
      if (!recorded) {
        reason ??= `${path} is not in the recording`
      } else if (file === spec.moduleId && this.hash(file) !== recorded.hash) {
        reason ??= 'test file changed'
      } else {
        const { changed, fallback } = await this.change(spec, recording.environment, file, recorded, settled)
        if (fallback && this.hash(file) === recorded.hash) {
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
          else if (this.hash(file) !== recorded.hash) missed.push(`only types, comments or formatting changed in ${path}`)
          else if (related.has(file)) missed.push(`contents of ${path} unchanged`)
        }
      }
    }
    reason ??= recompiled
    return reason ? keep(reason) : { keep: false, reason: missed.join('; '), fallbacks }
  }

  unsupported(project) {
    return this.watch ? 'watch mode is set in config' : unsupported(this.vitest, project)
  }

  /** Test files outside `run` that must run although Vitest's selection has no reason to. */
  async owed(run) {
    const id = (spec) => `${this.key(spec)}\0${spec.pool}`
    const running = new Set(run.map(id))
    const all = await this.vitest.globTestSpecifications()
    return all.filter((spec) => !running.has(id(spec)) && (this.lost || this.tests[this.key(spec)]?.owed))
  }

  /** Before a run: a test file that is not seen to finish and pass stays owed, however the process ends. */
  expect(specs) {
    for (const spec of specs) {
      if (spec.pool === 'typescript') continue
      const key = this.key(spec)
      if (this.unsupported(spec.project)) delete this.tests[key]
      else this.tests[key] = { owed: true }
    }
    this.save()
  }

  /** Replace the recordings of the test files that ran with what the workers reported in `dir`. */
  async record(specs, dir, startTime) {
    const reports = new Map()
    for (const name of readdirSync(dir)) {
      const report = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      reports.set(`${report.project}\0${relative(this.vitest.config.root, report.file)}`, report)
    }
    const summaries = new Map()
    // most test files share their modules, and what ran is what was on disk when the run started
    const hashes = new Map()
    const once = (hash) => (file) => {
      const id = `${hash.name}\0${file}`
      if (!hashes.has(id)) hashes.set(id, hash(file, startTime))
      return hashes.get(id)
    }
    const hashOf = once(hashFile)
    // an error outside any test leaves the module "passed"
    const errors = this.vitest.state.getUnhandledErrors()
    this.listed.clear()
    this.listings.clear()
    this.stored.clear()
    this.current.clear()
    for (const spec of specs) {
      const key = this.key(spec)
      const module = spec.testModule
      const state = module?.state()
      // a cancelled run, such as by `bail`, may have skipped tests of a file that looks finished
      if (spec.pool === 'typescript' || this.vitest.isCancelling || (state !== 'passed' && state !== 'skipped')) continue
      if (errors.some((error) => !error.VITEST_TEST_PATH || error.VITEST_TEST_PATH === spec.moduleId)) continue
      delete this.tests[key]
      const report = reports.get(key)
      const dependencies = this.dependencies(spec)
      if (state !== 'passed' || !report || !dependencies || this.unsupported(spec.project)) continue
      const environment = module.viteEnvironment?.name
      if (!spec.project.vite.environments[environment]) continue

      const deps = {}
      for (const file of dependencies) {
        const scripts = report.scripts.filter((s) => s.path.split('?')[0] === file)
        const recorded = { hash: hashOf(file), version: null, ran: [] }
        deps[file] = recorded
        if (report.early === true || report.early.includes(file)) recorded.early = true
        if (!recorded.hash || !scripts.length || !SCRIPT.test(file)) continue
        const id = `${spec.project.name}\0${environment}\0${file}`
        try {
          if (!summaries.has(id)) {
            const { code } = await spec.project.vite.environments[environment].transformRequest(file)
            const summary = summarize(stripSourceMap(code))
            const stored = version(summary)
            const versionId = sha(JSON.stringify(stored))
            const name = this.storedCode(spec.project, environment, file)
            // the same code can be stored under several names, such as for a file edited back
            const names = new Set(this.versions[versionId]?.stored)
            if (name) names.add(name)
            summaries.set(id, { summary, versionId, stored: { ...stored, stored: [...names] } })
          }
        } catch {
          continue
        }
        const { summary, stored, versionId } = summaries.get(id)
        // anything else ran than what the file compiles to now
        if (scripts.some(({ path, hash }) => path !== file || hash !== stored.code)) continue
        recorded.version = versionId
        recorded.ran = [...new Set(scripts.flatMap(({ ran }) => executed(summary.functions, ran)))]
        this.versions[recorded.version] = stored
      }
      // every other file is compared by what its modules compile to
      for (const [file, recorded] of Object.entries(deps)) {
        if (recorded.version || !recorded.hash) continue
        recorded.codes = await this.compiled(spec, environment, file, report.scripts.filter((s) => s.path.split('?')[0] === file))
      }
      this.tests[key] = {
        vitest: this.vitest.version,
        node: process.version,
        environment,
        layout: this.layout(dependencies, startTime),
        globals: Object.fromEntries(this.globalFiles(spec.project).map((file) => [file, hashOf(file)])),
        manifests: Object.fromEntries([...this.manifestsFor(spec.project, dependencies)].map((file) => [file, once(hashManifest)(file)])),
        deps,
      }
    }
    this.save()
  }

  save() {
    const used = new Set(Object.values(this.tests).flatMap((t) => Object.values(t.deps ?? {}).map((d) => d.version)))
    const versions = Object.fromEntries(Object.entries(this.versions).filter(([id]) => used.has(id)))
    mkdirSync(dirname(this.path), { recursive: true })
    const body = JSON.stringify({ format: FORMAT, tests: this.tests, versions })
    writeFileSync(`${this.path}.tmp`, `${sha(body)}\n${body}`)
    renameSync(`${this.path}.tmp`, this.path)
  }
}
