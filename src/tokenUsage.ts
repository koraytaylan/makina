import { isNonNegativeSafeInteger, isPlainRecord } from "./record.ts"

/** Provider-reported token counts of role turns, summed; cache reads and writes are kept apart. */
export interface TokenTotals {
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

export function emptyTokens(): TokenTotals {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
}

/** Every counter of `tokens` is a non-negative integer. */
export function validTokenTotals(tokens: unknown): tokens is TokenTotals {
  return (
    isPlainRecord(tokens) &&
    TOKEN_KEYS.every((key) => isNonNegativeSafeInteger(tokens[key])) &&
    Object.keys(tokens).length === TOKEN_KEYS.length
  )
}

/** Sum of every counter, matching the host's own total for a message's token usage. */
export function totalTokens(tokens: TokenTotals): number {
  return TOKEN_KEYS.reduce((sum, key) => sum + tokens[key], 0)
}

/** Add `delta` into `target` in place. */
export function addTokens(target: TokenTotals, delta: TokenTotals): void {
  for (const key of TOKEN_KEYS) target[key] += delta[key]
}

/** The sum of `parts`, skipping absent entries. */
export function sumTokens(parts: Iterable<TokenTotals | undefined>): TokenTotals {
  const sum = emptyTokens()
  for (const part of parts) if (part) addTokens(sum, part)
  return sum
}

/** A callback adding each reported delta to `holder[key]`, creating the tally on first use. */
export function tokenRecorder<K extends string>(
  holder: { [key in K]?: TokenTotals },
  key: K,
): (delta: TokenTotals) => void {
  return (delta) => {
    holder[key] ??= emptyTokens()
    addTokens(holder[key], delta)
  }
}

/** A usage counter the host reported: only a finite non-negative number counts, rounded to whole tokens. */
function counter(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

/**
 * Token usage of the host messages whose ids are not in `skip`, adding each
 * counted id to `skip` so a re-read of the same turn never counts a message
 * twice. Assistant and compaction messages carry `tokens`; anything else, or a
 * message without a usable shape, contributes nothing.
 */
export function newMessageTokens(messages: readonly unknown[], skip: Set<string>): TokenTotals {
  const total = emptyTokens()
  for (const raw of messages) {
    if (!isPlainRecord(raw) || typeof raw.id !== "string" || skip.has(raw.id)) continue
    const usage = raw.tokens
    if (!isPlainRecord(usage)) continue
    skip.add(raw.id)
    const cache = isPlainRecord(usage.cache) ? usage.cache : {}
    total.input += counter(usage.input)
    total.output += counter(usage.output)
    total.reasoning += counter(usage.reasoning)
    total.cacheRead += counter(cache.read)
    total.cacheWrite += counter(cache.write)
  }
  return total
}

/** `842`, `12.3k` or `4.5M` tokens for a compact table cell. */
export function formatTokenCount(count: number): string {
  if (count < TOKENS_PER_THOUSAND) return `${count}`
  if (count < TOKENS_PER_MILLION) return `${(count / TOKENS_PER_THOUSAND).toFixed(COMPACT_DIGITS)}k`
  return `${(count / TOKENS_PER_MILLION).toFixed(COMPACT_DIGITS)}M`
}

/** `12.3k tok`, the compact total shown beside a task or run. */
export function formatTokenTotal(tokens: TokenTotals): string {
  return `${formatTokenCount(totalTokens(tokens))} tok`
}

/** `in 10.0k · out 2.0k · reasoning 0 · cache read 1.0M · cache write 5.0k`, for detail views. */
export function formatTokenBreakdown(tokens: TokenTotals): string {
  return [
    `in ${formatTokenCount(tokens.input)}`,
    `out ${formatTokenCount(tokens.output)}`,
    `reasoning ${formatTokenCount(tokens.reasoning)}`,
    `cache read ${formatTokenCount(tokens.cacheRead)}`,
    `cache write ${formatTokenCount(tokens.cacheWrite)}`,
  ].join(" · ")
}
