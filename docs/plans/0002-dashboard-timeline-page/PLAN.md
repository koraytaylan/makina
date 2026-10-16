---
objective: >-
  Recover the previously failed Timeline planning with one fresh, fully reviewed plan for the
  original request: rename the recently landed roadmap/dependency-wave chart to Timeline and move
  it out of the plan overview into a dedicated selectable Timeline child page under EACH plan tree
  displayed by /makina (published plans, pending planning batches, legacy drafts), where its task
  items expand/collapse independently by workstream. One cohesive plan with no plan-level
  prerequisites: the wave-chart implementation has landed and docs/plans/0001-dashboard-wave-chart
  is completed; the failed plans/dashboard-timeline-page branch (0006 empty shell) and the approved
  plans/dashboard-wave-chart branch, records, and reservations stay unchanged with no dependence on
  them; published as number 0002 at the user's request after approval of reviewed plan 0007.
  A dedicated page means a child row within the existing
  native Solid/OpenTUI sidebar/detail composition: no new command, keymap layer, host route, or
  browser page. The plan overview keeps its metadata and Scope while removing the inline Tasks
  chart; file-selected document/packet Markdown browsing, owner-plan run/resume and confirmed
  cooperative stop from any row kind, and existing navigation and focus stay preserved. Whole-plan
  dependency waves resolve across ALL tasks exactly once BEFORE workstream partitioning: longest-chain
  wave numbers, global layout geometry, and every unresolved duplicate-id, unknown-dependency,
  ambiguous-dependency, cycle, and upstream-unresolved reason stay whole-plan and are never
  recomputed from visible or group-filtered tasks. Collapse changes presentation only: every input
  occurrence is available exactly once when expanded, and hidden descendants stay conserved without
  losing graph validity or leaking state across plans. Exactly six statuses (todo, in_progress,
  in_review, done, failed, unknown) with real documented theme tokens, status/stage checkpoint
  precedence, malformed-checkpoint isolation, tolerant malformed/historical packets, and the live
  2-second refresh stay preserved. The architecture settles the optional workstream grouping
  interface, absent/empty/whitespace fallback, deterministic arbitrary-string ordering, default
  expansion, unresolved placement, Timeline child ordering, stable per-plan/workstream identities
  across refresh, and focus-safe keyboard toggle controls with a footer hint update. Owned scope:
  src/dashboardWaves.ts, src/tuiDashboard.tsx, test/dashboardWaves.test.ts,
  test/tuiDashboard.render.test.tsx, and baseline witnesses in test/dashboardFeasibility.test.ts;
  src/dashboard.ts and test/dashboard.test.ts are out of scope because DashboardTask already
  preserves optional workstream strings verbatim and no projection blocker is demonstrated. New
  executable preflight witnesses pass on baseline before future feature code and substantiate
  installed native Solid/OpenTUI API and source compatibility with no assumed APIs; width evidence
  distinguishes terminal panel width from the nested detail viewport (sidebar minimum 28 plus detail
  padding 3) and preserves compact/narrow/zero-viewport clipping safety without impossible
  visible-pixel requirements. Junior-friendly one-outcome packets pair implementation with focused
  tests, one owner per file, genuine prerequisites with maximal safe parallelism and no task-count
  caps, approval-bound focused checks available through makina_verify, and group checks bun run
  check, bun run test (the coverage wrapper requiring 80% aggregate function and line coverage),
  and bunx --no-install tsc --noEmit. Follow AGENTS/CONTRIBUTING and inherited workspace laws with
  private ~/.cache TMPDIR and bounded, memory-checked, sequential expensive proofs. Exclude timing
  persistence, scheduler/factory/status authority, checkpoint/schema writers, dependency/version/
  config/model changes, unrelated UI or suppressions, edits to completed or failed prior plan
  records, approval, and implementation. The user's requested diagnosis of the last Ramit plan
  repair happens in the main chat after this Timeline planning finishes and is not scope of this
  plan.
depends_on: []
status: completed
preflight_checks:
  - name: timeline-witness
    command: bun test test/dashboardFeasibility.test.ts
  - name: waves-baseline
    command: bun test test/dashboardWaves.test.ts
  - name: render-baseline
    command: bun test test/tuiDashboard.render.test.tsx
checks:
  - name: lint
    command: bun run check
  - name: suite
    command: bun run test
  - name: types
    command: bunx --no-install tsc --noEmit
---

