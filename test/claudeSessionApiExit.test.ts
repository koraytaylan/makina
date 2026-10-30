import { afterEach, expect, test } from "bun:test"
import { SESSION_ID_FIELD } from "../src/claude/contract.ts"
import {
  boundSession,
  promptedRole,
  turn,
  unbindHarnessRuntime,
} from "./claudeSessionApiHarness.ts"
import { scratchDirectories } from "./execution.ts"
import { settled, within } from "./timing.ts"

const scratch = scratchDirectories("claude-session-api-exit-")
/** How long a prompt behind a pending restart is observed before the test releases the restart. */
const RESTART_SETTLE_MS = 50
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
