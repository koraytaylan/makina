import { expect, test } from "bun:test"
import {
  freshBudget,
  isRoleDeliveryFailure,
  MAX_JUDGED_SELF_REPAIRS,
  refillOnProgress,
  repairUntilResumed,
  resumesDirectly,
  type SelfRepairBudget,
  type SelfRepairOptions,
} from "../src/selfRepair.ts"
import { SessionRejectedError } from "../src/sessionRejectedError.ts"

const REJECTED = new SessionRejectedError(
  "provider.invalid-request (HTTP 400): Your credit balance is too low to access the Anthropic API.",
)

/** A loop whose every repair fails with `failure`, recording each request. */
function failing(failure: Error, budget?: SelfRepairBudget) {
  const requests: string[] = []
  const options: SelfRepairOptions = {
    planPath: "docs/plans/0001-result",
    cause: "a task did not complete",
    repair: (instructions) => {
      requests.push(instructions)
      return Promise.reject(failure)
    },
    resume: () => Promise.reject(new Error("unexpected admission")),
    notice: () => Promise.resolve(),
    log: () => undefined,
    signal: new AbortController().signal,
    delay: () => Promise.resolve(),
    budget,
  }
  return { options, requests }
}

test("a repair the provider permanently rejects spends the budget, so a billing outage ends the loop", async () => {
  const { options, requests } = failing(REJECTED)
  const result = await repairUntilResumed(options)
  expect(requests).toHaveLength(MAX_JUDGED_SELF_REPAIRS)
  expect(requests.at(-1)).toContain("credit balance is too low")
  expect(result).toEqual({
    exhausted: expect.stringContaining("credit balance is too low"),
    rejected: true,
    lastBlocker: expect.stringContaining("credit balance is too low"),
  })
  expect(result).toHaveProperty(
    "exhausted",
    expect.stringContaining("Resolve the provider problem"),
  )
})

test("a budget the repairs spent on anything but a provider rejection is not a rejected one", async () => {
  const { options } = failing(new Error("the review rejected the repair"))
  expect(await repairUntilResumed(options)).toEqual({
    exhausted: expect.any(String),
    lastBlocker: expect.stringContaining("the review rejected the repair"),
  })
})

test("a failure that leaves fewer tasks clears a rejection the budget remembers", async () => {
  const budget: SelfRepairBudget = { judged: MAX_JUDGED_SELF_REPAIRS - 1, remaining: 1 }
  const { options } = failing(REJECTED, budget)
  expect(await repairUntilResumed(options)).toHaveProperty("rejected", true)
  refillOnProgress(budget, 0)
  expect(budget).toEqual({ judged: 0, remaining: 0, rejected: false })
})

test("a permanent provider rejection is no delivery failure, wrapped or not, and is never resumed directly", () => {
  expect(isRoleDeliveryFailure(REJECTED)).toBe(false)
  expect(isRoleDeliveryFailure(new Error("run failed", { cause: REJECTED }))).toBe(false)
  expect(resumesDirectly(REJECTED, false)).toBe(false)
})

/** Unfinished tasks a failed run left, for the budget's progress rule. */
const UNFINISHED = 4

test("only a failure that leaves fewer unfinished tasks than any before refills a spent budget", () => {
  const budget = { ...freshBudget(), judged: MAX_JUDGED_SELF_REPAIRS }
  refillOnProgress(budget, UNFINISHED)
  expect(budget).toEqual({ judged: 0, remaining: UNFINISHED, rejected: false })
  budget.judged = MAX_JUDGED_SELF_REPAIRS
  // A repair added a task and the run landed it: as many are left as before.
  refillOnProgress(budget, UNFINISHED)
  expect(budget.judged).toBe(MAX_JUDGED_SELF_REPAIRS)
  refillOnProgress(budget, UNFINISHED + 1)
  expect(budget).toMatchObject({ judged: MAX_JUDGED_SELF_REPAIRS, remaining: UNFINISHED })
  refillOnProgress(budget, UNFINISHED - 1)
  expect(budget.judged).toBe(0)
})
