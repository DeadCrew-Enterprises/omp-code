# Local package forks

These are complete local forks of the two packages OMP Code used to take from npm, kept in this
repository so the extension and hook build without a runtime or build dependency on upstream
packages:

- `@deadcrew/omp-session-core` (`packages/omp-session-core`) is the core fork. It includes the
  source, tests, scripts, docs, changelog and MIT license. The only source change for this
  repository is CommonJS-compatible Node imports in `src/terminal.ts` and `src/trace.ts`, so the
  hook tests can compile it with the extension's TypeScript project.
- `@deadcrew/omp-usage` (`packages/omp-usage`) is the usage fork. It is the complete package
  source, tests, scripts, changelog and MIT license.

The extension imports their TypeScript sources directly:

- `hook/vscode-session-restore.ts` imports `../packages/omp-session-core/src/index`, which Bun
  bundles into `out/hook/vscode-session-restore.js`.
- `src/usage.ts` and `src/usageMonitor.ts` import `../packages/omp-usage/src/index` and `node`; the
  root TypeScript build emits them under `out/packages/` and `out-test/packages/`.

`packages/**` is excluded from the VSIX because the compiled copies under `out/packages/` are what
the extension runs; the hook bundle contains its copy of the core.

Run a package's own checks from its directory with Bun (`bun test`, `bun run build`) after installing
its dev dependencies; the root `npm test` covers the code paths OMP Code uses.

## Credits

- `@deadcrew/omp-session-core` is forked from `@mystravil/omp-session-core` 0.1.6 by MYSTRAVIL.
- `@deadcrew/omp-usage` is forked from `@mystravil/omp-usage` 0.4.0 by MYSTRAVIL.

The original MIT copyright notices are kept in each package's `LICENSE`.
