/**
 * Planning branch records against real Git fixtures: repository-wide records across
 * linked worktrees, strict record reading, and canonical planning-home checks.
 */
import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { compareCodeUnits } from "../src/compare.ts"
import { readPendingPlanningRecords } from "../src/dashboardPlanning.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { approvePlanningBranch } from "../src/planningApproval.ts"
import { createPlanningBranch } from "../src/planningBranch.ts"
import {
  PLANNING_RECORD_EXTENSION,
  planningDirectory,
  readPlanningRecord,
} from "../src/planningRecordRead.ts"
import {
  listPlanningRecords,
  savePlanningRecord,
  selectPlanningRecord,
} from "../src/planningRecords.ts"
import type { PlanningRecord } from "../src/planningTypes.ts"
import { withoutAccess } from "./dashboardFixtures.ts"
import { reviewedBatch } from "./planFixture.ts"

import {
  fixture,
  linkedWorktree,
  mathCore,
  registerPlanningBranchFixtures,
  TEST_TIMEOUT_MS,
} from "./planningBranchFixture.ts"

registerPlanningBranchFixtures()

test("a non-directory plan records root is refused naming its exact component", async () => {
  const root = await fixture()
  await writeFile(join(root, "docs"), "not a directory\n")
  await gitOk(root, ["add", "docs"])
  await gitOk(root, ["commit", "-qm", "chore: docs file"])
  await expect(createPlanningBranch(root, "math-tools", "main", [mathCore])).rejects.toThrow(
    "unsafe planning directory: docs",
  )
  await gitOk(root, ["rm", "-q", "docs"])
  await mkdir(join(root, "docs"))
  await writeFile(join(root, "docs", "plans"), "not a directory\n")
  await gitOk(root, ["add", "docs/plans"])
  await gitOk(root, ["commit", "-qm", "chore: plans file"])
  await expect(createPlanningBranch(root, "math-tools", "main", [mathCore])).rejects.toThrow(
    "unsafe planning directory: docs/plans",
  )
  expect(await gitOk(root, ["branch", "--list", "plans/*"])).toBe("")
})

test("a planning home whose real path cannot be read fails the listing with that read, never as absent", async () => {
  const root = await fixture()
  const home = dirname(planningDirectory(root))
  await mkdir(home, { recursive: true })
  // Without search permission on its parent, the home's real path cannot be read.
  await withoutAccess([dirname(home)], async () => {
    await expect(listPlanningRecords(root)).rejects.toMatchObject({
      code: "EACCES",
      syscall: "realpath",
    })
  })
})

test("corrupt or malformed planning records fail closed naming the file", async () => {
  const root = await fixture()
  const record = await createPlanningBranch(root, "math-tools", "main", [mathCore])
  const base = planningDirectory(root)
  const file = join(base, `math-tools${PLANNING_RECORD_EXTENSION}`)
  await writeFile(file, "{")
  await expect(listPlanningRecords(root)).rejects.toThrow(
    `invalid planning record math-tools${PLANNING_RECORD_EXTENSION}: `,
  )
  await writeFile(file, JSON.stringify({ ...record, plans: null }))
  await expect(listPlanningRecords(root)).rejects.toThrow("plans is not an array")
  await writeFile(file, JSON.stringify({ ...record, plans: [{ ...record.plans[0], slug: "x" }] }))
  await expect(listPlanningRecords(root)).rejects.toThrow("is not a numbered plan slug")
  await writeFile(
    file,
    JSON.stringify({ ...record, plans: [{ ...record.plans[0], slug: "../x" }] }),
  )
  await expect(listPlanningRecords(root)).rejects.toThrow("is not a numbered plan slug")
  await writeFile(file, "null")
  await expect(listPlanningRecords(root)).rejects.toThrow("record is not an object")
  await writeFile(file, JSON.stringify({ ...record, readyOid: 1 }))
  await expect(
    readPlanningRecord(root, base, `math-tools${PLANNING_RECORD_EXTENSION}`),
  ).rejects.toThrow("readyOid is not a string")
  await writeFile(file, JSON.stringify({ ...record, repository: "/elsewhere" }))
  await expect(listPlanningRecords(root)).rejects.toThrow("does not match its location")
  await writeFile(file, JSON.stringify(record))
  expect(await listPlanningRecords(root)).toEqual([record])
})

