import { asRefusal } from "@makina/core/errorMessage.ts"

/** The tool call the hook reads from Claude Code's stdin, under camelCase names. */
export interface HookInput {
  readonly toolName: string
  readonly toolInput: Record<string, unknown>
  readonly cwd: string
  /** The subagent making the call; absent on a session's own calls. */
  readonly agentId?: string | undefined
}

/** The hook's answer: an allow (optionally with the rewritten tool input) or a deny with its reason. */
export type HookVerdict =
  | { readonly decision: "allow"; readonly updatedInput?: Record<string, unknown> }
  | { readonly decision: "deny"; readonly reason: string }

export const ALLOW: HookVerdict = { decision: "allow" }

/** A deny whose reason carries the refusal prefix, as every host refusal does. */
export function refuse(reason: string): HookVerdict {
  return { decision: "deny", reason: asRefusal(reason) }
}

/** A path a file tool reaches: absolute, and as the call names it for refusals. */
export interface PathLocation {
  readonly absolute: string
  readonly path: string
}
