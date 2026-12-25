import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const VITEST = '5.1.2'
export const WORK = process.env.REPLAY_WORK ?? fileURLToPath(new URL('.work', import.meta.url))

function writeIfChanged(file, content) {
  if (!existsSync(file) || readFileSync(file, 'utf8') !== content) writeFileSync(file, content)
}

const TOOL = ['package.json', 'bin.js', 'src/evidence.js', 'src/setup.js', 'src/source.js', 'src/strip.js']
const toolFile = (file) => fileURLToPath(new URL(`../${file}`, import.meta.url))

// Identifies the tool that rows were measured with, whatever is committed.
export const toolHash = () => TOOL.reduce((hash, file) => hash.update(readFileSync(toolFile(file))), createHash('sha1')).digest('hex').slice(0, 12)

// A copy, not a link: the tool must load the clone's Vitest, as it does when a user installs it.
export function installTool(pkg) {
  for (const file of TOOL) {
    const target = join(pkg, 'node_modules/vitest-narrow', file)
    mkdirSync(dirname(target), { recursive: true })
    cpSync(toolFile(file), target)
  }
}

// Everything is set in the config file, because vitest-narrow takes no Vitest options.
const REPORTERS = "['default', ['json', { outputFile: process.env.REPLAY_REPORT }]]"

const QUERY_CONFIG = `import base from './vite.config'
export default {
  ...base,
  test: { ...base.test, coverage: { enabled: false }, typecheck: { enabled: false }, reporters: ${REPORTERS} },
}
`

const HONO_CONFIG = `import { configDefaults, defineConfig } from 'vitest/config'
export default defineConfig({
  oxc: { jsx: { runtime: 'automatic', importSource: './src/jsx' } },
  test: {
    globals: true,
    coverage: { enabled: false },
    reporters: ${REPORTERS},
    exclude: [...configDefaults.exclude, '**/sandbox/**', '**/*.case.test.*'],
    include: ['src/**/(*.)+(spec|test).+(ts|tsx|js)'],
  },
})
`

// `expect` is what the full suite reports at the pinned head.
export const REPOS = {
  hono: {
    url: 'https://github.com/honojs/hono',
    head: '4e045df87f25992af6ec0be559f1e372ca10a382',
    source: /^src\//,
    dir: '.',
    expect: { files: 109, passed: 5746 },
    overlay: (root) => writeIfChanged(join(root, 'vitest.config.ts'), HONO_CONFIG),
  },
  query: {
    url: 'https://github.com/TanStack/query',
    head: '40991b1632e48d50b43c0016fdf4253bd78bc62e',
    source: /^packages\/(react-query|query-core)\/src\//,
    dir: 'packages/react-query',
    expect: { files: 24, passed: 449 },
    overlay: (root) => writeIfChanged(join(root, 'packages/react-query/vitest.config.ts'), QUERY_CONFIG),
  },
  msw: {
    url: 'https://github.com/mswjs/msw',
    head: 'e78b1ea0ae9bd9470b8ab859b5d50158fececb7b',
    source: /^src\//,
    dir: '.',
    expect: { files: 172, passed: 490 },
    // The Vitest config imports the built Vite plugin.
    build: { output: 'lib/vite', input: /^src\/vite\//, script: 'build' },
    // As shipped, the tests import the built bundle, so a source edit selects nothing.
    overlay: (root) => {
      const file = join(root, 'test/support/alias.ts')
      let code = readFileSync(file, 'utf8').replace(/\.\/lib\/(.*?)index\.js/g, './src/$1index.ts')
      if (!code.includes("'#core'")) {
        code = code.replace('mswExports = {\n', "mswExports = {\n  '#core': fromRoot('./src/core'),\n")
      }
      if (!code.includes("'#core'") || code.includes('./lib/')) throw new Error('test/support/alias.ts has no lib/ aliases this overlay can point at src/')
      writeIfChanged(file, code)

      const configFile = join(root, 'vitest.config.ts')
      let config = readFileSync(configFile, 'utf8')
      if (!config.includes('REPLAY_REPORT')) {
        if (!config.includes('export default defineConfig(')) throw new Error('vitest.config.ts has no default export this overlay can wrap')
        config = `${config.replace('export default defineConfig(', 'const base = defineConfig(')}
export default {
  ...base,
  test: { ...base.test, projects: base.test.projects.filter((p) => p.test.name === 'node'), reporters: ${REPORTERS} },
}
`
      }
      writeIfChanged(configFile, config)
    },
  },
}
