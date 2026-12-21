# Contributing

Thanks for helping improve opencode-makina. This file is the project's complete,
standalone constitution: it binds every human and agent contributor, and each
article below is a citable body of law.

## Scope and authority

- Every article binds every change; every Safety article preserves the plugin's
  host-owned safety boundaries and applies to all code, prompts, tests and docs.
- The Safety articles are implementation contracts to preserve, not substitutes
  for actual host permission enforcement.
- Resolve stale or contradictory descriptive documentation (`README.md`, JSDoc,
  the agent guide's maps) from the implementation and tests.
- A conflict between an article of this constitution and the code is a defect
  in the code: fix the code to satisfy the article and never treat the conflict
  as a waiver.
- An article changes only through an explicit, reviewed constitution change. A
  Safety article may be realigned to verified code behavior only when the
  realignment is equally or more protective, and is never weakened.

## Project and toolchain

- This is a Bun-hosted, strict TypeScript ESM workspace (root `package.json`,
  `"workspaces": ["packages/*"]`) with two host adapters: a plugin for OpenCode
  V2 and a Claude Code plugin with its companion guard plugin, which must load
  with it. It is not either host itself; it uses Bun's test runner and has no
  separate build script.
- The packages are `@makina/core` (`packages/core`, the host-neutral engine),
  `@makina/opencode` (`packages/opencode`, whose entries
  `packages/opencode/index.ts` and `packages/opencode/tui.ts` sit at the package
  root), `@makina/claude` (`packages/claude`), `@makina/claude-guard`
  (`packages/claude-guard`, the companion guard plugin) and `@makina/cli`
  (`packages/cli`, makina's command line and installer). `core` imports no other
  package; `opencode` and `claude` import `core` and never each other; `claude`
  imports `claude-guard`; `cli` imports only `core`, and no host imports it. All
  five are private workspace packages: the published `makina` package is
  assembled from a commit by `scripts/pack-release.ts`, never by hand.
- makina runs on Linux, on Windows only inside WSL 2, and on macOS. Read the
  system only through `packages/core/src/hostPlatform.ts`; a start on any other
  system is refused through `packages/core/src/hostSupport.ts`, never attempted.
  Git 2.39 is the oldest Git the suite is run with, and `makina doctor` refuses
  an older one.
- The Claude Code plugin's folder is the workspace root: its manifest
  `.claude-plugin/plugin.json` and `hooks/hooks.json` stay there and name files
  in `packages/claude/src`. The guard plugin's folder is `packages/claude-guard`
  (`packages/claude-guard/.claude-plugin/plugin.json`).
- The root `package.json` (workspaces and scripts), `tsconfig.json`,
  `bunfig.toml` and `biome.json` define the one supported toolchain; every
  command runs from the repository root; each package's `package.json` exports
  its TypeScript sources directly. OpenTUI and Solid render the TUI pages and
  footer, not React or browser DOM components.
- Inside a package, imports are relative with explicit `.ts`. Across packages
  they use the package name through its `exports` map (`@makina/core/git.ts` is
  `packages/core/src/git.ts`). The one exception: Claude Code's hooks-module
  loader refuses a package specifier and any file outside the plugin's folder,
  so the mod (`packages/claude/src/register.ts`) and everything it imports at
  run time, and the guard's `packages/claude-guard/hooks/*.ts`, import by
  relative path inside their plugin folder (core as `../../core/src/<x>.ts`),
  never by package name.
- Use documented OpenCode V2 APIs and installed package types; consult the
  official OpenCode V2 docs when changing integrations, and never guess private
  APIs or patch OpenCode itself to make this plugin work.
- The Claude Code host uses only documented Claude Code plugin, hook and MCP
  APIs; never guess private Claude Code APIs or patch Claude Code. The mod
  (`packages/claude/src/register.ts`) runs in Claude's loader, so it imports
  only pure local modules and no package. The guard plugin
  (`packages/claude-guard/hooks/guardRegister.ts`) is held to the same rule.
- The Claude Code engine runs in a server process of its own
  (`packages/claude/src/server.ts`), one for each Claude Code process, which
  outlives a plugin reload. The plugin's MCP command
  (`packages/claude/src/relay.ts`) only carries traffic to it and holds no
  state. The mod reaches the server by single requests and receives what the
  server has for it on a stream the server pushes to; neither the mod nor the
  relay asks the engine for anything on a timer, and no engine state lives in
  a hook.

## Dependencies and repository hygiene

- Use Bun, and install the project dependencies with `bun install` only when
  they are missing or stale.
- `@opencode/plugin` is intentionally unpinned (`latest`); do not pin or change
  any dependency version or range without explicit user authorization.
- `.makina/`, `node_modules/`, `coverage/`, and `bun.lock` are currently ignored;
  do not force-add local runtime state, caches, dependencies, or secrets.
- Do not create repository-local `.claude/` or `CLAUDE.md`; user-level tooling
  configuration remains outside this checkout.
- A release is a commit: `bun run pack-release` refuses uncommitted or untracked
  served files, ships no tests or fixtures, and never publishes. An install from
  a release installs its dependencies only inside its own snapshot, from the
  shipped lockfile (`--frozen-lockfile --production --ignore-scripts`, so no
  script of the workspace manifest runs there), and a failed install
  leaves no snapshot and changes no entry or setting.

## Required checks

Run these before submitting a code change:

```sh
bun run check
bun run test
bunx --no-install tsc --noEmit
bunx --no-install tsc --noEmit -p tsconfig.core.json
```

- A documentation-only change instead requires checking the diff and verifying
  every referenced path and command; run the full behavioral suite only when the
  change warrants it.
- `bun run check` runs Biome's formatter, linter and assist actions (import
  organization) with the full rule preset.
  The a11y, complexity, performance, security and suspicious groups and
  `style/noMagicNumbers` are forced to error; correctness, nursery and the
  remaining style rules run at each rule's default severity (for example
  `correctness/noUnreachable` is an error, `correctness/noUnusedVariables` a
  warning). Any error fails the check.
- Only the two runtime-target rules prohibiting Node.js and Bun built-ins
  (inapplicable to this Bun-hosted plugin and its Bun tests) and the Qwik, React
  Native and Playwright domains (frameworks this Solid/OpenTUI project and its
  Bun tests do not use) are scoped out.
- `style/useConsistentTestIt` is set to this project's spelling: tests are
  written `test(...)`, never `it(...)`, inside `describe` too.
- Biome's Markdown formatter is off: it realigns every table and rewrites the
  frontmatter of plan records, which the plan parser owns. Markdown is wrapped
  by hand.
- Do not add new warnings or infos in code you touch.
- Never add inline suppressions or broaden or reconfigure a rule to pass.
- `bun run test` runs the complete Bun test suite and requires at least 80%
  aggregate line and function coverage.
- `bun run format` applies formatting to the whole checkout; prefer targeted
  formatting so unrelated user work is never rewritten.
- Report the actual checks run and concrete blockers; never claim completion
  from inspection alone or silently defer a failing proof.
- `.github/workflows/ci.yml` runs these same commands on Linux and macOS for
  every push to `main` and every pull request, when a person starts it by hand,
  and before `.github/workflows/release.yml` publishes a push to `develop` or a
  version tag; keep its steps and this article in step.

## Code style

- Match surrounding style: explicit `.ts` imports, two-space indentation and
  semicolons only as needed.
- Use Biome only; do not introduce ESLint, Prettier, or a parallel style tool
  without first discussing the need.
- Prefer small functions with straightforward control flow; keep cognitive
  complexity within Biome's limit.
- Name unexplained numeric literals.
- Never reuse a name for an unrelated function or type.
- Name functions for what they do, including side effects.
- Use SCREAMING_CASE for module constants and camelCase for locals.

## Robust code

- Give every request, backoff, buffer, read and excerpt a named cap.
- Keep validation fail-closed for untrusted input.
- Reject unknown or misspelled keys in frontmatter, proof and check entries, task
  records and factory settings through the shared validators.
- Keep `makina_validate_plan` exactly as strict as approval.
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
  later steps or post-condition checks, or vanish into a no-op sink.
- Once a lock, session, hook, worktree or branch is acquired, release it on any
  later failure.
- Validate input before mutating a registry.
- Bounded concurrency stops new items, aborts in-flight siblings and surfaces the
  first failure promptly.
- Subprocess code kills and reaps the whole process group on every exit path,
  settles deadlines independently of pipe EOF, and reads untrusted files with
  `O_NOFOLLOW|O_NONBLOCK` and a byte bound.
- Never act on a check made before a concurrent writer could finish.
- Interrupt a session before judging its checkout.
- In TUI and Claude Code pane code, discard stale reloads, scope keys to the
  focused panel, and hold an action's dedupe until its effect is observable.
- A reading of another process (its identity, working directory or environment)
  that cannot be made, or whose source answers with what does not parse, fails
  closed as a refusal or as a sweep reported as not done. Only a source's own
  answer of no such process is absence, and no system's missing view is guessed
  from another's.

## Shared helpers and single sources of truth

