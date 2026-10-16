---
id: timeline-detail-page
title: Render the Timeline child page with workstream expand/collapse
workstream: "0200"
kind: task
depends_on: [pure-timeline-grouping]
gated: false
touches: [src/tuiDashboard.tsx, test/tuiDashboard.render.test.tsx]
status: done
merged_as: "c5dfbcf1aa32489d698a147d77bc0886c852fa7c"
checks:
  - name: timeline-render
    command: bun test test/tuiDashboard.render.test.tsx
---

## Outcome and ownership

Move the chart from the plan overview to one selectable Timeline child page per
plan, with independent workstream visibility, keyboard controls, the updated
footer, and its headless render proof in the same change.

Own ONLY `src/tuiDashboard.tsx` and `test/tuiDashboard.render.test.tsx`.
`pure-timeline-grouping` (0102) must land first; no other task is a prerequisite.
All displayed plan sources use the same tree: published plans, pending planning
batches, and legacy drafts must receive the same Timeline child behavior.

Non-goals: changes to dependency resolution, loader projection, status authority,
checkpoints or persistence, scheduler/factory behavior, routes, commands, keymap
layers, mouse/scroll behavior, other UI, dependencies, versions, configuration,
models, or any other files; specifically do not edit `src/dashboard.ts`,
`test/dashboard.test.ts`, `src/dashboardWaves.ts`, `test/dashboardWaves.test.ts`,
or `test/dashboardFeasibility.test.ts`.

## Prerequisite interface

Consume the additive API from `src/dashboardWaves.ts` directly:
`timelineView(tasks, width)` returns `TimelineView { mode, subtitle, header,
grouped, groups: TimelineGroup[] }`; each group is `{ key, label, rows }`.
Rows are existing `WaveRow` objects carrying `task`, `wave`, `reasons`, `label`,
`bar`, and `line`, ordered by ascending waves then unresolved occurrences.
`WaveTask` now accepts optional `workstream`. For nonempty input the subtitle is
exactly `Timeline — logical order, not elapsed time`; empty input has no groups.
Group keys are collision-free JSON descriptors, not display labels.

Trust 0102's grouping, ordering, labels, and whole-plan geometry; do not cast,
adapt away information, re-derive groups, duplicate dependency resolution, call
`layoutTaskWaves`, or resolve a group/visible subset. Separate resolved and
unresolved rows for rendering using their existing `reasons` arrays, preserving
each subsequence; this is presentation, not another graph computation.

## Settled tree, state, and width decisions

Keep this constants pin verbatim (0101 machine-reads this committed packet):

```ts
const TIMELINE_ROW_INDENT = "  "
const TIMELINE_ROW_NAME = "Timeline"
const WORKSTREAM_ROW_INDENT = "    "
const TIMELINE_GROUP_HEADER_TEMPLATE = "{marker} {label} · {count} {taskWord}"
const TIMELINE_GROUP_MARKER_EXPANDED = "▾"
const TIMELINE_GROUP_MARKER_COLLAPSED = "▸"
```

- Extend `TreeItem` with `timeline` carrying only `planIndex`, and `workstream`
  carrying `planIndex` and `groupIndex`. Keep file indices unchanged.
- Compute ONE reactive memo of per-plan views:
  `plans().map((plan) => timelineView(plan.tasks, detailContentWidth(props.panelWidth)))`.
  Share that memo between flattening/sidebar options and detail rendering;
  thread its accessor through the existing helpers as needed, without another
  resolution path or per-group recomputation.
- `flattenTree(plans, expanded, timelineExpanded)` uses those shared views to
  yield each plan row, then, only when the plan is expanded: exactly one Timeline
  row FIRST, its workstream rows if grouped and the Timeline node is expanded,
  then the original file rows. Empty and flat plans still get a Timeline row.
  Extend selection and reload clamping to this same flattened tree, including
  current Timeline expansion and group counts; retain existing clamp and
  parent-jump semantics rather than clamping against the old file-only tree.
