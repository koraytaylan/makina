import { expect, test } from "bun:test"
import { GroupUngroupableError } from "../src/claude/roleProcessExit.ts"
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

test("a role whose exit rejects on an undeliverable group signal stays live, and a drain closes it again and reports the failure", async () => {
  const groupFailure = new GroupUngroupableError(
    "refused: role process group could not be signalled after its exit: EPERM: injected",
  )
  const fake = fakeRoles(() => ({ exitError: groupFailure, closeError: groupFailure }))
  const supervisor = supervisorOver(fake.create)
  await supervisor.start(lifecycleRoleSpec("undeliverable"), signal())
  const handle = fake.made[0]?.handle
  fake.made[0]?.crash()
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
  expect(supervisor.process("undeliverable")).toBe(handle)
  const failed = await failureOf(supervisor.drain())
  expect(failed.message).toContain("1 role process(es) failed to close")
  expect(fake.made[0]?.closes()).toBe(1)
  expect(supervisor.process("undeliverable")).toBe(handle)
  expect((await failureOf(supervisor.drain())).message).toContain(
    "1 role process(es) failed to close",
  )
  expect(fake.made[0]?.closes()).toBe(2)
  expect(fake.made).toHaveLength(1)
})

test("a role whose close failed hands back no process, so a start is refused with the admission message", async () => {
  const fake = fakeRoles(() => ({ closeError: new Error("EPERM") }))
  const supervisor = supervisorOver(fake.create)
  await within(supervisor.start(lifecycleRoleSpec("reused"), signal()), LABEL)
  expect((await failureOf(supervisor.end("reused"))).message).toBe("EPERM")
  expect(supervisor.process("reused")).toBeUndefined()
  expect((await failureOf(supervisor.start(lifecycleRoleSpec("reused"), signal()))).message).toBe(
    "refused: role reused failed to close; end it before starting it again",
  )
  expect(fake.made).toHaveLength(1)
})

test("a role whose close fails stays tracked, so a drain closes it again and reports the failure", async () => {
  const fake = fakeRoles(() => ({ closeError: new Error("EPERM") }))
  const supervisor = supervisorOver(fake.create)
  await within(supervisor.start(lifecycleRoleSpec("stuck"), signal()), LABEL)
  expect((await failureOf(supervisor.end("stuck"))).message).toBe("EPERM")
  expect(supervisor.process("stuck")).toBeUndefined()
  expect(supervisor.handles("stuck")).toHaveLength(1)
  const drainFailure = await failureOf(supervisor.drain())
  expect(drainFailure.message).toContain("role process(es) failed to close")
  expect(fake.made[0]?.closes()).toBe(2)
})

test("a drain whose close fails keeps the role tracked, so its launch records stay reachable and its process is not handed back", async () => {
  const fake = fakeRoles(() => ({ closeError: new Error("EPERM") }))
  const supervisor = supervisorOver(fake.create)
  await within(supervisor.start(lifecycleRoleSpec("stuck"), signal()), LABEL)
  expect((await failureOf(supervisor.drain())).message).toContain(
    "role process(es) failed to close",
  )
  expect(supervisor.process("stuck")).toBeUndefined()
  expect(supervisor.handles("stuck")).toHaveLength(1)
  expect((await failureOf(supervisor.drain())).message).toContain(
    "role process(es) failed to close",
  )
  expect(fake.made[0]?.closes()).toBe(2)
})

test("an exit that rejects after its close failed leaves the role ungroupable, so its refusal never invites an end that cannot succeed", async () => {
  const groupFailure = new GroupUngroupableError(
    "refused: role process group could not be signalled after its exit: EPERM: injected",
  )
  const fake = fakeRoles(() => ({ closeError: new Error("did not exit after SIGKILL") }))
  const supervisor = supervisorOver(fake.create)
  await within(supervisor.start(lifecycleRoleSpec("stuck"), signal()), LABEL)
  expect((await failureOf(supervisor.end("stuck"))).message).toBe("did not exit after SIGKILL")
  expect((await failureOf(supervisor.start(lifecycleRoleSpec("stuck"), signal()))).message).toBe(
    "refused: role stuck failed to close; end it before starting it again",
  )
  fake.made[0]?.crash(groupFailure)
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
  expect((await failureOf(supervisor.start(lifecycleRoleSpec("stuck"), signal()))).message).toBe(
    "refused: role stuck exited, but its process group could not be signalled; it stays tracked and cannot start again",
  )
  expect((await failureOf(supervisor.end("stuck"))).message).toBe(groupFailure.message)
  expect(supervisor.process("stuck")).toBeDefined()
  expect(fake.made).toHaveLength(1)
})