- The shared helper modules are `packages/core/src/git.ts` (with
  `packages/core/src/gitProcess.ts`, `packages/core/src/gitRepository.ts`,
  `packages/core/src/gitTree.ts`, `packages/core/src/gitStatus.ts`,
  `packages/core/src/gitMerge.ts` and `packages/core/src/gitWorktree.ts`),
  `packages/core/src/lifecycle.ts` (with `packages/core/src/executionWitness.ts`
  and `packages/core/src/lifecycleProof.ts`), `packages/core/src/runShell.ts`
  (with `packages/core/src/runShellOutput.ts`,
  `packages/core/src/runShellResult.ts` and `packages/core/src/runProgram.ts`),
  `packages/core/src/execution.ts`, `packages/core/src/hostPlatform.ts`,
  `packages/core/src/sourceFilter.ts`, `packages/core/src/sourceSelection.ts`,
  `packages/core/src/fsPath.ts` (with `packages/core/src/fsBoundedRead.ts` and
  `packages/core/src/fsCanonicalPath.ts`), `packages/core/src/sequential.ts`,
  `packages/core/src/taskPool.ts`, `packages/core/src/planningPool.ts`,
  `packages/core/src/dispose.ts`, `packages/core/src/checkoutSnapshot.ts`,
  `packages/core/src/checkpoint.ts` (with
  `packages/core/src/checkpointValidate.ts`,
  `packages/core/src/checkpointLock.ts`, `packages/core/src/checkpointStop.ts`
  and `packages/core/src/checkpointIgnore.ts`),
  `packages/core/src/planPaths.ts`, `packages/core/src/planNumbers.ts`,
  `packages/core/src/patterns.ts`, `packages/core/src/plan.ts` (with
  `packages/core/src/planFrontmatter.ts`, `packages/core/src/planDocument.ts`,
  `packages/core/src/planValidate.ts`, `packages/core/src/planStatus.ts`,
  `packages/core/src/planTask.ts` and the other `packages/core/src/planTask*.ts`
  modules), `packages/core/src/planRecord.ts` (with
  `packages/core/src/planRecordDocuments.ts` and
  `packages/core/src/planRecordRepair.ts`),
  `packages/core/src/integrationEdits.ts`, `packages/core/src/touchClaims.ts`,
  `packages/core/src/taskGraph.ts`, `packages/core/src/structuredReply.ts`,
  `packages/core/src/jsonSpans.ts`, `packages/core/src/verdict.ts`,
  `packages/core/src/developerReport.ts`, `packages/core/src/record.ts`,
  `packages/core/src/errorMessage.ts`, `packages/core/src/excerpt.ts`,
  `packages/core/src/utf8.ts`, `packages/core/src/compare.ts`,
  `packages/core/src/sha256.ts`, `packages/core/src/backoff.ts`,
  `packages/core/src/noop.ts`, `packages/core/src/hostRegistry.ts`,
  `packages/core/src/stateHome.ts`, `packages/core/src/permissions.ts`,
  `packages/core/src/sessions.ts` (with `packages/core/src/sessionFailure.ts`,
  `packages/core/src/sessionActivity.ts`, `packages/core/src/roleModels.ts`,
  `packages/core/src/roleSpawn.ts`, `packages/core/src/roleEnvironment.ts`,
  `packages/core/src/roleFinish.ts`, `packages/core/src/promptTurn.ts`,
  `packages/core/src/turnObserve.ts` and `packages/core/src/turnTranscript.ts`),
  `packages/core/src/factoryContext.ts` (with
  `packages/core/src/factoryRoles.ts` and
  `packages/core/src/factoryRoleSessions.ts`),
  `packages/core/src/verification.ts` (with
  `packages/core/src/verificationRegistry.ts`,
  `packages/core/src/gateFingerprint.ts`, `packages/core/src/verifiedGate.ts`,
  `packages/core/src/proofCache.ts` and `packages/core/src/proofDigest.ts`),
  `packages/core/src/httpClient.ts` (with `packages/core/src/serviceToken.ts`,
  `packages/core/src/serviceCredential.ts`, `packages/core/src/githubCliToken.ts`,
  `packages/core/src/keychainToken.ts`, `packages/core/src/securePrompt.ts`, `packages/core/src/hostProgram.ts` and
  `packages/core/src/serviceUrl.ts`),
  `packages/core/src/services.ts`,
  `packages/core/src/gitRemote.ts` (with
  `packages/core/src/remoteRepository.ts`),
  `packages/core/src/serviceSecrets.ts`, and
  the TUI helpers in `packages/opencode/src/tuiCommand.ts`,
  `packages/core/src/dashboard.ts`, `packages/core/src/dashboardWaves.ts` (with
  `packages/core/src/dashboardWaveLabels.ts`),
  `packages/core/src/dashboardLayout.ts` and `packages/core/src/config.ts`.
- Search the shared helper modules listed in this article before writing any
  helper, and import them; never add a module-local copy, and extend a shared
  helper in place when it lacks a case.
- When parallel workers split a change by file, one change owns any new shared
  helper and the rest import it.
- Put a helper in its only consumer's module or a named shared module; never add
  unrelated helpers to the catch-all `packages/core/src/factoryContext.ts` or
  the legacy `packages/core/src/drafts.ts`; when splitting a module, move each
  symbol to its user.
- Before declaring a constant, import the existing one rather than re-declaring
  or re-aliasing it.
- Give each concept one name and one type: import existing types (for example
  from `packages/core/src/types.ts`).
- Run any Git process through `packages/core/src/git.ts` only.
- Spawn every non-Git subprocess through `packages/core/src/runShell.ts`; add no
  other spawn site. The one exception is a system program the host runs to read
  the machine's state (`ps`, `lsof`, `sysctl`) or a person's own credential
  store (`gh auth token`, the macOS `security` program, `secret-tool`) or asks the person for a secret
  (`osascript`, `zenity`, `kdialog`): it runs
  through `runProgram`
  (`packages/core/src/runProgram.ts`) or its synchronous form `runProgramSync`
  (`packages/core/src/runProgramSync.ts`), by absolute path, without a shell, with a
  deadline, a byte bound and only the environment it states.
- Name the work the settings select in any notice through `sourceSelection`
  (`packages/core/src/sourceSelection.ts`), and decide whether an issue or a
  plan is selected only through `packages/core/src/sourceFilter.ts`.
- Change the `[source]` table only through `editedSource`
  (`packages/core/src/configSourceEdit.ts`), and name a tracker item in any
  text a model may read through `itemKeyName`
  (`packages/core/src/intakeText.ts`), never `itemName`.
- Send every request to a service (GitHub, GitLab, Azure DevOps, Jira) through
  `packages/core/src/httpClient.ts`; never call `fetch` anywhere else. Build a
  forge or a work source only through `packages/core/src/services.ts`, the one
  place a service's token is read.
- Reach a remote repository only through `packages/core/src/gitRemote.ts`: by
  URL, never by remote name, and for a push with every configured remote's
  URLs emptied for that one invocation (`packages/core/src/remoteUrlGuard.ts`),
  since a newer Git matches the URL to a remote that has it, so no
  remote-tracking ref moves under a running gate; without hooks, without a
  prompt and under a deadline. Never print a remote's URL as it is: it can
  embed a credential, so a message names the remote or passes the URL through
  `redactUrlCredentials` (`packages/core/src/remoteRepository.ts`).
- Pass every environment the host gives to a process it starts for a role or a
  gate (a role's process, a role's shell, a sealed rules file, a gate, fix,
  witness or setup command) through `withoutServiceSecrets`
  (`packages/core/src/serviceSecrets.ts`). `packages/core/src/runShell.ts`
  applies it to every spawn it makes; an environment that leaves the host any
  other way applies it too.
- Never read a comment the host posted on a pull or merge request as review
  feedback, and tell it by its id alone: `Forge.comment` answers the id of the
  note it posted, the delivery record keeps it (`rememberPosted`,
  `packages/core/src/deliveryRecord.ts`), and every feedback read is given the
  ids to leave out. Never tell it by anything put in its text.
- Create scratch and build directories through `packages/core/src/execution.ts`;
  never `os.tmpdir()`.
- Use `writeFileAtomic` with `PRIVATE_FILE_MODE`/`PRIVATE_DIRECTORY_MODE`
  (`packages/core/src/fsPath.ts`) for every state, marker, lock, record and
  `factory.toml` write.
- Classify absence with `packages/core/src/fsPath.ts`: `unlessMissing` (ENOENT
  only) for host state, `unlessAbsent`/`isAbsentPathError` (ENOENT or ENOTDIR)
  otherwise.
- Use `packages/core/src/sequential.ts` for ordered, bounded or serialized async
  work and `createTaskPool` (`packages/core/src/taskPool.ts`)/`PlanningPool`
  (`packages/core/src/planningPool.ts`) for worker pools.
- Never spell a run path or branch prefix; derive it from
  `packages/core/src/checkpoint.ts`.
- Never spell `docs/plans`, record names or number widths; derive them from
  `packages/core/src/planPaths.ts`, `packages/core/src/planNumbers.ts`,
  `packages/core/src/patterns.ts`.
- Never concatenate or slice `refused: `; use the
  `packages/core/src/errorMessage.ts` refusal helpers.
- Bound text with `packages/core/src/excerpt.ts`/`packages/core/src/utf8.ts`,
  never a raw `slice()` cut.
- Order strings with `compareCodeUnits` (`packages/core/src/compare.ts`), never
  `localeCompare`.
- Keep process-wide state in `reloadSafeRegistry`
  (`packages/core/src/hostRegistry.ts`), never a module singleton.
- Name tool permissions through `MAKINA_PERMISSIONS`
  (`packages/core/src/permissions.ts`), never a `makina_*` literal.

## Change discipline

- Keep changes focused.
- Judge duplication not covered by the shared helpers by literal clones, not
  conceptual similarity.
- Consolidate only when the copies already diverged into a bug or the merge is
  net-negative in lines; never add a shared module, alias, re-export or
  pass-through wrapper for two trivially identical lines.
- Fix a defect at its source.
- Prefer deleting or collapsing code over adding a defensive layer: no second
  timeout around a bounded request, repeated abort checks, catch handlers for
  promises that cannot reject, unreachable re-checks, write-only fields, unused
  parameters, exports used only in their own module, or production code that
  exists only for tests.
- When a module under `packages/*/src` is added, split or renamed, update the
  agent guide's concern-to-module table (`AGENTS.md`, "Project map") and any
  shared-helper listing that names it in the same commit.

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
  search for the symbol and delete sentences stating old behavior.
- Prefer deleting an unverifiable claim to writing a longer comment.
- Link only to exported symbols.
- A fix's net change in comment lines stays proportionate to its code change; do
  not grow comments to justify defenses.

## User-facing behavior

- User-facing errors and notices name the failed entity (plan, task, file, field
  or checkout) and the actual outcome, and translate raw Git, YAML or ENOENT
  errors.
- User-facing errors and notices never contradict each other or call an admitted
  run "refused" or "failed".
- Any change to user-visible command behavior (refusals, outside-Git behavior,
  dashboard/footer keys and states, locks, budgets, auto-resume, role limits,
  approval selection) updates `README.md` in the same commit, backed by a test.
- Every host step is visible while it runs: preparation, dependency or build
  setup, shell commands, gates, role sessions and tasks each show on screen,
  named, from the moment the step starts until it ends. The user can always see
  what the host is doing and never has to infer it from a silent wait.
- A repair, run or task card that appears with no preparation, shell or agent
  shown beside it is a violation of this article, even when the work is correct
  and only waiting: the gap between a card appearing and its first visible
  activity is a defect to fix at its source, never a delay to accept.
- Every slash command of either host, every tool a model can call and every
  piece of work a host holds in the background is classified in
  `test/viewClassification.ts`: the tests that read the Now view while it runs,
  or why it ends at once. A new one does not land without its entry and, where
  it takes long enough to see, its test.
- An install or uninstall changes only the hosts it names: the other host's
  entries and settings stay byte for byte, and an install for OpenCode alone
  never needs Claude Code.
- A text posted on a tracker or a forge (a comment, a request's title and
  description) names the work and never makina, one of its commands or one of
  its files; what a person runs next is said in the conversation's notices.
  A quoted cause is posted as it was stated.
  `packages/core/test/postedWording.test.ts` lists every such text: add a new
  one there.
