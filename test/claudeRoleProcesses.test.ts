import { expect, test } from "bun:test"
import type { CreateRoleProcess } from "../src/claude/roleContract.ts"
import { MAX_CONCURRENT_ROLE_PROCESSES } from "../src/claude/roleProcesses.ts"
import { noop } from "../src/noop.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { signal } from "./claudeMcpHarness.ts"
import {
  failureOf,
  fakeRoles,
  LABEL,
  lifecycleRoleSpec,
  SETTLE_MS,
  supervisorOver,
} from "./claudeRoleLifecycleFixtures.ts"
import { within } from "./timing.ts"

/**
 * Wraps fake role processes so every close waits for the returned release, then runs the fake's close.
 * The fake still counts the closes it really receives, so a double close is visible.
 */
function gatedCloses(inner: CreateRoleProcess): {
  readonly create: CreateRoleProcess
  readonly release: () => void
} {
  let release: () => void = noop
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const create: CreateRoleProcess = (executable) => {
    const handle = inner(executable)
    const { close } = handle
    return {
      ...handle,
      close: async (graceMs) => {
        await gate
        return close(graceMs)
      },
    }
  }
  return { create, release }
}

/** Whether a promise has settled, read after the background steps had a chance to run. */
async function settled(work: Promise<unknown>): Promise<boolean> {
  let done = false
  work.then(
    () => {
      done = true
    },
    () => {
      done = true
    },
  )
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
  return done
}

test("a second end waits for the close a first end started instead of returning while the role lives", async () => {
  const fake = fakeRoles()
  const gated = gatedCloses(fake.create)
  const supervisor = supervisorOver(gated.create)
  await supervisor.start(lifecycleRoleSpec("ending"), signal())
  const first = supervisor.end("ending")
  const second = supervisor.end("ending")
  expect(await settled(second)).toBe(false)
  expect(fake.made[0]?.closes()).toBe(0)
  gated.release()
  await within(Promise.all([first, second]), LABEL)
  expect(fake.made[0]?.closes()).toBe(1)
})

test("a drain waits for a role whose end is still closing and closes it only once", async () => {
  const fake = fakeRoles()
  const gated = gatedCloses(fake.create)
  const supervisor = supervisorOver(gated.create)
  await supervisor.start(lifecycleRoleSpec("unloading"), signal())
  const ending = supervisor.end("unloading")
  const drained = supervisor.drain()
  expect(await settled(drained)).toBe(false)
  gated.release()
  await within(Promise.all([ending, drained]), LABEL)
  expect(fake.made[0]?.closes()).toBe(1)
  expect(supervisor.process("unloading")).toBeUndefined()
})

test("a drain started while an end's close is in flight still waits for every close", async () => {
  const fake = fakeRoles()
  const gated = gatedCloses(fake.create)
  const supervisor = supervisorOver(gated.create)
  await supervisor.start(lifecycleRoleSpec("first"), signal())
  await supervisor.start(lifecycleRoleSpec("second"), signal())
  const ending = supervisor.end("first")
  const drained = supervisor.drain()
  expect(await settled(drained)).toBe(false)
  gated.release()
  await within(Promise.all([ending, drained]), LABEL)
  expect(fake.made.map((role) => role.closes())).toEqual([1, 1])
})

test("a start of a session still closing is refused until its close settles", async () => {
  const fake = fakeRoles()
  const gated = gatedCloses(fake.create)
  const supervisor = supervisorOver(gated.create)
  await supervisor.start(lifecycleRoleSpec("reused"), signal())
  const ending = supervisor.end("reused")
  const refusal = await failureOf(supervisor.start(lifecycleRoleSpec("reused"), signal()))
  expect(refusal.message).toBe("refused: role reused is still closing; wait for it to finish")
  gated.release()
  await within(ending, LABEL)
  await within(supervisor.start(lifecycleRoleSpec("reused"), signal()), LABEL)
  expect(fake.made).toHaveLength(2)
})

test("a closing role still counts against the role cap", async () => {
  const fake = fakeRoles()
  const gated = gatedCloses(fake.create)
  const supervisor = supervisorOver(gated.create)
  const names = Array.from({ length: MAX_CONCURRENT_ROLE_PROCESSES }, (_, index) => `cap-${index}`)
  await forEachSequentially(names, (name) => supervisor.start(lifecycleRoleSpec(name), signal()))
  const ending = supervisor.end("cap-0")
  const refusal = await failureOf(supervisor.start(lifecycleRoleSpec("cap-extra"), signal()))
  expect(refusal.message).toBe(
    `refused: ${MAX_CONCURRENT_ROLE_PROCESSES} role processes are already running; wait for one to finish`,
  )
  gated.release()
  await within(ending, LABEL)
})

test("an end meeting a role whose initial start never completes cancels the start and closes the role once", async () => {
  const never = new Promise<void>(() => undefined)
  const fake = fakeRoles(() => ({ startGate: never }))
  const supervisor = supervisorOver(fake.create)
  const starting = failureOf(supervisor.start(lifecycleRoleSpec("stalled"), signal()))
  await within(supervisor.end("stalled"), LABEL)
  expect(fake.made[0]?.closes()).toBe(1)
  const refusal = await starting
  expect(refusal.message).toBe("refused: role stalled was closed while it started")
  expect(supervisor.process("stalled")).toBeUndefined()
})

test("a drain meeting a role whose initial start never completes cancels the start and closes the role once", async () => {
  const never = new Promise<void>(() => undefined)
  const fake = fakeRoles(() => ({ startGate: never }))
  const supervisor = supervisorOver(fake.create)
  const starting = failureOf(supervisor.start(lifecycleRoleSpec("draining-start"), signal()))
  await within(supervisor.drain(), LABEL)
  expect(fake.made[0]?.closes()).toBe(1)
  const refusal = await starting
  expect(refusal.message).toBe("refused: role draining-start was closed while it started")
})
