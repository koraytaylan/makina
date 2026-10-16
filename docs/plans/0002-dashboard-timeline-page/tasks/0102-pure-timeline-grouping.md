---
id: pure-timeline-grouping
title: Add the pure Timeline grouping view to the wave module
workstream: "0100"
kind: task
depends_on: []
gated: false
touches: [src/dashboardWaves.ts, test/dashboardWaves.test.ts]
status: done
merged_as: "e4cb2b5e7eb1cc5dd006251fbcb002a6855eb58c"
checks:
  - name: timeline-waves
    command: bun test test/dashboardWaves.test.ts
---

## Outcome and ownership

Add one pure Timeline grouping view: resolve the complete dependency graph once,
then partition its already-resolved rows for workstream presentation, with focused
tests in the same change.

Own only `src/dashboardWaves.ts` and `test/dashboardWaves.test.ts`. There are no
prerequisites: `timeline-baseline-witness` (0101) owns a disjoint file and can run
in parallel. `timeline-detail-page` (0201) consumes the contract below later;
do not edit its files. `src/dashboard.ts` is read-only context: its existing
`DashboardTask` already has optional verbatim `workstream` and is structurally
compatible without a cast, loader change, or adaptation.

Non-goals: UI composition, collapse state, loader changes, dependency resolution
changes, status authority, persistence, versions, dependencies, configuration,
models, and any other file edits.

## Pinned additive contract

Preserve every existing export name, constant, string, declaration body, and
observable `layoutTaskWaves` behavior byte-identically; preserve all existing test
assertions unchanged. In particular, its own subtitle remains exactly
`Dependency waves — logical order, not elapsed time`. The sole permitted change
to an existing declaration is adding `workstream?: string` to `WaveTask`, with
meaningful JSDoc explaining verbatim optional presentation metadata and the
blank fallback. Do not read that field in dependency resolution.

Add the following public API, including meaningful JSDoc on the interfaces,
function, and every exported member:

```ts
/** One presentation partition of the whole-plan resolved rows. */
export interface TimelineGroup {
  /** Collision-free per-plan collapse-state identity; never displayed. */
  key: string
  /** Truncated heading; exactly "No workstream" for the fallback group. */
  label: string
  /** This group's rows: waves ascending (input order within a wave), then unresolved rows in input order. */
  rows: WaveRow[]
}

/** Stateless workstream presentation of a complete plan's dependency layout. */
export interface TimelineView {
  /** Whole-plan geometry mode, identical to layoutTaskWaves at the same width. */
  mode: "chart" | "compact"
  /** Exactly "Timeline — logical order, not elapsed time" for nonempty input; empty string for empty input. */
  subtitle: string
  /** Whole-plan aligned W1..Wn header, identical to layoutTaskWaves at the same width; empty in compact mode. */
  header: string
  /** True exactly when at least one task has a named workstream. */
  grouped: boolean
  /** The full partition in deterministic order; empty for empty input; exactly one fallback group when no workstream is named. */
  groups: TimelineGroup[]
}

/** Resolve the complete plan once, then partition existing rows without mutation or I/O. */
export function timelineView(tasks: readonly WaveTask[], width: number): TimelineView
```

Internal constants pin (keep these exact names and values; task 0101 reads this
packet as baseline evidence and task 0201 consumes the same strings):

```ts
const TIMELINE_SUBTITLE = "Timeline — logical order, not elapsed time"
const TIMELINE_UNGROUPED_LABEL = "No workstream"
```

The module's sole import remains:

```ts
import type { TaskStatus } from "./types.ts"
```

No filesystem, network, timers, random values, `Date`, caches, shared mutable
state, or input mutation; local per-call maps and arrays are permitted. Match
explicit `.ts` imports, two-space indentation, semicolons only as needed, small
functions, named numeric constants, and meaningful JSDoc; no lint suppressions.

## Resolution and grouping decisions

- Call `layoutTaskWaves(tasks, width)` exactly once with the COMPLETE original
  list, including empty input. Only afterward partition its returned rows. Never
  re-resolve, filter the graph by group, or read workstream during resolution.
