import { expect, test } from "bun:test"
import { resolvedOrchestratorModel } from "../src/factoryContext.ts"

test("the pinned orchestrator model is returned unchanged", () => {
  expect(resolvedOrchestratorModel({ orchestratorModel: "test/orchestrator-model#high" })).toBe(
    "test/orchestrator-model#high",
  )
})

test("an unresolved orchestrator model refuses instead of passing an empty reference", () => {
  const refusal =
    "refused: the orchestrator model was not resolved before dispatch; a role never falls back to a catalog default"
  expect(() => resolvedOrchestratorModel({})).toThrow(refusal)
  expect(() => resolvedOrchestratorModel({ orchestratorModel: "" })).toThrow(refusal)
})
