import { join } from "node:path"
import { MAKINA_PERMISSIONS, permissionCallName } from "./permissions.ts"
import {
  PLAN_ARCHITECTURE_DOCUMENT,
  PLAN_AUTHORIZATION_RECORD,
  PLAN_SCOPE_DOCUMENT,
  planAuthorizationPath,
} from "./planPaths.ts"
import { BLOCKING_SEVERITY_LABEL, verdictContract } from "./prompts.ts"
import { formatFinding } from "./promptsFindings.ts"
import {
  type IntegrationPacketInput,
  planContext,
  type ReviewPacketInput,
} from "./promptsInputs.ts"
import { instructionBlock } from "./promptsInstructions.ts"
import { architectExecutionRules, reviewExecutionRules } from "./promptsRules.ts"
import { DEFECT_CLASS_RULE } from "./taskReviewLedger.ts"
import { scopeReceiptInstruction } from "./taskReviewScopes.ts"
import type { Finding, ToolCalling } from "./types.ts"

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

/** The integration review material shared by both packet variants. */
function integrationCore(input: IntegrationPacketInput): string {
  const doneWhens = input.plan.tasks
    .filter((task) => !task.gated)
    .map((task) => `- ${task.file} (${task.id}): ${task.doneWhen}`)
    .join("\n")
  let previous: string
  if (input.previousFindings?.length) {
    previous = `\n# Open findings from the prior review\nVerify that every one is actually resolved in this range; report any remaining or newly exposed defect.\n${input.previousFindings.map(formatFinding).join("\n")}\n`
  } else {
    previous = ""
  }
  const diff = input.diff?.trim()
  let range: string
  if (diff) {
    range = `Inspect the files and supplied diff (search the relevant code, not only the diff); architect shell diagnostics are available. Tool lockfile hunks are omitted from diffs.

\`\`\`diff
${input.diff}
\`\`\``
  } else {
    range = `No diff is attached on purpose; this is not an empty change set. Inspect base..head in the checkout with read-only Git (git diff ${input.base}..${input.head}, git log ${input.base}..${input.head}) and the source files; architect shell diagnostics are available.`
  }
  return `${instructionBlock(input.instructions, input.worktree)}

# Plan documents (read them)
- ${join(input.worktree, input.plan.relPath, PLAN_SCOPE_DOCUMENT)}
- ${join(input.worktree, input.plan.relPath, PLAN_ARCHITECTURE_DOCUMENT)}
- ${planAuthorizationPath(input.worktree, input.plan.relPath)} (amendment authorization record; read when present)

# Authorized plan amendments
A protected plan record changes only through the plan owner's stopped-run repair or a host-escalated plan amendment architect; every amendment is recorded in ${PLAN_AUTHORIZATION_RECORD} and committed by the host. A recorded amendment is part of the approved plan for this review and supersedes the earlier criterion it replaces. Do not report the existence of an amendment as a finding or demand the superseded criterion; verify the implementation against the amended record. Never invent or waive a criterion: when closing a finding requires changing a protected plan record under ${input.plan.relPath} (including a record an earlier amendment left wrong), add "planRecord": true to that finding and name the record file in its file key, so the host routes it to a plan amendment architect instead of a fix worker, who may not edit plan records.

# Every task's Done when (verify against host evidence; rerun or broaden proofs when the diagnosis requires it)
${doneWhens}

# Review scope
${input.scopeNote ?? "Review the complete approved range and every task acceptance criterion."}
${previous}
# Range under review
base..head = ${input.base}..${input.head}
${range}

# Gate results on the plan branch
${input.gatesOutput}

These gate results are host evidence for this exact head: do not rerun configured gates or full suites to reproduce them; run only the targeted diagnostics a specific finding needs.

Check: every invariant at every construction and consumer site, state scope and teardown, fail-closed absent cases, untrusted-input bounds, shared-parser compatibility, and that every Done when passes verbatim.

${architectExecutionRules(input.toolCalling)}

${verdictContract()}`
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
function reviewCore(input: ReviewPacketInput, scope?: ReviewScopeInput): string {
  const verify = permissionCallName(input.toolCalling, MAKINA_PERMISSIONS.verify)
  let material: string
  let scopeNote: string
  let receipt = ""
  if (scope === undefined) {
    material = `# Diff under review
\`\`\`diff
${input.diff}
\`\`\``
    scopeNote = ""
  } else if (scope.crossCutting === true) {
    material = `# Diff under review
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

/** The integration reviewer packet for a host-spawned subagent on the configured architect model. */
export function integrationBriefPacket(input: IntegrationPacketInput): string {
  return `You are the integration reviewer for plan ${input.plan.slug}, running as an isolated architect subagent. Judge, do not implement: do not edit source or plan records; diagnostic build/test artifacts are permitted in the host-isolated cache. Your working directory is the plan-branch checkout: ${input.worktree}.

${integrationCore(input)}`
}

/** Fresh, bounded delta-closure review after an incremental integration round: verifies the fix delta, every open finding and the cross-cutting interfaces and invariants it touches, without re-auditing previously accepted scopes. */
export function integrationFinalReviewPacket(
  input: Omit<IntegrationPacketInput, "diff" | "scopeNote">,
): string {
  return `You are the final integration reviewer for plan ${input.plan.slug}, running as a fresh isolated architect subagent. Judge, do not implement: no source, plan record, Git state or review-evidence writes; ignored diagnostic build output is permitted. Your working directory is the plan-branch checkout: ${input.worktree}.
This is the bounded closure review after an incremental delta round, not a fresh exhaustive audit. Verify the fix delta, every open finding, and the cross-cutting interfaces and invariants touched by the delta against actual source and host evidence. Do not re-audit unchanged scopes that prior independent reviews already accepted. Report an unrelated pre-existing observation as a REJECT finding with severity "minor": the host records an all-minor rejection as follow-ups in STATUS.md and the landing commit without blocking.

${integrationCore({
  ...input,
  scopeNote: `Delta-closure review: report blocking (${BLOCKING_SEVERITY_LABEL}) findings only for defects in the changed code or their joint interactions; unrelated pre-existing observations go in as minor findings only. Prior accepted scopes remain accepted evidence; verify that every open finding is resolved and that the delta does not violate a shared interface, invariant, state lifetime or teardown boundary.`,
})}`
}

/** Turn integration findings into an architect fix pass with bounded diagnostic execution. */
export function integrationFixPacket(
  findings: Finding[],
  round: number,
  worktree: string,
  toolCalling: ToolCalling,
): string {
  const list = findings.map(formatFinding).join("\n")
  return `Integration review round ${round} rejected the plan branch with these findings. Fix each one in the checkout: ${worktree} — finish all related edits, then report the files changed and the necessary proof output; as the architect, you may run heavy gates and shell diagnostics when needed:

${list}

${architectExecutionRules(toolCalling)}

Amendments recorded in the plan's ${PLAN_AUTHORIZATION_RECORD} are approved context; do not edit or revert plan records. Do NOT run git commands that write; the host commits.`
}

/** The reviewer packet for the whole diff of a task's change. */
export function taskReviewPacket(input: TaskReviewPacketInput): string {
  return reviewPacketTail(reviewBriefPacket(input), input)
}

/** The reviewer packet for one bounded scope of a task's change. */
export function taskScopePacket(input: TaskReviewPacketInput, scope: ReviewScopeInput): string {
  return reviewPacketTail(reviewScopePacket(input, scope), input)
}
