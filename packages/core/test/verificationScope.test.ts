import { expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import { parsePlanChecks, verificationIssue } from "../src/planChecks.ts"
import type { Plan } from "../src/types.ts"
import { unattendedGateIssue, verificationScope } from "../src/verificationScope.ts"
import { COMMIT_OID_LENGTH } from "./checkpointFixtures.ts"
import { taskFixture } from "./planFixture.ts"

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

const plan = {
  checks: [],
  tasks: [taskFixture({ id: "proof" })],
} as unknown as Plan

test.each([
  "# pending",
  "true # pending\n: # also pending",
  "  # first\n\n # second",
  "true # temporary",
  ": # pending",
  "exit 0 # temporary",
  "true;# temporary",
  "# before\ntrue; # after\n# end",
])("placeholder %j cannot supply task or combined-tree proof", (command) => {
  const gate = { name: "contract", command }
  const config = {
    ...parseFactoryConfig("require_unattended_integration_gate = true"),
    gates: [gate],
  }
  const deps = { config, unattended: true, plan }
  const before = structuredClone(deps)
  for (const scope of ["task", "integration"] as const) {
    expect(() => parsePlanChecks([gate], scope)).toThrow(
      "checks[0] (contract) must prove an outcome, not run a no-op command",
    )
  }
  expect(verificationIssue(plan, { ...config, gates: [{ ...gate, scope: "task" }] })).toContain(
    "task 'proof' has no approved lightweight proof",
  )
  expect(unattendedGateIssue(deps)).toContain(
    "unattended implementation requires a combined-tree gate",
  )
  const result = verificationScope([gate])
  expect(result.label).toBe("task-only (integration commands are no-ops)")
  expect(result.result).toContain("no combined-tree proof")
  expect(result.request).toContain("Verification was task-only")
  expect(deps).toEqual(before)
})

test.each([
  "bun test # actual proof",
  "test -f 'path#name'",
  'test -f "#name"',
  "test -f path\\#name",
  "test -f path#name",
  "true#name",
  "true; bun test # actual proof",
  "true # start\nbun test",
  "# start\nbun test",
])("command %j is not classified as a no-op", (command) => {
  const gate = { name: "contract", command }
  const taskGate = { ...gate, scope: "task" as const }
  const config = parseFactoryConfig("require_unattended_integration_gate = true")
  expect(parsePlanChecks([gate], "task")).toEqual([taskGate])
  expect(verificationIssue(plan, { ...config, gates: [taskGate] })).toBeUndefined()
  expect(
    unattendedGateIssue({ config: { ...config, gates: [gate] }, unattended: true, plan }),
  ).toBeUndefined()
  expect(verificationScope([gate]).label).toBe("task and combined-tree")
})
