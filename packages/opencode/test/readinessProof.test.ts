import { afterEach, expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig, writeFactoryConfigText } from "@makina/core/config.ts"
import { verifyRepairFeasibility } from "@makina/core/feasibility.ts"
import { implementationAdmission } from "@makina/core/feasibilityAdmission.ts"
import { gateSlot, gateSlots } from "@makina/core/gateSlots.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { loadPlan } from "@makina/core/plan.ts"
import {
  MAX_READINESS_PROOFS,
  provenReadiness,
  type ReadinessInputs,
  recordReadiness,
} from "@makina/core/readinessProof.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"
import { feasibilityDirectories, fixture, SLUG } from "./feasibilityFixtures.ts"

afterEach(() => removeFixtures(feasibilityDirectories.splice(0)))

const CONFIG = parseFactoryConfig('base_branch="main"')
const REUSED = `Readiness proof reused for ${SLUG}`

/** An environment variable no host sets, so setting it changes the proof's environment. */
const CHANGED_VARIABLE = "MAKINA_READINESS_TEST"

/**
 * Longest the test of five full proofs may take. Each proof builds fresh checkouts with many Git starts, which
 * take about two seconds together on an idle machine and several times that while the whole suite runs beside it.
 */
const FIVE_PROOFS_TEST_MS = 30_000

/** Admit the plan and return the outcome with what the admission logged. */
async function admit(root: string, config = CONFIG) {
  const logged: string[] = []
  const plan = await loadPlan(join(root, "docs/plans", SLUG))
  const outcome = await implementationAdmission(root, plan, config, {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    log: (line) => logged.push(line),
  })
  return { outcome, logged }
}

/** Whether an admission ran its fresh-checkout proofs, read from the witness lines it logged. */
const proved = (logged: readonly string[]) => logged.some((line) => line.startsWith("Preflight '"))

/** Three distinct commit ids; the registry only compares them. */
const [COMMIT_A, COMMIT_B, COMMIT_C] = ["a", "b", "c"].map((digit) => digit.padEnd(2, digit))

/** Inputs of a proof that never ran, for the registry's own rules. */
async function inputs(): Promise<ReadinessInputs> {
  const { root, plan } = await fixture()
  return { root, plan, config: CONFIG, ref: `${COMMIT_A}`, approvalRef: `${COMMIT_B}` }
}

test("an admission on the inputs the last one passed on reuses its evidence and runs no proof", async () => {
  const { root } = await fixture()
  const first = await admit(root)
  expect(first.outcome.kind).toBe("ready")
  expect(proved(first.logged)).toBe(true)
  expect(first.logged.some((line) => line.startsWith(REUSED))).toBe(false)
  const second = await admit(root)
  expect(second.outcome).toEqual(first.outcome)
  expect(proved(second.logged)).toBe(false)
  expect(second.logged).toEqual([
    `${REUSED}: the plan, the settings, the environment and both baseline commits are the ones it last passed on`,
  ])
})

test("the admission after a repair's own proof reuses that proof", async () => {
  const { root } = await fixture()
  const repair = await verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR })
  const resumed = await admit(root)
  expect(proved(resumed.logged)).toBe(false)
  expect(resumed.outcome).toEqual({ kind: "ready", evidence: repair })
})

test(
  "a new base commit, changed settings or a changed environment each prove readiness again",
  async () => {
    const { root } = await fixture()
    await admit(root)
    const settings = { ...CONFIG, concurrency: CONFIG.concurrency + 1 }
    expect(proved((await admit(root, settings)).logged)).toBe(true)
    const environment = await withEnv({ [CHANGED_VARIABLE]: "changed" }, () => admit(root))
    expect(proved(environment.logged)).toBe(true)
    await writeFile(join(root, "unrelated.txt"), "new base content\n")
    await commitAll(root, "test: move the base")
    expect(proved((await admit(root)).logged)).toBe(true)
    // Each of those proofs replaced the plan's remembered one, so only the last inputs are reused.
    expect(proved((await admit(root)).logged)).toBe(false)
    expect(proved((await admit(root, settings)).logged)).toBe(true)
  },
  FIVE_PROOFS_TEST_MS,
)

test("a failed readiness proof is never remembered", async () => {
  const { root } = await fixture("exit 1")
  const refusal = "Plan feasibility failed before implementation"
  await expect(admit(root)).rejects.toThrow(refusal)
  await expect(admit(root)).rejects.toThrow(refusal)
})

test("a repair proof queues at the configured limit and releases it after a failed preflight", async () => {
  const { root } = await fixture("exit 1")
  await writeFactoryConfigText(root, 'base_branch="main"\ngate_slots=1')
  const held = await gateSlot()
  let waited = false
  try {
    await expect(
      verifyRepairFeasibility(root, SLUG, {
        modelGrammar: OPENCODE_MODEL_GRAMMAR,
        onProgress: (event) => {
          if (event.kind === "wait") {
            waited = true
            held()
          }
        },
      }),
    ).rejects.toThrow("Plan feasibility failed before implementation")
    expect(waited).toBe(true)
  } finally {
    held()
  }
  const next = await gateSlot()
  try {
    expect(gateSlots().saturated()).toBe(false)
  } finally {
    next()
  }
})

test("a remembered proof answers only for every input it was recorded with", async () => {
  const proof = await inputs()
  expect(provenReadiness(proof)).toBeUndefined()
  recordReadiness(proof, ["evidence"])
  expect(provenReadiness(proof)).toEqual(["evidence"])
  expect(provenReadiness({ ...proof, ref: `${COMMIT_C}` })).toBeUndefined()
  expect(provenReadiness({ ...proof, approvalRef: `${COMMIT_C}` })).toBeUndefined()
  const [task] = proof.plan.tasks
  const landed = { ...proof.plan, tasks: [{ ...task, status: "done" }] } as ReadinessInputs["plan"]
  expect(provenReadiness({ ...proof, plan: landed })).toBeUndefined()
  expect(provenReadiness({ ...proof, root: join(proof.root, "elsewhere") })).toBeUndefined()
  // The caller owns the evidence it is handed: changing it never changes the remembered proof.
  provenReadiness(proof)?.push("tampered")
  expect(provenReadiness(proof)).toEqual(["evidence"])
})

test("the process remembers a bounded number of plans' proofs and drops the oldest first", async () => {
  const proof = await inputs()
  const plans = Array.from({ length: MAX_READINESS_PROOFS + 1 }, (_unused, index) => ({
    ...proof,
    plan: { ...proof.plan, slug: `${index}-bounded` },
  }))
  for (const entry of plans) {
    recordReadiness(entry, [entry.plan.slug])
  }
  expect(provenReadiness(plans[0] as ReadinessInputs)).toBeUndefined()
  expect(provenReadiness(plans[1] as ReadinessInputs)).toEqual(["1-bounded"])
  expect(provenReadiness(plans.at(-1) as ReadinessInputs)).toEqual([
    `${MAX_READINESS_PROOFS}-bounded`,
  ])
})
