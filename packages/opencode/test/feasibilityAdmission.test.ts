import { afterEach, expect, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { verifyRepairFeasibility } from "@makina/core/feasibility.ts"
import {
  implementationAdmission,
  implementationPrecheck,
} from "@makina/core/feasibilityAdmission.ts"
import { configuredModelIssue, configuredModelRefusal } from "@makina/core/feasibilityModels.ts"
import { loadPlan } from "@makina/core/plan.ts"
import { verifyFactoryRunRecovery } from "@makina/core/recoverVerify.ts"
import { RepairDriver } from "@makina/core/repairDriver.ts"
import { repairRequiredTargets } from "@makina/core/repairTargets.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"
import {
  feasibilityDirectories,
  fixture,
  models,
  RECORD_NOTE,
  RECORDS_REFUSAL,
  SLUG,
  savedRun,
  scratchDirectory,
  signal,
} from "./feasibilityFixtures.ts"
import { repairSessionHarness } from "./repairSessionHarness.ts"

afterEach(() => removeFixtures(feasibilityDirectories.splice(0)))

test("admission distinguishes refusal from nothing to run by kind, not message text", async () => {
  const { root, plan } = await fixture()
  const config = parseFactoryConfig('base_branch="main"')
  await writeFile(join(root, RECORD_NOTE), "preserve me\n")
  const refused = await implementationAdmission(root, plan, config, {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    log: () => undefined,
  })
  expect(refused).toMatchObject({
    kind: "refused",
    reason: expect.stringContaining(RECORDS_REFUSAL),
  })
  await rm(join(root, RECORD_NOTE))
  const done = { ...plan, tasks: plan.tasks.map((task) => ({ ...task, status: "done" as const })) }
  expect(
    await implementationAdmission(root, done, config, {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
      log: () => undefined,
    }),
  ).toEqual({
    kind: "nothing",
    reason: `nothing to run: every task of ${SLUG} is already done or gated`,
  })
  const logged: string[] = []
  const ready = await implementationAdmission(root, plan, config, {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    log: (line) => logged.push(line),
  })
  expect(ready).toMatchObject({ kind: "ready" })
  // The returned evidence is exactly the preflight and execution blocks, each also logged.
  let evidence: string[]
  if (ready.kind === "ready") {
    ;({ evidence } = ready)
  } else {
    evidence = []
  }
  expect(evidence.map((block) => block.split(" ", 1)[0])).toEqual([
    "Preflight",
    "Execution",
    "Execution",
  ])
  expect(evidence.every((block) => logged.includes(block))).toBe(true)
})

test("only a plan's own defect makes an admission refusal repairable", async () => {
  const { root, plan } = await fixture()
  const config = parseFactoryConfig('base_branch="main"')
  const broad = { ...plan, tasks: plan.tasks.map((task) => ({ ...task, touches: ["src/**"] })) }
  expect(await implementationPrecheck(root, broad, config)).toMatchObject({
    kind: "refused",
    reason: expect.stringContaining("pending tasks exceed the junior-task bounds"),
    repairable: true,
  })
  // The repository's own state is the user's to fix, even when the plan is defective too.
  expect(
    await implementationPrecheck(root, broad, parseFactoryConfig('base_branch="trunk"')),
  ).toMatchObject({ kind: "refused", repairable: false })
  // A pending task without any proof is a witness-stage defect of the plan.
  const unchecked = { ...plan, tasks: plan.tasks.map((task) => ({ ...task, checks: [] })) }
  expect(
    await implementationAdmission(root, unchecked, config, {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
      log: () => undefined,
    }),
  ).toMatchObject({
    kind: "refused",
    repairable: true,
  })
})

const SETTINGS_ISSUE =
  "task 'proof' touch '.claude/settings.json' is host configuration (.claude): OpenCode or Claude Code loads settings, programs or code from it, so no factory role changes it; a person makes that change"

test.each(["task", "chore"] as const)(
  "admission refuses a pending %s that touches host configuration, before any witness",
  async (kind) => {
    const { root, plan } = await fixture()
    const config = parseFactoryConfig('base_branch="main"')
    const configured = {
      ...plan,
      tasks: plan.tasks.map((task) => ({ ...task, kind, touches: [".claude/settings.json"] })),
    }
    expect(await implementationPrecheck(root, configured, config)).toEqual({
      kind: "refused",
      reason: `refused: pending tasks touch host configuration: ${SETTINGS_ISSUE}; take those paths out of the tasks, since a person makes those changes`,
      repairable: true,
    })
  },
)

test("a task past a junior bound that also touches host configuration gets the junior-bound refusal", async () => {
  const { root, plan } = await fixture()
  const config = parseFactoryConfig('base_branch="main"')
  const both = {
    ...plan,
    tasks: plan.tasks.map((task) => ({ ...task, touches: [".claude/settings.json", "src/*.ts"] })),
  }
  expect(await implementationPrecheck(root, both, config)).toEqual({
    kind: "refused",
    reason:
      "refused: pending tasks exceed the junior-task bounds: task 'proof' touch 'src/*.ts' is not one exact file; name each file the task edits; re-plan them as smaller tasks with exact file touches",
    repairable: true,
  })
})

test("the structural precheck refuses, finds nothing, or proceeds without any witness", async () => {
  const { root, plan } = await fixture()
  const config = parseFactoryConfig('base_branch="main"')
  const outside = await scratchDirectory()
  expect(await implementationPrecheck(outside, plan, config)).toMatchObject({
    kind: "refused",
    reason: expect.stringContaining(`refused: ${outside} is not a git repository`),
  })
  expect(
    await implementationPrecheck(root, plan, parseFactoryConfig('base_branch="trunk"')),
  ).toMatchObject({ kind: "refused", reason: expect.stringContaining("base_branch is 'trunk'") })
  await writeFile(join(root, RECORD_NOTE), "preserve me\n")
  expect(await implementationPrecheck(root, plan, config)).toMatchObject({
    kind: "refused",
    reason: expect.stringContaining(RECORDS_REFUSAL),
    repairable: false,
  })
  await rm(join(root, RECORD_NOTE))
  const done = { ...plan, tasks: plan.tasks.map((task) => ({ ...task, status: "done" as const })) }
  expect(await implementationPrecheck(root, done, config)).toMatchObject({ kind: "nothing" })
  expect(await implementationPrecheck(root, plan, config)).toEqual({
    kind: "proceed",
    saved: undefined,
  })
})

test("a configured model issue names the first missing role in role order and skips unset roles", async () => {
  const config = parseFactoryConfig(
    [
      'base_branch = "main"',
      "[models]",
      'reviewer = "test/missing-reviewer"',
      'developer = "test/missing-developer"',
      'architect = "test/present"',
    ].join("\n"),
  )
  const lookups: string[] = []
  const modelExists = (model: string, root: string) => {
    lookups.push(`${model} in ${root}`)
    return Promise.resolve(model === "test/present")
  }
  expect(
    await configuredModelIssue("/repository", config, {
      grammar: OPENCODE_MODEL_GRAMMAR,
      modelExists,
    }),
  ).toBe(configuredModelRefusal("developer", "test/missing-developer", OPENCODE_MODEL_GRAMMAR))
  // Every configured role is looked up exactly once; unset roles never are.
  const expected = [
    "test/missing-developer in /repository",
    "test/missing-reviewer in /repository",
    "test/present in /repository",
  ]
  expect(lookups).toHaveLength(expected.length)
  expect(new Set(lookups)).toEqual(new Set(expected))
  expect(
    await configuredModelIssue("/repository", config, { grammar: OPENCODE_MODEL_GRAMMAR }),
  ).toBeUndefined()
  expect(
    await configuredModelIssue("/repository", config, {
      grammar: OPENCODE_MODEL_GRAMMAR,
      modelExists: () => Promise.resolve(true),
    }),
  ).toBeUndefined()
})

test("admission checks the cheap structure before configured models, then refuses a missing model", async () => {
  const { root, plan } = await fixture()
  const config = parseFactoryConfig(
    ['base_branch = "main"', "[models]", 'reviewer = "test/missing"'].join("\n"),
  )
  const lookups: string[] = []
  const modelExists = (model: string) => {
    lookups.push(model)
    return Promise.resolve(false)
  }
  await writeFile(join(root, RECORD_NOTE), "preserve me\n")
  expect(
    await implementationAdmission(root, plan, config, {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
      log: () => undefined,
      modelExists,
    }),
  ).toMatchObject({ kind: "refused", reason: expect.stringContaining(RECORDS_REFUSAL) })
  expect(lookups).toEqual([])
  await rm(join(root, RECORD_NOTE))
  const logged: string[] = []
  expect(
    await implementationAdmission(root, plan, config, {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
      log: (line) => logged.push(line),
      modelExists,
    }),
  ).toEqual({
    kind: "refused",
    reason: configuredModelRefusal("reviewer", "test/missing", OPENCODE_MODEL_GRAMMAR),
    repairable: false,
  })
  expect(lookups).toEqual(["test/missing"])
  // The model refusal precedes every witness.
  expect(logged).toEqual([])
  expect(configuredModelRefusal("reviewer", "test/missing", OPENCODE_MODEL_GRAMMAR)).toBe(
    'refused: factory.toml models.reviewer = "test/missing" is not an available model in this opencode — fix or remove it; the factory never substitutes a model on its own',
  )
})

test("repair cannot accept a consistent saved run whose unstarted task remains infeasible", async () => {
  const { root } = await fixture("test 24 -ge 31")
  await savedRun(root)
  await verifyFactoryRunRecovery(root, SLUG)
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("Plan feasibility failed")
  const h = repairSessionHarness(root)
  h.api.environment = () => Promise.resolve()
  h.sessions.set("conversation", { title: "conversation" })
  const driver = new RepairDriver({
    api: h.api,
    root,
    parentId: "conversation",
    brief: "Repair every pending task",
    config: { ...parseFactoryConfig('base_branch="main"'), integrationReviewIterations: 1 },
    models,
    turns: { retries: 1, backoffMs: 1 },
    requiredTargets: await repairRequiredTargets(root, ""),
  })
  expect(await driver.advance(signal())).toMatchObject({ stage: "review" })
  const outcome = await driver.advance(signal())
  expect(outcome.outcome?.ok).toBe(false)
  expect(outcome.evidence).toContain("Plan feasibility failed")
  await driver.dispose()
})

test("repair executes passing baseline witnesses without pretending pending product work is done", async () => {
  const { root } = await fixture("test 55 -ge 31")
  // Repair keeps the admission's returned evidence blocks, never log text matched by prefix.
  const evidence = await verifyRepairFeasibility(root, SLUG, {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
  })
  expect(evidence.map((block) => block.split(" ", 2).join(" "))).toEqual([
    `Preflight '${SLUG}'`,
    "Execution 'execution':",
    "Execution 'integration-execution':",
  ])
  await savedRun(root)
  await verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR })
  const plan = await loadPlan(join(root, "docs/plans", SLUG))
  expect(plan.tasks[0].status).toBe("todo")
  expect(plan.tasks[0].mergedAs).toBe("")
})
