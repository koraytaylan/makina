# Architecture

The dashboard's main detail area for a selected/focused plan shows metadata, the
task list, and Scope Markdown. This plan replaces only the Tasks Markdown bullets
with a native OpenTUI/Solid dependency-wave chart. The chart is a pure function of
the existing dashboard snapshot plus the available panel width: `src/dashboard.ts`
projects the existing `depends_on`/`workstream` frontmatter tolerantly (no packet
or schema changes), the new pure module `src/dashboardWaves.ts` computes labeled
logical wave columns, the single unresolved-and-visible policy, and deterministic
geometry, and `src/tuiDashboard.tsx` composes metadata Markdown, the chart, and
Scope Markdown, adapting to the available width. Nothing in this feature writes
plan records, checkpoints, or factory state, and nothing consults the chart as
scheduler or status authority; the recorded user choice is logical dependency
waves, not elapsed time, durations, or ETAs.

## Invariants

| id | invariant | guards | enforced at |
| --- | --- | --- | --- |
| INV-1 | Every input task row is retained exactly once by pure layout at every width: resolved rows occupy logical waves and unresolved rows the unresolved group; no row is dropped, duplicated, or invented; composition displays every row exactly once when the preserved outer layout provides a visible detail viewport. | `test/dashboardWaves.test.ts` unconditional row-conservation assertions (waves + unresolved cover every input row, matched by identity); `test/tuiDashboard.render.test.tsx` feasible narrow-viewport frame assertions and separate no-crash/clipping test when no detail viewport exists. | `src/dashboardWaves.ts`, `src/tuiDashboard.tsx` |
| INV-2 | One unresolved-and-visible policy end-to-end: duplicate ids, unknown dependencies, edges targeting ambiguous ids, dependency cycles, and transitive dependence on unresolved rows never receive a wave column; each affected row renders exactly once with reason codes in the fixed order `duplicate-id`, `unknown-dependency`, `ambiguous-dependency`, `cycle`, `upstream-unresolved`; never silent first-wins. | `test/dashboardWaves.test.ts` reason-code cases (duplicates, unknown deps, ambiguous edge targets, cycles, transitive blocks) with exact reason-list assertions; `test/tuiDashboard.render.test.tsx` unresolved-marker frames; the projection keeps raw `depends_on` strings so identity ambiguity reaches the layout unsanitized. | `src/dashboard.ts` projection, `src/dashboardWaves.ts` policy, `src/tuiDashboard.tsx` rendering |
| INV-3 | Wave columns are labeled logical groups by longest prerequisite-chain depth (`W1..Wn`); tasks in the same wave are parallel; the chart conveys logical dependency order only — no elapsed time, durations, or ETAs. | `test/dashboardWaves.test.ts` depth, label, and parallel-grouping assertions with exact strings; `src/dashboardWaves.ts` imports no clock or time source and accepts none in its inputs. | `src/dashboardWaves.ts` |
| INV-4 | Exactly six statuses — `todo`, `in_progress`, `in_review`, `done`, `failed`, `unknown` (not seven) — render with distinct glyphs and colors mapped only to documented theme tokens (`theme.text.feedback.success/error/warning/info.base`, `theme.hue.accent[400]`, `theme.text.muted`), typed against the installed `@opencode/theme` `ResolvedTheme` without casts; test mocks match the actual token shapes (`text.feedback` entries carry `base` and `muted`). | `bunx --no-install tsc --noEmit` over the typed token reads; `test/tuiDashboard.render.test.tsx` glyph/label frame assertions with theme-shaped mocks; a missing installed token path is an explicit blocker, never a cast or invented hue key (`hue` has only `accent`/`interactive`/`neutral`). | `src/dashboardWaves.ts` (status set, glyphs), `src/tuiDashboard.tsx` (palette) |
| INV-5 | The dashboard stays a read-only projection: published done/checkpoint precedence, the stage overlay, malformed-checkpoint isolation, and malformed/historical packet visibility are unchanged; no packet/schema changes; nothing in this feature writes plan records, checkpoints, or factory state. | `test/dashboard.test.ts` keeps every existing assertion passing and gains projection cases; `src/dashboardWaves.ts` performs no I/O; no file outside the three owned surfaces changes. | `src/dashboard.ts`, `src/dashboardWaves.ts` |
| INV-6 | The detail composition adapts to the available panel width: chart mode when the computed detail content width fits labeled wave columns, compact mode below it; both modes render every row exactly once; mode selection, label truncation, and column geometry are deterministic named-constant functions of width with no division by zero or negative geometry. | `test/dashboardWaves.test.ts` geometry and width-degeneracy cases (0, 1, negative, fractional, non-finite, deep chains); `test/tuiDashboard.render.test.tsx` narrow-width frames. | `src/dashboardWaves.ts` (geometry), `src/tuiDashboard.tsx` (width wiring) |
| INV-7 | Existing dashboard behavior is preserved: metadata Markdown, Scope Markdown, file-selected Markdown, sidebar expansion and plan/file/task packet browsing, key bindings, run/resume and confirmed cooperative stop, theme usage, 2-second polling, and the empty-tasks message. | `test/tuiDashboard.render.test.tsx` regression frames (metadata, Scope, file browsing via captured keymap commands, footer help line, live status via a ticked poll); `test/dashboard.test.ts` loader assertions; run/resume/stop and footer code paths remain untouched. | `src/tuiDashboard.tsx` |
| INV-8 | The wave-layout module is pure and deterministic: no filesystem, network, timer, or random access; identical inputs (rows and width) produce identical outputs. | `test/dashboardWaves.test.ts` determinism assertions (repeat-call deep equality); module review — no I/O-capable imports, no `Date`. | `src/dashboardWaves.ts` |

## Feasibility

