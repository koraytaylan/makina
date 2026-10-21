# Agent guide

## Start here

- Follow inherited workspace instructions first; this file does not replace them.
- Read `CONTRIBUTING.md` for coding, Biome, comment, change-discipline and test
  conventions and `README.md` for command behavior, installation, and the plan
  authoring contract; use the implementation and tests to resolve stale or
  contradictory documentation.
- Inspect `git status --short` before editing; preserve unrelated changes and stage
  only your work, never the whole checkout indiscriminately.
- Use this map to read the relevant modules and matching tests instead of scanning
  dependencies, runtime state, or the whole repository.

## Project and entrypoints

This is a Bun-hosted, strict TypeScript ESM plugin for OpenCode V2, not the
OpenCode server itself; there is no separate build script.

- `src/index.ts` exports the server plugin; `src/plugin.ts` owns plugin lifetime
  (see the table below).
- `src/tui.ts` exports the separate CLI/TUI plugin; OpenTUI and Solid render its
  pages and footer, not React or browser DOM components.
- `package.json` exports the TypeScript entrypoints directly; `tsconfig.json`,
  `bunfig.toml`, and `biome.json` define the supported toolchain.

## Where to change behavior

| Concern | Start with |
| --- | --- |
| Entrypoints, plugin lifetime, command/tool/hook registration, admission, auto-resume, approval orchestration and unload teardown | `src/index.ts` (server entry), `src/plugin.ts`, `src/tui.ts` (TUI entry), `src/permissions.ts` (single source of tool permission names) |
| Main-chat planning, discovery, nested authors, the shared active-worker cap and planning review | `src/planning.ts`, `src/planningPrompts.ts`, `src/planningPool.ts`, `src/planningTypes.ts` |
| Planning branches, plan approval landing and its kill switch | `src/author.ts` (plan/approve command entry), `src/planningBranch.ts` (branch records, exact squash landing), `src/approvalControl.ts` (approval locks and stop); `src/drafts.ts` retains only legacy external drafts |
| Per-user state home, repository identity keys and canonical plan numbering | `src/stateHome.ts`, `src/planNumbers.ts` |
| Plan parsing, authoring vs structural validation, frontmatter, DAG, touches and path resolution | `src/plan.ts`, `src/planChecks.ts`, `src/planPaths.ts` (where plan records live), `src/resolvePlanDir.ts`, `src/taskGraph.ts`, `src/touchClaims.ts`, `src/patterns.ts`, `src/types.ts`; `src/planGuide.ts` is the authoring guide `/makina-init` installs |
| Execution contracts, fresh-checkout witnesses, readiness/admission and original-blocker replay | `src/executionContract.ts`, `src/executionBaseline.ts`, `src/lifecycle.ts`, `src/feasibility.ts` |
| Factory run entry, shared run context, stop/failure persistence, final integration and landing reports | `src/factory.ts`, `src/factoryContext.ts`, `src/factoryFinalize.ts` |
| Task scheduling, develop/gate/review/land retries, merge budget and conflict resolution | `src/taskPool.ts`, `src/taskRun.ts`, `src/taskOrchestrator.ts` (task-scoped coordinator, also driven by repair) |
| Integration review rounds, convergence budget, bounded batch review, fixes and owner-authorized amendments | `src/factoryIntegration.ts`, `src/integrationRound.ts`, `src/integrationReview.ts`, `src/integrationFix.ts`, `src/planAmendment.ts`, `src/factoryReporters.ts` |
| Native session adapter, role lifecycle, model pinning, prompt delivery and structured-reply extraction | `src/sessions.ts`, `src/pluginSessions.ts`, `src/structuredReply.ts`, `src/jsonSpans.ts` |
| Role packets and instruction discovery | `src/prompts.ts` |
| Worker reports and independent review verdicts | `src/developerReport.ts`, `src/verdict.ts` |
| Gate execution, role authority, proof caching and build/scratch directories | `src/gates.ts`, `src/verification.ts`, `src/runShell.ts`, `src/execution.ts` |
| Git operations, disposable worktrees, review diff provenance, checkout fingerprints, checkpoints, locks and stop markers | `src/git.ts`, `src/reviewDiff.ts`, `src/checkoutSnapshot.ts` (read-only and shared-Git-state guards), `src/checkpoint.ts` |
| Immediate stop control, background runs and auto-resume markers | `src/runControl.ts`, `src/backgroundRun.ts`, `src/tuiStop.ts`, `src/plugin.ts`; approval stops in `src/approvalControl.ts` |
| Approved plan integrity and completion roll-up | `src/planRecord.ts`, `src/status.ts` |
| In-run record repair and stopped-run baseline/edit recovery | `src/repair.ts`, `src/recover.ts`, `src/integrationEdits.ts` |
| Model-led repair workflow | `src/repairAgent.ts`, `src/repairDriver.ts` |
| Repository initialization (`/makina-init` scaffold, commit and session move) | `src/init.ts`, `src/initSession.ts` |
| Factory settings and narrowly scoped config edits | `src/config.ts`, `src/configEdit.ts`, `src/configModelEdit.ts` |
| Dashboard data, layout and TUI commands | `src/dashboard.ts`, `src/dashboardLayout.ts`, `src/dashboardTree.ts`, `src/dashboardWaves.ts`, `src/dashboardTaskStatus.ts`, `src/tuiDashboard.tsx`, `src/tuiCommand.ts`, `src/tuiModel.ts` (role model pickers) |
| Run activity and progress footer | `src/progress.ts`, `src/factoryProgress.ts`, `src/factoryProgressView.tsx`, `src/tuiProgress.ts` |

