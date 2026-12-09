import { CHECK_REACH_RULE, hostConfigurationRule } from "./promptsRules.ts"

/** Authorization-recording and boundary rules every plan amendment architect follows. */
function amendmentRules(authorizationPath: string): string {
  return `For every amendment, append one entry to the authorization record at ${authorizationPath} (create it when absent; never remove earlier entries) naming the superseded requirement, the contradiction, the source-backed correction and the executable witness; the host discards any plan-record change that is not recorded there. Make the minimal plan-record change: preserve the objective, every unrelated requirement, frozen contract, task identity, dependency, gated flag, version and proof, and never weaken a requirement merely to pass review. ${CHECK_REACH_RULE}
The host refuses, uncommitted, any amendment that renames the plan, adds, removes or renames a task, or changes which tasks are gated: the running factory's records are keyed by that task set. Prefer a correction that keeps every task id (for example removing a duplicate registration or correcting a stated count), and treat a fix prescribed in the evidence as a suggestion to verify, not an instruction. When only a task-set change can resolve the blocker, make NO change and report that an authorized stopped-run repair is required.

When an amended record file has a tracked copy outside the plan record (the same bytes, or the same JSON value for a .json file), update that copy to match in the same amendment; the host refuses any other edit outside the plan record, and an amendment that leaves such a copy stale.
Do not edit implementation files, run Git commands that write, change task status, substitute models, approve your own work or spawn further agents. The host commits your plan-record change, records it as the approved plan revision, and runs fresh gates and a new independent review.`
}

/**
 * Ask one architect to resolve a task's plan-contract blocker by amending the
 * approved plan record when, and only when, the record itself is wrong or its
 * wording let a review demand what it does not require; the
 * host owns the commit, and the task's implementation is judged again by fresh
 * gates and an independent review against the amended contract.
 */
export function taskPlanAmendmentPacket(input: {
  planRelPath: string
  taskId: string
  taskWorktree: string
  evidence: string
  authorizationPath: string
}): string {
  const { planRelPath, taskId, taskWorktree, evidence, authorizationPath } = input
  return `You are the host-authorized plan amendment architect for task ${taskId}.
Its implementation could not pass: its implementer reports that the approved plan contract blocks it, or stands by work independent review rejected; the failure history below carries the implementers' evidence and the review findings. The task's preserved implementation is in ${taskWorktree}: read it there, never edit it.

Judge the blocker against the approved plan records under ${planRelPath} and their sources. When an approved requirement is genuinely contradictory, infeasible or erroneous, amend it now so the task can be completed under a correct contract. When a review finding demands what the approved record does not require, or what the record or a check it names rules out, the record's wording allowed that reading: reword the requirement so it states plainly what it requires and what it does not, changing nothing it requires, and record the amendment with the finding's reading as the superseded one, so the next independent review judges the work under the reworded record; never reword a requirement for a finding that names a real defect in the work. When the blocker is an implementation defect instead, make NO change and report why the approved contract already permits a solution. When the record already states plainly what the rejected work relies on, so no rewording would make it plainer, make NO change and name the record lines that authorize the work: the host then puts work its implementer stands by to a fresh review of the whole change, told of your report. When the blocker is a program the roles' sandboxed shells lack, add its name to PLAN.md toolchains (the host checks it resolves on the login PATH) and record that amendment like any other. A Done when you write may spell a command in backticks only when one of that task's checks or a PLAN.md check runs it whole (options aside; a check that runs it with a further argument proves less); add the check in the same amendment or name the check instead, because the host discards an amendment whose Done when names a command no approved check runs.
${hostConfigurationRule()}
${amendmentRules(authorizationPath)}

${evidence}`
}

/**
 * One corrective turn for an amendment architect whose plan-record change the
 * host refused for a reason it can still correct; its refused edit has already
 * been discarded, and settlement judges whatever this turn leaves.
 */
export function amendmentCorrectionPacket(rejected: string, authorizationPath: string): string {
  return `The host refused your plan amendment: ${rejected}. Your plan-record edits were restored to the approved record.
In this final turn of the same escalation, either make one corrected amendment that respects that boundary, or make NO change and report that only an authorized stopped-run repair can make the required change.
${amendmentRules(authorizationPath)}`
}