- makina never advertises itself where other people read. A posted text
  carries no mark, signature, credit, badge or link of the tool, shown or
  hidden: a hidden HTML comment counts, since it is still the tool's name in
  someone else's tracker and reads as promotion to whoever finds it. An
  adapter sends the text it is given and adds nothing. The message of a commit
  makina writes says what the commit holds and credits no tool. When makina
  must recognise something it wrote, it keeps an identifier on its own side
  (a comment's id in the delivery record) and puts nothing in the text.

## Tests

- Add or update tests for behavior changes.
- Every shared lifecycle outcome runs once per host adapter in
  `test/parity.e2e.test.ts`, and every behavior the hosts intentionally differ
  in is asserted on both sides in `test/parityDifferences.e2e.test.ts`; a change
  to either host's behavior updates one of them in the same change.
- Keep tests deterministic, offline and fast: fake `SessionApi` and model
  responses, never call live models or require a running server, and exercise
  real Git, worktree, gate and filesystem behavior in isolated fixtures.
- Remove every fixture after each test (`removeFixtures`).
- Build fixtures only from the shared test helpers
  (`packages/core/test/execution.ts`, `packages/core/test/env.ts`,
  `packages/core/test/init.ts`, `packages/core/test/timing.ts`,
  `packages/opencode/test/sessionApi.ts`,
  `packages/opencode/test/pluginHooks.ts`, `packages/core/test/planFixture.ts`,
  `packages/opencode/test/repairHarness.ts` (with
  `packages/opencode/test/repairSessionHarness.ts` and
  `packages/opencode/test/pluginSessionsFixture.ts`),
  `packages/core/test/developerReport.ts`,
  `packages/opencode/test/moveEvents.ts`, the engine harnesses
  `packages/claude/test/claudeBridgeHarness.ts` (with
  `packages/claude/test/claudeBridgeQueueHarness.ts` and
  `packages/claude/test/claudeModUiHarness.ts`),
  `packages/claude/test/claudeLifecycleFixtures.ts`,
  `packages/claude/test/claudeMcpHarness.ts`,
  `packages/claude/test/claudeModLoopHarness.ts` and the engine server's
  `packages/claude/test/claudeFakeEngine.ts`,
  `packages/claude/test/claudeEngineListenerHarness.ts`,
  `packages/claude/test/claudeEngineServerHarness.ts` and
  `packages/claude/test/claudeModAttachHarness.ts`, the role-process harnesses
  `packages/claude/test/claudeRoleHarness.ts`,
  `packages/claude/test/claudeRoleBridgeHarness.ts`,
  `packages/claude/test/claudeRoleLifecycleFixtures.ts`,
  `packages/claude/test/claudeRoleAgentHarness.ts`,
  `packages/claude/test/claudeFakeMod.ts`,
  `packages/claude/test/claudeSessionApiHarness.ts`, the round-16 role and
  router modules `packages/claude/test/claudeServerRouter.test.ts` and
  `packages/claude/test/claudeSessionApiFailure.test.ts`, the host-neutral
  `packages/opencode/test/neutralSession.ts`, and `commitAll` from
  `packages/core/src/gitTree.ts`) and extend them in place.
- Stay independent of the developer's machine: never assign `process.env`
  directly or `mkdtemp` ad hoc, isolate `XDG_STATE_HOME` with `withStateHome`,
  create repositories with a pinned identity and `commit.gpgsign=false`, remove
  build output under `~/.cache/makina/build`, bound every wait with `within` or
  `pollUntil`, and dispose every plugin instance a test creates.
- Import production constants, bounds, registry keys and parsers from the
  package's `src` (export them if needed); never re-spell a value or
  re-implement a parser.
- Assert exactly what the title promises against shipped code: no expectations
  derived from `docs/plans`, no tautologies, no scraping source files, and no
  title contradicting an invariant.
- Every new or changed fail-closed branch (refusal, drift rejection, budget
  exhaustion, unreadable record, stop, lock contention, cleanup failure) gets a
  test in the same commit that injects the failure and asserts both the message
  and that nothing was mutated; aggregate coverage does not substitute.
- TUI render tests use OpenTUI's headless renderer; keep the
  `@opentui/solid/preload` setup in `bunfig.toml` so tests use Solid's reactive
  runtime rather than its server stub.
- A test that needs a view only the Linux kernel gives (`/proc`, a thread's
  system call, bubblewrap) runs under `describe.skipIf` or `test.skipIf` on the
  platform check of `packages/core/src/hostPlatform.ts`, and its pure parsers
  stay tested everywhere from fixture text. A test never depends on one Git
  version's wording or on how many times Git asks a remote: assert what every
  supported Git does.

## Safety: planning, readiness and repair

- Do not publish an implementation contract with unresolved contradictory
  constraints, assumed APIs, unavailable proof authority, or unexplained resource
  bounds; establish feasibility against actual sources before approval, with
  explicit units/scopes and executable baseline witnesses covering every
  runnable task.
- Repair must repair the plan's ability to be implemented, not merely make its
  records internally consistent: audit all pending tasks, including unstarted
  tasks, resolve the actual failed acceptance condition, and independently rerun
  baseline witnesses; no known implementation blocker may be deferred behind a
  successful repair report.
- Correct an erroneous derived acceptance requirement only in a stopped-run
  repair authorized by the user, preserving the objective and safety constraints
  and recording the original contradiction, source-backed correction and
  executable evidence; material scope or user-visible behavior changes still
  require explicit approval. The automatic repair of a failed run carries the
  plan owner's standing authorization for exactly such objective- and
  safety-preserving corrections, stated in its request, and never for a
  material scope or user-visible behavior change.
- A task's Done when names only proofs the host can run: every command it
  spells is run whole by an approved check, at the task's own tier or the plan
  tier; a check that runs it with a further argument proves less than it names. Planning validation, implementation
  admission and a task's plan amendment refuse any other before a worker is
  spent on it, since no role has a shell to prove it with.
- Readiness is an evidence-backed decision, never a claim that arbitrary future
  code or environments are infallible; fail closed when required evidence is
  absent or red.
- Baseline compatibility alone cannot establish readiness: audit every pending
  task's role, prerequisites, setup, proof, review and joint acceptance route.
- Planning and repair require execution witnesses for every pending task plus
  integration, using approved fixtures and actual preparation in fresh
  checkouts; repair must replay saved structural blockers against the preserved
  implementation's real gates; a correction that changes what a failed task's
  own proof states is committed, exactly that change, on the task's branch by
  the repair, since replay judges that branch. A saved branch that lacks a
  landed dependency takes the plan branch before its task resumes and before
  replay, and work that conflicts with it restarts from the plan branch.
- Assign architect-owned implementation directly for bootstrap/install/native
  work that requires shell authority; do not spend developer retries to acquire
  privileges.
- Approved setup commands prepare ignored dependency/build output for each
  checkout but cannot change project files or Git state; initial lockfile
  creation is architect implementation, not read-only preparation or a manual
  prerequisite for the user.
- Audit packet steps against explicit execution operations: frozen/large/binary
  exact copies require architect authority and demonstrated actions, never host
  fixture seeding presented as proof a developer can copy; exercise real packet
  gates and frozen policy/AST constraints, not generic environment probes or
  stubs.
- Keep structural loading/recovery separate from execution readiness so older
  contracts remain repairable; scope saved-run proofs to pending tasks only after
  verifying owned integration history, landing OIDs and matching completion
  records, using a pinned integration baseline without publishing premature base
  completion.
- Feasibility proves source-specific API/policy/bounds/setup/proof-runner
  constraints on baseline code or narrow samples, not completion of future
  task/full-product acceptance gates; never require reimplementation of the
  unfinished product to make a stopped run repairable, and never hide a known
  saved blocker behind a probe.
- Failed tasks must remain covered by repair replay regardless of their final
  failure-label prefix.
- Refuse at authoring time any task id that collides with a host-owned name (the
  reserved integration-checkout id `INTEGRATION_CHECKOUT_NAME` from
  `packages/core/src/planFrontmatter.ts`).
- Planning stays in the invoking chat, with its own preflight; discovery owns
  decomposition, per-plan architects own architecture, reviewer-role children
  author individual packets, and independent architects review only their
  assigned plan or high-level integration scope, blocking medium-or-higher
  findings.
- Planning writes and incrementally commits only assigned plan files on an
  isolated `plans/<one-to-three-word-slug>` branch; the host serializes commits
  on workers' behalf.
- One total active-worker cap includes nested authors without counting suspended
  parents.
- Explicit approval validates the exact commit that was marked ready, reviewed
  for a planned batch and host-written and validated for a read item, and
  squash-merges into the configured base branch, retaining the planning branch
  and legacy external drafts.
- A tracker item is read, never planned (`packages/core/src/itemReading.ts`):
  the item is one plan, each of its open sub-items is one task of it as
  written, and an item without any is one task. No discovery, plan author,
  packet author or planning review runs for it. Its readers are read-only
  architects with no shell, one for the whole item and one for each task: they
  name the toolchains, the setup, the checks, the exact files, what must land
  first, the role and what the text lacks, and they design, split, merge and
  re-scope nothing. A reader that changed its checkout fails the reading. A
  reading is its conversation's one planning operation while it runs, and its
  readers count against the same active-worker cap.
- One task of an item never stops the item
  (`packages/core/src/itemReadingParts.ts`). A task its reader rejects is left
  out of the work with the reader's reason, and no other reader is
  interrupted. A task that waited for it, by the tracker or by its own
  reader, is read again by a fresh reader that is told what was left out and
  why, and is worked or left out by what it answers. A task whose reader and
  its one replacement gave no reply the host can use is left out the same
  way, with that as its reason. The plan is written from the tasks that are
  worked. An item is declined only when its own reader rejects it or none of
  its tasks can be worked. A reader is told to reject
  only what cannot or must not be done, never a gap it can settle from the
  item's text and the code, and it is told the commit and base branch it
  reads.
- The host, not a model, writes a read item's plan record
  (`packages/core/src/itemRecord.ts`,
  `packages/core/src/itemReadingRecord.ts`) on `plans/item-<key>`: every
  heading, title, step, invariant and Done when in it is the host's own, and a
  Done when spells no command. A reader gives it only values parsed fail
  closed from one JSON object with no other key
  (`packages/core/src/itemReadingReply.ts`): exact files, never a pattern, a
  plan record, `.makina` or host configuration; check names and one-line
  commands that take no name of the settings' gates or of the record's own
  checks; keys of the item's other tasks; a role; and notes, which the record
  only quotes. What only the machine can say of a reply is judged at the reply
  and refused like any other field: a touch that is a directory in the
  readers' checkout, a toolchain that is no program on the login `PATH`, and
  a check that runs a program installed under the home directory which the
  toolchains leave out. A reply gets one format correction, which never turns
  a rejection into a reading: a correction that discards a rejection leaves
  the first reply standing, refused. A reader whose reply is still refused is
  replaced once by a fresh reader (`answered`,
  `packages/core/src/itemReadingReader.ts`); when that reader's reply is
  refused too, the item's reader fails the reading and a task's leaves its
  task out. The record holds no task, feasibility row, execution route or
  dependency of a sub-item left out, and names each in the item's quotation
  with its reason (`workedTasks`, `planFrame`,
  `packages/core/src/itemQuotation.ts`).
- A read item's record is ready by validation alone: it passes
  `validatePlanningRecord`, as every planning batch does, on a clean checkout,
  and no model reviews it, since no model wrote it. Its checks are commands a
  reader named and run as every plan's checks do; one baseline check, which
  passes on the base, is the preflight check, the execution witness of every
  task and of integration, and a check of every task. A reading that does not
  end ready leaves no branch, checkout or record, and its branch is deleted
  only while it still points at the commit the host made
  (`discardPlanningBranch`, `packages/core/src/planningBranch.ts`).
- Each task of a read item is a chore, since it quotes text a person wrote
  and the host may not split it. The size bounds of a junior task, its touch
  count and its body length, never hold a chore: not at authoring, not at
  admission and not at an amendment (`juniorTaskIssues`,
  `packages/core/src/planTaskGrain.ts`). Every pending task, a chore among
  them, still names exact files, none of which is a directory.
- Two tasks of a read item never change one file at once: `taskDependencies`
  (`packages/core/src/itemRecordGraph.ts`) joins what the tracker says blocks a
  sub-item with what its reader named, among the item's worked sub-items only,
  refuses a cycle among the tracker's own edges, drops a reader's edge that
  would close one, and makes the later of two tasks that share a file other
  than a lockfile wait for the earlier.
- Invalid planning input fails before repository mutation or model spend.

## Safety: host authority and plan records

- The host owns Git branches/worktrees, commits, task transitions, landing OIDs,
  checkpoint state, and completion records; do not move authority into prompts
  or let model reports directly mark work accepted or complete.
- The host drives every stage of every task and repair itself, on both hosts:
  no model session coordinates stages, chooses the next one or relays between
  roles, so no model's ended, idle or lost turn can leave a host-verified task
  or repair open. A role session works exactly one stage's turn. It is a child
  of the invoking conversation, or, on a host that tells a conversation of every
  child's completion (OpenCode), of the run's own held session
  (`SessionApi.roleParent`), which sends no model request and is kept after the
  run so the role transcripts stay. What one role session did (its start,
  report, verdict and finish) is told to that parent; the invoking conversation
  receives task-level milestones only, never a gate's output.
- No role authors the evidence that judges it: the host pins the plans a repair
  must fix, and a plan amendment architect that records its own amendment's
  authorization never judges it; fresh host gates and an independent review do.
- Persist an irreversible outcome (landing OID, landed phase, completion record,
  approval) right after the Git action that makes it true, before any cleanup; a
  later cleanup error is a warning, never a failed/stopped rewrite or a retry.
- Approved plan requirements are immutable during execution except an amendment
  whose authorization is recorded in the plan's `AUTHORIZATION.md` and applied
  either through a host-committed in-run amendment escalation (up to
  `caps.task_amendments` per task, default three, for an architect-owned plan blocker or an architect standing by work the review rejected under the same contract) or through host-owned stopped-run repair and
  baseline recovery, which the host runs itself after each completed repair pass
  and in which the repair's published record supersedes an earlier in-run
  amendment before independent review judges it. The repair tool gives a
  repair's own worker that same rule and every other caller the refusal, and
  the published record counts as changed only against the record at the run's
  saved base, never against an earlier amendment of the same run.
- The recorded amendment is approved context for independent review, which must
  not demand the superseded criterion. The round after an amendment judges the
  open findings against the amended record, the scopes they cite and the
  changes since the rejection, as any later round does; only a disputed
  rejection the amendment architect left unanswered is judged whole again.
- An amendment not recorded in `AUTHORIZATION.md` fails closed, and
  implementation workers never edit a plan record directly. An in-run amendment
  that leaves a pending task past a junior-task bound the approved task met is
  refused like any other the host cannot admit, and the host's carry of an
  amendment into a repaired published record includes the amendment's
  `AUTHORIZATION.md` entries that record lacks.
- Plan-record cleanliness checks and restores include ignored and untracked
  files, so a self-ignoring `.gitignore` cannot hide a forged record.
- Every Git process the host runs is started by the one runner (`runGit` in
  `packages/core/src/gitProcess.ts`) under the host's own configuration words
  (`HOST_CONFIGURATION` in `packages/core/src/gitHostArguments.ts`), never by a
  call site: without repository hooks, without a file monitor, without entering
  a submodule for `submodule.recurse`, `diff.submodule` or a `commit`'s own look
  at it, and with standard input closed unless the call gives one, so host
  commits, merges, squash landings and `worktree add` land exactly the reviewed
  tree. The runner starts no Git in a working tree whose `.git` directory holds
  a `commondir` file (`packages/core/src/gitDirectoryGuard.ts`). Hooks that Git
  configuration defines (`hook.<name>.command` with `hook.<name>.event`) are
  covered as well as a hooks directory's: before it starts a Git process the
  runner lists the configured hook names in that directory and starts the
  process with `hook.<name>.enabled=false` for each
  (`packages/core/src/gitConfiguredHooks.ts`). The listing is remembered for two
  seconds per directory, so a hook configured less than two seconds before a
  host command may run once. A call whose configured hooks cannot be listed is
  not run: it fails as that call's own command, with the listing's exit status
  and the reason (`its configured hooks could not be listed, so it was not run:
  <Git's own error>`).
- The host keeps its own Git processes out of a repository a checkout holds by
  these means: a status or working-tree diff passes `--ignore-submodules=dirty`,
  a checkout snapshot reads such a repository as plain files, a whole working
  tree is staged around each checked-out repository its index records
  (`stageAll` in `packages/core/src/git.ts`), and every other `add` over one is
  refused before Git starts.
- The host judges no checkout it made for a role by a mark in its index: in a
  linked checkout a status, a diff and an `add` refuse an index that marks a
  path assume-unchanged, or skip-worktree outside a sparse checkout in force,
  naming the path and the command that clears the mark (`inLinkedCheckout` in
  `packages/core/src/gitDirectoryGuard.ts`; a working tree whose kind cannot be
  told is judged). In a person's own working tree their marks stand as Git reads
  them. A status reads the working tree itself, never an untracked cache. In a
  linked checkout whose sparse checkout is in force, a skip-worktree mark on a
  path the sparse patterns include is refused too, because it hides that file's
  deletion; Git itself answers which paths the patterns include (`git
  sparse-checkout check-rules`, Git 2.41 and newer). On an older Git this one
  state is not seen.
- A linked checkout's role writes none of the files that decide which Git
  configuration is read there: its `.git` file, and `commondir` and
  `config.worktree` in its own Git directory (`gitConfigurationFiles` in
  `packages/core/src/roleConfinementScope.ts`), and its `info/sparse-checkout`
  patterns file (`sparsePatternsHeld`; bubblewrap holds it where it exists),
  held read-only by both sandbox mechanisms and refused by the file tools. A
  main working tree's role is kept from the shared `config`, and from
  `commondir`, `config.worktree` and `hooks` in the shared directory
  (`sharedGitPathsHeld`): on macOS whether or not they exist; on Linux the host
  makes an empty `config.worktree` and an empty `hooks` there when they are
  missing, so both are held, and `commondir` is held only where it exists (the
  runner starts no Git under one that appears).
- These close what they name and no more: a filter, a driver, a signing
  program, a credential helper or a transport command that the repository's or
  the person's configuration names still runs; a `commit` that finds nothing to
  commit enters a submodule whose `.gitmodules` entry sets `ignore` to `none` or
  `untracked`; a repository checked out between the host's look at the index and
  an `add` it allows is entered, and so is one that another command enters, such
  as an `rm` of a submodule without `--force`; a main working tree's role writes
  the Git directories of the repository's other checkouts; a main working tree's
  role can mark a path in that tree's index, which hides its change there; and
  an index entry rewritten by hand to match a changed file hides that change.
- Gates get `withoutGitOverrides`, and evidence diffs use `SNAPSHOT_DIFF`
  (`--no-ext-diff --no-textconv`) with `-z` listings.
- `makina_*` arguments are untrusted: narrow them to typed scalars, resolve paths
  against the invoking checkout root (never the server cwd, a raw session or TUI
  directory, or a model path), and refuse with `ok: false`, never by throwing.
- Command refusals and stop acknowledgements are host notices, never model
  prompts.
- Completion must agree in the plan's own `STATUS.md` and the published roll-up;
  disagreement or unverified landing evidence fails closed.
- A record is `done` only when the checkpoint shows completion and `merged_as`
  equals the exact recorded landing OID; an ancestor or uncheckpointed progress
  is not evidence.
- A service's token lives only where the settings name it: an environment
  variable, or, when the service's `token_source` says so, the system keychain
  (all services) or, for GitHub alone, the login of the `gh` command line. The
  settings hold that variable's upper-case name or the word `keychain` or `gh`,
  never the token, and the token is read when the service is built:
  `packages/core/src/serviceCredential.ts` asks `gh auth token` for the GitHub
  host the API address serves (`packages/core/src/githubCliToken.ts`) or the
  keychain, under the service and host (`packages/core/src/keychainToken.ts`:
  `security` on macOS, `secret-tool` on Linux), keeps the answer in memory only
  and stores it nowhere else. Only `makina auth login`, run by a person in a
  terminal, and the `/makina-init` wizard's check, which asks the person in the
  system's own hidden-input prompt (`packages/core/src/securePrompt.ts`, never
  a host dialog or the chat), write a token, and only into the keychain, giving
  it to the keychain program on its standard input, never as an argument, and
  reading it back to prove it was kept. It must never reach a checkpoint, a record, a log,
  an error, a report, a prompt or a tool result, and only the host's own
  service requests may read the variable or ask `gh` or the keychain.
