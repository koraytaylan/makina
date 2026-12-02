import { afterEach, expect, test } from "bun:test"
import { readFile, realpath } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { errorCode, errorMessage } from "@makina/core/errorMessage.ts"
import { HOME_KEY } from "@makina/core/externalKeys.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { setsidCommand } from "@makina/core/test/newSession.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import { createRoleProcessFactory } from "../src/roleProcess.ts"
import {
  boundSession,
  createRole,
  failureTextOf,
  unbindHarnessRuntime,
} from "./claudeSessionApiHarness.ts"
import { stubFlags, writeClaudeLauncher } from "./fixtures/claudeStub.ts"
import { STUB_MODE } from "./fixtures/claudeStubNames.ts"

const scratch = scratchDirectories("claude-session-api-exit-window-")
/** How long the descendant the stub leaves behind holds its stdout open: the exit stays signalled for the stream drain. */
const HOLDER_SECONDS = 15
/** The file the launcher appends its descendant's pid to, reaped after the test. */
const HOLDERS_FILE = "holders.pids"
/** Polls for the signalled exit: the window lasts the stream drain, far longer than one poll. */
const WINDOW_POLLS = { attempts: 300, intervalMs: 10 }
/** Bound on each call the window must answer, well under the stream drain the window lasts. */
const WINDOW_CALL_MS = 5000
/** Bound on a prompt that waits for the restart of the exited process and then reaches the new one. */
const RESTART_CALL_MS = 20_000
/** Bound on a whole test: the window, the calls and the reaping of the descendant. */
const WINDOW_TEST_MS = 30_000
/** Processes a prompt in the window leaves: the exited one and its restart. */
const PROCESSES_AFTER_RESTART = 2
const IGNORE_ERRNO = "ESRCH"

afterEach(unbindHarnessRuntime)

/**
 * A launcher whose stub leaves a descendant in a session of its own holding its stdout, so its exit is signalled and its
 * recorded finish waits out the stream drain. The descendant's pid is appended to the holders file.
 */
async function holdingRoles(root: string) {
  const holders = join(root, HOLDERS_FILE)
  const executable = await writeClaudeLauncher(
    root,
    `(${setsidCommand()} /usr/bin/sleep ${HOLDER_SECONDS} & echo $! >> '${holders}')\n`,
  )
  const createProcess = createRoleProcessFactory(() => stubFlags())
  return { holders, real: { executable, createProcess } }
}

/** Kills every descendant a launcher recorded; one already gone is fine. */
async function reapHolders(holders: string): Promise<void> {
  const text = await readFile(holders, "utf8").catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") {
      return ""
    }
    throw error
  })
  for (const line of text.split("\n").filter((pid) => pid.trim() !== "")) {
    try {
      process.kill(Number(line), "SIGKILL")
    } catch (error) {
      if (errorCode(error) !== IGNORE_ERRNO) {
        throw error
      }
    }
  }
}

/** A role whose stub exits on its first turn; its prompt is admitted as `msg_1`. */
async function promptedExitingRole(
  api: Parameters<typeof createRole>[0],
  directory: string,
  home: string,
): Promise<string> {
  const sessionId = await createRole(api, directory)
  // The role's home is the fixture's own: the host's home would make its toolchains writable trees whose entries
  // exceed the start check's bound on this host.
  await api.environment?.({
    [SESSION_ID_FIELD]: sessionId,
    variables: { [STUB_MODE]: "exit-on-turn", [HOME_KEY]: home },
    checkout: directory,
  })
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "task", id: "msg_1" })
  return sessionId
}

test(
  "an interrupt in the window after a process's signalled exit returns, and its turn settles as lost",
  async () => {
    const root = await realpath(await scratch())
    const { holders, real } = await holdingRoles(root)
    try {
      const { h, directory, api } = await boundSession(scratch, real)
      const sessionId = await promptedExitingRole(api, directory, join(root, "home"))
      const handle = h.runtime.roles.process(sessionId)
      expect(await pollUntil(() => handle?.exiting() === true, WINDOW_POLLS)).toBe(true)
      // The exit is signalled and unrecorded, so there is no turn to interrupt: the interrupt returns.
      await within(
        api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false }) ??
          Promise.reject(new Error("no interrupt")),
        "the interrupt in the exit window",
        WINDOW_CALL_MS,
      )
      const lost = failureTextOf(
        within(api.wait({ [SESSION_ID_FIELD]: sessionId }), "the lost turn", WINDOW_CALL_MS),
      )
      expect(await lost).toContain("exited before its turn finished")
    } finally {
      await reapHolders(holders)
    }
  },
  WINDOW_TEST_MS,
)

test(
  "a prompt in the window after a process's signalled exit waits for the restart instead of refusing as still running",
  async () => {
    const root = await realpath(await scratch())
    const { holders, real } = await holdingRoles(root)
    try {
      const { h, directory, api } = await boundSession(scratch, real)
      const sessionId = await promptedExitingRole(api, directory, join(root, "home"))
      const handle = h.runtime.roles.process(sessionId)
      expect(await pollUntil(() => handle?.exiting() === true, WINDOW_POLLS)).toBe(true)
      const prompt = api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "second", id: "msg_2" })
      const outcome = await within(
        prompt.then(
          () => "accepted",
          (error: unknown) => errorMessage(error),
        ),
        "the prompt in the exit window",
        RESTART_CALL_MS,
      )
      expect(outcome).not.toContain("still running a turn")
      expect(h.runtime.roles.handles(sessionId)).toHaveLength(PROCESSES_AFTER_RESTART)
    } finally {
      await reapHolders(holders)
    }
  },
  WINDOW_TEST_MS,
)
