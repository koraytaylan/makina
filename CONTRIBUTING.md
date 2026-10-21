# Contributing

Thanks for helping improve opencode-makina. Keep changes focused, preserve the
plugin's host-owned safety boundaries (see `AGENTS.md`), and add or update tests
for behavior changes.

## Development setup

Use Bun, then install the project dependencies:

```sh
bun install
```

The project uses TypeScript and Bun's test runner.

## Checks

Run these before submitting a change:

```sh
bun run check
bun run test
bunx --no-install tsc --noEmit
```

`bun run check` runs Biome's formatter and linter with the full rule preset. The
a11y, complexity, performance, security and suspicious groups and
`style/noMagicNumbers` are forced to error; correctness, nursery and the remaining
style rules run at each rule's default severity (for example
`correctness/noUnreachable` is an error, `correctness/noUnusedVariables` a
warning), and any error fails the check. Do not add new warnings or infos in code
you touch. Only the two runtime-target rules prohibiting Node.js and Bun built-ins
(inapplicable to this Bun-hosted plugin and its Bun tests) and the Qwik domain
(irrelevant to this Solid/OpenTUI project) are scoped out. Never add inline
suppressions or broaden or reconfigure a rule to pass.

`bun run test` runs the complete Bun test suite and requires at least 80%
aggregate line and function coverage. `bun run format` applies formatting.

## Code conventions

- Match surrounding style: explicit `.ts` imports, two-space indentation and
  semicolons only as needed. Use Biome only; do not introduce ESLint, Prettier,
  or a parallel style tool without first discussing the need.
- Prefer small functions with straightforward control flow; keep cognitive
  complexity within Biome's limit. Put a helper in its only consumer's module or
  a named shared module; never add unrelated helpers to the catch-all
  `src/factoryContext.ts` or the legacy `src/drafts.ts`; when splitting a module,
  move each symbol to its user.
- Name unexplained numeric literals, and give every request, backoff, buffer,
  read and excerpt a named cap; before declaring a constant, import the
  existing one rather than re-declaring or re-aliasing it.
- Give each concept one name and one type: import existing types (for example
  from `src/types.ts`), never reuse a name for an unrelated function or type, name
  functions for what they do including side effects, and use SCREAMING_CASE for
  module constants and camelCase for locals.
- Keep validation fail-closed for untrusted input. Reject unknown or misspelled
  keys in frontmatter, proof and check entries, task records and factory settings
  through the shared validators, and keep `makina_validate_plan` exactly as strict
  as approval.
- Never pass a computed string as the replacement argument of `String.replace`
  or `replaceAll` (`$&`, `` $` ``, `$'`, `$$` expand); use a replacer function,
  slicing, or a template literal.
- Never write a catch that treats every error (EACCES, EISDIR, a Git failure) as
  absent or empty; only a classified absence is absence.
- Classify outcomes from structured fields (error name, code, returned
  evidence), never unanchored regexes over free-text messages or log lines.
- Build integrity fingerprints from length-framed fields and NUL-separated Git
  output; keep structural delimiters such as frontmatter `---` inside masks.
- Teardown must never let a cleanup failure replace the original error, skip
  later steps or post-condition checks, or vanish into a no-op sink. Once a lock,
  session, hook, worktree or branch is acquired, release it on any later failure;
  validate input before mutating a registry.
- Use `src/sequential.ts` for ordered or bounded async work; bounded concurrency
  stops new items, aborts in-flight siblings and surfaces the first failure
  promptly.
- Subprocess code kills and reaps the whole process group on every exit path,
  settles deadlines independently of pipe EOF, and reads untrusted files with
  `O_NOFOLLOW|O_NONBLOCK` and a byte bound.
- Never act on a check made before a concurrent writer could finish; interrupt a
  session before judging its checkout. In
  TUI code, discard stale reloads, scope keys to the focused panel, and hold an
  action's dedupe until its effect is observable.
- User-facing errors and notices name the failed entity (plan, task, file, field
  or checkout) and the actual outcome, translate raw Git, YAML or ENOENT errors,
  and never contradict each other or call an admitted run "refused" or "failed".

## Change discipline

- Reuse the shared helpers listed in `AGENTS.md`; judge other duplication by
  literal clones, not conceptual similarity. Consolidate only when the copies
  already diverged into a bug or the merge is net-negative in lines; never add a
  shared module, alias, re-export or pass-through wrapper for two trivially
  identical lines.
- Fix a defect at its source and prefer deleting or collapsing code over adding a
  defensive layer: no second timeout around a bounded request, repeated abort
  checks, catch handlers for promises that cannot reject, unreachable re-checks,
  write-only fields, unused parameters, exports used only in their own module, or
  production code that exists only for tests.

## Documentation comments

Biome checks JSDoc formatting but does not require documentation comments, so
reviewers must check these manually:

- Write JSDoc only for non-obvious contracts: purpose, side effects, errors,
  lifecycle or invariants the name and types do not express. Never restate code
  or duplicate TypeScript types.
- Document classes and object-shaped public contracts as a whole; comment
  individual members only when their meaning or constraints are not self-evident.
- Keep each JSDoc block directly above its symbol; move or delete it with the
  declaration, and re-read neighbouring comments when inserting a declaration.
- Update every JSDoc and test title describing a behavior in the same change;
  search for the symbol and delete sentences stating old behavior. Prefer
  deleting an unverifiable claim to writing a longer comment.
- Link only to exported symbols. A fix's net change in comment lines stays
  proportionate to its code change; do not grow comments to justify defenses.

## Tests

- Keep tests deterministic, offline and fast: fake `SessionApi` and model
  responses, never call live models or require a running server, and exercise
  real Git, worktree, gate and filesystem behavior in isolated fixtures, and
  remove every fixture after each test (`removeFixtures`).
- Build fixtures only from the shared helpers and extend them in place:
  `test/execution.ts` (`initTestRepository`, `scratchDirectories`,
  `removeFixtures`, `removeFixtureBuildDirectories`, `sh`), `test/env.ts`
  (`captureEnv`, `withEnv`, `withStateHome`), `test/init.ts`
  (`pinHermeticGitIdentity`), `test/timing.ts` (`within`, `pollUntil`),
  `test/sessionApi.ts`, `test/pluginHooks.ts` (`pluginRegistry`,
  `withPluginHooks`), `test/planFixture.ts`, `test/repairHarness.ts`,
  `test/developerReport.ts`, `test/taskModel.ts` (`runTaskModel`),
  `test/moveEvents.ts` (`moveEvents`), and `commitAll` from `src/git.ts`.
- Stay independent of the developer's machine: never assign `process.env`
  directly or `mkdtemp` ad hoc, isolate `XDG_STATE_HOME` with `withStateHome`,
  create repositories with a pinned identity and `commit.gpgsign=false`, remove
  build output under `~/.cache/makina/build`, bound every wait with `within` or
  `pollUntil`, and dispose every plugin instance a test creates.
- Import production constants, bounds, registry keys and parsers from `src`
  (export them if needed); never re-spell a value or re-implement a parser.
- Assert exactly what the title promises against shipped code: no expectations
  derived from `docs/plans`, no tautologies, no scraping source files, and no title
  contradicting an invariant.
- Every new or changed fail-closed branch (refusal, drift rejection, budget
  exhaustion, unreadable record, stop, lock contention, cleanup failure) gets a
  test in the same commit that injects the failure and asserts both the message
  and that nothing was mutated; aggregate coverage does not substitute.

## Changes and commits

Use focused commits with Conventional Commit subjects, such as
`fix(factory): refuse invalid task transitions` or
`test(plan): cover dependency validation`.
