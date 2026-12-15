import { describe, expect, test } from "bun:test"
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PLAN_ROLLUP_RECORD } from "../src/planPaths.ts"
import { readPlanStatusMarker, readPlanStatusRecord } from "../src/status.ts"
import {
  assessPlanCompletion,
  planDependencyBlockers,
  planStatusError,
} from "../src/statusDependencies.ts"
import {
  ROLLUP_COMPLETE,
  ROLLUP_STATUS_CELL,
  readRollupBoard,
  recordRollupRow,
  rollupRowFromBoard,
} from "../src/statusRollup.ts"
import { NO_ACCESS_MODE, RUNS_AS_ROOT, scratchDirectories } from "./execution.ts"
import { BOARD_HEADER, board, publishPlan } from "./statusHarness.ts"

const scratch = scratchDirectories("makina-status-test-")

/** Directory mode restored before cleanup so the scratch tree can be removed. */
const OWNER_ACCESS_MODE = 0o700

test("planStatusError counts a non-directory at the plan path as missing", async () => {
  const root = await scratch()
  await mkdir(join(root, "docs/plans"), { recursive: true })
  await writeFile(join(root, "docs/plans/nope"), "not a plan directory\n")
  expect(await planStatusError(root, "0002-b", ["nope"])).toContain(
    "no plan directory at docs/plans/nope",
  )
})

// Root bypasses permission bits, so the unreadable case is only observable for other users.
describe.skipIf(RUNS_AS_ROOT)("planStatusError on an unreadable plans directory", () => {
  test("reports an unreadable dependency directory by its error, not as absent", async () => {
    const root = await scratch()
    await publishPlan(root, "0001-a", "---\nstatus: completed\n---\n")
    await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
    const plans = join(root, "docs/plans")
    await chmod(plans, NO_ACCESS_MODE)
    try {
      const refusal = await planStatusError(root, "0002-b", ["0001-a"])
      expect(refusal).toContain(
        "- 0001-a: plan directory at docs/plans/0001-a is unreadable (EACCES)",
      )
      expect(refusal).not.toContain("no plan directory")
    } finally {
      await chmod(plans, OWNER_ACCESS_MODE)
    }
    // Positive control: the same dependency releases once it is readable again.
    expect(await planStatusError(root, "0002-b", ["0001-a"])).toBeUndefined()
  })
})

test("dependency blockers name missing plans first, then unfinished ones, and none once all complete", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-a", "---\nstatus: todo\n---\n")
  await board(root, "| 0001 | A | 📋 Planned | 0/1 | x | [status](0001-a/STATUS.md) |")
  expect(await planDependencyBlockers(root, ["0001-a", "0009-gone"])).toEqual([
    "0009-gone: no plan directory at docs/plans/0009-gone",
    "0001-a is 'todo'",
  ])
  expect(await planStatusError(root, "0002-b", ["0001-a", "0009-gone"])).toBe(
    [
      "refused: plan '0002-b' depends on 0001-a, 0009-gone and cannot start yet",
      "- 0009-gone: no plan directory at docs/plans/0009-gone",
      "- 0001-a is 'todo'",
    ].join("\n"),
  )
  await publishPlan(root, "0001-a", "---\nstatus: completed\n---\n")
  await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
  expect(await planDependencyBlockers(root, ["0001-a"])).toEqual([])
  expect(await planDependencyBlockers(root, [])).toEqual([])
})

test("neither a single completed record nor an 'incomplete' row releases a dependency", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-a", "---\nstatus: completed\n---\n")
  expect((await assessPlanCompletion(root, "0001-a")).completed).toBe(false)
  await board(root, "| 0001 | A | incomplete | 0/1 | pending | status |")
  expect((await assessPlanCompletion(root, "0001-a")).completed).toBe(false)
  await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | status |")
  await rm(join(root, "docs/plans/0001-a/STATUS.md"))
  expect((await assessPlanCompletion(root, "0001-a")).completed).toBe(false)
})

