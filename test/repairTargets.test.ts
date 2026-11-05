/** The host-owned repair scope: named plans, numbered spans and refusals of spans that match none. */
import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import {
  namedRepairPlans,
  numericRepairSpans,
  repairRequiredTargets,
} from "../src/repairTargets.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-repair-targets-")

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
  expect(numericRepairSpans("plan 9 and onwards")).toEqual(
    expect.arrayContaining([{ from: 9 }, { from: 9, to: 9 }]),
  )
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
