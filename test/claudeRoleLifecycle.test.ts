import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import process from "node:process"
import type { Subprocess } from "bun"
import { reapOrphanRoles } from "../src/claude/lifecycle.ts"
import { MAX_CONCURRENT_ROLE_PROCESSES, MAX_ROLE_RESTARTS } from "../src/claude/roleProcesses.ts"
import { processIdentity } from "../src/claude/roleProcessRegistry.ts"
import { diagnosticsPath } from "../src/diagnostics.ts"
import { asRefusal } from "../src/errorMessage.ts"
import { noop } from "../src/noop.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { signal } from "./claudeMcpHarness.ts"
import {
  DEAD_PID,
  type FakeRoleOptions,
  failureOf,
  fakeRoles,
  LABEL,
  lifecycleRoleSpec,
  liveCount,
  POLL,
  recordText,
  SETTLE_MS,
  supervisorOver,
  writePidRecord,
} from "./claudeRoleLifecycleFixtures.ts"
import { scratchDirectories } from "./execution.ts"
import { pollUntil, within } from "./timing.ts"

const scratchRoot = scratchDirectories("claude-role-lifecycle-")

/** A session id a pid record names; a live process must carry it in its command line to be reaped. */
const SESSION_ID = crypto.randomUUID()

/** The refusal of a start once the cap is full. */
const CAP_REFUSAL = `refused: ${MAX_CONCURRENT_ROLE_PROCESSES} role processes are already running; wait for one to finish`

/** Reaping waits up to the registry's own 5 s group settle, so this test outlasts it and fails there first. */
const REAP_TEST_TIMEOUT_MS = 15_000

test("a start beyond the role cap is refused before any process spawns", async () => {
  const roles = fakeRoles()
  const supervisor = supervisorOver(roles.create)
  const indices = Array.from({ length: MAX_CONCURRENT_ROLE_PROCESSES }, (_, index) => index)
  const indexedIds = indices.map((index) => `role-${index}`)
  await forEachSequentially(indices, (index) =>
    within(supervisor.start(lifecycleRoleSpec(`role-${index}`), signal()), LABEL),
  )
  const refusal = await failureOf(supervisor.start(lifecycleRoleSpec("overflow"), signal()))
  expect(refusal.message).toBe(CAP_REFUSAL)
  expect(roles.made).toHaveLength(MAX_CONCURRENT_ROLE_PROCESSES)
  expect(liveCount(supervisor, indexedIds)).toBe(MAX_CONCURRENT_ROLE_PROCESSES)
  await within(supervisor.drain(), LABEL)
  expect(liveCount(supervisor, indexedIds)).toBe(0)
})

test("a second start of a live session is refused before any process spawns", async () => {
  const roles = fakeRoles()
  const supervisor = supervisorOver(roles.create)
  await within(supervisor.start(lifecycleRoleSpec("dup"), signal()), LABEL)
  const refusal = await failureOf(supervisor.start(lifecycleRoleSpec("dup"), signal()))
  expect(refusal.message).toBe("refused: role dup is already running")
  expect(roles.made).toHaveLength(1)
  expect(supervisor.process("dup")).toBeDefined()
  await within(supervisor.drain(), LABEL)
})

test("a failed role start closes its process and frees its slot", async () => {
  const roles = fakeRoles(() => ({ startError: new Error("claude did not start") }))
  const supervisor = supervisorOver(roles.create)
  const failure = await failureOf(supervisor.start(lifecycleRoleSpec("broken"), signal()))
  expect(failure.message).toBe("claude did not start")
  expect(roles.made[0]?.closes()).toBe(1)
  expect(supervisor.process("broken")).toBeUndefined()
})

test("a role whose process exits outside a drain restarts with its spec until the budget ends", async () => {
  const roles = fakeRoles()
  const supervisor = supervisorOver(roles.create)
  await within(supervisor.start(lifecycleRoleSpec("resume"), signal()), LABEL)
  const crashes = Array.from({ length: MAX_ROLE_RESTARTS + 1 }, (_, index) => index)
  await forEachSequentially(crashes, async (crash) => {
    roles.made[crash]?.crash()
    await pollUntil(
      () => roles.made.length > crash + 1 || supervisor.process("resume") === undefined,
      POLL,
    )
  })
  expect(roles.made).toHaveLength(MAX_ROLE_RESTARTS + 1)
  expect(supervisor.process("resume")).toBeUndefined()
  expect(supervisor.process("resume")).toBeUndefined()
})

test("a restart after the start's prompt signal aborted still revives the role", async () => {
  const roles = fakeRoles()
  const supervisor = supervisorOver(roles.create)
  const prompt = new AbortController()
  await within(supervisor.start(lifecycleRoleSpec("revive"), prompt.signal), LABEL)
  prompt.abort()
  roles.made[0]?.crash()
  await pollUntil(() => roles.made.length > 1 || supervisor.process("revive") === undefined, POLL)
  expect(roles.made).toHaveLength(2)
  expect(supervisor.process("revive")).toBeDefined()
  await within(supervisor.drain(), LABEL)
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
  await within(supervisor.start(lifecycleRoleSpec("refused"), signal()), LABEL)
  roles.made[0]?.crash()
  await pollUntil(() => supervisor.process("refused") === undefined, POLL)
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
  const started = supervisor.start(lifecycleRoleSpec("late"), signal())
  const drained = within(supervisor.drain(), LABEL)
  openGate()
  const refusal = await failureOf(started)
  expect(refusal.message).toBe("refused: role late was closed while it started")
  await drained
  expect(roles.made[0]?.closes()).toBe(1)
  expect(roles.made).toHaveLength(1)
  expect(supervisor.process("late")).toBeUndefined()
})

