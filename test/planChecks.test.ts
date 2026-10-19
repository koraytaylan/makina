import { expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import {
  architectTaskChecks,
  integrationChecks,
  parsePlanChecks,
  SHARED_PROOF_INPUTS,
  taskChecks,
  verificationIssue,
} from "../src/planChecks.ts"
import type { Plan, Task } from "../src/types.ts"

const task: Task = {
  file: "0101-proof",
  id: "proof",
  title: "Add proof",
  workstream: "0100",
  kind: "task",
  dependsOn: [],
  gated: false,
  touches: ["src/proof.ts"],
  status: "todo",
  mergedAs: "",
  body: "Implement and prove",
  doneWhen: "bun test test/proof.test.ts exits 0",
}
const plan: Plan = {
  dir: "/repo/docs/plans/0001-proof",
  relPath: "docs/plans/0001-proof",
  slug: "0001-proof",
  dependsOn: [],
  status: "todo",
  scope: "Add proof",
  architecture: "Pure proof",
  tasks: [task],
}
const focused = { name: "focused", command: "bun test test/proof.test.ts", scope: "task" as const }
const group = { name: "group", command: "bun run test", scope: "integration" as const }

test("approved packet commands acquire task authority without relying on local configuration", () => {
  const checks = parsePlanChecks([{ name: focused.name, command: focused.command }], "task")
  const approved = { ...task, checks }
  expect(taskChecks(approved, parseFactoryConfig(""))).toEqual([focused])
  expect(verificationIssue({ ...plan, tasks: [approved] }, parseFactoryConfig(""))).toBeUndefined()
  expect(taskChecks(task, parseFactoryConfig(""))).toEqual([])
  expect(verificationIssue(plan, parseFactoryConfig(""))).toContain("no approved lightweight proof")
})

test("integration runs combined-tree task proofs as well as required group commands", () => {
  const approved = { ...plan, checks: [group], tasks: [{ ...task, checks: [focused] }] }
  expect(integrationChecks(approved, parseFactoryConfig(""))).toEqual([
    { name: "true", command: "true" },
    group,
    { ...focused, name: "proof/focused", inputs: [...task.touches, ...SHARED_PROOF_INPUTS] },
  ])
})

test("integration packet proofs declare their owned and shared input closure", () => {
  const approved = { ...plan, tasks: [{ ...task, checks: [focused] }] }
  const gate = integrationChecks(approved, parseFactoryConfig("")).find(
    (candidate) => candidate.name === "proof/focused",
  )
  expect(gate?.inputs).toContain("src/proof.ts")
  expect(gate?.inputs).toContain("scripts/**")
  expect(gate?.inputs).toContain("tests/support/**")
})

test("architect takeover exposes the current packet check under its advertised local name", () => {
  const owned = { ...task, checks: [focused] }
  const gates = architectTaskChecks(
    { ...plan, tasks: [owned], checks: [group] },
    owned,
    parseFactoryConfig(""),
  )
  expect(gates.find((gate) => gate.name === "focused")).toEqual(focused)
  expect(gates.find((gate) => gate.name === "proof/focused")?.command).toBe(focused.command)
  expect(gates.find((gate) => gate.name === "group")).toEqual(group)
})

test("malformed, no-op, duplicate and wrong-scope proof declarations fail closed", () => {
  for (const checks of [
    null,
    [],
    "bun test",
    [{}],
    [{ name: "x", command: "true" }],
    [{ name: "x", command: ":" }],
    [{ name: "x", command: "exit 0" }],
    [{ ...group }],
    [focused, focused],
    [{ ...focused, inputs: ["../outside"] }],
    [{ ...focused, timeout_ms: 0 }],
  ]) {
    expect(() => parsePlanChecks(checks, "task")).toThrow()
  }
  expect(parsePlanChecks(undefined, "task")).toBeUndefined()
  expect(parsePlanChecks([{ name: group.name, command: group.command }], "integration")).toEqual([
    group,
  ])
})

test("configured commands cannot be silently replaced by packet declarations", () => {
  const config = parseFactoryConfig(
    `[[gates]]
name = "focused"
command = "bun test existing.test.ts"
scope = "task"
`,
  )
  const approved = { ...task, checks: [focused] }
  expect(() => taskChecks(approved, config)).toThrow("conflicts")
  expect(verificationIssue({ ...plan, tasks: [approved] }, config)).toContain("conflicts")
  const matching = {
    ...task,
    checks: [{ command: focused.command, scope: focused.scope, name: focused.name }],
  }
  expect(taskChecks(matching, { ...config, gates: [focused] })).toEqual([focused])
})

test("gated/completed tasks do not require new task authority and no-op configured checks do not qualify", () => {
  const config = {
    ...parseFactoryConfig(""),
    gates: [{ name: "noop", command: "true", scope: "task" as const }],
  }
  expect(verificationIssue(plan, config)).toContain("no approved lightweight proof")
  expect(verificationIssue({ ...plan, tasks: [{ ...task, gated: true }] }, config)).toBeUndefined()
  expect(
    verificationIssue({ ...plan, tasks: [{ ...task, status: "done" }] }, config),
  ).toBeUndefined()
})
