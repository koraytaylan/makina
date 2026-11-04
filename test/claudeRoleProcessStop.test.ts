import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readFile, realpath } from "node:fs/promises"
import { join } from "node:path"
import { createRoleProcessFactory } from "../src/claude/roleProcess.ts"
import { ROLE_RECORD_FILE } from "../src/claude/roleProcessStateFiles.ts"
import { SESSION_ID } from "./claudeRoleHarness.ts"
import {
  CLOSE_GRACE_MS,
  closeStartedRoles,
  NO_SIGNAL,
  startRole,
  startStub,
} from "./claudeRoleProcessHarness.ts"
import { TMP_VARIABLE } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { stubFlags, stubSpec, writeClaudeLauncher } from "./fixtures/claudeStub.ts"
import { STUB_RECORD } from "./fixtures/claudeStubNames.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("claude-role-stop-")
afterEach(closeStartedRoles)

test("a turn sent after the role's stdin closed is refused and leaves the first-turn record unsent", async () => {
  const { role, spec } = await startStub(scratch)
  // The close is not awaited: the process is still running while its stdin is already ended.
  const closing = role.close(CLOSE_GRACE_MS)
  await expect(role.send("admission-1", "too late", NO_SIGNAL)).rejects.toThrow(
    "role stdin is closed",
  )
  await within(closing, "close")
  const record = JSON.parse(await readFile(join(spec.stateDir, ROLE_RECORD_FILE), "utf8"))
  expect(record).toEqual({ sessionId: spec.sessionId })
})

test("a stop that lands while a start writes its state files spawns no claude process", async () => {
  const root = await realpath(await scratch())
  const executable = await writeClaudeLauncher(root)
  const recordPath = join(root, "launch-record.json")
  const spec = stubSpec(root, SESSION_ID, {
    env: { [TMP_VARIABLE]: join(root, "tmp"), [STUB_RECORD]: recordPath },
  })
  const role = createRoleProcessFactory(() => stubFlags())(executable)
  // The first read is the entry check; the stop lands after it, during the state-file writes.
  let reads = 0
  const stopAfterEntry = {
    get aborted(): boolean {
      reads += 1
      return reads > 1
    },
    reason: new Error("stopped"),
  } as unknown as AbortSignal
  await expect(within(startRole(role, spec, stopAfterEntry), "start")).rejects.toThrow(
    "role start was aborted before any process was spawned",
  )
  expect(reads).toBe(2)
  expect(existsSync(recordPath)).toBe(false)
})
