# Agent guide

## Start here

- Follow inherited workspace instructions first; this file does not replace them.
- Read `CONTRIBUTING.md` for contribution rules and `README.md` for command behavior,
  installation, and the plan authoring contract; use the implementation and tests to
  resolve stale or contradictory documentation.
- Inspect `git status --short` before editing; preserve unrelated changes and stage
  only your work, never the whole checkout indiscriminately.
- Use this map to read the relevant modules and matching tests instead of scanning
  dependencies, runtime state, or the whole repository.

## Project and entrypoints

This is a Bun-hosted, strict TypeScript ESM plugin for OpenCode V2, not the
OpenCode server itself; there is no separate build script.

- `src/index.ts` exports the server plugin; `src/plugin.ts` registers commands,
  tools, hooks, and implementation/repair coordination.
- `src/tui.ts` exports the separate CLI/TUI plugin; OpenTUI and Solid render its
  pages and footer, not React or browser DOM components.
- `package.json` exports the TypeScript entrypoints directly; `tsconfig.json`,
  `bunfig.toml`, and `biome.json` define the supported toolchain.

## Where to change behavior

| Concern | Start with |
| --- | --- |
| Main-chat planning, nested authors, concurrency, branch approval | `src/author.ts`, `src/planning.ts`, `src/planningPool.ts`, `src/planningBranch.ts`, `src/planningPrompts.ts`; `src/drafts.ts` retains legacy staging |
| Per-user state home, repository identity keys and canonical plan numbering | `src/stateHome.ts`, `src/planNumbers.ts` |
| Plan parsing, authoring validation, DAG and path resolution | `src/plan.ts`, `src/resolvePlanDir.ts`, `src/patterns.ts`, `src/types.ts`, `src/planPaths.ts` (where plan records live), `src/planChecks.ts` (approval-bound plan checks) |
| Complete execution contracts, fresh-checkout witnesses and original-blocker replay | `src/executionContract.ts`, `src/lifecycle.ts`, `src/feasibility.ts` |
| Factory admission, scheduling, retries, conflict handling and landing | `src/factory.ts`, `src/factoryContext.ts`, `src/taskPool.ts`, `src/taskRun.ts`, `src/factoryFinalize.ts`, `src/taskOrchestrator.ts`, `src/sequential.ts` |
| Native session adapter, role lifecycle, model selection and delivery | `src/pluginSessions.ts`, `src/sessions.ts` |
| Repository initialization (`/makina-init` scaffold and commit) | `src/init.ts`, `src/initSession.ts` |
| Role packets and instruction discovery | `src/prompts.ts` |
| Worker reports and independent review verdicts | `src/developerReport.ts`, `src/verdict.ts` |
| Bounded integration review, complete packet coverage and synthesis | `src/integrationReview.ts`, `src/factoryIntegration.ts`, `src/integrationRound.ts`, `src/integrationFix.ts`, `src/planAmendment.ts`, `src/factoryReporters.ts` |
| Gate execution, role authority and proof caching | `src/gates.ts`, `src/verification.ts`, `src/runShell.ts`, `src/execution.ts` |
| Git operations, review diff provenance, locks, checkpoints and cooperative stop | `src/git.ts`, `src/reviewDiff.ts`, `src/checkpoint.ts`, `src/checkoutSnapshot.ts` (read-only and shared-Git-state guards) |
| Stop control, background runs, auto-resume and approval kill switch | `src/runControl.ts`, `src/backgroundRun.ts`, `src/approvalControl.ts`, `src/tuiStop.ts`, `src/plugin.ts` |
| Approved plan integrity and completion roll-up | `src/planRecord.ts`, `src/status.ts` |
| In-run record repair and stopped-run baseline/edit recovery | `src/repair.ts`, `src/recover.ts`, `src/integrationEdits.ts` |
| Model-led repair workflow | `src/repairAgent.ts`, `src/repairDriver.ts` |
| Factory settings and narrowly scoped config edits | `src/config.ts`, `src/configEdit.ts`, `src/configModelEdit.ts` |
| Dashboard, TUI command registration, draft review, role pickers and progress display | `src/dashboard.ts`, `src/dashboardLayout.ts`, `src/dashboardWaves.ts`, `src/dashboardTree.ts`, `src/dashboardTaskStatus.ts`, `src/tuiCommand.ts`, `src/tuiDashboard.tsx`, `src/tuiModel.ts`, `src/tuiProgress.ts`, `src/progress.ts`, `src/factoryProgress.ts`, `src/factoryProgressView.tsx` |

Most modules have corresponding `test/<module>.test.ts` files; look at the
directory before assuming an exact match.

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

These are implementation contracts to preserve, not substitutes for actual
host permission enforcement:

- The host owns Git branches/worktrees, commits, task transitions, landing OIDs,
  checkpoint state, and completion records; do not move authority into prompts or
  let model reports directly mark work accepted or complete.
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
- Reviews are fresh, independent, and read-only; acceptance requires a valid
  verdict with zero findings and actual host evidence, not a worker's `COMPLETE`.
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
  resubmit admitted work or silently change role models/context limits.
- Compaction recovery requires host-observed exclusive admission evidence and a
  fresh completed compaction, never a summary's claims or merely the latest reply;
  intervening admissions invalidate fallback and retries preserve their evidence.
