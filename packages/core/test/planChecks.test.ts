import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "../src/config.ts"
import { TIMEOUT_MS_KEY } from "../src/externalKeys.ts"
import { runGates } from "../src/gates.ts"
import {
  acceptanceChecks,
  architectTaskChecks,
  finalSweepChecks,
  integrationChecks,
  landingChecks,
  parsePlanChecks,
  planScopedChecks,
  preflightChecks,
  taskChecks,
  verificationIssue,
} from "../src/planChecks.ts"
import type { Plan } from "../src/types.ts"
import { scratchDirectories } from "./execution.ts"
import { taskFixture } from "./planFixture.ts"

const task = taskFixture({
  file: "0101-proof",
  id: "proof",
  title: "Add proof",
  workstream: "0100",
  touches: ["src/proof.ts"],
  body: "Implement and prove",
  doneWhen: "bun test test/proof.test.ts exits 0",
})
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

test("a task is accepted against the task tier alone, and the repo-wide gates belong to the plan tier", () => {
  const config = { ...parseFactoryConfig(""), gates: [focused, { name: "lint", command: "lint" }] }
  const owned = { ...task, checks: [focused] }
  const approved = { ...plan, checks: [group], tasks: [owned] }
  // The task tier: the task's own proof and the configured task-scoped gates.
  expect(acceptanceChecks(owned, config).map((gate) => gate.name)).toEqual(["focused"])
  // The plan tier: the configured gate that is not task-scoped and the plan's own check.
  expect(planScopedChecks(approved, config).map((gate) => gate.name)).toEqual(["lint", "group"])
  // Another task's acceptance carries the task tier alone as well.
  expect(acceptanceChecks(task, config).map((gate) => gate.name)).toEqual(["focused"])
})

test("a plan check that conflicts with a same-named task check is refused", () => {
  const conflicting = { ...focused, command: "bun test other.test.ts" }
  const approved = { ...plan, checks: [{ ...conflicting, scope: "integration" as const }] }
  const owned = { ...task, checks: [focused] }
  expect(() =>
    architectTaskChecks({ ...approved, tasks: [owned] }, owned, parseFactoryConfig("")),
  ).toThrow("conflicts")
  expect(verificationIssue({ ...approved, tasks: [owned] }, parseFactoryConfig(""))).toContain(
    "conflicts",
  )
})

test("identical plan-tier declarations merge, and a different input closure stays its own gate", () => {
  const config = {
    ...parseFactoryConfig(""),
    gates: [{ name: "compile", command: "bun run compile" }],
  }
  const same = { ...plan, checks: [{ name: "compile-again", command: "bun run compile" }] }
  // The same command proves the same thing, so it runs once and keeps the first name.
  expect(planScopedChecks(same, config).map((gate) => gate.name)).toEqual(["compile"])
  // A declared input closure judges a different tree, so it is never merged away.
  const declared = {
    ...plan,
    checks: [{ name: "compile-declared", command: "bun run compile", inputs: ["src/**"] }],
  }
  expect(planScopedChecks(declared, config).map((gate) => gate.name)).toEqual([
    "compile",
    "compile-declared",
  ])
})

test("integration runs combined-tree task proofs as well as required group commands", () => {
  const approved = { ...plan, checks: [group], tasks: [{ ...task, checks: [focused] }] }
  expect(integrationChecks(approved, parseFactoryConfig(""))).toEqual([
    group,
    { ...focused, name: "proof/focused" },
  ])
})

test("the architect catalog and final sweep retain plan-tier checks with distinct deadlines", () => {
  const shortDeadline = 1000
  const longDeadline = 2000
  const short = { ...group, name: "short", timeoutMs: shortDeadline }
  const long = { ...group, name: "long", timeoutMs: longDeadline }
  const repeat = { ...long, name: "long-repeat" }
  const config = { ...parseFactoryConfig(""), gates: [short] }
  const approved = { ...plan, checks: [long, repeat] }

  expect(finalSweepChecks(approved, config)).toEqual({
    gates: [short, long],
    repeats: [{ name: repeat.name, standsIn: long.name }],
  })
  expect(integrationChecks(approved, config)).toEqual([short, long])
})

test("integration packet proofs are cacheable only through an author-declared input closure", () => {
  const declared = { ...focused, name: "declared", inputs: ["src/proof.ts", "test/**"] }
  const approved = { ...plan, tasks: [{ ...task, checks: [focused, declared] }] }
  const gates = integrationChecks(approved, parseFactoryConfig(""))
  // Touches are mutation hints, never a dependency closure: an undeclared proof always reruns.
  expect(gates.find((gate) => gate.name === "proof/focused")?.inputs).toBeUndefined()
  expect(gates.find((gate) => gate.name === "proof/declared")?.inputs).toEqual(declared.inputs)
})

/** A factory configuration whose only gate is an unscoped, integration-only legacy check. */
const UNSCOPED_LINT_CONFIG = '[[gates]]\nname = "lint"\ncommand = "bun run check"\n'

test("an approved plan check identical to an unscoped configured gate merges into its integration form", () => {
  const config = parseFactoryConfig(UNSCOPED_LINT_CONFIG)
  const [configured] = config.gates
  expect(configured.scope).toBeUndefined()
  const checks = parsePlanChecks([configured], "integration")
  expect(integrationChecks({ ...plan, tasks: [], checks }, config)).toEqual(checks)
  const continuous = parseFactoryConfig(`${UNSCOPED_LINT_CONFIG}after_landing = true`)
  const combined = { ...plan, checks: [...(checks ?? []), group] }
  expect(landingChecks(combined, continuous).gates).toEqual(continuous.gates)
  expect(finalSweepChecks(combined, continuous).gates).toEqual([...(checks ?? []), group])
  const conflicting = parsePlanChecks([{ ...configured, command: "bun test" }], "integration")
  expect(() => integrationChecks({ ...plan, tasks: [], checks: conflicting }, config)).toThrow(
    `check '${configured.name}' conflicts with factory configuration`,
  )
})

