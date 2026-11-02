import { afterEach, expect, test } from "bun:test"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { LOOPBACK_HOST } from "../src/claude/bridgeProtocol.ts"
import { SESSION_ID_FIELD } from "../src/claude/contract.ts"
import { createRoleProcessFactory } from "../src/claude/roleProcess.ts"
import { createRoleSupervisor } from "../src/claude/roleProcesses.ts"
import { ROLE_RECORD_FILE } from "../src/claude/roleProcessStart.ts"
import { roleFlags } from "../src/claude/roleSettings.ts"
import { bindClaudeRoleRuntime } from "../src/claude/sessionApi.ts"
import type { ClaudeRoleRuntime } from "../src/claude/sessionState.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { ROLE_EXECUTABLE } from "../src/roleHomeTrees.ts"
import {
  checkout,
  engine,
  environmentedRole,
  failureTextOf,
  MAIN_SESSION,
} from "./claudeSessionApiHarness.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("claude-session-refused-start-")
/** A session id other than the role's, planted in its state directory so the start is refused before any spawn. */
const OTHER_SESSION_ID = "11111111-2222-4333-8444-555555555555"

let unbind: (() => void) | undefined
afterEach(() => {
  unbind?.()
  unbind = undefined
})

test("an interrupt after a start refused before its spawn is a no-op, not a refused interrupt", async () => {
  const directory = await checkout(scratch)
  const stateRoot = join(await realpath(await scratch()), "state")
  // The real supervisor and process factory: the refused start never spawns a claude process.
  const runtime: ClaudeRoleRuntime = {
    roles: createRoleSupervisor({
      executable: ROLE_EXECUTABLE,
      graceMs: 0,
      createProcess: createRoleProcessFactory(roleFlags),
    }),
    bridge: {
      url: `http://${LOOPBACK_HOST}:1/mcp`,
      register: () => ({ token: "refused-start-token" }),
      unregister: () => undefined,
      close: () => Promise.resolve(),
    },
    stateRoot,
    protectedPaths: [stateRoot],
    invokeTool: () => Promise.reject(new Error("no tool is invoked in this test")),
    mainFacts: () => undefined,
    publish: () => undefined,
  }
  unbind = bindClaudeRoleRuntime(runtime)
  const api = engine(directory, MAIN_SESSION)
  const sessionId = await environmentedRole(api, directory)
  const stateDir = join(stateRoot, sessionId)
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, ROLE_RECORD_FILE), JSON.stringify({ sessionId: OTHER_SESSION_ID }))
  expect(
    await failureTextOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })),
  ).toBe(`refused: state directory belongs to role session ${OTHER_SESSION_ID}`)
  const interrupted = await api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false }).then(
    () => "resolved",
    (error: unknown) => errorMessage(error),
  )
  expect(interrupted).toBe("resolved")
})
