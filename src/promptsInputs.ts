import { join } from "node:path"
import { MAKINA_PERMISSIONS, permissionCallName, VERIFY_ALL_ARGUMENT } from "./permissions.ts"
import {
  PLAN_ARCHITECTURE_DOCUMENT,
  PLAN_SCOPE_DOCUMENT,
  planAuthorizationPath,
} from "./planPaths.ts"
import type { InstructionFiles } from "./promptsInstructions.ts"
import type { Finding, Gate, Plan, Task, ToolCalling } from "./types.ts"

/** Approved task material and checkout context shared by developer prompt variants. */
export interface PacketInput {
  plan: Plan
  task: Task
  /** The task checkout; plan records and instruction references resolve against it. */
  worktree: string
  instructions: InstructionFiles
  /**
   * The checks this role's makina_verify session is bound to: every gate the
   * task is accepted against for a developer, every configured gate for an
   * architect.
   */
  checks: Gate[]
  /** How the host's model calls the core tools, which names each tool in the packet. */
  toolCalling: ToolCalling
}

/** Task-review material for the reviewer packet. */
export interface ReviewPacketInput {
  plan: Plan
  task: Task
  /** The task diff under review, rendered losslessly. */
  diff: string
  instructions: InstructionFiles
  /** The task checkout the reviewer inspects. */
  root: string
  /** How the host's model calls the core tools, which names each tool in the packet. */
  toolCalling: ToolCalling
}

/** Integration-review material shared by integration reviewer prompt variants. */
export interface IntegrationPacketInput {
  plan: Plan
  /** The plan-branch checkout under review. */
  worktree: string
  base: string
  head: string
  instructions: InstructionFiles
  gatesOutput: string
  /** Attached diff; absent means the reviewer inspects base..head with read-only Git. */
  diff?: string
  /** Bounded review scope; absent means the complete approved range. */
  scopeNote?: string
  /** Open findings from the prior review that this range must resolve. */
  previousFindings?: Finding[]
  /** How the host's model calls the core tools, which names each tool in the packet. */
  toolCalling: ToolCalling
}

/** Approved plan records that constrain one task, listed without copying their full contents. */
export function planContext(plan: Plan, root: string): string {
  const directory = join(root, plan.relPath)
  return `# Approved plan context (read before editing or judging)
- Plan: ${join(directory, PLAN_SCOPE_DOCUMENT)}
- Architecture: ${join(directory, PLAN_ARCHITECTURE_DOCUMENT)}
- Frozen records: any other records under ${directory} that this task's packet cites (read when present)
- Amendment authorizations: ${planAuthorizationPath(root, plan.relPath)} (read when present; recorded amendments are approved context and supersede the criterion they replace)
Read the records this task's packet depends on; they are authoritative contract, not advisory. A task-scoped proof does not excuse contradicting a frozen contract, boundary or documented behavior. Do not edit any plan record.`
}

/**
 * The role's makina_verify catalog. A developer answers only for its own files:
 * a failure it cannot reach from its touches is the host's to judge, because the
 * host's gate sweep runs only on a COMPLETE report, so a developer that stays to
 * fix such a failure never reaches the verdict that would excuse it.
 */
export function checkCatalog(checks: Gate[], architect: boolean, toolCalling: ToolCalling): string {
  const verify = permissionCallName(toolCalling, MAKINA_PERMISSIONS.verify)
  const usage = `${JSON.stringify(checks)}. This is the live catalog, so do not spend a step listing it again: request a check by name, never by command text, or run them all in order with ${VERIFY_ALL_ARGUMENT}=true.`
  if (architect) {
    return `Configured gates available through ${verify}: ${usage}
A check marked requestOnly judges the plan rather than this task; it runs only when you request it by name.`
  }
  return `Every check this task is accepted against: ${usage}
These are this task's own focused proofs. The plan's repo-wide gates judge the combined plan tree, not this worktree, so they are not part of your catalog and are not yours to run.
Before reporting, run ${verify} with ${VERIFY_ALL_ARGUMENT}=true once and fix every failure your own files cause (formatting, lints, tests) instead of predicting a tool's verdict. A check that fails for a cause outside your touches is not yours to fix, even when it is on this list: report COMPLETE, name it in summary, and leave failed empty. The host runs the same checks on your report, judges such a failure against this task's base, and returns any failure that is yours in this conversation.`
}
