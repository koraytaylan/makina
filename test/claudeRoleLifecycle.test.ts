import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { Subprocess } from "bun"
import { procStartTicks, reapOrphanRoles } from "../src/claude/rolePids.ts"
import { MAX_CONCURRENT_ROLE_PROCESSES, MAX_ROLE_RESTARTS } from "../src/claude/roleProcesses.ts"
import { asRefusal } from "../src/errorMessage.ts"
import { noop } from "../src/noop.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { signal } from "./claudeMcpHarness.ts"
import {
  type FakeRoleOptions,
  FIXTURE_PID,
  FIXTURE_START,
  failureOf,
  fakeProc,
  fakeRoles,
  LABEL,
  POLL,
  recordText,
  roleSpec,
  SETTLE_MS,
  signalSpy,
  supervisorOver,
  writePidRecord,
} from "./claudeRoleLifecycleFixtures.ts"
import { scratchDirectories } from "./execution.ts"
import { pollUntil, within } from "./timing.ts"

const scratchRoot = scratchDirectories("claude-role-lifecycle-")

/** The refusal of a start once the cap is full. */
const CAP_REFUSAL = `refused: ${MAX_CONCURRENT_ROLE_PROCESSES} role processes are already running; wait for one to finish`

/** A single check or poll, for a reap whose outcome is decided by its first look. */
const ONE_POLL = 1

test("a start beyond the role cap is refused before any process spawns", async () => {
  const roles = fakeRoles()
  const supervisor = supervisorOver(roles.create)
  const indices = Array.from({ length: MAX_CONCURRENT_ROLE_PROCESSES }, (_, index) => index)
  await forEachSequentially(indices, (index) =>
    within(supervisor.start(roleSpec(`role-${index}`), signal()), LABEL),
  )
  const refusal = await failureOf(supervisor.start(roleSpec("overflow"), signal()))
  expect(refusal.message).toBe(CAP_REFUSAL)
  expect(roles.made).toHaveLength(MAX_CONCURRENT_ROLE_PROCESSES)
  expect(supervisor.size()).toBe(MAX_CONCURRENT_ROLE_PROCESSES)
  await within(supervisor.drain(), LABEL)
  expect(supervisor.size()).toBe(0)
})

test("a second start of a live session is refused before any process spawns", async () => {
  const roles = fakeRoles()
  const supervisor = supervisorOver(roles.create)
  await within(supervisor.start(roleSpec("dup"), signal()), LABEL)
  const refusal = await failureOf(supervisor.start(roleSpec("dup"), signal()))
  expect(refusal.message).toBe("refused: role dup is already running")
  expect(roles.made).toHaveLength(1)
  expect(supervisor.size()).toBe(1)
  await within(supervisor.drain(), LABEL)
})

test("a failed role start closes its process and frees its slot", async () => {
  const roles = fakeRoles(() => ({ startError: new Error("claude did not start") }))
  const supervisor = supervisorOver(roles.create)
  const failure = await failureOf(supervisor.start(roleSpec("broken"), signal()))
  expect(failure.message).toBe("claude did not start")
  expect(roles.made[0]?.closes()).toBe(1)
  expect(supervisor.size()).toBe(0)
  expect(supervisor.process("broken")).toBeUndefined()
})

test("a role whose process exits outside a drain restarts with its spec until the budget ends", async () => {
  const roles = fakeRoles()
  const supervisor = supervisorOver(roles.create)
  await within(supervisor.start(roleSpec("resume"), signal()), LABEL)
  const crashes = Array.from({ length: MAX_ROLE_RESTARTS + 1 }, (_, index) => index)
  await forEachSequentially(crashes, async (crash) => {
    roles.made[crash]?.crash()
    await pollUntil(() => roles.made.length > crash + 1 || supervisor.size() === 0, POLL)
  })
  expect(roles.made).toHaveLength(MAX_ROLE_RESTARTS + 1)
  expect(supervisor.size()).toBe(0)
  expect(supervisor.process("resume")).toBeUndefined()
})

/** The role process index whose restart is refused in the restart-failure test. */
const REFUSED_RESTART = 1

/** The role process index whose close fails in the drain-failure test. */
const STUCK_ROLE = 0

/** Options of a role process: its restart is refused at REFUSED_RESTART, and no other fails. */
function refusedRestart(index: number): FakeRoleOptions {
  if (index === REFUSED_RESTART) {
    return { startError: new Error("resume refused") }
  }
  return {}
}

/** Options of a role process: the one at STUCK_ROLE cannot close, and no other fails. */
function stuckClose(index: number): FakeRoleOptions {
  if (index === STUCK_ROLE) {
    return { closeError: new Error("stuck") }
  }
  return {}
}

test("a restart whose start fails closes its process and ends the role", async () => {
  const roles = fakeRoles(refusedRestart)
  const supervisor = supervisorOver(roles.create)
  await within(supervisor.start(roleSpec("refused"), signal()), LABEL)
  roles.made[0]?.crash()
  await pollUntil(() => supervisor.size() === 0, POLL)
  expect(roles.made).toHaveLength(REFUSED_RESTART + 1)
  expect(roles.made[REFUSED_RESTART]?.closes()).toBe(1)
  expect(supervisor.process("refused")).toBeUndefined()
})

