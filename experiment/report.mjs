// node experiment/report.mjs [dir]   Turns dir/results/ into dir/RESULTS.md. dir defaults to the work directory.
import * as fs from 'node:fs'
import { join } from 'node:path'
import { readJson, readRows } from './replay.mjs'
import { REPOS, WORK } from './repos.mjs'
import { DATA } from './safety.mjs'

const MIN_BUGS = 300
const MIN_SAVING = 0.3
const MAX_SLOWER = 0.05
// so that a result exactly on a threshold is not lost to rounding
const EPSILON = 1e-9

const CHANGES = {
  hono: '`vitest.config.ts` replaced: `src/` tests only, coverage off.',
  query: '`packages/react-query` only, type checking and coverage off.',
  msw: '`node` project only. **`test/support/alias.ts` is rewritten so tests import `src/` instead of the built `lib/` bundle.** As shipped, a source edit selects no tests.',
}

// The commits and the pass bar were fixed first; the tool was not, so readers have to know.
const TOOL_CHANGES = `## Changes to the tool after trial runs

The commits, the bug rule and the pass bar were fixed before any result. The tool was changed after trial runs on these same commits, so it may suit them better than others. Every row here was measured after the last change, and trial rows are not included.

- \`bcf96a1\`: a version bump or a pnpm reinstall no longer discards recordings. Found on query.
- \`9ebb588\`: recording no longer goes through V8's debugger. On msw, recording added 43% CPU time before and 19% after.
- \`54b7d48\`, \`eea749b\`: source files that Vitest will not compile again are no longer compiled to decide what to run. Found on hono, where that took 1 to 2.5 s with nothing changed.
- Two reviews of the code, not the experiment, found ways to miss a failure, and both are fixed. A complete earlier run of this experiment, before the second fix, measured hono 4.0% slower, query 1.1% faster and msw 10.2% slower than recorded mode, with no confirmed Miss over 300 bugs. Everything was then run again.`

const sum = (values) => values.reduce((a, b) => a + b, 0)

export function median(values) {
  if (!values.length) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2
}

const cpu = (row) => row.cpuUserSec + row.cpuSystemSec
const timing = (rows) => (rows.length ? { elapsed: median(rows.map((r) => r.elapsedSec)), cpu: median(rows.map(cpu)) } : undefined)

// one entry per commit and reason, with the modes and rounds it happened in
function grouped(left) {
  const groups = new Map()
  for (const { mode, round, ...rest } of left) {
    const key = JSON.stringify([rest.sha, rest.why.replace(/, see .*/, '')])
    if (!groups.has(key)) groups.set(key, { ...rest, why: rest.why.replace(/, see .*/, ''), modes: new Set(), rounds: new Set() })
    groups.get(key).modes.add(mode)
    groups.get(key).rounds.add(round)
  }
  return [...groups.values()].map((g) => ({ ...g, modes: [...g.modes], rounds: [...g.rounds].sort() }))
}

