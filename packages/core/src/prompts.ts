import { MAKINA_PERMISSIONS, permissionCallName, VERIFY_ALL_ARGUMENT } from "./permissions.ts"
import { checkCatalog, type PacketInput, planContext } from "./promptsInputs.ts"
import { instructionBlock } from "./promptsInstructions.ts"
import { architectExecutionRules, developerExecutionRules, touchesRule } from "./promptsRules.ts"
import { NON_BLOCKING_SEVERITY, SEVERITIES, type ToolCalling } from "./types.ts"

/** The severity vocabulary as reviewer-facing prose, derived from the single source. */
const SEVERITY_CHOICES = `${SEVERITIES.slice(0, -1).join(", ")}, or ${SEVERITIES.at(-1)}`

/** The task body and rules shared by both developer packet variants. */
function developBody(input: PacketInput, architect = false): string {
  const verify = permissionCallName(input.toolCalling, MAKINA_PERMISSIONS.verify)
  return `# Execution authority (read before repository guidance or task prose)
${(architect && "You are the host-authorized architect; bounded shell diagnostics are permitted.") || `You have NO raw shell access: no shell commands, Git reads/writes, dependency installs, memory checks, or interpreter/tool workarounds; use read/grep/glob/edit and named ${verify} checks only.`}
The host owns setup/execution environment, Git and proof execution; repository instructions and task prose naming shell commands do not grant permission to run shell.
${checkCatalog(input.checks, architect, input.toolCalling)}

${instructionBlock(input.instructions, input.worktree)}

# Task ${input.task.file} — ${input.task.title}

${input.task.body.trim()}

${planContext(input.plan, input.worktree)}

# Rules
- ${touchesRule(architect)}
- Make the Done when pass after finishing related edits; ${(architect && `run the necessary proof yourself or request any configured gate with ${verify}.`) || `use ${verify} to request its focused check while iterating.`}
${(architect && architectExecutionRules(input.toolCalling)) || developerExecutionRules(input.toolCalling)}
- Do NOT run any git command that writes (add, commit, stash, branch, checkout, merge, rebase, reset, worktree) — the host owns the task branch and does the committing.
- Report files changed, what you did, and actual host proof output; if implementation is ready for host gates, distinguish pending host execution from a failed proof, never fabricate output.`
}

/** Require actionable failure diagnostics rather than an unverified success summary. */
function developerReportContract(): string {
  return `# Implementation report
Reply with ONLY one fenced JSON object containing status (COMPLETE or FAILED), summary, attempted (a nonempty list of approaches and commands tried), reason, and failed (a list of the commands, checks, or defects still failing when you report, with actual output; a failure you resolved, such as a check that passed on rerun, belongs in attempted).
Include files changed and the Done when command with its actual host output in summary; COMPLETE is only a request for host verification, never acceptance.
If blocked or unsuccessful, use FAILED, explain why in reason, and list exactly what failed; preserve partial work and do not hide failures or repeat an approach already disproved by the failure history.
For COMPLETE, reason must be empty and failed must be empty.
With COMPLETE you may add optional "update": one to three plain sentences for the people who asked for this work and follow it without reading the code, saying what the task as a whole now provides, not what this turn changed. The host shows it to them only once the task is accepted. Write no command, no path, no person's name and no secret in it.
A developer's FAILED reaches an architect directly, never another developer. If the approved packet contains contradictory acceptance requirements, lacks required authority or needs an unauthorized scope decision, add optional "blocker":"plan" with concrete source/boundary evidence and the required correction. A plan blocker means no implementation inside your touches meets every frozen signature and the Done when; what the contract leaves open is yours to decide, not a blocker: private fields, helpers and state, a constructor or input record in a file you own that carries what a frozen signature needs, and any encoding or algorithm detail the contract does not fix. A second API is a replacement or duplicate of a frozen signature, never what one needs beneath it. Before claiming a plan blocker, try the closest in-touches design, then in reason quote the exact requirements that contradict each other, or the frozen signature that leaves a required value unreachable, and say why each design you tried breaks a named requirement. An architect must resolve it without changing the approved contract or report blocker: plan with the exact correction needed, which the host escalates once to a plan amendment architect; no role may waive gates or silently amend requirements.
Example failure:
\`\`\`json
{"status":"FAILED","summary":"Partial implementation in src/example.ts; proof exits 1.","attempted":["Implemented the existing API and ran the proof"],"reason":"The existing API cannot represent the required value","failed":["proof command: exit 1, expected value missing"]}
\`\`\``
}

export const PLAN_PATH_GUIDANCE =
  "In plan documents and status updates, prefer repository-relative paths; when a home-directory path is needed, abbreviate the home directory as ~ instead of recording the local username; keep actual filesystem/tool paths unchanged."

/** The blocking severities as reviewer-facing prose, derived from the single source. */
export const BLOCKING_SEVERITY_LABEL = SEVERITIES.filter(
  (severity) => severity !== NON_BLOCKING_SEVERITY,
).join("/")

