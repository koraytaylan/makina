import { expect, spyOn, test } from "bun:test"
import { mkdir, rm, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PLANNING_BRANCH_PREFIX } from "../src/checkpoint.ts"
import { readPendingPlanningRecords } from "../src/dashboardPlanning.ts"
import { createPlanningBranch } from "../src/planningBranch.ts"
import { PLAN_DOCUMENT_READ_LIMIT } from "../src/planPaths.ts"
import { mapBounded } from "../src/sequential.ts"
import { linkedCheckoutFixture, withDashboardState } from "./dashboardFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-dashboard-planning-")
const planningRecords = await import("../src/planningRecords.ts")
const SETTLED = new Date(0)
const RECORDS_PER_BASE = PLAN_DOCUMENT_READ_LIMIT + 1

test("a warm display poll still reads pending records and rechecks changed and removed approvals", () =>
  withDashboardState(scratch, "records", async ({ root, stateBase }) => {
    await linkedCheckoutFixture(root, stateBase)
    const pending = await createPlanningBranch(root, "pending", "main", [
      { slug: "pending-plan", objective: "Stay visible", dependsOn: [] },
    ])
    const approved = await createPlanningBranch(root, "approved", "main", [
      { slug: "approved-plan", objective: "Already merged", dependsOn: [] },
    ])
    await planningRecords.savePlanningRecord({ ...approved, approvedOid: "approved" })
    const extension = planningRecords.PLANNING_RECORD_EXTENSION
    const approvedPath = `${approved.directory}${extension}`
    const pendingFile = `pending${extension}`
    const approvedFile = `approved${extension}`
    await utimes(approvedPath, SETTLED, SETTLED)
    const reads = spyOn(planningRecords, "readPlanningRecord")
    const filesRead = () => reads.mock.calls.map(([, , file]) => file).toSorted()
    try {
      expect(await readPendingPlanningRecords(root)).toMatchObject({
        batches: [{ branch: pending.branch }],
        invalid: [],
      })
      expect(filesRead()).toEqual([approvedFile, pendingFile])

      reads.mockClear()
      expect(await readPendingPlanningRecords(root)).toMatchObject({
        batches: [{ branch: pending.branch }],
        invalid: [],
      })
      expect(filesRead()).toEqual([pendingFile])

      reads.mockClear()
      await planningRecords.listPlanningRecords(root)
      expect(filesRead()).toEqual([approvedFile, pendingFile])

      await planningRecords.savePlanningRecord(approved)
      expect((await readPendingPlanningRecords(root)).batches.map(({ branch }) => branch)).toEqual([
        approved.branch,
        pending.branch,
      ])
      await writeFile(approvedPath, "{malformed")
      expect((await readPendingPlanningRecords(root)).invalid).toMatchObject([
        { title: `Invalid planning record ${approvedFile}` },
      ])
      await rm(approvedPath)
      expect(await readPendingPlanningRecords(root)).toMatchObject({
        batches: [{ branch: pending.branch }],
        invalid: [],
      })
    } finally {
      reads.mockRestore()
    }
  }))

test("display planning-record reads share one concurrency limit across checkout directories", () =>
  withDashboardState(scratch, "bounded", async ({ root, stateBase }) => {
    await linkedCheckoutFixture(root, stateBase)
    const checkouts = [root, join(stateBase, "linked")]
    await mapBounded(checkouts, PLAN_DOCUMENT_READ_LIMIT, async (checkout) => {
      const base = planningRecords.planningDirectory(checkout)
      await mkdir(base, { recursive: true })
      await mapBounded(
        Array.from({ length: RECORDS_PER_BASE }, (_, index) => `history-${index}`),
        PLAN_DOCUMENT_READ_LIMIT,
        (name) =>
          planningRecords.savePlanningRecord({
            directory: join(base, name),
            branch: `${PLANNING_BRANCH_PREFIX}${name}`,
            root: checkout,
            baseBranch: "main",
            baseOid: "base",
            approvedOid: "approved",
            plans: [],
          }),
      )
    })
    const read = planningRecords.readPlanningRecord
    let reading = 0
    let peak = 0
    const reads = spyOn(planningRecords, "readPlanningRecord").mockImplementation(
      async (...args) => {
        reading += 1
        peak = Math.max(peak, reading)
        try {
          return await read(...args)
        } finally {
          reading -= 1
        }
      },
    )
    try {
      expect(await readPendingPlanningRecords(root)).toEqual({ batches: [], invalid: [] })
      expect(reads).toHaveBeenCalledTimes(checkouts.length * RECORDS_PER_BASE)
      expect(peak).toBeLessThanOrEqual(PLAN_DOCUMENT_READ_LIMIT)
    } finally {
      reads.mockRestore()
    }
  }))
