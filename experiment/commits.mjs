// Writes commits.json: the commits each repo is replayed over.
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPOS, WORK } from './repos.mjs'

export const COUNT = 17

export function isSource(file, root) {
  return (
    root.test(file) &&
    /\.[cm]?[jt]sx?$/.test(file) &&
    !/\.d(\.[^./]+)?\.[cm]?ts$/.test(file) &&
    !/\.(test|spec|test-d|stories|bench)\.[^/]+$/.test(file) &&
    !/(^|\/)(__tests__|__mocks__|tests?|test-utils)\//.test(file) &&
    !/(^|\/)test-utils\.[^/]+$/.test(file)
  )
}

export function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 }).trim()
}

export function mirror(name) {
  const dir = join(WORK, name, 'mirror.git')
  if (!existsSync(dir)) execFileSync('git', ['clone', '--mirror', REPOS[name].url, dir], { stdio: 'inherit' })
  return dir
}

function choose(dir, { head, source }) {
  const log = git(dir, 'log', '--no-merges', '--topo-order', '--no-renames', '--name-only', '--format=%x00%H%x09%P%x09%cI%x09%s', head)
  const chosen = []
  for (const entry of log.split('\0').slice(1)) {
    const [header, ...files] = entry.split('\n')
    const [sha, parents, date, ...subject] = header.split('\t')
    if (!files.some((file) => isSource(file, source))) continue
    chosen.unshift({ sha, parent: parents.split(' ')[0], date, subject: subject.join('\t') })
    if (chosen.length === COUNT) break
  }
  return { head, start: chosen[0].parent, commits: chosen.map(({ parent, ...commit }) => commit) }
}

if (realpathSync(process.argv[1]) === import.meta.filename) {
  const result = Object.fromEntries(Object.entries(REPOS).map(([name, repo]) => [name, choose(mirror(name), repo)]))
  writeFileSync(new URL('commits.json', import.meta.url), JSON.stringify(result, null, 2) + '\n')
}
