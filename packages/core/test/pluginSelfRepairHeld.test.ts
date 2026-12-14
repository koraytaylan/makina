/** The supervision of a failed run whose checkout only a person can return: no automatic repair is started for it. */
import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, runLockPath, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { acquireAdmissionLock, acquireLock } from "../src/checkpointLock.ts"
import { stopRequested } from "../src/checkpointStop.ts"
import { refusalReason } from "../src/errorMessage.ts"
import { shortOid } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { statusClean } from "../src/gitStatus.ts"
import { commitAll } from "../src/gitTree.ts"
import type { RunDependencies, RunSupervision } from "../src/pluginContract.ts"
import { PluginLifetime } from "../src/pluginLifetime.ts"
import { repairFailedRun, superviseRun } from "../src/pluginSelfRepair.ts"
import { MAX_JUDGED_SELF_REPAIRS } from "../src/selfRepair.ts"
import type { SessionApi } from "../src/sessions.ts"
import { leftCheckoutRefusal, returnCommands } from "../src/taskCheckoutLeft.ts"
import { RUNS_AS_ROOT, removeFixtures } from "./execution.ts"
import { architectScopeDeps } from "./planFixture.ts"
import {
  fixture,
  RECOVERY_TEST_TIMEOUT_MS,
  REL,
  recoveryDirectories,
  SLUG,
} from "./recoverFixture.ts"
import { within } from "./timing.ts"

const pluginAdmission = await import("../src/pluginAdmission.ts")

setDefaultTimeout(RECOVERY_TEST_TIMEOUT_MS)
afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

type Fixture = Awaited<ReturnType<typeof fixture>>

/** The fixture's failed task, whose checkout the host left as found. */
const TASK = "b"
const TASK_BRANCH = `makina/${SLUG}/${TASK}`
const SESSION = "ses_unconfirmed"
const SESSION_REASON = `the read-only architect consultation session ${SESSION} could not be confirmed stopped (it is still running)`
const REASON = "its reviewer changed it and the host could not restore the reviewed snapshot"
/** How the report of a repair that was never started begins. */
const NONE_STARTED = "a repair cannot clear this, so none was started: "
/** A directory nothing can be removed from, and the mode that lets the fixture's cleanup remove it. */
const READ_ONLY_DIRECTORY_MODE = 0o555
const OWNER_DIRECTORY_MODE = 0o755
/** The refusal of a plan checkout the host tried to return and could not. */
const COULD_NOT_RETURN =
  /^a repair cannot clear this, so none was started: a plan gate correction of .+ and the host could not return .+ to that commit \(.+\); nothing is committed there\. Return it yourself \(.+\), then run the plan again$/su

/** The run dependencies of the fixture's plan, over a host that accepts every notice. */
function dependencies(root: string): RunDependencies {
  const api = { synthetic: () => Promise.resolve() } as unknown as SessionApi
  return architectScopeDeps({ api, root, slug: SLUG, relPath: REL })
}

/** A supervision whose automatic repairs are counted, each of which would spend an architect's turn. */
function countingSupervision() {
  const started = { repairs: 0 }
  const supervision = {
    lifetime: new PluginLifetime(),
    modelExists: () => Promise.resolve(true),
    repairs: {
      repairAutomatically: () => {
        started.repairs += 1
        return Promise.resolve("repaired")
      },
    },
  } as unknown as RunSupervision
  return { started, supervision }
}

/**
 * Supervise the fixture's failed run, whose every resume fails the same way: the settlement, and
 * how many automatic repairs were started.
 */
async function supervise(h: Fixture) {
  const { started, supervision } = countingSupervision()
  const failed = () => Promise.resolve(`failed: plan ${SLUG}`)
  const admissions = spyOn(pluginAdmission, "admitBackgroundRun").mockImplementation(() =>
    Promise.resolve({ kind: "started", outcome: failed() }),
  )
  try {
    const settlement = await within(
      superviseRun(dependencies(h.root), failed(), supervision, 0),
      "the supervised run's settlement",
    )
    return {
      repairs: started.repairs,
      repair: settlement.repair,
      held: await stopRequested(h.root, SLUG),
    }
  } finally {
    admissions.mockRestore()
  }
}

/** The end of a repair of the fixture's saved run, started as a refused admission's is. */
async function repairOf(h: Fixture) {
  const { started, supervision } = countingSupervision()
  const repair = await within(
    repairFailedRun(dependencies(h.root), `failed: plan ${SLUG}`, supervision, { prior: 0 }),
    "the repair's end",
  )
  return { repairs: started.repairs, repair, held: await stopRequested(h.root, SLUG) }
}

/** Mark the fixture's failed task's checkout as left at its present commit; that commit. */
async function markTaskCheckout(h: Fixture): Promise<string> {
  const head = await revParse(h.taskPath, "HEAD")
  h.checkpoint.tasks[TASK].checkoutLeft = { head, reason: REASON }
  await saveCheckpoint(h.root, h.checkpoint)
  return head
}

test("a failed run whose task checkout the host left as found starts no automatic repair: the refusal is its report, and no later load adopts the run", async () => {
  const h = await fixture()
  const head = await markTaskCheckout(h)
  await writeFile(join(h.taskPath, "stray.txt"), "an edit a read-only role must not make\n")
  expect(await supervise(h)).toEqual({
    repairs: 0,
    repair: {
      kind: "stopped",
      reason: `${NONE_STARTED}the host left the checkout ${h.taskPath} of makina/${SLUG}/${TASK} as it found it and commits nothing in it: ${REASON}. Inspect what it holds, then return it to ${head}, dropping whatever ${TASK_BRANCH} holds past it (in that checkout: ${returnCommands(TASK_BRANCH, head)}) and run the plan again or retry the task; a clean checkout at that commit is used again`,
    },
    held: true,
  })
})

