import { afterEach, expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { checkoutSnapshot } from "../src/checkoutSnapshot.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { runGates } from "../src/gates.ts"
import { noop } from "../src/noop.ts"
import { architectTaskChecks } from "../src/planChecks.ts"
import { recordedPlanTierProofs } from "../src/planTierProofs.ts"
import type { FactoryConfig, Plan } from "../src/types.ts"
import { removeFixtures } from "./execution.ts"
import { checkout, gatesDirectories } from "./gatesFixtures.ts"
import { taskFixture } from "./planFixture.ts"

afterEach(() => removeFixtures(gatesDirectories.splice(0)))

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

test("a repo-wide gate a role proved through verify on this checkout is read back without running", async () => {
  const root = await checkout()
  const config = configWith("cat input # plan-tier proof read back")
  expect(await verifyByName(config, root, "check")).toMatchObject([{ passed: true }])
  const proofs = await recordedPlanTierProofs({ plan, task, config }, root)
  expect(proofs).toHaveLength(1)
  expect(proofs[0]).toMatchObject({ passed: true, reused: true })
  expect(proofs[0]?.output).toContain("gate 'check'")
})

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
