---
objective: >-
  Complete user's requested plan: replace only Tasks Markdown bullets in selected/focused
  plan's Makina dashboard main detail area (between metadata and Scope) with native
  OpenTUI/Solid Gantt-like dependency-wave task chart, logical longest-prerequisite-chain
  wave columns showing ordering/parallelism, clearly labeled logical waves, status-colored
  bars via documented theme; NOT elapsed time, fabricated durations or ETAs. Read-only
  visualization, never scheduler/status authority. One cohesive plan no prerequisites;
  architect owns exact interfaces and junior-friendly packet breakdown with real dependencies
  and maximal safe parallelism/no arbitrary count cap. Extend DashboardTask projection in
  src/dashboard.ts tolerantly from existing depends_on/workstream frontmatter without
  packet/schema changes; one new pure no-I/O deterministic layout module; width-adaptive
  native JSX detail composition in src/tuiDashboard.tsx using available panel width.
  Every input task row visible exactly once, unknown dependencies/cycles/duplicate IDs or
  ambiguous duplicate targets visibly unresolved under ONE consistent policy across
  scope/invariants/packets/tests; no silent first-wins or fabricated validity. SIX status
  values todo,in_progress,in_review,done,failed,unknown. Verify actual installed ResolvedTheme
  token types: text.feedback.warning/success/error/info.base and/or current
  text.base/text.muted/hue.accent; no hue.yellow/green/red or casts hiding mismatch, mocks
  match actual shapes. Preserve metadata/Scope Markdown, file-selected Markdown, sidebar
  expansion and plan/file/task packet browsing, keys, run/resume/confirmed cooperative stop,
  theme, 2-second polling, malformed/historical packet visibility, published-done/checkpoint
  precedence and malformed-checkpoint isolation. Own src/dashboard.ts, one layout module
  (e.g. src/dashboardWaves.ts), src/tuiDashboard.tsx and focused tests only; deterministic
  offline loader/projection, pure layout/geometry and headless OpenTUI tests including narrow
  widths, live status, empty/malformed/unknown/cyclic/duplicate inputs; implementation and its
  proof stay together per packet. Consult matching test/dashboard.test.ts,
  test/tuiDashboard.render.test.tsx and native theme types; no weakening meaningful
  assertions. Exclude timing persistence, TaskCheckpoint/Checkpoint schema/writers,
  scheduler/factory/status authority, unrelated footer/review/progress, dependency/version/config/model
  changes, unrelated modified src/verdict.ts and any other user changes. Preserve failed
  branches dashboard-gantt/-2/-3 (0001..0003), dashboard-task-waves (0004), records/reservations
  unchanged; no dependency on them; host fresh allocation. Prior 0004 passed both independent
  plan review and integration ACCEPT, failed only parser mistaking explanatory
  feedback.{error,warning,success,info} braces for payload; may consult its
  plan/architecture/tasks read-only as sound design reference, not blind copy; use docs
  compatible with current source. 0df4da1 repaired that parser and same-reviewer format
  correction, actual retained acceptance replay and 604 offline tests/lint/tsc pass;
  a20ee9a/e986dad/08047c6 are also in current baseline. Do not reopen workflow/config/model
  repair; EACH packet must be authored by its own nested reviewer-role author via
  makina_plan(action=packet), await them, checkpoint owned docs, validate full plan/invariant
  proof closure before finishing; preserve Code Mode plugin-tool transport. Real blockers
  propagate, no blind retries or unsupported COMPLETE. Follow inherited contribution/verification
  rules including task-private ~/.cache TMPDIR, bounded sequential heavy checks after related
  edit group, bun run check, bun run test with 80% aggregate line+function, bunx --no-install
  tsc --noEmit; no version changes, dependency changes or suppressions. No automatic approval
  or implementation.
depends_on: []
status: completed
preflight_checks:
  - name: dashboard-feasibility
    command: bun test test/dashboardFeasibility.test.ts
checks:
  - name: lint
    command: bun run check
  - name: suite
    command: bun run test
  - name: types
    command: bunx --no-install tsc --noEmit
---

# Plan 0001 — Dashboard wave chart

## Scope

- Replace exactly the Tasks Markdown bullet list in the dashboard's main detail area
  for a selected/focused plan with a native OpenTUI/Solid Gantt-like dependency-wave
  chart, composed between the metadata block and `## Scope`; every other detail element
  is preserved.
- Logical waves, not time: columns are labeled by longest prerequisite-chain depth
  (`W1..Wn`); tasks in the same wave are parallel; the chart conveys logical dependency
  order only — no elapsed time, durations, or ETAs. The chart is a read-only
  visualization of the existing dashboard snapshot and never scheduler or status
  authority.