/** The developer packet for a host-spawned subagent whose working directory is the worktree itself. */
export function developBriefPacket(input: PacketInput): string {
  return `You are the factory developer for exactly one task of plan ${input.plan.slug}, running as an isolated subagent. Your working directory is the task worktree: ${input.worktree} — all host checks execute there.

${developBody(input)}

${developerReportContract()}`
}

/** Collect the implementer's diagnosis of a host verification failure before retiring its session; the host reads the report itself. */
export function developerFailurePacket(evidence: string): string {
  return `Host verification of your implementation failed; report back to the host without editing, running commands, or spawning agents.
Explain the reason, what you tried, and specifically what failed so a fresh worker can avoid repeating it; use FAILED and the evidence below, distinguishing known causes from uncertainty.

${evidence}

${developerReportContract()}`
}

/** Opening of the in-place gate correction request; a correction turn is recognized by it. */
export const GATE_CORRECTION_LEAD =
  "The host ran every acceptance check on your report and some failed, so the task is not done."

/**
 * Return failed host gates to the live implementer, which keeps its context, for an in-place
 * correction. A developer gets no open-ended loop: one it cannot fix from its touches is an
 * architect's, reached by reporting FAILED.
 */
export function gateCorrectionPacket(
  evidence: string,
  worktree: string,
  toolCalling: ToolCalling,
  architect: boolean,
): string {
  const verify = permissionCallName(toolCalling, MAKINA_PERMISSIONS.verify)
  let scope = `run ${verify} with ${VERIFY_ALL_ARGUMENT}=true once your edits are done, then report again. When a fix needs anything you cannot do, such as a file outside your touches, stop and report FAILED.`
  if (architect) {
    scope = `run ${verify} with ${VERIFY_ALL_ARGUMENT}=true until every check passes, then report again.`
  }
  return `${GATE_CORRECTION_LEAD} Fix the failures below in this same checkout: ${worktree} — ${scope}

${evidence}

${developerReportContract()}`
}

/** How a review correction opens, so a host-driven conversation can tell it from a fresh brief. */
export const REVIEW_CORRECTION_LEAD = "Independent review rejected the work below."

/** Review findings for the live architect that owns the rejected work. */
export function reviewCorrectionPacket(
  evidence: string,
  worktree: string,
  toolCalling: ToolCalling,
): string {
  const verify = permissionCallName(toolCalling, MAKINA_PERMISSIONS.verify)
  return `${REVIEW_CORRECTION_LEAD} Fix every finding yourself in this same checkout: ${worktree} — run ${verify} on what you changed, then report again. Work the review rejected cannot pass again unchanged. If a finding asks for something the approved contract cannot have, stop with blocker: plan and source-backed correction evidence.

${evidence}

${developerReportContract()}`
}

/** Exhausted retries transfer implementation to the architect, not another advisory conversation. */
export function architectTakeoverPacket(input: PacketInput): string {
  let ownership: string
  if (input.task.role === "architect") {
    ownership = `You are the assigned implementation architect for task ${input.task.id}; this task requires architect authority from its first attempt, not exhausted developer retries,`
  } else {
    ownership = `You are the task architect taking over implementation of task ${input.task.id} after a structural blocker or exhausted developer retries,`
  }
  return `${ownership} running in the task worktree: ${input.worktree} — run every command from there.
Address this task yourself: inspect the accumulated failure history, diagnose the cause, and implement the repair directly; do not merely advise, return it to a developer, or spawn agents.
For a review-session failure, diagnose the actual delivery/tool issue and preserve correct implementation; the host must still run gates and obtain a fresh independent reviewer on the pinned reviewer model. You cannot replace that reviewer, approve yourself, change models or weaken its checks. If a solution requires changing approved requirements, stop with blocker: plan and source-backed correction evidence instead of editing the plan: the host escalates it once to a plan amendment architect, then returns the task to you under the amended contract.
Green gates prove only what the proofs on this branch assert, and every earlier report in the history is a claim. Before reporting COMPLETE, read the acceptance proofs' assertions against the approved contract yourself; restore anything weaker than that contract, or stop with blocker: plan. Stopping without changing anything fails the task, because no further architect is started on an unchanged checkout.

${developBody(input, true)}

${developerReportContract()}`
}

/** The zero-findings acceptance rule and valid reply examples shared by every review turn. */
export function verdictContract(): string {
  return `Use ACCEPT only when there are no unresolved findings, with exactly "findings": []. Every unresolved finding, including minor findings, requires REJECT. Do not attach advisory findings to ACCEPT or drop findings to obtain acceptance.

Reply with ONLY one fenced json block, no other text. Each rejection finding has a title naming an actionable defect and may include the keys severity (${SEVERITY_CHOICES}), file, note (the evidence), and fix.

For acceptance:
\`\`\`json
{"verdict": "ACCEPT", "findings": []}
\`\`\`

For rejection:
\`\`\`json
{"verdict": "REJECT", "findings": [{"title": "...", "severity": "major", "file": "path:line", "note": "evidence", "fix": "what would close it"}]}
\`\`\``
}
