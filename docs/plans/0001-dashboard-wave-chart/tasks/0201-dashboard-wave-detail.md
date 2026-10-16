---
id: dashboard-wave-detail
title: Render the wave chart in the dashboard detail pane
workstream: "0200"
kind: task
depends_on: [project-task-dependencies, pure-wave-layout]
gated: false
touches: [src/tuiDashboard.tsx, test/tuiDashboard.render.test.tsx]
status: done
merged_as: "32ea65937f5b6c99846f9b77836468daddab2b98"
checks:
  - name: dashboard-render
    command: bun test test/tuiDashboard.render.test.tsx
---

## Outcome and ownership

Replace only the selected/focused plan's Tasks Markdown bullets with a native
OpenTUI/Solid dependency-wave chart, between unchanged metadata and Scope
Markdown, and prove that composition through headless render regressions.
Own only `src/tuiDashboard.tsx` and `test/tuiDashboard.render.test.tsx`;
implementation and its tests are one outcome, not separate workstreams.
Do not edit the loader, layout module, other tests, configuration, plan records,
or any unrelated user work; no Git write commands or delegation.

Both prerequisites must land before implementation:

- `project-task-dependencies` supplies `DashboardTask.dependsOn: string[]`
  on every row and optional string `workstream`, preserving strings verbatim
  with tolerant projection.
- `pure-wave-layout` supplies `src/dashboardWaves.ts`: `layoutTaskWaves(tasks,
  width)` returning `TaskWaveView { mode, subtitle, header, waves: WaveRow[][],
  unresolved: WaveRow[] }`; `WaveRow { task, wave?, reasons, label, bar, line }`;
  `WAVE_STATUS_GLYPHS`, `UNRESOLVED_REASONS`, `WaveStatus`, and
  `truncateLabel(value, limit)`. `DashboardTask` structurally satisfies its narrow
  `WaveTask` input; do not cast, adapt away information, duplicate dependency
  resolution, or modify either prerequisite's files.

## Implementation decisions

- Verify the installed `TuiContext["theme"]` / `ResolvedTheme` types in the
  worker's own checkout before editing theme reads: `text.base` and `text.muted`
  are RGBA; `text.feedback` is
  `Record<"error" | "warning" | "success" | "info", { base: RGBA; muted: RGBA }>`;
  hue keys are only `accent`, `interactive`, `neutral`, with steps 100–900.
  Extend `DashboardTheme` with `success`, `error`, `warning`, `info`, each
  `RGBA | string`, read directly from the corresponding
  `context.theme.text.feedback.<name>.base` in `dashboardTheme()`.
  Keep existing `fg`, `muted`, `accent`, `raised`, `selected`, `background`
  reads untouched. Define an exhaustive typed palette for exactly six
  `WaveStatus` values: `todo → theme.muted`, `in_progress → theme.accent`,
  `in_review → theme.info`, `done → theme.success`, `failed → theme.error`,
  `unknown → theme.warning`. A missing documented token path is a fail-closed
  blocker: stop and report it; never invent `hue.yellow/green/red`, use `any`,
  or cast away a theme-type mismatch.
- Extract `dashboardSidebarWidth(panelWidth) = Math.min(SIDEBAR_MAX_WIDTH,
  Math.max(SIDEBAR_MIN_WIDTH, Math.floor(panelWidth * SIDEBAR_WIDTH_RATIO)))`.
  Preserve constants 52, 28, 0.34 and reuse the helper in
  `dashboardLabelLimit`, retaining `SIDEBAR_LABEL_MIN_WIDTH = 12` and
  `SIDEBAR_LABEL_PADDING = 5`. Define named `DETAIL_PADDING = 3` and
  `detailContentWidth(panelWidth) = panelWidth - dashboardSidebarWidth(panelWidth)
  - DETAIL_PADDING`, accounting for existing scrollbox paddingLeft 2 and
  paddingRight 1. Pass `() => detailContentWidth(props.panelWidth)` through
  detail composition; call `layoutTaskWaves(tasks, width())` in Solid tracking,
  never snapshot the accessor outside tracking. Layout owns width normalization
  and mode choice; introduce no signals or intervals. Replace `compactLabel`
  with imported `truncateLabel`, keeping every sidebar label output identical.
