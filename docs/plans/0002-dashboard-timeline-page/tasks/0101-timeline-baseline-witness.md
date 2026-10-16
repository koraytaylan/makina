---
id: timeline-baseline-witness
title: Add baseline feasibility witnesses for the Timeline page budgets
workstream: "0100"
kind: task
depends_on: []
gated: false
touches: [test/dashboardFeasibility.test.ts]
status: done
merged_as: "9998aa55877ca8a20a2a3de483f5de836eed158e"
checks:
  - name: timeline-feasibility
    command: bun test test/dashboardFeasibility.test.ts
---

# Baseline Timeline budget witnesses

## Outcome and ownership

Extend only `test/dashboardFeasibility.test.ts` with executable, source-reading
feasibility witnesses for the Timeline sidebar labels and minimal group header;
the witnesses and their assertions are this task's single implementation outcome.
Preserve every existing declaration, helper, and all three existing 0001 tests
byte-for-byte, including their reads of
`docs/plans/0001-dashboard-wave-chart/tasks/0102-pure-wave-layout.md`.
Add separate declarations/helpers and tests; reuse the existing `numeric()` and
`contentWidth()` helpers without changing them.

There are no task prerequisites: this task has no interface dependency on
`pure-timeline-grouping` or `timeline-detail-page` and may run in parallel with
the former. The approved plan packets are read-only inputs, not future product
implementations. Every new witness must pass on baseline before any feature code
of this plan lands. Do not import or execute product modules, render UI, or require
future exports: read repository text files and perform deterministic arithmetic
only, offline, with no filesystem writes.

## Witness specifications

Read numeric declarations from actual baseline source, not duplicate packet
values: `SIDEBAR_MIN_WIDTH`, `SIDEBAR_MAX_WIDTH`, `SIDEBAR_WIDTH_RATIO`,
`SIDEBAR_LABEL_MIN_WIDTH`, `SIDEBAR_LABEL_PADDING`, and `DETAIL_PADDING` in
`src/tuiDashboard.tsx`, plus `COMPACT_LABEL_LIMIT` in `src/dashboardWaves.ts`.
Reuse the existing extracted sidebar values and scrollbox padding values;
add extractions only for constants not already read. Assert sidebar minimum
28 columns, detail padding 3 columns, and `DETAIL_PADDING === left + right`
(the actual scrollbox padding is 2 + 1 columns).

Read the pinned constants blocks in these committed packets, preserving whitespace
inside quoted strings exactly:

| Read-only packet | Required pin | Exact value |
| --- | --- | --- |
| `docs/plans/0002-dashboard-timeline-page/tasks/0201-timeline-detail-page.md` | `TIMELINE_ROW_INDENT` | `"  "` (2 spaces) |
| same packet | `TIMELINE_GROUP_MARKER_COLLAPSED` | `"▸"` |
| same packet | `TIMELINE_ROW_NAME` | `"Timeline"` |
| same packet | `WORKSTREAM_ROW_INDENT` | `"    "` (4 spaces) |
| `docs/plans/0002-dashboard-timeline-page/tasks/0102-pure-timeline-grouping.md` | `TIMELINE_UNGROUPED_LABEL` | `"No workstream"` |

Use an anchored constant-declaration extraction from each packet's constants
block, not a match against incidental explanatory prose; assert each extracted
string equals its pinned value. A missing pin must throw an explicit error naming
that pin (for example, `Missing Timeline pin: TIMELINE_ROW_NAME`), never supply a
default, skip a test, or silently accept an empty capture. Missing files also fail
the proof. For these fixed strings every character occupies one terminal column,
so string lengths give the column counts; do not generalize this assumption to
arbitrary workstream strings or add a product Unicode-width policy.

Add exactly these three named tests, with named numeric constants for expected
counts and meaningful assertions rather than unexplained numeric literals:

- **`Timeline sidebar row names fit the minimum-sidebar label budget`**:
   derive the label budget as
   `max(SIDEBAR_LABEL_MIN_WIDTH, SIDEBAR_MIN_WIDTH - SIDEBAR_LABEL_PADDING)`
   = `max(12, 28 - 5)` = **23 columns**. Construct the collapsed grouped row
   from `TIMELINE_ROW_INDENT + TIMELINE_GROUP_MARKER_COLLAPSED + " " + TIMELINE_ROW_NAME`:
   `2 + 1 + 1 + 8` = **12 columns**. Construct the fallback row from
   `WORKSTREAM_ROW_INDENT + TIMELINE_UNGROUPED_LABEL`: `4 + 13` =
   **17 columns**. Assert both exact lengths and that each is at most the
   23-column budget, proving both fit untruncated.
