import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { type ClaudeServerDeps, startClaudeServer } from "../src/claude/lifecycle.ts"
import { diagnosticsPath } from "../src/diagnostics.ts"
import { asRefusal } from "../src/errorMessage.ts"
import { pathPresent } from "../src/fsPath.ts"
import {
  coreHost,
  engineConfig,
  projectDirectory,
  serveUntilAborted,
  WAIT_LABEL,
} from "./claudeLifecycleFixtures.ts"
import { framedInput, signal } from "./claudeMcpHarness.ts"
import {
  DEAD_PID,
  eventQueue,
  failureOf,
  fakeBridge,
  fakeRoles,
  LABEL,
  lifecycleRoleSpec,
  recordText,
  supervisorOver,
  writePidRecord,
} from "./claudeRoleLifecycleFixtures.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("claude-role-resume-")

test("unload drains a running role after the sessions, before the bridge and the queue close", async () => {
  const events: string[] = []
  const roles = fakeRoles(() => ({}), events)
  const supervisor = supervisorOver(roles.create)
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory()), eventQueue(events), {
      createHost: coreHost(events),
      serve: serveUntilAborted(),
      createRoleBridge: () => fakeBridge(events),
      roles: supervisor,
    }),
    WAIT_LABEL,
  )
  await within(supervisor.start(lifecycleRoleSpec("running"), signal()), LABEL)
  const controller = new AbortController()
  const running = lifecycle.run(framedInput([]), () => undefined, controller.signal)
  controller.abort()
  await within(running, LABEL)
  expect(events).toEqual([
    "sessions.dispose:start",
    "sessions.dispose:end",
    "role.close",
    "bridge.close",
    "queue.close",
  ])
  expect(supervisor.process("running")).toBeUndefined()
})

test("startup reaps an orphan role before the host loads", async () => {
  const stateRoot = await scratch()
  const path = await writePidRecord(
    stateRoot,
    "orphan",
    recordText(DEAD_PID, "1", crypto.randomUUID()),
  )
  const events: string[] = []
  let recordAtLoad: boolean | undefined
  const createHost: ClaudeServerDeps["createHost"] = (config) => {
    recordAtLoad = existsSync(path)
    return coreHost(events)(config)
  }
  await within(
    startClaudeServer(engineConfig(projectDirectory()), eventQueue(events), {
      createHost,
      serve: serveUntilAborted(),
      roleStateRoot: stateRoot,
    }),
    WAIT_LABEL,
  )
  expect(recordAtLoad).toBe(false)
  expect(await pathPresent(join(stateRoot, "orphan"))).toBe(true)
  expect(await readdir(join(stateRoot, "orphan"))).toEqual([])
})

test("startup logs a malformed orphan record, keeps it, and still loads the host", async () => {
  const stateRoot = await scratch()
  const path = await writePidRecord(stateRoot, "broken", "[]")
  const events: string[] = []
  let recordAtLoad: string | undefined
  const createHost: ClaudeServerDeps["createHost"] = (config) => {
    recordAtLoad = readFileSync(path, "utf8")
    return coreHost(events)(config)
  }
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory()), eventQueue(events), {
      createHost,
      serve: serveUntilAborted(),
      roleStateRoot: stateRoot,
    }),
    WAIT_LABEL,
  )
  expect(recordAtLoad).toBe("[]")
  const controller = new AbortController()
  const running = lifecycle.run(framedInput([]), () => undefined, controller.signal)
  controller.abort()
  await within(running, LABEL)
  expect(readFileSync(diagnosticsPath(), "utf8")).toContain(
    `role state broken could not be reaped: ${asRefusal(`pid record ${path} is malformed`)}`,
  )
})

test("a failed role bridge start unloads the host and closes the queue", async () => {
  const events: string[] = []
  const failure = await failureOf(
    startClaudeServer(engineConfig(projectDirectory()), eventQueue(events), {
      createHost: coreHost(events),
      serve: serveUntilAborted(),
      createRoleBridge: () => {
        throw new Error("role port busy")
      },
    }),
  )
  expect(failure.message).toBe("role port busy")
  expect(events).toEqual(["sessions.dispose:start", "sessions.dispose:end", "queue.close"])
})