- Split only selected-plan detail: metadata Markdown, `## Tasks` Markdown and
  native chart (or exact `No task packets found.` for empty tasks), then
  `## Scope` Markdown. Preserve title, metadata lines, omission of Outcome only
  when it equals `—`, scope trimming and `No PLAN.md available.` fallback,
  and existing Markdown fg/syntax resources and their cleanup. Preserve
  loading/error/no-plan branch precedence and strings exactly. File selection
  remains a single Markdown document with content
  `"# " + file.path + "\n\n" + (file.content || "_This file is empty._")`,
  without any chart. Do not render a plan chart alongside selected-file content.
- Consume the returned view directly, never recompute ordering or waves.
  Render subtitle and header in `theme.muted`. Each resolved chart row is one
  text line: `row.label` in `theme.fg`, `row.bar` in the row status color.
  Follow the `<span {...{ fg }}>` spread precedent (`spanFg`) in
  `src/tuiPlan.tsx`, rather than casting unsupported JSX props. The bar contains
  an absolute leading offset: adjacent label/bar spans must consume the
  label-width portion of those leading spaces exactly once, retaining the
  gutter and wave alignment instead of applying the label offset twice.
  Iterate returned row occurrences, not an id-deduplicated collection.
  Only when unresolved rows exist, show `Unresolved` and every unresolved
  `row.line`, all in `theme.warning`. In compact mode render resolved `row.line`
  in its status color and unresolved lines in warning. Preserve module reason
  markers and all six glyphs `░`, `▓`, `▒`, `█`, `×`, `?`.
- Preserve scrollbox focus/padding/selection, sidebar expansion and plan/file/task
  packet browsing, keymap, and footer structure. Do not modify key bindings,
  footer help, `DASHBOARD_REFRESH_INTERVAL_MS`, `refuseRun`, `runSessionId`,
  `startDashboardRun`, or `requestDashboardStop`; the chart is read-only and
  must not write checkpoints, plan records, or factory state.

**Steps:**

1. After both prerequisites land, inspect the two owned files, installed theme
   types, `src/tuiPlan.tsx` span precedent, and
   `test/tuiProgress.render.test.tsx` interval-proxy precedent; verify the pinned
   interfaces and token paths, reporting contradictions rather than editing
   other owners' files or guessing APIs.
2. Implement the palette, shared sidebar/detail width helpers, and imported
   truncation helper as pinned above, preserving sidebar and existing palette
   behavior; wire the width accessor reactively through detail composition.
3. Replace only selected-plan Tasks bullets with the native chart using the
   returned row labels/bars/lines, retaining metadata/Scope and file-only
   Markdown branches, unresolved markers, focus, polling, and untouched actions.
4. Upgrade the existing headless harness without losing its original active
   OpenTUI-runtime regression. Mock actual token shapes: feedback warning,
   success, error, info each have `.base` and `.muted`, alongside existing
   text/hue/background/markdown/syntax shapes; validate consumed theme values
   against installed types, without loosening types or assertion casts to hide
   mismatches. Capture keymap-layer commands and use the progress-test
   `setInterval` proxy pattern to capture and explicitly tick the 2000-ms poll
   (do not accidentally tick renderer timers). Restore spies and dispose renderer
   and timers in `afterEach`. Use real isolated local fixture files in task-private
   `TMPDIR` under `~/.cache`, cleaned after each test, fixed renderer sizes,
   bounded asynchronous settling without sleeps or real-time polling waits,
   and no live models/network. Choose short distinct ids/titles and enough frame
   height that row counts cannot be clipped or confused with sidebar/metadata.
