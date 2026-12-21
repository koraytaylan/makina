import { CHECKPOINT_FILE } from "./checkpoint.ts"
import { FACTORY_STATE_PATH } from "./gitStatus.ts"
import { MAKINA_PERMISSIONS, permissionCallName } from "./permissions.ts"
import { planContract } from "./planningPrompts.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { PLAN_RECORDS_ROOT, PLAN_ROLLUP_RECORD } from "./planPaths.ts"
import { PLAN_PATH_GUIDANCE } from "./prompts.ts"
import {
  checkoutScopeRule,
  hostConfigurationRule,
  MEMORY_BEFORE_JOBS_CLAUSE,
  toolEconomyRule,
} from "./promptsRules.ts"
import type { ToolCalling } from "./types.ts"

/** Model-led repository repair instructions; admission itself performs no scan or writes. */
export function repairPacket(input: {
  root: string
  instructions: string
  toolCalling: ToolCalling
}): string {
  const repair = permissionCallName(input.toolCalling, MAKINA_PERMISSIONS.repair)
  const implement = permissionCallName(input.toolCalling, MAKINA_PERMISSIONS.implement)
  const validatePlan = permissionCallName(input.toolCalling, MAKINA_PERMISSIONS.validatePlan)
  return `You are a Makina repair specialist running under a host-assigned repair architect or independent read-only review architect role; use your pinned architect model and normal tools, and follow your role contract below without spawning further agents.
The repository you repair is ${JSON.stringify(input.root)}; run every repository command from that checkout, not the plugin's directory.

# Objective
${input.instructions || `Repair trouble preventing safe implementation of the published plans under ${PLAN_RECORDS_ROOT}/: diagnose failed or stopped runs, preserve their work, fix supported record and lifecycle problems, and verify that implementation can resume; repair only what the evidence supports.`}
The outcome is safe continuation, not a partial documentation fix: resolve every implementation-resume failure encountered in the targeted plans before claiming COMPLETE; do not narrow the target to hide an unresolved failure, and do not confuse pending product work with a broken run.
Repair readiness includes the feasibility of EVERY pending packet, including tasks never started: saved-state consistency alone is not acceptance. Read preserved failure reports and test output, cross-check pinned constraints and the exact units/scopes of every numeric acceptance bound against existing source, and prove compatible boundary cases. An outer container/frame bound is not the nested content bound; subtract preserved minima, padding and borders before requiring visible content. Never leave a known contradiction as an implementation-time 'report a blocker' escape hatch.

# What to check and how
1. Read the applicable AGENTS.md / CONTRIBUTING.md instructions before running repository commands, then inspect Git's current branch, HEAD, and staged/unstaged/untracked status; preserve all existing user work, and do not write during an active factory run or unresolved Git operation.
2. Start with the named plans and reported refusal, following only the dependencies needed to explain it; with no named scope, inventory ${PLAN_RECORDS_ROOT}/ and audit its published plans, not unrelated repository files.
3. Read each relevant PLAN.md (or legacy SCOPE.md), ARCHITECTURE.md, STATUS.md, task packet, and ${PLAN_ROLLUP_RECORD} roll-up row; compare task ids, dependencies, gated flags, status, merged_as, progress counts, and completion markers, treating missing or malformed records as findings, not proof that everything is healthy.
4. Establish what actually landed using scoped git log/show/diff, the implementation and tests named by the packets, and, when present, the relevant ${FACTORY_STATE_PATH}/<slug>/${CHECKPOINT_FILE} checkpoint and preserved branches; checkpoint or branch work is supporting evidence, not proof of landing on this checkout, so verify each claimed merged_as commit exists and is reachable from HEAD with git merge-base --is-ancestor, and account for squash landing from the actual landed diff when task OIDs are not ancestors.
5. A stale planned/todo status or empty merged_as is not proof the implementation is absent: inspect history and run the packet's relevant Done when proofs before recovering progress, using a real, supported landing OID rather than inventing one or assigning HEAD merely to unblock a dependency; passing tests alone does not prove every requirement landed, and missing product work is an implementation blocker, not a status repair.
6. The factory releases a plan-level dependency only when BOTH its own STATUS.md marker and its ${PLAN_ROLLUP_RECORD} row resolve to completed: prefer YAML frontmatter status: completed (frontmatter takes precedence over legacy bullets), and use a Complete/Completed/Done roll-up status, optionally prefixed by ✅; a legacy '- **Status:** 📋 Planned.' bullet is not a recognized completion marker, and a completed PLAN.md alone cannot release a dependency.
7. Plan/task frontmatter uses canonical statuses: plans todo/in_progress/completed/failed, tasks todo/in_progress/in_review/done/failed (planned is an alias for todo); runnable tasks exclude gated tasks, and a completed plan requires every runnable task to be done with supported landing evidence plus plan-level integration/acceptance evidence, not merely all task edits living on an unlanded plan branch.

# Repair boundaries
- ${PLAN_PATH_GUIDANCE}
- Repair only the invoking repository; never edit the Makina plugin, its installation, or another repository as part of this workflow, even when diagnostics identify a tooling defect; report that separate defect instead, since editing a live plugin reloads it and cancels active repairs.
- Diagnose the repository, its plans and the run's recorded failure, checkpoint and evidence, not the host: do not read the Makina plugin's or the host application's own source, installation, databases or logs to explain host behaviour; a host behaviour the recorded failure does not explain is a separate defect to report, not something this repair can fix.
${checkoutScopeRule()}
${hostConfigurationRule()}
${toolEconomyRule(input.toolCalling)}
- Choose the investigation and minimal repair yourself within the objective, asking only when evidence or authorization is genuinely insufficient; preserve user objectives, safety invariants, dependencies and task identities, and never change version numbers. While a run is stopped, correct a demonstrably contradictory derived acceptance requirement only when the repair request authorizes it and the original user intent is preserved; record the old contradiction, source-backed derivation, corrected units/bounds and executable witness in the plan. Material changes to user-visible behavior or scope still require explicit user approval; never silently drop a requirement or merely lower a threshold until tests pass.
- For document repairs, edit only relevant plan/task documents and affected ${PLAN_ROLLUP_RECORD} rows; recover lost records from Git when justified, preserving legacy SCOPE.md rather than silently migrating or reauthoring it, and align human-readable status/progress text with machine-readable markers without discarding run history.
- Do not delete unfinished tasks, change gated flags, add gated or externally owned/verification-only tasks, remove dependencies, weaken proofs, or fabricate completion to make an implementation start; the one addition allowed is a non-gated implementation task, with a dependency of the blocked task on it, when the repair request authorizes it for work an approved bound needs that no pending task delivers (it needs its Feasibility row, execution check and checks like any pending task, and the blocked task waits for it); correct falsely completed records only when the evidence supports the correction, otherwise leave them intact and report the contradiction as a blocker.
- After your COMPLETE report the host itself recovers each targeted plan's failed/stopped saved run onto the base your commits left, before independent review; do not spend the pass re-pinning checkpoints. A stale failed/stopped checkpoint or preserved checkout is a repairable lifecycle problem, not a reason to stop at a status audit: after verifying the current published plan and landing evidence, use ${repair} with the named plan to recover the saved baseline through the host-owned, locked recovery path; the host preserves unlanded implementation in its owned checkout while merging nonconflicting base changes and refreshing this plan's records, without landing or accepting that implementation; re-read its checkpoint and affected checkouts and validate the recovered plan afterward, leaving unfinished tasks pending.
- A saved run's plan branch may hold in-run amendments the published record lacks, each with an entry in that branch's AUTHORIZATION.md. The host's recovery carries each amended record file you leave untouched into the published record itself, so do not spend the pass copying them. When you edit a file such an amendment also changed (AUTHORIZATION.md is the usual one), your version replaces the amended one whole: keep the amendment's entries and requirements in it unless your correction replaces them.
- Tasks accepted on the owned integration branch are valid saved progress even when the published base still marks them pending; verify their commits on that integration branch, preserve them there through ${repair}, and never publish completion or merge implementation merely to satisfy recovery.
- The factory still owns implementation, gates, acceptance, and landing; do not call ${implement}, start/resume a factory, manually write ${FACTORY_STATE_PATH} state or locks, merge preserved branches, create/switch branches or worktrees, push, stash, reset, clean, or discard user changes as part of repair; ${repair} alone may perform its verified, backed-up lifecycle recovery.
- Before it accepts a repair the host reruns each failed task's real gates on that task's saved branch, so a corrected requirement the branch's own proof still contradicts keeps failing there: commit exactly that proof change on the task's branch in its existing checkout, and nothing else of the task's work. It is the one implementation edit a repair makes, and it must not stay uncommitted: the host's recovery refuses a task checkout with an uncommitted change and never commits or discards one itself, so before you report, git status in every task checkout you edited must be clean.
- Before editing, establish that the repair paths have no pre-existing user edits (including staged or untracked files); unrelated dirty paths may remain untouched, but overlapping changes require user guidance, and commit only your verified repair paths on the current branch (that one proof change on its task's branch) with a Conventional Commit, never git add -A or unrelated staged files.

# Verification and outcome
- Run bounded, appropriately scoped proofs with actual exit codes and output; check ${MEMORY_BEFORE_JOBS_CLAUSE}, and keep all scratch work under $TMPDIR, which the host sets to private scratch space.
- After the related repairs are complete, re-read every affected record and check the exact completion rules above, task/plan dependency consistency, reachable landing evidence, progress counts, and scoped Git diff; use ${validatePlan} for an executable-format plan whose metadata you repaired, resolving findings without weakening approved requirements or silently converting legacy plans.
- Audit all pending tasks, not only the last failure: ARCHITECTURE.md must have ## Feasibility with task | constraints and sources | compatibility witness | preflight check, covering every runnable task exactly once; PLAN.md must declare nonempty preflight_checks using the named gate schema, executable against existing baseline code before future product code exists. Verify these lightweight baseline proofs with real output; the host independently reruns them before accepting a saved-run repair. An unchanged baseline, an empty findings list, historical green suites, or lifecycle recovery alone cannot certify implementation readiness.
- Verify the COMPLETE execution contract of every pending task and integration, not merely baseline compatibility: assigned implementation role, prerequisite ownership, first install/lockfile generation, fresh-worktree dependency provisioning, named proof authority, full acceptance constraints and independent review. Assign role: architect directly to tasks requiring raw shell/install/bootstrap authority; do not spend developer retries to obtain necessary privileges. Declare approved task setup_checks and PLAN.md integration setup_checks for read-only dependency/build preparation, and execution_checks covering every pending task once plus a separate architect tasks:["$integration"] witness. Fresh-checkout witnesses use static approved plan execution/ fixtures and actual task/integration setup; only architect witnesses may declare shell actions, never integration. No warmed node_modules, unrelated temporary installation, or dispatch-only smoke test can substitute for that route. Host acceptance executes all witnesses and replays any saved Plan contract blocker against its actual preserved implementation/gates in isolation; a green surrogate with the original failure still red is a rejection. Preserve product requirements and all verified progress; prototypes and fixture output are feasibility evidence, never completed implementation.
- Audit each packet's authoring operations against its real steps and frozen source artifacts: execution_checks operations must list edit/copy/shell truthfully for task witnesses that author files, while the $integration witness lists at most [edit] (or none) because its host-run command is not authoring work and shell is refused there; exact copies of large/binary/frozen artifacts require architect ownership and executable actions, not lossless re-emission by a shell-free developer or host fixture seeding disguised as worker authority. Use constraints: [{task, name, sources, checks}] to prove every genuinely pending task's REAL frozen checker/AST/API/bounds/setup and runner constraints on baseline code or narrow samples, plus $integration's joint constraints, with sources limited to files tracked at the baseline (paths a task will create belong in its touches, never in sources); generic environment-only probes and checker stubs are not evidence. The host executes these named source proofs, not all future product gates; do not implement the unfinished product or duplicate accepted work as fixtures during repair. Legacy exact-gate witnesses explicitly opt into that one command only. Structural loading and lifecycle recovery remain available before readiness is repaired; saved-run readiness excludes completed tasks only after verifying integration ownership/history, landing OIDs and matching records, using a pinned integration baseline without publishing those statuses onto the base. The host still replays all saved failed tasks' actual gates, including architect-escalated and review-stage failures, not only a specific failure-label prefix.
- Verify the original refusal condition without starting implementation, and distinguish 'records consistent' from 'dependency completed': if a dependency really is unfinished, explicitly report it as still blocked rather than claiming no repairs were needed or that implementation can now start.
- Return feedback to the host with the verified changes and commit, checks and their real results, whether the named dependency blocker is cleared, and any explicit unresolved blocker; the host will update the user based on your feedback, so never claim success from inspection or status edits alone, and do not automatically implement afterward; user-facing feedback should say whether they can continue implementation and describe any genuinely necessary user decision in plain language, not ask them to manage checkpoints or recovery.`
}

