# vitest-narrow

Runs fewer tests than Vitest's own affected-test selection after a local edit, without hiding failures.

## Language

**Baseline selection**:
The test files Vitest itself would run for a given change.
_Avoid_: Affected tests, related tests

**Narrowing**:
Removing a test file from the baseline selection because there is evidence the change cannot reach it.
_Avoid_: Filtering, skipping

**Fallback**:
Keeping every baseline test file that loads one particular changed file, because the evidence for that file is missing or unclear. Other changed files can still be narrowed.
_Avoid_: Full run

**Recording**:
The functions a test file executed the last time it ran, together with the source contents it ran against.
_Avoid_: Coverage, cache

**Miss**:
A test file that passed before a change and fails after it, was in the baseline selection, and was removed by narrowing.
_Avoid_: False negative, escaped failure
