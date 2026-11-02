import { expect, test } from "bun:test"
import type { CreateRoleProcess } from "../src/claude/roleContract.ts"
import { MAX_CONCURRENT_ROLE_PROCESSES } from "../src/claude/roleProcessAdmission.ts"
import { GroupUngroupableError } from "../src/claude/roleProcessExit.ts"
import { noop } from "../src/noop.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { signal } from "./claudeMcpHarness.ts"
import {
  CAP_REFUSAL,
  type FakeRoleOptions,
  failureOf,
  fakeRoles,
  LABEL,
  lifecycleRoleSpec,
  SETTLE_MS,
  supervisorOver,
} from "./claudeRoleLifecycleFixtures.ts"
import { settled, within } from "./timing.ts"

/** Wraps fake roles so every close waits for `release`, then runs the fake's close (which still counts it). */
function gatedCloses(inner: CreateRoleProcess): {
  create: CreateRoleProcess
  release: () => void
} {
  let open: () => void = noop
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  const create: CreateRoleProcess = (executable) => {
    const handle = inner(executable)
    return {
      ...handle,
      close: async (graceMs) => {
        await gate
        return handle.close(graceMs)
      },
    }
  }
  return { create, release: () => open() }
}

/** Wraps fake roles so the first close fails without reaping its process; later closes run the fake's close. */
function closeFailingOnce(inner: CreateRoleProcess, failure: Error): CreateRoleProcess {
  return (executable) => {
    const handle = inner(executable)
    let closes = 0
    return {
      ...handle,
      close: (graceMs) => {
        closes += 1
        if (closes === 1) {
          return Promise.reject(failure)
        }
        return handle.close(graceMs)
      },
    }
  }
}

function failingFirstStart(index: number): FakeRoleOptions {
  if (index === 0) {
    return { startError: new Error("spawn failed") }
  }
  return {}
}

test("a second end waits for the close a first end started instead of returning while the role lives", async () => {
  const fake = fakeRoles()
  const gated = gatedCloses(fake.create)
  const supervisor = supervisorOver(gated.create)
  await supervisor.start(lifecycleRoleSpec("ending"), signal())
  const first = supervisor.end("ending")
  const second = supervisor.end("ending")
  expect(await settled(second, SETTLE_MS)).toBe(false)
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
  expect(await settled(drained, SETTLE_MS)).toBe(false)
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
  expect(await settled(drained, SETTLE_MS)).toBe(false)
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
  expect(refusal.message).toBe(CAP_REFUSAL)
  gated.release()
  await within(ending, LABEL)
})
test("a start whose launch fails counts against the cap until its close settles", async () => {
  const fake = fakeRoles(failingFirstStart)
  const gated = gatedCloses(fake.create)
  const supervisor = supervisorOver(gated.create)
  // The failed start reports only once its close settles, so it stays pending while the close is gated.
  const starting = failureOf(supervisor.start(lifecycleRoleSpec("broken"), signal()))
  const names = Array.from(
    { length: MAX_CONCURRENT_ROLE_PROCESSES - 1 },
    (_, index) => `after-${index}`,
  )
  await forEachSequentially(names, (name) => supervisor.start(lifecycleRoleSpec(name), signal()))
  const refusal = await failureOf(supervisor.start(lifecycleRoleSpec("over-cap"), signal()))
  expect(refusal.message).toBe(CAP_REFUSAL)
  gated.release()
  expect((await within(starting, LABEL)).message).toBe("spawn failed")
})
test("an end of a role whose launch failed waits for that failed launch's close", async () => {
  const fake = fakeRoles(failingFirstStart)
  const gated = gatedCloses(fake.create)
  const supervisor = supervisorOver(gated.create)
  const starting = failureOf(supervisor.start(lifecycleRoleSpec("torn"), signal()))
  const ending = supervisor.end("torn")
  expect(await settled(ending, SETTLE_MS)).toBe(false)
  expect(fake.made[0]?.closes()).toBe(0)
  gated.release()
  await within(ending, LABEL)
  expect(fake.made[0]?.closes()).toBe(1)
  expect((await within(starting, LABEL)).message).toBe(
    "refused: role torn was closed while it started",
  )
})
test("a second end meeting a close that fails rejects with that failure and leaves the role live", async () => {
  const fake = fakeRoles(() => ({ closeError: new Error("EPERM") }))
  const gated = gatedCloses(fake.create)
  const supervisor = supervisorOver(gated.create)
  await within(supervisor.start(lifecycleRoleSpec("held"), signal()), LABEL)
  const first = failureOf(supervisor.end("held"))
  const second = failureOf(supervisor.end("held"))
  expect(await settled(second, SETTLE_MS)).toBe(false)
  gated.release()
  expect((await within(first, LABEL)).message).toBe("EPERM")
  expect((await within(second, LABEL)).message).toBe("EPERM")
  expect(supervisor.process("held")).toBeUndefined()
  expect(fake.made[0]?.closes()).toBe(1)
})
test("a drain started while an end's close fails rejects and leaves the role live", async () => {
  const fake = fakeRoles(() => ({ closeError: new Error("EPERM") }))
  const gated = gatedCloses(fake.create)
  const supervisor = supervisorOver(gated.create)
  await within(supervisor.start(lifecycleRoleSpec("held-drain"), signal()), LABEL)
  const ending = failureOf(supervisor.end("held-drain"))
  const drained = failureOf(supervisor.drain())
  expect(await settled(drained, SETTLE_MS)).toBe(false)
  gated.release()
  expect((await within(drained, LABEL)).message).toContain("1 role process(es) failed to close")
  expect((await within(ending, LABEL)).message).toBe("EPERM")
  expect(supervisor.process("held-drain")).toBeUndefined()
  expect(fake.made[0]?.closes()).toBe(1)
})