function speed({ commits, replay }) {
  const timed = replay.filter((r) => r.kind === 'timed')
  const left = []
  const perCommit = commits.map((sha) => {
    const modes = {}
    for (const mode of ['full', 'recorded', 'narrow']) {
      const rows = timed.filter((r) => r.commit === sha && r.mode === mode)
      const usable = rows.filter((r) => !r.error && !r.unseeded)
      modes[mode] = { attempted: rows.length > 0, ...timing(usable) }
      for (const row of rows) {
        const why = row.error ? `could not run: ${row.error.split('\n')[0]}` : row.unseeded ? 'unseeded' : null
        if (why) left.push({ sha, mode, round: row.round ?? 1, why, counted: false })
        else if (row.testsFailed || row.filesFailed.length) {
          left.push({ sha, mode, round: row.round ?? 1, why: `failed tests in ${row.filesFailed.join(', ')}`, counted: true })
        }
      }
    }
    return { sha, ...modes }
  })
  const compare = (mode) => {
    const both = perCommit.filter((c) => c[mode].elapsed !== undefined && c.narrow.elapsed !== undefined)
    const total = (m, key) => sum(both.map((c) => c[m][key]))
    const saved = both.map((c) => c[mode].elapsed - c.narrow.elapsed)
    return {
      commits: both.length,
      elapsed: { other: total(mode, 'elapsed'), narrow: total('narrow', 'elapsed') },
      cpu: { other: total(mode, 'cpu'), narrow: total('narrow', 'cpu') },
      saved: { median: median(saved), min: Math.min(...saved), max: Math.max(...saved) },
    }
  }
  const recorded = compare('recorded')
  // each round by itself, over the commits that count, to show how far the rounds agree
  const rounds = unique(timed.map((r) => r.round ?? 1)).sort().map((round) => {
    const total = (mode) =>
      sum(timed.filter((r) => (r.round ?? 1) === round && r.mode === mode && !r.error && !r.unseeded).map((r) => r.elapsedSec))
    return total('narrow') / total('recorded') - 1
  })
  const missing = perCommit.filter((c) => !c.full.attempted || !c.recorded.attempted || !c.narrow.attempted).length
  // a commit that only one mode could run says something about that mode, so leaving it out would not be fair
  const oneSided = perCommit.filter((c) => (c.recorded.elapsed === undefined) !== (c.narrow.elapsed === undefined)).map((c) => c.sha)
  return {
    recorded,
    full: compare('full'),
    rounds,
    left: grouped(left),
    missing,
    oneSided,
    complete: !missing && !oneSided.length && recorded.commits > 0,
    saving: recorded.commits ? 1 - recorded.elapsed.narrow / recorded.elapsed.other : undefined,
  }
}

const FALLBACK = /: (?:compiles differently, )?(configuration, setup files, dependencies or Vitest version changed|not a JavaScript or TypeScript file|no recording of its functions|functions added, removed, renamed or reordered(?: \(.*\))?|imports or exports changed|parameters or signature of .+ changed|top-level code, class fields or decorators changed|more than one function is named .+|it can run before recording starts|file deleted|cannot be parsed)$/

// The baseline is what recorded mode ran at the same commit. The files `vitest-narrow` itself says it removed are not:
// Vitest keeps selecting a removed file until it runs, so they add up over the commits.
function selection({ commits, replay }) {
  const shares = { narrowed: 0, 'partly narrowed': 0, 'run nothing': 0, 'no gain': 0 }
  const reasons = {}
  const totals = { commits: 0, narrow: 0, baseline: 0 }
  const first = (mode, sha) =>
    replay
      .filter((r) => r.kind === 'timed' && r.mode === mode && r.commit === sha && !r.error && !r.unseeded)
      .sort((a, b) => (a.round ?? 1) - (b.round ?? 1))[0]
  for (const sha of commits) {
    const row = first('narrow', sha)
    const recorded = first('recorded', sha)
    if (!row || !recorded) continue
    const lines = row.decisions ?? []
    const removed = recorded.filesRun.some((file) => !row.filesRun.includes(file))
    const fellBack = Number(lines.join('\n').match(/(\d+) source files? fell back/)?.[1] ?? 0)
    totals.commits++
    totals.narrow += row.filesRun.length
    totals.baseline += recorded.filesRun.length
    shares[!removed ? 'no gain' : !row.filesRun.length ? 'run nothing' : fellBack ? 'partly narrowed' : 'narrowed']++
    const seen = new Set()
    for (const line of lines.filter((l) => l.startsWith('kept '))) {
      const match = line.match(FALLBACK)
      if (!match) continue
      // one count per commit for each changed file and reason, however many test files load it
      const source = line.slice(line.indexOf(': ') + 2, match.index)
      const reason = match[1].replace(/ of .+ changed$/, ' changed').replace(/ is named .+$/, ' has the same name').replace(/ \(.*\)$/, '')
      if (!seen.has(`${source}\0${reason}`)) reasons[reason] = (reasons[reason] ?? 0) + 1
      seen.add(`${source}\0${reason}`)
    }
  }
  return { ...totals, shares, reasons }
}

