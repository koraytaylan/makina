/** The guard directory beside a lock: who holds it, what a holder that no longer exists leaves, and how long another is waited for. */
import { expect, test } from "bun:test"
import { mkdir, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import process from "node:process"
import { LockHeldError, underLockGuard } from "../src/checkpointLock.ts"
import { shellQuote } from "../src/execution.ts"
import { pathPresent } from "../src/fsPath.ts"
import { GUARD_SUFFIX, GUARD_TRANSITION_MS, underGuard } from "../src/lockGuard.ts"
import { mapSequentially } from "../src/sequential.ts"
import { scratchDirectories, sh } from "./execution.ts"
import { DEAD_PID } from "./factoryProgressFixtures.ts"
import { rejectionOf } from "./httpServer.ts"
import { GUARD_TEST_TIMEOUT_MS, heldGuardText, ownerName, plantGuard } from "./lockGuardFixture.ts"

const scratch = scratchDirectories("makina-lock-guard-")
const BUSY = "the fixture lock is being judged"
/** Rounds of contention over one guard, and contenders started at once in each. */
const CONTENTION_ROUNDS = 25
const CONTENDERS = 8
/** Processes that contend for one guard, and the holds each takes. */
const PROCESSES = 4
const PROCESS_HOLDS = 300
const CONTENDER = join(import.meta.dir, "lockGuardContender.ts")
/** The contender that takes a guard as the released version did, and how long the mixed contenders run. */
const OLD_CONTENDER = join(import.meta.dir, "lockGuardOldContender.ts")
const MIXED_RUN_MS = 2000
const MIXED_HOLDS = 1_000_000
/** An age past the one an ownerless guard or a staged one is left alone for. */
const PAST_TRANSITION_MS = GUARD_TRANSITION_MS * 2
/** Short explicit timeout for waitLimitMs refusal checks. */
const CUSTOM_WAIT_LIMIT_MS = 20
const CUSTOM_WAIT_MAX_MS = 500
/** An owner file whose name tells of no process. */
const UNTOLD_OWNER = "planted-owner"

/** A fresh guard path beside a lock that need not exist. */
async function guardPath(): Promise<string> {
  return join(await scratch(), `fixture.lock${GUARD_SUFFIX}`)
}

/** Set the last change of `path` to `ageMs` ago. */
async function age(path: string, ageMs: number): Promise<void> {
  const then = new Date(Date.now() - ageMs)
  await utimes(path, then, then)
}

/** What a step that must not run under `guard` is refused with: the refusal's text and the guard it names. */
async function refusalUnder(guard: string): Promise<{ message: string; guard?: string }> {
  const refusal = await rejectionOf(
    underLockGuard(guard, BUSY, () => Promise.reject(new Error("the step ran"))),
    "a refusal of the held guard",
  )
  if (refusal instanceof LockHeldError) {
    return { message: refusal.message, guard: refusal.guard }
  }
  throw refusal
}

test("a step runs under its guard and leaves nothing beside the lock", async () => {
  const guard = await guardPath()
  const held = await underLockGuard(guard, BUSY, async () => await readdir(guard))
  expect(held.map((name) => name.split(".")[0])).toEqual([String(process.pid)])
  expect(await readdir(dirname(guard))).toEqual([])
})

test("a failing step's own error is thrown, and its guard is released", async () => {
  const guard = await guardPath()
  const failure = new Error("the step failed")
  const thrown = await rejectionOf(
    underLockGuard(guard, BUSY, () => Promise.reject(failure)),
    "the step's failure",
  )
  expect(thrown).toBe(failure)
  expect(await pathPresent(guard)).toBe(false)
})

test("the guard of a process that no longer exists is taken over", async () => {
  const guard = await guardPath()
  await plantGuard(guard, DEAD_PID)
  expect(await underLockGuard(guard, BUSY, () => Promise.resolve("ran"))).toBe("ran")
  expect(await pathPresent(guard)).toBe(false)
})

test(
  "a guard a live process holds is never taken: the refusal names the guard, its holder and the remedy",
  async () => {
    const guard = await guardPath()
    await plantGuard(guard, process.pid)
    expect(await refusalUnder(guard)).toEqual({
      message: heldGuardText(BUSY, guard, process.pid),
      guard,
    })
    expect(await readdir(guard)).toEqual([ownerName(process.pid)])
  },
  GUARD_TEST_TIMEOUT_MS,
)

test(
  "a guard whose holder cannot be told is never taken, and an ownerless one only once it is stale",
  async () => {
    const [unreadable, ownerless] = await Promise.all([guardPath(), guardPath()])
    await mkdir(unreadable)
    await writeFile(join(unreadable, UNTOLD_OWNER), "")
    await mkdir(ownerless)
    const guards = [unreadable, ownerless]
    expect(await Promise.all(guards.map(refusalUnder))).toEqual(
      guards.map((guard) => ({
        message: `${BUSY}; ${guard} stayed held by a process that cannot be told; remove it if no makina process is at work on it`,
        guard,
      })),
    )
    expect(await readdir(unreadable)).toEqual([UNTOLD_OWNER])
    expect((await stat(ownerless)).isDirectory()).toBe(true)
    await age(ownerless, PAST_TRANSITION_MS)
    expect(await underLockGuard(ownerless, BUSY, () => Promise.resolve("ran"))).toBe("ran")
    expect(await pathPresent(ownerless)).toBe(false)
  },
  GUARD_TEST_TIMEOUT_MS,
)

test(
  "a guard another process holds as an empty directory is not entered",
  async () => {
    const guard = await guardPath()
    await mkdir(guard)
    let ran = false
    const refusal = await rejectionOf(
      underLockGuard(guard, BUSY, () => {
        ran = true
        return Promise.resolve()
      }),
      "a refusal of the empty guard",
    )
    expect(refusal).toBeInstanceOf(LockHeldError)
    expect(ran).toBe(false)
    expect((await stat(guard)).isDirectory()).toBe(true)
  },
  GUARD_TEST_TIMEOUT_MS,
)

test("an empty guard older than the transition is taken over", async () => {
  const guard = await guardPath()
  await mkdir(guard)
  await age(guard, PAST_TRANSITION_MS)
  expect(await underLockGuard(guard, BUSY, () => Promise.resolve("ran"))).toBe("ran")
  expect(await readdir(dirname(guard))).toEqual([])
})

test(
  "contenders over a dead process's guard each hold it in turn, never two at once",
  async () => {
    const guard = await guardPath()
    const rounds = await mapSequentially(Array.from({ length: CONTENTION_ROUNDS }), async () => {
      await plantGuard(guard, DEAD_PID)
      let holding = 0
      let most = 0
      const held = await Promise.all(
        Array.from({ length: CONTENDERS }, () =>
          underLockGuard(guard, BUSY, async () => {
            holding += 1
            most = Math.max(most, holding)
            // A real file system step, so the other contenders run while this one holds the guard,
            // which is never empty, though a contender that is about to back off may have its own file in it.
            const names = await readdir(guard)
            holding -= 1
            return names.length > 0
          }),
        ),
      )
      return { most, held, left: await pathPresent(guard) }
    })
    expect(rounds).toEqual(
      rounds.map(() => ({
        most: 1,
        held: Array.from({ length: CONTENDERS }, () => true),
        left: false,
      })),
    )
  },
  GUARD_TEST_TIMEOUT_MS,
)

test(
  "processes contending for a dead process's guard each hold it in turn, never two at once",
  async () => {
    const guard = await guardPath()
    const log = join(dirname(guard), "holds.log")
    await plantGuard(guard, DEAD_PID)
    const names = Array.from({ length: PROCESSES }, (_, index) => `contender-${index}`)
    const ended = await Promise.all(
      names.map((name) =>
        sh(
          dirname(guard),
          [process.execPath, CONTENDER, guard, log, name, String(PROCESS_HOLDS)]
            .map(shellQuote)
            .join(" "),
        ),
      ),
    )
    expect(ended.filter((end) => end.code !== 0)).toEqual([])
    const lines = (await readFile(log, "utf8")).trimEnd().split("\n")
    const starts = lines.filter((_, index) => index % 2 === 0)
    const ends = lines.filter((_, index) => index % 2 === 1)
    expect(ends).toEqual(starts.map((start) => start.replace("+", "-")))
    expect(starts.toSorted()).toEqual(
      names.flatMap((name) => Array.from({ length: PROCESS_HOLDS }, () => `+${name}`)).toSorted(),
    )
    expect(await readdir(dirname(guard))).toEqual(["holds.log"])
  },
  GUARD_TEST_TIMEOUT_MS,
)

test(
  "a process of the released version and processes of this one contend for a guard, never two at once",
  async () => {
    const guard = await guardPath()
    const log = join(dirname(guard), "holds.log")
    const until = String(Date.now() + MIXED_RUN_MS)
    const names = ["old", "new-0", "new-1"]
    const commands = [
      [process.execPath, OLD_CONTENDER, guard, log, "old", until],
      ...["new-0", "new-1"].map((name) => [
        process.execPath,
        CONTENDER,
        guard,
        log,
        name,
        String(MIXED_HOLDS),
        until,
      ]),
    ]
    const ended = await Promise.all(
      commands.map((command) => sh(dirname(guard), command.map(shellQuote).join(" "))),
    )
    expect(ended.filter((end) => end.code !== 0)).toEqual([])
    const lines = (await readFile(log, "utf8")).trimEnd().split("\n")
    const starts = lines.filter((_, index) => index % 2 === 0)
    const ends = lines.filter((_, index) => index % 2 === 1)
    expect(ends).toEqual(starts.map((start) => start.replace("+", "-")))
    expect(names.filter((name) => !starts.includes(`+${name}`))).toEqual([])
    expect(await readdir(dirname(guard))).toEqual(["holds.log"])
  },
  GUARD_TEST_TIMEOUT_MS,
)

test("underGuard honors custom waitLimitMs without waiting for the default guard ceiling", async () => {
  const guard = await guardPath()
  await plantGuard(guard, process.pid)
  const startedAt = Date.now()
  const thrown = await rejectionOf(
    underGuard(
      guard,
      {
        isLive: (pid) => pid === process.pid,
        waitLimitMs: CUSTOM_WAIT_LIMIT_MS,
        refusal: (holder) => new LockHeldError(`held by ${holder}`, { guard }),
      },
      () => Promise.resolve("unexpected"),
    ),
    "waitLimitMs refusal",
  )
  expect(thrown).toBeInstanceOf(LockHeldError)
  expect((thrown as Error).message).toContain(`held by process ${process.pid}`)
  expect(Date.now() - startedAt).toBeLessThan(CUSTOM_WAIT_MAX_MS)
})