- Owned surfaces (repository-relative, no others):
  1. `src/dashboard.ts` — tolerant `DashboardTask` projection of the existing
     `depends_on`/`workstream` frontmatter (no packet/schema changes): every
     `tasks/*.md` file still yields exactly one row; `depends_on` arrays keep string
     entries verbatim (unknown, empty, and duplicated target ids included) and
     malformed values project to `[]`; `workstream` projects only when the
     frontmatter value is a string.
  2. `src/dashboardWaves.ts` (new) — one pure, no-I/O, deterministic wave-layout
     module owning wave computation, the single unresolved-and-visible policy, the
     six-status glyph table, label truncation, and width-adaptive geometry; its
     public interface is pinned in `ARCHITECTURE.md` and the packet briefs.
  3. `src/tuiDashboard.tsx` — width-adaptive native JSX detail composition driven by
     the available panel width, with status-colored bars from documented theme
     tokens.
- Focused matching tests only: `test/dashboard.test.ts` (deterministic offline
  loader/projection), `test/dashboardWaves.test.ts` (new; pure wave/layout/geometry
  proofs), `test/tuiDashboard.render.test.tsx` (headless OpenTUI regression proofs
  including narrow widths, live status, and empty/malformed/unknown/cyclic/duplicate
  inputs).
- Exactly six statuses — `todo`, `in_progress`, `in_review`, `done`, `failed`,
  `unknown` (not seven) — mapped only to documented theme tokens:
  `theme.text.feedback.warning/success/error/info.base` plus the current palette
  (`theme.hue.accent[400]`, `theme.text.muted`). Verified against the installed
  `@opencode/theme` types: `ResolvedTheme["text"]["feedback"]` is
  `Record<"error" | "warning" | "success" | "info", { base: RGBA; muted: RGBA }>`,
  and `ResolvedTheme["hue"]` keys are only `accent`/`interactive`/`neutral` with
  steps 100–900 — `hue.yellow`/`hue.green`/`hue.red` do not exist. No casts hide a
  mismatch; tests mock the actual token shapes.
- ONE unresolved-and-visible policy, identical across this scope, the invariants,
  the layout packet, and the tests: rows with duplicated ids, unknown dependencies,
  edges targeting ambiguous ids, dependency cycles, and rows transitively depending
  on unresolved rows never receive a wave column; they render exactly once with the
  deterministic reason codes `duplicate-id`, `unknown-dependency`,
  `ambiguous-dependency`, `cycle`, `upstream-unresolved`; never silent first-wins.
- Three real prior review findings (from the failed `dashboard-gantt` attempts) are
  explicitly resolved end-to-end: (1) no invented `hue.yellow`/`hue.green`/`hue.red`
  tokens; (2) six statuses, not seven; (3) duplicate-ID rules and proofs agree across
  scope, invariants, layout packet, and tests, including edges targeting ambiguous
  ids.
- Task breakdown: three junior-friendly packets with disjoint file ownership and real
  dependencies only — `project-task-dependencies` (0101, owns `src/dashboard.ts` +
  `test/dashboard.test.ts`) and `pure-wave-layout` (0102, owns `src/dashboardWaves.ts`
  + `test/dashboardWaves.test.ts`) have no interface dependency and may execute in
  parallel; `dashboard-wave-detail` (0201, owns `src/tuiDashboard.tsx` +
  `test/tuiDashboard.render.test.tsx`) depends on both and composes their results.
  Execution concurrency is a host limit, never a task-count cap.

## Width-unit clarification from stopped-run repair

Exact-once row conservation is unconditional in the pure layout output and is
tested in real frames when detail content has a viewport; it cannot mean visible
pixels inside a zero-column pane while the sidebar remains fixed. The corrected
narrow acceptance uses 40- and 55-column terminals (9 and 24 detail columns), a
four-wave compact fixture for the 24-column detail case, and separate 24-column
terminal clipping/no-crash coverage. No sidebar or other outer-layout behavior
changes are authorized; see the source-backed Feasibility amendment and baseline
preflight proof in ARCHITECTURE.md.

## Non-goals

- No timing persistence and no `TaskCheckpoint`/`Checkpoint` schema or writer
  changes.
- No factory, scheduler, or plan/factory status changes; nothing in this feature
  writes plan records, checkpoints, or run state.
- No changes to unrelated review/footer/progress surfaces (`src/tuiPlan.tsx`,
  `src/tuiProgress.ts`, `src/factoryProgress.ts`, `src/factoryProgressView.tsx`);
  reading them as precedents remains allowed.
- No dependency, version, config, or model changes; no lint suppressions; no
  reopening of workflow/config/model repair.
- No edits to the unrelated modified `src/verdict.ts` or any other user work.
- Failed branches `dashboard-gantt`, `-2`, `-3` (0001..0003), `dashboard-task-waves`
  (0004) and their records/reservations stay unchanged; this plan depends on none of
  them and copies no unresolved contradictions from their documents. The prior 0004
  plan/architecture/tasks may be consulted read-only as a sound design reference,
  never a blind copy; all documents must be compatible with current source.
- No automatic approval or implementation; this batch is planning only.
