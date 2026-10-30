import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { RoleSupervisor } from "../src/claude/roleProcesses.ts"
import { PID_RECORD_FILE } from "../src/claude/roleProcessRegistry.ts"
import { removeSession } from "../src/claude/sessionRoles.ts"
import type { RoleSession, SessionContext } from "../src/claude/sessionState.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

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
    size: () => 0,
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
    confinement: { checkout: stateRoot, repository: stateRoot, gitDirectory: stateRoot },
    pin: { model: "haiku", effort: "low" },
    rules: [],
    environment: undefined,
    bridge: undefined,
    bridgeToken: undefined,
    stateDir,
    roles: supervisor,
    admissions: [],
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

test("a role whose close fails keeps its state directory, so its surviving pid record stays reapable", async () => {
  const root = await realpath(await scratch())
  const failure = new Error("role process 42 did not exit after SIGKILL")
  const { supervisor, forgotten } = supervisorWith(failure)
  const { context, stateDir } = await roleWithState(root, supervisor)
  await expect(within(removeSession(context, SESSION_ID), "removal")).rejects.toThrow(
    "did not exit after SIGKILL",
  )
  expect(existsSync(join(stateDir, PID_RECORD_FILE))).toBe(true)
  expect(forgotten).toEqual([SESSION_ID])
})