test("a start after the drain began is refused before any role process is spawned", async () => {
  const roles = fakeRoles()
  const supervisor = supervisorOver(roles.create)
  await within(supervisor.start(lifecycleRoleSpec("drained"), signal()), LABEL)
  const drained = within(supervisor.drain(), LABEL)
  const refusal = await failureOf(supervisor.start(lifecycleRoleSpec("late"), signal()))
  expect(refusal.message).toBe("refused: the role supervisor is draining; no role may start")
  await drained
  expect(roles.made).toHaveLength(1)
  expect(supervisor.process("late")).toBeUndefined()
})

test("a drain closes every role and restarts none of them", async () => {
  const roles = fakeRoles()
  const supervisor = supervisorOver(roles.create)
  await within(supervisor.start(lifecycleRoleSpec("drained"), signal()), LABEL)
  await within(supervisor.drain(), LABEL)
  await Bun.sleep(SETTLE_MS)
  expect(roles.made).toHaveLength(1)
  expect(roles.made[0]?.closes()).toBe(1)
  expect(supervisor.process("drained")).toBeUndefined()
})

test("a drain reports each role whose close failed and still closes the rest", async () => {
  const roles = fakeRoles(stuckClose)
  const supervisor = supervisorOver(roles.create)
  await within(supervisor.start(lifecycleRoleSpec("stuck"), signal()), LABEL)
  await within(supervisor.start(lifecycleRoleSpec("free"), signal()), LABEL)
  const failure = await failureOf(supervisor.drain())
  expect(failure.message).toBe("1 role process(es) failed to close: stuck")
  expect(roles.made.map((role) => role.closes())).toEqual([1, 1])
  expect(supervisor.process("free")).toBeUndefined()
})

test("a stale pid record for a gone process is removed without signalling anything", async () => {
  const root = await scratchRoot()
  const path = await writePidRecord(root, "stale", recordText(DEAD_PID, "1", SESSION_ID))
  await within(reapOrphanRoles(root), LABEL)
  expect(existsSync(path)).toBe(false)
})

test("a record whose pid now belongs to another process is removed without signalling it", async () => {
  const root = await scratchRoot()
  const path = await writePidRecord(root, "recycled", recordText(process.pid, "0", SESSION_ID))
  await within(reapOrphanRoles(root), LABEL)
  expect(existsSync(path)).toBe(false)
  expect(process.exitCode).toBeUndefined()
})

/**
 * Whether `pid` leads its own process group. `setsid` makes the child its group leader only after it
 * has exec'd, so a record written earlier would name a group that does not exist yet.
 */
function leadsOwnGroup(pid: number): boolean {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
  return Number(fields[2]) === pid
}

test(
  "a live role group whose record matches is killed and its record removed",
  async () => {
    const root = await scratchRoot()
    const child: Subprocess = Bun.spawn(["setsid", "sh", "-c", `sleep 30; : ${SESSION_ID}`], {
      stdout: "ignore",
      stderr: "ignore",
    })
    try {
      const { pid } = child
      const started = await pollUntil(
        () => existsSync(`/proc/${pid}/stat`) && leadsOwnGroup(pid),
        POLL,
      )
      expect(started).toBe(true)
      const identity = await within(processIdentity(pid), LABEL)
      expect(identity?.startTime).toBeDefined()
      const path = await writePidRecord(
        root,
        "live",
        recordText(pid, identity?.startTime ?? "", SESSION_ID),
      )
      await within(reapOrphanRoles(root), LABEL, REAP_TEST_TIMEOUT_MS)
      expect(existsSync(path)).toBe(false)
      await within(child.exited, LABEL, REAP_TEST_TIMEOUT_MS)
      expect(child.signalCode).toBe("SIGKILL")
    } finally {
      child.kill()
    }
  },
  REAP_TEST_TIMEOUT_MS,
)

test("a malformed pid record is logged and kept, and the other sessions' records are still reaped", async () => {
  const root = await scratchRoot()
  const path = await writePidRecord(root, "broken", '{"pid": "not a pid"}')
  const stale = await writePidRecord(root, "stale", recordText(DEAD_PID, "1", SESSION_ID))
  await within(reapOrphanRoles(root), LABEL)
  expect(readFileSync(path, "utf8")).toBe('{"pid": "not a pid"}')
  expect(existsSync(stale)).toBe(false)
  expect(readFileSync(diagnosticsPath(), "utf8")).toContain(
    `role state broken could not be reaped: ${asRefusal(`pid record ${path} is malformed`)}`,
  )
})

test("a drain cancels a restart still in its initialize handshake rather than waiting for its start timeout", async () => {
  const roles = fakeRoles((index) => {
    if (index === 0) {
      return {}
    }
    return { startGate: new Promise<void>(noop) }
  })
  const supervisor = supervisorOver(roles.create)
  await within(supervisor.start(lifecycleRoleSpec("hung-restart"), signal()), LABEL)
  roles.made[0]?.crash()
  await pollUntil(() => roles.made.length > 1, POLL)
  await within(supervisor.drain(), LABEL)
  expect(roles.made[1]?.closes()).toBeGreaterThanOrEqual(1)
  expect(supervisor.process("hung-restart")).toBeUndefined()
})
