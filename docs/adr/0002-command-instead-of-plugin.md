# Ship a command, not a Vitest plugin

`vitest-narrow` is a command built on Vitest's Node API. As of Vitest 5.1.2 we found a plugin hook for filtering tests in watch mode but none for a normal `vitest run`, so a plugin would have to rely on internals that can change between releases.
