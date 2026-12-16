import { expect, spyOn, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { drainBackgroundRuns } from "../src/backgroundRun.ts"
import {
  admissionLockPath,
  factoryStateSlugs,
  loadCheckpoint,
  runLockPath,
  saveCheckpoint,
  selfRepairLockPath,
} from "../src/checkpoint.ts"
import {
  acquireAdmissionLock,
  acquireLock,
  acquireSelfRepairLock,
  admissionIsLive,
  runIsStoppable,
  runLockIsLive,
} from "../src/checkpointLock.ts"
import { requestStop, stopRequestReason } from "../src/checkpointStop.ts"
import { inFlightRefusal } from "../src/deliveryInFlight.ts"
import { startFactory } from "../src/factory.ts"
import { planRecordDir } from "../src/planPaths.ts"
import { admitBackgroundRun } from "../src/pluginAdmission.ts"
import { PluginLifetime } from "../src/pluginLifetime.ts"
import {
  baseCheckpoint,
  COMMIT_OID_LENGTH,
  OWNERLESS_LOCK,
  plantStaleOwnerlessLock,
} from "./checkpointFixtures.ts"
import { parsedLines } from "./configRefusal.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { deliveryLines, githubLines } from "./factoryDeliveryFixture.ts"
import { linkedCheckout } from "./hostConfigurationFixture.ts"
import { taskFixture } from "./planFixture.ts"
import { dependencies } from "./pluginSelfRepairFixture.ts"
import { required } from "./required.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("makina-in-flight-")
const DELIVERING = parsedLines(...githubLines("http://127.0.0.1:9"), ...deliveryLines())
const LOCAL = parsedLines()
const REVIEWED = "0001-reviewed"
const NEXT = "0002-next"
const URL = "https://github.com/acme/widgets/pull/3"

async function repository(): Promise<string> {
  const root = await scratch()
  await initTestRepository(root)
  return root
}

test("request delivery sees live runs and same-slug reviews across linked checkouts", async () => {
  const { root, checkout } = await linkedCheckout()
  const release = await acquireLock(root, REVIEWED)
  try {
    expect(await inFlightRefusal(checkout, NEXT, DELIVERING)).toContain(root)
  } finally {
    await release()
  }
  await inReview(checkout, NEXT)
  const refusal = await inFlightRefusal(root, NEXT, DELIVERING)
  expect(refusal).toContain(checkout)
  expect(refusal).toContain(URL)
  expect(await inFlightRefusal(checkout, NEXT, DELIVERING)).toBeUndefined()
})

test("request delivery fails closed if it cannot list the repository's worktrees", async () => {
  expect(await inFlightRefusal(await scratch(), NEXT, DELIVERING)).toContain("could not tell")
})

/** Saves `slug`'s run in review, its request at {@link URL}. */
async function inReview(root: string, slug: string): Promise<void> {
  await saveCheckpoint(
    root,
    baseCheckpoint(root, {
      slug,
      phase: "review",
      delivery: {
        forge: "github",
        number: 3,
        url: URL,
        branch: `plan/${slug}`,
        head: "a".repeat(COMMIT_OID_LENGTH),
        rounds: 0,
      },
    }),
  )
}

test("with request delivery a plan is refused while another plan is in review, naming its request", async () => {
  const root = await repository()
  await inReview(root, REVIEWED)
  expect(await inFlightRefusal(root, NEXT, DELIVERING)).toBe(
    `refused: ${REVIEWED} is in review at ${URL}; with request delivery one plan is in flight at a time, so ${NEXT} starts after that request is merged`,
  )
})

test("with request delivery a plan is refused while another plan's run holds its live lock", async () => {
  const root = await repository()
  const release = await acquireLock(root, REVIEWED)
  try {
    expect(await inFlightRefusal(root, NEXT, DELIVERING)).toBe(
      `refused: ${REVIEWED} is running; with request delivery one plan is in flight at a time, so ${NEXT} starts after ${REVIEWED} is delivered and its request is merged`,
    )
  } finally {
    await release()
  }
})

test.each([
  ["run", runLockPath],
  ["repair", selfRepairLockPath],
  ["admission", admissionLockPath],
] as const)(
  "an unverifiable %s lock blocks delivery and names the unknown owner",
  async (_, path) => {
    const root = await repository()
    const lock = path(root, REVIEWED)
    await plantStaleOwnerlessLock(lock)
    const before = await factoryStateSlugs(root)
    const refusal = await inFlightRefusal(root, NEXT, DELIVERING)
    expect(refusal).toContain(`${REVIEWED}'s locks could not be verified`)
    expect(refusal).toContain(`cannot determine owner of ${lock}`)
    expect(await factoryStateSlugs(root)).toEqual(before)
    expect(await readFile(lock, "utf8")).toBe(OWNERLESS_LOCK)
  },
)

test("a plan's own review, a stopped run and a repository without runs refuse nothing", async () => {
  const root = await repository()
  expect(await inFlightRefusal(root, NEXT, DELIVERING)).toBeUndefined()
  await inReview(root, NEXT)
  await saveCheckpoint(root, baseCheckpoint(root, { slug: REVIEWED, phase: "stopped" }))
  expect(await inFlightRefusal(root, NEXT, DELIVERING)).toBeUndefined()
})

test("local delivery never refuses a plan as in flight", async () => {
  const root = await repository()
  await inReview(root, REVIEWED)
  expect(await inFlightRefusal(root, NEXT, LOCAL)).toBeUndefined()
})

test("with request delivery a plan is refused while another plan is repairing or starting", async () => {
  const root = await repository()
  const releaseRepair = await acquireSelfRepairLock(root, REVIEWED)
  try {
    expect(await inFlightRefusal(root, NEXT, DELIVERING)).toBe(
      `refused: ${REVIEWED} is repairing; with request delivery one plan is in flight at a time, so ${NEXT} starts after ${REVIEWED} is delivered and its request is merged`,
    )
  } finally {
    await releaseRepair()
  }
  const releaseAdmission = await acquireAdmissionLock(root, REVIEWED)
  try {
    expect(await inFlightRefusal(root, NEXT, DELIVERING)).toBe(
      `refused: ${REVIEWED} is starting; with request delivery one plan is in flight at a time, so ${NEXT} starts after ${REVIEWED} is delivered and its request is merged`,
    )
  } finally {
    await releaseAdmission()
  }
})

function backgroundStart(root: string, slug: string, lifetime: PluginLifetime) {
  const deps = dependencies(root)
  const models = { developer: "test/model", reviewer: "test/model", architect: "test/model" }
  return admitBackgroundRun({
    lifetime,
    modelExists: () => Promise.resolve(true),
    dependencies: {
      ...deps,
      config: { ...DELIVERING, baseBranch: "main", models },
      plan: {
        ...deps.plan,
        slug,
        relPath: planRecordDir(slug),
        dependsOn: [],
        tasks: [taskFixture()],
      },
    },
  })
}

test("concurrent background starts admit one request delivery while the other records its refusal", async () => {
  const root = await repository()
  const lifetime = new PluginLifetime()
  const decided = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<string>()
  const admission = await import("../src/factoryAdmission.ts")
  const readiness = await import("../src/feasibilityAdmission.ts")
  const factory = await import("../src/factoryLocked.ts")
  const record = admission.recordedAdmissionRefusal
  const refusal = spyOn(admission, "recordedAdmissionRefusal").mockImplementationOnce(
    async (deps, message) => {
      await within(decided.promise, "the other start to return")
      return record(deps, message)
    },
  )
  const proof = spyOn(readiness, "implementationAdmission").mockResolvedValue({
    kind: "ready",
    evidence: [],
  })
  const run = spyOn(factory, "runLockedFactory").mockImplementation(() =>
    within(finish.promise, "run settlement"),
  )
  const start = async (slug: string) => {
    const result = await backgroundStart(root, slug, lifetime)
    decided.resolve()
    return { slug, result }
  }
  try {
    const starts = await within(Promise.all([start(REVIEWED), start(NEXT)]), "both admissions")
    const winner = required(
      starts.find(({ result }) => result.kind === "started"),
      "admitted plan",
    )
    const loser = required(
      starts.find(({ result }) => result.kind === "refused"),
      "refused plan",
    )
    expect(loser.result).toMatchObject({
      busy: true,
      message: expect.stringContaining(`refused: ${winner.slug} is `),
    })
    expect(proof).toHaveBeenCalledTimes(1)
    expect(await runLockIsLive(root, winner.slug)).toBe(true)
    expect(await runIsStoppable(root, loser.slug)).toBe(false)
    expect(await loadCheckpoint(root, loser.slug)).toBeUndefined()
    expect(await factoryStateSlugs(root)).toEqual([winner.slug])
  } finally {
    decided.resolve()
    finish.resolve("completed")
    lifetime.end()
    await lifetime.settled()
    await drainBackgroundRuns(lifetime)
    run.mockRestore()
    proof.mockRestore()
    refusal.mockRestore()
  }
})

test("losing the run lock releases admission without erasing its stop or the competing lock", async () => {
  const root = await repository()
  const lifetime = new PluginLifetime()
  const locks = await import("../src/checkpointLock.ts")
  const take = locks.acquireLock
  let release: (() => Promise<void>) | undefined
  const race = spyOn(locks, "acquireLock").mockImplementationOnce(async (...args) => {
    await requestStop(root, NEXT, "dashboard")
    release = await take(root, NEXT)
    return take(...args)
  })
  try {
    expect(await backgroundStart(root, NEXT, lifetime)).toMatchObject({
      kind: "refused",
      busy: true,
      message: expect.stringContaining(`a makina run appears active for plan '${NEXT}'`),
    })
    expect(await admissionIsLive(root, NEXT)).toBe(false)
    expect(await runLockIsLive(root, NEXT)).toBe(true)
    expect(await stopRequestReason(root, NEXT)).toBe("stop requested from the dashboard")
    expect(await loadCheckpoint(root, NEXT)).toBeUndefined()
  } finally {
    race.mockRestore()
    lifetime.end()
    await release?.()
  }
})

test("a failed admission lock release is logged without hiding the refusal or keeping the run lock", async () => {
  const root = await repository()
  const deps = dependencies(root)
  const { slug } = deps.plan
  const logs: string[] = []
  const locks = await import("../src/checkpointLock.ts")
  const take = locks.acquireAdmissionLock
  let release: (() => Promise<void>) | undefined
  const fault = spyOn(locks, "acquireAdmissionLock").mockImplementationOnce(async (...args) => {
    release = await take(...args)
    return () => Promise.reject(new Error("release blocked"))
  })
  try {
    const result = await startFactory({
      ...deps,
      plan: { ...deps.plan, dependsOn: [] },
      log: (line) => logs.push(line),
    })
    expect(result).toMatchObject({
      kind: "refused",
      message: `nothing to run: every task of ${slug} is already done or gated`,
    })
    expect(logs).toContain(`Factory ${slug}: admission lock release failed: release blocked`)
    expect(await runLockIsLive(root, slug)).toBe(false)
    expect(await loadCheckpoint(root, slug)).toBeUndefined()
  } finally {
    fault.mockRestore()
    await release?.()
  }
})