test("a start of a role whose exit rejected is refused without relaunching it, and its end failure keeps it tracked", async () => {
  const groupFailure = new GroupUngroupableError(
    "refused: role process group could not be signalled after its exit: EPERM: injected",
  )
  const fake = fakeRoles(() => ({ exitError: groupFailure }))
  const supervisor = supervisorOver(fake.create)
  await within(supervisor.start(lifecycleRoleSpec("exited"), signal()), LABEL)
  const handle = fake.made[0]?.handle
  fake.made[0]?.crash()
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
  const refusal = await failureOf(supervisor.start(lifecycleRoleSpec("exited"), signal()))
  expect(refusal.message).toBe(
    "refused: role exited exited, but its process group could not be signalled; it stays tracked and cannot start again",
  )
  expect(fake.made).toHaveLength(1)
  expect(supervisor.process("exited")).toBe(handle)
  expect(supervisor.handles("exited")).toHaveLength(1)
  // The real close awaits the rejected exit, so ending the role fails with that failure and keeps it tracked.
  expect((await failureOf(supervisor.end("exited"))).message).toBe(groupFailure.message)
  expect(supervisor.process("exited")).toBe(handle)
  expect((await failureOf(supervisor.start(lifecycleRoleSpec("exited"), signal()))).message).toBe(
    refusal.message,
  )
  expect(fake.made).toHaveLength(1)
  expect(fake.made[0]?.closes()).toBe(1)
})

test("a launch that fails together with its close stays tracked, and a drain closes it again and rejects", async () => {
  const fake = fakeRoles(() => ({
    startError: new Error("spawn failed"),
    closeError: new Error("EPERM"),
  }))
  const supervisor = supervisorOver(fake.create)
  expect(
    (await failureOf(supervisor.start(lifecycleRoleSpec("broken-close"), signal()))).message,
  ).toBe("spawn failed")
  expect(fake.made[0]?.closes()).toBe(1)
  expect(supervisor.process("broken-close")).toBeUndefined()
  expect(supervisor.handles("broken-close")).toHaveLength(1)
  const drainFailure = await failureOf(supervisor.drain())
  expect(drainFailure.message).toContain("1 role process(es) failed to close")
  expect(fake.made[0]?.closes()).toBe(2)
  expect(supervisor.process("broken-close")).toBeUndefined()
  expect(fake.made).toHaveLength(1)
})

test("a drain started while a failed launch's close is in flight waits for it and rejects with its failure", async () => {
  const fake = fakeRoles(() => ({
    startError: new Error("spawn failed"),
    closeError: new Error("EPERM"),
  }))
  const gated = gatedCloses(fake.create)
  const supervisor = supervisorOver(gated.create)
  const starting = failureOf(supervisor.start(lifecycleRoleSpec("gated-close"), signal()))
  const drained = failureOf(supervisor.drain())
  expect(await settled(drained, SETTLE_MS)).toBe(false)
  gated.release()
  expect((await within(drained, LABEL)).message).toContain("1 role process(es) failed to close")
  expect((await within(starting, LABEL)).message).toBe(
    "refused: role gated-close was closed while it started",
  )
  expect(supervisor.process("gated-close")).toBeUndefined()
  expect(fake.made[0]?.closes()).toBe(1)
})

test("a second end meeting an end whose close failed closes the role again and leaves it tracked", async () => {
  const fake = fakeRoles(() => ({ closeError: new Error("EPERM") }))
  const supervisor = supervisorOver(fake.create)
  await within(supervisor.start(lifecycleRoleSpec("retried"), signal()), LABEL)
  expect((await failureOf(supervisor.end("retried"))).message).toBe("EPERM")
  expect(fake.made[0]?.closes()).toBe(1)
  expect((await failureOf(supervisor.end("retried"))).message).toBe("EPERM")
  expect(fake.made[0]?.closes()).toBe(2)
  expect(supervisor.process("retried")).toBeUndefined()
  expect(fake.made).toHaveLength(1)
})

test("a start of a role whose close failed is refused until an end settles that close", async () => {
  const fake = fakeRoles()
  const supervisor = supervisorOver(closeFailingOnce(fake.create, new Error("EPERM")))
  await within(supervisor.start(lifecycleRoleSpec("held-start"), signal()), LABEL)
  expect((await failureOf(supervisor.end("held-start"))).message).toBe("EPERM")
  const refusal = await failureOf(supervisor.start(lifecycleRoleSpec("held-start"), signal()))
  expect(refusal.message).toBe(
    "refused: role held-start failed to close; end it before starting it again",
  )
  expect(fake.made).toHaveLength(1)
  expect(supervisor.process("held-start")).toBeUndefined()
  await within(supervisor.end("held-start"), LABEL)
  expect(supervisor.process("held-start")).toBeUndefined()
  await within(supervisor.start(lifecycleRoleSpec("held-start"), signal()), LABEL)
  expect(fake.made).toHaveLength(2)
  expect(fake.made[0]?.closes()).toBe(1)
})