- Construct the global ordered sequence as
  `[...view.waves.flat(), ...view.unresolved]`: resolved waves ascending, input
  order within each wave, then unresolved rows in input order. Each group's rows
  are the matching subsequence, using those actual `WaveRow` objects without
  copying or altering them. Partition by occurrences, never by task id.
- Absent workstream and any string whose `trim()` is empty use the fallback.
  Every other string is named and used verbatim; `" a"` and `"a"` are distinct.
  Trimming decides fallback only, not identity, ordering, or displayed base.
- Named key: `JSON.stringify({ workstream: raw })`. Fallback key:
  `JSON.stringify({ ungrouped: true })`. These descriptor shapes are collision-free
  for all raw strings, including `"ungrouped"` and `'{"ungrouped":true}'`.
  Keys are never display labels.
- Sort named groups by raw string code units using
  `(left, right) => (left < right ? -1 : left > right ? 1 : 0)`; never use locale
  comparison. Include fallback last only if it has rows.
- `grouped` is true exactly when a named group exists. For nonempty input without
  named workstreams, return exactly one fallback group containing every row;
  this supports the consumer's headerless flat presentation.
- Named labels are `truncateLabel(raw, COMPACT_LABEL_LIMIT)` using the existing
  26-code-point limit (25 original code points plus `…` when truncated).
  Fallback label is exactly `TIMELINE_UNGROUPED_LABEL`.
- Pass through whole-plan `mode` and `header` unchanged. Nonempty input always
  gets `TIMELINE_SUBTITLE`, even in compact mode or when all rows are unresolved.
  Empty input returns exactly
  `{ mode: "compact", subtitle: "", header: "", grouped: false, groups: [] }`.
- Workstream affects presentation membership only, never dependencies, status,
  wave order, geometry, reasons, or the preserved within-group row subsequence.
  Group ordering can reorder the concatenation of groups relative to the global
  sequence; require each group to equal its filtered global subsequence, not an
  impossible global-order equality of the raw group concatenation.

## Focused acceptance cases

Add a `describe("timelineView", ...)` block with these named tests (helpers and
additional cases are welcome; retain every existing assertion):

| Test name | Exact observations required |
| --- | --- |
| `preserves whole-plan geometry and rows before grouping` | Compare chart width 63 and compact width 1 against same-width `layoutTaskWaves`, with cross-workstream longest-chain dependencies, parallel roots, and every unresolved reason. Assert identical mode/header and exact per-group filtered row values: wave, reasons, label, bar, line, and original `task` reference. Include duplicate ids in different groups, ambiguous and unknown dependencies, cross-group cycles and upstream blocking. Changing only workstream must not change those resolution/display fields. |
| `uses one whole-plan layout call before partitioning` | Add an offline source-contract assertion in the test file, reading only `src/dashboardWaves.ts`, that the new `timelineView` body has exactly one direct `layoutTaskWaves(tasks, width)` invocation, before partitioning, with no resolver calls or group-filtered layout calls; pair this with the preceding cross-group behavioral cases. Source reading belongs only in tests, never in the product module. Review the control flow as well; do not mock the module or introduce production instrumentation. |
| `orders verbatim groups with a collision-free fallback last` | Assert exact keys, labels, row identities, and order for `"B"` before `"a"`, `" a"` distinct from `"a"`, named `"ungrouped"`, and the literal string `'{"ungrouped":true}'`; assert their JSON descriptor keys differ from fallback. Absent, empty, and whitespace-only workstreams share exactly one fallback group last. Named-only input has no invented empty fallback group. |
| `conserves every resolved and unresolved occurrence` | Count all rows against inputs by object identity, not id; cover distinct same-id tasks in different groups, repeated occurrences of the same task object, and unresolved rows in their own groups. Every row occurs once in one group, total row count equals input length, and a no-named-workstream fixture has `grouped: false` and one fallback containing the full ordered sequence. |
| `truncates named labels at 26 Unicode code points` | Assert labels at the limit unchanged and over-limit labels exactly 25 original code points plus `…`, including supplementary Unicode code points. Keys retain the full raw value even when labels collide after truncation. |
| `returns exact empty output and Timeline subtitles` | Assert the exact empty object at compact, chart-capable, and non-finite widths; exact Timeline subtitle for every nonempty mode, including all-unresolved input; compact header empty and chart header exactly the whole-plan header. |
| `is deterministic without mutating inputs` | Freeze task objects, dependency arrays, and input array; retain a snapshot. Assert repeat-call deep equality before and after an unrelated call, no mutation, width 22 equal to 22.9 for a three-wave chain, width 21 equal to 21.9, and degenerate widths equivalent to width 1. |
| `accepts existing WaveTask and DashboardTask shapes without casts` | Keep existing no-workstream fixtures type-compatible and assert their fallback behavior; use a type-only `DashboardTask` import in the test and a typed fixture assignable directly to `WaveTask` and accepted by `timelineView`, with no cast or adapter. The integration type gate verifies static compatibility. |

