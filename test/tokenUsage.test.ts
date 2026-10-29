import { describe, expect, test } from "bun:test"
import type { TranscriptMessage } from "../src/sessionShapes.ts"
import {
  addTokens,
  emptyTokens,
  formatTokenBreakdown,
  formatTokenCount,
  formatTokenTotal,
  newMessageTokens,
  sumTokens,
  type TokenTotals,
  tokenRecorder,
  totalTokens,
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
    expect([...skip].toSorted()).toEqual(["a1", "c1"])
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

  test("tokenRecorder creates the tally on first use and accumulates after", () => {
    const holder: { tokens?: TokenTotals } = {}
    const record = tokenRecorder(holder, "tokens")
    record(SPENT)
    record(SPENT)
    expect(holder.tokens).toEqual(sumTokens([SPENT, SPENT]))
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

  test("breakdown names every counter", () => {
    expect(formatTokenBreakdown(SPENT)).toBe(
      "in 10 · out 20 · reasoning 3 · cache read 400 · cache write 5",
    )
  })
})