Most modules have a `test/<module>.test.ts`; others are covered through other
suites, so search `test/` for importers before assuming none exist. Update this
table when a `src` module is added, split or renamed, and the kill-switch list in
the Host contracts bullet beginning "An implementation run is host-owned background
work" when a stop or abort route is added, in the same commit.

## Shared helpers

Search these before writing any helper and import them; never add a module-local
copy, and extend a helper in place when it lacks a case. When parallel workers
split a change by file, one change owns any new shared helper and the rest import it.

| Need | Use |
| --- | --- |
| Any Git process | `src/git.ts` only: `git`/`gitOk`, typed wrappers (`revParse`, `resolveRevision`, `branchHead`, `isAncestor`, `showIfPresent`, `statusClean`, `commitAll`, `shortOid`, `repositoryRoot`), NUL-delimited `diffNameOnly`/`mergeTree`/`changedPathListing`, `withoutGitOverrides`, `WITHOUT_HOOKS` |
| Worktrees and fresh checkouts | `serializedWorktree`, `withDisposableWorktree`, `withDisposableScratchCheckout`, `parseWorktreeListing`, `acquireAll` (`src/git.ts`); `isolatedCheckout`/`logCheckoutCleanup` (`src/lifecycle.ts`) |
| Any other subprocess, scratch or build directory | `runShell`/`isGateTimeout` (`src/runShell.ts`; add no other spawn site); `executionEnvironment`/`removeBuildDirectory` (`src/execution.ts`; never `os.tmpdir()`) |
| Absent paths and host-state writes | `src/fsPath.ts`: `unlessMissing` (ENOENT only, host state), `unlessAbsent`/`lstatIfPresent`/`pathPresent`/`isAbsentPathError` (ENOENT or ENOTDIR); `writeFileAtomic` with `PRIVATE_FILE_MODE`/`PRIVATE_DIRECTORY_MODE` for every state, marker, lock, record and `factory.toml` write |
| Ordered, bounded or serialized async work | `src/sequential.ts`: `forEachSequentially`, `mapSequentially`, `foldSequentially`, `findSequentially`, `repeatSequentially`, `mapBounded`, `createSerializer`, `createKeyedSerializer`; pools via `createTaskPool`/`PlanningPool` |
| Teardown and multi-failure reporting | `disposeInOrder`, `failAfterCleanup`, `settleAll` (`src/dispose.ts`); `runCleanupSteps` (`src/git.ts`) |
| Checkout identity and fingerprints | `src/checkoutSnapshot.ts`: `checkoutState`, `sameCheckout`, `restoreCheckout`, `frameRecord`, `sharedGitState`, `SNAPSHOT_DIFF` |
| Run paths, branch names, stop markers, locks, checkpoints | `src/checkpoint.ts`: `factoryDir`, `slugDir`, `planBranchName`, `taskBranchName`, `PLAN_BRANCH_PREFIX`, `PLANNING_BRANCH_PREFIX`, `TASK_BRANCH_PREFIX`, `integrationWorktreePath`, `taskWorktreePath`, `integrationCheckout`, `taskCheckout`, `stopRequestPath`, `reviewEvidenceDir`, `requestStop`, `stopRequested`, `isStopRequestReason`, `acquireLock`, `parseLockOwner`, `runLockIsLive`, `loadCheckpoint`, `saveCheckpoint`; never spell a run path or branch prefix |
| Plan paths, numbers, containment and regexes | `src/planPaths.ts` (`inPathTree`, `relativeInside`, `canonicalCheckoutChild`), `src/planNumbers.ts`, `src/patterns.ts`; never spell `docs/plans`, record names or number widths |
| Frontmatter, plan records, touches and reachability | `readFrontmatter`, `withFrontmatter`, `withFrontmatterBlock`, `frontmatterKeyPattern` (`src/plan.ts`); `restorePlanRecord`, `planRecordIntegrityIssues` (`src/planRecord.ts`); `planRecordsDirty`, `protectedPlanRecordsDirty` (`src/integrationEdits.ts`); `src/touchClaims.ts`; `dependencyAncestors` (`src/taskGraph.ts`) |
| Model replies and JSON shapes | `structuredReply`/`jsonFences` (`src/structuredReply.ts`), `jsonSpans`/`parseJsonSpan` (`src/jsonSpans.ts`), `parseVerdictRecord` (`src/verdict.ts`), `parseDeveloperReport` (`src/developerReport.ts`); guards in `src/record.ts` (`isPlainRecord`, ...) |
| Error text and refusals | `errorMessage`, `errorCode`, `asRefusal`, `isRefusal`, `refusalReason` (`src/errorMessage.ts`); never concatenate or slice `refused: ` |
| Bounded text, ordering, hashing, no-ops | `excerpt`, `codePointPrefix`, `MAX_ROLE_SUMMARY_CHARACTERS` (`src/excerpt.ts`) and `isUtf8Continuation` (`src/utf8.ts`), never a raw `slice()` cut; `compareCodeUnits` (`src/compare.ts`), never `localeCompare`; `sha256Hex` (`src/sha256.ts`); `noop`, `ignoreRejection` (`src/noop.ts`) |
| Process-wide state, state home, permissions | `reloadSafeRegistry` (`src/hostRegistry.ts`; never a module singleton); `makinaStateHome`, `repoKey`, `repositoryIdentity` (`src/stateHome.ts`); `MAKINA_PERMISSIONS` (`src/permissions.ts`; never a `makina_*` literal) |
| Host requests and role sessions | `boundedHostRequest`, `HOST_REQUEST_TIMEOUT_MS`, `MAX_PROMPT_BACKOFF_MS`, `sessionCheckoutRoot` (`src/sessions.ts`); `spawnTrackedSession`, `finishTrackedSession`, `finishAfterTurn`, `runStopRequested`, `concurrentFailure` (`src/factoryContext.ts`); `readOnlyArchitectRules` (`src/verification.ts`) |
| TUI surfaces | `requireRepositoryRoot`, `makinaCommand`, `READABLE_TOAST_DURATION_MS` (`src/tuiCommand.ts`); `checkoutRoot`, `observeRunState`, `readPlanTasks`, `taskCompletionCounts`, `RUN_STATE_LABELS` (`src/dashboard.ts`); `displayWidth` (`src/dashboardWaves.ts`); geometry from `src/dashboardLayout.ts`; `writeFactoryConfigText` (`src/config.ts`) with the narrow config editors |