- Keep `expanded` as plan slugs. Add `timelineExpanded: string[]`, initially
  empty, for expanded Timeline sidebar nodes; add `collapsedWorkstreams:
  string[]`, initially empty, so every detail group defaults expanded.
  A small named helper composes the collapse key from the plan slug, exactly
  one NUL character (`"\u0000"`), and `group.key`. Do not key by label or index.
  Refresh must not reset these signals; vanished-group keys are inert and keys
  never apply to another plan. Sidebar expansion and detail visibility are
  independent: hiding sidebar children must not clear group collapse state.
- Timeline row name is `  Timeline` in flat mode, otherwise `  ▸ Timeline` or
  `  ▾ Timeline` according to node expansion. Description is the task count:
  `1 task` or `N tasks`. Workstream row name is four spaces plus `group.label`,
  description exactly `Workstream`, with the same group order as the detail.
  Apply `truncateLabel` with the existing sidebar label limit to row names,
  including workstreams; keep existing plan/file row rendering unchanged.
- Leave `dashboardSidebarWidth`, `dashboardLabelLimit`, `detailContentWidth`,
  their constants, and layout minima/padding unchanged. Full terminal widths
  40 and 55 leave respectively 9 and 24 nested detail columns (sidebar minimum
  28, detail padding 3); terminal width 24 clips the detail completely.
  A four-wave chart requires 25 detail columns, so 55 must use compact mode.
  The minimum sidebar label budget is 23; the pinned Timeline name fits, as
  does `    No workstream`. The minimal fallback group header occupies 24
  columns and fits the 55-column terminal's detail viewport exactly.
  Longer strings may wrap/truncate as the existing components permit; do not
  promise full visible lines in nine columns or any detail pixels at width 24.
  Add no row, group, wave, or task-count cap.

## Settled keyboard behavior

Keep command ids, bindings, and the single keymap layer; all expand/toggle and
collapse controls are enabled only when `focusedPane() === "plans"`.
Right/enter are enabled for plan, Timeline, and workstream rows, not file rows.

| Selected row | Right / enter | Left |
| --- | --- | --- |
| Plan | Expand plan, never toggle it closed. | Existing behavior: collapse expanded plan, otherwise close. |
| Timeline | Add its slug to `timelineExpanded` if absent (expand-only). | If expanded, remove its slug and keep selection; otherwise select its parent plan. |
| Workstream | Toggle ONLY its collapse key: remove when present, otherwise add. | Select its parent Timeline row, without changing visibility. |
| File | No expansion action. | Keep the existing parent-plan jump and plan-collapse behavior. |

A group toggle never removes its sidebar row. Preserve up/down wrapping, tab
focus switching, i/s/r/escape/q, `startDashboardRun`, `requestDashboardStop`,
`refuseRun`, `runSessionId`, and `DASHBOARD_REFRESH_INTERVAL_MS` (2000).
`current()` continues resolving every row's owner through `planIndex`, so run
and stop keep the same availability and lifecycle behavior from new rows.

## Settled detail and footer composition

- `dashboardDetail` retains exact loading/error/no-plan strings and file-only
  Markdown (including empty-file fallback). Plan selection retains the existing
  metadata lines/fallbacks: title, Plan, optional Planning branch/Approve,
  Status, Execution, Progress, and Outcome omitted when it is `—`.
  Timeline or workstream selection returns exactly `# Timeline` instead.
- In `DashboardDetailPane`, Scope Markdown renders ONLY on plan-row selection,
  retaining scope trimming and `No PLAN.md available.` fallback. The overview
  has no `## Tasks`, chart, subtitle, or empty-tasks message. File selection has
  only file Markdown. Timeline/workstream selection has only its heading and
  chart; empty tasks render exactly `No task packets found.` in `theme.fg`
  after the heading, with no subtitle/header/group invented.
- Rename `DashboardTaskWaves` (for example, `DashboardTimeline`) and make it
  consume the memoized view rather than calculate one. Render nonempty subtitle
  and header in `theme.muted`. In grouped mode each group starts with
  `${marker} ${label} · ${count} ${taskWord}` in `theme.accent`, count equal to
  all `group.rows.length`, `taskWord` equal to `task` only for count 1, otherwise
  `tasks`; marker is `▾` expanded or `▸` collapsed. Collapsed groups render ONLY
  that header. Expanded groups render resolved rows then, when present, one
  `Unresolved` marker and their unresolved lines in `theme.warning`.
