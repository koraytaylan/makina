import { expect, test } from "bun:test"
import {
  isRoleDeliveryFailure,
  MAX_JUDGED_SELF_REPAIRS,
  repairUntilResumed,
  resumesDirectly,
} from "../src/selfRepair.ts"
import { SessionRejectedError } from "../src/sessionRejectedError.ts"

const REJECTED = new SessionRejectedError(
  "provider.invalid-request (HTTP 400): Your credit balance is too low to access the Anthropic API.",
)

test("a repair the provider permanently rejects spends the budget, so a billing outage ends the loop", async () => {
  const requests: string[] = []
  const result = await repairUntilResumed({
    planPath: "docs/plans/0001-result",
    cause: "a task did not complete",
    repair: (instructions) => {
      requests.push(instructions)
      return Promise.reject(REJECTED)
    },
    resume: () => Promise.reject(new Error("unexpected admission")),
    notice: () => Promise.resolve(),
    log: () => undefined,
    signal: new AbortController().signal,
    delay: () => Promise.resolve(),
  })
  expect(requests).toHaveLength(MAX_JUDGED_SELF_REPAIRS)
  expect(requests.at(-1)).toContain("credit balance is too low")
  expect(result).toHaveProperty("exhausted")
})

test("a permanent provider rejection is no delivery failure, wrapped or not, and is never resumed directly", () => {
  expect(isRoleDeliveryFailure(REJECTED)).toBe(false)
  expect(isRoleDeliveryFailure(new Error("run failed", { cause: REJECTED }))).toBe(false)
  expect(resumesDirectly(REJECTED, false)).toBe(false)
})
