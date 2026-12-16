/** A lock with no supervised ending in this process still holds both schedulers. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { cp, mkdir, readFile } from "node:fs/promises"
import { selfRepairLockPath, slugDir } from "@makina/core/checkpoint.ts"
import {
  acquireAdmissionLock,
  acquireLock,
  acquireSelfRepairLock,
  runLockIsLive,
} from "@makina/core/checkpointLock.ts"
import { stopRequestReason } from "@makina/core/checkpointStop.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "@makina/core/fsPath.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { planDirPath } from "@makina/core/planPaths.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import {
  deliveredRun,
  refusedStart,
  SHORT_POLL_MS,
  startWatch,
  stopWatch,
  WATCH_POLLS,
} from "./watchHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

const SECOND_SLUG = "0002-second"
const RETRY_PASSES = 3

async function publishSecondPlan(): Promise<void> {
  await cp(planDirPath(root, RESULT_SLUG), planDirPath(root, SECOND_SLUG), { recursive: true })
  await commitAll(root, "docs: approve a second plan")
}

test.each([
  { acquire: acquireLock, reason: "is already running" },
  { acquire: acquireAdmissionLock, reason: "is already starting" },
  { acquire: acquireSelfRepairLock, reason: "is being repaired by another makina session" },
])(
  "a local watch keeps both attempts while a published plan $reason",
  async ({ acquire, reason }) => {
    await repository()
    await publishSecondPlan()
    const release = await acquire(root, SECOND_SLUG)
    const probe = await startWatch({ pollMs: () => SHORT_POLL_MS })
    try {
      expect(await pollUntil(() => probe.waits >= RETRY_PASSES, WATCH_POLLS)).toBe(true)
      expect(probe.starts).toEqual([])
      expect(probe.sourceReads).toBe(0)
      expect(probe.notices).toEqual([expect.stringContaining(`${SECOND_SLUG} ${reason}`)])
      await release()
      expect(await pollUntil(() => probe.sourceReads > 0, WATCH_POLLS)).toBe(true)
      expect(probe.starts).toEqual([RESULT_SLUG, SECOND_SLUG])
    } finally {
      await stopWatch(probe)
      await release()
    }
  },
)

test("an unverified repair lock holds the watch before review and intake and survives a stop", async () => {
  await repository()
  await publishSecondPlan()
  await deliveredRun("review")
  const lock = selfRepairLockPath(root, SECOND_SLUG)
  await mkdir(slugDir(root, SECOND_SLUG), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  await writeFileAtomic(lock, "{}", { mode: PRIVATE_FILE_MODE })
  const probe = await startWatch()
  try {
    expect(await pollUntil(() => probe.waits > 0, WATCH_POLLS)).toBe(true)
    expect(probe.starts).toEqual([])
    expect(probe.sourceReads).toBe(0)
    expect(probe.notices).toEqual([
      expect.stringContaining(`${SECOND_SLUG} may be running; its lock cannot be verified`),
    ])
  } finally {
    await stopWatch(probe)
  }
  expect(probe.outcomes[0]).toContain("0 plans attempted")
  expect(await stopRequestReason(root, SECOND_SLUG)).toBeUndefined()
  expect(await readFile(lock, "utf8")).toBe("{}")
})

test("a start seen on the fresh scan after a request lookup holds the watch before intake", async () => {
  await repository()
  await deliveredRun("review")
  let release: (() => Promise<void>) | undefined
  const probe = await startWatch({
    start: async () => {
      release = await acquireAdmissionLock(root, RESULT_SLUG)
      return refusedStart("another session is starting")
    },
  })
  try {
    expect(await pollUntil(() => probe.waits > 0, WATCH_POLLS)).toBe(true)
    expect(probe.starts).toEqual([RESULT_SLUG])
    expect(probe.sourceReads).toBe(0)
    expect(probe.notices).toContainEqual(
      expect.stringContaining(`${RESULT_SLUG} is already starting`),
    )
  } finally {
    await stopWatch(probe)
    await release?.()
  }
})

test("auto mode ends with no attempt when another session holds a different published plan", async () => {
  await repository()
  await publishSecondPlan()
  const release = await acquireLock(root, SECOND_SLUG)
  try {
    const api = new CommandSessions(() => root)
    const { command: implement } = await command(api)
    await implement.execute({
      [SESSION_ID_FIELD]: "parent",
      prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
      delivery: "steer",
    } as never)
    const ended = await within(
      api.waitForNoticeContaining("Makina auto mode ended"),
      "busy auto mode",
    )
    expect(String(ended.description)).toContain(
      `0 plans attempted. ${RESULT_SLUG} is waiting. ${SECOND_SLUG} is already running.`,
    )
    expect(api.children).toEqual([])
    expect(api.reports).toEqual([])
    expect(await runLockIsLive(root, SECOND_SLUG)).toBe(true)
  } finally {
    await release()
  }
})
