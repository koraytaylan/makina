import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readFile, realpath } from "node:fs/promises"
import { join } from "node:path"
import { ROLE_RECORD_FILE } from "@makina/claude-guard/hooks/guardSupport.ts"
import { TMP_VARIABLE } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { createRoleProcessFactory } from "../src/roleProcess.ts"
import { SESSION_ID } from "./claudeRoleHarness.ts"
import {
  CLOSE_GRACE_MS,
  closeStartedRoles,
  NO_SIGNAL,
  startRole,
  startStub,
} from "./claudeRoleProcessHarness.ts"
import { stubFlags, stubSpec, writeClaudeLauncher } from "./fixtures/claudeStub.ts"
import { STUB_RECORD } from "./fixtures/claudeStubNames.ts"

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
  // The first read is the entry check; the stop lands after it, during the state-file writes. The link walk checks
  // the signal through throwIfAborted, which this signal leaves unstopped, so the walk passes and the stop is met
  // only after the writes.
  let reads = 0
  const stopAfterEntry = {
    get aborted(): boolean {
      reads += 1
      return reads > 1
    },
    reason: new Error("stopped"),
    throwIfAborted: (): void => undefined,
  } as unknown as AbortSignal
  await expect(within(startRole(role, spec, stopAfterEntry), "start")).rejects.toThrow(
    "role start was aborted before any process was spawned",
  )
  expect(reads).toBe(2)
  expect(existsSync(recordPath)).toBe(false)
})

test("a stop that lands during a start's link walk ends the walk with the stop, so no state file is written", async () => {
  const root = await realpath(await scratch())
  const executable = await writeClaudeLauncher(root)
  const recordPath = join(root, "launch-record.json")
  const spec = stubSpec(root, SESSION_ID, {
    env: { [TMP_VARIABLE]: join(root, "tmp"), [STUB_RECORD]: recordPath },
  })
  const role = createRoleProcessFactory(() => stubFlags())(executable)
  // Only the walk calls throwIfAborted, so the stop is met there, before any state-file write: a start that passed
  // the walk any other signal would reach the post-write check and refuse with its own text instead.
  const reason = new Error("stopped in the walk")
  // Like a real signal, it reads aborted once its throw has fired; before that the entry check sees no stop.
  let stopped = false
  const stopInWalk = {
    get aborted(): boolean {
      return stopped
    },
    reason,
    throwIfAborted: (): void => {
      stopped = true
      throw reason
    },
  } as unknown as AbortSignal
  // The walk's own reason, never a refusal of an unchecked tree that merely quotes it.
  expect(
    await within(
      startRole(role, spec, stopInWalk).catch((error: unknown) => error),
      "start",
    ),
  ).toBe(reason)
  expect(existsSync(recordPath)).toBe(false)
  expect(existsSync(spec.stateDir)).toBe(false)
})
