import { expect, test } from "bun:test"
import { PLANNING_BRANCH_PREFIX } from "../src/checkpoint.ts"
import { PLAN_NUMBER_WIDTH } from "../src/patterns.ts"
import { selectApprovalBatches } from "../src/planningApproval.ts"
import type { PlanningRecord } from "../src/planningTypes.ts"

function batch(name: string, slug: string, dependsOn: string[] = []): PlanningRecord {
  return {
    branch: `${PLANNING_BRANCH_PREFIX}${name}`,
    root: "/repo",
    directory: `/state/${name}`,
    baseBranch: "main",
    baseOid: "base",
    plans: [{ slug, objective: "x", dependsOn }],
  }
}

test("approval orders simultaneously ready batches by their listing position and waits for all providers", () => {
  const dependent = batch("dependent", "0001-dependent", ["0004-core", "0004-core"])
  const free = batch("free", "0002-free")
  const left = batch("left", "0004-core", ["0005-internal"])
  left.plans.push({ slug: "0005-internal", objective: "x", dependsOn: [] })
  const right = batch("right", "0004-core")
  const later = batch("later", "0003-later")
  expect(selectApprovalBatches([dependent, free, left, right, later], "")).toEqual([
    free,
    left,
    right,
    dependent,
    later,
  ])
})

test("approval breaks a blocked cycle at the first remaining listing position", () => {
  const dependent = batch("dependent", "0001-dependent", ["0003-right"])
  const left = batch("left", "0002-left", ["0003-right"])
  const right = batch("right", "0003-right", ["0002-left"])
  const free = batch("free", "0004-free")
  expect(selectApprovalBatches([dependent, left, right, free], "")).toEqual([
    free,
    dependent,
    left,
    right,
  ])
})

test("approval orders a long reverse-listed chain of pending batches", () => {
  const chainSize = 1000
  const slug = (index: number) => `${String(index).padStart(PLAN_NUMBER_WIDTH, "0")}-plan`
  const chain = Array.from({ length: chainSize }, (_, index) => {
    const dependencies: string[] = []
    if (index > 0) {
      dependencies.push(slug(index - 1))
    }
    return batch(`plan-${index}`, slug(index), dependencies)
  })
  expect(selectApprovalBatches(chain.toReversed(), "")).toEqual(chain)
})
