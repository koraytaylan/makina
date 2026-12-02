import { APPROVE_COMMAND_NAME, BASE_BRANCH_CONFIG_KEY, STOP_COMMAND_NAME } from "./commandText.ts"

/** Explicit selection prefix for publishing a legacy external draft instead of a planning branch. */
export const LEGACY_APPROVAL_PREFIX = "legacy/"

/**
 * The approval landing every host states: the exact independently reviewed batch lands in the
 * configured base branch. Each caller adds the guarantees and terminal punctuation it states.
 */
export const APPROVAL_LANDING = `the exact independently reviewed batch into configured ${BASE_BRANCH_CONFIG_KEY}`

/** The name and help text of `/makina-approve`, the one definition the core and the Claude Code mod catalog share. */
export const APPROVE_COMMAND_TEXT = {
  name: APPROVE_COMMAND_NAME,
  description: `Approve a reviewed planning branch by squash-merging ${APPROVAL_LANDING}, retaining the planning branch; with no argument, every pending batch in dependency order. Never starts implementation. The report arrives in this conversation when the approval settles; /${STOP_COMMAND_NAME} cancels an approval before anything lands.`,
} as const
