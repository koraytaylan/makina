import { isNonNegativeSafeInteger, isPlainRecord } from "./record.ts"
import type { TranscriptMessage } from "./sessionShapes.ts"

/** Provider-reported token counts of role turns, summed; cache reads and writes are kept apart. */
interface TokenTotals {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

const TOKEN_KEYS = ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const

const TOKENS_PER_THOUSAND = 1000
const TOKENS_PER_MILLION = TOKENS_PER_THOUSAND * TOKENS_PER_THOUSAND
const COMPACT_DIGITS = 1

function emptyTokens(): TokenTotals {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
}

/** Every counter of `tokens` is a non-negative integer. */
function validTokenTotals(tokens: unknown): tokens is TokenTotals {
  return (
    isPlainRecord(tokens) &&
    TOKEN_KEYS.every((key) => isNonNegativeSafeInteger(tokens[key])) &&
    Object.keys(tokens).length === TOKEN_KEYS.length
  )
}

/** Sum of every counter, matching the host's own total for a message's token usage. */
function totalTokens(tokens: TokenTotals): number {
  return TOKEN_KEYS.reduce((sum, key) => sum + tokens[key], 0)
}

/** Add `delta` into `target` in place. */
function addTokens(target: TokenTotals, delta: TokenTotals): void {
  for (const key of TOKEN_KEYS) {
    target[key] += delta[key]
  }
}

/** The sum of `parts`, skipping absent entries. */
function sumTokens(parts: Iterable<TokenTotals | undefined>): TokenTotals {
  const sum = emptyTokens()
  for (const part of parts) {
    if (part) {
      addTokens(sum, part)
    }
  }
  return sum
}

/** A callback adding each reported delta to `holder[key]`, creating the tally on first use. */
function tokenRecorder<K extends string>(
  holder: { [key in K]?: TokenTotals },
  key: K,
): (delta: TokenTotals) => void {
  return (delta) => {
    holder[key] ??= emptyTokens()
    addTokens(holder[key], delta)
  }
}

/**
 * Token usage of the transcript messages whose ids are not in `skip`, adding each
 * counted id to `skip` so a re-read of the same turn never counts a message
 * twice. Only assistant and compaction messages carry `tokens`; any other message
 * contributes nothing.
 */
function newMessageTokens(messages: readonly TranscriptMessage[], skip: Set<string>): TokenTotals {
  const total = emptyTokens()
  // Rows come from host transcripts, so each one is checked as an unknown record before it is read.
  for (const message of messages as readonly unknown[]) {
    if (!(isPlainRecord(message) && validTokenTotals(message.tokens))) {
      continue
    }
    if (typeof message.id !== "string" || skip.has(message.id)) {
      continue
    }
    skip.add(message.id)
    addTokens(total, message.tokens)
  }
  return total
}

/** `842`, `12.3k` or `4.5M` tokens for a compact table cell. */
function formatTokenCount(count: number): string {
  if (count < TOKENS_PER_THOUSAND) {
    return `${count}`
  }
  if (count < TOKENS_PER_MILLION) {
    return `${(count / TOKENS_PER_THOUSAND).toFixed(COMPACT_DIGITS)}k`
  }
  return `${(count / TOKENS_PER_MILLION).toFixed(COMPACT_DIGITS)}M`
}

/** `12.3k tok`, the compact total shown beside a task or run. */
function formatTokenTotal(tokens: TokenTotals): string {
  return `${formatTokenCount(totalTokens(tokens))} tok`
}

/** `in 10.0k · out 2.0k · reasoning 0 · cache read 1.0M · cache write 5.0k`, for detail views. */
function formatTokenBreakdown(tokens: TokenTotals): string {
  return [
    `in ${formatTokenCount(tokens.input)}`,
    `out ${formatTokenCount(tokens.output)}`,
    `reasoning ${formatTokenCount(tokens.reasoning)}`,
    `cache read ${formatTokenCount(tokens.cacheRead)}`,
    `cache write ${formatTokenCount(tokens.cacheWrite)}`,
  ].join(" · ")
}

export {
  emptyTokens,
  validTokenTotals,
  totalTokens,
  addTokens,
  sumTokens,
  tokenRecorder,
  newMessageTokens,
  formatTokenCount,
  formatTokenTotal,
  formatTokenBreakdown,
}
export type { TokenTotals }