test(
  "batches from linked worktrees reserve numbers, stay visible and approve from the main checkout",
  async () => {
    const root = await fixture()
    const linked = await linkedWorktree(root)
    const fromLinked = await createPlanningBranch(linked, "linked-math", "main", [mathCore])
    expect(fromLinked.root).toBe(linked)
    expect(fromLinked.repository).toBe(root)
    expect(fromLinked.directory.startsWith(planningDirectory(root))).toBe(true)
    const fromMain = await createPlanningBranch(root, "main-math", "main", [
      { ...mathCore, slug: "math-ui" },
    ])
    expect(fromMain.plans.map((plan) => plan.slug)).toEqual(["0002-math-ui"])
    const listings = await Promise.all([root, linked].map(listPlanningRecords))
    for (const listing of listings) {
      expect(listing.map((record) => record.branch).toSorted(compareCodeUnits)).toEqual([
        "plans/linked-math",
        "plans/main-math",
      ])
    }

    const reviewed = await reviewedBatch(fromLinked)
    expect(selectPlanningRecord(await listPlanningRecords(root), "0001").branch).toBe(
      reviewed.branch,
    )
    // The authoring checkout is gone; the main checkout holding the base still approves.
    await gitOk(root, ["worktree", "remove", "--force", linked])
    const report = await approvePlanningBranch(root, "0001")
    expect(report).toContain(`Approved ${reviewed.branch}`)
    expect(await revParse(root, "HEAD:docs/plans/0001-math-core")).toBe(
      await revParse(root, `${reviewed.readyOid}:docs/plans/0001-math-core`),
    )
  },
  TEST_TIMEOUT_MS,
)

test("records saved per linked checkout before repository keying stay visible to numbering", async () => {
  const root = await fixture()
  const linked = await linkedWorktree(root)
  // A legacy record: keyed by the linked checkout and naming only its root.
  const legacyBase = planningDirectory(linked)
  const directory = join(legacyBase, "legacy-math")
  await mkdir(legacyBase, { recursive: true })
  const baseOid = await revParse(root, "refs/heads/main")
  await gitOk(root, ["worktree", "add", "-q", "-b", "plans/legacy-math", directory, baseOid])
  const legacy: PlanningRecord = {
    branch: "plans/legacy-math",
    root: linked,
    directory,
    baseBranch: "main",
    baseOid,
    plans: [{ ...mathCore, slug: "0001-math-core" }],
  }
  await savePlanningRecord(legacy)
  expect(await listPlanningRecords(root)).toEqual([legacy])
  // Its authoring checkout is gone; its planning worktree still locates the record.
  await gitOk(root, ["worktree", "remove", "--force", linked])
  expect(await listPlanningRecords(root)).toEqual([legacy])
  const next = await createPlanningBranch(root, "main-math", "main", [
    { ...mathCore, slug: "math-ui" },
  ])
  expect(next.plans.map((plan) => plan.slug)).toEqual(["0002-math-ui"])
})

test("multiple planning records batch branch existence checks across listPlanningRecords and readPendingPlanningRecords", async () => {
  const root = await fixture()
  const first = await createPlanningBranch(root, "first-batch", "main", [mathCore])
  const second = await createPlanningBranch(root, "second-batch", "main", [
    { ...mathCore, slug: "second-core" },
  ])
  expect((await listPlanningRecords(root)).map((record) => record.branch)).toEqual([
    first.branch,
    second.branch,
  ])
  expect((await readPendingPlanningRecords(root)).batches.map((record) => record.branch)).toEqual([
    first.branch,
    second.branch,
  ])
  await gitOk(root, ["worktree", "remove", "--force", first.directory])
  await gitOk(root, ["branch", "-D", first.branch])
  expect((await listPlanningRecords(root)).map((record) => record.branch)).toEqual([second.branch])
  expect((await readPendingPlanningRecords(root)).batches.map((record) => record.branch)).toEqual([
    second.branch,
  ])
})
