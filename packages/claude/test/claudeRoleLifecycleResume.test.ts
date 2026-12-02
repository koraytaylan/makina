import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { readdir, symlink } from "node:fs/promises"
import { join } from "node:path"
import { diagnosticsPath } from "@makina/core/diagnostics.ts"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { makinaStateHome } from "@makina/core/stateHome.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { type ClaudeServerDeps, startClaudeServer } from "../src/lifecycle.ts"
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

/** Makes `root/name` a two-link symbolic loop, so any path beneath it cannot resolve; returns its path. */
async function symlinkLoop(root: string, name: string): Promise<string> {
  const a = join(root, name)
  const b = join(root, `${name}-loop`)
  await symlink(b, a)
  await symlink(a, b)
  return a
}

test("an unresolvable credential path refuses the start, releasing the host, bridge and queue", async () => {
  const root = await scratch()
  const credentialPath = join(await symlinkLoop(root, "loop"), "credential")
  const events: string[] = []
  const roles = fakeRoles(() => ({}), events)
  const failure = await failureOf(
    startClaudeServer(engineConfig(projectDirectory()), eventQueue(events), {
      createHost: coreHost(events),
      serve: serveUntilAborted(),
      createRoleBridge: () => fakeBridge(events),
      roles: supervisorOver(roles.create),
      roleStateRoot: join(root, "roles"),
      credentialPath,
    }),
  )
  expect(failure.message).toBe(
    asRefusal(`protected path ${credentialPath} could not be resolved: ELOOP`),
  )
  expect(events).toEqual([
    "sessions.dispose:start",
    "sessions.dispose:end",
    "bridge.close",
    "queue.close",
  ])
  expect(roles.made).toEqual([])
})

test("an unresolvable state home refuses the start, releasing the host, bridge and queue", async () => {
  const events: string[] = []
  const roles = fakeRoles(() => ({}), events)
  const { failure, statePath } = await withStateHome(
    "claude-role-state-loop-",
    async (stateHome) => {
      // The state home's `makina` directory is a symbolic loop, so every host record beneath it cannot resolve.
      await symlinkLoop(stateHome, "makina")
      const refused = await failureOf(
        startClaudeServer(engineConfig(projectDirectory()), eventQueue(events), {
          createHost: coreHost(events),
          serve: serveUntilAborted(),
          createRoleBridge: () => fakeBridge(events),
          roles: supervisorOver(roles.create),
          roleStateRoot: join(stateHome, "roles"),
        }),
      )
      return { failure: refused, statePath: makinaStateHome() }
    },
  )
  expect(failure.message).toBe(
    asRefusal(`protected path ${statePath} could not be resolved: ELOOP`),
  )
  expect(events).toEqual([
    "sessions.dispose:start",
    "sessions.dispose:end",
    "bridge.close",
    "queue.close",
  ])
  expect(roles.made).toEqual([])
})