# Plan 0002 — Dashboard Timeline page

## Scope

- **Rename and move.** The dependency-wave chart the dashboard currently renders inline in the
  selected plan's overview (the `## Tasks` section composed by `src/tuiDashboard.tsx` from
  `layoutTaskWaves`) becomes the **Timeline**: a dedicated, selectable child page under every plan
  tree `/makina` displays — published plans, pending planning batches, and legacy drafts alike,
  because all three already flow through the same `DashboardPlan` rows. A Timeline child page is a
  child row inside the existing native Solid/OpenTUI sidebar/detail composition; this plan adds no
  command, keymap layer, host route, or browser page. After this plan, the plan overview renders no
  chart at all.
- **Timeline child row and ordering.** Every plan row gains exactly one Timeline child row, ordered
  first among that plan's children, before all file rows. Sidebar row names: `  Timeline` when the
  plan has no named workstream; `  ▸ Timeline` / `  ▾ Timeline` when workstream groups exist and the
  Timeline node is collapsed / expanded. Row description: `${count} task` for one task, otherwise
  `${count} tasks`. The Timeline row's sidebar children (workstream rows) appear only when the plan
  has named workstreams and the Timeline node is expanded: one row per group, names
  `    ${group label}`, description `Workstream`, in the same deterministic order as the detail
  groups. Sidebar row names truncate at the existing sidebar label limit via `truncateLabel`
  (23 columns at the 28-column sidebar minimum), so a workstream row name longer than the
  limit renders as exactly one truncated sidebar row with no overflow and no duplication.
  Selecting the Timeline row or any workstream row renders the Timeline detail page:
  a `# Timeline` Markdown heading, the subtitle `Timeline — logical order, not elapsed time`, the
  global wave header, the workstream sections, and exactly `No task packets found.` when the plan
  has no tasks. The Timeline page shows no plan metadata and no Scope.
- **Plan overview after the move.** Plan-row selection keeps the exact existing metadata Markdown
  (title, Plan, Planning branch, Approve, Status, Execution, Progress, Outcome lines with their
  current fallbacks) followed by the Scope Markdown and nothing else: no `## Tasks` heading, no
  chart, no empty-tasks message. File rows keep file-only Markdown browsing exactly as today, with
  no chart alongside file content.
- **Whole-plan resolution before partitioning.** Wave numbers (longest prerequisite chain), mode,
  global chart geometry (label width, wave column width, W1..Wn header), and all unresolved reason
  codes `duplicate-id`, `unknown-dependency`, `ambiguous-dependency`, `cycle`,
  `upstream-unresolved` are resolved exactly once from the plan's COMPLETE task list before any
  workstream partitioning, and are never recomputed from, or filtered by, workstream groups,
  collapse state, or visible rows (INV-1).
- **Workstream grouping interface (settled).** Grouping consumes the loader's verbatim
  `workstream` strings. A present string with non-whitespace content names a group whose identity
  and heading base is the raw string; absent, empty, and whitespace-only values all fall back to
  one group labeled exactly `No workstream`. Named groups order deterministically by code-unit
  comparison of the raw strings, with the fallback group last. The view is grouped exactly when at
  least one task has a named workstream; otherwise it renders flat (no group headers) with today's
  single `Unresolved` section. Group headings truncate at the existing compact label limit (26 code
  points) via `truncateLabel`. Group header lines are `${marker} ${label} · ${count} task` for one
  row and `${marker} ${label} · ${count} tasks` otherwise, with `▾` expanded and `▸` collapsed.
  Unresolved rows render inside their workstream group (or the flat tail), each exactly once,
  after that context's resolved rows, under the same `Unresolved` warning marker.
- **Independent expand/collapse.** Every workstream group defaults expanded. Right/enter on a
  workstream row toggles only that group's row visibility, guarded to the plans pane (focus-safe).
  Left on a workstream row selects the Timeline parent row. Right/enter on the Timeline row expands
  its sidebar workstream rows; left on the Timeline row collapses them (or selects the plan row
  when nothing is expandable). Collapse is presentation-only (INV-2): collapsed rows stay conserved
  in the view data, and expanding renders every input occurrence exactly once. Group collapse state
  keys on the plan slug plus a collision-free workstream identity, survives the 2-second refresh,
  defaults to expanded, and never applies to another plan; the Timeline sidebar node's expansion is
  independent of group visibility.