function cost({ single }) {
  const rows = (mode) => single.filter((r) => r.kind === 'cost' && r.mode === mode && !r.error)
  const narrow = rows('narrow')
  return {
    runs: narrow.length,
    recorded: timing(rows('recorded')),
    narrow: timing(narrow),
    storageBytes: median(narrow.map((r) => r.storageBytes)),
    cacheBytes: median(rows('recorded').map((r) => r.cacheBytes)),
  }
}

function singles({ single }) {
  const latest = new Map(single.filter((r) => r.kind === 'single').map((r) => [`${r.id}\0${r.mode}`, r]))
  const ids = [...new Set([...latest.values()].map((r) => r.id))]
  const pairs = ids
    .map((id) => ['recorded', 'narrow'].map((mode) => latest.get(`${id}\0${mode}`)))
    .filter((pair) => pair.every((r) => r && !r.error))
  const total = (i, of) => sum(pairs.map((pair) => of(pair[i])))
  return {
    edits: pairs.length,
    failed: ids.length - pairs.length,
    elapsed: { other: total(0, (r) => r.elapsedSec), narrow: total(1, (r) => r.elapsedSec) },
    cpu: { other: total(0, cpu), narrow: total(1, cpu) },
    files: { other: total(0, (r) => r.filesRun.length), narrow: total(1, (r) => r.filesRun.length) },
    saved: median(pairs.map(([a, b]) => a.elapsedSec - b.elapsedSec)),
    slower: pairs.filter(([a, b]) => b.elapsedSec > a.elapsedSec).length,
  }
}

function safety({ safety: rows, bugs, summary }) {
  const caught = bugs?.filter((b) => b.status === 'caught') ?? []
  const ids = new Set(caught.map((b) => b.id))
  const latest = new Map(rows.filter((r) => r.kind === 'bug' && ids.has(r.id)).map((r) => [r.id, r]))
  const tested = [...latest.values()].filter((r) => !r.error)
  const hidden = tested.flatMap((r) => r.hidden.map((h) => ({ ...h, bug: r.bug })))
  const of = (kind) => hidden.filter((h) => h.class === kind)
  return {
    tried: summary?.tried,
    caught: caught.length,
    tested: tested.length,
    errors: [...latest.values()].filter((r) => r.error).map((r) => ({ id: r.id, why: r.error.split('\n')[0] })),
    misses: of('confirmed miss'),
    unrepeatable: of('unrepeatable'),
    skipped: of('vitest skipped'),
    flaky: of('flaky'),
    unrecorded: [...new Set(rows.filter((r) => r.kind === 'clean').flatMap((r) => r.unrecorded))],
    complete: !!summary && caught.length > 0 && tested.length === caught.length,
  }
}

/** Every figure and the pass bar. `repos` maps a name to its raw data. */
export function analyze(repos) {
  const stats = Object.fromEntries(
    Object.entries(repos).map(([name, data]) => [name, { speed: speed(data), selection: selection(data), cost: cost(data), single: singles(data), safety: safety(data) }]),
  )
  const all = Object.values(stats)
  const misses = sum(all.map((s) => s.safety.misses.length))
  const tested = sum(all.map((s) => s.safety.tested))
  const safe = misses ? 'fail' : all.every((s) => s.safety.complete) && tested >= MIN_BUGS ? 'pass' : 'incomplete'

  const whole = all.filter((s) => s.speed.complete)
  const fast = whole.filter((s) => s.speed.saving >= MIN_SAVING - EPSILON).length
  const open = all.length - whole.length
  const faster = fast + open < 2 ? 'fail' : open ? 'incomplete' : 'pass'
  const slower = whole.some((s) => -s.speed.saving > MAX_SLOWER + EPSILON) ? 'fail' : open ? 'incomplete' : 'pass'

  const parts = { 'No confirmed Misses': safe, 'At least 30% less total time than recorded mode in two of the three repos': faster, 'No repo more than 5% slower': slower }
  const verdicts = Object.values(parts)
  const overall = verdicts.includes('fail') ? 'fail' : verdicts.includes('incomplete') ? 'incomplete' : 'pass'
  return { stats, parts, overall, misses, tested }
}

