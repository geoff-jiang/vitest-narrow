import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const VITEST = '5.1.2'
export const WORK = process.env.REPLAY_WORK ?? fileURLToPath(new URL('.work', import.meta.url))

function writeIfChanged(file, content) {
  if (!existsSync(file) || readFileSync(file, 'utf8') !== content) writeFileSync(file, content)
}

const HONO_CONFIG = `import { configDefaults, defineConfig } from 'vitest/config'
export default defineConfig({
  oxc: { jsx: { runtime: 'automatic', importSource: './src/jsx' } },
  test: {
    globals: true,
    coverage: { enabled: false },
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
    args: ['--config', 'vitest.replay.config.ts'],
    expect: { files: 109, passed: 5746 },
    overlay: (root) => writeIfChanged(join(root, 'vitest.replay.config.ts'), HONO_CONFIG),
  },
  query: {
    url: 'https://github.com/TanStack/query',
    head: '40991b1632e48d50b43c0016fdf4253bd78bc62e',
    source: /^packages\/(react-query|query-core)\/src\//,
    dir: 'packages/react-query',
    args: ['--typecheck.enabled=false', '--coverage.enabled=false'],
    expect: { files: 24, passed: 449 },
  },
  msw: {
    url: 'https://github.com/mswjs/msw',
    head: 'e78b1ea0ae9bd9470b8ab859b5d50158fececb7b',
    source: /^src\//,
    dir: '.',
    args: ['--project=node'],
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
    },
  },
}