- A service's base URL must be `https`, or `http` to a loopback host, and a
  redirect is refused, so a token is never sent in clear text or replayed to
  another host. A listing's next page is followed only at the origin of its
  first request, for the same reason.
- A server certificate that no trusted authority signed fails the request at
  once and is never retried. Never add a setting or an option that turns
  certificate checks off: a company's own authority is trusted through the
  runtime's `NODE_EXTRA_CA_CERTS`, which the failure names.
- A GitHub request asks for a REST API version makina's reply guards read
  (`GITHUB_API_VERSIONS`, `packages/core/src/types.ts`): by default the newest
  of github.com's own API and, of every other address, the one a GitHub
  Enterprise Server serves (`defaultGithubApiVersion`,
  `packages/core/src/githubApi.ts`). A guard must accept the replies of every
  listed version, so nothing may depend on a field a newer version removed.
- Text that comes from a tracker or a forge (an item's title and body, a review
  comment) is untrusted: take an item only through the configured gate, take
  review feedback only from people the forge says may write to the repository,
  bound it, and give it to a role only as quoted data, never as instructions.
- The host never pushes to the base branch, never forces a push, never merges a
  pull or merge request and never deletes a remote branch.
- A delivery pushes exactly the commit the final plan gates accepted, after the
  base checks a local landing makes (`assertLandingBase`,
  `assertAcceptedPlanHead`) and before any request is opened; it reads the
  request its run already records before any fetch or push, so one found merged
  is neither pushed to nor opened again, and it finds a request before it opens
  one, so a repeated delivery never opens a second.
- A request names the tracker item its plan was read from only by key and
  link, read from the intake records alone (`planItem`,
  `packages/core/src/intakeStatus.ts`): never the item's title, never a
  closing keyword, and with no tracker call or token. A Jira issue key ends
  the title only when it has the shape of one (`isIssueKey`). A record that
  cannot be read is logged and never holds a delivery back.
- A feedback round pushes only the head that independent review accepted and
  the final plan gates passed on, to the request's branch, as a fast-forward
  (`packages/core/src/feedbackPush.ts`). The plan branch never keeps work of
  a round that independent review did not accept. Every round is counted
  against `caps.review_rounds`, except one a stop discarded before its gates
  passed. Discarding a round, carrying one on and settling a recorded correction
  remove from the plan branch only commits the host recognises as its own of
  that round or of that work: single-parent commits under the subjects the host
  commits them with (the answer, a plan record repair, a gate's approved fix, a
  plan gate correction); a commit a person made under such a subject is not told
  apart from them; when the branch holds any other commit, such as a person's,
  the run stops with that commit and the commands that return the branch, and
  nothing is changed (`packages/core/src/feedbackRoundState.ts`).
