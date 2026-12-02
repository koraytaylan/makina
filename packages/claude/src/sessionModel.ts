/**
 * The Claude model grammar of a session: a model reference is an alias or full id with an optional context-window suffix and a named effort level.
 */

import { asRefusal } from "../../core/src/errorMessage.ts"
import { excerpt } from "../../core/src/excerpt.ts"
import type { ModelGrammar } from "../../core/src/sessionShapes.ts"
import {
  CLAUDE_EFFORT_LEVELS,
  CLAUDE_MODEL_ALIASES,
  type ClaudeEffort,
  type ClaudePin,
  CONTEXT_WINDOW_SUFFIX,
} from "./roleContract.ts"

/** The context suffix as a pattern: every regex metacharacter escaped. */
const CONTEXT_WINDOW_PATTERN = CONTEXT_WINDOW_SUFFIX.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")

/** Claude model aliases and full ids, with the optional one-million-token context suffix. */
const CLAUDE_MODEL_PATTERN = new RegExp(
  `^(?:claude-[a-z0-9.-]+|${CLAUDE_MODEL_ALIASES.join("|")})(?:${CONTEXT_WINDOW_PATTERN})?$`,
  "u",
)

function isEffortLevel(value: string): value is ClaudeEffort {
  return (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(value)
}

/** A model name without its context-window suffix. */
function withoutContextWindow(model: string): string {
  if (model.endsWith(CONTEXT_WINDOW_SUFFIX)) {
    return model.slice(0, -CONTEXT_WINDOW_SUFFIX.length)
  }
  return model
}

/** The effort levels as a list in words: `low, medium or high`. */
function effortListText(): string {
  const last = CLAUDE_EFFORT_LEVELS.at(-1) ?? ""
  return `${CLAUDE_EFFORT_LEVELS.slice(0, -1).join(", ")} or ${last}`
}

/** The refusal for a model reference outside the `<model>#<effort>` grammar, naming Claude. */
export function claudeModelRefusal(value: string, role = "the model"): string {
  const example = `${CLAUDE_MODEL_ALIASES[0]}${MODEL_EFFORT_SEPARATOR}${CLAUDE_EFFORT_LEVELS[0]}`
  return asRefusal(
    `${role} "${excerpt(value, CLAUDE_MODEL_REFERENCE_MAX_CHARS)}" is not a Claude Code model reference; write it as <model>${MODEL_EFFORT_SEPARATOR}<effort>, for example ${example}, with effort ${effortListText()}`,
  )
}

/**
 * The Claude Code model grammar the core checks references through: `<model>#<effort>`, checked
 * locally against the pattern, never against a catalog.
 */
export const CLAUDE_MODEL_GRAMMAR: ModelGrammar = {
  accepts: (reference) => parseClaudeModelReference(reference) !== undefined,
  invalid: (role, value) => claudeModelRefusal(value, role),
  unavailable: (role, value) =>
    asRefusal(
      `${role} "${excerpt(value, CLAUDE_MODEL_REFERENCE_MAX_CHARS)}" is not available to Claude Code`,
    ),
}

/**
 * Whether the reported model is the pinned one. A full id must match exactly; an alias pin names its
 * family, so only that family's full id (claude-<alias>-...) matches, never another model.
 */
export function modelMatches(reported: string, pinned: string): boolean {
  const model = withoutContextWindow(reported)
  const alias = withoutContextWindow(pinned)
  if (model === alias) {
    return true
  }
  return !alias.startsWith("claude-") && model.startsWith(`claude-${alias}-`)
}

export function formatModel(pin: ClaudePin): string {
  return `${pin.model}${MODEL_EFFORT_SEPARATOR}${pin.effort}`
}

/** Longest `<model>#<effort>` reference the grammar accepts or echoes in a refusal. */
export const CLAUDE_MODEL_REFERENCE_MAX_CHARS = 96

/** The separator of a `<model>#<effort>` reference: the one spelling the grammar parses and the picker composes. */
export const MODEL_EFFORT_SEPARATOR = "#"

/** Parses a `<model>#<effort>` reference, or undefined when the grammar rejects it. */
export function parseClaudeModelReference(value: string): ClaudePin | undefined {
  if (value.length > CLAUDE_MODEL_REFERENCE_MAX_CHARS) {
    return undefined
  }
  const parts = value.split(MODEL_EFFORT_SEPARATOR)
  if (parts.length !== 2) {
    return undefined
  }
  const [model = "", effort = ""] = parts
  if (!(CLAUDE_MODEL_PATTERN.test(model) && isEffortLevel(effort))) {
    return undefined
  }
  return { model, effort }
}
