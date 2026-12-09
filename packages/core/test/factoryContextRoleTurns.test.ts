import { expect, test } from "bun:test"
import { resolvedRoleModel } from "../src/factoryContext.ts"
import { roleTurnOptions } from "../src/factoryRoleSessions.ts"
import { implementingArchitectRules } from "../src/factoryRoles.ts"
import { emptyTokens, type TokenStage, type TokenTotals } from "../src/tokenUsage.ts"
import type { FactoryConfig } from "../src/types.ts"
import {
  ACTIONS_PAST_THE_ROLE_SESSION,
  READ_ONLY_ARCHITECT_DENIED_ACTIONS,
  readOnlyArchitectRules,
} from "../src/verification.ts"

const REPORTED_INPUT = 7

test("the pinned reviewer model is returned unchanged", () => {
  const config = { models: { reviewer: "test/reviewer-model#high" } } as FactoryConfig
  expect(resolvedRoleModel(config, "reviewer")).toBe("test/reviewer-model#high")
})

test("an unresolved reviewer model refuses instead of passing an empty reference", () => {
  const refusal =
    "refused: the reviewer model was not resolved before dispatch; a role never falls back to a catalog default"
  expect(() => resolvedRoleModel({ models: {} } as FactoryConfig, "reviewer")).toThrow(refusal)
  expect(() =>
    resolvedRoleModel({ models: { reviewer: "" } } as FactoryConfig, "reviewer"),
  ).toThrow(refusal)
})

test("role turn options carry the configured retry policy and exactly the given signal", () => {
  const deps = { config: { agentRetries: 2, agentRetryBackoffMs: 50 } as FactoryConfig }
  const controller = new AbortController()
  expect(roleTurnOptions(deps, controller.signal, "reviewer")).toEqual({
    retries: 2,
    backoffMs: 50,
    signal: controller.signal,
    onNotice: expect.any(Function),
    onWait: expect.any(Function),
  })
  // An absent scope signal must stay absent rather than fall back to another source.
  expect(roleTurnOptions(deps, undefined, "reviewer").signal).toBeUndefined()
})

test("role turn usage is recorded under the stage the turn belongs to", () => {
  const recorded: [number, string][] = []
  const deps = {
    config: { agentRetries: 2, agentRetryBackoffMs: 50 } as FactoryConfig,
    recordTokens: (delta: TokenTotals, stage: TokenStage) => recorded.push([delta.input, stage]),
  }
  const reported = { ...emptyTokens(), input: REPORTED_INPUT }
  roleTurnOptions(deps, undefined, "integration-review").onUsage?.(reported)
  expect(recorded).toEqual([[REPORTED_INPUT, "integration-review"]])
})

test("read-only architects keep verification authority but every side effect is denied after it", () => {
  const rules = readOnlyArchitectRules()
  expect(rules[0]).toEqual({ action: "*", resource: "*", effect: "allow" })
  // Later rules override the allow-all, so each denial must follow it.
  expect(rules.slice(1)).toEqual(
    [
      "edit",
      ...ACTIONS_PAST_THE_ROLE_SESSION,
      "makina_implement",
      "makina_repair",
      "makina_repair_feedback",
      "makina_plan",
      "makina_config",
      "makina_watch",
    ]
      .map((action) => ({ action, resource: "*", effect: "deny" as const }))
      // Last of all, nothing outside the reviewed checkout is reached.
      .concat([{ action: "external_directory", resource: "*", effect: "deny" }]),
  )
  expect(READ_ONLY_ARCHITECT_DENIED_ACTIONS).toHaveLength(rules.length - 2)
})

test("implementing architects keep edit authority but never reach past their own session or start nested lifecycle runs", () => {
  expect(implementingArchitectRules()).toEqual([
    { action: "*", resource: "*", effect: "allow" },
    ...[
      ...ACTIONS_PAST_THE_ROLE_SESSION,
      "makina_implement",
      "makina_repair",
      "makina_repair_feedback",
      "makina_plan",
      "makina_watch",
    ].map((action) => ({ action, resource: "*", effect: "deny" as const })),
    { action: "external_directory", resource: "*", effect: "deny" },
  ])
})
