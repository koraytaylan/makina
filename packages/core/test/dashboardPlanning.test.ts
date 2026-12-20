import { expect, spyOn, test } from "bun:test"
import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PLANNING_BRANCH_PREFIX } from "../src/checkpoint.ts"
import { readPendingPlanningRecords } from "../src/dashboardPlanning.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { approvePlanningBranch } from "../src/planningApproval.ts"
import { createPlanningBranch } from "../src/planningBranch.ts"
import { PLAN_DOCUMENT_READ_LIMIT } from "../src/planPaths.ts"
import { mapBounded } from "../src/sequential.ts"
import { linkedCheckoutFixture, withDashboardState } from "./dashboardFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-dashboard-planning-")
const planningRecords = await import("../src/planningRecords.ts")
const planningRecordRead = await import("../src/planningRecordRead.ts")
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
    const extension = planningRecordRead.PLANNING_RECORD_EXTENSION
    const approvedPath = `${approved.directory}${extension}`
    const pendingFile = `pending${extension}`
    const approvedFile = `approved${extension}`
    await utimes(approvedPath, SETTLED, SETTLED)
    const reads = spyOn(planningRecordRead, "readPlanningRecord")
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

      await utimes(`${pending.directory}${extension}`, SETTLED, SETTLED)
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

test("strict planning listings read oversized snapshots and never cache a file changed during its read", () =>
  withDashboardState(scratch, "strict-uncached", async ({ root, stateBase }) => {
    await linkedCheckoutFixture(root, stateBase)
    const batch = await createPlanningBranch(root, "pending", "main", [
      { slug: "pending-plan", objective: "Stay visible", dependsOn: [] },
    ])
    const file = `${batch.directory}${planningRecordRead.PLANNING_RECORD_EXTENSION}`
    const large = structuredClone(batch)
    large.plans[0].objective = "x".repeat(planningRecords.MAX_CACHED_PLANNING_RECORD_BYTES)
    await planningRecords.savePlanningRecord(large)
    expect((await readFile(file)).byteLength).toBeGreaterThan(
      planningRecords.MAX_CACHED_PLANNING_RECORD_BYTES,
    )
    await utimes(file, SETTLED, SETTLED)
    const read = planningRecordRead.readPlanningRecord
    const reads = spyOn(planningRecordRead, "readPlanningRecord")
    try {
      expect(await planningRecords.listPlanningRecords(root)).toEqual([large])
      expect(await planningRecords.listPlanningRecords(root)).toEqual([large])
      expect(reads).toHaveBeenCalledTimes(2)

      await planningRecords.savePlanningRecord(batch)
      await utimes(file, SETTLED, SETTLED)
      reads.mockImplementationOnce(async (...args) => {
        const record = await read(...args)
        await writeFile(file, "{corrupt")
        await utimes(file, SETTLED, SETTLED)
        return record
      })
      expect(await planningRecords.listPlanningRecords(root)).toEqual([batch])
      await expect(planningRecords.listPlanningRecords(root)).rejects.toThrow(
        "invalid planning record",
      )
      expect(await readFile(file, "utf8")).toBe("{corrupt")
    } finally {
      reads.mockRestore()
    }
  }))