## Safety invariants

### Planning and repair conduct

- Do not publish an implementation contract with unresolved contradictory constraints,
  assumed APIs, unavailable proof authority, or unexplained resource bounds; establish
  feasibility against actual sources before approval, with explicit units/scopes and
  executable baseline witnesses covering every runnable task.
- Repair must repair the plan's ability to be implemented, not merely make its records
  internally consistent: audit all pending tasks, including unstarted tasks, resolve
  the actual failed acceptance condition, and independently rerun baseline witnesses;
  no known implementation blocker may be deferred behind a successful repair report.
- Correct an erroneous derived acceptance requirement only in a stopped-run repair
  authorized by the user, preserving the objective and safety constraints and recording
  the original contradiction, source-backed correction and executable evidence;
  material scope or user-visible behavior changes still require explicit approval.
- Readiness is an evidence-backed decision, never a claim that arbitrary future code
  or environments are infallible; fail closed when required evidence is absent or red.
- Baseline compatibility alone cannot establish readiness: audit every pending task's
  role, prerequisites, setup, proof, review and joint acceptance route; planning and
  repair require execution witnesses for every pending task plus integration, using
  approved fixtures and actual preparation in fresh checkouts, and repair must replay
  saved structural blockers against the preserved implementation's real gates.
- Assign architect-owned implementation directly for bootstrap/install/native work
  that requires shell authority; do not spend developer retries to acquire privileges.
  Approved setup commands prepare ignored dependency/build output for each checkout
  but cannot change project files or Git state; initial lockfile creation is architect
  implementation, not read-only preparation or a manual prerequisite for the user.
