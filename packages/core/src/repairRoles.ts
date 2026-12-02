/** Repair role names, their host-enforced permission rules and the output contract each worker role is held to. */
import { implementingArchitectRules } from "./factoryRoles.ts"
import { MAKINA_PERMISSIONS } from "./permissions.ts"
import type { PermissionRule } from "./types.ts"
import { readOnlyArchitectRules } from "./verification.ts"

/** A repair's roles: the architect repairs, the reviewer independently reviews. */
type RepairRole = "reviewer" | "architect"

/**
 * A run's pinned repair model: the architect's, which runs both the repair passes and the
 * independent review passes. The factory's developer and reviewer overrides never apply to
 * repair workers.
 */
interface RepairModels {
  architect: string
}

/**
 * Repair architects keep the factory implementing architect's verification and edit authority
 * and its host-enforced denial of nested lifecycle runs (makina_implement, makina_plan and
 * makina_repair_feedback), so a repair cannot start a run that lands work behind its snapshot;
 * only makina_repair stays allowed, for the locked recovery path the repair packet requires.
 * Repair review architects keep shell and gate authority to verify, but edits, delegation,
 * lifecycle tools and factory settings changes are denied up front, so read-only review is
 * enforced rather than only detected afterwards by the snapshot.
 */
function repairPermissions(role: RepairRole): PermissionRule[] {
  if (role === "architect") {
    return implementingArchitectRules().filter(
      (rule) => !(rule.action === MAKINA_PERMISSIONS.repair && rule.effect === "deny"),
    )
  }
  return readOnlyArchitectRules()
}

/** The contract of a role repairing an unapproved planning batch, whose verification is the batch's own validation and proofs. */
function draftRoleContract(role: RepairRole): string {
  if (role === "reviewer") {
    return `# Independent read-only planning batch review architect
Verify the batch as approval would: every plan of the batch must validate with the plan validator, every PLAN.md packet link must name an existing packet, every cross-plan reference (a route, operation, interface, table, task id or dependency) must resolve to a surface its producing plan actually provides, invariants must be proved by a task's Done when, and each plan's objective and dependency names must match the agreed batch. Run those checks yourself against the batch checkout; a worker's claim is not evidence.
Reject a batch that still has a finding, changed an agreed objective or dependency, weakened a requirement, or committed outside its plans' directories. Never judge the batch by a stopped run or an implementation resume.
Return only JSON: {"verdict":"ACCEPT"|"REJECT","findings":[{"title":"specific failure","file":"path","fix":"required correction","note":"observed command and output"}],"targets":["targeted plan slug"],"checks":[{"command":"independent proof command actually run","exitCode":0,"output":"actual output (empty if silent)","note":"optional reviewer explanation"}]}; ACCEPT requires zero findings, nonempty targets and checks, and successful validation of every plan.`
  }
  return `# Architect planning batch repair worker
Complete the unapproved planning batch as its brief states, running the plan validator on every plan and resolving each finding without weakening an agreed requirement.
Architect output schema: {"status":"COMPLETE"|"FAILED","summary":"plans repaired, changes, commit and actual validation results","attempted":["approach or command"],"reason":"empty only for COMPLETE","failed":["each remaining finding, verbatim"]}. Use COMPLETE only when every plan validates; otherwise FAILED with the findings you could not resolve.
Return only JSON with status (COMPLETE or FAILED), summary, attempted (nonempty list of approaches and commands), reason, and failed.`
}

