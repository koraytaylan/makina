import { APPROVAL_LANDING } from "./approvalWording.ts"
import { PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import { APPROVE_COMMAND_NAME, PLAN_COMMAND_NAME, SUMMARY_COMMAND_NAME } from "./commandText.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { MAKINA_PERMISSIONS, permissionCallName } from "./permissions.ts"
import type { DiscoveryOptions } from "./planningProposal.ts"
import {
  MAX_DECISION_HEADER_CHARACTERS,
  MAX_DECISION_OPTIONS,
  MAX_PLANNING_DECISIONS,
  MIN_DECISION_OPTIONS,
} from "./planningQuestion.ts"
import type { PlanBrief, PlanningRecord } from "./planningTypes.ts"
import {
  CHECK_REACH_RULE,
  DONE_WHEN_RULE,
  hostConfigurationRule,
  PREFLIGHT_SETUP_RULE,
} from "./promptsRules.ts"
import type { PromptAttachments } from "./sessions.ts"
import type { Gate, ToolCalling } from "./types.ts"

/** Keep attachment identities, dropping mention offsets invalidated by role-prompt rewriting. */
function planningAttachments(input: PromptAttachments = {}): PromptAttachments {
  return {
    files: input.files?.map((file) => ({ ...file, mention: undefined })),
    skills: input.skills?.map((skill) => ({ ...skill, mention: undefined })),
    agents: input.agents?.map((agent) => ({ ...agent, mention: undefined })),
  }
}

/**
 * The Code Mode call of the planning tool both rules show, with its arguments as the prompt writes
 * them: the explicit return is what makes the call's value, not an unreturned one, the outcome.
 */
function returnedPlanCall(toolCalling: ToolCalling, args: string): string {
  return `return await ${permissionCallName(toolCalling, MAKINA_PERMISSIONS.plan)}(${args})`
}

/**
 * The Code Mode null rule both hosts' planning prompts state: an unreturned outer result is not a
 * factory failure, so the model re-issues the call with an explicit return.
 */
const CODE_MODE_NULL_RULE =
  "A `null` or empty outer result means the tool value was not returned, not that planning or the factory failed; re-issue the same call with an explicit return and use the host activity message as the authoritative outcome. Never report a missing tool result as a factory failure."

/** The host-specific sentence on how the model calls the planning tool, in its tool description. */
function planToolCallingNote(toolCalling: ToolCalling): string {
  if (toolCalling === "direct") {
    return "Call it directly with its arguments; a failed result is a planning failure."
  }
  return `Call it as \`${returnedPlanCall(toolCalling, "...")}\` in Code Mode. ${CODE_MODE_NULL_RULE}`
}

/** The results both hosts' relay steps hand back to the user, in the order the relay names them. */
const RELAYED_ITEMS = "the verified branch, plan summaries, review outcome"

/** The relay step: both hosts register the dashboard and approval commands it names. */
function relayStep(): string {
  return `Relay ${RELAYED_ITEMS}, and /${SUMMARY_COMMAND_NAME} dashboard and /${APPROVE_COMMAND_NAME} commands here.`
}

/** The sentence that makes a failed planning result a blocker; stated once per coordinator. */
const FAILED_RESULT_BLOCKER_RULE =
  "a failed tool result is a blocker, not success or a reason for blind retries"

/**
 * The end of relay step five: the direct host states the blocker rule in its calling rule instead,
 * so the coordinator never carries it twice.
 */
function relayFailureClause(toolCalling: ToolCalling): string {
  if (toolCalling === "direct") {
    return "."
  }
  return `; ${FAILED_RESULT_BLOCKER_RULE}.`
}

/** The host-specific rule on calling the planning tool, given to the main-chat orchestrator. */
function planCallingRule(toolCalling: ToolCalling): string {
  if (toolCalling === "direct") {
    return `Call the planning tool directly with its arguments; ${FAILED_RESULT_BLOCKER_RULE}.`
  }
  return `Code Mode rule: call the planning tool as \`${returnedPlanCall(toolCalling, "{...}")}\`. ${CODE_MODE_NULL_RULE}`
}

/** Persistent main-chat role contract, admitted with the original command and attachments. */
function planningCoordinator(objective: string, toolCalling: ToolCalling): string {
  const plan = permissionCallName(toolCalling, MAKINA_PERMISSIONS.plan)
  return `/${PLAN_COMMAND_NAME} ${objective}

You are now the planning orchestrator IN THIS MAIN CONVERSATION; do not spawn an orchestrator child or author plan/task details yourself.
1. Acknowledge the goal here, then perform preflight YOURSELF: read applicable repository guidance, inspect relevant implementation and existing/pending plans, check duplication, feasibility, scope clarity, dependencies, and whether this merits a plan rather than a small direct change; explain a rejection here and stop without creating a branch.
2. Resolve every reference in the goal (such as "option 2" or "that") from this conversation, and write what it refers to into the objective; discovery sees only the objective, not this chat. If a reference cannot be resolved here, ask the user first. If warranted, call ${plan}(action="discover", objective=<the complete goal, resolved, plus your preflight evidence>). The discovery architect proposes the highest-level approach, number of plans, scope boundaries, interfaces, dependencies, and meaningful alternatives, NOT detailed task packets.
3. Ask the user ONLY when alternatives, tradeoffs, or unresolved scope would materially change the plans; offer concrete choices with a recommendation, and wait for their answer; otherwise proceed automatically.
4. Call ${plan}(action="author", slug=<one-to-three lowercase hyphen-separated words>, plans=[{slug, objective, dependsOn:[other proposed slug or existing numbered plan name]}]) with the agreed decomposition; include all relevant user constraints in each objective. This tool runs per-plan architects, nested task-packet reviewer-role authors, independent scoped architect review, and high-level integration review under ONE total concurrency budget; never spawn alternative workers or bypass it.
5. ${relayStep()} Do not approve or implement automatically${relayFailureClause(toolCalling)}
${planCallingRule(toolCalling)}
All plans from this invocation are incrementally committed on one ${PLANNING_BRANCH_PREFIX}<slug> branch in an isolated checkout; approval squash-merges ${APPROVAL_LANDING} and retains the planning branch. Existing external drafts remain untouched.`
}

/**
 * The restatement a host-driven planning starts with: the invoking chat resolves the goal's references
 * from its own conversation, then hands the complete goal back through the plan tool's `direct` action.
 */
function planningRestatement(objective: string, toolCalling: ToolCalling): string {
  const plan = permissionCallName(toolCalling, MAKINA_PERMISSIONS.plan)
  // Not a leading slash command: a submitted prompt that starts with one could be run as that command again.
  return `Makina planning was requested in this chat for: ${objective}

Restate the goal in full: resolve every reference in it (such as "option 2" or "that") from this conversation, and state what each refers to, with every constraint the user gave. If a reference cannot be resolved from this conversation, reply with one question for the user and do not call ${plan}. Otherwise call ${plan}(action="direct", objective=<the complete restated goal>) exactly once. Do not discover, author, approve or implement yourself: the host asks the decisions and authors the plans.`
}

/** The preflight a host-driven discovery does itself, which the main-chat orchestrator otherwise does. */
const STRUCTURED_DISCOVERY_PREFLIGHT =
  "Before proposing, perform the planning preflight yourself: read applicable repository guidance, inspect the relevant implementation and existing and pending plans, and check duplication, feasibility, scope clarity, dependencies, and whether this merits a plan rather than a small direct change."

/** The one JSON proposal `parseDiscoveryProposal` reads, restated by a format correction. */
const STRUCTURED_DISCOVERY_REPLY = `Reply with exactly one JSON object, bare or in one JSON code fence, and no other JSON: {"slug":"<one-to-three lowercase hyphen-separated words naming the batch branch>","plans":[{"slug":"<descriptive lowercase hyphen-separated plan slug>","objective":"<complete agreed scope: prerequisites, interfaces and owned scope>","dependsOn":["<another proposed slug or an existing numbered plan name>"]}],"decisions":[{"question":"<one material choice for the user>","header":"<label of at most ${MAX_DECISION_HEADER_CHARACTERS} characters>","options":["<${MIN_DECISION_OPTIONS} to ${MAX_DECISION_OPTIONS} short, distinct option labels>"],"recommended":<zero-based index of the recommended option>}]}.
List at most ${MAX_PLANNING_DECISIONS} decisions, and only choices that materially change the plans; use "decisions":[] when no user decision is needed. When preflight shows the goal should not be planned (duplicate, infeasible, unclear, or better as a small direct change), reply {"rejected":"<the reason>"} instead.`

/**
 * The rule that a pending batch without a reviewed head covers no goal, so a retry of a batch that
 * failed review is planned afresh instead of declined as its duplicate. Numbering and the branch
 * suffix keep the new batch apart, and approval still refuses the unreviewed one.
 */
function unreviewedBatchRule(unreviewed: readonly string[]): string {
  if (unreviewed.length === 0) {
    return ""
  }
  return `\nThe pending branches ${JSON.stringify(unreviewed)} have no reviewed head: their authoring failed or has not finished, so they are not approvable. They cover no goal: never decline this goal as a duplicate of them, propose its full scope as if they did not exist, and never depend on their plans.`
}

/**
 * Scope-limited research request: decomposition, not repeated packet-level review.
 * @param options.unreviewed Pending branches with no reviewed head; only the structured format reads it.
 */
function discoveryPrompt(
  objective: string,
  pending: Array<{ branch: string; plans: PlanBrief[] }> = [],
  options: DiscoveryOptions & { readonly unreviewed?: readonly string[] } = {},
): string {
  const prompt = discoveryRequest(objective, pending)
  if (options.format === "structured") {
    return `${prompt}\n${STRUCTURED_DISCOVERY_PREFLIGHT}\n${STRUCTURED_DISCOVERY_REPLY}${unreviewedBatchRule(options.unreviewed ?? [])}`
  }
  return prompt
}

/** The one format correction of a structured discovery reply: it restates the reply, never redoes the discovery. */
function discoveryCorrectionPrompt(issue: string): string {
  return `Format correction only, not a new discovery: your reply was refused: ${excerpt(issue, MAX_ROLE_SUMMARY_CHARACTERS)}
${STRUCTURED_DISCOVERY_REPLY}
Preserve your preceding reply: the same plans and decisions, or the same rejection, changing only what the refusal names. Do not add plans or decisions, turn a rejection into a proposal, inspect files, call tools, edit, delegate, or repeat the discovery.`
}

/** The discovery request every format shares; the default format sends exactly this. */
function discoveryRequest(
  objective: string,
  pending: Array<{ branch: string; plans: PlanBrief[] }>,
): string {
  return `You are the discovery architect for Makina planning; read repository guidance and investigate ONLY what is needed to choose the highest-level approach and plan boundaries for this goal:
${objective}
Pending unapproved planning branches (approved batches are already published under docs/plans; consider duplication and dependencies without assuming their implementation exists): ${JSON.stringify(pending)}
${hostConfigurationRule(true)}
Return a recommended decomposition with a descriptive lowercase hyphen-separated slug, objective, prerequisites, interfaces and owned scope for each plan, plus a one-to-three-word batch branch slug and meaningful alternatives or unresolved decisions ONLY if they materially change the outcome; clearly say when no user decision is needed. Consider existing code and plans, avoid duplicate scope, and explain why one or multiple plans are needed; do not manufacture extra plans or any task-count cap. Do not author task packets, review every implementation detail, edit files, commit, delegate, or implement.`
}

/** The authoring contract every plan and packet prompt carries, naming the verification tool the host exposes. */
function planContract(toolCalling: ToolCalling): string {
  const verify = permissionCallName(toolCalling, MAKINA_PERMISSIONS.verify)
  return `Use the Makina authoring layout: PLAN.md YAML frontmatter objective, depends_on (numbered sibling names), status: todo, followed by explicit scope/non-goals; ARCHITECTURE.md with H2 Invariants (table id | invariant | guards | enforced at), State (ownership, lifecycle and concurrency), and Untrusted inputs (bounds), each a table or 'None — <reason>'; STATUS.md status: todo and 0/N progress; tasks/WWSS-slug.md with YAML id, title, workstream (a quoted four-digit string such as "0100"), kind: task, depends_on (task IDs), gated: false (never true), touches (precise future implementation paths), status: todo, merged_as: ""; ordered **Steps:** of at most six steps and exactly one falsifiable '- **Done when:**' citing the INV IDs it proves.
Every task MUST be implementation the factory can dispatch unattended: never set gated: true, never assign work to an external owner, human, team or separate verifier/validator, and never author a verification-, validation-, approval- or sign-off-only step. Each task implements its outcome and proves it through host-run checks; a plan that leaves any work, decision or acceptance outside the developer/architect implementation roles cannot be approved.
Each task achieves ONE junior-friendly outcome with implementation and its tests together, explicit decisions, one file owner per plan, real prerequisites only, maximal safe parallelism, no whole-tree ownership globs, and no task/fanout cap; execution concurrency is NOT a task-count limit. Every invariant must be proved by a task. Use repository-relative paths in plan documents, abbreviate necessary home paths as ~, and never record transient worktree or TMPDIR paths as durable proof. Do not require product implementation/proofs to exist during planning: author executable acceptance instructions for future workers; host structural validation must actually pass now.
PLAN.md frontmatter MUST declare toolchains: [program names]: every program the plan's checks, setup, witnesses and architect diagnostics run from a shell (for example cargo, rustc, git, node). Discover them now from the repository's build and toolchain files (Cargo.toml, rust-toolchain, package.json, go.mod, ...) and the configured checks; every factory role's shell is sandboxed to its checkout and keeps only these toolchains plus system tools, so an undeclared tool is missing at run time. The host resolves each name on the login PATH and refuses a check whose program is installed under the home directory but undeclared, naming it.
Execution feasibility is mandatory: developer/reviewer roles have NO raw shell access, including Git reads, dependency installation, memory checks, or interpreter workarounds; they read/search/edit and request named host checks with ${verify}. Each task frontmatter MUST include nonempty checks: [{name: focused-proof, command: "exact focused command"}] covering its executable Done when, expected named tests and success output. These approval-bound commands are task-scoped automatically. ${DONE_WHEN_RULE} PLAN.md frontmatter MUST include nonempty checks for repository-mandated group/full commands, automatically integration-scoped; do not repeat group checks in task checks or require developers to run them. Integration scope defers a check to the finished integration: these checks judge the combined plan tree once all tasks land. Configured repository gates marked for every landing also judge each intermediate plan tree and must stay green throughout. A task is judged only by its own task-scoped checks and the configured task-scoped gates, so a task-scoped check must stay green after its own task lands: a task whose change alters what an existing test asserts updates that test within its own touches. A plan-wide check may need a later task's work, which is what the plan tier is for; a repo-wide check that any task can break belongs in that task's own checks or in a configured task-scoped gate. A check a command can correct (a formatter, an import sorter, a generator whose output is checked) is such a check and declares that command as fix: "command" beside its name and command (allowed on checks only): no developer can run it, so the host runs the fix itself when the check fails and judges the corrected work again with every check. Optional timeout_ms and complete repo-relative inputs globs use the factory gate contract; omit inputs unless the entire closure is known. Approval authorizes these exact commands; never use no-op gates or rely on an absent local catalog. Specify any setup prerequisite and its authorized host/architect owner before workers start; a task must be implementable and provable without forbidden access, not merely name an unavailable proof. Architect takeover must also be feasible without changing approved scope or weakening acceptance; architect diagnostic summaries do not replace host proof. Missing authority, setup, coverage, or a viable takeover path is a blocking planning defect.
${CHECK_REACH_RULE}
Add ARCHITECTURE.md ## Feasibility: a table task | constraints and sources | compatibility witness | preflight check, with exactly one row per runnable task. Cross-check ALL requirements jointly, including preserved layout minima, padding, resource budgets, units and scope; distinguish an outer container/frame bound from the nested content bound left after preserved minima, padding and borders, and derive feasible boundary values from actual source. A future worker's instruction to report a contradiction does not resolve it. PLAN.md MUST declare nonempty preflight_checks (same named gate schema) that run on existing baseline code NOW, without future implementation; choose a minimal mathematical/source/API or baseline-render witness for each task's compatibility. ${PREFLIGHT_SETUP_RULE} Independent review must verify the witnesses against source and actual command output, not merely check table presence; host approval, implementation preflight and saved-run repair acceptance execute the approved checks and fail closed on any failure. Resolve contradictions before publication, never pass them to implementation or promise that arbitrary future execution cannot fail.
Baseline compatibility alone is NOT readiness: audit every task's complete prerequisite -> implementation owner -> environment preparation -> focused proof -> review -> integration route, including fresh sibling worktrees, first install/lockfile generation, dependency updates and the absence of ignored build output. Declare task role: architect for bootstrap, lossless copies of frozen/binary/large artifacts or any task needing raw shell/install/native setup authority from the beginning; role: developer (the default) is only for shell-free implementation with named host proofs. Assigned architects implement directly on models.architect with bounded corrections and independent reviewers, not after wasted developer failures.
Task frontmatter may declare setup_checks (named task-scoped commands) to prepare dependencies before every host/worker proof request; PLAN.md setup_checks prepares integration. Setup always executes uncached and may change ONLY ignored dependency/build output, never project/index/HEAD state, so initial lockfile/manifest generation belongs to an architect-owned implementation task. Do not rely on a previous worktree's node_modules or on Bun test auto-installing packages.
Each task execution witness MUST declare operations: [edit|copy|shell] matching EVERY implementation step: edit is only source authoring with read/edit tools, copy is a lossless filesystem copy, shell includes install/native/generated work. Developers may use only edit; copy/shell requires architect ownership AND approved actions demonstrating those operations. Static fixture seeding by the host DOES NOT grant the assigned worker a copy tool or prove it can reproduce large frozen artifacts. Independent reviewers must compare operations with the actual packet body and source artifact sizes/types; reject omitted or falsely relabeled operations.
Prefer execution witness constraints: [{task, name, sources:[repository-relative regular files already tracked at the baseline revision], checks:[named task-scoped baseline proofs]}]. Every constraint source and fixture source must be a tracked regular file at the witness baseline (HEAD for a new plan). Never cite a file that this plan's tasks will create, even when a prerequisite task owns it: record future paths in touches and prove compatibility against baseline sources instead; a missing baseline source leaves the plan blocked rather than ready. Cover every represented pending task plus $integration explicitly with source-specific constraints; a shared environment probe alone cannot certify arbitrary task IDs. Group only compatible roles, operations and setup routes while preserving each task's own source/proof obligations. Exercise REAL frozen gate/AST/policy code on exact required declarations, external Node option/property names, literal data, bounds and runner inputs; do not stub a checker or hide an omitted policy behind a green dependency test. These are baseline feasibility proofs, NOT product completion: the host does not automatically run future packet/full-product gates, and planning must not implement the entire unfinished product or fabricate passing product fixtures. Legacy witnesses without constraints explicitly opt into a matching packet/integration command only. Do not confuse absence of not-yet-authored product files with an impossible execution route: omit those paths from sources and name them in touches.
PLAN.md MUST also declare execution_checks: [{name, tasks:[task ids], role: developer|architect, command, fixtures:[{source: repository-relative approved plan file, target: task/prerequisite-owned future file or .makina/lifecycle/probe}], actions:[named task-scoped commands for architect-owned witnesses ONLY]}]. Each pending task appears exactly once, grouped only with the same role and identical setup_checks; a separate architect witness tasks:["$integration"] proves integration using PLAN.md setup_checks, MUST NOT use actions, and declares no operations beyond edit (omit operations or list [edit]; its host-run command is not authoring work and shell is refused there). With source-specific constraints covering $integration, its command may be a narrow probe whose named constraint checks exercise the real joint baseline sources; without constraints (legacy), its command must exactly equal one of the commands declared in PLAN.md checks. A generic environment check is never an approved integration witness. Prefer block-style YAML for long checks, preflight_checks and execution_checks lists; one-line flow arrays can exceed the authoring read limit and hide entries. All witnesses run uncached in fresh host-owned checkouts: the host seeds static fixtures, runs declared architect actions where permitted, then the ACTUAL task/integration preparation and the probe command. Fixture/probe sources belong under this plan's execution/ directory, owned by its architect; fixtures represent baseline prerequisites or a narrow feasibility prototype, never accepted product work. Probes must prove dependency resolution, required tools, proof-runner availability and joint acceptance constraints in that actual checkout; manually installing elsewhere or substituting an unrelated green program is not evidence. The host runs these proofs before independent plan review and approval, and supplies the reviewer with actual output; reviewers audit their substance and all task routes without needing forbidden shell access.
${hostConfigurationRule()}`
}

/**
 * The repository's configured gates, which live in its local, untracked factory settings outside the
 * planning checkout: the plan's checks must not reuse their names, and their programs count toward
 * PLAN.md toolchains.
 */
function configuredGates(gates: readonly Gate[]): string {
  if (gates.length === 0) {
    return "Configured repository gates: none."
  }
  const listed = gates
    .map((gate) => {
      let timing = ""
      if (gate.afterLanding) {
        timing = " (after every landing and at final acceptance)"
      }
      return `- ${gate.name}${timing}: ${gate.command}`
    })
    .join("\n")
  return `Configured repository gates (from local settings you cannot read; never reuse their names, and declare their programs in toolchains):\n${listed}`
}

/** Plan owner authors architecture and delegates packets, never duplicating their detailed review. */
function planAuthorPrompt(
  record: PlanningRecord,
  brief: PlanBrief,
  feedback: string,
  options: { toolCalling: ToolCalling; gates: readonly Gate[] },
): string {
  const { toolCalling } = options
  const plan = permissionCallName(toolCalling, MAKINA_PERMISSIONS.plan)
  const validatePlan = permissionCallName(toolCalling, MAKINA_PERMISSIONS.validatePlan)
  return `You are the architect OWNER of docs/plans/${brief.slug}/ on ${record.branch}; work in ${record.directory} and read repository guidance. Your agreed objective is:
${brief.objective}
Exact plan dependencies: ${JSON.stringify(brief.dependsOn)}.
Other plan scopes (interface context only): ${JSON.stringify(record.plans)}.
${configuredGates(options.gates)}
${planContract(toolCalling)}
Author PLAN.md, ARCHITECTURE.md, STATUS.md and choose task IDs, ownership, dependencies and interfaces; do NOT fill in task packet details yourself. For EACH task call ${plan}(action="packet", file="WWSS-slug.md", instructions=<complete task brief, architecture invariants, exact prerequisites, ownership, chosen APIs, expected proof>) to delegate its packet to a separate reviewer-role author; these workers fill in the details, not merely review your prose. Multiple packet calls may run concurrently through the host budget; wait for all before finishing. On correction passes delegate ONLY affected task packets; retain independently accepted unaffected details. A finding names one instance of a defect, never the whole of it: before you delegate, search PLAN.md, ARCHITECTURE.md, every task packet and execution/ for each other place that states the same claim, design, path, test, number or rule, and correct all of them in this pass; a packet that still describes a design a correction removed is an affected packet, so delegate it too. Never answer a finding by fixing only the file it cites, and keep every earlier round's finding corrected. When feedback drops, merges or renames a task, call ${plan}(action="retire", file="WWSS-slug.md") for each obsolete committed packet (the host deletes and commits it; never delete packets yourself), then delegate any replacement packet under its new name.
You also own this plan's execution/ directory for lifecycle probes and static fixtures; author those files, not product implementation. Call ${plan}(action="checkpoint") after meaningful plan-document/probe edits to commit your three documents and execution/ files; packet commits are automatic on your workers' behalf. You are already bound to this plan: NEVER call discover or author, including placeholder/probe calls; only packet, retire and checkpoint are authorized. If the host rejects invalid action/packet/retire arguments before dispatch, correct the request in this same session; never retry an admitted worker failure or report a rejected request as a committed packet. Never run Git yourself, edit implementation files, edit another plan, or use native subagents; the host serializes narrowly scoped commits and enforces concurrency. Validate your complete plan with ${validatePlan} and fix its structural issues and every readiness issue it reports, each a refusal approval applies, via the appropriate owner before reporting COMPLETE.
Trust other plans' lower-level details: own your plan, not the entire batch. Independent plan review addresses medium-or-higher correctness findings only; do not request additional ad hoc reviews or chase nitpicks.
Feedback for this pass: ${feedback || "Initial authoring pass."}`
}

/** Concise authoring contract for a single task packet (`tasks/WWSS-slug.md`). */
function packetContract(toolCalling: ToolCalling): string {
  const verify = permissionCallName(toolCalling, MAKINA_PERMISSIONS.verify)
  return `Author ONLY tasks/WWSS-slug.md with YAML id, title, workstream (quoted four-digit string such as "0100"), kind: task, depends_on (task IDs), gated: false (never true), role: developer|architect (developer is default for shell-free work with ${verify}; declare role: architect if the task needs raw shell, install, copy or generated work from the start), touches (precise repository-relative implementation paths, no whole-tree globs), status: todo, merged_as: "", optional setup_checks (named task-scoped commands preparing ignored dependencies/build output without changing project/index/HEAD), and nonempty checks: [{name: focused-proof, command: "exact focused command"}].
Include ordered **Steps:** (at most six steps) and exactly one falsifiable '- **Done when:**' citing the INV IDs it proves.
Every task MUST be unattended implementation (implementation + its tests together): never set gated: true, name an external owner/human/team/verifier, or write a verification-, validation-, approval- or sign-off-only step. Use repository-relative paths, abbreviate home paths as ~, never record transient worktree/TMPDIR paths, and pass host structural validation without requiring future product files to exist yet.
Execution feasibility: developers and reviewers have no raw shell access and request named host checks with ${verify}. checks MUST cover the Done when's executable commands, expected named tests, and output (a command spelled in backticks in Done when must be run whole by a task check or PLAN.md check, or the Done when names the check instead). Integration scope defers a check to the finished integration: never repeat repo-wide/group checks in task checks; a task-scoped check must stay green after its own task lands (update existing tests within touches when behavior changes). Declare fix: "command" on formatter/generator checks. Optional timeout_ms and complete inputs globs follow the factory gate contract (omit inputs unless the closure is known).
${CHECK_REACH_RULE}
${hostConfigurationRule()}`
}

/** Separate reviewer-role worker fills one packet; architectural choices belong to its parent. */
function packetPrompt(
  plan: string,
  file: string,
  instructions: string,
  toolCalling: ToolCalling,
): string {
  return `You are a task-packet AUTHOR on the configured reviewer model, delegated by the plan architect; read applicable guidance and docs/plans/${plan}/PLAN.md and ARCHITECTURE.md, then fill in ONLY docs/plans/${plan}/tasks/${file}.
${packetContract(toolCalling)}
Task brief:
${instructions}
Research only the relevant code/APIs needed to make this task executable; assume agreed plan boundaries and interfaces, and report a concrete contradiction rather than rechecking the entire architecture or other packets. Do not edit any other file, delegate, run Git, or implement product code. The host commits your exact packet after you finish; return COMPLETE with its file and any unresolved blocker.`
}

/** The feasibility audit an architect review asks for; the review's choice and its type both name this one sentence. */
const FEASIBILITY_AUDIT_RULE =
  "Independently audit ## Feasibility for every runnable task: derive each acceptance boundary using the real sources and units, audit its baseline preflight witness against the host execution evidence above (actual command output) and the real sources without running anything yourself, and reject any witness whose output is missing, red or inconsistent with source, any incompatible combination, missing witness, or instruction that merely postpones a contradiction to implementation. Do not assume actionable-looking packets or an architect escalation make an impossible contract feasible." as const

/**
 * Reviews share one machine-readable severity threshold but have disjoint scopes. Only
 * non-empty prior findings (`feedback`) frame a corrective pass; host execution
 * `evidence` is always its own section and never turns a first review into one.
 */
function planningReviewPrompt(
  record: PlanningRecord,
  toolCalling: ToolCalling,
  review: {
    readonly plan?: PlanBrief
    readonly feedback?: string
    readonly evidence?: string
  } = {},
): string {
  const { plan, feedback = "", evidence = "" } = review
  const verify = permissionCallName(toolCalling, MAKINA_PERMISSIONS.verify)
  let scope: string
  if (plan) {
    scope = `Review ONLY docs/plans/${plan.slug}/ for plan-level correctness: architecture/task alignment, scope coverage, ownership, task prerequisites, invariant closure, actionable packets and proof coverage; verify every task's checks authorize its exact focused Done when through ${verify} without developer/reviewer shell access, PLAN.md checks cover required integration proofs, setup has an authorized owner, and architect takeover can finish within approved scope. Reject missing/no-op proof routes, task-level full-suite requirements, any task-scoped check the plan expects to fail after its own task lands (the host judges that task by it and excuses no planned failure), forbidden-shell steps, gated: true tasks, externally owned work, verification/validation/approval-only packets, and tasks no authorized architect can safely complete; every task must implement its outcome with a host-run proof; do not approve on an imagined future configuration or claimed diagnostic evidence. Task authors already own their detailed API research, so reopen details only for a concrete material contradiction. Do not audit other plans or product implementation. Review against the agreed objective and declared scope, invariants and authoring contract; do not invent new product behavior or expand the plan's scope. If the agreement is materially incomplete, report the missing owner decision instead of demanding new implementation scope.`
  } else {
    scope = `Review ONLY the HIGH-LEVEL integration of these agreed plan scopes: ${JSON.stringify(record.plans)}; inspect PLAN.md and the boundary/interface sections of ARCHITECTURE.md, checking missing/duplicate scope, cross-plan dependencies/cycles and incompatible interfaces. Trust each plan's own task details, but verify every cross-plan reference that PLAN.md or any task packet names as provided by another plan (a route, operation, interface, table, task id or dependency) against the producing plan's ARCHITECTURE.md interface sections and its task Done when criteria. A reference that the producing plan does not provide, or provides as a different kind of surface (for example a probe route used for domain requests), is a blocking finding against the consuming plan. Otherwise do not reread or re-review task packets.`
  }
  let choice: string
  if (plan) {
    choice = `Agreed objective: ${plan.objective}; exact plan prerequisites: ${JSON.stringify(plan.dependsOn)}; verify scope against this agreement, not just against the author's own prose.`
  } else {
    choice = ""
  }
  let choice2: string
  if (feedback) {
    choice2 = `This is a corrective pass: first confirm that each prior finding is corrected in every place its claim, design or number appears in this scope, searching for the other occurrences, and report a finding that is only partly corrected once, naming the places that remain; then audit what the corrections changed for regressions, trusting unaffected prior work instead of restarting a comprehensive audit; prior feedback: ${feedback}`
  } else {
    choice2 = "Initial independent review of this scope."
  }
  let choice3: string
  if (evidence && plan) {
    choice3 = `Host execution evidence (actual output of the approved witnesses, to audit against source):\n${evidence}`
  } else if (evidence) {
    choice3 = `Host evidence:\n${evidence}`
  } else {
    choice3 = ""
  }
  let choice4: "" | typeof FEASIBILITY_AUDIT_RULE
  if (plan) {
    choice4 = FEASIBILITY_AUDIT_RULE
  } else {
    choice4 = ""
  }
  return `You are a fresh independent read-only architect on ${record.branch} in ${record.directory}; read applicable guidance.
${scope}
${choice}
${choice2}
${choice3}
${choice4}
${hostConfigurationRule(true)}
Audit the whole scope before you answer and report every blocking defect in this one reply, one finding per cause naming every place it appears, so that no later round has to discover a defect this reply could have named; never stop at the first findings. Report ONLY medium, high or critical correctness findings; omit cosmetic/low-severity nitpicks entirely. Never edit, commit, delegate, implement, or change requirements to obtain acceptance.
Return exactly one JSON object and no other text, bare or in one JSON code fence: {"findings":[{"severity":"medium"|"high"|"critical","plan":"numbered-plan-slug","message":"specific evidence and required correction"}]}; findings:[] means ACCEPT with zero blocking findings. Every finding must name an assigned plan; empty, malformed or multiple payloads are not acceptance.`
}

export {
  discoveryCorrectionPrompt,
  discoveryPrompt,
  packetPrompt,
  planAuthorPrompt,
  planContract,
  planningAttachments,
  planningCoordinator,
  planningRestatement,
  planningReviewPrompt,
  planToolCallingNote,
}
