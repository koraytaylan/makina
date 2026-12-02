import { expect, test } from "bun:test"
import { compareCodeUnits } from "../src/compare.ts"
import { dependencyAncestors } from "../src/taskGraph.ts"

/** A minimal graph keyed by id, holding only the dependency edges reachability reads. */
function graph(edges: Record<string, string[]>): Map<string, { dependsOn: string[] }> {
  return new Map(Object.entries(edges).map(([id, dependsOn]) => [id, { dependsOn }]))
}

test("dependency ancestors collect every transitive prerequisite but not the task itself", () => {
  const byId = graph({ a: [], b: ["a"], c: ["b"], d: ["c", "a"] })
  expect([...dependencyAncestors({ dependsOn: ["c", "a"] }, byId)].sort(compareCodeUnits)).toEqual([
    "a",
    "b",
    "c",
  ])
  expect(dependencyAncestors({ dependsOn: [] }, byId).size).toBe(0)
})

test("dependency ancestors terminate on a cycle and include a task lying on it", () => {
  const byId = graph({ a: ["c"], b: ["a"], c: ["b"] })
  expect([...dependencyAncestors({ dependsOn: ["c"] }, byId)].sort(compareCodeUnits)).toEqual([
    "a",
    "b",
    "c",
  ])
})

test("an unknown dependency id is recorded without being followed", () => {
  const byId = graph({ a: ["missing"] })
  expect([...dependencyAncestors({ dependsOn: ["a"] }, byId)].sort(compareCodeUnits)).toEqual([
    "a",
    "missing",
  ])
})