test("a refusal names every missing completion record at once", async () => {
  const root = await scratch()
  await mkdir(join(root, "docs/plans/0001-a"), { recursive: true })
  expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
    completed: false,
    detail: `0001-a has no completion record in 0001-a/STATUS.md and ${PLAN_ROLLUP_RECORD}`,
  })
  await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | status |")
  expect((await assessPlanCompletion(root, "0001-a")).detail).toBe(
    "0001-a has no completion record in 0001-a/STATUS.md",
  )
  // An existing record without a status is not reported as missing.
  await publishPlan(root, "0001-a", "# Status\n")
  expect((await assessPlanCompletion(root, "0001-a")).detail).toBe("0001-a/STATUS.md has no status")
  await publishPlan(root, "0002-b", "---\nstatus: completed\n---\n")
  expect((await assessPlanCompletion(root, "0002-b")).detail).toBe(
    `0002-b has no completion record in ${PLAN_ROLLUP_RECORD}`,
  )
})

test("invalid status frontmatter cannot fall back to a completed bullet", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-a", "---\nstatus: nonsense\n---\n- **Status:** Complete.\n")
  expect(await readPlanStatusMarker(join(root, "docs/plans/0001-a"))).toBeUndefined()
})

test("each plan reads, writes and releases on its own row, never its sibling's", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-a", "---\nstatus: completed\n---\n")
  await publishPlan(root, "0001-b", "---\nstatus: in_progress\n---\n")
  await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
  // 0001-b has no row of its own: it must not inherit 0001-a's completion.
  expect((await assessPlanCompletion(root, "0001-b")).rollup).toBeUndefined()
  expect((await assessPlanCompletion(root, "0001-b")).completed).toBe(false)
  expect(await planStatusError(root, "0002-c", ["0001-b"])).toContain("cannot start yet")

  // Recording 0001-b appends its own row and leaves 0001-a's untouched.
  await recordRollupRow(root, "0001-b", "In progress", "0/1")
  const text = await readFile(join(root, "docs/plans/STATUS.md"), "utf8")
  expect(text).toContain("| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
  expect(text).toContain("| 0001 | 0001-b | In progress | 0/1 | — | [status](0001-b/STATUS.md) |")
  expect((await assessPlanCompletion(root, "0001-a")).rollup).toBe("completed")
  expect((await assessPlanCompletion(root, "0001-b")).rollup).toBe("in_progress")
  expect(await planStatusError(root, "0002-c", ["0001-a"])).toBeUndefined()

  // Updating 0001-b's row changes only that row.
  await recordRollupRow(root, "0001-b", ROLLUP_COMPLETE, "1/1")
  const updated = await readFile(join(root, "docs/plans/STATUS.md"), "utf8")
  expect(updated).toContain("| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
  expect(updated).toContain(
    "| 0001 | 0001-b | ✅ Complete | 1/1 | — | [status](0001-b/STATUS.md) |",
  )
})

test("a Title cell naming the plan directory identifies the row without a link", async () => {
  const root = await scratch()
  await board(root, "| 0001 | 0001-a | ✅ Complete | 1/1 | ok | status |")
  expect((await assessPlanCompletion(root, "0001-a")).rollup).toBe("completed")
  expect((await assessPlanCompletion(root, "0001-b")).rollup).toBeUndefined()
})

test("a shared board read keeps exact slug matches and counts all rows competing with an unnamed row", async () => {
  const root = await scratch()
  const named = "| 0001 | 0001-title | todo | 0/1 | ok | [status](0001-link/STATUS.md) |"
  const distinct = "| 0001 | 0003-other | todo | 0/1 | ok | status |"
  const unnamed = `| 0001 | Legacy | ${ROLLUP_COMPLETE} | 1/1 | ok | status |`
  await board(root, [named, distinct, unnamed].join("\n"))
  const snapshot = await readRollupBoard(root)

  const exact = rollupRowFromBoard(snapshot, "0001-link")
  expect(exact.kind === "row" && exact.cells[ROLLUP_STATUS_CELL]).toBe("todo")
  expect(rollupRowFromBoard(snapshot, "0003-other").kind).toBe("row")
  expect(rollupRowFromBoard(snapshot, "0001-title")).toEqual({ kind: "ambiguous", rows: 3 })

  await board(root, [named, distinct].join("\n"))
  expect(rollupRowFromBoard(snapshot, "0001-title")).toEqual({ kind: "ambiguous", rows: 3 })
  expect(rollupRowFromBoard(await readRollupBoard(root), "0001-title")).toEqual({ kind: "missing" })
})

test("a sole unnamed row with the number is used, a shared number fails closed", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-b", "---\nstatus: completed\n---\n")
  await board(root, "| 0001 | Legacy | ✅ Complete | 1/1 | ok | status |")
  expect((await assessPlanCompletion(root, "0001-b")).rollup).toBe("completed")

  await board(
    root,
    "| 0001 | Legacy | ✅ Complete | 1/1 | ok | status |\n| 0001 | A | 📋 Planned | 0/1 | x | [status](0001-a/STATUS.md) |",
  )
  expect((await assessPlanCompletion(root, "0001-b")).rollup).toBeUndefined()
  const assessment = await assessPlanCompletion(root, "0001-b")
  expect(assessment.completed).toBe(false)
  expect(assessment.rollup).toBeUndefined()
  expect(assessment.detail).toContain("ambiguous")
  const before = await readFile(join(root, "docs/plans/STATUS.md"), "utf8")
  await expect(recordRollupRow(root, "0001-b", ROLLUP_COMPLETE, "1/1")).rejects.toThrow("2 rows")
  expect(await readFile(join(root, "docs/plans/STATUS.md"), "utf8")).toBe(before)
  // The named sibling still resolves to its own row.
  expect((await assessPlanCompletion(root, "0001-a")).rollup).toBe("todo")
})

