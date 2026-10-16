---
id: project-task-dependencies
title: Project task dependencies into dashboard rows
workstream: "0100"
kind: task
depends_on: []
gated: false
touches: [src/dashboard.ts, test/dashboard.test.ts]
status: done
merged_as: "163ac8b893280c380fcb3fee6587ee8b5e22ca4d"
checks:
  - name: dashboard-projection
    command: bun test test/dashboard.test.ts
---

## Outcome and boundaries

Extend the tolerant, read-only dashboard task projection with existing dependency
and workstream metadata, with implementation and regression tests together.
Own only `src/dashboard.ts` and `test/dashboard.test.ts`; do not change packets,
schemas, checkpoint writers, status authority, layout, rendering, or other files.
No prerequisites: this task may run alongside `pure-wave-layout`, whose narrow
structural `WaveTask` input does not import `DashboardTask`; the later composition
task consumes this projection. Execution concurrency is not a task-count cap.

**Steps:**

1. Read `CONTRIBUTING.md`, `docs/plans/0001-dashboard-wave-chart/PLAN.md`,
   `docs/plans/0001-dashboard-wave-chart/ARCHITECTURE.md`, `src/dashboard.ts`
   (`DashboardTask`, `readTask`, `stageStatus`, `readPlanTasks`), `src/types.ts`
   (`TaskStatus`), `src/plan.ts` (`normalizeTaskStatus`), `src/patterns.ts`, and
   all existing fixtures and exact assertions in `test/dashboard.test.ts`.
   Preserve current fallbacks exactly: a string frontmatter id otherwise filename
   stem via `markdownExtensionPattern`; a string title otherwise the full filename
   including `.md` (not the stem); unsupported status becomes `unknown`, and
   historical `planned` normalizes to `todo`.
2. In `DashboardTask`, immediately after `stage?: string`, add always-present
   `dependsOn: string[]`, followed by optional `workstream?: string`. Give both
   fields JSDoc describing their tolerant projection contracts. In `readTask`,
   use exactly `Array.isArray(frontmatter.depends_on) ? frontmatter.depends_on.filter((entry) => typeof entry === "string") : []`
   for `dependsOn`. Keep every string verbatim, including unknown ids, empty
   strings, duplicate targets, and whitespace-bearing strings; drop only non-string
   entries without replacements. Never validate, trim, deduplicate, resolve, or
   sort dependencies. Include workstream only with a conditional spread when
   `typeof frontmatter.workstream === "string"`, preserving its value verbatim,
   following the optional-stage precedent. Leave the exact status expression
   `publishedStatus === "done" || !runStage ? publishedStatus : stageStatus[runStage]`,
   stage overlay, YAML tolerance, checkpoint isolation, progress counting, file
   listing, and filename-sorted task order unchanged; add no writes or new I/O.
3. Keep every pre-existing test assertion in `test/dashboard.test.ts`, extending
   the strict `toEqual` task-row expectation in
   `lists published and staged plans with task and execution status` with
   `dependsOn: []`, and asserting the same default for metadata-free published
   fixtures; absent workstream must remain absent. Preserve all `test.each` stage
   overlay cases, malformed-checkpoint isolation, stopping live-lock behavior,
   published-done precedence, file-content assertions, and `requestStop` checks.
   Reuse the existing `tmpdir()` fixture and `afterEach` cleanup pattern with
   `MAKINA_DRAFTS_DIR` isolation/restoration. New tests must be deterministic and
   offline, with no models, network, or wall-clock dependence.
4. Add exact-array projection cases through `loadDashboardPlans`: a dependency
   list containing a known id, unknown id, empty string, repeated targets, and
   whitespace-bearing strings stays identical; missing, plain-string, and null
   `depends_on` become `[]`; mixed string/number/boolean entries retain only
   strings in original order. Quote YAML fixture strings to preserve their types
   and whitespace. Assert string workstreams verbatim, including empty and
   whitespace-only strings; missing, numeric, and object workstreams have no own
   `workstream` property, rather than merely an undefined value.
5. Add regression coverage with both fields present for checkpoint stage/status
   overlay and published-done precedence: a published done row with checkpoint
   stage `registered` remains status `done`, stage `registered`, and retains exact
   dependency/workstream metadata and existing progress behavior. Cover malformed
   YAML and historical/missing-metadata packets staying visible with the existing
   id/title/status fallbacks, `dependsOn: []`, and absent workstream. Create task
   files in non-sorted insertion order, including two distinct files sharing a
   frontmatter id but carrying different titles and metadata; assert the complete
   filename-sorted row array and one row per `tasks/*.md` file, so neither duplicate
   row can be collapsed by an id-keyed map.
6. After the related edit group, obtain the focused proof
   `bun test test/dashboard.test.ts`, then required group checks `bun run check`,
   `bun run test` (at least 80% aggregate function and line coverage), and
   `bunx --no-install tsc --noEmit`, once at their authorized scopes as described
   below; inspect the final owned-file changes against the unchanged behavior
   contract and report actual host evidence or a concrete blocker.

## Verification and operating constraints

Factory developer/reviewer roles request configured lightweight task checks by
name through `makina_verify`, not raw shell; the focused dashboard proof must be
covered by an approved task check. Missing approved task proof is a blocker,
never grounds to weaken assertions or change configuration. Host/authorized
architects own full integration checks, including the required group checks
above; task reviewers consume their actual evidence rather than duplicating full
suites. These are future execution instructions, not a requirement that product
implementation or its proofs exist during planning.

If a fresh task checkout lacks `node_modules`, have the authorized host/architect
use `bun install` without version or dependency changes before checks. Use
task-private `TMPDIR` under `~/.cache` for commands and subprocesses and clean it
afterward. Before memory-intensive verification, the authorized executor checks
`free -h` and `swapon --show`; do not start more heavy work if available RAM is
below 10% or swap usage reaches 80%. Run expensive jobs sequentially with bounded
commands, track them through completion, and never use routine `swapoff` or record
transient checkout/scratch paths as durable evidence.

Use explicit `.ts` imports, two-space indentation, semicolons only as needed,
small functions, and named numeric constants; existing-module type-only imports
are allowed without expanding ownership. No lint suppressions, magic numbers,
version/dependency/config/model changes, edits beyond the two owned files, or Git
write commands; the host owns commits and lifecycle transitions.

- **Done when:** [INV-2, INV-5] The approved focused dashboard proof passes with exact assertions that raw dependency strings and valid workstreams survive unchanged, malformed metadata follows the specified defaults/absence rules, every file including duplicate-id packets survives in filename order, and both new fields coexist with unchanged status/stage precedence, malformed/historical visibility, progress, checkpoint isolation, and every pre-existing regression assertion; review of the two-file change confirms projection remains read-only, with no schema or out-of-scope changes, and the required authorized group checks pass.
