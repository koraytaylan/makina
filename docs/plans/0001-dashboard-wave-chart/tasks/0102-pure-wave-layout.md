---
id: pure-wave-layout
title: Add the pure dependency-wave layout module
workstream: "0100"
kind: task
depends_on: []
gated: false
touches: [src/dashboardWaves.ts, test/dashboardWaves.test.ts]
status: done
merged_as: "aa63022879a894a3e6c3bd831e19332065717a63"
checks:
  - name: wave-layout
    command: bun test test/dashboardWaves.test.ts
---

# Add the pure dependency-wave layout module

## Outcome and ownership

Create one pure, deterministic, no-I/O module that turns task rows and one content
width into the complete ready-to-render dependency-wave view, together with its
tests. Own only the new `src/dashboardWaves.ts` and
`test/dashboardWaves.test.ts`. There are no prerequisites: this task runs safely
in parallel with `project-task-dependencies`, whose files are disjoint.

Declare the narrow structural `WaveTask` input locally; do not import
`DashboardTask`. Later projection and composition satisfy it structurally.
Status normalization remains the loader's responsibility: `normalizeTaskStatus`
in `src/plan.ts` already maps `planned` to `todo`; do not add a seventh status or
another normalization path. Rendering, theme colors, panel-width acquisition,
and the empty-tasks message belong to composition, not this module.

## Fixed public contract

The module's only import is:

```ts
import type { TaskStatus } from "./types.ts"
```

Export exactly the following named contracts, adding meaningful JSDoc to all
exported members (including explanations of non-obvious field semantics):

```ts
export type WaveStatus = TaskStatus | "unknown"
export const UNRESOLVED_REASONS = ["duplicate-id", "unknown-dependency", "ambiguous-dependency", "cycle", "upstream-unresolved"] as const
export type UnresolvedReason = (typeof UNRESOLVED_REASONS)[number]
export const WAVE_STATUS_GLYPHS: Record<WaveStatus, string> = { todo: "░", in_progress: "▓", in_review: "▒", done: "█", failed: "×", unknown: "?" }
export interface WaveTask { id: string; title: string; status: WaveStatus; stage?: string; dependsOn: string[] }
export interface WaveRow { task: WaveTask; wave?: number; reasons: UnresolvedReason[]; label: string; bar: string; line: string }
export interface TaskWaveView { mode: "chart" | "compact"; subtitle: string; header: string; waves: WaveRow[][]; unresolved: WaveRow[] }
export function layoutTaskWaves(tasks: readonly WaveTask[], width: number): TaskWaveView
export function truncateLabel(value: string, limit: number): string
```

The code block pins names and types, not single-line formatting; implement in
the repository's normal formatted style. Geometry constants are internal, not
additional exports.

- `WaveStatus` has exactly six values. Preserve `WaveRow.task` as the exact input
  object, never a copy or an id-keyed replacement.
- `wave` is zero-based and defined exactly when `reasons` is empty. Reasons are
  a unique subset of `UNRESOLVED_REASONS`, emitted in that fixed order.
- `waves[0]` is W1; wave groups increase by depth, preserving input order within
  each group. `unresolved` preserves input order. Keep every input occurrence.
- Compose the raw label as `id + ": " + title`, adding `" (" + stage + ")"` when
  the optional stage is present, then truncate/pad for the chosen mode.
- `bar` contains chart alignment spaces followed by repeated status glyphs for
  resolved chart rows only; otherwise it is `""`. `line` is composed in both
  modes, for every row, including unresolved chart rows.

## Resolution decisions

Operate on rows, not an id-keyed row store: count id multiplicity across the
entire input list and retain every row, including distinct rows sharing an id.
A frequency/index lookup may assist edge resolution but must never replace the
row list or implement first-wins selection. Treat ids and dependency strings as
opaque, including empty strings; repeated dependency strings do not duplicate
reasons or rows. Do not mutate tasks, their arrays, or the input list.

