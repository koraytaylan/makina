import { BASE_BRANCH_CONFIG_KEY } from "./commandText.ts"
import type { ToolCalling } from "./types.ts"

/** Explicit selection prefix for publishing a legacy external draft instead of a planning branch. */
export const LEGACY_APPROVAL_PREFIX = "legacy/"

/**
 * Whether the host registers `/makina-approve`. The direct host (Claude Code) has no approval
 * command, so every approval step on it names a host that offers one instead.
 */
export function hasApprovalCommand(toolCalling: ToolCalling): boolean {
  return toolCalling !== "direct"
}

/**
 * The approval landing every host states: the exact independently reviewed batch lands in the
 * configured base branch. Each caller adds the guarantees and terminal punctuation it states.
 */
export const APPROVAL_LANDING = `the exact independently reviewed batch into configured ${BASE_BRANCH_CONFIG_KEY}`

/**
 * The direct host's one approval sentence, naming the target to approve (`it`, `the batch`, a
 * branch). It has no terminal punctuation, so each caller ends it as its sentence requires.
 */
export function directApprovalSentence(target: string): string {
  return `This host has no approval command, so approve ${target} on a host that offers one`
}
