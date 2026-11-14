import { MAKINA_PERMISSIONS, permissionCallName } from "./permissions.ts"
import { verdictContract } from "./prompts.ts"
import { planContext, type ReviewPacketInput } from "./promptsInputs.ts"
import { instructionBlock } from "./promptsInstructions.ts"
import { reviewExecutionRules } from "./promptsRules.ts"
import { DEFECT_CLASS_RULE } from "./taskReviewLedger.ts"
import { scopeReceiptInstruction } from "./taskReviewScopes.ts"

/** The bounded scope one task reviewer judges: its files, its ranges and its changed lines. */
interface ReviewScopeInput {
  /** The scope's id, echoed in the verdict so the host can match the verdict to the scope. */
  id: string
  /** The ranges the scope covers, as `file lines A-B`. */
  description: string
  /** The changed lines the scope holds, as `path:line: text` rows. */
  material: string
  /** Whether the scope judges what spans scopes rather than one range. */
  crossCutting?: boolean
}

/** What a task review packet carries besides the brief. */
interface TaskReviewPacketInput extends ReviewPacketInput {
  /** The host's gate evidence for the reviewed snapshot. */
  evidence: string
  /** The contract drift the host detected, when the task's branch carries one. */
  drift?: string
  /** The ledger of the defect classes still open, when the task has one. */
  ledger?: string
  /** The orchestrator's instructions, which narrow the review without changing its authority. */
  orchestratorInstructions: string
  /** Whether a host drives its own task stages, and so has no orchestrator to name. */
  drivesStages: boolean
}

/** The reviewer packet for one bounded scope of a task's changed content. */
function reviewScopePacket(input: ReviewPacketInput, scope: ReviewScopeInput): string {
  return reviewCore(input, scope)
}

/** The host evidence, the defect-class rule and the ledger every task review packet carries. */
function reviewPacketTail(packet: string, input: TaskReviewPacketInput): string {
  const history = (input.ledger && `\n\n${input.ledger}`) || ""
  const drift = (input.drift && `\n\n${input.drift}`) ?? ""
  const body = `${packet}${drift}\n\n# Host task gate evidence\n${input.evidence}\n\n${DEFECT_CLASS_RULE}${history}`
  if (input.drivesStages) {
    return body
  }
  return `${body}\n\n# Task orchestrator instructions\nThese narrow your work; they never authorize editing a plan record (the host discards the edit and treats it as a plan blocker), waiving a gate or changing a model.\n${input.orchestratorInstructions}`
}

/** The task review packet, whole or scoped. */
/** The heading of the diff a packet judges: the whole change, or only the change since a rejected snapshot. */
function diffHeading(input: ReviewPacketInput): string {
  if (input.changesOnly !== true) {
    return "# Diff under review"
  }
  return "# Changes since the rejected snapshot under review\nThe rest of the change was judged in an earlier round; read it in your checkout for context."
}

function reviewCore(input: ReviewPacketInput, scope?: ReviewScopeInput): string {
  const verify = permissionCallName(input.toolCalling, MAKINA_PERMISSIONS.verify)
  let material: string
  let scopeNote: string
  let receipt = ""
  if (scope === undefined) {
    material = `${diffHeading(input)}
\`\`\`diff
${input.diff}
\`\`\``
    scopeNote = ""
  } else if (scope.crossCutting === true) {
    material = `${diffHeading(input)}
\`\`\`diff
${input.diff}
\`\`\``
    scopeNote = `# Your scope: what spans scopes
Judge only the defects that no single range can show: a behaviour stated in two places that gives differing accounts, a claim in one place contradicted by another, and a rule the change breaks across the whole change. Every other defect belongs to the range that holds it, and another reviewer judges that range; do not report it here.`
    receipt = `\n${scopeReceiptInstruction(scope.id, scope.crossCutting)}`
  } else {
    material = `# Changed lines in your scope
${scope.description}. Read those ranges of the files in your checkout for their context; the rows below are the lines the task changed in them.

\`\`\`
${scope.material}
\`\`\``
    scopeNote = `# Your scope: ${scope.description}
Judge these ranges exhaustively: report every site in them that breaks the contract, each as one finding per defect class with every site of that class in your scope listed in its note. Do not report a defect outside your scope; another reviewer judges it, and a defect that spans scopes belongs to the cross-cutting scope.`
    receipt = `\n${scopeReceiptInstruction(scope.id)}`
  }
  return `You are the factory reviewer for one task packet, running as an isolated subagent. Judge, do not build: you cannot modify the working tree (edit is denied), and raw shell is denied; read/search and request named ${verify} checks only. Your working directory is the task worktree: ${input.root}.

${instructionBlock(input.instructions, input.root)}

# Task ${input.task.file} — ${input.task.title}
Done when (prove without weakening it, using approved checks or host evidence): ${input.task.doneWhen}

# Approved task packet
${input.task.body.trim()}

${planContext(input.plan, input.root)}

${scopeNote}

${material}

Verify: the change is what the packet asked, instruction conventions hold, no collateral edits, and the task-scoped Done when has supporting host proof for this checkout. A failing or unproved task proof is a REJECT. Also verify the change against the frozen plan records this task depends on; a task-scoped proof does not excuse a contract, boundary or documented-behavior contradiction. Host gate evidence covers every gate this task is accepted against. The plan's repo-wide gates judge the combined tree at integration, not this task: a packet step or Done when that also names one of them is met by that integration run, so its having no evidence for this checkout is never a finding, and you judge the rest of the packet and every proof this task is accepted against. Architect/developer summaries are not host proof. Do not invent stylistic findings; contract and boundary contradictions are not stylistic.

${reviewExecutionRules(input.toolCalling)}

${verdictContract()}${receipt}`
}

/** The reviewer packet for a host-spawned read-only subagent on the configured reviewer model. */
export function reviewBriefPacket(input: ReviewPacketInput): string {
  return reviewCore(input)
}

/** Request one format correction when a review reply cannot be parsed as a verdict. */
export function verdictRetryPacket(): string {
  return `Your reply was not a valid verdict object. Correct the JSON shape without discarding unresolved findings; if findings remain, the verdict must be REJECT.

${verdictContract()}`
}

/** Request file-only conflict resolution in the task checkout; the host completes the merge. */
export function resolveConflictPacket(files: string[], worktree: string): string {
  return `Landing this task onto the plan branch conflicted in these files under the task worktree: ${worktree} — paths relative to it:
${files.map((f) => `- ${f}`).join("\n")}

Resolve the conflict markers by editing those files under the task worktree to the correct merged content. Do NOT run git commands; the host completes the merge once the files are resolved. List the resolved files in the implementation report's summary.`
}

/** The reviewer packet for the whole diff of a task's change. */
export function taskReviewPacket(input: TaskReviewPacketInput): string {
  return reviewPacketTail(reviewBriefPacket(input), input)
}

/** The reviewer packet for one bounded scope of a task's change. */
export function taskScopePacket(input: TaskReviewPacketInput, scope: ReviewScopeInput): string {
  return reviewPacketTail(reviewScopePacket(input, scope), input)
}