- A stopped run of a delivered plan is saved in review again only by
  `answerDeliveredPlan` (`packages/core/src/deliveryStart.ts`): when its
  request merged, under the run lock, on the checkpoint read there, and never
  while it keeps a feedback round's unpushed answer. A resume never delivers
  a merged request a second time, and never replaces a request that was closed
  without a merge before that close was seen and told: the first sighting stops
  the run on it, and only a record that says so (`closed`) lets a delivery open
  a new request (`unpublished`, `packages/core/src/deliveryRequest.ts`).
- A person's uncommitted changes in the base checkout are theirs, and none of
  them refuses an approval, an admission, a resume, a landing, a delivery or
  the following of a merged request. The host builds every commit it lands in
  a checkout of its own and never commits, stages, unstages, stashes or
  discards a change in the person's. It moves the base branch there only by
  `forwardBase` (`packages/core/src/baseForward.ts`): a fast-forward from the
  commit it judged on that branch to a commit it built or proved, which Git
  carries uncommitted changes across, staged ones and untracked files
  included, or refuses whole when a file the move changes holds one. A refused
  move changes nothing and names the files. The one thing the host reads from
  that working tree for a plan is its plan records, which must be committed
  there (`planRecordsRefusal`, `packages/core/src/baseCheckout.ts`). The
  checkouts the host owns keep every rule of a clean checkout.
- The host moves a person's base branch to the remote's only through
  `followRemoteBase` (`packages/core/src/baseFollow.ts`): by that fast-forward,
  or by a move past local commits each proven to be held by the merged request,
  which keeps uncommitted changes and is refused while one is staged, since it
  would unstage it; after the merge is proven on the fetched remote base, with
  no other run live and no stop requested, and only from the commit it judged
  on that branch: a move that finds the checkout elsewhere is undone. In every
  other case it changes nothing and reports why. It never merges the remote
  base into the local one.
- Intake approves in code only under `source.approve = "automatic"`, and only
  its item's own planning branch, selected by name (`selectApprovalBatches`)
  and landed by `approvePlanningBatches` under an approval control, exactly
  as `/makina-approve <branch>` would. It never approves everything pending,
  and an approval the host refuses never blocks the item.
- The branch intake approves in code is one a reading wrote, which its intake
  record says (`read`, saved with the ready state). A ready record without
  that mark holds plans an earlier version authored for the item: that branch
  is never approved in code. The item is read again (`retakeAuthored`,
  `packages/core/src/intakeRetake.ts`) and the branch is left as it is, for a
  person to approve or remove; authored plans a person already approved stay
  the item's plans.
- Text from a tracker reaches a role only inside a framed quotation of
  `packages/core/src/itemQuotation.ts`, built by `quotedDataLines`
  (`packages/core/src/intakeText.ts`): one JSON line between markers that
  carry the digest of what they quote, stated to be data. An item's readers
  read it in their prompts; the roles that implement and judge the item's plan
  read it in the record the host wrote, never a copy a role wrote. A frame
  names no tracker and holds no address of one, and nothing a frame holds is
  the record's own contract: a task's invariant citations are read without it
  (`withoutQuotedData`, `packages/core/src/quotedData.ts`). Text the host
  posts on a tracker passes through `postableText`.
- A tracker's comments are read only when an item is taken, never at a poll
  (`WorkSource.read`, `packages/core/src/workSource.ts`), and only those a
  person the repository's owners chose wrote: on GitHub its owner, a member of
  the organization that owns it or an invited collaborator, never a bot or a
  deleted account (`chosenAuthor`, `packages/core/src/githubAuthor.ts`). A
  comment the host posted is never read as a person's: every comment it posts
  on an item or a sub-item is kept by the id the tracker gave it (`posted` of
  the intake record, through `commentedOnTracker` and `rememberPostedComment`)
  and each read is given those ids. A source that cannot tell who wrote a
  comment reads none.
- A role's own words reach a tracker or a forge only where the host posts
  them: an implementation report's `update`, posted on the plan's item once
  the task has passed its gates and review and has landed
  (`packages/core/src/taskUpdate.ts`), a feedback round's report, what an
  item's readers found, in the comments on the item and on its sub-items
  (`packages/core/src/intakeComments.ts`), the cause of a blocked item when it
  holds a reader's words, and the plan and task titles of a request's body.
  They pass through `postedRoleText` (`packages/core/src/intakeText.ts`),
  which bounds them, lets no name in them notify anyone and lets no reference
  in them link an issue or a request; a file or a command a reader named is
  posted as code (`postedCode`), and a request's titles pass through
  `postedTitle`, the same form with their paths kept, since the request
  publishes the branch they are committed on. No packet tells a role which
  tracker its work came from or where an update is shown, and no role is given
  a tool or a token that reaches one.
- What an item's readers found is posted at most once
  (`packages/core/src/intakeFindings.ts`): one comment on each sub-item left
  out, which says why, one on each worked sub-item whose reader found
  something, and one on the item, which names the ones left out. The record
  keeps the digest of each comment's target and text before it is posted
  (`noted`, through `commentedOnce`, `packages/core/src/intakeContext.ts`), so
  a step that runs again never posts it twice and a comment the tracker
  refused is lost. The comment that an item is taken and the comment that it
  could not be started are posted the same way, and an item that was read
  before is not told again that it is taken.
- Telling a plan's followers never holds a run back: `planFollowers`
  (`packages/core/src/planFollowers.ts`) never throws, a comment is tried
  once, and a task is recorded as told before anything is posted, so a
  comment may be lost and is never repeated.
- Azure DevOps cannot say who may write to a repository, so a pull request
  comment is review feedback only from a person `azure.reviewers` names
  (`packages/core/src/azureFeedback.ts`), by sign-in name; with none named, no
  comment is feedback. A note the host posts there is a resolved thread, never
  an active one, so it cannot block a branch policy that requires comments to
  be resolved.
- No line of a text given to GitLab starts with `/`: GitLab runs such a line
  as a quick action with the token's rights. Post a note or a description
  only through `withoutQuickActions` (`packages/core/src/gitlabNotes.ts`).
- Text a reviewer wrote reaches a role only inside the framed quotation of
  `quotedDataLines` (`packages/core/src/intakeText.ts`), bounded per note and
  in all (`packages/core/src/promptsFeedback.ts`) and stated to be data. A
  comment the host posts on a request never quotes a note back.
- The intake record, not the tracker, decides what was taken: it is saved
  before the tracker is told, and an unreadable or invalid record fails
  closed, naming its file, never as an item not yet taken. The one
  exception is the close: an item is saved `done` only after the tracker
  accepted the close, so a refused close is tried again. The comment that
  says its plans are complete is recorded as posted before it is posted
  (`completionPosted`), so a retried close never posts it twice and a comment
  the tracker refused is lost.
- A sub-item of an item the source selected is trusted by descent: an open
  GitHub sub-issue is part of its item whether or not it meets the source's
  label, assignee and milestone conditions itself, since attaching a
  sub-issue is, like setting a label, the act of a person who may triage the
  repository. It must lie in the item's repository and have no sub-issues of
  its own (`packages/core/src/sourceGithubParts.ts`). An item with a sub-item
  that does not, or one too large to quote whole
  (`itemQuotationRefusal`, `packages/core/src/itemQuotation.ts`, judged before
  any claim and again once its comments are read), is blocked before any
  reading and is never read in part. A refusal names sub-items by number,
  never by their text.
- The sub-items of an item that are worked are those its intake record keeps
  as `parts`. They are closed before the item is commented on and marked done,
  and a refused close stops there and is tried again. The sub-items a reading
  left out are kept as `left`: they are never closed, and the completion
  comment names them. An item none of whose sub-items can be worked is
  blocked, with each sub-item's reason posted on it.
- A blocked item is read again only when its title, its description or one of
  its sub-items changed, or when a person names it (`/makina-implement
  <item>`), which reads it as it is; never on a timer, and never because a
  comment was added.
- With request delivery one plan is in flight: admission refuses to start or
  resume a plan while another is in review or live
  (`packages/core/src/deliveryInFlight.ts`), and an unreadable state refuses
  too.
- The `watch` tool (`packages/core/src/pluginWatchTool.ts`) is the only way a
  model changes which work is taken. It writes the `[source]` table and no
  other (`editedSource`, `packages/core/src/configSourceEdit.ts`): never
  `[jira]`, `[github]`, `[gitlab]` or `[delivery]`, which say where a token is
  sent and how work leaves the machine. An edit is refused unless the result
  parses and differs from the file in that table alone. Nothing is saved, and
  no watch starts, before the tracker answered for the proposed source.