test("display and strict planning reads share one concurrency limit across checkout directories", () =>
  withDashboardState(scratch, "bounded", async ({ root, stateBase }) => {
    await linkedCheckoutFixture(root, stateBase)
    const checkouts = [root, join(stateBase, "linked")]
    await mapBounded(checkouts, PLAN_DOCUMENT_READ_LIMIT, async (checkout) => {
      const base = planningRecordRead.planningDirectory(checkout)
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
    const read = planningRecordRead.readPlanningRecord
    let reading = 0
    let peak = 0
    const reads = spyOn(planningRecordRead, "readPlanningRecord").mockImplementation(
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
      reads.mockClear()
      peak = 0
      expect(await planningRecords.listPlanningRecords(root)).toEqual([])
      expect(reads).toHaveBeenCalledTimes(checkouts.length * RECORDS_PER_BASE)
      expect(peak).toBeLessThanOrEqual(PLAN_DOCUMENT_READ_LIMIT)
    } finally {
      reads.mockRestore()
    }
  }))

test("strict planning listings reuse validated snapshots but recheck records and branch ownership", () =>
  withDashboardState(scratch, "strict-cache", async ({ root, stateBase }) => {
    await linkedCheckoutFixture(root, stateBase)
    const batch = await createPlanningBranch(root, "pending", "main", [
      { slug: "pending-plan", objective: "Stay visible", dependsOn: [] },
    ])
    const file = `${batch.directory}${planningRecordRead.PLANNING_RECORD_EXTENSION}`
    await utimes(file, SETTLED, SETTLED)
    const reads = spyOn(planningRecordRead, "readPlanningRecord")
    try {
      const [first] = await planningRecords.listPlanningRecords(root)
      first.approvedOid = "mutated"
      first.plans[0].dependsOn.push("changed")
      expect(await planningRecords.listPlanningRecords(root)).toEqual([batch])
      expect(reads).toHaveBeenCalledTimes(1)
      // An atomically published replacement invalidates the old signature even if its mtime matches.
      const updated = { ...batch, approvedOid: "approved" }
      await planningRecords.savePlanningRecord(updated)
      await utimes(file, SETTLED, SETTLED)
      expect(await planningRecords.listPlanningRecords(root)).toEqual([updated])
      expect(await planningRecords.listPlanningRecords(root)).toEqual([updated])
      expect(reads).toHaveBeenCalledTimes(2)
      await gitOk(root, ["worktree", "remove", "--force", batch.directory])
      await gitOk(root, ["branch", "-D", batch.branch])
      expect(await planningRecords.listPlanningRecords(root)).toEqual([])
      expect(reads).toHaveBeenCalledTimes(2)
      // Even a record for an absent branch must be validated before filtering by branch.
      await writeFile(file, "{invalid")
      await utimes(file, SETTLED, SETTLED)
      await expect(planningRecords.listPlanningRecords(root)).rejects.toThrow(
        "invalid planning record",
      )
      expect(await readFile(file, "utf8")).toBe("{invalid")
      await rm(file)
      expect(await planningRecords.listPlanningRecords(root)).toEqual([])
    } finally {
      reads.mockRestore()
    }
  }))

test("approval refuses a moved reviewed commit even when the planning record is warm", () =>
  withDashboardState(scratch, "strict-moved-branch", async ({ root, stateBase }) => {
    await linkedCheckoutFixture(root, stateBase)
    const batch = await createPlanningBranch(root, "pending", "main", [
      { slug: "pending-plan", objective: "Stay visible", dependsOn: [] },
    ])
    const reviewed = { ...batch, readyOid: await revParse(batch.directory, "HEAD") }
    await planningRecords.savePlanningRecord(reviewed)
    const file = `${batch.directory}${planningRecordRead.PLANNING_RECORD_EXTENSION}`
    await utimes(file, SETTLED, SETTLED)
    expect(await planningRecords.listPlanningRecords(root)).toEqual([reviewed])
    await gitOk(batch.directory, ["commit", "--allow-empty", "-m", "unreviewed"])
    const before = await revParse(root, "HEAD")
    const reads = spyOn(planningRecordRead, "readPlanningRecord")
    try {
      await expect(approvePlanningBranch(root, batch.branch)).rejects.toThrow(
        "planning branch is not independently reviewed at its current commit",
      )
      expect(reads).not.toHaveBeenCalled()
      expect(await revParse(root, "HEAD")).toBe(before)
      expect(await readFile(file, "utf8")).toBe(JSON.stringify(reviewed))
    } finally {
      reads.mockRestore()
    }
  }))
