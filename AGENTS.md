# Agent guide

This guide says how to apply the constitution in `CONTRIBUTING.md`; it never
states law itself, and citations name constitution articles by exact heading.

## Start here

1. Follow inherited workspace instructions first; this file does not replace
   them.
2. Read `CONTRIBUTING.md` in full before any change (Scope and authority).
3. Read `README.md` for command behavior, installation, and the plan authoring
   contract.
4. Run `git status --short` before editing and note unrelated changes to
   preserve (Commits).
5. Read the workspace layout below, then use the project map to read the
   relevant modules and matching tests instead of scanning dependencies,
   runtime state, or the whole repository.
6. Run every command from the repository root; a test started from inside a
   package directory is not fenced and fails closed.

## Workspace layout

A Bun workspace: the root `package.json` is the private `makina-workspace`,
and its `packages/*` are private too (nothing is published).

- `packages/core` (`@makina/core`): the host-neutral engine, `src/` and
  `test/`. It imports no other package.
- `packages/opencode` (`@makina/opencode`): the OpenCode plugin. Its entries
  `index.ts` and `tui.ts` sit at the package root, its modules in `src/`.
- `packages/claude` (`@makina/claude`): the Claude Code engine and mod.
- `packages/claude-guard` (`@makina/claude-guard`): the companion guard plugin.
- `packages/cli` (`@makina/cli`): makina's command line (`makina install`,
  `uninstall`, `doctor`) and the install logic the developer deploy uses. Its
  launcher `bin/makina.mjs` runs on plain Node and starts `src/main.ts` with
  Bun. It imports only core.
- At the root: `.claude-plugin/plugin.json` and `hooks/hooks.json` (the Claude
  Code plugin's folder is the workspace root), `scripts/` (dev tooling),
  `test/` (workspace-level tests), `lint/`, `docs/`, `install.sh` (the script
  people install makina with), `.github/workflows/ci.yml` (the required checks
  on Linux and macOS) and `.github/workflows/release.yml` (publishing), and the
  one `tsconfig.json`, `bunfig.toml` and `biome.json`.

Two rules to apply before editing:

- Imports. Inside a package they are relative with explicit `.ts`. Across
  packages they use the package name through its `exports` map
  (`@makina/core/git.ts` is `packages/core/src/git.ts`;
  `@makina/core/test/execution.ts` is `packages/core/test/execution.ts`;
  `@makina/opencode` and `@makina/opencode/tui` are the two OpenCode entries).
  The order is `core` <- `opencode`, `core` <- `claude`, `claude-guard` <-
  `claude`, `core` <- `cli`; `opencode` and `claude` never import each other,
  `cli` imports no host package and no host imports it, and Biome enforces
  the declared dependencies and these boundaries. The one exception: the mod
  (`packages/claude/src/register.ts`), everything it imports at run time, and
  the guard's `packages/claude-guard/hooks/*.ts` import by relative path inside
  their plugin folder (core as `../../core/src/<x>.ts`), because Claude Code's
  hooks-module loader refuses a package specifier and any file outside the
  plugin's folder. Never turn those relative imports into package names.
- Test placement. A test lives in the lowest package that holds everything it
  reaches, through its helpers: core only, `packages/core/test`; the OpenCode
  adapter, `packages/opencode/test`; the Claude adapter or guard, `packages/claude/test`; the command line,
  `packages/cli/test`; both hosts or `scripts/`, the root `test/`. A helper
  sits beside the tests that use it.

## Project map and shared helpers

Keep [docs/project-map.md](docs/project-map.md) current per Change discipline and Shared helpers and single sources of truth:

- Project map: concern-by-concern starting modules across `packages/core`, `packages/opencode`, `packages/claude`, `packages/claude-guard`, `packages/cli`, `scripts/`, and tests.
- Shared helper index: canonical entry points for Git, worktrees, subprocesses, service requests, forges/sources, Now view, role sandboxes, checkpoints/locks, and test fixtures.

## Workflows

### Bug fix

1. Locate the owning module in the project map and its tests.
2. Write a failing test that reproduces the defect (Tests).
3. Apply the fix per Change discipline and Robust code.
4. Update JSDoc and test titles that describe the behavior (Documentation
   comments), and apply User-facing behavior if the fix changes anything
   user-visible.
5. Follow Verification.
6. Commit and report per Commit and report.

### Refactor or consolidation

1. Confirm the duplication and consolidation thresholds first (Change
   discipline).
2. Reuse or extend the indexed helpers (Shared helpers and single sources of
   truth).
3. When parallel workers split a change by file, assign helper ownership per
   Shared helpers and single sources of truth.
4. Update the project map for added, split or renamed modules (Change
   discipline).
5. Move or delete JSDoc with every relocated or removed declaration
   (Documentation comments).
6. Follow Verification.
7. Commit and report per Commit and report.

### New or changed behavior

1. Add tests for the behavior and every fail-closed branch (Tests).
2. Implement the behavior per Change discipline, Robust code and Shared helpers
   and single sources of truth.
3. Apply the wording and `README.md` rules for anything user-visible
   (User-facing behavior).
4. Document only non-obvious contracts (Documentation comments).
5. Check the diff against Change discipline before verifying.
6. Follow Verification.
7. Commit and report per Commit and report.

### Factory and role behavior changes

1. Apply Project and toolchain before changing integrations.
2. Check the change against every Safety article: Safety: planning, readiness
   and repair; Safety: host authority and plan records; Safety: reviews and
   model replies; Safety: roles, sessions and budgets; Safety: runs, stops and
   resume; Safety: proofs and caching.
3. Then follow New or changed behavior above.

### Test work

1. Find the owning suite from the project map and the test placement rule;
   search `packages/*/test` and `test/` for importers when the module has no
   `<module>.test.ts` there.
2. Build fixtures from the Test fixtures row of the shared helper index (Tests).
3. Run the file as a focused proof, then follow Verification.
4. Commit and report per Commit and report.

### Documentation-only change

1. Make the edit, resolving any documentation conflict against the
   implementation and tests as Scope and authority directs.
2. Verify as the documentation-only bullet in Required checks directs.
3. Commit and report per Commit and report.

## Verification

1. Complete a related edit group, run focused proofs as useful, then run the
   commands in Required checks once for that group.
2. Install dependencies per Dependencies and repository hygiene.
3. A focused proof is `bun test packages/core/test/plan.test.ts` (substitute the
   relevant file), run from the repository root so the root `bunfig.toml`
   preloads the isolation fence; plain `bun test` skips the `scripts/test.ts`
   coverage wrapper behind `bun run test`, so it never replaces the full suite.
4. Before memory-intensive tests, check RAM/swap per workspace instructions and
   run expensive jobs sequentially.
5. Use bounded commands and task-private `TMPDIR` scratch under `~/.cache`, then
   clean up your scratch.
6. Format per Required checks, then inspect the diff for rewritten unrelated
   work (Commits).

## Commit and report

1. Review `git status --short` against the changes you noted at start, then
   stage and commit per Commits.
2. When the user's OpenCode or Claude Code loads a commit snapshot (`README.md`,
   "Install"), run `bun run install` once after the verified group is committed,
   so the change goes live in one deliberate reload instead of on every saved
   edit.
3. Report per Required checks.