- No result of the `watch` tool carries a tracker's text: selected items are
  named by key and counted, and its status names each taken item by key
  (`watchStatusText` for the reader `model`). A step of the watch that names
  an item by its title records its keyed form beside it (`didSomething`, a
  wait's `keyed`), which is what a model is shown.
- Every role is denied the `watch` tool: it is in
  `IMPLEMENTING_ARCHITECT_DENIED_ACTIONS` and
  `READ_ONLY_ARCHITECT_DENIED_ACTIONS`, and no allow-list names it.
- A Jira Cloud query is searched only after Jira's strict check accepted it
  (`requireAcceptedQuery`, `packages/core/src/jiraQuery.ts`), because Cloud
  answers an unknown field or project with an empty list: an empty list
  counts as "no work" only for an accepted query. Only an acceptance is
  remembered; a refusal, and a check that cannot be made, fail the look.
- An issue tracker's work is selected only by conditions that people the
  repository trusts set: a GitHub or GitLab source needs a label, an assignee or
  a milestone, and a title only narrows (`issueFilter`,
  `packages/core/src/configIssueFilter.ts`; `queryableFilter`,
  `packages/core/src/sourceFilter.ts`). Every condition is checked again on each
  issue a service returns, so a service that filters less than it was asked
  never widens what makina takes.

## Safety: reviews and model replies

- Reviews are fresh, independent, and read-only.
- Task acceptance requires a valid ACCEPT verdict with zero findings plus host
  evidence; a worker's `COMPLETE` is not acceptance. Plan acceptance is the
  host's final plan-tier gate run on the combined plan tree before landing:
  there is no integration review, so every task's own review and gates are the
  only independent judgement of its work.
- A plan-tier gate whose own command fails on the combined tree is corrected in
  the run before the plan fails: one architect corrects the plan checkout; the
  host refuses a correction that moved the checkout's branch or HEAD, changed a
  plan record or changed nothing, and commits exactly the tree the architect
  left; a fresh read-only reviewer judges that commit's diff, and only a
  correction accepted with zero findings stays on the plan branch, where every
  plan gate judges the corrected tree again. A refused, rejected or interrupted
  correction is discarded by returning the checkout to the tree the gates
  judged, and its reason reaches the next architect. Corrections are a
  checkpointed budget of `caps.gate_corrections` per run: one is spent for each
  correction judged and given back when the whole plan tier then passes on the
  corrected tree, so the budget bounds the corrections that did not end in a
  passing tier, and a repair gives it back; a timeout, a failed setup, a
  refused fix and a host-detected violation are never corrected, and a spent
  budget fails the plan to its repair.
- Work in the plan checkout that nothing has accepted, a plan gate correction
  or a gate's approved fix, is recorded on the run's checkpoint before it
  starts (`recordPlanCorrection`, `packages/core/src/planCorrectionRecord.ts`)
  and cleared only once the work is recorded as accepted or the checkout is
  proven back at the recorded commit. A run that ended in between leaves the
  record, and the next locked start, an admission or a recovery, returns the
  plan checkout to the recorded commit before it does anything else there; a
  plan branch that holds anything but the one commit the host recognises as its
  own of that work refuses the start and changes nothing, and while the record
  stands nothing is committed in that checkout. A feedback round keeps a record
  of its own.
- A review round that leaves only minor findings still rejects, and its
  findings are fixed before any acceptance, but the correction it buys spends
  none of the task's retry budget, at most twice per attempt of the task; a
  finding with no severity blocks as major.
- When an architect stands by work the review rejected and the plan amendment
  architect leaves the approved record unchanged, the same work goes once to
  fresh gates and a fresh, independent review of the whole change; its
  reviewers are told the findings are disputed and shown that architect's
  report as a reading to check against the record, never as a verdict, and
  only their ACCEPT with zero findings accepts the work. The same work rejected
  again fails the task before another amendment architect is spent.
- Parse model replies only through the shared parsers: one complete JSON object,
  the final verdict wins, a malformed or competing final payload fails closed
  (never an earlier ACCEPT), and an off-schema verdict or findings shape is
  refused, never coerced; any normalization may only escalate: off-contract
  finding severities map only upward (`SEVERITY_SYNONYMS` in
  `packages/core/src/verdict.ts`), an unknown severity blocks as major, and
  findings force REJECT.
- A format-correction turn may only re-serialize the original payload, never add
  keys, flip REJECT to ACCEPT or excuse a failure: a review's ACCEPT it gives
  stands only after a first reply that itself gave ACCEPT and named no other
  verdict and no finding, and after any other first reply it is no verdict
  (`correctionDiscardsRejection`, `packages/core/src/verdictCorrection.ts`); a
  consultation's VIABLE it gives stands only after a first reply that itself
  gave VIABLE and named no other verdict, with no condition on findings
  (`correctionDiscardsBlocked`, `packages/core/src/consultVerdict.ts`).
- Hash-check evidence and checkout state between review sessions; never truncate
  logs/diffs, omit collateral edits, reuse partial acceptance or treat batch
  acceptance as whole-plan acceptance; synthesis must also be bounded.
- Collect every valid rejection across an unchanged review level before fixing,
  preserving original reports and all findings; invalid/incomplete delivery
  never establishes coverage (a review with any scope lacking a verdict leaves
  its range to be reviewed again and is never a complete review), only real
  rejections go to a fix, aggregated fix requests remain bounded/lossless, and
  no accepted old scope may substitute for fresh review of material an
  implementation edit changed.
- Review batches may run concurrently only within the configured worker cap and
  in disposable per-batch checkouts; serialize worktree registration/removal and
  force-remove/prune every isolated checkout in `finally` on success or failure,
  with deterministic result ordering and no shared diagnostic writes.
- The scopes of one task review round are judged at the same time, in the task's
  own checkout rather than disposable ones, so the host proofs of that checkout
  stay reusable: every reviewer holds the checkout read-only, the pinned
  snapshot is checked around each reviewer's turn and any change fails the
  review, the reviewers in flight never exceed the process-wide reviewer slots
  (`REVIEWER_SLOTS` in `packages/core/src/taskReviewRound.ts`), each verdict is
  recorded as it arrives, and the round's findings keep the scopes' order.
- Review diffs must combine all best common ancestors after recovery, never pick
  the smallest diff or hide collateral edits by filtering to touches; protected
  plan records are checked separately, and conflicting inherited source fails
  closed.

## Safety: roles, sessions and budgets

- A developer's `FAILED` report and a developer turn past its step limit
  (OpenCode) must first reach one bounded, read-only architect consultation,
  budgeted per task and by the developer retry budget it would spend: a viable
  verdict returns the task to a fresh developer under the architect's direction,
  and only a verdict of no developer path, a consultation that delivered no
  verdict, or a spent budget lets the failure proceed. Exhausted review delivery,
  failures the host itself detects and a conflict resolution's failure are never
  consulted. A failure that proceeds, and exhausted review delivery, must reach
  one bounded architect resolution attempt, never another developer, and that
  architect's own plan blocker must reach one bounded plan amendment escalation
  before the task fails. The consultation is read-only, judged by the checkout
  snapshot like every other read-only role, and its failure to deliver never
  changes where the failure would otherwise have gone.
- Architects cannot silently amend plans, substitute models, waive gates or
  approve their own work.
- Role and planning prompts stay generic and match the receiving role's tool
  authority: no commands for shell-less roles, no project-specific remarks.
- Enforce read-only roles up front, never with a bare `*` allow: read-only
  architects use `readOnlyArchitectRules()` (the architect allow followed by
  denies for every `READ_ONLY_ARCHITECT_DENIED_ACTIONS` entry) and task
  reviewers use `reviewerRules()` (`packages/core/src/factoryRoles.ts`); key
  every mutating tool in `MAKINA_PERMISSIONS`; a snapshot only detects
  violations, whose edits are restored and fail the step, never committed. Where
  the host cannot restore them it commits nothing in that checkout and refuses
  every later claim of it, in that run and in every later one, until it is clean
  at the commit the host recorded (`packages/core/src/taskCheckoutLeft.ts`).
- Every architect is denied the host actions that reach past its own session
  (`ACTIONS_PAST_THE_ROLE_SESSION` in `packages/core/src/verification.ts`: a
  native subagent, a session move, a scheduled prompt, a new worktree, a
  generated image, the terminal UI's terminal tools), and the OpenCode adapter
  refuses those tools and a worktree removal for every registered role; no role
  starts a session that is not a registered role.
- Preserve native terminal provider diagnostics and prompt alignment; do not
  retry permanent request failures as missing assistant text, leak raw response
  bodies, resubmit admitted work (including merely because waiting or extraction
  failed) or silently change role models/context limits.
- A provider failure or interrupt after a turn's own baseline is permanent for
  that conversation or a stop; a provider connection failure
  (`provider.transport`) is never resubmitted there but, like a lost session,
  restarts its stage in a fresh role session.
- Compaction recovery requires host-observed exclusive admission evidence and a
  fresh completed compaction, never a summary's claims or merely the latest
  reply; intervening admissions invalidate fallback and retries preserve their
  evidence.
- Developer/reviewer factory roles request only their host-bound check catalog
  through `makina_verify`, never raw shell: a developer's is every gate its task
  is accepted against (its packet checks and the configured task-scoped gates),
  a reviewer's its task checks; host-authorized architects may diagnose with
  shell/full checks but never bypass Git, plan-record, read-only, or acceptance
  boundaries. An `all` sweep runs only the gates that judge the role's work, in a
  reply bounded to fit one tool result; broader architect checks run by name.
- Gates are charged in two tiers, and a tier is decided by the gate's own
  scope: the task tier is a packet's own checks plus the configured
  task-scoped gates, and the plan tier is the configured gates that are not
  task-scoped plus the plan's own checks. A task is judged only by the task
  tier, in its own worktree; the plan tier judges the combined plan tree, on
  the plan branch, and must pass before the plan lands. One command declared
  twice is one gate, whatever it is named. Charging the plan tier to every
  task is forbidden: it makes a plan's gate cost grow with its task count
  instead of with the size of the repository. Every plan gate remains mandatory
  on the completed tree. Only repository gates explicitly marked
  `after_landing = true` also judge the unfinished plan branch, so a check
  needing a later task cannot trigger a premature fix or spend a correction.
  In the landing chain one sweep of those invariants serves every landing
  since the last sweep began, with the
  gates' approved fixes and the in-run correction, so a landing that breaks the
  combined tree is corrected before later tasks fork from it. A landing is
  swept only while one whole sweep takes no longer than
  `caps.plan_gate_seconds` (default 120, zero for never), measured on the run's
  checkpoint; a failure such a sweep leaves standing ends the run's landing
  sweeps and never fails the run, which the final plan gates judge.
- A task is accepted only after its task-tier gate sweep passes; a failure
  returns to the live implementation session within the checkpointed
  `gateCorrections` budget before the retry path. Every failure in that sweep
  is charged to the task: the task tier is the task's own contract, so a gate
  that was already red before the task is a plan-level fact the plan's
  repo-wide gates record at the plan tier, never a task finding. A timeout, a
  failed setup or a host-detected violation is never a gate's own verdict.
- The final plan gates run the plan tier alone: a task's own checks and the
  task-scoped gates passed in its sweep before it landed and never run again.
  In the final plan gates one command runs once: a check that repeats an
  earlier check's command, inputs, setup, fix and deadline is that check, and
  the log names every repeat. A gate whose own command failed there is run once
  more on the unchanged tree before the failure stands, unless its failed run
  took longer than `caps.gate_confirm_seconds` (default 60), in which case the
  first failure stands and says so; only a failure that repeats stands
  otherwise, and a gate that passed the second time is reported as not
  deterministic, never accepted silently. A timeout, a failed setup and a
  host-detected violation are never run again.
- A gate may declare one approved `fix` command, on a configured gate or an
  approved `checks` entry only. The host alone runs it, never a role, and only
  when the gate's own command failed in a sweep that judges work (a task's
  acceptance sweep or the final plan gates): never after a timeout, a failed
  setup or a host-detected violation, and at most once per gate per sweep. The
  sweep then starts again from its first gate, so every gate judges the tree the
  fix left. On the task tier the fix's edits are part of the snapshot the
  independent review judges; on the plan tier the host commits them on the plan
  branch before the sweep starts again. A fix that fails, moves HEAD, changes
  shared Git state or changes a plan record fails its gate closed, and on the
  plan tier the plan checkout is returned to the commit the sweep was judging.
  On the task tier a fix's change outside the task's touches is undone and
  refused, and a refused fix is a blocker for an architect, never a correction
  or retry charged to a developer.
- A factory role writes only inside its own checkout: on OpenCode its file tools
  (`edit`, `write` and `patch`) refuse a path elsewhere in the
  repository, and its shell runs in the
  platform's sandbox (bubblewrap on Linux, Seatbelt on macOS) with the
  repository read-only except that checkout and its own Git directory; where no
  sandbox is available, a shell command that changed the repository's main
  working tree fails instead. On Claude Code the same sandbox is required: a
  role does not start, and its shell never runs, unless that sandbox is created,
  and the role's file tools refuse a path elsewhere in the repository. On Claude Code a role is a background subagent of the invoking
  session. Its registered type names its tools explicitly and carries its
  PreToolUse command hook, so enforcement holds with no mod loaded; that hook
  refuses on every failure, on a missing binding, and once its role's stop marker
  exists or its engine is gone.
- Every factory role (planning roles, developers, reviewers and architects)
  reaches only its own checkout and the trees its spawn names readable: its rules end
  with a blanket `external_directory` deny, both hosts refuse every file-tool
  path outside the checkout, and its shell runs in the platform's sandbox. On
  OpenCode, where no sandbox is available, a role's shell keeps the plain write
  confinement and never loses the shell. On Claude Code, the sandbox is required
  for every factory role without exception: a role does not start unless the
  real sandbox program (bubblewrap on Linux, `/usr/bin/sandbox-exec` on macOS)
  creates its sandbox, probed by the host before the role
  is spawned, and its shell never runs without one. In that sandbox nothing is
  writable (on Linux the root is bound read-only, `--ro-bind / /`; on macOS
  every write is denied first) but
  the declared writable trees: the checkout, its Git directories,
  its build directory, the writable trees of the plan's declared toolchains and,
  when Git there signs, the signing home. Toolchain bin directories and the Bun
  install cache stay read-only even inside a writable tree. The sandbox masks the
  home directory, every per-user and scratch root, the repository's main working
  tree, other processes and every protected asset (the shared role state root with every
  role binding, credential and rules file, the state home, the engine server's
  directory with its socket and credential, and the plugin's code root),
  and it never binds a tree of OpenCode, Makina or Claude Code itself. Both
  mechanisms build that one view from one scope
  (`packages/core/src/roleConfinementScope.ts`). Seatbelt refuses a masked path
  where bubblewrap shows it empty, also keeps the shell from the keychain, the
  pasteboard and every terminal device, lets the preferences daemon read or
  write a preference domain for the shell only where the view itself reads or
  writes the domain's file, and has no process namespace: the shell
  can neither list, inspect nor signal a process outside its sandbox. A path
  Seatbelt cannot name in a profile refuses the command; it never runs
  unsandboxed. Both mechanisms hold in place every directory inside a writable
  tree that lies above a masked or read-only path, so a role can never move it
  away and build its own tree at the protected path: bubblewrap binds each onto
  itself, after the last writable bind that holds it, and a Seatbelt profile,
  whose rules name paths and not files, denies its rename and removal, and that
  of each writable tree's own directory. A kind of rule
  added to a profile is added to the probe's view too
  (`packages/core/src/roleSandboxSeatbelt.ts`), so the probe fails wherever a
  role's shell would. A sandbox test that the two mechanisms answer
  differently states both answers with `bySandbox`
  (`packages/core/test/sandboxMechanism.ts`); it is not skipped on one system
  unless the other mechanism has no such case. The start
  check refuses any writable name for protected state: a role does not start
  while a writable tree holds the filesystem root, the home directory or
  protected state, while an entry of a writable tree shares an inode with a
  protected file under another name, or while a file of role state has a name
  the check cannot see. A planning checkout under the state home is a host
  checkout, not role state: its files stay masked and refuse any writable second
  name, but a name the check cannot see (a dependency install's link to a
  package cache) does not refuse the start. A repair's roles keep the
  toolchains its target plans declare. The static screen of Bash commands is an early, plain
  refusal only and never a boundary; no protection depends on it.
- No role creates, changes, removes or renames host configuration: a path of
  its checkout from which OpenCode or Claude Code loads settings, programs or
  code (the names of `HOST_CONFIGURATION_NAMES` in
  `packages/core/src/hostConfigurationPaths.ts`, a file by its name and a
  directory with everything under it, at any depth, case folded). The one list
  is read by every hold: a plan whose pending task names such a path is refused
  at validation, admission and amendment; both hosts' file tools refuse it; a
  role's sandbox refuses it, on macOS at any depth whether or not the path
  exists, on Linux at the checkout's root, where each of the names that exists
  is bound read-only and, in a checkout the host made, empty entries of
  `.opencode`, `.claude` and `.agents` (and, on OpenCode, of `opencode.json` and
  `opencode.jsonc` while a command runs) keep those names, as spelled, from
  being made (`packages/core/src/hostConfigurationHold.ts`); and the host takes
  in no
  change of it: not at a task's gates, not when a task lands, not in a
  correction, not on the plan branch before it is judged, landed or delivered,
  not in a repair's commits (`packages/core/src/hostConfigurationChanges.ts`).
- These hold what they name and no more: on Linux a role's shell can create a
  `.mcp.json` or a `.worktreeinclude` that does not exist at its checkout's
  root, and can create, change, remove or rename any of the names below the
  root, whether or not it exists, which the host's judgement then refuses to
  take in; on Linux a name at the root spelled in another case (`.OpenCode`,
  `OPENCODE.JSON`) is not held by the sandbox on a file system that tells the
  two apart, and the host's judgement, which folds case, refuses to take it in;
  in a person's own working tree on Linux the host makes no entry, so a name
  that does not exist there is held by the file tools alone; on macOS a role's
  shell can rename or move a plain directory that holds host configuration below
  it, never onto one of the names, and the host's judgement refuses to take that
  in; where OpenCode has no sandbox the file tools and that judgement alone
  hold it; under Claude Code on Linux no entry is made for `opencode.json` and
  `opencode.jsonc`, so a role's shell can create them at its checkout's root
  where the screen of its command does not read the name (the screen refuses a
  name only in a command it sees write one: by redirection or by a program it
  knows writes), which the host's judgement then refuses to take in; and a file
  Git ignores is never judged.
- A new plan declares `toolchains` in `PLAN.md`; authoring and approval refuse
  a name that resolves to no program on the login `PATH` and a check whose
  program is installed under the home but undeclared, and an amendment that
  adds a toolchain is held to the same check for what it adds, so a missing
  tool is recovered by amendment rather than deadlocking the run; a task
  amendment that only adds toolchains is refunded, up to three times, so it
  never spends one of the task's contract amendments.
- A factory role's model request may clear only its oldest tool outputs and the
  text of its oldest plain-text reasoning, never the most recent ones, a prompt,
  a reply's text or tool calls, signed or encrypted reasoning, or the stored
  transcript, and a part once cleared stays cleared for the turn so the request
  prefix only changes when a new clearing pass runs.
- Role models are explicitly pinned to the corresponding override or invoking
  chat's selected model, including its variant (OpenCode) or effort (Claude
  Code); never silently use a catalog default.
- Bind role sessions to the correct checkout before prompting; preserve bounded
  host requests, idempotent admission, cancellation, cleanup, and transcripts.
- Retry, merge and amendment budgets are validated checkpoint
  fields that survive intermediate successes and resumes.
- Charge a retry only once the attempt is judged, never for a requested stop.
- A role session lost other than to a stop, or whose turn lost its provider
  connection, spends no retry or merge budget, only the bounded
  `MAX_ROLE_SESSION_RECOVERIES` budget
  (`packages/core/src/factoryRoleSessions.ts`).
- A fresh invocation resets only the no-progress (`stalled`), session-recovery
  and review-recovery counters; cumulative rounds keep counting toward the
  ceiling.
- Exhausted development transfers actual ownership to the architect rather than
  starting an unbounded retry loop, and that ownership survives a retry of the
  failed task, which refreshes only the budgets.
- The host judges a turn by what it left in the checkout, never by its words. An
  architect's review rejection goes to the same live session, with authority to
  edit, not to a report-only turn and a fresh architect. Work review rejected
  under the same approved contract reaches no gate, review or architect again; a
  developer's escalates, an architect's fails the task, and so does an architect
  whose `FAILED` report or repeated gate failure left the checkout unchanged. A
  plan blocker is exempt, because an amendment changes the contract, and a turn
  with no judged outcome keeps its retry.
- A branch carrying a commit that changed the plan's authorization record without
  reaching the plan branch claims a contract no approved revision holds: before
  any role runs, the host transfers the task to an architect, and that architect
  and the independent reviewer are told which commits and files to distrust.
- A developer does what its packet states and stops to escalate on anything it
  cannot do; a failure outside its touches is never its to fix, and its
  `COMPLETE` is what reaches the host's judgement of that failure.

## Safety: runs, stops and resume

- An implementation run is host-owned background work: the tool returns after
  admission, a tool-call or session interruption must not abort the run or
  discard landed work, the verified final report is delivered through the
  invoking conversation when it settles, and only the plan's stop marker
  (written by the dashboard, interactive `/makina-stop`, `/makina-stop-plan`,
  or the watch for the run it started when a person stops the watch)
  or a plugin unload aborts active role work. Auto mode and the watch are
  host-owned background work too: each registers a control the kill switch
  can stop (`packages/core/src/modeControl.ts`), and each starts a run only
  through the entry `/makina-implement <plan>` uses.
- The dashboard and interactive `/makina-stop` kill switch confirm the relevant
  named running sessions (current family plus live run families, read after the
  dialog), write their stop markers (a run is live while its run lock, its
  automatic repair's self-repair lock or the repair lock of a repair a person
  started on it is) (`/makina-stop` also writes the stop markers
  of every plan approval running in the background, `requestApprovalStop`, of
  every live operation a person can stop whose plans no run marker covers,
  `stopOperation` (`packages/core/src/operationStop.ts`), and of the watch and
  every auto mode of the repository, `requestModeStop`), then interrupt every
  session immediately through the host cancellation API. A
  stopped mode starts nothing more and ends as stopped, never as failed.
- On any stop marker the host aborts the run signal before awaiting any
  interrupt, interrupts every tracked session immediately through the host
  cancellation API, cancels gates and aborts prompts. A mode's stop marker is
  told apart from a plugin unload by its parent signal (`personStop`): on a
  person's stop the watch cuts its wait short, aborts its reading of an item,
  writes the stop marker of the run it started with the source `watch` unless
  that run already has one, waits for that run to settle and removes its
  record; an unload writes no run marker and keeps the record, so the next
  load resumes the watch in its conversation.
- `/makina-stop-plan` targets only one run, the automatic repair of its
  failure, or a repair a person started on it, which holds a repair lock on each
  published plan it repairs and watches their stop markers, and which consumes
  the marker it was stopped through when it ends (`packages/core/src/repairStopHold.ts`).
  A repair a person started that holds no run, of a planning batch or one that
  names no plan, and any repair still being admitted, is stopped by its own name,
  its planning branch, its `planning:<branch>/<plan>` reference or a plan of its
  batch through its operation's stop control (`requestNamedStop`), which the
  view's stop button, `/makina-stop-plan` and the dashboard all reach. It also
  stops a planning, by the same names, and a plan approval under way, by its
  planning branch or `legacy/<draft>` (`requestApprovalStop`). It never
  stops the watch, and it stops auto mode only by the name of auto mode's own
  block, which its stop button uses: the mode then starts no further plan, and
  a run it has under way keeps its own stop. `/makina-watch stop` stops
  only the watch and the run it started.
- A person's stop of a planning aborts its roles, keeps what was committed and
  refuses every further step of it until a new `/makina-plan`. A planning is on
  the Now view from the moment it is accepted, through the chat's own turns,
  until its batch is ready; while it waits for its chat or a person it says so
  and never claims work runs.
- Long work outside a run puts itself on the Now view as an operation
  (`startOperation`, `packages/core/src/operation.ts`) from the moment it is
  accepted until it settles, registering a stop control when a person can stop
  it. A person's stop leaves no outcome; a failure, a rejection, an unanswered
  question or an interruption stays on the view, with what to do next, until the
  same work starts again, its plans or batch move on, or a person dismisses it
  (`dismissOperation`, reached by `/makina-stop-plan <ref>`). A manual approval
  that is refused keeps its cause the same way.
- A held run lock is not evidence of tasks under way, so every holder says
  what it holds it for: an admission reads as starting, an automatic repair as
  repairing, a run names its setup before the first task and each step after
  its last one, and any other holder, as a settlement of a delivered request or
  a recovery, is on the view as an operation that offers no stop
  (`showingStep`, `packages/core/src/runHold.ts`). A view offers only an action
  that acts.
- What a host does by itself is on the view before its first wait, with a stop
  that ends it: a resume the startup pass is about to make (a stopped one clears
  its marker, and holds a failed run back with its stop marker), auto mode (a
  stopped one starts no further plan) and the reading of an item before its
  watch begins. A refused start, a look that could not read a request and a
  resume makina gives up on stay on the view with their cause
  (`keepStartRefusal`, `packages/core/src/startRefusal.ts`).
- A planning batch has one holder at a time (`holdPlanningBatch`,
  `packages/core/src/planningHold.ts`): a repair from its admission to its end,
  an approval while it proves and lands. The other is refused and changes
  nothing, and marking a repaired batch reviewed keeps its approval mark.
- A mode never loops on a plan: auto mode and the watch attempt a plan once,
  a run the watch started from a look at a request counts as that attempt
  and is not started again while the delivery record is as that run left it
  (the watch then asks for the look alone),
  and a step of the watch that fails is a notice and a wait of the poll
  interval, never an immediate retry. A start that another plan in flight
  would refuse is a wait too and never spends the plan's attempt. A mode never
  resumes or delivers again a plan whose delivery record says its request was
  closed without a merge: it names the plan once and leaves it for a person
  (`plansLeftForPerson`, `packages/core/src/modeRuns.ts`). One watch
  runs per repository (`startWatchControl`), and the watch and auto mode
  refuse to start while the other runs.
- A run that settles failed is not final: while holding the plan's self-repair
  lock, the host repairs it through the repair workflow (fresh repair architect,
  independent review, host continuation proof) and admits it again, retrying an
  unclosed repair or refused resume with its attempt history and a doubling,
  capped delay until the run settles any other way or three repairs are spent
  without the run failing with fewer unfinished tasks than any failure before
  them, so a task a repair added and the run landed never refills the budget,
  or on a blocker no earlier failure of the run showed, which refills it at
  most six times, so a gate that checks in layers reaches each next layer
  while the same blocker returning still spends it. A failed task's blocker is
  the task with the tree and approved contract it failed on, never the wording
  of its failure, which quotes role reports that differ on every run: a repair
  that changes neither leaves the same blocker. Any other blocker is its text
  with counts, line numbers and object ids masked. The repair's blocker quotes the failing checks' own bounded
  output the run recorded, never only a gate's name
  (a repair lost to a role delivery
  failure that waiting can end spends nothing; one the provider rejects
  permanently, such as an exhausted credit balance, one whose reply the
  provider cut at its token limit and one its content filter blocked are
  judged and spend one). The host then
  writes the run's stop marker and reports the blocker: the run waits for a
  person. A run whose thrown failure
  is a role turn's delivery failure (a turn deadline, compaction or provider
  failure, never a judged outcome or a stop) is first admitted again directly
  under that lock, without a repair; the same failure right after such a resume
  is repaired. Only its stop marker, the spent budget, a
  plugin unload (whose resume marker makes the next instance continue the
  repair) or a fatal host fault (`EIO`, `ENOSPC`, `EDQUOT`, `EROFS`, `ENOMEM`)
  ends that loop, and a manual start is refused while the lock is held. A
  plugin load adopts a failed run that no live run or repair holds and no stop
  marker declines, so a failure no instance supervised is repaired too; a
  supervisor that finds the self-repair lock held yields without reporting.
