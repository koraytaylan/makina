import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import process from "node:process"
import { diagnosticsPath } from "@makina/core/diagnostics.ts"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { noop } from "@makina/core/noop.ts"
import { MAX_CONCURRENT_ROLE_PROCESSES } from "@makina/core/roleRuntimeSetting.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { setsidWords } from "@makina/core/test/newSession.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { reapOrphanRoles } from "../src/lifecycleRoles.ts"
import { processIdentity } from "../src/roleProcessIdentity.ts"
import { MAX_ROLE_RESTARTS } from "../src/roleProcessSupervise.ts"
import { signal } from "./claudeMcpHarness.ts"
import { processGroupOf } from "./claudeProcessFixture.ts"
import {
  CAP_REFUSAL,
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

const scratchRoot = scratchDirectories("claude-role-lifecycle-")

/** A session id a pid record names; a live process must carry it in its command line to be reaped. */
const SESSION_ID = crypto.randomUUID()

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
  expect(refusal.message).toBe("refused: a role is already running")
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

/** What the role's shell says once it has started its child. */
const GROUP_STARTED = "started"

test(
  "a live role group whose record matches is killed and its record removed",
  async () => {
    const root = await scratchRoot()
    // The shell then reads a line that never comes, so only a signal ends it. A group's members are signalled
    // one after another, and a shell that waited for its child would end by itself where the child ended first.
    const child = Bun.spawn(
      [...setsidWords(), "sh", "-c", `sleep 30 & echo ${GROUP_STARTED}; read _; : ${SESSION_ID}`],
      { stdin: "pipe", stdout: "pipe", stderr: "ignore" },
    )
    try {
      const { pid } = child
      // The shell speaks once it leads its group, runs under the command line that names the session and
      // has started its child. A record written earlier names a process that still replaces its program,
      // whose command line cannot be read, and a signal sent then can miss the child being started.
      const said = await within(child.stdout.getReader().read(), LABEL)
      expect(new TextDecoder().decode(said.value)).toBe(`${GROUP_STARTED}\n`)
      expect(await processGroupOf(pid)).toBe(pid)
      const identity = await within(processIdentity(pid), LABEL)
      expect(identity?.startTime).toBeDefined()
      const path = await writePidRecord(
        root,
        "live",
        recordText(pid, identity?.startTime ?? "", SESSION_ID),
      )
      await within(reapOrphanRoles(root), LABEL, REAP_TEST_TIMEOUT_MS)
      expect(existsSync(path)).toBe(false)
      await within(child.exited, LABEL)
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