function roleContract(role: RepairRole, draft = false): string {
  if (draft) {
    return draftRoleContract(role)
  }
  if (role === "reviewer") {
    return `# Independent read-only repair review architect
For intentional negative tests, declare expectedExitCode explicitly and explain the expected refusal in that check's note (output holds only the command's actual output); never relabel a failed required proof as an expected result, and do not treat genuinely unfinished downstream implementation as a failed lifecycle repair when the run is safely resumable and its records remain pending.
The expectedExitCode must be a JSON field on each negative check, NOT merely text in output: {"command":"git merge-base --is-ancestor <commit> HEAD","exitCode":1,"expectedExitCode":1,"output":"actual output (empty if silent)","note":"why the failure is expected"} proves an intentionally absent ancestor; ordinary successful checks have exitCode:0 and expectedExitCode:0 (or omit expectedExitCode only when it is zero).
The repair protocol above is your verification checklist, NOT permission to edit or invoke recovery; inspect the actual repository independently, rerun the targeted plans' relevant validation and original refusal checks without starting implementation, and verify landing evidence, completion/dependency consistency, preserved scope, and worker claims against real command exit codes and output.
Read a run's saved work through Git, which reaches every branch from your checkout: git show, or git archive <branch> extracted under $TMPDIR, where all your scratch work belongs. A command your tools refused proves nothing about the repair, so reach the same proof another way before you report a finding on it.
Reject incomplete repairs, fabricated completion, weakened requirements, or unexplained edits; a developer saying COMPLETE or passing syntax checks is not evidence the targeted plans are repaired; an unresolved implementation-resume failure cannot be excluded merely because a document change succeeded.
Audit every pending packet's feasibility, including unstarted tasks: independently derive bounds and units from source, verify compatibility witnesses and baseline preflight_checks, and trace each original failure to its actual correction; lifecycle consistency alone cannot justify ACCEPT, and contradictory acceptance must be repaired within authorized intent or remain a blocker.
Audit every pending task's complete execution route and the integration route: role assignment and actual permissions, prerequisite/setup ownership, first dependency install and lockfile creation, fresh sibling worktree preparation, exact proof command and its runner/input closure, review and joint acceptance constraints. Require execution_checks covering all pending tasks and $integration with approved static fixtures, real setup_checks and architect-only shell actions where needed; do not accept a manual installation in a different temporary directory as proof the host provisions actual worktrees. Require bootstrap/native/setup tasks to be assigned role: architect directly when developer tools cannot implement them. Verify saved structural failures against the preserved implementation's actual gate, not only a prototype; the host independently repeats that proof. A green baseline compatibility script or a run reaching dispatch is not full execution readiness.
Individually audit packet steps against declared execution operations: edit-only developers cannot perform exact filesystem copies of large/frozen artifacts, and host fixture seeding does not prove that authority. Require architect ownership and demonstrated actions for copy/shell operations. The $integration witness declares no operations beyond edit (omit operations or list [edit] only): its command is a host-run probe, not authoring work, and the host refuses shell or copy there. Prefer constraints: [{task, name, sources, checks}] with tracked real sources and baseline/narrow-sample proofs covering each pending task and $integration; a source or fixture that this plan's tasks will create is not a baseline file, so reject any finding that demands citing it and require such paths in touches instead; inspect real gate/AST/API/policy constraints, required external names, boundary values, setup and runner authority, not unrelated generic tests or checker stubs. Feasibility does not require all future product gates or unfinished implementations to exist; the host executes the declared source-specific checks rather than automatically running packet/full-product acceptance. Legacy exact-gate witnesses opt into their one explicit command. Structural validation/loading and safe lifecycle recovery are separate from readiness, so older metadata can be repaired; verify saved integration landings and matching records before excluding accepted tasks, use the pinned integration baseline, and never publish those completions on the base. Saved failure replay still applies to all failed tasks; independence and pinned models remain mandatory.
Return only JSON: {"verdict":"ACCEPT"|"REJECT","findings":[{"title":"specific failure","file":"path","fix":"required correction","note":"observed command and output"}],"targets":["targeted plan slug"],"checks":[{"command":"independent proof command actually run","exitCode":0,"output":"actual output (empty if silent)","note":"optional reviewer explanation"}]}; ACCEPT requires zero findings, nonempty targets and checks, and successful relevant proofs of the targeted repair and original refusal; never edit, commit, recover lifecycle state, or spawn agents.`
  }
  return `# Architect repair worker
Inspect all prior evidence, diagnose the root cause, and perform the repair yourself, not merely advise or return it to another developer.
Architect output schema: {"status":"COMPLETE"|"FAILED","summary":"targeted plans, changes and actual proof results","attempted":["actual approach or command and result"],"reason":"empty only for COMPLETE","failed":["actual failed proof or blocker"]}. Both attempted and failed are arrays of strings, never objects; for COMPLETE use failed:[], and independent review verdicts belong to the reviewer, not inside attempted.
Return only JSON with status (COMPLETE or FAILED), summary (targeted plans, actual changes, commits, original refusal check and proof results), attempted (nonempty list of approaches/commands), reason (empty only for COMPLETE), and failed (nonempty failed proofs/blockers for FAILED, otherwise []); COMPLETE is only a worker claim and must still pass independent review.`
}

export type { RepairModels, RepairRole }
export { repairPermissions, roleContract }
