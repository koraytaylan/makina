import { afterEach, expect, test } from "bun:test"
import { isRecoverableRoleSession } from "@makina/core/factoryRoleSessions.ts"
import { promptAndExtract } from "@makina/core/promptTurn.ts"
import { isRoleDeliveryFailure } from "@makina/core/selfRepair.ts"
import { PROVIDER_TRANSPORT_ERROR_TYPE } from "@makina/core/sessionFailure.ts"
import { SessionQuotaError } from "@makina/core/sessionQuotaError.ts"
import { SessionTransportError } from "@makina/core/sessionTransportError.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import { failureOf } from "./claudeRoleLifecycleFixtures.ts"
import {
  apiFailure,
  assistant,
  boundSession,
  environmentedRole,
  promptedRole,
  TURN_TOKENS,
  turn,
  unbindHarnessRuntime,
} from "./claudeSessionApiHarness.ts"
import { API_FAILURE_TEXT } from "./fixtures/claudeStubRecords.ts"
import { PROVIDER_FAILURE_CASES } from "./parityFixtures.ts"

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

/** The idle record of a turn that ended with `events` then the `outcome` carrying the API failure's text. */
async function idleAfter(
  events: readonly ReturnType<typeof apiFailure>[],
  outcome: "failed" | "interrupted",
): Promise<unknown> {
  const { h, directory, api } = await boundSession(scratch)
  const { sessionId, admissionId } = await promptedRole(api, directory)
  const [fake] = h.processes
  for (const event of events) {
    fake?.emit(event)
  }
  fake?.emit({ ...turn(admissionId, outcome), error: API_FAILURE_TEXT })
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  return (await api.context({ [SESSION_ID_FIELD]: sessionId })).at(-1)
}

test("a turn that failed on a lost provider connection reports the host's transport error type with its diagnostic", async () => {
  expect(await idleAfter([apiFailure()], "failed")).toMatchObject({
    type: "idle",
    outcome: "failed",
    error: { type: PROVIDER_TRANSPORT_ERROR_TYPE, message: API_FAILURE_TEXT },
  })
})

test("a turn the engine interrupted stays interrupted after a lost provider connection", async () => {
  expect(await idleAfter([apiFailure()], "interrupted")).toMatchObject({
    outcome: "interrupted",
    error: API_FAILURE_TEXT,
  })
})

test("a reply written after a lost provider connection clears its class, so a later failure is an ordinary one", async () => {
  expect(await idleAfter([apiFailure(), assistant("m_after", "more")], "failed")).toMatchObject({
    outcome: "failed",
    error: API_FAILURE_TEXT,
  })
})

const POLL_BUDGET = { attempts: 200, intervalMs: 5 }

/** No retry of an uncertain delivery, so a resubmission would show as a second send. */
const OPTIONS = { retries: 0, backoffMs: 1 }

/** Runs one turn through the core, ends it with the API failure record `fields` name, and returns how it failed. */
async function coreFailureOf(fields: Readonly<Record<string, unknown>>) {
  const { h, directory, api } = await boundSession(scratch)
  const sessionId = await environmentedRole(api, directory)
  const failing = failureOf(promptAndExtract(api, sessionId, "do the task", OPTIONS))
  const sent = await pollUntil(() => (h.processes[0]?.sent.length ?? 0) > 0, POLL_BUDGET)
  const [fake] = h.processes
  const [admission] = fake?.sent ?? []
  if (!sent || admission === undefined) {
    throw new Error("the role turn was never sent")
  }
  fake?.emit(apiFailure(fields))
  fake?.emit({ ...turn(admission.admissionId, "failed"), error: API_FAILURE_TEXT })
  return { failure: await failing, sends: fake?.sent.length }
}

test("the core restarts a lost provider connection's stage in a fresh session and never resubmits its turn", async () => {
  const { failure, sends } = await coreFailureOf({})
  expect(failure).toBeInstanceOf(SessionTransportError)
  expect(failure.message).toBe(`${PROVIDER_TRANSPORT_ERROR_TYPE}: ${API_FAILURE_TEXT}`)
  expect(isRecoverableRoleSession(failure)).toBe(true)
  expect(sends).toBe(1)
})

test.each(PROVIDER_FAILURE_CASES)(
  "a role process passes HTTP %i to the core's recovery and repair budgets without resubmitting",
  async (status, expected, spent) => {
    const { failure, sends } = await coreFailureOf({ apiError: undefined, apiErrorStatus: status })
    expect(failure.constructor).toBe(expected)
    expect(failure.message).toBe(`session.failed (HTTP ${status}): ${API_FAILURE_TEXT}`)
    expect(isRecoverableRoleSession(failure)).toBe(expected === SessionQuotaError)
    expect(isRoleDeliveryFailure(failure)).toBe(spent === 0)
    expect(sends).toBe(1)
  },
)
