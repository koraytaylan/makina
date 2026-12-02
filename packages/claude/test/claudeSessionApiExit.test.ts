import { afterEach, expect, test } from "bun:test"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { settled, within } from "@makina/core/test/timing.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import {
  boundSession,
  failureTextOf,
  promptedRole,
  turn,
  unbindHarnessRuntime,
} from "./claudeSessionApiHarness.ts"

const scratch = scratchDirectories("claude-session-api-exit-")
/** How long a prompt behind a pending restart is observed before the test releases the restart. */
const RESTART_SETTLE_MS = 50
/** Bound on a clear that lands in a signalled exit: well under the stop grace it must not wait out. */
const CLEAR_WINDOW_MS = 2000
afterEach(unbindHarnessRuntime)

test("a prompt in the window between a process's exit and its recorded finish waits for the restart", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  h.processes[0]?.emit(turn(admissionId))
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  h.processes[0]?.signalExit(0)
  const prompt = api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "second", id: "msg_2" })
  // A signalled exit is leaving, not live: the prompt waits rather than being refused as not running.
  expect(await settled(prompt, RESTART_SETTLE_MS)).toBe(false)
  h.processes[0]?.finishExit()
  await within(prompt, "the prompt behind the restart")
  expect(h.processes[1]?.sent.map((sent) => sent.admissionId)).toEqual(["msg_2"])
})

test("a prompt in the window after a signalled exit, while its turn is unsettled, waits for the restart rather than refusing as still running", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId } = await promptedRole(api, directory)
  h.processes[0]?.signalExit(0)
  const prompt = api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "second", id: "msg_2" })
  expect(await settled(prompt, RESTART_SETTLE_MS)).toBe(false)
  h.processes[0]?.finishExit()
  await within(prompt, "the prompt behind the restart")
  expect(h.processes[1]?.sent.map((sent) => sent.admissionId)).toEqual(["msg_2"])
  // The unsettled turn settles as lost on its own process, never as running.
  expect(
    h.processes[0]?.events().some((event) => event.kind === "turn" && event.lostToExit === true),
  ).toBe(true)
})

test("clearing the environment in the window after a signalled exit closes the process without waiting out the stop grace", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId } = await promptedRole(api, directory)
  h.processes[0]?.signalExit(0)
  await within(
    api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId }) ??
      Promise.reject(new Error("no clear")),
    "the clear in the exit window",
    CLEAR_WINDOW_MS,
  )
  expect(h.processes[0]?.closes).toBe(1)
  expect(
    await failureTextOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "after", id: "msg_3" })),
  ).toBe("refused: a role session has no environment; set it before prompting the role")
})
