import { describe, expect, test } from "bun:test"
import { compareCodeUnits } from "../src/compare.ts"
import type { TranscriptMessage } from "../src/sessionShapes.ts"
import {
  addTokens,
  emptyTokens,
  formatTokenBreakdown,
  formatTokenCount,
  formatTokenStages,
  formatTokenTotal,
  newMessageTokens,
  sumTokenStages,
  sumTokens,
  type TokenStages,
  type TokenTotals,
  tokenRecorder,
  totalTokens,
  validTokenStages,
  validTokenTotals,
} from "../src/tokenUsage.ts"

const SPENT: TokenTotals = { input: 10, output: 20, reasoning: 3, cacheRead: 400, cacheWrite: 5 }
const SPENT_TOTAL = 438
const BELOW_THOUSAND = 842
const TENS_OF_THOUSANDS = 12_345
const MILLIONS = 4_500_000

describe("newMessageTokens", () => {
  test("sums assistant and compaction usage once per message id", () => {
    const skip = new Set<string>()
    const messages: TranscriptMessage[] = [
      { id: "u", type: "user", text: "prompt" },
      {
        id: "a1",
        type: "assistant",
        text: "reply",
        tokens: { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 },
      },
      {
        id: "c1",
        type: "compaction",
        status: "completed",
        tokens: { input: 10, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ]
    expect(newMessageTokens(messages, skip)).toEqual({
      input: 11,
      output: 22,
      reasoning: 3,
      cacheRead: 4,
      cacheWrite: 5,
    })
    expect(totalTokens(newMessageTokens(messages, skip))).toBe(0)
    expect([...skip].toSorted(compareCodeUnits)).toEqual(["a1", "c1"])
  })

  test("ignores unusable shapes instead of counting guesses", () => {
    // Hosts or fixtures can hand over malformed rows; the reader counts none of them.
    const messages = [
      { type: "assistant", tokens: { input: 5 } },
      { id: "a", type: "assistant", tokens: "many" },
      {
        id: "b",
        type: "assistant",
        tokens: { input: -4, output: Number.NaN, reasoning: "2", cacheRead: 7 },
      },
      "not a record",
      null,
    ] as unknown as TranscriptMessage[]
    expect(newMessageTokens(messages, new Set())).toEqual(emptyTokens())
  })
})

describe("token totals", () => {
  test("add, sum and total agree with the host's total", () => {
    const sum = sumTokens([SPENT, undefined, SPENT])
    expect(totalTokens(sum)).toBe(SPENT_TOTAL * 2)
    const target = emptyTokens()
    addTokens(target, SPENT)
    expect(target).toEqual(SPENT)
  })

  test("tokenRecorder creates the total and stage tallies on first use and accumulates after", () => {
    const holder: { tokens?: TokenTotals; tokenStages?: TokenStages } = {}
    const record = tokenRecorder(holder, { total: "tokens", stages: "tokenStages" })
    record(SPENT, "developer")
    record(SPENT, "reviewer")
    record(SPENT, "developer")
    expect(holder.tokens).toEqual(sumTokens([SPENT, SPENT, SPENT]))
    expect(holder.tokenStages).toEqual({
      developer: sumTokens([SPENT, SPENT]),
      reviewer: SPENT,
    })
  })

  test("stage sums skip absent entries and stages that spent nothing", () => {
    const sum = sumTokenStages([
      { developer: SPENT, "integration-review": SPENT },
      undefined,
      { developer: SPENT },
    ])
    expect(sum).toEqual({ developer: sumTokens([SPENT, SPENT]), "integration-review": SPENT })
    expect(sumTokenStages([undefined])).toEqual({})
  })

  test("stage validation accepts only known stages with valid tallies", () => {
    expect(validTokenStages({})).toBe(true)
    expect(validTokenStages({ developer: SPENT, "integration-fix": SPENT })).toBe(true)
    expect(validTokenStages({ wizard: SPENT })).toBe(false)
    expect(validTokenStages({ developer: { ...SPENT, input: -1 } })).toBe(false)
    expect(validTokenStages({ developer: { input: 1 } })).toBe(false)
    expect(validTokenStages(undefined)).toBe(false)
    expect(validTokenStages([SPENT])).toBe(false)
  })

  test("validation accepts only whole non-negative counters and no extra keys", () => {
    expect(validTokenTotals(SPENT)).toBe(true)
    expect(validTokenTotals({ ...SPENT, input: -1 })).toBe(false)
    expect(validTokenTotals({ ...SPENT, output: 1.5 })).toBe(false)
    expect(validTokenTotals({ ...SPENT, extra: 1 })).toBe(false)
    expect(validTokenTotals({ input: 1 })).toBe(false)
    expect(validTokenTotals(undefined)).toBe(false)
  })
})

describe("token formatting", () => {
  test("compacts counts to k and M", () => {
    expect(formatTokenCount(BELOW_THOUSAND)).toBe("842")
    expect(formatTokenCount(TENS_OF_THOUSANDS)).toBe("12.3k")
    expect(formatTokenCount(MILLIONS)).toBe("4.5M")
    expect(formatTokenTotal(SPENT)).toBe("438 tok")
  })

  test("stage formatting lists the stages that spent tokens, in stage order", () => {
    expect(
      formatTokenStages({
        "integration-review": { ...SPENT, cacheRead: MILLIONS },
        developer: SPENT,
        reviewer: emptyTokens(),
      }),
    ).toBe("developer 438 · integration-review 4.5M")
    expect(formatTokenStages({})).toBe("")
  })

  test("breakdown names every counter", () => {
    expect(formatTokenBreakdown(SPENT)).toBe(
      "in 10 · out 20 · reasoning 3 · cache read 400 · cache write 5",
    )
  })
})
