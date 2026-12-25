# Experiment

```sh
node experiment/run.mjs          # everything below, then the results page; run it again to resume
node experiment/run.mjs --trial  # 2 commits, 3 bugs and 3 edits per repo, in $REPLAY_WORK/trial
```

It runs one step at a time: three rounds of the replay for each repo, the safety check, the single-function edits, and the report. It needs the bug sets in `data/`. A step that fails is listed at the end and the others still run.

## Replay

Replays real commits of hono, TanStack `react-query` and msw's Node suite, and records how long each Vitest mode takes at each one. Needs Node 22 or later (including `npx`), git, network access and a POSIX `/bin/sh`. Tried on Linux and macOS.

```sh
node experiment/replay.mjs hono              # or query, msw
node experiment/replay.mjs hono --commits 3  # trial: the oldest 3 commits
node experiment/replay.mjs hono --round 2    # time every commit again, in checkouts of its own
node --test experiment/check.mjs
```

The command clones the repo, installs it with Vitest 5.1.2, and requires the full suite to pass at the pinned head before it times anything. Then it replays. Running it again resumes where it stopped.

Everything it creates goes in `experiment/.work/`, or in `$REPLAY_WORK`. Raw data is `results/<repo>.jsonl` there, one object per run. To start a repo over, delete both `<repo>/` and its results file.

## Commits

`commits.json` lists, for each repo, the 17 most recent non-merge commits at or before the pinned head that touch non-test source, oldest first. `start` is the parent of the oldest. `node experiment/commits.mjs` regenerates it.

| Repo | Pinned head | Source |
| --- | --- | --- |
| hono | `4e045df` | `src/` |
| query | `40991b1` | `packages/react-query/src/`, `packages/query-core/src/` |
| msw | `e78b1ea` | `src/` |

Source means `.js`, `.ts`, `.jsx`, `.tsx` and their `c` and `m` forms, excluding declaration files, test, spec, `test-d`, stories and bench files, and anything under `__tests__/`, `__mocks__/`, `test/`, `tests/` or `test-utils`. Commits in between are absorbed into the next step. A commit that cannot be installed or run stays in the list, and its row has an `error`.

## Changes made to the repos

All three run Vitest 5.1.2.

- **All:** settings and the JSON reporter go in the config file, because `vitest-narrow` takes no Vitest options. The tool is copied into `node_modules`.
- **hono:** `vitest.config.ts` is replaced (in `repos.mjs`): `src/` tests only, coverage off.
- **query:** `packages/react-query` only, with type checking and coverage off.
- **msw:** `node` project only. **`test/support/alias.ts` is rewritten so tests import `src/` instead of the built `lib/` bundle.** As shipped, a source edit selects no tests. State this with any msw result. `lib/vite` is still built, because the Vitest config imports it.

## Modes

`modes.json` maps a mode name to a command. Add an entry to add a mode. The command runs in the package directory with `node_modules/.bin` on `PATH`, and `REPLAY_REPORT` says where the JSON report goes. Commit changes to the tool before measuring: each row records the commit in `versions.tool`. `versions.toolHash` identifies the tool's files themselves. A run stops if they change while it is going, and will not add to rows that another version measured.

Each mode has its own checkout, so its own Vitest cache and recordings. The order rotates at each commit and round. The report takes the median of the rounds. Add a mode before starting a replay: one added afterwards runs on its own, not alternating with the others.

## Rows

`kind` is one of:

- `gate`: the full suite at the pinned head.
- `seed`: a mode's untimed first run, which creates its recordings.
- `unchanged`: the same tree with the overlay reapplied, after the seed, or after the first `unseeded` run. A mode other than `full` must select nothing here except files that failed in the seed, or the replay stops.
- `timed`: a measurement. `unseeded` marks one with no recordings from an earlier commit.

A row with an `error` counts as done. Delete its line to try that commit again. A full suite that fails at the pinned head is not remembered: run the command again.

Elapsed and CPU times are in seconds. CPU time covers the run's child processes. `order` is the mode's position in that commit's rotation.

## Limits

