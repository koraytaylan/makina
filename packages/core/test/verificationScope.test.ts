import { expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import type { Plan } from "../src/types.ts"
import { unattendedGateIssue } from "../src/verificationScope.ts"
import { COMMIT_OID_LENGTH } from "./checkpointFixtures.ts"

test("strict unattended delivery of a kept feedback answer depends on its saved proof", () => {
  const config = parseFactoryConfig("require_unattended_integration_gate = true")
  const deps = { unattended: true, config, plan: { checks: [] } as unknown as Plan }
  const kept = { kept: "a".repeat(COMMIT_OID_LENGTH), gated: true as const }
  expect(unattendedGateIssue(deps, { ...kept, combinedTreeProof: true })).toBeUndefined()
  const expected = "the kept feedback answer has no recorded combined-tree proof"
  expect(unattendedGateIssue(deps, kept)).toContain(expected)
  expect(unattendedGateIssue(deps, { ...kept, combinedTreeProof: false })).toContain(expected)
  expect(unattendedGateIssue({ ...deps, unattended: false }, kept)).toBeUndefined()
  expect(unattendedGateIssue({ ...deps, config: parseFactoryConfig("") }, kept)).toBeUndefined()
})

test("a configured integration gate or an unscoped legacy gate admits a strict unattended run", () => {
  const config = parseFactoryConfig("require_unattended_integration_gate = true")
  const gate = { name: "contract", command: "bun run contract" }
  const deps = { config, unattended: true, plan: { checks: [] } as unknown as Plan }
  config.gates = [gate]
  expect(unattendedGateIssue(deps)).toBeUndefined()
  config.gates = [{ ...gate, scope: "integration" }]
  expect(unattendedGateIssue(deps)).toBeUndefined()
  config.gates = [{ ...gate, scope: "task" }]
  expect(unattendedGateIssue(deps)).toContain(
    "unattended implementation requires a combined-tree gate",
  )
})