Every repeated-id row gets `duplicate-id`. A dependency naming no row adds
`unknown-dependency`; one naming multiple rows adds `ambiguous-dependency`, with
no selected target. Resolve unique, present targets using an explicit in-progress
set so self-dependencies and cycles terminate: a row whose own chain revisits an
in-progress row gets `cycle`. Rows with unique, present dependencies that
transitively depend on undefined-wave rows get `upstream-unresolved`. Collect
co-occurring reasons, without duplicates, in the fixed public order; inspect all
dependencies rather than short-circuiting after the first failure. Ensure final
reason propagation is deterministic rather than dependent on partial traversal
results or a premature cached wave.

Only rows with no reasons receive a wave: zero for no dependencies, otherwise
one plus the maximum prerequisite wave, so the longest prerequisite chain wins.
Never fabricate valid ordering for unresolved rows; never use workstream, status,
time, duration, or ETA as ordering input. Keep traversal and grouping state local
to each call; no caches or shared mutable resolution state.

## Geometry and strings

Normalize first: `w = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1`.
Derive every geometry decision from `w`. Use named internal constants
`WAVE_COLUMN_MIN = 3`, `WAVE_COLUMN_MAX = 6`, `LABEL_COLUMN_MIN = 12`,
`LABEL_GUTTER = 1`, and `COMPACT_LABEL_LIMIT = 26`.

Chart mode holds exactly when `waveCount > 0` and
`w >= LABEL_COLUMN_MIN + LABEL_GUTTER + waveCount * WAVE_COLUMN_MIN`.
Otherwise use compact mode, including all-unresolved input. In chart mode:

- `waveColumnWidth = clamp(floor((w - LABEL_COLUMN_MIN - LABEL_GUTTER) / waveCount), WAVE_COLUMN_MIN, WAVE_COLUMN_MAX)`.
- `labelWidth = w - LABEL_GUTTER - waveCount * waveColumnWidth`.
- Subtitle is exactly `Dependency waves — logical order, not elapsed time`.
- Header is `" ".repeat(labelWidth + LABEL_GUTTER)` followed by W1 through Wn,
  each `padEnd`'d to `waveColumnWidth`, including the final column's spaces.
- Chart labels truncate to `labelWidth`, then `padEnd(labelWidth)`; compact
  labels truncate to `COMPACT_LABEL_LIMIT` without padding.
- Resolved chart bars are `" ".repeat(offset) + WAVE_STATUS_GLYPHS[status].repeat(waveColumnWidth)`,
  where `offset = labelWidth + LABEL_GUTTER + wave * waveColumnWidth`.
  Every other bar is the empty string.
- In both modes resolved lines are `"W" + (wave + 1) + " · " + label + " [" + status + "]"`;
  unresolved lines are `"! " + reasons.join(", ") + " · " + label + " [" + status + "]"`.

Compact subtitle and header are empty. Empty input returns
`{ mode: "compact", subtitle: "", header: "", waves: [], unresolved: [] }`,
not a message. Guard the zero-wave case before division; never produce negative
repeat counts or offsets. There is no task-count or wave-count cap; a deep graph
falls back to compact mode when its columns do not fit.

Match the code-point-aware sidebar precedent `compactLabel` in
`src/tuiDashboard.tsx` exactly for `truncateLabel`:

```ts
const chars = [...value]
return chars.length <= limit ? value : `${chars.slice(0, limit - 1).join("")}…`
```

Do not substitute UTF-16 slicing or a different ellipsis. Geometry supplies
positive label limits; the exported helper follows the pinned expression rather
than introducing a separate clamping policy.

## Required tests

Use Bun's test runner with pure, offline, deterministic fixtures and exact-string
assertions, not shape-only checks. Keep fixtures and named expected values in
`test/dashboardWaves.test.ts`.

- Chains, parallel branches, and unequal-depth joins: assert exact ordered wave
  groups and W1..Wn header labels, proving the longest prerequisite chain wins.
- Fixed empty, all-resolved, all-unresolved, and mixed inputs: assert
  `waves.flat().length + unresolved.length === tasks.length`, with every input
  row object appearing exactly once by identity; assert order within groups and
  unresolved output. Include distinct objects with the same id, not just equal
  strings in expected output.
