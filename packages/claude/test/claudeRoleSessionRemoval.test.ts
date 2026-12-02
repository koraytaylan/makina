import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ROLE_EXECUTABLE } from "@makina/core/roleHomeTrees.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { createRoleSupervisor, type RoleSupervisor } from "../src/roleProcesses.ts"
import { PID_RECORD_FILE } from "../src/roleProcessRegistry.ts"
import { removeSession } from "../src/sessionRoles.ts"
import { PROCESS_DRIVER } from "../src/sessionRuntime.ts"
import type { RoleSession, SessionContext } from "../src/sessionState.ts"
import { FakeRoleProcess } from "./claudeFakeRoleProcess.ts"
import { signal } from "./claudeMcpHarness.ts"
import { lifecycleRoleSpec } from "./claudeRoleLifecycleFixtures.ts"

const scratch = scratchDirectories("claude-role-removal-")

const SESSION_ID = "11111111-2222-4333-8444-555555555555"

/** A supervisor whose only live member is closed by `end`, which fails with `closeError` when given. */
function supervisorWith(closeError: Error | undefined): {
  readonly supervisor: RoleSupervisor
  readonly forgotten: string[]
} {
  const forgotten: string[] = []
  const supervisor: RoleSupervisor = {
    start: () => Promise.resolve(),
    process: () => undefined,
    startSettled: () => Promise.resolve(),
    startedProcess: () => undefined,
    handles: () => [],
    end: () => {
      if (closeError === undefined) {
        return Promise.resolve()
      }
      return Promise.reject(closeError)
    },
    forget: (sessionId) => {
      forgotten.push(sessionId)
    },
    drain: () => Promise.resolve(),
  }
  return { supervisor, forgotten }
}

/** A role holding a state directory with its pid record, as a started role does. */
async function roleWithState(
  stateRoot: string,
  supervisor: RoleSupervisor,
): Promise<{
  readonly context: SessionContext
  readonly stateDir: string
}> {
  const stateDir = join(stateRoot, SESSION_ID)
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, PID_RECORD_FILE), "{}")
  const role: RoleSession = {
    sessionId: SESSION_ID,
    title: "removal",
    checkout: stateRoot,
    confinement: {
      checkout: stateRoot,
      repository: stateRoot,
      gitDirectory: stateRoot,
      commonDirectory: stateRoot,
    },
    pin: { model: "haiku", effort: "low" },
    rules: [],
    task: undefined,
    driver: PROCESS_DRIVER,
    agent: undefined,
    environment: undefined,
    bridge: undefined,
    bridgeToken: undefined,
    stateDir,
    roles: supervisor,
    admissions: [],
    pending: undefined,
  }
  const context = { roles: new Map([[SESSION_ID, role]]) } as unknown as SessionContext
  return { context, stateDir }
}

test("removing a role whose close succeeds deletes its state directory and forgets it", async () => {
  const root = await realpath(await scratch())
  const { supervisor, forgotten } = supervisorWith(undefined)
  const { context, stateDir } = await roleWithState(root, supervisor)
  await within(removeSession(context, SESSION_ID), "removal")
  expect(existsSync(stateDir)).toBe(false)
  expect(forgotten).toEqual([SESSION_ID])
  expect(context.roles.has(SESSION_ID)).toBe(false)
})

test("a role whose close fails keeps its state directory and launch records, so its surviving process stays reachable", async () => {
  const root = await realpath(await scratch())
  const failure = new Error("role process 42 did not exit after SIGKILL")
  const { supervisor, forgotten } = supervisorWith(failure)
  const { context, stateDir } = await roleWithState(root, supervisor)
  await expect(within(removeSession(context, SESSION_ID), "removal")).rejects.toThrow(
    "did not exit after SIGKILL",
  )
  expect(existsSync(join(stateDir, PID_RECORD_FILE))).toBe(true)
  expect(forgotten).toEqual([])
})

test("a removal after a failed drain keeps the surviving process tracked, so a later drain closes it", async () => {
  const root = await realpath(await scratch())
  const fake = new FakeRoleProcess()
  fake.failClose = new Error("role process group could not be signalled")
  const supervisor = createRoleSupervisor({
    createProcess: () => fake,
    executable: ROLE_EXECUTABLE,
    graceMs: 0,
  })
  const { context, stateDir } = await roleWithState(root, supervisor)
  await within(supervisor.start({ ...lifecycleRoleSpec(SESSION_ID), stateDir }, signal()), "start")
  await expect(within(supervisor.drain(), "drain")).rejects.toThrow("failed to close")
  await expect(within(removeSession(context, SESSION_ID), "removal")).rejects.toThrow(
    "could not be signalled",
  )
  // A role whose close failed hands back no process; its start is refused until a close settles.
  expect(supervisor.process(SESSION_ID)).toBeUndefined()
  expect(supervisor.handles(SESSION_ID)).toEqual([fake])
  fake.failClose = undefined
  await within(supervisor.drain(), "second drain")
  expect(supervisor.process(SESSION_ID)).toBeUndefined()
})

test("a removal whose close fails keeps the role mapped, so a retried removal closes it before forgetting it", async () => {
  const root = await realpath(await scratch())
  const failure = new Error("role process 42 did not exit after SIGKILL")
  const forgotten: string[] = []
  let closes = 0
  const supervisor: RoleSupervisor = {
    ...supervisorWith(undefined).supervisor,
    end: () => {
      closes += 1
      if (closes === 1) {
        return Promise.reject(failure)
      }
      return Promise.resolve()
    },
    forget: (sessionId) => {
      forgotten.push(sessionId)
    },
  }
  const { context, stateDir } = await roleWithState(root, supervisor)
  await expect(within(removeSession(context, SESSION_ID), "removal")).rejects.toThrow(
    "did not exit after SIGKILL",
  )
  expect(context.roles.has(SESSION_ID)).toBe(true)
  expect(forgotten).toEqual([])
  await within(removeSession(context, SESSION_ID), "retried removal")
  expect(closes).toBe(2)
  expect(context.roles.has(SESSION_ID)).toBe(false)
  expect(existsSync(stateDir)).toBe(false)
  expect(forgotten).toEqual([SESSION_ID])
})