test("a role drained while it starts is closed and its start is refused", async () => {
  let openGate: () => void = noop
  const gate = new Promise<void>((resolve) => {
    openGate = resolve
  })
  const roles = fakeRoles(() => ({ startGate: gate }))
  const supervisor = supervisorOver(roles.create)
  const started = supervisor.start(roleSpec("late"), signal())
  const drained = within(supervisor.drain(), LABEL)
  openGate()
  const refusal = await failureOf(started)
  expect(refusal.message).toBe("refused: role late was drained while it started")
  await drained
  expect(roles.made[0]?.closes()).toBe(1)
  expect(roles.made).toHaveLength(1)
  expect(supervisor.size()).toBe(0)
})

test("a drain closes every role and restarts none of them", async () => {
  const roles = fakeRoles()
  const supervisor = supervisorOver(roles.create)
  await within(supervisor.start(roleSpec("drained"), signal()), LABEL)
  await within(supervisor.drain(), LABEL)
  await Bun.sleep(SETTLE_MS)
  expect(roles.made).toHaveLength(1)
  expect(roles.made[0]?.closes()).toBe(1)
  expect(supervisor.size()).toBe(0)
})

test("a drain reports each role whose close failed and still closes the rest", async () => {
  const roles = fakeRoles(stuckClose)
  const supervisor = supervisorOver(roles.create)
  await within(supervisor.start(roleSpec("stuck"), signal()), LABEL)
  await within(supervisor.start(roleSpec("free"), signal()), LABEL)
  const failure = await failureOf(supervisor.drain())
  expect(failure.message).toBe("1 role process(es) failed to close: stuck")
  expect(roles.made.map((role) => role.closes())).toEqual([1, 1])
  expect(supervisor.size()).toBe(0)
})

test("a stale pid record is removed without signalling its group", async () => {
  const root = await scratchRoot()
  const path = await writePidRecord(root, "stale", recordText(FIXTURE_PID, FIXTURE_PID, "1"))
  const procRoot = await fakeProc(root, FIXTURE_PID, FIXTURE_START)
  const spy = signalSpy()
  await within(
    reapOrphanRoles(root, { procRoot, signalGroup: spy.signal, groupAlive: () => false }),
    LABEL,
  )
  expect(spy.sent).toEqual([])
  expect(existsSync(path)).toBe(false)
})

test("a live role group whose record matches is terminated and its record removed", async () => {
  const root = await scratchRoot()
  const child: Subprocess = Bun.spawn(["setsid", "sleep", "30"], {
    stdout: "ignore",
    stderr: "ignore",
  })
  try {
    const { pid } = child
    const started = await pollUntil(() => existsSync(`/proc/${pid}/stat`), POLL)
    expect(started).toBe(true)
    const startTicks = await within(procStartTicks(pid), LABEL)
    expect(startTicks).toBeDefined()
    const path = await writePidRecord(root, "live", recordText(pid, pid, startTicks ?? ""))
    await within(reapOrphanRoles(root), LABEL)
    expect(existsSync(path)).toBe(false)
    await within(child.exited, LABEL)
    expect(child.signalCode).toBe("SIGTERM")
  } finally {
    child.kill()
  }
})

test("a malformed pid record refuses startup and signals nothing", async () => {
  const root = await scratchRoot()
  const path = await writePidRecord(root, "broken", '{"pid": "not a pid"}')
  const spy = signalSpy()
  const failure = await failureOf(reapOrphanRoles(root, { signalGroup: spy.signal }))
  expect(failure.message).toBe(
    asRefusal(`role pid record ${path} is malformed; check its process and remove the record`),
  )
  expect(spy.sent).toEqual([])
  expect(existsSync(path)).toBe(true)
})

test("a /proc that cannot prove role identity refuses startup and keeps every record", async () => {
  const root = await scratchRoot()
  const path = await writePidRecord(
    root,
    "unprovable",
    recordText(FIXTURE_PID, FIXTURE_PID, FIXTURE_START),
  )
  const spy = signalSpy()
  const procRoot = join(root, "no-proc")
  const failure = await failureOf(reapOrphanRoles(root, { procRoot, signalGroup: spy.signal }))
  expect(failure.message).toBe(
    asRefusal(`cannot verify role processes without ${procRoot}; their records are kept`),
  )
  expect(spy.sent).toEqual([])
  expect(existsSync(path)).toBe(true)
})

test("a role group that survives SIGKILL keeps its record and fails the reap", async () => {
  const root = await scratchRoot()
  const path = await writePidRecord(
    root,
    "stubborn",
    recordText(FIXTURE_PID, FIXTURE_PID, FIXTURE_START),
  )
  const procRoot = await fakeProc(root, FIXTURE_PID, FIXTURE_START)
  const spy = signalSpy()
  const failure = await failureOf(
    reapOrphanRoles(root, {
      procRoot,
      signalGroup: spy.signal,
      groupAlive: () => true,
      stopPolls: ONE_POLL,
      pollMs: ONE_POLL,
    }),
  )
  expect(failure.message).toBe(
    asRefusal(`role process ${FIXTURE_PID} survived SIGKILL; its record ${path} is kept`),
  )
  expect(spy.sent).toEqual([`SIGTERM:${FIXTURE_PID}`, `SIGKILL:${FIXTURE_PID}`])
  expect(existsSync(path)).toBe(true)
})