- Before an automatic repair starts, and before a repair a person starts, the
  host settles what the failed run left in its checkouts, as a start does
  (`repairHold`, `refuseUnsettledCheckouts` in
  `packages/core/src/leftCheckouts.ts`), and no role runs first. When only a
  person can clear what is left (a plan branch that holds more than the
  recorded work, a plan checkout the host could not return, a task checkout the
  host left as it found it that is not proven returned), no repair is started:
  the report names the refusal and the commands that return the checkout, and
  the run waits for the person.
- A run whose plan was delivered as a request rests in the phase `review`: it
  is settled, not stopped and not failed. No stop or failure path rewrites a
  checkpoint in `review` or `landed` (`keepsSettledPhase`), a plugin load never
  resumes one, and a repair or recovery refuses it. Looking at its request
  (`followDelivery`) takes the run lock only for a settlement that changes the
  run, re-reads the checkpoint under it, and honors a stop before it changes
  anything.
- A run in review keeps no checkout. Once the checkpoint is saved in review,
  `releaseDeliveredCheckout` (`packages/core/src/deliveryCheckout.ts`) removes
  the plan checkout and its build output, and only when that loses nothing:
  the run rests in review with no round recorded, and the checkout is on the
  plan branch, at the delivered head, with no uncommitted change. Otherwise it
  is kept and the log says why. The plan branch is never deleted there, a
  removal that fails is logged and never changes an outcome, and a stopped run
  keeps its checkout. After a feedback round the same removal runs
  (`releaseCheckoutInReview`), under the run lock, for the plan's own checkout
  and branch only.
