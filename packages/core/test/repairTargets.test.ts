/** The host-owned repair scope: named plans, numbered spans and refusals of spans that match none. */
import { expect, test } from "bun:test"
import { mkdir, realpath } from "node:fs/promises"
import { join } from "node:path"
import { saveCheckpoint } from "../src/checkpoint.ts"
import { createPlanningBranch } from "../src/planningBranch.ts"
import { planDirPath } from "../src/planPaths.ts"
import {
  namedRepairPlans,
  numericRepairSpans,
  repairRequiredTargets,
} from "../src/repairTargets.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { baseCheckpoint } from "./checkpointFixtures.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { mathRepository } from "./planFixture.ts"

const scratch = scratchDirectories("makina-repair-targets-")
/** Bounds the fixture-backed planning batch case, which creates a Git repository and a batch. */
const REPAIR_TARGETS_TEST_TIMEOUT_MS = 60_000

test("explicit repair selectors bind exactly the requested plans even with other runs interrupted", async () => {
  const root = await scratch()
  const plans = ["0009-fluid", "0010-next", "0011-middle", "0012-last"]
  await Promise.all(
    [...plans, "0001-a"].map((slug) => mkdir(planDirPath(root, slug), { recursive: true })),
  )
  await saveCheckpoint(root, baseCheckpoint(root))
  await forEachSequentially(
    [
      "9",
      "Plan 9",
      "PLAN 0009",
      "plan 9 from 2 failing tests",
      "9 -- compare plan 10 with 0011-middle and planning:old/0012-last",
    ],
    async (scope) => {
      expect(await repairRequiredTargets(root, scope)).toEqual(["0009-fluid"])
    },
  )
  await forEachSequentially(
    ["9,10", "Plans 9 and 10", "plan 9 and plan 10", "from plan 9 to 10", "plans 9, 10"],
    async (scope) => {
      expect(await repairRequiredTargets(root, scope)).toEqual(["0009-fluid", "0010-next"])
    },
  )
  await forEachSequentially(
    ["9-12", "9,10-12", "from 9", "FROM PLAN 9", "9+", "repair plans 9 and onwards"],
    async (scope) => {
      expect(await repairRequiredTargets(root, scope)).toEqual(plans)
    },
  )
  await forEachSequentially(
    ["", "all", "all -- compare plan 9", "check the failed run"],
    async (scope) => {
      expect(await repairRequiredTargets(root, scope)).toEqual(["0001-a"])
    },
  )
  expect(await repairRequiredTargets(root, "plan 0009-fluid from 2026-10-22")).toEqual([
    "0009-fluid",
  ])
})

test("missing, ambiguous and malformed scopes never silently choose a subset or every interrupted run", async () => {
  const root = await scratch()
  await Promise.all(
    ["0001-a", "0009-fluid", "0011-last", "0011-other"].map((slug) =>
      mkdir(planDirPath(root, slug), { recursive: true }),
    ),
  )
  await expect(repairRequiredTargets(root, "all")).rejects.toThrow("no unfinished run")
  await saveCheckpoint(root, baseCheckpoint(root))
  await forEachSequentially(
    ["9,99", "plan 9 and plan 99", "plans 9 and 99", "9-10", "9-11", "0009-fluid and plan 99"],
    async (scope) => {
      await expect(repairRequiredTargets(root, scope)).rejects.toThrow("no published plan")
    },
  )
  await expect(repairRequiredTargets(root, "11")).rejects.toThrow("ambiguous")
  await forEachSequentially(
    [
      "from 2 failing tests",
      "from 2026-10-22",
      "plan 2026-10-22",
      "2026-10-22",
      "9,,11",
      "9 11",
      "9-",
      "9 fix this",
      "plan 9-foo",
      "plans 9,99x",
      "plan 9 or 11",
      "9 and 11 failing tests",
      "all,9",
      "bogus -- plan 9",
      "-- plan 9",
      "plan 9, 10-",
      "plan 9 and plan 99999",
      "plan 9 and plan 11x",
      "9,plan 11",
      "9,0011-last",
      "0009-fluid,11",
      "plans 9 and 11 failing tests",
    ],
    async (text) => {
      await expect(repairRequiredTargets(root, text)).rejects.toThrow("repair scope")
    },
  )
  expect(await repairRequiredTargets(root, "")).toEqual(["0001-a"])
})

test("a numbered repair request binds every published plan it spans and refuses a span that matches none", async () => {
  const root = await scratch()
  await Promise.all(
    ["0008-early", "0009-fluid", "0010-next", "0020-last"].map((plan) =>
      mkdir(join(root, "docs/plans", plan), { recursive: true }),
    ),
  )
  expect(await repairRequiredTargets(root, "repair plans 9 and onwards")).toEqual([
    "0009-fluid",
    "0010-next",
    "0020-last",
  ])
  expect(await repairRequiredTargets(root, "plans 9-10")).toEqual(["0009-fluid", "0010-next"])
  expect(await repairRequiredTargets(root, "repair 9+")).toEqual([
    "0009-fluid",
    "0010-next",
    "0020-last",
  ])
  await expect(repairRequiredTargets(root, "plans 50 and onwards")).rejects.toThrow(
    "no published plan under docs/plans matches",
  )
  await expect(repairRequiredTargets(root, "plans 12-9")).rejects.toThrow("empty plan range 12-9")
})

test("dates and slugs are never numeric repair spans", () => {
  expect(numericRepairSpans("repair the 2026-10-22 report")).toEqual([])
  expect(numericRepairSpans("repair 0009-fluid-transport")).toEqual([])
  expect(numericRepairSpans("plan 9 and onwards")).toEqual([{ from: 9 }])
  expect(numericRepairSpans("from 2 failing tests and lines 9 onward")).toEqual([])
  expect(numericRepairSpans("from 2026-10-22 and plan 0009-fluid")).toEqual([])
})

test("named repair plans come from slugs and plan record paths, never from loose numbers", () => {
  expect(
    namedRepairPlans(
      "fix ./docs/plans/0004-target/PLAN.md, then (0005-other). 11 onwards 0005-other/ and src/0006-x",
    ),
  ).toEqual(["0004-target", "0005-other"])
  expect(namedRepairPlans("repair 11 and onwards")).toEqual([])
  expect(namedRepairPlans("the run failed on 2026-10-20, after 2026-10-19-3.")).toEqual([])
  expect(namedRepairPlans("repair docs/plans/0004-2026/PLAN.md from 2026-10-20")).toEqual([
    "0004-2026",
  ])
})

test(
  "a numbered request that only an unapproved planning batch holds is refused with its planning references",
  async () => {
    await withStateHome("repair-targets-state-", async () => {
      const root = await realpath(await scratch())
      await mathRepository(root, 'base_branch = "main"\n')
      const batch = await createPlanningBranch(root, "math-tools", "main", [
        { slug: "math-core", objective: "Provide integer addition", dependsOn: [] },
      ])
      const [{ slug }] = batch.plans
      await expect(repairRequiredTargets(root, "repair plans 1 and onwards")).rejects.toThrow(
        `no published plan under docs/plans matches; those plans are in unapproved planning batches, so repair them by reference: planning:math-tools/${slug}`,
      )
    })
  },
  REPAIR_TARGETS_TEST_TIMEOUT_MS,
)
