import { describe, expect, test } from "bun:test"
import { mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { NOT_REGULAR_FILE_CODE, OVER_BOUND_CODE } from "../src/fsBoundedRead.ts"
import { PLAN_ROLLUP_RECORD } from "../src/planPaths.ts"
import { MAX_PLAN_RECORD_BYTES, readPlanStatusRecord } from "../src/status.ts"
import { assessPlanCompletion } from "../src/statusDependencies.ts"
import { scratchDirectories, sh } from "./execution.ts"
import { board, publishPlan } from "./statusHarness.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("makina-status-reads-")

/** The roll-up row that states plan 0001-a complete. */
const COMPLETE_ROW = "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |"

/** A plan's own record that states it complete. */
const COMPLETED = "---\nstatus: completed\n---\n"

/** The errno of an open that refuses to follow a symbolic link. */
const LINK_CODE = "ELOOP"

describe("a completion record that is a FIFO is unreadable, and its read never waits for a writer", () => {
  test("a plan's own STATUS.md", async () => {
    const root = await scratch()
    const dir = join(root, "docs/plans/0001-a")
    await mkdir(dir, { recursive: true })
    expect((await sh(dir, "mkfifo STATUS.md")).code).toBe(0)
    await board(root, COMPLETE_ROW)
    expect(await within(readPlanStatusRecord(dir), "the read of STATUS.md")).toEqual({
      kind: "unreadable",
      code: NOT_REGULAR_FILE_CODE,
    })
    expect(await within(assessPlanCompletion(root, "0001-a"), "the assessment")).toMatchObject({
      completed: false,
      detail: `0001-a/STATUS.md is unreadable (${NOT_REGULAR_FILE_CODE})`,
    })
  })

  test("the roll-up board", async () => {
    const root = await scratch()
    await publishPlan(root, "0001-a", COMPLETED)
    expect((await sh(join(root, "docs/plans"), "mkfifo STATUS.md")).code).toBe(0)
    expect(await within(assessPlanCompletion(root, "0001-a"), "the assessment")).toMatchObject({
      own: "completed",
      completed: false,
      detail: `${PLAN_ROLLUP_RECORD} is unreadable (${NOT_REGULAR_FILE_CODE})`,
    })
  })
})

describe("a completion record is a regular file within its bound, else unreadable", () => {
  test("a STATUS.md that is a symbolic link is not followed, so a file elsewhere never completes a plan", async () => {
    const root = await scratch()
    const elsewhere = join(await scratch(), "own.md")
    await writeFile(elsewhere, COMPLETED)
    await mkdir(join(root, "docs/plans/0001-a"), { recursive: true })
    await symlink(elsewhere, join(root, "docs/plans/0001-a/STATUS.md"))
    await board(root, COMPLETE_ROW)
    expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
      completed: false,
      detail: `0001-a/STATUS.md is unreadable (${LINK_CODE})`,
    })
  })

  test("a roll-up board that is a symbolic link is not followed, so a board elsewhere never completes a plan", async () => {
    const root = await scratch()
    const elsewhere = await scratch()
    await board(elsewhere, COMPLETE_ROW)
    await publishPlan(root, "0001-a", COMPLETED)
    await rm(join(root, "docs/plans/STATUS.md"), { force: true })
    await symlink(join(elsewhere, "docs/plans/STATUS.md"), join(root, "docs/plans/STATUS.md"))
    expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
      own: "completed",
      completed: false,
      detail: `${PLAN_ROLLUP_RECORD} is unreadable (${LINK_CODE})`,
    })
  })

  test("a record longer than the bound is unreadable, never read whole", async () => {
    const root = await scratch()
    await publishPlan(root, "0001-a", `${COMPLETED}${" ".repeat(MAX_PLAN_RECORD_BYTES)}`)
    await board(root, COMPLETE_ROW)
    expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
      completed: false,
      detail: `0001-a/STATUS.md is unreadable (${OVER_BOUND_CODE})`,
    })
  })
})