const table = (head, rows) => [head, head.map(() => '---'), ...rows].map((row) => `| ${row.join(' | ')} |`).join('\n')
const sec = (value) => (value === undefined || !Number.isFinite(value) ? '–' : `${value.toFixed(1)} s`)
const percent = (value) => (value === undefined || !Number.isFinite(value) ? '–' : `${(100 * value).toFixed(1)}%`)
const bytes = (value) => (value === undefined ? '–' : `${(value / 1024).toFixed(0)} KiB`)
const change = (other, narrow) => (other ? `${percent(Math.abs(1 - narrow / other))} ${narrow > other ? 'slower' : 'less'}` : '–')
const unique = (values) => [...new Set(values.filter((v) => v !== undefined))]

function quiet(loads, rows) {
  const cores = Math.min(...rows.map((r) => r.machine?.cores ?? Infinity))
  if (!loads.length || !Number.isFinite(cores)) return '–'
  if (Math.max(...loads) <= cores) return 'yes'
  const shared = rows.some((r) => r.machine?.hostCores > r.machine?.cores)
  return `no, which departs from the spec: the load went above the ${cores} cores available${shared ? '. It counts everything on the host, which other work shared' : ''}. Compare the rounds below`
}

function section(name, data, s) {
  const { speed, selection, cost, single, safety } = s
  const rows = [...data.replay, ...data.safety, ...data.single]
  const measured = rows.filter((r) => r.kind !== 'gate')
  const loads = rows.flatMap((r) => [r.loadBefore, r.loadAfter]).filter((l) => l !== undefined)
  const versions = (key) => unique(rows.map((r) => r.versions?.[key])).join(', ') || '–'
  const out = [`## ${name}`]

  out.push(
    '### Speed (whole commits)',
    `Elapsed time decides; CPU time is beside it. Recording is included in \`vitest-narrow\`'s time. ${speed.complete ? '' : `**Incomplete: ${speed.missing} of ${data.commits.length} commits lack a run in some mode, ${speed.oneSided.length} could run in only one of recorded mode and \`vitest-narrow\`, or none can be compared.**`}`,
    table(
      ['Compared over', 'Commits', 'Other mode elapsed (CPU)', '`vitest-narrow` elapsed (CPU)', 'Elapsed', 'Saved per commit: median (range)'],
      [['full suite', speed.full], ["Vitest's recorded mode", speed.recorded]].map(([label, c]) => [
        label,
        c.commits,
        c.commits ? `${sec(c.elapsed.other)} (${sec(c.cpu.other)})` : '–',
        c.commits ? `${sec(c.elapsed.narrow)} (${sec(c.cpu.narrow)})` : '–',
        change(c.elapsed.other, c.elapsed.narrow),
        c.commits ? `${sec(c.saved.median)} (${sec(c.saved.min)} to ${sec(c.saved.max)})` : '–',
      ]),
    ),
  )
  out.push(
    speed.left.length
      ? [
          'Runs that could not run, were unseeded, or had failed tests:',
          '',
          table(
            ['Commit', 'Modes', 'Rounds', 'Why', 'In totals'],
            speed.left.map((l) => [l.sha.slice(0, 7), l.modes.join(', '), l.rounds.join(', '), l.why.replaceAll('|', '\\|'), l.counted ? 'yes' : 'left out']),
          ),
        ].join('\n')
      : 'No run was left out or had failed tests.',
  )

  out.push(
    '### Selection',
    `Over ${selection.commits} commits, \`vitest-narrow\` ran ${selection.narrow} test files; Vitest's recorded mode ran ${selection.baseline}.`,
    table(
      ['Narrowed', 'Partly narrowed', 'Run nothing', 'No gain'],
      [Object.values(selection.shares).map((n) => `${n} (${percent(n / selection.commits)})`)],
    ),
    'Against what recorded mode ran at that commit. Narrowed: files were removed and no changed file fell back. Partly: files were removed and one fell back. Run nothing: recorded mode ran files and `vitest-narrow` none. No gain: none removed.',
    Object.keys(selection.reasons).length
      ? `Fallback reasons, per changed file and commit (only the first reason of each kept test file is printed, so some can be hidden):\n\n${table(['Reason', 'Count'], Object.entries(selection.reasons).sort((a, b) => b[1] - a[1]))}`
      : 'No fallbacks.',
  )

  out.push(
    '### Cost',
    `Measured apart from the commits, at the pinned head: each mode runs the whole suite from an empty cache, alternating, ${cost.runs} time(s) each. Both write Vitest's records, so the difference is what recording adds. Medians.`,
    table(
      ['', "Vitest's recorded mode", '`vitest-narrow`', 'Added by recording'],
      [['elapsed', 'elapsed'], ['CPU', 'cpu']].map(([label, key]) => [
        `First run, ${label}`,
        sec(cost.recorded?.[key]),
        sec(cost.narrow?.[key]),
        cost.recorded && cost.narrow ? `${sec(cost.narrow[key] - cost.recorded[key])} (${percent(cost.narrow[key] / cost.recorded[key] - 1)})` : '–',
      ]),
    ),
    `Recordings on disk: ${bytes(cost.storageBytes)}. Vite's cache directory after recorded mode, for comparison: ${bytes(cost.cacheBytes)}.`,
  )

  out.push(
    '### Safety',
    table(
      ['Bugs tried', 'Caught by the full suite', 'Checked', 'Confirmed Misses', 'Unrepeatable failures', "Skipped by Vitest's own selection", 'Excluded as flaky'],
      [[safety.tried ?? '–', safety.caught, safety.tested, safety.misses.length, safety.unrepeatable.length, safety.skipped.length, safety.flaky.length]],
    ),
    'The last four count pairs of a bug and a test file.',
  )
  if (!safety.complete) out.push(`**Incomplete: ${safety.tested} of ${safety.caught} caught bugs checked.**`)
  for (const miss of safety.misses) {
    out.push(`- **Miss**: bug ${miss.bug.id}, ${miss.bug.file}:${miss.bug.line} (\`${miss.bug.original}\` → \`${miss.bug.replacement}\`), ${miss.file}: \`${miss.decision}\``)
  }
  if (safety.errors.length) out.push(`Bugs that could not be checked: ${safety.errors.map((e) => `${e.id} (${e.why})`).join('; ')}`)
  if (safety.unrecorded.length) out.push(`Test files with no recording after a clean run, so never removed: ${safety.unrecorded.join(', ')}`)

  out.push(
    '### Single-function edits (best case)',
    'A harmless statement added inside one function, at the pinned head. This is the most favourable edit for narrowing and is not part of the pass bar.',
    single.edits
      ? table(
          ['Edits', 'Recorded mode elapsed (CPU)', '`vitest-narrow` elapsed (CPU)', 'Elapsed', 'Median saved', 'Edits that got slower', 'Test files run'],
          [[single.edits, `${sec(single.elapsed.other)} (${sec(single.cpu.other)})`, `${sec(single.elapsed.narrow)} (${sec(single.cpu.narrow)})`, change(single.elapsed.other, single.elapsed.narrow), sec(single.saved), `${single.slower} of ${single.edits}`, `${single.files.narrow} of ${single.files.other}`]],
        )
      : 'Not measured.',
  )
  if (single.failed) out.push(`${single.failed} edit(s) could not be measured.`)

  const rounds = unique(data.replay.filter((r) => r.kind === 'timed').map((r) => r.round ?? 1)).length
  const count = (kind) => measured.filter((r) => r.kind === kind).length
  out.push(
    '### Context',
    table(
      ['', ''],
      [
        ['Commits', data.commits.length ? `${data.commits.length}: ${data.commits[0].slice(0, 7)} to ${data.commits.at(-1).slice(0, 7)}${data.range ? ` (${data.range})` : ''}` : '–'],
        ['Pinned head', REPOS[name]?.head.slice(0, 7) ?? '–'],
        ['Versions', `Node ${versions('node')}, Vitest ${versions('vitest')}, ${versions('packageManager')}; vitest-narrow at ${versions('tool')}`],
        ['Machine', unique(rows.map((r) => r.machine && `${r.machine.cpu}, ${r.machine.cores} cores, ${r.machine.memoryGb} GB, ${r.machine.platform} ${r.machine.release}`)).join('; ') || '–'],
        ['1-minute load', loads.length ? `${Math.min(...loads).toFixed(1)} to ${Math.max(...loads).toFixed(1)}` : '–'],
        ['Quiet machine', quiet(loads, rows)],
        ['Each round alone', speed.rounds.map((r) => `${percent(Math.abs(r))} ${r > 0 ? 'slower' : 'less'}`).join(', ') || '–'],
        ['Runs', `${count('timed')} timed in ${rounds} round(s), ${count('bug')} bug rows, ${count('single')} single-edit, ${count('cost')} cost`],
        ['Changes to the repo', `Vitest 5.1.2; settings and the JSON reporter are in the config file. ${CHANGES[name] ?? ''}`],
        ['Bug set', data.summary ? `seed ${data.summary.seed}, rule ${data.summary.ruleVersion}` : '–'],
      ],
    ),
  )
  return out.join('\n\n')
}