- Developer/reviewer factory roles request only configured lightweight task
  checks through `makina_verify`, not raw shell; host-authorized architects may
  diagnose with shell/full checks but cannot bypass Git, plan-record, read-only,
  or acceptance boundaries.
- Role models are explicitly pinned to the corresponding override or invoking
  chat's selected model, including variant; never silently use a catalog default.
- Bind role sessions to the correct checkout before prompting; preserve bounded
  host requests, idempotent admission, cancellation, cleanup, and transcripts;
  do not re-submit admitted work merely because waiting or extraction failed.
- Shared retry budgets survive intermediate successes and checkpoint resumes;
  exhausted development transfers actual ownership to the architect rather than
  starting an unbounded retry loop; integration review progress (total rounds,
  best finding count and consecutive non-converging rounds) is checkpointed, a
  round counts as productive only when its fix commits and the next complete
  review reports strictly fewer findings, and a resume continues at the next
  round rather than restarting the budget; repeated non-converging rounds or the
  ceiling fails closed.
- An implementation run is host-owned background work: the tool returns after
  admission, a tool-call or session interruption must not abort the run or
  discard landed work, the verified final report is delivered through the
  invoking conversation when it settles, and only the plan's kill-switch stop
  marker (written by the dashboard, the interactive `/makina-stop` kill switch,
  or `/makina-stop-plan`) or a plugin unload aborts active role work. A
  dashboard or interactive `/makina-stop`
  kill switch confirms the relevant named running sessions (current family
  plus live run families) and interrupts every one immediately through the host
  cancellation API, cancels gates and aborts prompts; targeted
  `/makina-stop-plan` writes one run's marker. Never defer a stop to a scheduler
  boundary.
- A stopped or failed run must name its actual cause and the last integration
  action in the report and checkpoint; never report only that the run stopped.
- Local `.makina/factory.toml` settings are ignored by Git by default: a run
  adds the ignore rules and untracks a previously committed copy without
  changing its content, but only before a fresh run's branch exists or after
  landing, never on a resume where it would move the saved base.
- Completion must agree in the plan's own `STATUS.md` and the published roll-up;
  disagreement or unverified landing evidence fails closed.
- Interrupted integration edits may resume only in an owned failed/stopped run
  whose runnable tasks all have verified landings; pin the dirty overlay during
  read-only admission, preserve staging and working versions under the host lock,
  and rerun integration gates and independent review without publishing acceptance.
- Keep resumed proof baselines distinct: pending-task witnesses use verified
  accepted prerequisites, integration feasibility uses the published approval
  baseline, and final integration acceptance uses the actual saved implementation.
- Cache only successful, unchanged proofs with a declared complete input closure;
  never reuse failures, cancellations, or results from another checkout.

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

- Install dependencies with `bun install` only when needed; do not change package
  versions or dependency ranges without explicit user authorization.
- A focused proof is `bun test test/plan.test.ts` (substitute the relevant file);
  it does not replace the full suite's coverage check.
- `bun run test` invokes `scripts/test.ts`, which enforces at least 80% aggregate
  function **and** line coverage; plain `bun test` does not enforce that wrapper.
- Before memory-intensive tests, check RAM/swap per workspace instructions and
  run expensive jobs sequentially; use bounded commands and task-private
  `TMPDIR` scratch under `~/.cache`, then clean up your scratch.
- Tests must be deterministic and offline: fake `SessionApi`/model responses,
  while executing real Git, worktree, gate, and filesystem behavior in isolated
  fixtures with cleanup; never call live models or require a running server.
- `test/factory.e2e.test.ts` and `test/author.e2e.test.ts` cover host lifecycles;
  plugin tests cover command/hook wiring; `test/refusal.test.ts` and
  `test/validate.test.ts` cover refusal/validation contracts.
- TUI render tests use OpenTUI's headless renderer; keep the
  `@opentui/solid/preload` setup in `bunfig.toml` so tests use Solid's reactive
  runtime rather than its server stub.

## Editing and delivery

- Match surrounding style: explicit `.ts` imports, two-space indentation,
  semicolons only as needed, small functions, and named numeric constants.
- Biome's full preset is strict; do not add inline suppressions or broaden
  exceptions to pass a check; follow `CONTRIBUTING.md` for meaningful JSDoc.
- Prefer targeted formatting; `bun run format` formats the whole checkout, so
  inspect the diff and avoid rewriting unrelated user work.
- Use documented OpenCode V2 APIs and installed package types; consult the
  official V2 docs when changing integrations, never guess private APIs or
  patch OpenCode itself to make this plugin work.
- `.makina/`, `node_modules/`, `coverage/`, and `bun.lock` are currently ignored;
  do not force-add local runtime state, caches, dependencies, or secrets.
- Do not create repository-local `.claude/` or `CLAUDE.md`; user-level tooling
  configuration remains outside this checkout.
- For direct maintenance, commit each meaningful unit on the active branch with
  a Conventional Commit subject and only its files; factory role workers instead
  leave committing to the host under their enforced role contract.
- Report the actual checks run and concrete blockers; never claim completion
  from inspection alone or silently defer a failing proof.