5. Add exact substring/count regressions, not whole-frame equality: a dependency
   chain with `W1..` labels and all six glyphs between metadata and Scope in order;
    compact frames with real terminal/panel widths 40 and 55 retaining each task
    row exactly once: the preserved 28-column sidebar and 2+1 padding leave 9 and
    24 detail-content columns respectively; use a four-row dependency chain at
    width 55 so its 25-column chart threshold forces compact mode, asserting all
    four nonempty row lines once, and wrapped nonempty row segments once at width
    40. Separately render a real 24-column terminal and verify preserved clipping
    and no crash (no detail viewport exists), not impossible visible row counts;
    keep renderer and panel widths equal in these cases. A reactive panel-width
    change; a checkpoint-stage rewrite
   followed by captured poll tick showing the new status without waiting two
   seconds; duplicate-id rows with distinct titles, unknown dependency, cycle,
   edge targeting the duplicate id, and transitively blocked task, every row
   surviving once with exact `duplicate-id`, `unknown-dependency`, `cycle`,
   `ambiguous-dependency`, `upstream-unresolved` markers; empty tasks and broken
   YAML frontmatter with filename-stem id/filename title fallback; captured expand
   and navigation commands selecting a plan document and task packet, asserting
   file Markdown and absence of chart subtitle/wave header; and the exact footer
   help at a sufficiently wide size:
   `↑↓ navigate · →/enter expand · ← collapse/close · tab details · i run/resume · s stop · r refresh · esc/q close`.
   Assert non-empty chart/unresolved row substrings per occurrence, not raw id
    totals; duplicate ids must retain distinct titles. The Feasibility amendment
    resolves the prior width-24-terminal contradiction while preserving the
    layout: terminal width, available content width and pure-layout normalized
    width are distinct quantities; never fake available space, remove exact-once
    assertions for feasible viewports, or change unrelated layout behavior.
6. After this related edit group, obtain the focused proof
   `bun test test/tuiDashboard.render.test.tsx`, then required group checks
   `bun run check`, `bun run test` (at least 80% aggregate function and line
   coverage), and `bunx --no-install tsc --noEmit`, once at authorized scope;
   review only owned changes for the preserved branches/actions and palette
   typing, and report actual host evidence and any unresolved blocker.

## Execution and proof authority

These are future executable acceptance instructions, not a demand for product
implementation or its proofs during planning. Factory developer/reviewer roles
request configured lightweight task checks through `makina_verify`, never raw
shell; the focused render proof must be covered by an approved task check.
Host/authorized architects own full integration checks and environment setup;
a missing approved task proof is a blocker, never permission to weaken assertions
or run disallowed shell. If a fresh task checkout lacks dependencies, authorized
setup uses `bun install` without version or dependency-range changes.

Before memory-intensive verification, authorized execution checks `free -h` and
`swapon --show`; run bounded commands sequentially, with task-private `TMPDIR`
under `~/.cache` and cleanup afterward. Do not start memory-intensive work below
10% available RAM or at/above 80% swap use. Never cite transient worktree or
scratch paths as durable evidence. Use documented OpenCode V2 APIs and installed
types only; do not patch OpenCode, guess private APIs, change versions/dependencies,
add lint suppressions, or alter other files. Match explicit `.ts` imports,
two-space indentation, semicolons only as needed, small functions, named constants,
and meaningful JSDoc for non-obvious contracts per `CONTRIBUTING.md`.

- **Done when:** [INV-1, INV-2, INV-4, INV-6, INV-7] The approved focused headless render proof passes all specified row-occurrence, reason-marker, six-glyph, composition, compact/reactive-width, poll-update, malformed/empty, file-navigation, and footer assertions, host/authorized group checks pass including installed-theme typechecking and aggregate coverage, and the owned-file review confirms only selected-plan Tasks rendering changed while existing dashboard actions and other detail branches remain intact.