- Flat mode has no group header: render the single fallback group's resolved
  rows then its optional warning-colored `Unresolved` block, as today.
  Chart rows retain the `theme.fg` label span and status-colored bar span using
  `row.bar.slice(row.label.length)` because the label already consumed its
  columns; compact rows retain the status-colored complete `row.line`.
  Keep exactly six palette entries: todo muted, in_progress accent, in_review
  info, done success, failed error, unknown warning; add no theme tokens.
- Footer text becomes exactly:
  `↑↓ navigate · →/enter expand/toggle · ← collapse/close · tab details · i run/resume · s stop · r refresh · esc/q close`.
  This is the only footer change.

## Focused headless render proof

Update the existing harness, not a replacement mock renderer: retain its
active-runtime regression, fixed renderer sizes, bounded `waitFrame` settling
without sleeps, `occurrences` helper, theme-shaped token mocks, 2000 ms
interval proxy with captured tick, and command-capture map. Extend capture to
record each command's `enabled` closure and expose assertions against its live
value; invoking `run` alone does not prove availability. Extend the fixture
builder for optional workstreams and multiple plans, and session status mocks
for running-checkpoint cases. Fixtures stay isolated under task-private
`~/.cache` TMPDIR with `afterEach` disposal, mock restoration, and cleanup.
Update `SUBTITLE` and `FOOTER` to the exact new strings and assert them verbatim
at wide width. Preserve every meaningful old assertion by moving chart checks
to Timeline navigation rather than dropping them.

Use these named tests (retain existing names where unchanged, add helpers and
additional cases as needed):