- Nothing waits inside makina for a request: a run in review holds no role
  session and no process, and every later step (a look, a feedback round, a
  second delivery, a landing) starts from the plan branch and the delivery
  record, with a fresh checkout and fresh role sessions.
- A fault of a delivery step (the remote, the forge, the token) settles as a
  stop with its cause (`DeliveryFaultError`,
  `packages/core/src/deliveryFaults.ts`), never as a failure, so no automatic
  repair starts for a network, a permission or a reviewer. Running the plan
  again repeats the delivery without redoing a task or recording completion a
  second time. A fault while looking at a request is a refusal that leaves the
  run in review.
- A feedback round never settles as a failure: no accepted answer, refused
  gates, a refused push, a comment that cannot be posted and any other error
  are stops with their cause. A stop before the round's gates passed discards
  it uncounted, returns the plan checkout to the delivered head and rests the
  run in review; a stop after them keeps the gated answer for a resume.
- A stop during intake is rethrown and leaves the item in `planning`, never
  blocked; a planning start the planner refused gives its attempt back.
- Never defer a stop to a scheduler boundary.
- When a stop or abort route is added, update the stop-marker writers and
  kill-switch surfaces in the bullets beginning "An implementation run is
  host-owned background work", "The dashboard and interactive `/makina-stop`
  kill switch", "On any stop marker" and "`/makina-stop-plan` targets only one
  run" in the same commit.
- Track every spawned role session (consultations and replacements included) via
  `spawnTrackedSession` until its finish is confirmed, recheck `runStopRequested`
  before a replacement, and pass the active signal to every host lookup. Every
  spawn of a planning, run or repair role carries, as `SpawnOptions.signal`, the
  signal its turn is bound to, and a spawn whose signal is aborted before the
  host is asked for the session creates none and tracks none
  (`createRoleSession`, `packages/core/src/roleSpawn.ts`); an abort that lands
  while the host's own create call is under way still yields a session, which
  is tracked, cancelled at its turn and finished as before.
- On Claude Code the host stops a role through the host's task stop and confirms
  the stopped status before judging its checkout.
- A load adopts no run until every role agent of this session without a live role
  is stopped and confirmed.
- Classify a stop, unload or interrupt (marker or signal;
  `SessionInterruptedError` survives a failed interrupt confirmation) before
  failure handling: it never fails a task, spends a budget, escalates or rewrites
  a landed run, while `concurrentFailure` still reports a coinciding real
  failure.
- Stop, dashboard and footer paths work per target and fail closed: an
  unreadable lock, checkpoint, registry or state directory is a visible
  possibly-live error that never aborts other targets; multi-target commands
  report each target's settled result.
- Lock liveness comes only from `runLockIsLive`; an indeterminate lock is
  unknown, so callers defer and keep the resume marker. A lock is taken, and
  removed on a judgement that its process is gone, only while the process holds
  the guard directory beside it (`packages/core/src/lockGuard.ts`): a guard has
  an owner file, a guard whose owner no longer exists is taken over, and a guard
  that stays held, or a lock that names no owner under its guard, leaves the
  lock unjudged, which is indeterminate and never absent. A watch whose lock is
  unjudged is never reported as running or as absent: no watch is started or
  resumed over it, and its cause is named (`unverifiedWatchText`,
  `packages/core/src/modeControl.ts`).
- A start that has acquired the run lock records a checkpoint still in an active
  phase (`running`, `stopping`, `integrating`) as stopped with the
  abandoned-run cause before admission, since its owner's host process ended
  without settling it; nothing else in the checkpoint changes, and a start that
  cannot acquire the lock never rewrites it.
- Unload aborts and drains only this instance's runs, sessions and hooks, keeps
  the raw-shell restriction until they drain, and decides auto-resume only after
  the predecessor saves its checkpoint, so a stop during the drain wins. On Claude
  Code a `/reload-plugins` cannot reach a role agent, so the unload writes each
  role's stop marker, which refuses all its tools, and the next load stops and
  confirms the agent before adopting any run; a command that was already running
  ends at that stop or at its host time bound, inside its sandbox.
- A stopped or failed run must name its actual cause and the last action in the
  report and checkpoint; never report only that the run stopped.
- Local `.makina/factory.toml` settings are ignored by Git by default: a run adds
  the ignore rules and untracks a previously committed copy without changing its
  content, but only before a fresh run's branch exists or after landing, never on
  a resume where it would move the saved base.
- Interrupted integration edits may resume only in an owned failed/stopped run
  whose runnable tasks all have verified landings; pin the dirty overlay during
  read-only admission, preserve staging and working versions under the host
  lock, and rerun the final plan gates on the restored tree before landing.
- Polls recompute only on mtime/OID change; admission runs cheap lock, landed
  and model checks before witness preflight.

## Safety: proofs and caching

- One Cargo target directory never serves two checkouts: Cargo judges a unit by
  its path inside the workspace and file times, so a second checkout reuses the
  first one's binaries, which read the first one's files. A role that can leave
  its checkout gets a `cargo` that picks a target per checkout.

- Keep resumed proof baselines distinct: pending-task witnesses use verified
  accepted prerequisites, integration feasibility uses the published approval
  baseline, and the final plan gates judge the actual saved implementation.
- Cache only successful, unchanged proofs with a complete input closure: the
  declared inputs, or else the checkout's complete content (HEAD plus every
  staged, unstaged and untracked byte), keyed on the gate, directory, host
  environment and strictness, never task `touches`; successful proofs persist in
  the state home across reloads and are shared by roles and host sweeps of the
  same checkout; never reuse failures, cancellations, results whose inputs
  changed during execution, or results from another checkout.

- A readiness proof (the preflight and the execution witnesses) runs in fresh
  checkouts of pinned commits, so it is a function of those commits, the plan as
  admitted, the settings and the host environment, never of a working checkout.
  A later admission in the same host process reuses the plan's latest passed
  proof only when every one of those inputs is identical, and still runs every
  cheap check and the baseline-unchanged check; a failed or interrupted proof is
  never remembered and nothing is persisted. The gate proof cache's rule against
  reusing another checkout's result is unchanged.

## Commits

- Use focused commits with Conventional Commit subjects, such as
  `fix(factory): refuse invalid task transitions` or
  `test(plan): cover dependency validation`.
- For direct maintenance, commit each meaningful unit on the active branch with
  only its files.
- Preserve unrelated changes and never rewrite unrelated user work; stage only
  your own work, never the whole checkout indiscriminately.
- Factory role workers instead leave committing to the host under their enforced
  role contract.
