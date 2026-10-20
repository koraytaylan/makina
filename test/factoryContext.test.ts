import { expect, test } from "bun:test"
import {
  MAX_ROLE_SESSION_RECOVERIES,
  MAX_SCOPE_SESSION_RESTARTS,
  resolvedOrchestratorModel,
  roleTurnOptions,
} from "../src/factoryContext.ts"
import type { FactoryConfig } from "../src/types.ts"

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

test("role turn options carry the configured retry policy and exactly the given signal", () => {
  const deps = { config: { agentRetries: 2, agentRetryBackoffMs: 50 } as FactoryConfig }
  const controller = new AbortController()
  expect(roleTurnOptions(deps, controller.signal)).toEqual({
    retries: 2,
    backoffMs: 50,
    signal: controller.signal,
  })
  // An absent scope signal must stay absent rather than fall back to another source.
  expect(roleTurnOptions(deps, undefined).signal).toBeUndefined()
})

test("scope restarts and persisted role recoveries keep the same bound", () => {
  expect(MAX_SCOPE_SESSION_RESTARTS).toBe(MAX_ROLE_SESSION_RECOVERIES)
})
