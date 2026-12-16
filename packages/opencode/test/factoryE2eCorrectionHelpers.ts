/** What the plan gate correction suites share: a run whose plan tier fails on one gate, and what a correction left. */
import { spyOn } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { integrationWorktreePath, loadCheckpoint } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import type { Script } from "./factoryE2eFakeSession.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

/** The project file the plan-tier gate requires on the combined tree. */
const REQUIRED_FILE = "LICENSE-NOTICE"

/** The plan-tier gate no task satisfies: the combined tree must hold {@link REQUIRED_FILE}. */
const NOTICE_GATE = {
  name: "notice",
  command: `test -s ${REQUIRED_FILE} || { echo no-notice; exit 1; }`,
}

/** The plan checkout of the fixture run. */
function planCheckout(h: Harness): string {
  return integrationWorktreePath(h.root, PLAN_SLUG)
}

/** Commit a fixture change after the last task lands, before the host judges the plan checkout. */
async function beforeFinalGates(change: () => Promise<void>) {
  const gates = await import("@makina/core/factoryFinalGates.ts")
  const { runFinalGates } = gates
  return spyOn(gates, "runFinalGates").mockImplementationOnce(async (...args) => {
    await change()
    return runFinalGates(...args)
  })
}

/** A run whose tasks land and whose plan tier then fails on `NOTICE_GATE`. */
async function failingPlanTier(name: string, script: Script): Promise<Harness> {
  const h = await harness(name, "true", { develop: DEVELOP, review: ACCEPT, ...script })
  h.config.gates.push(NOTICE_GATE)
  // Only the final sweep judges the plan tree in these runs.
  h.config.planGateSeconds = 0
  return h
}

/** The subjects of the plan branch's commits, newest first. */
async function planBranchSubjects(h: Harness): Promise<string[]> {
  const log = await gitOk(h.root, ["log", "--format=%s", `plan/${PLAN_SLUG}`])
  return log.trim().split("\n")
}

/** A correction architect's whole turn: it adds the file the gate requires. */
async function addNotice(h: Harness): Promise<string> {
  await writeFile(join(planCheckout(h), REQUIRED_FILE), "notice\n")
  return "Added the notice the gate requires."
}

/** How many role sessions of `role` the run started for a plan gate correction. */
function correctionSessions(h: Harness, role: "Architect" | "Reviewer"): number {
  return h.api.created.filter((entry) =>
    String(entry.title).startsWith(`${role}: plan gate correction`),
  ).length
}

/** The corrections the run's checkpoint counts as spent. */
async function spentCorrections(h: Harness): Promise<number> {
  return (await loadCheckpoint(h.root, PLAN_SLUG))?.planGateCorrections ?? 0
}

export {
  addNotice,
  beforeFinalGates,
  correctionSessions,
  failingPlanTier,
  NOTICE_GATE,
  planBranchSubjects,
  planCheckout,
  REQUIRED_FILE,
  spentCorrections,
}
