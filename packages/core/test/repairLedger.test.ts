import { expect, test } from "bun:test"
import { RepairLedger } from "../src/repairLedger.ts"

test("RepairLedger resets reviewDeliveryRetries when returning to architect across passes", () => {
  const ledger = new RepairLedger({ integrationReviewIterations: 2 })
  ledger.architectPasses = 1
  ledger.stage = "review"
  ledger.reviewPasses = 1
  expect(ledger.reviewAgain("bad json 1").done).toBe(false)
  expect(ledger.reject("rejected").done).toBe(false)
  ledger.architectPasses = 2
  ledger.stage = "review"
  ledger.reviewPasses = 2
  expect(ledger.reviewAgain("pass 2 bad json 1").done).toBe(false)
  expect(ledger.reviewAgain("pass 2 bad json 2").done).toBe(true)
})
