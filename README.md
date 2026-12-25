# vitest-narrow

Runs fewer tests than Vitest's own affected-test selection after a local edit.

Vitest selects every test file that loads a file you changed. `vitest-narrow` takes that selection (the *baseline selection*) and removes the test files whose last run shows they never executed the functions you changed. It only removes whole test files.

**It is experimental. Neither its speed nor its safety has been measured yet.** Do not rely on it in place of a full test run.

## Requirements

- Vitest 5.1 or later
- Node 22.5 or later

## Running it

The package is not published to npm. Pack it from a checkout and install the tarball into your project:

```sh
# in a checkout of this repository
npm pack
# in your project
npm install --save-dev /path/to/vitest-narrow-0.0.0.tgz
npx vitest-narrow
```

Run it where you would run `vitest run`: the project root, or a package folder in a monorepo. No git repository is needed.

The first run runs everything and records what each test file executed. Each later run records again the files that ran. Recordings are kept in Vite's cache directory, in `vitest-narrow.json`.

## What the output means

```
vitest-narrow: 2 test files run, 5 removed, 1 source file fell back
```

- **run**: test files that run now.
- **removed**: test files in the baseline selection that were not run, because their recordings show they did not execute anything you changed.
- **fell back**: changed files that could not be narrowed, so every baseline test file that loads one of them runs.

`npx vitest-narrow --explain` also prints one line per test file with the reason it was kept or removed. It is the only option.

Vitest's normal output follows, and the exit code is the one Vitest gives for the files that ran. A line starting `vitest-narrow: not narrowing` says that part of the project uses the baseline selection, and why. A line starting `vitest-narrow: stopped:` says nothing was run, and why.

## When it narrows

The comparison is between the JavaScript that Vitest executes before and after your edit.

| Change in a source file | Result |
|---|---|
| Body of an existing named function or method | Narrow |
| Types, comments or formatting only | Run nothing |
| Imports, exports, top-level code, class fields, decorators | Fall back |
| Function added, removed or renamed, or its parameters changed | Fall back |
| Duplicate or unmatched function name | Fall back |
| File added or deleted, or not JavaScript or TypeScript | Fall back |

An edit inside an anonymous callback belongs to the nearest enclosing named function. Fallback applies to one changed file, not to the whole change.

A test file is also kept when:

- it is new or was edited, or has no recording
- it failed, or did not finish, the last time it ran: it runs on every run until it passes
- configuration, setup files, `package.json` (apart from `version`), a lockfile, `tsconfig*.json`, `.env` files, the Vitest version or the Node version differ from when it was recorded

Every test file runs when the recordings are missing or damaged.

## When it does not narrow

These use the baseline selection and say so: coverage enabled, watch mode set in the config, browser mode, type-checking test files, `isolate: false` (except in VM pools), sharding or a test-name filter set in the config.

These stop: `cache: false`, and Vitest before 5.1.

## Known limits

Narrowing can hide a failure in these cases:

- **Tests that take random paths.** A test may not have executed a function in its last run and still execute it in the next one.
- **Code run in child processes, or in worker threads the test starts.** It is not recorded.
- **Functions a test only inspects**, for example with `fn.toString()`, without calling them.
- **Tests that check line numbers**, for example in a stack trace. An edit that only moves code runs nothing.
- **A newly added `__mocks__` file.** It changes no compiled code, so it is not seen as a change.
- **Cleanup of worker-scoped fixtures.** It runs after recording ends.
- **Anything outside the files above that changes behaviour**, such as environment variables, or a config file that a plugin reads by itself.

`vitest-narrow` never adds to Vitest's selection, apart from the failed, unfinished and unrecorded cases above. So it has Vitest's own blind spots:

- **Files read with `fs`**, such as fixtures and snapshot files. Editing one selects nothing.
- **Dependency updates.** Vitest ignores `node_modules` and lockfiles, so an update on its own may select nothing. The recordings are no longer used, but run `vitest run` to test the update.
- **Edits that keep an older modification time**, as some copy and archive tools do. Vitest does not see them.
- **A new file that takes over an existing import**, such as `util.js` beside `util/index.js`. Vitest's transform cache can keep running the old one until the importing file changes. `vitest --clearCache` clears it.

To start over, delete `vitest-narrow.json`: the next run runs everything.

## License

MIT