test("two rows naming the same plan are refused for reading and writing", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-a", "---\nstatus: completed\n---\n")
  const rows = `${BOARD_HEADER}| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |\n| 0001 | A again | 📋 Planned | 0/1 | x | [status](./0001-a/STATUS.md) |\n`
  await mkdir(join(root, "docs/plans"), { recursive: true })
  await writeFile(join(root, "docs/plans/STATUS.md"), `# Plans\n\n${rows}`)
  expect((await assessPlanCompletion(root, "0001-a")).rollup).toBeUndefined()
  expect((await assessPlanCompletion(root, "0001-a")).completed).toBe(false)
  await expect(recordRollupRow(root, "0001-a", ROLLUP_COMPLETE, "1/1")).rejects.toThrow("refused")
})

describe("unreadable plan status is named, never reported missing", () => {
  test("an unrecognized frontmatter status names the value and fails closed", async () => {
    const root = await scratch()
    await publishPlan(root, "0001-a", "---\nstatus: finished\n---\n")
    await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
    expect(await readPlanStatusRecord(join(root, "docs/plans/0001-a"))).toEqual({
      kind: "unrecognized",
      raw: "finished",
    })
    expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
      completed: false,
      detail: "0001-a/STATUS.md status 'finished' is not a recognized plan status",
    })
    await rm(join(root, "docs/plans/STATUS.md"))
    expect((await assessPlanCompletion(root, "0001-a")).detail).toBe(
      `0001-a has no completion record in ${PLAN_ROLLUP_RECORD}; 0001-a/STATUS.md status 'finished' is not a recognized plan status`,
    )
  })

  test("a legacy '✅ Complete' bullet reads as completed, like the roll-up cell", async () => {
    const root = await scratch()
    await publishPlan(root, "0001-a", "# Plan 0001\n- **Status:** ✅ Complete.\n")
    await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
    expect(await readPlanStatusMarker(join(root, "docs/plans/0001-a"))).toBe("completed")
    expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
      own: "completed",
      rollup: "completed",
      completed: true,
    })
  })

  test("an absent STATUS.md is the only record reported missing", async () => {
    const root = await scratch()
    await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
    expect(await readPlanStatusRecord(join(root, "docs/plans/0001-a"))).toEqual({ kind: "absent" })
    expect((await assessPlanCompletion(root, "0001-a")).detail).toBe(
      "0001-a has no completion record in 0001-a/STATUS.md",
    )
  })
})