test("a failed run whose marked task checkout is clean at the commit it was left at is repaired as any failed run is", async () => {
  const h = await fixture()
  await markTaskCheckout(h)
  expect(await supervise(h)).toMatchObject({
    repairs: MAX_JUDGED_SELF_REPAIRS,
    repair: { kind: "stopped", reason: expect.stringContaining("no closer to done") },
  })
})

test("a failed run whose clean task checkout is marked with a session not confirmed stopped starts no automatic repair and keeps the mark", async () => {
  const h = await fixture()
  const head = await revParse(h.taskPath, "HEAD")
  const left = { head, reason: SESSION_REASON, session: SESSION }
  h.checkpoint.tasks[TASK].checkoutLeft = left
  await saveCheckpoint(h.root, h.checkpoint)
  expect(await supervise(h)).toEqual({
    repairs: 0,
    repair: {
      kind: "stopped",
      reason: `${NONE_STARTED}${refusalReason(leftCheckoutRefusal({ path: h.taskPath, branch: TASK_BRANCH }, left))}`,
    },
    held: true,
  })
  expect((await loadCheckpoint(h.root, SLUG))?.tasks[TASK]?.checkoutLeft).toEqual(left)
})

test("a failed run whose plan branch holds more than its recorded correction starts no automatic repair", async () => {
  const h = await fixture()
  h.checkpoint.planCorrection = { kept: h.oldHead }
  await saveCheckpoint(h.root, h.checkpoint)
  await writeFile(join(h.path, "mine.txt"), "a person's own work\n")
  const mine = await commitAll(h.path, "feat: a person's own commit")
  expect(await supervise(h)).toEqual({
    repairs: 0,
    repair: {
      kind: "stopped",
      reason: `${NONE_STARTED}a plan gate correction of ${SLUG} started at ${shortOid(h.oldHead)} and its run ended before the acceptance of that correction was recorded, but plan/${SLUG} is now at ${shortOid(mine)}, which is neither that commit nor the one commit the host made on it for the correction's review, so the host discards nothing there; nothing was changed. Keep what you need from plan/${SLUG}, return it to ${h.oldHead} (in ${h.path}: git reset --hard ${h.oldHead}, then git clean -fd), then run the plan again`,
    },
    held: true,
  })
})

test("a failed run's recorded correction is returned before its automatic repair starts, which then repairs it as any failed run", async () => {
  const h = await fixture()
  h.checkpoint.planCorrection = { kept: h.oldHead }
  await saveCheckpoint(h.root, h.checkpoint)
  await writeFile(join(h.path, "stray.txt"), "what a correction's reviewer left\n")
  expect((await supervise(h)).repairs).toBe(MAX_JUDGED_SELF_REPAIRS)
  expect(await statusClean(h.path)).toBe(true)
  expect((await loadCheckpoint(h.root, SLUG))?.planCorrection).toBeUndefined()
})

describe.skipIf(RUNS_AS_ROOT)("a plan checkout that holds what the host may not remove", () => {
  test("a failed run whose plan checkout the host cannot return starts no automatic repair: that refusal is its report", async () => {
    const h = await fixture()
    h.checkpoint.planCorrection = { kept: h.oldHead }
    await saveCheckpoint(h.root, h.checkpoint)
    const kept = join(h.path, "kept")
    await mkdir(kept)
    await writeFile(join(kept, "stray.txt"), "what the host cannot remove\n")
    await chmod(kept, READ_ONLY_DIRECTORY_MODE)
    try {
      expect(await supervise(h)).toEqual({
        repairs: 0,
        repair: { kind: "stopped", reason: expect.stringMatching(COULD_NOT_RETURN) },
        held: true,
      })
      expect((await loadCheckpoint(h.root, SLUG))?.planCorrection).toEqual({ kept: h.oldHead })
    } finally {
      await chmod(kept, OWNER_DIRECTORY_MODE)
    }
  })
})

test("a saved run whose checkpoint cannot be read starts no automatic repair: the read's refusal is the reason", async () => {
  const h = await fixture()
  const state = join(slugDir(h.root, SLUG), "state.json")
  await writeFile(state, "not a checkpoint\n")
  expect(await repairOf(h)).toEqual({
    repairs: 0,
    repair: {
      kind: "stopped",
      reason: expect.stringContaining(`${NONE_STARTED}invalid factory checkpoint at ${state}: `),
    },
    held: true,
  })
})

test("a saved run whose run lock a live process holds yields the repair and stops nothing", async () => {
  const h = await fixture()
  const release = await acquireLock(h.root, SLUG)
  try {
    expect(await repairOf(h)).toEqual({ repairs: 0, repair: { kind: "yielded" }, held: false })
  } finally {
    await release()
  }
})

test("a saved run whose admission lock a live process holds yields the repair and stops nothing", async () => {
  const h = await fixture()
  const release = await acquireAdmissionLock(h.root, SLUG)
  try {
    expect(await repairOf(h)).toEqual({ repairs: 0, repair: { kind: "yielded" }, held: false })
  } finally {
    await release()
  }
})

test("a saved run whose run lock names no owner starts no automatic repair: the lock's holder is the reason", async () => {
  const h = await fixture()
  await writeFile(runLockPath(h.root, SLUG), "{}\n")
  expect(await repairOf(h)).toEqual({
    repairs: 0,
    repair: {
      kind: "stopped",
      reason: expect.stringContaining(
        `no repair was started, because the checkouts the saved run of ${SLUG} left could not be settled: `,
      ),
    },
    held: true,
  })
})
