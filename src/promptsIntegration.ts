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
import type { Finding, ToolCalling } from "./types.ts"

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

/** The reviewer packet for a host-spawned read-only subagent on the configured reviewer model. */
export function reviewBriefPacket(input: ReviewPacketInput): string {
  const verify = permissionCallName(input.toolCalling, MAKINA_PERMISSIONS.verify)
  return `You are the factory reviewer for one task packet, running as an isolated subagent. Judge, do not build: you cannot modify the working tree (edit is denied), and raw shell is denied; read/search and request named ${verify} checks only. Your working directory is the task worktree: ${input.root}.

${instructionBlock(input.instructions, input.root)}

# Task ${input.task.file} — ${input.task.title}
Done when (prove without weakening it, using approved checks or host evidence): ${input.task.doneWhen}

# Approved task packet
${input.task.body.trim()}

${planContext(input.plan, input.root)}

# Diff under review
\`\`\`diff
${input.diff}
\`\`\`

Verify: the change is what the packet asked, instruction conventions hold, no collateral edits, and the task-scoped Done when has supporting host proof for this checkout. A failing or unproved task proof is a REJECT. Also verify the change against the frozen plan records this task depends on; a task-scoped proof does not excuse a contract, boundary or documented-behavior contradiction. Host gate evidence covers every gate this task is accepted against, plan-wide gates included; a failure the evidence marks pre-existing also fails on the task's base and is not a task finding. Architect/developer summaries are not host proof. Do not invent stylistic findings; contract and boundary contradictions are not stylistic.

${reviewExecutionRules(input.toolCalling)}

${verdictContract()}`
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