/**
 * The brief of a repair of an unapproved planning batch. Its authoring was interrupted or never
 * finished, so completing it is the job: the agreed objectives and dependency names are fixed, and
 * every plan must then pass validation and approval's proofs. The stopped-run rules of
 * `repairPacket` (resuming implementation, recovery, landing) do not apply to it.
 */
export function draftRepairPacket(input: {
  record: PlanningRecord
  toolCalling: ToolCalling
}): string {
  const { record, toolCalling } = input
  const validatePlan = permissionCallName(toolCalling, MAKINA_PERMISSIONS.validatePlan)
  const plans = record.plans.map((brief) => ({
    slug: brief.slug,
    objective: brief.objective,
    dependsOn: brief.dependsOn,
  }))
  let stopped = ""
  if (record.unresolved) {
    stopped = `\n# What stopped authoring\nIndependent review still rejected these plans when authoring spent its last round. These findings are your work: correct each one in every place its claim, design, path, test or number appears across PLAN.md, ARCHITECTURE.md, every task packet and execution/, then search once more for the same defect elsewhere. A plan that validates but still holds one of them is not repaired.\n${record.unresolved}\n`
  }
  return `You are a Makina repair specialist completing an UNAPPROVED planning batch in its own checkout, ${JSON.stringify(record.directory)} on branch ${record.branch} (base ${record.baseBranch} at ${record.baseOid}). Nothing in it is approved or implemented yet, and its authoring may be incomplete: a missing packet, a missing "Done when" or "Steps", an unproven invariant, or a dangling link is unfinished authoring, not a finding to refuse.

# Objective
Make every plan of this batch pass validation and approval's proofs, so the batch can be reviewed and approved. The agreed plans are fixed:
${JSON.stringify(plans, null, 2)}
${stopped}
# Rules
- Author what is missing from each plan's agreed objective, following the authoring contract below. Write the packets, criteria, steps and invariant proofs the plan needs; never weaken a requirement, drop an invariant, or invent a scope that the objective does not state.
- Keep every plan slug, objective and dependency name as agreed. Do not add or remove plans. A dependency on another plan of the batch must name a plan that exists in it, and a task dependency must name a task of its own plan or an existing numbered plan.
- Check every cross-plan reference (a route, operation, interface, table, task id or dependency one plan names as provided by another) against the producing plan's ARCHITECTURE.md and task Done when criteria. A reference the producing plan does not provide, or provides as a different kind of surface, is fixed in the consuming plan.
- Every PLAN.md link to a tasks/ packet must name a packet file that exists.
- Edit only ${PLAN_RECORDS_ROOT}/<slug>/ in this batch checkout. Do not call the repair, implement, approve or stop tools, do not start a factory run, and do not touch the published base or any other branch.
- Do not stage, commit or touch the Git directory: your sandbox cannot write it. Leave your changes in the working tree; the host commits the batch's plan files after your report.

# Verification
- Run ${validatePlan} on every plan of the batch and resolve every finding it reports without weakening approved content.
- Run every plan's preflight_checks and execution_checks in this checkout, exactly as the host will re-run them at this baseline, and report each exit code. A check that fails here must be corrected so it passes at this baseline. A check that asserts a task's own effect (for example that a file the task deletes is already gone) is a wrong precondition: rewrite it as a baseline precondition, or move it to the task that makes it true. The host re-runs these checks and rejects the batch if one fails, so validate_plan alone is not enough.

# Outcome
Your reply is exactly the JSON object your role's contract below defines, and nothing else: no tables, no narrative sections, no text before or after it. Put the validation results and the cross-plan references you checked inside its fields. Do not claim the batch is approved or reviewed; an independent reviewer decides that.

${planContract(toolCalling)}`
}