- Audit packet steps against explicit execution operations: frozen/large/binary
  exact copies require architect authority and demonstrated actions, never host
  fixture seeding presented as proof a developer can copy; exercise real packet
  gates and frozen policy/AST constraints, not generic environment probes or stubs.
- Keep structural loading/recovery separate from execution readiness so older
  contracts remain repairable; scope saved-run proofs to pending tasks only after
  verifying owned integration history, landing OIDs and matching completion records,
  using a pinned integration baseline without publishing premature base completion.
- Feasibility proves source-specific API/policy/bounds/setup/proof-runner constraints
  on baseline code or narrow samples, not completion of future task/full-product
  acceptance gates; never require reimplementation of the unfinished product to
  make a stopped run repairable, and never hide a known saved blocker behind a probe.
- Reported plan/authority blockers and exhausted review delivery must reach one
  bounded architect resolution attempt; architects cannot silently amend plans,
  substitute models, waive gates or approve their own work, and failed tasks must
  remain covered by repair replay regardless of their final failure-label prefix.
- No role authors the evidence that judges it: the host pins the plans a repair
  must fix, an amendment's owner authorization must already exist outside the
  amending role's write scope, and a format-correction turn may only re-serialize
  the original payload, never add keys, flip REJECT to ACCEPT or excuse a failure.

### Host contracts

These are implementation contracts to preserve, not substitutes for actual
host permission enforcement:

- The host owns Git branches/worktrees, commits, task transitions, landing OIDs,
  checkpoint state, and completion records; do not move authority into prompts or
  let model reports directly mark work accepted or complete.
- Refuse at authoring time any task id that collides with a host-owned name (the
  reserved integration-checkout id `INTEGRATION_CHECKOUT_NAME` from `src/plan.ts`).
- Role and planning prompts stay generic and match the receiving role's tool
  authority: no commands for shell-less roles, no project-specific remarks.
- Persist an irreversible outcome (landing OID, landed phase, completion record,
  approval) right after the Git action that makes it true, before any cleanup; a
  later cleanup error is a warning, never a failed/stopped rewrite or a retry.
- Planning stays in the invoking chat, with its own preflight; discovery owns
  decomposition, per-plan architects own architecture, reviewer-role children
  author individual packets, and independent architects review only their
  assigned plan or high-level integration scope, blocking medium-or-higher findings.
- Planning writes and incrementally commits only assigned plan files on an
  isolated `plans/<one-to-three-word-slug>` branch; the host serializes commits
  on workers' behalf, and one total active-worker cap includes nested authors
  without counting suspended parents; explicit approval validates the exact
  reviewed commit and squash-merges into the configured base branch, retaining
  the planning branch and legacy external drafts; invalid input fails before
  repository mutation or model spend.
- Approved plan requirements are immutable during execution except an explicit
  plan-owner authorization recorded in the plan's `AUTHORIZATION.md` and applied
  either through one host-committed in-run amendment escalation for a
  protected-record review finding or through host-owned stopped-run repair and
  baseline recovery; the recorded amendment is approved context for independent
  review, which must not demand the superseded criterion. Absent authorization
  fails closed, and implementation workers never edit a plan record directly.
  Plan-record cleanliness checks and restores include ignored and untracked files,
  so a self-ignoring `.gitignore` cannot hide a forged record.
- Host commits, merges, squash landings and `worktree add` use `WITHOUT_HOOKS`
  and land exactly the reviewed tree; gates get `withoutGitOverrides`, and evidence
  diffs use `SNAPSHOT_DIFF` (`--no-ext-diff --no-textconv`) with `-z` listings.
- Reviews are fresh, independent, and read-only. Task acceptance requires a valid
  ACCEPT verdict with zero findings plus host evidence; integration acceptance
  requires zero blocker or major findings, recording all-minor findings as
  follow-ups in `STATUS.md` and the landing commit; a worker's `COMPLETE` is not.
- Enforce read-only roles up front with `readOnlyArchitectRules()`, never a `*`
  allow, and key every mutating tool in `MAKINA_PERMISSIONS`; a snapshot only
  detects violations, whose edits are restored and fail the step, never committed.
