import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { checkoutSnapshot } from "../src/checkoutSnapshot.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { runGates } from "../src/gates.ts"
import { noop } from "../src/noop.ts"
import {
  architectTaskChecks,
  finalSweepChecks,
  landingChecks,
  parsePlanChecks,
} from "../src/planChecks.ts"
import { recordedPlanTierProofs } from "../src/planTierProofs.ts"
import { persistedProofDirectory } from "../src/proofCache.ts"
import type { FactoryConfig, Plan } from "../src/types.ts"
import { verificationRegistry } from "../src/verificationRegistry.ts"
import { withStateHome } from "./env.ts"
import { removeFixtures, scratchDirectories } from "./execution.ts"
import { checkout, gatesDirectories } from "./gatesFixtures.ts"
import { taskFixture } from "./planFixture.ts"
import { checkoutFixture } from "./verificationFixtures.ts"

afterEach(() => removeFixtures(gatesDirectories.splice(0)))
const scratch = scratchDirectories("makina-plan-tier-proofs-")

const task = taskFixture({
  file: "0101-proof",
  id: "proof",
  title: "Add proof",
  workstream: "0100",
  touches: ["input"],
  body: "Implement and prove",
  doneWhen: "cat input exits 0",
  checks: [{ name: "focused", command: "cat input", scope: "task" }],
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

/** A configured repo-wide gate, unique per test so no earlier proof is reused. */
function configWith(command: string): FactoryConfig {
  return { ...parseFactoryConfig(""), gates: [{ name: "check", command }] }
}

/** Run one architect catalog gate by name, checked, as `makina_verify` does. */
function verifyByName(config: FactoryConfig, root: string, name: string) {
  const gates = architectTaskChecks(plan, task, config).filter((gate) => gate.name === name)
  return runGates(gates, root, noop, { rejectCheckoutChanges: true })
}

test.each([{ closure: "whole checkout" }, { closure: "declared inputs", inputs: ["input"] }])(
  "a landing proof with $closure is reused by the same approved final gate",
  async ({ inputs }) => {
    const h = await checkoutFixture(scratch)
    try {
      const config = parseFactoryConfig(
        `[[gates]]
name = "${h.gate.name}"
command = ${JSON.stringify(h.gate.command)}
after_landing = true
`,
      )
      if (inputs) {
        config.gates[0].inputs = [...inputs]
      }
      const approved = { ...plan, checks: parsePlanChecks([{ ...h.gate, inputs }], "integration") }
      const options = { rejectCheckoutChanges: true }
      const first = await runGates(landingChecks(approved, config).gates, h.root, noop, options)
      expect(first).toMatchObject([{ passed: true }])
      const final = await runGates(finalSweepChecks(approved, config).gates, h.root, noop, options)
      expect(final).toMatchObject([{ passed: true, reused: true }])
      expect(final[0]?.output).toContain(`gate '${h.gate.name}'`)
      expect(await h.count()).toBe(1)
    } finally {
      await h.cleanup()
    }
  },
)

test("a repo-wide gate a role proved through verify on this checkout is read back without running", async () => {
  const root = await checkout()
  const config = configWith("cat input # plan-tier proof read back")
  expect(await verifyByName(config, root, "check")).toMatchObject([{ passed: true }])
  verificationRegistry().cache.clear()
  const proofs = await recordedPlanTierProofs({ plan, task, config }, root)
  expect(proofs).toHaveLength(1)
  expect(proofs[0]).toMatchObject({ passed: true, reused: true })
  expect(proofs[0]?.output).toContain("gate 'check'")
})

test("role-requested evidence survives a scheduling change, while ordinary proofs are omitted", async () => {
  const root = await checkout()
  const config = configWith("cat input # scheduled plan-tier proof")
  const [gate] = config.gates
  const checks = { rejectCheckoutChanges: true }
  const scheduled = {
    ...config,
    gates: [{ ...gate, afterLanding: true as const, scope: "integration" as const }],
  }
  expect(await runGates([gate], root, noop, checks)).toMatchObject([{ passed: true }])
  expect(await recordedPlanTierProofs({ plan, task, config: scheduled }, root)).toEqual([])
  expect(await verifyByName(config, root, gate.name)).toMatchObject([{ passed: true }])
  verificationRegistry().cache.clear()
  expect(await recordedPlanTierProofs({ plan, task, config: scheduled }, root)).toMatchObject([
    { passed: true, reused: true, output: expect.stringContaining(`gate '${gate.name}'`) },
  ])
})

test("an unrequested plan check never reads the checkout, even beside a recorded proof", async () => {
  const root = await checkout()
  const config = configWith("cat input")
  config.gates.push({ name: "other", command: "cat input", inputs: ["input"] })
  await verifyByName(config, root, "other")
  const snapshot = spyOn(await import("../src/checkoutSnapshot.ts"), "checkoutSnapshot")
  const hash = spyOn(await import("../src/snapshotEntries.ts"), "hashRegularFile")
  try {
    const proofs = await recordedPlanTierProofs({ plan, task, config }, root)
    expect(proofs).toHaveLength(1)
    expect(snapshot).not.toHaveBeenCalled()
    expect(hash).toHaveBeenCalledTimes(1)
    config.gates = [{ name: "absent", command: "cat input", inputs: ["input"] }]
    expect(await recordedPlanTierProofs({ plan, task, config }, root)).toEqual([])
    expect(hash).toHaveBeenCalledTimes(1)
  } finally {
    snapshot.mockRestore()
    hash.mockRestore()
  }
})

test("an unreadable disk index still finds an in-memory proof and rechecks overlapping inputs", () =>
  withStateHome("makina-evidence-", async () => {
    const root = await checkout()
    await mkdir(join(root, "out"))
    const file = join(root, "out", "dep")
    await writeFile(file, "a")
    await mkdir(join(persistedProofDirectory(), ".."), { recursive: true })
    await writeFile(persistedProofDirectory(), "unavailable")
    const config = configWith("cat out/dep")
    config.gates[0].inputs = ["out/dep", "out", "out/**"]
    await verifyByName(config, root, "check")
    expect(await recordedPlanTierProofs({ plan, task, config }, root)).toHaveLength(1)
    await writeFile(file, "b")
    expect(await recordedPlanTierProofs({ plan, task, config }, root)).toEqual([])
  }))

test("no repo-wide proof is reported when none was recorded or the checkout changed since", async () => {
  const root = await checkout()
  const config = configWith("cat input # plan-tier proof gone stale")
  expect(await recordedPlanTierProofs({ plan, task, config }, root)).toEqual([])
  expect(await verifyByName(config, root, "check")).toMatchObject([{ passed: true }])
  await writeFile(join(root, "input"), "changed\n")
  expect(await recordedPlanTierProofs({ plan, task, config }, root)).toEqual([])
})

test("a failed repo-wide proof and the task's own gates are never reported as repo-wide evidence", async () => {
  const root = await checkout()
  const config = configWith("cat input; exit 1 # plan-tier failure")
  expect(await verifyByName(config, root, "check")).toMatchObject([{ passed: false }])
  expect(await verifyByName(config, root, "focused")).toMatchObject([{ passed: true }])
  expect(await recordedPlanTierProofs({ plan, task, config }, root)).toEqual([])
})

test("recordedPlanTierProofs reuses precomputedSnapshot without re-snapshotting the checkout", async () => {
  const root = await checkout()
  const config = configWith("cat input # plan-tier precomputed snapshot")
  expect(await verifyByName(config, root, "check")).toMatchObject([{ passed: true }])
  const snapshotModule = await import("../src/checkoutSnapshot.ts")
  const snapshot = await checkoutSnapshot(root)
  const snapshotSpy = spyOn(snapshotModule, "checkoutSnapshot")
  try {
    const proofs = await recordedPlanTierProofs({ plan, task, config }, root, undefined, snapshot)
    expect(snapshotSpy).not.toHaveBeenCalled()
    expect(proofs).toHaveLength(1)
    expect(proofs[0]).toMatchObject({ passed: true, reused: true })
  } finally {
    snapshotSpy.mockRestore()
  }
})

test("a plan-tier evidence lookup hashes shared inputs once and keeps proofs distinct across edits", async () => {
  const root = await checkout()
  const gates = ["first", "second"].map((name) => ({
    name,
    command: `cat input # ${name}`,
    inputs: ["input"],
  }))
  const config = { ...parseFactoryConfig(""), gates }
  await verifyByName(config, root, "first")
  const hashes = spyOn(await import("../src/snapshotEntries.ts"), "hashRegularFile")
  try {
    const proofs = await recordedPlanTierProofs({ plan, task, config }, root)
    expect(proofs).toHaveLength(1)
    expect(proofs[0]?.output).toContain("gate 'first'")
    expect(hashes).toHaveBeenCalledTimes(1)
    await writeFile(join(root, "input"), "changed")
    expect(await recordedPlanTierProofs({ plan, task, config }, root)).toEqual([])
    expect(hashes).toHaveBeenCalledTimes(2)
  } finally {
    hashes.mockRestore()
  }
})