| Test name | Required observations |
| --- | --- |
| `dashboard markdown renders using the active OpenTUI runtime` | Preserve real Markdown rendering and exact footer; overview shows metadata and Scope, never Tasks heading, subtitle, W-number, or empty-tasks message. Assert unchanged metadata/fallback behavior, including omitted `—` Outcome. |
| `Timeline first child renders six glyphs and waves without overview content` | Expand plan, navigate once to Timeline; assert ordered heading rendered from `# Timeline`, exact subtitle, W1..W6, then all six task rows exactly once and all six glyphs. No Scope, scope body, or metadata. Verify one Timeline child before files, including flat plans. |
| `grouped Timeline preserves deterministic headers and unresolved occurrences` | Use named groups with code-unit-distinct ordering (for example B before a), fallback last, cross-group dependencies, and unresolved occurrences. Assert exact group headers/count pluralization, row ordering within each group, global wave header, exact reason strings, and one Unresolved marker per group with unresolved rows; every input row occurrence appears exactly once. Retain all existing duplicate-id/unknown-dependency/cycle/ambiguous-dependency/upstream-unresolved assertions, including flat mode's single marker. |
| `workstream toggles conserve rows independently of Timeline sidebar expansion` | Groups start expanded. Exercise both right and enter on workstream rows: collapse hides only that group's row lines, keeps its count/header and sidebar row, and preserves global geometry/reasons; toggling restores each occurrence exactly once. Left selects Timeline; right/enter expand its sidebar children, left hides them while keeping Timeline selected, next left selects plan. Re-expanding the node preserves the group's visibility state. Assert expand/toggle/collapse enabled closures false in details focus and restored after tab back; retain file and plan navigation behavior. |
| `same-named workstreams stay isolated across plans and refresh` | Two plans share workstream names: collapse one group, select the other plan's Timeline and observe its group expanded. One captured poll tick preserves each plan's independent collapse state; expanding the original restores all its rows once. |
| `long workstream sidebar names truncate exactly once at the minimum label budget` | Discharge the render-proof assignment recorded by `timeline-baseline-witness` (0101): use the real renderer at `NARROW_WIDTH` 40, not `WIDE_WIDTH` 180, and expand the plan and its Timeline node so both workstream sidebar rows are visible. From the unchanged constants/formulas in `src/tuiDashboard.tsx`, name `MIN_SIDEBAR_WIDTH = 28`, `SIDEBAR_LABEL_PADDING = 5`, `SIDEBAR_LABEL_MIN_WIDTH = 12`, and `MIN_SIDEBAR_LABEL_LIMIT = Math.max(SIDEBAR_LABEL_MIN_WIDTH, MIN_SIDEBAR_WIDTH - SIDEBAR_LABEL_PADDING)` (23); the sidebar is at its 28-column minimum at width 40 and fully rendered. Name `GROUP_LABEL_LIMIT = 26` from `src/dashboardWaves.ts`, `LONG_WORKSTREAM_LENGTH = GROUP_LABEL_LIMIT + WORKSTREAM_ROW_INDENT.length` (30), and `LONG_WORKSTREAMS = ["A".repeat(LONG_WORKSTREAM_LENGTH), "B".repeat(LONG_WORKSTREAM_LENGTH)]`; create one task per workstream, using unrelated short task ids/titles. Derive each expected group label as `truncateLabel(rawWorkstream, GROUP_LABEL_LIMIT)`, full sidebar name as `WORKSTREAM_ROW_INDENT + group.label`, and expected sidebar name as exactly `truncateLabel(WORKSTREAM_ROW_INDENT + group.label, MIN_SIDEBAR_LABEL_LIMIT)`. Assert each full name exceeds the limit, the two expected names are distinct, and each expected name ends in `…` and has exactly 23 Unicode code points: the first limit-minus-one original code points plus `…`, per `truncateLabel` in `src/dashboardWaves.ts`. After bounded `waitFrame` settling, assert `occurrences(frame, expectedName) === 1` for each group and `occurrences(frame, fullName) === 0` for each untruncated name; missing sidebar truncation must fail these regression needles. Assert exactly two `Workstream` descriptions and the Timeline description `2 tasks`: exactly one truncated sidebar row per group, no overflow, no duplication, count still exact. These ASCII-plus-ellipsis needles fit the fully rendered sidebar; neither the ellipsis-terminated truncated sidebar name nor the longer untruncated name can occur in detail content, whose 26-truncated group labels wrap inside the nine-column detail viewport. Require no complete detail header, subtitle, or footer at this width, and preserve the existing width-40/55 cases unchanged. |
| `panel width reactively changes chart to compact without new state` | Navigate to Timeline before resizing; keep chart-to-compact row-conservation assertions. New subtitle exists for nonempty compact views too: narrow frames need not contain its full contiguous string because it wraps. Do not treat clipping/wrapping as removal of the subtitle. |
| `captured dashboard poll updates a rewritten checkpoint stage` | On Timeline, rewrite develop to review, invoke one captured tick, assert new stage once with review glyph, old stage absent. Keep stage/status precedence assertions. |
| `broken YAML retains filename-stem id and filename title` | On Timeline retain `0-packet: 0-packet.md` exactly once and unknown glyph. |
| `expanded plan document and packet remain file-only Markdown` | Navigate past the new Timeline child to existing document/packet rows; retain file heading/body assertions and absence of subtitle/W1/chart, Scope composition, and metadata. |
| `run and stop availability follows the owner from every tree row kind` | Assert captured run enabled closures true on plan, Timeline, workstream, and file rows. With a running checkpoint and matching running session mock, assert stop enabled on all four, particularly Timeline/workstream; without a running checkpoint assert stop disabled, particularly both new kinds. Do not start real sessions or execute lifecycle actions to test availability. |
| `compact panel at width 40 retains each wrapped row segment once` | Real renderer width 40, select Timeline; preserve the six existing segments for two rows, each exactly once, permitting wrapping in nine detail columns. |
| `compact panel at width 55 retains all four dependency rows once` | Real renderer width 55, select Timeline; keep all four complete compact row strings exactly once in the 24-column detail viewport. |
| `terminal width 24 preserves sidebar clipping without a detail viewport or crash` | Real width 24, expand/navigate to Timeline and retain sidebar/footer visibility, single slug occurrence, no visible detail/chart rows, and no crash. Do not substitute a wide renderer with small panelWidth. |
| `empty plan Timeline shows the exact empty message` | Expand empty plan and select first child; heading then exactly `No task packets found.`, no metadata/Scope, no invented subtitle or chart. |