- Parse model replies only through the shared parsers: one complete JSON object,
  the final verdict wins, a malformed or competing final payload fails closed
  (never an earlier ACCEPT), and off-schema values are refused, not coerced.
- Large integration reviews must partition the complete pinned packet losslessly,
  require exact scope receipts from every fresh batch, and close a fresh bounded
  cross-cutting review; hash-check evidence and checkout state between sessions,
  never truncate logs/diffs, omit collateral edits, reuse partial acceptance or
  treat batch acceptance as whole-plan acceptance; synthesis must also be bounded.
- Collect every valid rejection across an unchanged review level before fixing,
  preserving original reports and all findings; invalid/incomplete delivery never
  establishes coverage, aggregated fix requests remain bounded/lossless, and no
  accepted old scope may substitute for fresh review after an implementation edit.
- Review batches may run concurrently only within the configured worker cap and
  in disposable per-batch checkouts; serialize worktree registration/removal and
  force-remove/prune every isolated checkout in `finally` on success or failure,
  with deterministic result ordering and no shared diagnostic writes.
- Review diffs must combine all best common ancestors after recovery, never pick
  the smallest diff or hide collateral edits by filtering to touches; protected
  plan records are checked separately, and conflicting inherited source fails closed.
- Preserve native terminal provider diagnostics and prompt alignment; do not retry
  permanent request failures as missing assistant text, leak raw response bodies,
  resubmit admitted work or silently change role models/context limits; a provider
  failure or interrupt after a turn's own baseline is permanent or a stop.
- Compaction recovery requires host-observed exclusive admission evidence and a
  fresh completed compaction, never a summary's claims or merely the latest reply;
  intervening admissions invalidate fallback and retries preserve their evidence.
- Developer/reviewer factory roles request only configured lightweight task checks
  through `makina_verify`, not raw shell; host-authorized architects may diagnose
  with shell/full checks but never bypass Git, plan-record, read-only, or
  acceptance boundaries.
- Role models are explicitly pinned to the corresponding override or invoking
  chat's selected model, including variant; never silently use a catalog default.
- Bind role sessions to the correct checkout before prompting; preserve bounded
  host requests, idempotent admission, cancellation, cleanup, and transcripts;
  do not re-submit admitted work merely because waiting or extraction failed.
- `makina_*` arguments are untrusted: narrow them to typed scalars, resolve paths
  against the invoking checkout root (never the server cwd, a raw session or TUI
  directory, or a model path), and refuse with `ok: false`, never by throwing.
  Command refusals and stop acknowledgements are host notices, never model prompts.
- Retry, merge, amendment and integration-round budgets are validated checkpoint
  fields that survive intermediate successes and resumes; charge a retry only once
  the attempt is judged, never for a requested stop. A role session lost other
  than to a stop spends no retry or merge budget, only the bounded
  `MAX_ROLE_SESSION_RECOVERIES` budget (`src/factoryContext.ts`). A fresh
  invocation resets only the no-progress (`stalled`), session-recovery and
  review-recovery counters; cumulative rounds keep counting toward the ceiling.
  Exhausted development transfers actual ownership to the architect rather than
  starting an unbounded retry loop. Integration progress (total rounds, best
  blocking-finding count, consecutive non-converging rounds) is checkpointed; a
  round is productive only when its fix commits and the next complete review
  reports strictly fewer blocking findings than any earlier complete review's
  best; a no-change fix, incomplete review, or gate or record repair round counts
  as stalled. A resume continues at the next round; repeated non-converging
  rounds or the ceiling fails closed.
- An implementation run is host-owned background work: the tool returns after
  admission, a tool-call or session interruption must not abort the run or
  discard landed work, the verified final report is delivered through the
  invoking conversation when it settles, and only the plan's stop marker (written
  by the dashboard, interactive `/makina-stop` or `/makina-stop-plan`) or a plugin
  unload aborts active role work. The dashboard and interactive `/makina-stop`
  kill switch confirm the relevant named running sessions (current family plus
  live run families, read after the dialog), abort the run signal before awaiting
  any interrupt, interrupt every session immediately through the host
  cancellation API, cancel gates and abort prompts; `/makina-stop-plan` targets
  only one run. Never defer a stop to a scheduler boundary.
- Track every spawned role session (consultations and replacements included) via
  `spawnTrackedSession` until its finish is confirmed, recheck `runStopRequested`
  before a replacement, and pass the active signal to every host lookup.
