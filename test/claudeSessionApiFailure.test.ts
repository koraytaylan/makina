import { afterEach, expect, test } from "bun:test"
import { SESSION_ID_FIELD } from "../src/claude/contract.ts"
import {
  assistant,
  boundSession,
  promptedRole,
  TURN_TOKENS,
  turn,
  unbindHarnessRuntime,
} from "./claudeSessionApiHarness.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("claude-session-api-failure-")
afterEach(unbindHarnessRuntime)

test("an API failure reply reaches the transcript as an errored message, not a completed reply", async () => {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  const [fake] = h.processes
  fake?.emit({
    ...assistant("m_err", "There's an issue with the selected model.", "stop_sequence"),
    error: "model_not_found",
  })
  fake?.emit({ ...turn(admissionId, "failed"), error: "model_not_found" })
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  expect(await api.context({ [SESSION_ID_FIELD]: sessionId })).toEqual([
    { type: "user", id: admissionId, text: "do the task" },
    {
      type: "assistant",
      id: "m_err",
      text: "There's an issue with the selected model.",
      model: "claude-sonnet-5",
      finish: "error",
      error: "model_not_found",
      tokens: TURN_TOKENS,
    },
    { type: "idle", id: admissionId, outcome: "failed", error: "model_not_found" },
  ])
})
