/** The supervision of a failed run: what its repairs' budget counts as progress, and how a stop or unload ends them. */
import { expect, spyOn, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { readAutoResumeMarker, SELF_REPAIR_REASON } from "../src/backgroundRun.ts"
import { registeredTask, saveCheckpoint } from "../src/checkpoint.ts"
import { acquireSelfRepairLock, planGuardPath } from "../src/checkpointLock.ts"
import { requestStop, stopRequested, stopRequestReason } from "../src/checkpointStop.ts"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import { DEPENDS_ON_KEY, INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { blockerFingerprint } from "../src/gateFingerprint.ts"
import { noop } from "../src/noop.ts"
import { planDirPath, planRecordDir, TASK_PACKETS_DIRECTORY } from "../src/planPaths.ts"
import { PluginLifetime } from "../src/pluginLifetime.ts"
import { repairEnd, repairFailedRun, superviseRun } from "../src/pluginSelfRepair.ts"
import { MAX_JUDGED_SELF_REPAIRS, refillOnProgress } from "../src/selfRepair.ts"
import { SessionTransportError } from "../src/sessionTransportError.ts"
import { baseCheckpoint } from "./checkpointFixtures.ts"
import { scratchDirectories } from "./execution.ts"
import { GUARD_TEST_TIMEOUT_MS, heldGuardText, plantGuard } from "./lockGuardFixture.ts"
import { packetBody, packetFrontmatter, writePlanDirectory } from "./planFixture.ts"
import {
  BLOCKER,
  dependencies,
  lastRepairBudget,
  resumeRepair,
  SLUG,
  supervisionOf,
} from "./pluginSelfRepairFixture.ts"
import { required } from "./required.ts"
import { within } from "./timing.ts"

const pluginAdmission = await import("../src/pluginAdmission.ts")

const scratch = scratchDirectories("makina-self-repair-")

/** The tasks of the fixture plan, each waiting for the one before it. */
const CHAIN = ["first", "second", "third", "fourth", "fifth"]

/** Rejects with the signal's reason once it aborts, as a cancelled repair does. */
function cancelled(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
}

test("a failed resume marker removal reports the cause and releases the lock before any repair", async () => {
  const root = await scratch()
  let ran = false
  const supervision = supervisionOf(new PluginLifetime(), () => {
    ran = true
    return Promise.reject(new Error("unexpected repair"))
  })
  const end = await repairFailedRun(
    dependencies(root),
    BLOCKER,
    {
      ...supervision,
      onRepairLockAcquired: () => {
        throw Object.assign(new Error("cannot unlink marker"), { code: "EACCES" })
      },
    },
    { prior: 1, budget: lastRepairBudget() },
  )
  expect(end).toEqual({
    kind: "stopped",
    reason: expect.stringContaining(`could not clear the resume marker for ${SLUG}`),
  })
  expect(end).toMatchObject({ reason: expect.stringContaining("permission was denied") })
  expect(ran).toBe(false)
  expect(await stopRequested(root, SLUG)).toBe(false)
  const release = await acquireSelfRepairLock(root, SLUG)
  await release()
})

test("a person's stop cancels a pending recovery notice and releases the repair lock", async () => {
  const root = await scratch()
  const deps = dependencies(root)
  const pending = Promise.withResolvers<void>()
  const stopping = supervisionOf(new PluginLifetime(), () =>
    Promise.reject(new Error("unexpected repair")),
  )
  const repair = spyOn(stopping.repairs, "repairAutomatically")
  try {
    deps.api.synthetic = async () => {
      await requestStop(root, SLUG, "chat")
      return pending.promise
    }
    const end = await within(
      repairFailedRun(deps, BLOCKER, stopping, { prior: 0 }),
      "the stalled notice to be cancelled",
    )
    expect(end).toEqual({
      kind: "stopped",
      reason: required(await stopRequestReason(root, SLUG), "stop reason"),
    })
    expect(repair).not.toHaveBeenCalled()
    const release = await acquireSelfRepairLock(root, SLUG)
    await release()
  } finally {
    pending.resolve()
    repair.mockRestore()
  }
})

test("a person's stop during the repair that would spend the budget ends it as that stop, their marker kept", async () => {
  const root = await scratch()
  const stopping = supervisionOf(new PluginLifetime(), async (signal) => {
    await requestStop(root, SLUG, "chat")
    return await cancelled(signal)
  })
  const end = await within(
    repairFailedRun(dependencies(root), BLOCKER, stopping, {
      prior: 0,
      budget: lastRepairBudget(),
    }),
    "the stopped repair's end",
  )
  const stop = required(await stopRequestReason(root, SLUG), "the stop marker's reason")
  expect(stop).toContain("/makina-stop-plan")
  expect(end).toEqual({ kind: "stopped", reason: stop })
})

test("an unload during the last repair keeps just that attempt for the next load, without counting the failure again", async () => {
  const root = await scratch()
  const run = { done: [], failed: CHAIN[0] }
  await writePlan(root, run)
  await saveCheckpoint(root, { ...checkpointOf(root, run), [INVOKING_SESSION_ID_KEY]: "main" })
  const lifetime = new PluginLifetime()
  const unloading = supervisionOf(lifetime, (signal) => {
    lifetime.end()
    return Promise.reject(signal.reason)
  })
  const budget = lastRepairBudget()
  refillOnProgress(budget, CHAIN.length, blockerFingerprint(BLOCKER))
  const end = await repairFailedRun(dependencies(root), BLOCKER, unloading, { prior: 0, budget })
  expect(end).toEqual({ kind: "unloaded" })
  expect(readAutoResumeMarker(root, SLUG)).toMatchObject({
    reason: SELF_REPAIR_REASON,
    attempts: 1,
  })
  expect(await stopRequested(root, SLUG)).toBe(false)
  const resumed = supervisionOf(new PluginLifetime(), () => Promise.resolve("repaired"))
  const admissions = spyOn(pluginAdmission, "admitBackgroundRun").mockImplementation(() =>
    Promise.resolve({ kind: "started", outcome: Promise.resolve(BLOCKER) }),
  )
  try {
    const input = { ...dependencies(root), slug: SLUG, currentSessionId: "main" }
    expect(await resumeRepair(resumed, input)).toBe("started")
    expect(admissions).toHaveBeenCalledTimes(1)
    expect(admissions.mock.calls[0][0]).toMatchObject({
      priorAttempts: 1,
      repairBudget: { ...budget, judged: MAX_JUDGED_SELF_REPAIRS, sameBlockerRuns: 2 },
    })
    expect(await stopRequested(root, SLUG)).toBe(true)
    expect(readAutoResumeMarker(root, SLUG)).toBeUndefined()
  } finally {
    admissions.mockRestore()
  }
})

test.each([true, false])(
  "fatal readmission fault stops the run without another repair (direct %p)",
  async (resumeFirst) => {
    const root = await scratch()
    await writePlan(root, { done: [], failed: CHAIN[0] })
    const lifetime = new PluginLifetime()
    let repairs = 0
    const supervision = supervisionOf(lifetime, () => {
      repairs += 1
      return Promise.resolve("repaired")
    })
    const error = Object.assign(new Error("filesystem is read-only"), { code: "EROFS" })
    const admissions = spyOn(pluginAdmission, "admitBackgroundRun").mockResolvedValue({
      kind: "failed",
      error,
    })
    try {
      const end = await within(
        repairFailedRun(dependencies(root), BLOCKER, supervision, {
          prior: 0,
          resumeFirst,
          budget: lastRepairBudget(),
        }),
        "fatal admission fault",
      )
      expect(end).toEqual({ kind: "stopped", reason: expect.stringContaining("EROFS") })
      expect(admissions).toHaveBeenCalledTimes(1)
      expect(repairs).toBe(Number(!resumeFirst))
      expect(await stopRequested(root, SLUG)).toBe(true)
      expect(readAutoResumeMarker(root, SLUG)).toBeUndefined()
    } finally {
      admissions.mockRestore()
      lifetime.end()
    }
  },
)

test("a stop reaches the admission of a direct resume before a run starts", async () => {
  const root = await scratch()
  await writePlan(root, { done: [], failed: CHAIN[0] })
  const supervision = supervisionOf(new PluginLifetime(), () =>
    Promise.reject(new Error("unexpected repair")),
  )
  const admission = spyOn(pluginAdmission, "admitBackgroundRun").mockImplementation(
    async ({ caller }) => {
      const signal = required(caller, "the recovery stop signal")
      await requestStop(root, SLUG, "chat")
      await cancelled(signal).catch((reason: unknown) => expect(reason).toBe(signal.reason))
      return { kind: "cancelled", cause: "interrupted" } as const
    },
  )
  try {
    const end = await within(
      repairFailedRun(dependencies(root), BLOCKER, supervision, { prior: 0, resumeFirst: true }),
      "admission cancellation",
    )
    expect(admission).toHaveBeenCalledTimes(1)
    expect(end).toEqual({
      kind: "stopped",
      reason: required(await stopRequestReason(root, SLUG), "stop reason"),
    })
  } finally {
    admission.mockRestore()
  }
})

test("a spent budget leaves a stop marker a person already wrote as it is", async () => {
  const root = await scratch()
  const release = await acquireSelfRepairLock(root, SLUG)
  await requestStop(root, SLUG, "dashboard")
  const stop = await stopRequestReason(root, SLUG)
  const end = await repairEnd(dependencies(root), "budget spent", {
    lifetime: new PluginLifetime(),
    priorAttempts: 0,
    stopCause: () => "unused",
  })
  await release()
  expect(end).toEqual({ kind: "stopped", reason: "budget spent" })
  expect(stop).toContain("the dashboard")
  expect(await stopRequestReason(root, SLUG)).toBe(stop)
})

test(
  "a repair is left to the supervisor that holds its lock, and one whose lock's guard stayed held stops, naming the guard and what frees it",
  async () => {
    const root = await scratch()
    const unreached = supervisionOf(new PluginLifetime(), () =>
      Promise.reject(new Error("the repair ran")),
    )
    const attempts = { prior: 0, budget: lastRepairBudget() }
    const release = await acquireSelfRepairLock(root, SLUG)
    let lockAcquiredNotified = false
    const beside = await repairFailedRun(
      dependencies(root),
      BLOCKER,
      {
        ...unreached,
        onRepairLockAcquired: () => {
          lockAcquiredNotified = true
        },
      },
      attempts,
    )
    await release()
    expect(beside).toEqual({ kind: "yielded" })
    expect(lockAcquiredNotified).toBe(false)
    const guard = planGuardPath(root, SLUG)
    await plantGuard(guard, process.pid)
    const busy = `an automatic repair appears active for plan '${SLUG}'`
    expect(await repairFailedRun(dependencies(root), BLOCKER, unreached, attempts)).toEqual({
      kind: "stopped",
      reason: heldGuardText(busy, guard, process.pid),
    })
  },
  GUARD_TEST_TIMEOUT_MS,
)

/**
 * One run of the fixture plan: the tasks a repair added to the chain, those it landed and the one
 * it failed on, if any. `packets` says what became of the plan's task packets by the time it failed.
 */
interface ScriptedRun {
  added?: readonly string[]
  done: readonly string[]
  failed?: string
  packets?: "gone" | "unlistable"
}

/** The checkpoint `run` leaves: failed on its failed task with the fixture's blocker, else landed. */
function checkpointOf(root: string, run: ScriptedRun): Checkpoint {
  const tasks: Checkpoint["tasks"] = {}
  for (const id of run.done) {
    tasks[id] = { ...registeredTask(), stage: "done" }
  }
  if (run.failed === undefined) {
    return baseCheckpoint(root, {
      slug: SLUG,
      planDir: planRecordDir(SLUG),
      phase: "landed",
      tasks,
    })
  }
  tasks[run.failed] = { ...registeredTask(), stage: "failed" }
  return baseCheckpoint(root, {
    slug: SLUG,
    planDir: planRecordDir(SLUG),
    phase: "failed",
    failureReason: BLOCKER,
    tasks,
  })
}

test("a recorded fatal host fault blocks repair even when the run returns only text", async () => {
  const root = await scratch()
  await saveCheckpoint(root, {
    ...checkpointOf(root, { done: [], failed: "first" }),
    fatalHostFault: true,
  })
  let ran = false
  const supervision = supervisionOf(new PluginLifetime(), () => {
    ran = true
    return Promise.reject(Object.assign(new Error("unexpected repair"), { code: "EIO" }))
  })
  const settlement = await within(
    superviseRun(dependencies(root), Promise.resolve(BLOCKER), supervision, 0),
    "the failed run's settlement",
  )
  expect(ran).toBe(false)
  expect(settlement.repair).toBeUndefined()
  expect(await stopRequested(root, SLUG)).toBe(false)
})

/** A packet of the fixture plan in workstream `workstream`, waiting for `dependsOn`. */
function packet(workstream: string, position: number, id: string, dependsOn: readonly string[]) {
  return {
    name: `${workstream}0${position + 1}-${id}.md`,
    frontmatter: packetFrontmatter({ id, [DEPENDS_ON_KEY]: `[${dependsOn.join(", ")}]` }, [
      `src/${id}.rs`,
    ]),
    body: packetBody(),
  }
}

/** Write the plan `run` ran: the chain, each task waiting for the one before it, then the tasks a repair added. */
async function writePlan(root: string, run: ScriptedRun): Promise<void> {
  await writePlanDirectory(planDirPath(root, SLUG), [
    ...CHAIN.map((id, index) =>
      packet("01", index, id, CHAIN.slice(Math.max(index - 1, 0), index)),
    ),
    ...(run.added ?? []).map((id, index) => packet("02", index, id, [])),
  ])
}

test("a run admitted by repair after a refused direct resume may resume directly for its next delivery failure", async () => {
  const root = await scratch()
  const failed = { done: [], failed: CHAIN[0] }
  await writePlan(root, failed)
  const fail = async (): Promise<string> => {
    await saveCheckpoint(root, checkpointOf(root, failed))
    throw new SessionTransportError("provider.transport: reset")
  }
  const land = async (): Promise<string> => {
    await saveCheckpoint(root, checkpointOf(root, { done: CHAIN }))
    return `landed: plan ${SLUG}`
  }
  const steps: string[] = []
  const runs = [fail, fail, land]
  const lifetime = new PluginLifetime()
  const supervision = supervisionOf(lifetime, () => {
    steps.push("repair")
    return Promise.resolve("repaired")
  })
  const admissions = spyOn(pluginAdmission, "admitBackgroundRun")
    .mockImplementationOnce(() => {
      steps.push("refused")
      return Promise.resolve({ kind: "refused", message: "admission refused", repairable: true })
    })
    .mockImplementation(() => {
      steps.push("admitted")
      const start = required(runs.shift(), "next scripted run")
      const outcome = start()
      // A background run is tracked and may already settle before supervision resumes.
      outcome.catch(noop)
      return Promise.resolve({ kind: "started", outcome })
    })
  try {
    const settlement = await within(
      superviseRun(dependencies(root), fail(), supervision, 0),
      "the supervised run's settlement",
    )
    expect(settlement).toEqual({ text: `landed: plan ${SLUG}`, attempts: undefined })
    expect(steps).toEqual(["refused", "repair", "admitted", "admitted", "repair", "admitted"])
  } finally {
    admissions.mockRestore()
    lifetime.end()
  }
})

/**
 * Supervise the fixture plan through `runs`, one per start: each writes its plan and leaves its
 * checkpoint, and every repair is accepted at once. Resolves with the supervision's settlement
 * and how many repairs ran.
 */
async function supervise(runs: readonly ScriptedRun[]) {
  const root = await scratch()
  let started = 0
  const start = async (): Promise<string> => {
    const run = runs[started]
    started += 1
    await writePlan(root, run)
    const packets = join(planDirPath(root, SLUG), TASK_PACKETS_DIRECTORY)
    if (run.packets !== undefined) {
      await rm(packets, { recursive: true })
    }
    if (run.packets === "unlistable") {
      // A file where the directory was: listing it fails, and not as an absence.
      await writeFile(packets, "")
    }
    const checkpoint = checkpointOf(root, run)
    await saveCheckpoint(root, checkpoint)
    return `${checkpoint.phase}: plan ${SLUG}`
  }
  let repairs = 0
  const repairing = supervisionOf(new PluginLifetime(), () => {
    repairs += 1
    return Promise.resolve("repaired")
  })
  const admissions = spyOn(pluginAdmission, "admitBackgroundRun").mockImplementation(() =>
    Promise.resolve({ kind: "started", outcome: start() }),
  )
  try {
    const settlement = await within(
      superviseRun(dependencies(root), start(), repairing, 0),
      "the supervised run's settlement",
    )
    return { settlement, repairs }
  } finally {
    admissions.mockRestore()
  }
}

test("a failure after another task of a chain landed refills the budget, though one task failed each time", async () => {
  const failures = MAX_JUDGED_SELF_REPAIRS + 1
  const runs = [
    ...CHAIN.slice(0, failures).map((failed, landed) => ({
      done: CHAIN.slice(0, landed),
      failed,
    })),
    { done: CHAIN },
  ]
  const { settlement, repairs } = await supervise(runs)
  expect(repairs).toBe(failures)
  expect(settlement).toEqual({ text: `landed: plan ${SLUG}`, attempts: undefined })
})

test.each([
  [
    "lands nothing",
    Array.from({ length: MAX_JUDGED_SELF_REPAIRS + 1 }, () => ({ done: [], failed: CHAIN[0] })),
  ],
  [
    "lands only a task a repair added",
    Array.from({ length: MAX_JUDGED_SELF_REPAIRS + 1 }, (_, repaired) => {
      const added = Array.from({ length: repaired }, (_unused, index) => `added-${index + 1}`)
      return { added, done: added, failed: CHAIN[0] }
    }),
  ],
])(
  "a run that %s between failures on one blocker is repaired three times, then waits for a person",
  async (_name, runs) => {
    const { settlement, repairs } = await supervise(runs)
    expect(repairs).toBe(MAX_JUDGED_SELF_REPAIRS)
    expect(settlement.repair).toEqual({
      kind: "stopped",
      reason: expect.stringContaining("no closer to done"),
    })
  },
)

test.each([
  ["are gone", "gone"],
  ["cannot be listed", "unlistable"],
] as const)(
  "a failure whose plan's task packets %s shows no progress, so a spent budget stays spent",
  async (_name, packets) => {
    const stuck = { done: [], failed: CHAIN[0] }
    const { settlement, repairs } = await supervise([
      ...Array.from({ length: MAX_JUDGED_SELF_REPAIRS }, () => stuck),
      { ...stuck, packets },
    ])
    expect(repairs).toBe(MAX_JUDGED_SELF_REPAIRS)
    expect(settlement.repair).toMatchObject({ kind: "stopped" })
  },
)
