/** What a repair that role turns ended costs the automatic repairs of a failed run. */
import { afterEach, expect, test } from "bun:test"
import { MAX_ROLE_SESSION_RECOVERIES } from "@makina/core/factoryRoleSessions.ts"
import { noop } from "@makina/core/noop.ts"
import type { RepairAgents } from "@makina/core/repairAgent.ts"
import {
  freshBudget,
  isRoleDeliveryFailure,
  MAX_JUDGED_SELF_REPAIRS,
  repairUntilResumed,
  type SelfRepairBudget,
} from "@makina/core/selfRepair.ts"
import { failedTurnError } from "@makina/core/sessionFailure.ts"
import { SessionQuotaError } from "@makina/core/sessionQuotaError.ts"
import { SessionTransportError } from "@makina/core/sessionTransportError.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { rejectionOf } from "@makina/core/test/httpServer.ts"
import { required } from "@makina/core/test/required.ts"
import { CONTENT_FILTER_FINISH } from "@makina/core/turnTranscript.ts"
import {
  closeRepairFixtures,
  FAST_RETRIES,
  fixture,
  hostDrivenRepairs,
  REJECT,
} from "./repairCommandFixture.ts"
import { ACCEPT_REPAIR } from "./repairSessionHarness.ts"

afterEach(closeRepairFixtures)

const CONVERSATION = "invoking-session"
const PLAN = "0004-target"
const TWO_PASSES = 2

/** The provider finish reason of a reply cut at its output token limit. */
const LENGTH_FINISH = "length"

/** A provider's overload as the host reports a failed turn: a loss that a wait can end. */
const OVERLOADED = { type: "provider.overloaded", status: 529, message: "Overloaded" }

/** The role turns one repair loses before its session-recovery budget ends it. */
const TURNS_OF_A_LOST_REPAIR = MAX_ROLE_SESSION_RECOVERIES + 1

/** The automatic repair loop of the fixture's plan over real repair agents, with no wait between repairs. */
function automaticRepairs(
  h: Awaited<ReturnType<typeof fixture>>,
  repairs: RepairAgents,
  budget: SelfRepairBudget,
  signal = new AbortController().signal,
) {
  return repairUntilResumed({
    planPath: `docs/plans/${PLAN}`,
    cause: "a task did not complete",
    repair: (instructions, cancellation) =>
      repairs.repairAutomatically(h.root, CONVERSATION, instructions, {
        signal: cancellation,
        scope: [PLAN],
      }),
    resume: () => Promise.resolve({ outcome: Promise.resolve("completed") }),
    notice: () => Promise.resolve(),
    log: noop,
    signal,
    delay: () => Promise.resolve(),
    budget,
  })
}

/** Make the provider end every role reply of the fixture with the finish reason `finish`. */
function endRepliesWith(h: Awaited<ReturnType<typeof fixture>>, finish: string): void {
  const transcript = required(h.contextMessages.getMockImplementation(), "the transcript reader")
  h.contextMessages.mockImplementation(async (input) =>
    (await transcript(input)).map((message) => {
      if ((message as { type?: unknown }).type !== "assistant") {
        return message
      }
      return { ...(message as object), finish }
    }),
  )
}

test("repairs lost to a provider outage spend no automatic repair, so the outage is waited out", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  let outageTurns = (MAX_JUDGED_SELF_REPAIRS + 1) * TURNS_OF_A_LOST_REPAIR
  h.setWorker((role) => {
    if (outageTurns > 0) {
      outageTurns -= 1
      return Promise.reject(new SessionTransportError("provider.transport: connection reset"))
    }
    if (role === "reviewer") {
      return Promise.resolve(ACCEPT_REPAIR)
    }
    return Promise.resolve(completeReport("Verified repair committed."))
  })
  const budget = freshBudget()
  expect(await automaticRepairs(h, hostDrivenRepairs(h), budget)).toHaveProperty("outcome")
  // Only the repair that closed was judged.
  expect(budget.judged).toBe(1)
})

test("a repair the provider refuses for want of credit spends an automatic repair and ends the loop as a permanent rejection", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker(() =>
    Promise.reject(new SessionQuotaError("provider.quota (HTTP 402): credit balance is too low")),
  )
  const budget = { judged: MAX_JUDGED_SELF_REPAIRS - 1, remaining: 1 }
  expect(await automaticRepairs(h, hostDrivenRepairs(h), budget)).toEqual({
    exhausted: expect.any(String),
    lastBlocker: expect.stringContaining("credit balance is too low"),
    rejected: true,
  })
  expect(h.sessions.size).toBe(TURNS_OF_A_LOST_REPAIR)
})

test.each([
  ["truncated", LENGTH_FINISH],
  ["filtered", CONTENT_FILTER_FINISH],
])(
  "repairs whose every role turn ends %s spend the automatic repairs and end exhausted after three",
  async (_name, finish) => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    endRepliesWith(h, finish)
    // One role turn is one repair here; a loop that outruns its budget is stopped.
    const runaway = new AbortController()
    h.setWorker(() => {
      if (h.sessions.size > MAX_JUDGED_SELF_REPAIRS) {
        runaway.abort()
      }
      return Promise.resolve(completeReport("Claimed repair complete"))
    })
    const budget = freshBudget()
    expect(await automaticRepairs(h, hostDrivenRepairs(h), budget, runaway.signal)).toEqual({
      exhausted: expect.any(String),
      lastBlocker: expect.stringContaining(`finish=${finish}`),
    })
    expect(budget.judged).toBe(MAX_JUDGED_SELF_REPAIRS)
    expect(h.sessions.size).toBe(MAX_JUDGED_SELF_REPAIRS)
  },
)

test.each([
  [
    "whose last pass lost its turn after a review rejection is lost to that delivery failure",
    1,
    true,
  ],
  ["that lost a pass to a failed turn and ended on the review's rejection is judged", 0, false],
])("a repair %s", async (_name, lostPass, lost) => {
  const h = await fixture()
  await h.configure(
    `[caps]\nagent_retries = 1\nagent_retry_backoff_ms = 1\nintegration_review_iterations = ${TWO_PASSES}\n`,
  )
  let pass = -1
  h.setWorker((role) => {
    if (role === "reviewer") {
      return Promise.resolve(REJECT)
    }
    pass += 1
    if (pass === lostPass) {
      return Promise.reject(failedTurnError(OVERLOADED))
    }
    return Promise.resolve(completeReport("Claimed repair complete"))
  })
  const rejection = await rejectionOf(
    hostDrivenRepairs(h).repairAutomatically(h.root, CONVERSATION, `repair ${PLAN}`, {
      signal: new AbortController().signal,
    }),
    "the repair",
  )
  expect(isRoleDeliveryFailure(rejection)).toBe(lost)
})
