import type { ToolCalling } from "./types.ts"

/** The closing phrase of the direct host's approval fallback: approval happens on a host that registers the command. */
export const APPROVE_ON_OFFERING_HOST = "on a host that offers one"

/**
 * Whether the host registers `/makina-approve`. The direct host (Claude Code) has no approval
 * command, so every approval step on it names a host that offers one instead.
 */
export function hasApprovalCommand(toolCalling: ToolCalling): boolean {
  return toolCalling !== "direct"
}

/**
 * The direct host's approval fallback clause, given after a host subject such as `this host` or
 * `This host`, naming the target to approve (`it`, `the batch`).
 */
export function noApprovalCommandClause(target: string): string {
  return `has no approval command, so approve ${target} ${APPROVE_ON_OFFERING_HOST}`
}