export function page(repos) {
  const result = analyze(repos)
  return [
    '# Results',
    `**${result.overall.toUpperCase()}**`,
    table(['Pass bar', 'Result'], Object.entries(result.parts).map(([part, verdict]) => [part, verdict])),
    `${result.misses} confirmed Miss(es) over ${result.tested} checked bugs; the experiment needs at least ${MIN_BUGS}.`,
    'Each timing is the median per mode over the rounds of a commit. Whole commits come first; single-function edits are the best case.',
    TOOL_CHANGES,
    ...Object.entries(repos).map(([name, data]) => section(name, data, result.stats[name])),
  ].join('\n\n') + '\n'
}

export function load(dir) {
  const series = readJson(new URL('commits.json', import.meta.url))
  const summaryFile = join(DATA, 'bugs.json')
  const summaries = fs.existsSync(summaryFile) ? readJson(summaryFile) : {}
  return Object.fromEntries(
    Object.keys(REPOS).map((name) => {
      const results = (suffix) => readRows(join(dir, 'results', `${name}${suffix}.jsonl`))
      const bugs = join(DATA, `${name}.bugs.jsonl`)
      const { commits } = series[name]
      return [
        name,
        {
          commits: commits.map((c) => c.sha),
          range: `${commits[0].date.slice(0, 10)} to ${commits.at(-1).date.slice(0, 10)}`,
          replay: results(''),
          safety: results('.safety'),
          single: results('.single'),
          bugs: fs.existsSync(bugs) ? readRows(bugs) : null,
          summary: summaries[name],
        },
      ]
    }),
  )
}

if (fs.realpathSync(process.argv[1]) === import.meta.filename) {
  const dir = process.argv[2] ?? WORK
  const file = join(dir, 'RESULTS.md')
  fs.writeFileSync(file, page(load(dir)))
  console.log(`wrote ${file}`)
}