test("a task-scoped configured gate still conflicts with a same-command integration plan check", () => {
  const config = parseFactoryConfig("")
  const scoped = { ...config, gates: [{ ...focused }] }
  const checks = parsePlanChecks([{ name: focused.name, command: focused.command }], "integration")
  expect(() => integrationChecks({ ...plan, tasks: [], checks }, scoped)).toThrow(
    `check '${focused.name}' conflicts with factory configuration`,
  )
})

const scratch = scratchDirectories("makina-plan-checks-")
test("an undeclared integration packet proof reruns after a dependency outside its touches changes", async () => {
  const root = await scratch()
  await mkdir(join(root, "src"))
  await writeFile(join(root, "src", "proof.ts"), "owned\n")
  await writeFile(join(root, "src", "dep.ts"), "before\n")
  const proof = { ...focused, command: "printf x >> runs; cat src/dep.ts" }
  const approved = { ...plan, tasks: [{ ...task, checks: [proof] }] }
  const gate = integrationChecks(approved, parseFactoryConfig("")).find(
    (candidate) => candidate.name === "proof/focused",
  )
  if (!gate) {
    throw new Error("integration proof is missing")
  }
  expect((await runGates([gate], root, () => undefined))[0]?.output).toContain("before")
  await writeFile(join(root, "src", "dep.ts"), "after\n")
  const [rerun] = await runGates([gate], root, () => undefined)
  expect(rerun?.output).toContain("after")
  expect(rerun?.reused).not.toBe(true)
  expect(await readFile(join(root, "runs"), "utf8")).toBe("xx")
})

test("conflict messages name the declarations a packet check collides with", () => {
  const preflight = { ...plan, preflightChecks: [{ ...focused, command: "bun test other" }] }
  const owned = { ...task, checks: [focused] }
  const planned = { ...preflight, tasks: [owned] }
  expect(() => architectTaskChecks(planned, owned, parseFactoryConfig(""))).toThrow(
    "check 'focused' conflicts with integration or preflight checks",
  )
  expect(verificationIssue(planned, parseFactoryConfig(""))).toBe(
    "check 'focused' conflicts with integration or preflight checks",
  )
  const setup = { name: "deps", command: "bun install" }
  const conflictingSetup = {
    ...task,
    setupChecks: [setup],
    checks: [{ ...focused, setup: [{ ...setup, command: "npm ci" }] }],
  }
  expect(() => taskChecks(conflictingSetup, parseFactoryConfig(""))).toThrow(
    "check 'deps' conflicts with shared setup checks",
  )
})

test("a missing proof is refused before a later conflict and each pending task is checked once", () => {
  const owned = { ...task, checks: [focused] }
  const missing = { ...task, id: "missing", file: "0102-missing", checks: undefined }
  const conflicting = {
    ...plan,
    preflightChecks: [{ ...focused, command: "bun test other" }],
    tasks: [missing, owned],
  }
  expect(verificationIssue(conflicting, parseFactoryConfig(""))).toContain(
    "task 'missing' has no approved lightweight proof",
  )
  const many = Array.from({ length: 3 }, (_, index) => ({
    ...owned,
    id: `t${index}`,
    file: `010${index}-t`,
  }))
  expect(verificationIssue({ ...plan, tasks: many }, parseFactoryConfig(""))).toBeUndefined()
})

test("architect takeover retains local packet names and plan setup for a shared baseline", () => {
  const owned = { ...task, checks: [focused] }
  const setup = { name: "deps", command: "bun install" }
  const base = { ...group, name: "baseline" }
  const setupChecks = [setup]
  const prepared = { ...plan, checks: [group], setupChecks, preflightChecks: [base, group] }
  expect(preflightChecks(prepared)).toEqual([base, { ...group, setup: [setup] }])
  const gates = architectTaskChecks({ ...prepared, tasks: [owned] }, owned, parseFactoryConfig(""))
  expect(gates.find((gate) => gate.name === "focused")).toEqual(focused)
  expect(gates.find((gate) => gate.name === "proof/focused")?.command).toBe(focused.command)
  // The plan tier judges the plan, not this task, so it runs only by name.
  const shared = { ...group, setup: [setup], requestOnly: true as const }
  expect(gates.filter((gate) => gate.name === group.name)).toEqual([shared])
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
    [{ ...focused, inputs: ["."] }],
    [{ ...focused, [TIMEOUT_MS_KEY]: 0 }],
  ]) {
    expect(() => parsePlanChecks(checks, "task")).toThrow()
  }
  expect(parsePlanChecks(undefined, "task")).toBeUndefined()
  expect(parsePlanChecks([{ name: group.name, command: group.command }], "integration")).toEqual([
    group,
  ])
})

test("proof declaration errors name the offending entry and every repeated name", () => {
  const unit = { name: "unit", command: "bun test" }
  const lint = { name: "lint", command: "bun run check" }
  expect(() => parsePlanChecks([unit, { ...lint, scope: "integration" }], "task")).toThrow(
    "checks[1] (lint) in this document must have task scope",
  )
  expect(() =>
    parsePlanChecks([unit, { name: "noop", command: "exit 0" }], "task", "setup_checks"),
  ).toThrow("setup_checks[1] (noop) must prove an outcome, not run a no-op command")
  expect(() => parsePlanChecks([unit, lint, unit, lint, unit], "task")).toThrow(
    "checks must have unique names within their document; repeated: 'unit', 'lint'",
  )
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
