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

/**
 * The work a role turn belongs to, so a run's spend reads by stage instead of
 * only in total: a task's `developer` or `architect` implementation, an
 * architect `consultation`, the task `reviewer` and a plan `amendment`.
 * `integration-fix` and `integration-review` are the architect and the
 * reviewer of a reviewed correction of the plan checkout. The task
 * `orchestrator` no longer runs; its name stays so checkpoints that tallied it
 * still validate.
 */
const TOKEN_STAGES = [
  "developer",
  "architect",
  "consultation",
  "reviewer",
  "orchestrator",
  "amendment",
  "integration-review",
  "integration-fix",
] as const

type TokenStage = (typeof TOKEN_STAGES)[number]

/** Token totals of each stage that spent any, in {@link TOKEN_STAGES} order when displayed. */
type TokenStages = Partial<Record<TokenStage, TokenTotals>>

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

/** Every key of `stages` is a known stage and every value a valid tally. */
function validTokenStages(stages: unknown): stages is TokenStages {
  return (
    isPlainRecord(stages) &&
    Object.entries(stages).every(
      ([stage, tokens]) =>
        (TOKEN_STAGES as readonly string[]).includes(stage) && validTokenTotals(tokens),
    )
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
function totalRecorder<K extends string>(
  holder: { [Key in K]?: TokenTotals },
  key: K,
): (delta: TokenTotals) => void {
  return (delta) => {
    holder[key] ??= emptyTokens()
    addTokens(holder[key], delta)
  }
}

/** A callback adding each reported delta to its stage's entry of `holder[key]`, creating either on first use. */
function stageRecorder<K extends string>(
  holder: { [Key in K]?: TokenStages },
  key: K,
): (delta: TokenTotals, stage: TokenStage) => void {
  return (delta, stage) => {
    const stages: TokenStages = holder[key] ?? {}
    holder[key] = stages
    stages[stage] ??= emptyTokens()
    addTokens(stages[stage], delta)
  }
}

/**
 * A callback adding each reported delta to `holder[keys.total]` and to its
 * stage's entry of `holder[keys.stages]`, creating either tally on first use.
 */
function tokenRecorder<Total extends string, Stages extends string>(
  holder: { [Key in Total]?: TokenTotals } & { [Key in Stages]?: TokenStages },
  keys: { total: Total; stages: Stages },
): (delta: TokenTotals, stage: TokenStage) => void {
  const addTotal = totalRecorder(holder, keys.total)
  const addStage = stageRecorder(holder, keys.stages)
  return (delta, stage) => {
    addTotal(delta)
    addStage(delta, stage)
  }
}

/** The per-stage sum of `parts`, skipping absent entries. */
function sumTokenStages(parts: Iterable<TokenStages | undefined>): TokenStages {
  const sum: TokenStages = {}
  for (const part of parts) {
    for (const stage of TOKEN_STAGES) {
      const tokens = part?.[stage]
      if (tokens) {
        sum[stage] ??= emptyTokens()
        addTokens(sum[stage], tokens)
      }
    }
  }
  return sum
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
    if (
      isPlainRecord(message) &&
      validTokenTotals(message.tokens) &&
      typeof message.id === "string" &&
      !skip.has(message.id)
    ) {
      skip.add(message.id)
      addTokens(total, message.tokens)
    }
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

/** `developer 12.3M · reviewer 4.5M`, each stage that spent tokens in stage order, for detail views. */
function formatTokenStages(stages: TokenStages): string {
  return TOKEN_STAGES.flatMap((stage) => {
    const tokens = stages[stage]
    if (tokens && totalTokens(tokens) > 0) {
      return [`${stage} ${formatTokenCount(totalTokens(tokens))}`]
    }
    return []
  }).join(" · ")
}

export type { TokenStage, TokenStages, TokenTotals }
export {
  addTokens,
  emptyTokens,
  formatTokenBreakdown,
  formatTokenCount,
  formatTokenStages,
  formatTokenTotal,
  newMessageTokens,
  sumTokenStages,
  sumTokens,
  tokenRecorder,
  totalTokens,
  validTokenStages,
  validTokenTotals,
}