- **Footer hint.** The footer becomes exactly
  `↑↓ navigate · →/enter expand/toggle · ← collapse/close · tab details · i run/resume · s stop · r refresh · esc/q close`.
- **Preserved behavior.** Exactly six statuses — `todo`, `in_progress`, `in_review`, `done`,
  `failed`, `unknown` — keep their glyphs and documented theme tokens
  (`theme.text.feedback.success/error/warning/info.base`, `theme.hue.accent[400]`,
  `theme.text.muted`); status/stage checkpoint precedence, malformed-checkpoint isolation, tolerant
  malformed/historical packets, the live 2-second refresh, owner-plan run/resume and confirmed
  cooperative stop from every row kind (plan, timeline, workstream, file), up/down/tab navigation,
  focus semantics, sidebar plan expansion, and loading/error/no-plan branches are unchanged.
- **Owned scope (repository-relative, no others).** `src/dashboardWaves.ts` and
  `test/dashboardWaves.test.ts` (pure Timeline view), `src/tuiDashboard.tsx` and
  `test/tuiDashboard.render.test.tsx` (tree, page, toggles, render regressions), and
  `test/dashboardFeasibility.test.ts` (baseline witnesses). `src/dashboard.ts` and
  `test/dashboard.test.ts` are NOT touched: `DashboardTask` already preserves optional workstream
  strings verbatim — `test/dashboard.test.ts` asserts absent, empty, whitespace-only,
  non-string, and verbatim `" stream "` projection — so no projection blocker exists.
- **Width model.** A terminal/panel width is not the nested detail width: the preserved sidebar
  minimum is 28 columns and the detail padding is 3 (scrollbox 2+1), so a 40-column terminal leaves
  9 detail columns, a 55-column terminal leaves 24, and a 24-column terminal clips detail content
  entirely. The Timeline page inherits the same geometry: chart/compact thresholds, zero-viewport
  clipping safety, and narrow-width wrapping safety are preserved, with no visible-pixel
  requirement exceeding what the preserved layout provides.
- **Baseline preflight witnesses.** `timeline-witness` (`bun test test/dashboardFeasibility.test.ts`)
  proves the sidebar/detail label and group-header budget arithmetic from actual source constants
  and this plan's committed packet pins; `waves-baseline` (`bun test test/dashboardWaves.test.ts`)
  proves the pinned pure API and geometry constants the extension builds on; `render-baseline`
  (`bun test test/tuiDashboard.render.test.tsx`) proves the installed native Solid/OpenTUI
  mechanisms the page uses (headless render, select option rows, keymap command capture, Markdown
  rendering, the 2000 ms poll proxy). All three run and pass on the existing baseline before any
  feature code exists; no assumed APIs.
- **Task breakdown.** `timeline-baseline-witness` (0101) and `pure-timeline-grouping` (0102) have
  disjoint file ownership and no interface dependency, so they execute in parallel;
  `timeline-detail-page` (0201) depends only on `pure-timeline-grouping` and composes its pinned
  API. Execution concurrency is a host limit, never a task-count cap.

## Non-goals

- No changes to `src/dashboard.ts` or `test/dashboard.test.ts`; no task packet schema or frontmatter
  changes; no `TaskCheckpoint`/`Checkpoint` schema or writer changes; no factory, scheduler, or
  plan/factory status authority; no timing persistence. Nothing in this feature writes plan
  records, checkpoints, or run state.
- No new keymap layers, commands, host routes, browser pages, mouse interaction, or scroll behavior
  changes; the footer text change above is the only keymap-adjacent surface touched.
- No dependency, version, lockfile, config, or model changes; no lint suppressions; no edits to
  unrelated UI or progress surfaces (`src/tuiPlan.tsx`, `src/tuiProgress.ts`,
  `src/factoryProgress.ts`, `src/factoryProgressView.tsx`); reading them as precedents remains
  allowed.
- The failed `plans/dashboard-timeline-page` branch (0006 empty shell), the approved
  `plans/dashboard-wave-chart` branch, all plan records (`docs/plans/0001-dashboard-wave-chart`,
  the `docs/plans/STATUS.md` roll-up), and number reservations stay unchanged; this plan depends on
  none of them, edits none of them, and copies no unresolved contradictions from their documents.
- No automatic approval or implementation; this plan is planning only.
- The user's requested diagnosis of the last Ramit plan repair happens in the main chat after this
  Timeline planning finishes; it is not part of this plan's scope.
