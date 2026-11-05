/**
 * One decision host-driven planning asks the user, and its bounds. Pure, importing nothing, so the
 * discovery proposal parser and the second host's bridge guard (which the mod's loader loads) share
 * one shape and one set of bounds.
 */

/** Most decisions one proposal may ask the user, so one question set fits a host dialog chain. */
const MAX_PLANNING_DECISIONS = 4
/** Fewest options one decision offers; a single option is no choice. */
const MIN_DECISION_OPTIONS = 2
/** Most options one decision offers. */
const MAX_DECISION_OPTIONS = 4
/** Longest decision header, in characters, a host dialog shows as its chip. */
const MAX_DECISION_HEADER_CHARACTERS = 12
/** Longest decision question, in characters. */
const MAX_DECISION_QUESTION_CHARACTERS = 400
/** Longest option label, in characters. */
const MAX_DECISION_OPTION_CHARACTERS = 120

/** One material choice discovery leaves to the user, with the option it recommends. */
interface PlanningQuestion {
  readonly question: string
  readonly header: string
  readonly options: readonly string[]
  /** Index into `options`. */
  readonly recommended: number
}

/** A string's length in code points, the unit a dialog's character bound counts. */
function characterCount(text: string): number {
  return [...text].length
}

export type { PlanningQuestion }
export {
  characterCount,
  MAX_DECISION_HEADER_CHARACTERS,
  MAX_DECISION_OPTION_CHARACTERS,
  MAX_DECISION_OPTIONS,
  MAX_DECISION_QUESTION_CHARACTERS,
  MAX_PLANNING_DECISIONS,
  MIN_DECISION_OPTIONS,
}