- **`Timeline workstream rows require truncation at the compact label limit`**:
   extract and assert `COMPACT_LABEL_LIMIT` = **26 columns** for the fixed
   one-column-character boundary fixture. Assert the extracted workstream indent
   has length **4 columns**, and `4 + 26 = 30 columns > 23 columns`.
   This proves a truncation boundary exists; it does not require all labels to be
   short or pretend that the compact label limit alone fits the sidebar.
   `timeline-detail-page` owns the render proof that sidebar `truncateLabel` is
   actually applied; do not implement or test rendering here.
- **`Timeline minimal group header fits the 55-column terminal detail viewport`**:
   construct `"▾" + " " + TIMELINE_UNGROUPED_LABEL + " · " + "1 task"`.
   Assert its length is `1 + 1 + 13 + 3 + 6` = **24 columns**.
   Reuse `contentWidth(TERMINAL_DETAIL)` and assert it equals **24 detail columns**,
   with `TERMINAL_DETAIL` = **55 terminal columns**, sidebar minimum **28 columns**,
   and detail padding **3 columns**: `55 - 28 - 3 = 24`.
   Assert the header length is at most that detail width (an exact fit), not at
   most the full terminal width. This is the smallest charted detail viewport
   required here, not a claim that every arbitrary group header fits.

Keep the existing witnesses for **40 terminal columns → 9 detail columns** and
**24 terminal columns → entirely clipped detail content** untouched; do not add
impossible visible-content requirements at either boundary. Do not pin source
behavior beyond the named constants or modify product sources or other packets.

## Execution and proof authority

Before workers start, the host/authorized architect ensures dependencies exist;
if `node_modules` is absent, that owner runs `bun install` without version or
dependency changes. That owner provides task-private `TMPDIR` under `~/.cache`,
cleans it afterward, checks `free -h` and `swapon --show` before memory-intensive
verification, and runs expensive jobs sequentially with bounded commands.
Developer/reviewer roles use file tools and request the approved task-scoped
`timeline-feasibility` check through `makina_verify`; they have no raw shell,
Git reads/writes, installation, memory-check, or interpreter workaround authority.

The focused command is exactly `bun test test/dashboardFeasibility.test.ts`;
expected success is exit code zero with the three existing tests and all three
new named tests passing, with no failures or skips. Host/authorized architects
own the plan's integration checks: `bun run check`, `bun run test` (the coverage
wrapper requiring at least 80% aggregate function and line coverage), and
`bunx --no-install tsc --noEmit`; these are not task checks. An authorized architect
takeover uses the same single-file scope, baseline inputs, acceptance, and named
host proof; diagnostic summaries cannot replace a passing proof.

Match the existing style: explicit `.ts` imports if needed, two-space indentation,
semicolons only as needed, small helpers, named numeric constants, and meaningful
JSDoc only where it explains a non-obvious contract. No lint suppressions,
version/dependency/config/model changes, Git commands, or durable evidence links
to transient worktrees or scratch directories.

**Steps:**

1. Read the existing witness file and the named source constants, preserving the
   existing file content; locate the five required pins in the committed packets.
2. Append text reads and fail-loud extraction helpers for the missing numeric
   declarations and exact packet strings, with named expected column counts.
3. Add the three named tests above, reusing `contentWidth()` and asserting the
   exact source/pin values, sidebar budgets, truncation boundary, and header fit.
4. Request `timeline-feasibility` through `makina_verify`; correct only the owned
   test additions until all six named tests pass on baseline, and provide the
   host proof result for independent review without editing product code.

- **Done when:** The approved focused proof `bun test test/dashboardFeasibility.test.ts` exits zero with the three existing 0001 witnesses untouched and the three new named tests passing without skips, reading actual baseline source constants and this plan's committed packet pins to prove the collapsed Timeline row name (**12 of 23 columns**), fallback workstream row (**17 of 23 columns**), mandatory long-workstream truncation boundary (**4 + 26 = 30 > 23 columns**), and minimal group header (**24 of 24 detail columns**, from **55 - 28 - 3** terminal/sidebar/padding columns), before any feature code of this plan exists — proving [INV-7].