- Two distinct same-id rows both stay visible with `duplicate-id`; a third row
  referencing that id gets `ambiguous-dependency`. Cover missing targets,
  self-loops, two-node cycles with `cycle`, transitive upstream blocking, and
  multiple co-occurring reasons with exact stable arrays and unresolved lines.
  Assert `wave === undefined` exactly when reasons are non-empty. Include repeated
  dependency strings to prove reason deduplication, and verify mixed failures do
  not disappear through early returns.
- Assert all six exact glyph mappings and composed labels/lines, including a
  stage suffix and chart label padding. For a small known graph at width 63,
  assert the entire literal header, subtitle, and every bar's exact leading
  spaces and glyph repetition; do not compute expected strings by calling the
  implementation under test.
- Exercise the exact chart-fit threshold and one below, all-unresolved compact
  mode, widths 0, 1, negative, fractional, `NaN`, positive infinity and negative
  infinity, and a 20-wave chain that deterministically falls back to compact
  mode at a width where it cannot fit. Assert normalization-equivalent widths
  return equal views, with no throws or negative offsets.
- Assert exact compact resolved/unresolved lines, the full empty output,
  repeat-call deep equality, and non-mutation (freeze fixtures and dependency
  arrays where useful). Test `truncateLabel` at and past the limit, including
  supplementary Unicode code points and the exact `…` ellipsis.

## Execution boundaries and proof

No JSX, theme access, signals, caches, loader coupling, filesystem, network,
timers, randomness, `Date`, timing persistence, scheduler or status authority.
No edits outside the two owned files, lint suppressions, unexplained magic
numbers, version/dependency/config/model changes, or Git write commands; the host
owns commits. Follow explicit `.ts` imports, two-space indentation, semicolons
only as needed, small functions, named constants, and meaningful JSDoc.

After completing this related implementation-and-test group, run the focused
proof once: `bun test test/dashboardWaves.test.ts`, followed by required group
checks `bun run check`, `bun run test` (at least 80% aggregate function and line
coverage), and `bunx --no-install tsc --noEmit` at their authorized scope.
Factory developer/reviewer roles request configured lightweight task checks
through `makina_verify`, never raw shell; host/authorized architects own full
integration checks. If the approved task proof is unavailable, report a blocker
rather than weakening assertions or bypassing role authority. A fresh worktree
without `node_modules` may obtain dependencies through the sanctioned
`bun install` without version or dependency changes, via an authorized actor.

Use task-private `TMPDIR` under `~/.cache` and clean it afterward; check `free -h`
and `swapon --show` before memory-intensive verification, using the authorized
host when role restrictions apply. Run bounded commands sequentially and respect
workspace memory thresholds. Record actual check outcomes, never transient
worktree or scratch paths as durable evidence. Planning requires structural
validation now, not product code or product proofs before implementation.

**Steps:**
1. Read `CONTRIBUTING.md`, this plan's `PLAN.md` and `ARCHITECTURE.md`, and the
   relevant `TaskStatus`, `DashboardTask`, `normalizeTaskStatus`, and
   `compactLabel` definitions; create only the two owned files with the exact
   public contracts and internal named constants.
2. Implement row-preserving dependency resolution, fixed ordered reasons,
   cycle termination and unresolved propagation, then longest-chain wave grouping;
   add graph, identity conservation, and failure-policy tests alongside it.
3. Implement normalized-width geometry, code-point truncation, exact labels,
   glyphs, bars, header, subtitle and lines for both modes; add exact-string,
   threshold, degenerate-width, and deep-chain tests.
4. Complete empty-input, six-status, stage, Unicode, non-mutation and repeated-call
   determinism tests; review the only-import rule, exports, purity and owned diff.
5. Request the focused proof and required group checks once through the authorized
   verification path, resolve failures within ownership or report a concrete
   blocker, and report actual outcomes to the host without Git writes.

- **Done when:** [INV-1, INV-2, INV-3, INV-6, INV-8] The authorized `bun test test/dashboardWaves.test.ts` proof passes exact-string, graph-resolution, identity-conservation, normalized-width and determinism assertions above against the pinned pure API, with every input row preserved exactly once, only reason-free rows assigned longest-chain waves, and the required group checks passing at their authorized scope.
