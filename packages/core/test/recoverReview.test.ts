/** A run in review is refused by recovery, the continuation proof and repair, and left unchanged. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { UNLOAD_REASON } from "../src/backgroundRun.ts"
import { saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import type { DeliveryRecord } from "../src/deliveryRecord.ts"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { interruptedCause } from "../src/factoryStop.ts"
import { revParse } from "../src/gitRepository.ts"
import { resumableCheckpoint } from "../src/pluginResumeState.ts"
import { recoverFactoryRun } from "../src/recover.ts"
import { verifyFactoryRunRecovery } from "../src/recoverVerify.ts"
import { refuseTargetsInReview, repairRequiredTargets } from "../src/repairTargets.ts"
import { baseCheckpoint, COMMIT_OID_LENGTH } from "./checkpointFixtures.ts"
import { removeFixtures, scratchDirectories } from "./execution.ts"
import { fixture, RECOVERY_TEST_TIMEOUT_MS, recoveryDirectories, SLUG } from "./recoverFixture.ts"

setDefaultTimeout(RECOVERY_TEST_TIMEOUT_MS)
afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

const scratch = scratchDirectories("makina-recover-review-")

const URL = "https://github.com/owner/name/pull/7"

const DELIVERY: DeliveryRecord = {
  forge: "github",
  number: 7,
  url: URL,
  branch: "plan/review",
  head: "a".repeat(COMMIT_OID_LENGTH),
  rounds: 0,
}

/** The refusal `action` gets on the fixture's run in review. */
function reviewRefusal(slug: string, action: string): string {
  return `refused: ${slug} is in review: awaiting the merge of ${URL}, and ${action} needs a failed or stopped run`
}

/** The fixture's saved run, put in review, with what a refusal must leave unchanged. */
async function runInReview() {
  const h = await fixture()
  h.checkpoint.phase = "review"
  h.checkpoint.delivery = DELIVERY
  await saveCheckpoint(h.root, h.checkpoint)
  const state = join(slugDir(h.root, SLUG), "state.json")
  const unchanged = async () => ({
    state: await readFile(state, "utf8"),
    head: await revParse(h.path, "HEAD"),
    taskHead: await revParse(h.taskPath, "HEAD"),
  })
  return { h, before: await unchanged(), unchanged }
}

test("recovery refuses a run in review, naming its request, and changes nothing", async () => {
  const { h, before, unchanged } = await runInReview()
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(reviewRefusal(SLUG, "recovery"))
  expect(await unchanged()).toEqual(before)
})

test("the continuation proof refuses a run in review, naming its request, and changes nothing", async () => {
  const { h, before, unchanged } = await runInReview()
  await expect(verifyFactoryRunRecovery(h.root, SLUG)).rejects.toThrow(
    reviewRefusal(SLUG, "a repair"),
  )
  expect(await unchanged()).toEqual(before)
})

/** A published plan with a saved run in `phase`, in a fresh checkout. */
async function savedPlan(root: string, slug: string, phase: Checkpoint["phase"]): Promise<void> {
  await mkdir(join(root, "docs", "plans", slug), { recursive: true })
  const checkpoint: Checkpoint = {
    ...baseCheckpoint(root),
    slug,
    phase,
    [INVOKING_SESSION_ID_KEY]: "chat",
  }
  if (phase === "review") {
    checkpoint.delivery = DELIVERY
  }
  await saveCheckpoint(root, checkpoint)
}

test("a repair refuses a target in review, naming its request, and an unscoped repair leaves it out", async () => {
  const root = await scratch()
  await savedPlan(root, "0001-review", "review")
  await savedPlan(root, "0002-failed", "failed")
  const state = join(slugDir(root, "0001-review"), "state.json")
  const before = await readFile(state, "utf8")
  await expect(refuseTargetsInReview(root, ["0002-failed", "0001-review"])).rejects.toThrow(
    reviewRefusal("0001-review", "a repair"),
  )
  expect(await repairRequiredTargets(root, "repair the failed run")).toEqual(["0002-failed"])
  expect(await refuseTargetsInReview(root, ["0002-failed"])).toBeUndefined()
  expect(await readFile(state, "utf8")).toBe(before)
})

test("a repair target whose checkpoint cannot be read is left to the repair's own verification", async () => {
  const root = await scratch()
  await mkdir(slugDir(root, "0003-broken"), { recursive: true })
  await writeFile(join(slugDir(root, "0003-broken"), "state.json"), "broken json")
  expect(await refuseTargetsInReview(root, ["0003-broken"])).toBeUndefined()
})

test("a run in review is never resumed by a plugin load, even with an unload's stop cause", async () => {
  const root = await scratch()
  const unloaded = {
    ...baseCheckpoint(root, { slug: "0001-review" }),
    [INVOKING_SESSION_ID_KEY]: "chat",
    stopReason: interruptedCause(UNLOAD_REASON),
  }
  await mkdir(join(root, "docs", "plans", "0001-review"), { recursive: true })
  await saveCheckpoint(root, { ...unloaded, phase: "stopped" })
  expect((await resumableCheckpoint(root, "0001-review"))?.phase).toBe("stopped")
  await saveCheckpoint(root, { ...unloaded, phase: "review", delivery: DELIVERY })
  expect(await resumableCheckpoint(root, "0001-review")).toBeUndefined()
})
