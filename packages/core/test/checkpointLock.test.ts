import { describe, expect, test } from "bun:test"
import { chmod, mkdir, readdir, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import {
  admissionLockPath,
  runLockPath,
  selfRepairLockPath,
  slugDir,
  stopRequestPath,
} from "../src/checkpoint.ts"
import {
  acquireAdmissionLock,
  acquireLock,
  acquireSelfRepairLock,
  LockHeldError,
  liveRunOrAdmission,
  ownerlessLockCause,
} from "../src/checkpointLock.ts"
import { requestStop } from "../src/checkpointStop.ts"
import { PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { NO_ACCESS_MODE, PERMISSION_BITS, RUNS_AS_ROOT, scratchDirectories } from "./execution.ts"
import { DEAD_PID } from "./factoryProgressFixtures.ts"
import { rejectionOf } from "./httpServer.ts"
import { GUARD_TEST_TIMEOUT_MS, heldGuardText, plantGuard } from "./lockGuardFixture.ts"

const scratch = scratchDirectories("makina-checkpoint-lock-")
let root = ""
const SLUG = "0001-a"
/**
 * Each lock a guard is taken beside: how it is acquired, its path, its guard, and what its
 * acquisition is called in the refusal of a guard that stays held.
 */
const GUARDED_LOCKS = [
  {
    label: "run",
    acquire: acquireLock,
    lockPath: runLockPath,
    guardOf: (checkout: string) => join(slugDir(checkout, SLUG), "lock.guard"),
    busy: `lock acquisition is active for '${SLUG}'`,
  },
  {
    label: "automatic-repair",
    acquire: acquireSelfRepairLock,
    lockPath: selfRepairLockPath,
    guardOf: (checkout: string) => join(slugDir(checkout, SLUG), "lock.guard"),
    busy: `an automatic repair appears active for plan '${SLUG}'`,
  },
  {
    label: "admission",
    acquire: acquireAdmissionLock,
    lockPath: admissionLockPath,
    guardOf: (checkout: string) => join(slugDir(checkout, SLUG), "lock.guard"),
    busy: `a start of plan '${SLUG}' is already being admitted`,
  },
] as const
/** Rounds of concurrent acquisitions, and acquisitions started at once in each. */
const CONCURRENT_ACQUISITION_ROUNDS = 20
const CONCURRENT_ACQUISITIONS = 4

test.each([
  ["automatic-repair", acquireSelfRepairLock, selfRepairLockPath],
  ["admission", acquireAdmissionLock, admissionLockPath],
] as const)(
  "concurrent %s lock acquisitions admit exactly one holder",
  async (_label, acquire, lockPath) => {
    root = await scratch()
    await forEachSequentially(Array.from({ length: CONCURRENT_ACQUISITION_ROUNDS }), async () => {
      const attempts = await Promise.allSettled(
        Array.from({ length: CONCURRENT_ACQUISITIONS }, () => acquire(root, "0001-a")),
      )
      const held: (() => Promise<void>)[] = []
      const refusals: unknown[] = []
      for (const attempt of attempts) {
        if (attempt.status === "fulfilled") {
          held.push(attempt.value)
        } else {
          refusals.push(attempt.reason)
        }
      }
      expect(held).toHaveLength(1)
      expect(refusals.every((refusal) => refusal instanceof LockHeldError)).toBe(true)
      await forEachSequentially(held, (release) => release())
      expect(await Bun.file(lockPath(root, "0001-a")).exists()).toBe(false)
    })
  },
)

/** Plant the automatic-repair lock of the fixture plan in `root` holding `text`; its path. */
async function plantSelfRepairLock(text: string): Promise<string> {
  const lock = selfRepairLockPath(root, SLUG)
  await mkdir(slugDir(root, SLUG), { recursive: true })
  await writeFile(lock, text)
  return lock
}

test("the automatic-repair and admission locks and the stop marker are private to their owner", async () => {
  root = await scratch()
  const releaseRepair = await acquireSelfRepairLock(root, "0001-a")
  const releaseAdmission = await acquireAdmissionLock(root, "0002-b")
  try {
    await requestStop(root, "0001-a", "chat")
    const paths = [
      selfRepairLockPath(root, "0001-a"),
      admissionLockPath(root, "0002-b"),
      stopRequestPath(root, "0001-a"),
    ]
    const modes = await Promise.all(
      paths.map(async (path) => (await stat(path)).mode % (PERMISSION_BITS + 1)),
    )
    expect(modes).toEqual(paths.map(() => PRIVATE_FILE_MODE))
  } finally {
    await releaseRepair()
    await releaseAdmission()
  }
})

describe.skipIf(RUNS_AS_ROOT)("a lock release that cannot read its lock", () => {
  test.each([
    ["run", acquireLock, runLockPath],
    ["automatic-repair", acquireSelfRepairLock, selfRepairLockPath],
    ["admission", acquireAdmissionLock, admissionLockPath],
  ] as const)("rejects for the %s lock and keeps it", async (_label, acquire, lockPath) => {
    root = await scratch()
    const release = await acquire(root, "0001-a")
    const path = lockPath(root, "0001-a")
    await chmod(path, NO_ACCESS_MODE)
    try {
      await expect(release()).rejects.toThrow("EACCES")
      expect(await Bun.file(path).exists()).toBe(true)
    } finally {
      await chmod(path, PRIVATE_FILE_MODE)
    }
    await release()
    expect(await Bun.file(path).exists()).toBe(false)
  })
})

test.each(GUARDED_LOCKS)(
  "the $label lock is taken over the guard a process that no longer exists left, and nothing of the guard stays",
  async ({ acquire, lockPath, guardOf }) => {
    root = await scratch()
    await plantGuard(guardOf(root), DEAD_PID)
    const release = await acquire(root, SLUG)
    expect(await Bun.file(lockPath(root, SLUG)).exists()).toBe(true)
    await release()
    expect(await readdir(slugDir(root, SLUG))).toEqual([])
  },
)

test(
  "a lock is refused while a live process keeps its guard held: the refusal names the guard and what frees it, and no lock is made",
  async () => {
    const refused = await Promise.all(
      GUARDED_LOCKS.map(async ({ acquire, lockPath, guardOf, busy }) => {
        const checkout = await scratch()
        const guard = guardOf(checkout)
        await plantGuard(guard, process.pid)
        const refusal = await rejectionOf(acquire(checkout, SLUG), "a refusal of the held guard")
        return {
          expected: { message: heldGuardText(busy, guard, process.pid), guard },
          refusal: refusal instanceof LockHeldError && {
            message: refusal.message,
            guard: refusal.guard,
          },
          locked: await Bun.file(lockPath(checkout, SLUG)).exists(),
        }
      }),
    )
    expect(refused.map(({ refusal, locked }) => ({ refusal, locked }))).toEqual(
      refused.map(({ expected }) => ({ refusal: expected, locked: false })),
    )
  },
  GUARD_TEST_TIMEOUT_MS,
)

test("the refusal of a lock its live owner holds names no guard", async () => {
  root = await scratch()
  const release = await acquireSelfRepairLock(root, SLUG)
  try {
    const refusal = await rejectionOf(acquireSelfRepairLock(root, SLUG), "a refusal of the lock")
    expect(refusal).toBeInstanceOf(LockHeldError)
    expect(refusal).toMatchObject({
      message: `an automatic repair appears active for plan '${SLUG}'; if it crashed, remove ${selfRepairLockPath(root, SLUG)}`,
    })
    expect((refusal as LockHeldError).guard).toBeUndefined()
  } finally {
    await release()
  }
})

test("the refusal of an automatic-repair lock naming a live process carries that process", async () => {
  root = await scratch()
  await plantSelfRepairLock(JSON.stringify({ pid: process.pid, at: Date.now(), token: "planted" }))
  const refusal = await rejectionOf(acquireSelfRepairLock(root, SLUG), "a refusal of the lock")
  expect(refusal).toBeInstanceOf(LockHeldError)
  expect((refusal as LockHeldError).owner).toBe(process.pid)
})

test("an automatic-repair lock naming a process that no longer exists is replaced", async () => {
  root = await scratch()
  const lock = await plantSelfRepairLock(
    JSON.stringify({ pid: DEAD_PID, at: Date.now(), token: "planted" }),
  )
  const release = await acquireSelfRepairLock(root, SLUG)
  expect(await Bun.file(lock).text()).toContain(String(process.pid))
  await release()
})

test.each([
  ["empty", ""],
  ["unparseable", "not json"],
  ["ownerless", "{}"],
])(
  "the refusal of a young %s lock names no owner and says the lock holds none",
  async (_name, text) => {
    root = await scratch()
    const lock = selfRepairLockPath(root, SLUG)
    await mkdir(slugDir(root, SLUG), { recursive: true })
    await writeFile(lock, text)
    const refusal = await rejectionOf(acquireSelfRepairLock(root, SLUG), "a refusal of the lock")
    expect(refusal).toBeInstanceOf(LockHeldError)
    expect((refusal as LockHeldError).owner).toBeUndefined()
    expect((refusal as LockHeldError).message).toBe(ownerlessLockCause(lock))
  },
)

test("the refusal of a run lock its live owner holds carries the owner", async () => {
  root = await scratch()
  const release = await acquireLock(root, SLUG)
  try {
    const refusal = await rejectionOf(acquireLock(root, SLUG), "a refusal of the lock")
    expect(refusal).toBeInstanceOf(LockHeldError)
    expect((refusal as LockHeldError).owner).toBe(process.pid)
  } finally {
    await release()
  }
})

test("a manual admission refuses a live automatic repair unless allowSelfRepair is set", async () => {
  root = await scratch()
  const repairRelease = await acquireSelfRepairLock(root, SLUG)
  try {
    const refusal = await rejectionOf(
      acquireAdmissionLock(root, SLUG),
      "refusal while automatic repair holds",
    )
    expect(refusal).toBeInstanceOf(LockHeldError)
    expect((refusal as LockHeldError).owner).toBe(process.pid)

    const allowed = await acquireAdmissionLock(root, SLUG, { allowSelfRepair: true })
    await allowed()
  } finally {
    await repairRelease()
  }
})

test("acquireSelfRepairLock refuses live run or admission locks and serializes with concurrent admission", async () => {
  root = await scratch()
  const runRelease = await acquireLock(root, SLUG)
  try {
    const refusal = await rejectionOf(
      acquireSelfRepairLock(root, SLUG),
      "refusal while run lock holds",
    )
    expect(refusal).toBeInstanceOf(LockHeldError)
    expect((refusal as LockHeldError).owner).toBe(process.pid)
  } finally {
    await runRelease()
  }

  await forEachSequentially(Array.from({ length: CONCURRENT_ACQUISITION_ROUNDS }), async () => {
    const [admissionAttempt, repairAttempt] = await Promise.allSettled([
      acquireAdmissionLock(root, SLUG),
      acquireSelfRepairLock(root, SLUG),
    ])
    const fulfilled = [admissionAttempt, repairAttempt].filter(
      (attempt): attempt is PromiseFulfilledResult<() => Promise<void>> =>
        attempt.status === "fulfilled",
    )
    expect(fulfilled).toHaveLength(1)
    await fulfilled[0].value()
  })
})

describe.skipIf(RUNS_AS_ROOT)("liveRunOrAdmission", () => {
  test("fails closed when a run or admission lock is unreadable", async () => {
    root = await scratch()
    const lock = runLockPath(root, SLUG)
    await mkdir(slugDir(root, SLUG), { recursive: true })
    await writeFile(lock, JSON.stringify({ pid: process.pid, at: Date.now(), token: "x" }))
    await chmod(lock, NO_ACCESS_MODE)
    try {
      expect(await liveRunOrAdmission(root, SLUG)).toBe(true)
    } finally {
      await chmod(lock, PRIVATE_FILE_MODE)
    }
  })
})