Separate calls to `layoutTaskWaves` allocate separate `WaveRow` objects: compare
their rows by exact value and `row.task` identity, not `WaveRow` identity across
calls. Within one returned Timeline view, assert row object uniqueness and
per-input occurrence counts, including when the same input object occurs twice;
the single-call source contract guards reuse of the actual layout rows.

## Execution and proof authority

These are future executable acceptance instructions; new product APIs and tests
need not exist during planning. The approved baseline `waves-baseline` check is
`bun test test/dashboardWaves.test.ts` on the existing code, proving the source
API and geometry used here: minimum label 12, gutter 1, minimum wave column 3,
compact label 26. Thus three waves fit at detail width `12 + 1 + 3 * 3 = 22` and
not 21. Width here is the supplied nested content width, not terminal width;
this task changes no width wiring, layout minima, or padding and adds no row,
group, task, or wave cap.

Developer/reviewer roles use read/search/edit tools and request `timeline-waves`
through `makina_verify`; its exact approved command is
`bun test test/dashboardWaves.test.ts`, automatically task-scoped. Expected host
output: every pre-existing test and every named Timeline case above passes,
zero failures, successful exit. Review actual checkout-bound host output, not a
worker's diagnostic summary. No raw shell, Git reads/writes, interpreter
workarounds, dependency installation, or memory commands are assigned to these
roles.

Before workers start, the host/authorized architect owns dependency readiness;
if `node_modules` is absent, authorized setup is `bun install` without version
or dependency changes. The host/authorized architect owns the plan's integration
checks `bun run check`, `bun run test` (coverage wrapper requiring at least 80%
aggregate function and line coverage), and `bunx --no-install tsc --noEmit`.
Do not run or repeat those through task checks. Host execution uses bounded,
sequential commands and task-private `TMPDIR` under `~/.cache` with cleanup;
the authorized owner checks `free -h` and `swapon --show` before memory-intensive
verification. Do not record transient checkout or scratch paths as durable proof.
If takeover is required, the authorized architect implements within the same two
owned files and requests the same approved focused proof; diagnosis cannot
replace host proof or weaken scope/acceptance. The host owns commits.

**Steps:**

1. Read the existing wave module and tests, `TaskStatus` in `src/types.ts`, and
   `DashboardTask` in `src/dashboard.ts`; identify the preserved API, row ordering,
   geometry, and sole allowed existing-declaration addition.
2. Add the optional documented field and the pinned new interfaces/constants;
   implement the single whole-plan layout call and local, occurrence-preserving
   partition following every grouping decision above.
3. Add the named focused tests and exact expectations above, preserving every
   pre-existing assertion and checking identity without cross-call row confusion.
4. Review only the owned changes for additive-only compatibility, purity,
   one-call-before-partition control flow, structural loader compatibility, and
   repository style; request `timeline-waves` through `makina_verify`, resolve
   any failure in scope, and provide its actual host evidence for review.

- **Done when:** The approved focused proof `bun test test/dashboardWaves.test.ts` passes with every pre-existing assertion unchanged and all named Timeline tests passing, proving a single complete-plan layout call before partitioning with identical mode/header/row values to `layoutTaskWaves`, every input occurrence conserved exactly once across deterministic code-unit-ordered groups with the verbatim fallback policy, purity and repeat-call determinism, and only the pinned additive API plus optional `WaveTask.workstream` field — proving [INV-1, INV-2, INV-3, INV-8].