| task | constraints and sources | compatibility witness | preflight check |
| --- | --- | --- | --- |
| project-task-dependencies | Existing `src/dashboard.ts` tolerant task projection and `test/dashboard.test.ts`; no change to authority or status precedence. | Additive string-array/optional-string projection preserves every packet; existing fixtures and per-task proof cover the same loader. | dashboard-feasibility |
| pure-wave-layout | Task 0102 pins pure input/output, local graph state and width normalization; geometry constants label=12, gutter=1, minimum wave=3. | Row-indexed graph resolution and iterative cycle handling are compatible with longest-chain waves; four waves require 25 content columns for chart mode, so 24 content columns use compact mode without dropping rows. | dashboard-feasibility |
| dashboard-wave-detail | `src/tuiDashboard.tsx` preserves sidebar min=28/max=52/ratio=0.34, detail padding=2+1; a terminal width is not a detail width. | Terminal 40 supplies 9 detail columns; terminal 55 supplies 24 detail columns; a four-wave fixture is compact at both; terminal 24 has zero usable detail and must preserve clipping rather than promise visible rows. | dashboard-feasibility |

### Acceptance correction

The original task 0201 conflated a 24-column terminal/frame with a 24-column
detail viewport while also pinning a 28-column sidebar, making its row-visibility
test impossible; that was a plan defect, not an implementation failure to optimize.
The repair request authorizes correcting these derived test dimensions without
changing the user-visible layout or sidebar: retain width-40 whole-frame coverage,
test a real 24-column detail viewport inside a 55-column terminal with a four-wave
fixture, and retain a separate 24-column-terminal clipping/no-crash regression.
Pure layout row conservation remains unconditional at every numeric width;
visible-frame conservation applies when the preserved layout provides a viewport.
`bun test test/dashboardFeasibility.test.ts` reads actual baseline source constants
and task geometry and proves the dimension budget before implementation starts.

## State

| concern | ownership, lifecycle, and concurrency |
| --- | --- |
| Dashboard snapshot | `src/dashboard.ts` remains the single loader: `loadDashboardPlans`, the 2-second polling (`DASHBOARD_REFRESH_INTERVAL_MS`), reload, and selection signals are unchanged. `DashboardTask` gains `dependsOn: string[]` and optional `workstream`; every `tasks/*.md` file still yields exactly one row in filename-sorted loader order. |
| Wave layout | `src/dashboardWaves.ts` is stateless and pure: `layoutTaskWaves(tasks, width)` maps the loader's rows plus the available detail content width to a ready-to-render `TaskWaveView`; no caches, signals, timers, or writes. Its narrow `WaveTask` input is satisfied structurally by `DashboardTask`, so the module stays decoupled from the loader. |
| Detail composition | `src/tuiDashboard.tsx` derives the detail content width reactively from `props.panelWidth` (sidebar width shared with the sidebar through one helper) and renders metadata Markdown, the wave chart, and Scope Markdown from the existing plans signal; no new signals, intervals, key bindings, or panels. |
| File ownership | Task `project-task-dependencies` owns `src/dashboard.ts` and `test/dashboard.test.ts`; task `pure-wave-layout` owns `src/dashboardWaves.ts` and `test/dashboardWaves.test.ts`; task `dashboard-wave-detail` owns `src/tuiDashboard.tsx` and `test/tuiDashboard.render.test.tsx`; no other files change. |
| Task DAG and concurrency | `project-task-dependencies` (0101) and `pure-wave-layout` (0102) have disjoint file ownership and no interface dependency, so they may execute in parallel; `dashboard-wave-detail` (0201) depends on both and composes their results. Execution concurrency is a host limit, never a task-count cap. |

## Untrusted inputs

| input | bounds and tolerance |
| --- | --- |
| `depends_on` frontmatter | Missing or non-array values project to `[]`; array entries are kept verbatim only when strings (unknown, empty, and duplicated target ids included) so the layout can mark them visibly; non-string entries are dropped without inventing replacements; ids are treated as opaque strings of unbounded length. |
| `workstream` frontmatter | Projected only when the value is a string; otherwise the property is absent. Never parsed for ordering or identity; the wave chart is driven by `depends_on` and status only. |
| Task `id` frontmatter | Existing tolerant behavior unchanged (frontmatter string, else filename stem; may be empty or duplicated); identity ambiguity surfaces through INV-2 rather than sanitization. |
| Task `status` | Values outside `todo`, `in_progress`, `in_review`, `done`, `failed` project to `unknown` (existing `normalizeTaskStatus` fallback); exactly six statuses reach rendering. |
| Dependency graphs | Cycles and unknown targets terminate and stay visible: depth resolution uses an explicit in-progress set so chains cannot recurse unboundedly; cyclic, ambiguous, unknown, or transitively blocked rows become unresolved instead of receiving a fabricated wave. |
| Row count | Unbounded — every `tasks/*.md` file yields one row; layout output and rendered lines grow linearly inside the existing scrollbox. |
| Wave count | Unbounded — labels are numeric (`W1..Wn`) so label width grows at most with digit count; when labeled columns no longer fit the width, the view falls back to compact mode deterministically. |
| Panel width | `props.panelWidth` is host-provided and may be fractional, zero, negative, or non-finite; the module clamps it (non-finite or sub-1 values become 1) and the mode threshold selects compact mode below the chart fit — no division by zero, negative offsets, or crashes. |
| Theme tokens | Token paths are read through the installed `@opencode/theme` `ResolvedTheme` types (`text.feedback` is `Record<"error" | "warning" | "success" | "info", { base; muted }>`; `hue` keys are only `accent`/`interactive`/`neutral`, steps 100–900); a missing documented token path (`theme.text.feedback.*.base`) is an explicit fail-closed blocker, never an invented hue key or a cast. |