For wide assertions count distinctive full row labels/lines, not ids alone;
sidebar packet filenames and workstream names must not produce false counts.
Use fixtures small enough that all asserted rows fit the fixed-height viewport.
For narrow assertions use the existing wrapped segments where necessary; the
full subtitle/footer are asserted verbatim at wide width, not impossibly within
the clipped terminal. Check the Markdown heading through real rendered output,
which need not retain the literal Markdown `#` syntax.

## Execution and proof authority

These are future acceptance instructions, not a requirement for new APIs or
tests to exist during planning. The plan's baseline `render-baseline` exercises
the existing native Solid/OpenTUI renderer, select options, Markdown, commands,
and interval proxy; `timeline-witness` independently checks source/packet width
arithmetic. Approval and implementation preflight execute those approved
witnesses; review consumes their actual host output, not table presence alone.

Before workers start, host/authorized architects own dependency readiness:
if `node_modules` is missing, authorized setup is `bun install` without version
or dependency changes. Verify consumed paths against installed
`@opencode/theme` types before implementation: `text.base`, `text.muted`,
`text.feedback.{success,error,warning,info}.base`, `hue.accent[400]`, and the
existing background/Markdown/syntax paths. Keep typed `satisfies` token mocks;
do not hide a mismatch behind casts or invent tokens. A missing documented
token is an explicit blocker. Use only documented OpenCode V2 and installed
OpenTUI/Solid APIs; do not patch OpenCode or use private APIs.

Developer/reviewer roles read/search/edit and request `timeline-render` through
`makina_verify`: exact approved command `bun test test/tuiDashboard.render.test.tsx`,
automatically task-scoped. Expected output is passing named tests above and
all preserved render regressions, zero failures, successful exit. They have NO
raw shell, including Git reads/writes, installation, memory checks, or
interpreter workarounds. Host/authorized architects own integration checks:
`bun run check`, `bun run test` (coverage wrapper, at least 80% aggregate
function AND line coverage), and `bunx --no-install tsc --noEmit`; these are
not task checks or developer steps.

The authorized execution owner uses bounded commands and private TMPDIR under
`~/.cache` with cleanup, checks `free -h` and `swapon --show` before
memory-intensive verification, and keeps this heaviest focused render proof
sequential with other expensive jobs. Do not record transient checkout/scratch
paths as durable proof. If takeover is needed, the authorized architect edits
only these same two files and obtains the same approved focused host proof;
diagnostic summaries cannot replace that proof or weaken acceptance. The host
owns commits; workers issue no Git write commands.

Match explicit `.ts` imports, two-space indentation, semicolons only as needed,
small functions, named numeric constants, and meaningful JSDoc; no lint
suppressions or unrelated edits.

**Steps:**

1. Read the landed 0102 API and the two owned files end to end; trace selection,
   reload clamping, existing file-left behavior, and the harness's captured
   commands/tick, and confirm authorized setup and installed token contracts.
2. Add the shared per-plan view memo, tree variants, sidebar rows, and independent
   state/key helper; thread the same views and expanded tree through selection,
   reload clamping, and the settled keyboard truth table.
3. Move composition to the dedicated Timeline page, rendering supplied groups
   and rows without graph recomputation; retain metadata/Scope only on overview,
   file-only browsing, status colors/offset slicing, and exact footer text.
4. Extend the existing headless harness and implement all named acceptance cases
   above together, preserving the active-runtime, isolation, bounded settling,
   polling, row-conservation, and narrow-width assertions.
5. Review only the owned changes for the settled contracts and preserved
   lifecycle/focus/navigation surfaces; request `timeline-render` through
   `makina_verify`, fix in-scope failures, and supply actual host proof for
   independent review, never substituting inspection for execution.

- **Done when:** The approved focused headless render proof `bun test test/tuiDashboard.render.test.tsx` passes all named overview-without-chart, Timeline-page, grouped-ordering, independent-toggle, isolation-and-refresh, long-workstream-sidebar-truncation, preserved-behavior, run/stop-availability, narrow-width/clipping, empty-plan, and exact-footer assertions above with every row occurrence conserved exactly once when expanded, and owned-file review confirms only tree/detail/footer surfaces changed while file browsing, navigation, focus, polling, and lifecycle actions remain intact — proving [INV-2, INV-4, INV-5, INV-6, INV-7].