- Installs, builds and checkouts are not timed.
- msw's commits before 3.0 have a different layout and are recorded as failed.
- msw's delay tests and hono's streaming compression test time out on a loaded machine, which can block the check at the pinned head.
- A patched file that upstream changed, and that ends up with the same bytes, gets its old modification time back. Recorded mode compares modification times.
- Vitest does not record `node_modules`, so recorded mode does not rerun tests after a dependency update alone.
- Run Vitest from the repository root with `experiment/.work/` excluded, or it will find the clones' tests.
- The machine is not checked for other load; `loadBefore` and `loadAfter` record it.

## Bugs

```sh
node experiment/bugs.mjs hono              # or query, msw
node experiment/bugs.mjs hono --caught 3   # trial
```

Injects one fault at a time into the source at the pinned head and runs the full suite, until 100 bugs (`--caught`) are caught. `vitest-narrow` is never run, so it cannot influence the choice. It uses the replay's checkout and `$REPLAY_WORK` (give it its own if a replay is running), writes to `data/`, and resumes where it stopped. To start a repo over, delete `data/<repo>.bugs.jsonl` and its entry in `data/bugs.json`.

**Faults** (`operator`): `comparison`, `logical` and `arithmetic` swaps, `negate-condition`, `off-by-one` (integer literal + 1), `return-value` (returned boolean or string literal), `remove-call` (a call statement becomes `;`), `early-return`. Types, imports, comments and directives are never changed.

**Choice (rule 1):** every possible fault in non-test source is hashed with the seed. One fault per function (a file's top-level code counts as one function) comes before any second one, and within that, one function per file before any second one; ties go by hash. An id is the position in this order.

**Verdict:** the clean suite runs 3 times first, and files failing in any of them (`flakyFiles`) are ignored. A bug is `caught` when a test file fails, then fails again in a rerun of only the failing files with the bug still in place. `failed` lists the files that failed both times, `unrepeated` the rest. `timeout` is a run stopped after 10 times the slowest clean run (at least 300 s). `invalid` is a fault that does not parse or leaves no test report.

`data/<repo>.bugs.jsonl` has one row per tried bug. `file` and `failed` are relative to the repo root, `start` and `end` are character offsets into the unchanged file, and `elapsedSec` includes the rerun. `data/bugs.json` has the counts, clean runs, versions and machine for each repo.

The built `lib/vite` of msw is not rebuilt for a bug, so tests that only reach `src/vite/` through the build cannot catch one.

## Safety

```sh
node experiment/safety.mjs hono              # or query, msw
node experiment/safety.mjs hono --limit 3    # trial: the first 3 caught bugs
```

Runs `vitest-narrow` once with each caught bug in place, always starting from the recordings of one clean run. A test file that the bug fails but that did not run is one of:

- `confirmed miss`: it was in Vitest's selection, was removed, and fails 3 reruns out of 3 with the bug in place.
- `unrepeatable`: the same, but at least one rerun passed.
- `vitest skipped`: Vitest's own selection did not have it.
- `flaky`: it also fails without a bug (`flakyFiles` in `data/bugs.json`).

A run is stopped after the bug set's time limit (`timeoutSec`). A stopped rerun counts as a failure; a stopped `vitest-narrow` run is a row with an `error`, and running the command again tries it once more. Rows go to `results/<repo>.safety.jsonl`.

## Single-function edits

`node experiment/single.mjs hono` adds a statement that does nothing to one function at a time, for 30 functions of the bug set chosen by hash, and times recorded mode and `vitest-narrow` on each. This is the best case for narrowing. It also times a first run of each mode from an empty cache, 3 times, which is what recording costs. Rows go to `results/<repo>.single.jsonl`.

## Report

`node experiment/report.mjs [dir]` turns `dir/results/` into `dir/RESULTS.md`, with the pass bar from the spec. `dir` defaults to the work directory. `node --test experiment/check-report.mjs` checks the calculation on made-up data.

`REPLAY_DATA` points the safety check, the single edits and the report at another folder of bug sets instead of `data/`.