- Classify a stop, unload or interrupt (marker or signal; `SessionInterruptedError`
  survives a failed interrupt confirmation) before failure handling: it never
  fails a task, spends a budget, escalates or rewrites a landed run, while
  `concurrentFailure` still reports a coinciding real failure.
- Stop, dashboard and footer paths work per target and fail closed: an unreadable
  lock, checkpoint, registry or state directory is a visible possibly-live error
  that never aborts other targets; multi-target commands report each target's
  settled result. Lock liveness comes only from `runLockIsLive`; an indeterminate
  lock is unknown, so callers defer and keep the resume marker.
- Unload aborts and drains only this instance's runs, sessions and hooks, keeps
  the raw-shell restriction until they drain, and decides auto-resume only after
  the predecessor saves its checkpoint, so a stop during the drain wins.
- A stopped or failed run must name its actual cause and the last integration
  action in the report and checkpoint; never report only that the run stopped.
- Local `.makina/factory.toml` settings are ignored by Git by default: a run
  adds the ignore rules and untracks a previously committed copy without
  changing its content, but only before a fresh run's branch exists or after
  landing, never on a resume where it would move the saved base.
- Completion must agree in the plan's own `STATUS.md` and the published roll-up;
  disagreement or unverified landing evidence fails closed. A record is `done`
  only when the checkpoint shows completion and `merged_as` equals the exact
  recorded landing OID; an ancestor or uncheckpointed progress is not evidence.
- Interrupted integration edits may resume only in an owned failed/stopped run
  whose runnable tasks all have verified landings; pin the dirty overlay during
  read-only admission, preserve staging and working versions under the host lock,
  and rerun integration gates and independent review without publishing acceptance.
- Keep resumed proof baselines distinct: pending-task witnesses use verified
  accepted prerequisites, integration feasibility uses the published approval
  baseline, and final integration acceptance uses the actual saved implementation.
- Cache only successful, unchanged proofs with a declared complete input closure
  (keyed on gate strictness and directory contents, never task `touches`); never
  reuse failures, cancellations, or results from another checkout or caller.
- Polls recompute only on mtime/OID change; admission runs cheap lock, landed and
  model checks before witness preflight.

## Verification without wasted work

For documentation-only changes, check the diff and verify referenced paths and
commands; do not run the full behavioral suite unless the change warrants it.
For code changes, complete a related edit group, run focused proofs as useful,
then run the required checks once for that group:

```sh
bun run check
bun run test
bunx --no-install tsc --noEmit
```

- Install dependencies with `bun install` only when needed. `@opencode/plugin`
  is intentionally unpinned (`latest`); do not pin or change any dependency
  version or range without explicit user authorization.
- A focused proof is `bun test test/plan.test.ts` (substitute the relevant file);
  plain `bun test` skips the `scripts/test.ts` coverage wrapper behind
  `bun run test`, so it never replaces the full suite.
- Before memory-intensive tests, check RAM/swap per workspace instructions and
  run expensive jobs sequentially; use bounded commands and task-private
  `TMPDIR` scratch under `~/.cache`, then clean up your scratch.
- `test/factory.e2e.test.ts` and `test/author.e2e.test.ts` cover host lifecycles,
  plugin tests cover command/hook wiring, and `test/refusal.test.ts` and
  `test/validate.test.ts` cover refusal/validation contracts.
- TUI render tests use OpenTUI's headless renderer; keep the
  `@opentui/solid/preload` setup in `bunfig.toml` so tests use Solid's reactive
  runtime rather than its server stub.

## Editing and delivery

- Prefer targeted formatting over `bun run format`, which rewrites the whole
  checkout; never rewrite unrelated user work.
- Use documented OpenCode V2 APIs and installed package types; consult the
  official V2 docs when changing integrations, never guess private APIs or
  patch OpenCode itself to make this plugin work.
- Any change to user-visible command behavior (refusals, outside-Git behavior,
  dashboard/footer keys and states, locks, budgets, auto-resume, role limits,
  approval selection) updates `README.md` in the same commit, backed by a test.
- `.makina/`, `node_modules/`, `coverage/`, and `bun.lock` are currently ignored;
  do not force-add local runtime state, caches, dependencies, or secrets.
- Do not create repository-local `.claude/` or `CLAUDE.md`; user-level tooling
  configuration remains outside this checkout.
- For direct maintenance, commit each meaningful unit on the active branch with
  a Conventional Commit subject and only its files; factory role workers instead
  leave committing to the host under their enforced role contract.
- Report the actual checks run and concrete blockers; never claim completion
  from inspection alone or silently defer a failing proof.
