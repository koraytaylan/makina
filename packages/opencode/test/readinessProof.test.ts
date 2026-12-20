import { afterEach, expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig, writeFactoryConfigText } from "@makina/core/config.ts"
import { MAKINA_PROOF_EPOCH_KEY } from "@makina/core/externalKeys.ts"
import { verifyRepairFeasibility } from "@makina/core/feasibility.ts"
import {
  type AdmissionOptions,
  implementationAdmission,
} from "@makina/core/feasibilityAdmission.ts"
import { gateSlot, gateSlots } from "@makina/core/gateSlots.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { loadPlan } from "@makina/core/plan.ts"
import { PLAN_SCOPE_DOCUMENT, planDirPath } from "@makina/core/planPaths.ts"
import {
  MAX_READINESS_PROOFS,
  provenReadiness,
  type ReadinessInputs,
  readinessKey,
  recordReadiness,
} from "@makina/core/readinessProof.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { withProgramStub } from "@makina/core/test/programStub.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"
import { feasibilityDirectories, fixture, replaceRecord, SLUG } from "./feasibilityFixtures.ts"

afterEach(() => removeFixtures(feasibilityDirectories.splice(0)))

const CONFIG = parseFactoryConfig('base_branch="main"')
const REUSED = `Readiness proof reused for ${SLUG}`
const READINESS_TOOL = "makina-test-readiness-tool"

/**
 * Longest the test of five full proofs may take. Each proof builds fresh checkouts with many Git starts, which
 * take about two seconds together on an idle machine and several times that while the whole suite runs beside it.
 */
const FIVE_PROOFS_TEST_MS = 30_000

/** Admit the plan and return the outcome with what the admission logged. */
async function admit(root: string, config = CONFIG, onProgress?: AdmissionOptions["onProgress"]) {
  const logged: string[] = []
  const plan = await loadPlan(planDirPath(root, SLUG))
  const outcome = await implementationAdmission(root, plan, config, {
    onProgress,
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

test("an identical admission reuses its proof even with opaque integration-only gates", async () => {
  const { root } = await fixture()
  const config = {
    ...CONFIG,
    gates: [
      { name: "gradle", command: "./gradlew test" },
      { name: "suite", command: "sh -c 'bun test'" },
    ],
  }
  const first = await admit(root, config)
  expect(first.outcome.kind).toBe("ready")
  expect(proved(first.logged)).toBe(true)
  expect(first.logged.some((line) => line.startsWith(REUSED))).toBe(false)
  const second = await admit(root, config)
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
    await withEnv({ [MAKINA_PROOF_EPOCH_KEY]: "changed" }, async () => {
      expect(proved((await admit(root, settings)).logged)).toBe(true)
      expect(proved((await admit(root, settings)).logged)).toBe(false)
    })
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

test.each([
  READINESS_TOOL,
  `if true; then "${READINESS_TOOL}"; fi`,
  `tool=${READINESS_TOOL}; "$tool"`,
])("admission proves %s again after an in-place tool change on the same PATH", async (command) => {
  const { root } = await fixture(command)
  await withProgramStub(READINESS_TOOL, "exit 0", async (file) => {
    expect((await admit(root)).outcome.kind).toBe("ready")
    await writeFile(file, "#!/bin/sh\nexit 1\n")
    await expect(admit(root)).rejects.toThrow("Plan feasibility failed before implementation")
  })
})

test("a declared tool changing during readiness refuses admission and leaves no reusable proof", async () => {
  const { root } = await fixture()
  await replaceRecord(root, PLAN_SCOPE_DOCUMENT, "[bun, git]", `[bun, git, ${READINESS_TOOL}]`)
  await withProgramStub(READINESS_TOOL, "exit 0", async (file) => {
    const { outcome } = await admit(root, CONFIG, async (event) => {
      if (event.kind === "start" && event.gate.name === "budget") {
        await writeFile(file, "#!/bin/sh\nexit 1\n")
      }
    })
    expect(outcome).toEqual({
      kind: "refused",
      reason: `refused: the environment changed while checking readiness for ${SLUG}. Run the plan again.`,
      repairable: false,
    })
    expect(proved((await admit(root)).logged)).toBe(true)
  })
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
  const key = await readinessKey(proof)
  expect(provenReadiness(key)).toBeUndefined()
  recordReadiness(key, ["evidence"])
  expect(provenReadiness(key)).toEqual(["evidence"])
  expect(provenReadiness(await readinessKey({ ...proof, ref: `${COMMIT_C}` }))).toBeUndefined()
  expect(
    provenReadiness(await readinessKey({ ...proof, approvalRef: `${COMMIT_C}` })),
  ).toBeUndefined()
  const [task] = proof.plan.tasks
  const landed = { ...proof.plan, tasks: [{ ...task, status: "done" }] } as ReadinessInputs["plan"]
  expect(provenReadiness(await readinessKey({ ...proof, plan: landed }))).toBeUndefined()
  expect(
    provenReadiness(await readinessKey({ ...proof, root: join(proof.root, "elsewhere") })),
  ).toBeUndefined()
  // The caller owns the evidence it is handed: changing it never changes the remembered proof.
  provenReadiness(key)?.push("tampered")
  expect(provenReadiness(key)).toEqual(["evidence"])
})

test("the process remembers a bounded number of plans' proofs and drops the oldest first", async () => {
  const proof = await inputs()
  const plans = Array.from({ length: MAX_READINESS_PROOFS + 1 }, (_unused, index) => ({
    ...proof,
    plan: { ...proof.plan, slug: `${index}-bounded` },
  }))
  const keys = await Promise.all(plans.map(readinessKey))
  for (const [index, entry] of plans.entries()) {
    recordReadiness(keys[index], [entry.plan.slug])
  }
  expect(provenReadiness(keys[0])).toBeUndefined()
  expect(provenReadiness(keys[1])).toEqual(["1-bounded"])
  expect(provenReadiness(keys[MAX_READINESS_PROOFS])).toEqual([`${MAX_READINESS_PROOFS}-bounded`])
})
