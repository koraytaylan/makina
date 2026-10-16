import type { PlanBrief, PlanningRecord } from "./planningTypes.ts"
import type { SessionApi } from "./sessions.ts"

/** Keep attachment identities, dropping mention offsets invalidated by role-prompt rewriting. */
export function planningAttachments(
  input: Pick<Parameters<SessionApi["prompt"]>[0], "files" | "skills" | "agents"> = {},
): typeof input {
  return {
    files: input.files?.map((file) => ({ ...file, mention: undefined })),
    skills: input.skills?.map((skill) => ({ ...skill, mention: undefined })),
    agents: input.agents?.map((agent) => ({ ...agent, mention: undefined })),
  }
}

/** Persistent main-chat role contract, admitted with the original command and attachments. */
export function planningCoordinator(objective: string): string {
  return `/makina-plan ${objective}

You are now the planning orchestrator IN THIS MAIN CONVERSATION; do not spawn an orchestrator child or author plan/task details yourself.
1. Acknowledge the goal here, then perform preflight YOURSELF: read applicable repository guidance, inspect relevant implementation and existing/pending plans, check duplication, feasibility, scope clarity, dependencies, and whether this merits a plan rather than a small direct change; explain a rejection here and stop without creating a branch.
2. If warranted, call makina_plan(action="discover", objective=<the complete goal plus your preflight evidence>). The discovery architect proposes the highest-level approach, number of plans, scope boundaries, interfaces, dependencies, and meaningful alternatives, NOT detailed task packets.
3. Ask the user ONLY when alternatives, tradeoffs, or unresolved scope would materially change the plans; offer concrete choices with a recommendation, and wait for their answer; otherwise proceed automatically.
4. Call makina_plan(action="author", slug=<one-to-three lowercase hyphen-separated words>, plans=[{slug, objective, dependsOn:[other proposed slug or existing numbered plan name]}]) with the agreed decomposition; include all relevant user constraints in each objective. This tool runs per-plan architects, nested task-packet reviewer-role authors, independent scoped architect review, and high-level integration review under ONE total concurrency budget; never spawn alternative workers or bypass it.
5. Relay the verified branch, plan summaries, review outcome, and /makina dashboard and /makina-plan-approve commands here. Do not approve or implement automatically; a failed tool result is a blocker, not success or a reason for blind retries.
All plans from this invocation are incrementally committed on one plans/<slug> branch in an isolated checkout; approval squash-merges the reviewed batch to the configured base branch and retains the planning branch. Existing external drafts remain untouched.`
}

/** Scope-limited research request: decomposition, not repeated packet-level review. */
export function discoveryPrompt(
  objective: string,
  pending: Array<{ branch: string; plans: PlanBrief[] }> = [],
): string {
  return `You are the discovery architect for Makina planning; read repository guidance and investigate ONLY what is needed to choose the highest-level approach and plan boundaries for this goal:
${objective}
Existing planning branches (not necessarily approved; consider duplication and dependencies without assuming their implementation exists): ${JSON.stringify(pending)}
Return a recommended decomposition with a descriptive lowercase hyphen-separated slug, objective, prerequisites, interfaces and owned scope for each plan, plus a one-to-three-word batch branch slug and meaningful alternatives or unresolved decisions ONLY if they materially change the outcome; clearly say when no user decision is needed. Consider existing code and plans, avoid duplicate scope, and explain why one or multiple plans are needed; do not manufacture extra plans or any task-count cap. Do not author task packets, review every implementation detail, edit files, commit, delegate, or implement.`
}

const CONTRACT = `Use the Makina authoring layout: PLAN.md YAML frontmatter objective, depends_on (numbered sibling names), status: todo, followed by explicit scope/non-goals; ARCHITECTURE.md with H2 Invariants (table id | invariant | guards | enforced at), State (ownership, lifecycle and concurrency), and Untrusted inputs (bounds), each a table or 'None — <reason>'; STATUS.md status: todo and 0/N progress; tasks/WWSS-slug.md with YAML id, title, workstream, kind: task, depends_on (task IDs), gated, touches (precise future implementation paths), status: todo, merged_as: ""; ordered **Steps:** of at most six steps and exactly one falsifiable '- **Done when:**' citing the INV IDs it proves.
Each task achieves ONE junior-friendly outcome with implementation and its tests together, explicit decisions, one file owner per plan, real prerequisites only, maximal safe parallelism, no whole-tree ownership globs, and no task/fanout cap; execution concurrency is NOT a task-count limit. Every invariant must be proved by a task. Use repository-relative paths in plan documents, abbreviate necessary home paths as ~, and never record transient worktree or TMPDIR paths as durable proof. Do not require product implementation/proofs to exist during planning: author executable acceptance instructions for future workers; host structural validation must actually pass now.
Execution feasibility is mandatory: developer/reviewer roles have NO raw shell access, including Git reads, dependency installation, memory checks, or interpreter workarounds; they read/search/edit and request named host checks with makina_verify. Each task frontmatter MUST include nonempty checks: [{name: focused-proof, command: "exact focused command"}] covering its executable Done when, expected named tests and success output; these approval-bound commands are task-scoped automatically. PLAN.md frontmatter MUST include nonempty checks for repository-mandated group/full commands, automatically integration-scoped; do not repeat group checks in task checks or require developers to run them. Optional timeout_ms and complete repo-relative inputs globs use the factory gate contract; omit inputs unless the entire closure is known. Approval authorizes these exact commands; never use no-op gates or rely on an absent local catalog. Specify any setup prerequisite and its authorized host/architect owner before workers start; a task must be implementable and provable without forbidden access, not merely name an unavailable proof. Architect takeover must also be feasible without changing approved scope or weakening acceptance; architect diagnostic summaries do not replace host proof. Missing authority, setup, coverage, or a viable takeover path is a blocking planning defect.
Add ARCHITECTURE.md ## Feasibility: a table task | constraints and sources | compatibility witness | preflight check, with exactly one row per runnable task. Cross-check ALL requirements jointly, including preserved layout minima, padding, resource budgets, units and scope; distinguish full terminal/frame width from nested content width and derive feasible boundary values from actual source. A future worker's instruction to report a contradiction does not resolve it. PLAN.md MUST declare nonempty preflight_checks (same named gate schema) that run on existing baseline code NOW, without future implementation; choose a minimal mathematical/source/API or baseline-render witness for each task's compatibility. Independent review must verify the witnesses against source and actual command output, not merely check table presence; host approval, implementation preflight and saved-run repair acceptance execute the approved checks and fail closed on any failure. Resolve contradictions before publication, never pass them to implementation or promise that arbitrary future execution cannot fail.
Baseline compatibility alone is NOT readiness: audit every task's complete prerequisite -> implementation owner -> environment preparation -> focused proof -> review -> integration route, including fresh sibling worktrees, first install/lockfile generation, dependency updates and the absence of ignored build output. Declare task role: architect for bootstrap or any task needing raw shell/install/native setup authority from the beginning; role: developer (the default) is only for shell-free implementation with named host proofs. Assigned architects implement directly on models.architect with bounded corrections and independent reviewers, not after wasted developer failures.
Task frontmatter may declare setup_checks (named task-scoped commands) to prepare dependencies before every host/worker proof request; PLAN.md setup_checks prepares integration. Setup always executes uncached and may change ONLY ignored dependency/build output, never project/index/HEAD state, so initial lockfile/manifest generation belongs to an architect-owned implementation task. Do not rely on a previous worktree's node_modules or on Bun test auto-installing packages.
PLAN.md MUST also declare execution_checks: [{name, tasks:[task ids], role: developer|architect, command, fixtures:[{source: repository-relative approved plan file, target: task/prerequisite-owned future file or .makina/lifecycle/probe}], actions:[named task-scoped commands for architect-owned witnesses ONLY]}]. Each pending task appears exactly once, grouped only with the same role and identical setup_checks; a separate architect witness tasks:["$integration"] proves integration using PLAN.md setup_checks and MUST NOT use actions. All witnesses run uncached in fresh host-owned checkouts: the host seeds static fixtures, runs declared architect actions where permitted, then the ACTUAL task/integration preparation and the probe command. Fixture/probe sources belong under this plan's execution/ directory, owned by its architect; fixtures represent baseline prerequisites or a narrow feasibility prototype, never accepted product work. Probes must prove dependency resolution, required tools, proof-runner availability and joint acceptance constraints in that actual checkout; manually installing elsewhere or substituting an unrelated green program is not evidence. The host runs these proofs before independent plan review and approval, and supplies the reviewer with actual output; reviewers audit their substance and all task routes without needing forbidden shell access.`

/** Plan owner authors architecture and delegates packets, never duplicating their detailed review. */
export function planAuthorPrompt(
  record: PlanningRecord,
  brief: PlanBrief,
  feedback: string,
): string {
  return `You are the architect OWNER of docs/plans/${brief.slug}/ on ${record.branch}; work in ${record.directory} and read repository guidance. Your agreed objective is:
${brief.objective}
Exact plan dependencies: ${JSON.stringify(brief.dependsOn)}.
Other plan scopes (interface context only): ${JSON.stringify(record.plans)}.
${CONTRACT}
Author PLAN.md, ARCHITECTURE.md, STATUS.md and choose task IDs, ownership, dependencies and interfaces; do NOT fill in task packet details yourself. For EACH task call makina_plan(action="packet", file="WWSS-slug.md", instructions=<complete task brief, architecture invariants, exact prerequisites, ownership, chosen APIs, expected proof>) to delegate its packet to a separate reviewer-role author; these workers fill in the details, not merely review your prose. Multiple packet calls may run concurrently through the host budget; wait for all before finishing. On correction passes delegate ONLY affected task packets; retain independently accepted unaffected details.
You also own this plan's execution/ directory for lifecycle probes and static fixtures; author those files, not product implementation. Call makina_plan(action="checkpoint") after meaningful plan-document/probe edits to commit your three documents and execution/ files; packet commits are automatic on your workers' behalf. You are already bound to this plan: NEVER call discover or author, including placeholder/probe calls; only packet and checkpoint are authorized. If the host rejects invalid action/packet arguments before dispatch, correct the request in this same session; never retry an admitted worker failure or report a rejected request as a committed packet. Never run Git yourself, edit implementation files, edit another plan, or use native subagents; the host serializes narrowly scoped commits and enforces concurrency. Validate your complete plan with makina_validate_plan and fix its structural issues via the appropriate owner before reporting COMPLETE.
Trust other plans' lower-level details: own your plan, not the entire batch. Independent plan review addresses medium-or-higher correctness findings only; do not request additional ad hoc reviews or chase nitpicks.
Feedback for this pass: ${feedback || "Initial authoring pass."}`
}

/** Separate reviewer-role worker fills one packet; architectural choices belong to its parent. */
export function packetPrompt(plan: string, file: string, instructions: string): string {
  return `You are a task-packet AUTHOR on the configured reviewer model, delegated by the plan architect; read applicable guidance and docs/plans/${plan}/PLAN.md and ARCHITECTURE.md, then fill in ONLY docs/plans/${plan}/tasks/${file}.
${CONTRACT}
Task brief:
${instructions}
Research only the relevant code/APIs needed to make this task executable; assume agreed plan boundaries and interfaces, and report a concrete contradiction rather than rechecking the entire architecture or other packets. Do not edit any other file, delegate, run Git, or implement product code. The host commits your exact packet after you finish; return COMPLETE with its file and any unresolved blocker.`
}

/** Reviews share one machine-readable severity threshold but have disjoint scopes. */
export function planningReviewPrompt(
  record: PlanningRecord,
  plan?: PlanBrief,
  feedback = "",
): string {
  const scope = plan
    ? `Review ONLY docs/plans/${plan.slug}/ for plan-level correctness: architecture/task alignment, scope coverage, ownership, task prerequisites, invariant closure, actionable packets and proof coverage; verify every task's checks authorize its exact focused Done when through makina_verify without developer/reviewer shell access, PLAN.md checks cover required integration proofs, setup has an authorized owner, and architect takeover can finish within approved scope. Reject missing/no-op proof routes, task-level full-suite requirements, forbidden-shell steps and tasks no authorized architect can safely complete; do not approve on an imagined future configuration or claimed diagnostic evidence. Task authors already own their detailed API research, so reopen details only for a concrete material contradiction. Do not audit other plans or product implementation.`
    : `Review ONLY the HIGH-LEVEL integration of these agreed plan scopes: ${JSON.stringify(record.plans)}; inspect PLAN.md and the boundary/interface sections of ARCHITECTURE.md, checking missing/duplicate scope, cross-plan dependencies/cycles and incompatible interfaces. Assume each plan's independently reviewed task details are sound; do not reread or re-review task packets unless a concrete cross-plan contradiction requires a targeted reference.`
  return `You are a fresh independent read-only architect on ${record.branch} in ${record.directory}; read applicable guidance.
${scope}
${plan ? `Agreed objective: ${plan.objective}; exact plan prerequisites: ${JSON.stringify(plan.dependsOn)}; verify scope against this agreement, not just against the author's own prose.` : ""}
${feedback ? `This is a corrective pass: focus on the prior findings and their affected interfaces, trusting unaffected prior work instead of restarting a comprehensive audit; prior feedback: ${feedback}` : "Initial independent review of this scope."}
${plan ? "Independently audit ## Feasibility for every runnable task: derive each acceptance boundary using the real sources and units, execute its baseline preflight witness with actual output, and reject any incompatible combination, missing witness, or instruction that merely postpones a contradiction to implementation; preserved sidebar/padding minima cannot fit visible detail inside a smaller terminal. Do not assume actionable-looking packets or an architect escalation make an impossible contract feasible." : ""}
Report ONLY medium, high or critical correctness findings; omit cosmetic/low-severity nitpicks entirely. Never edit, commit, delegate, implement, or change requirements to obtain acceptance.
Return exactly one JSON object, bare or in one JSON code fence: {"findings":[{"severity":"medium"|"high"|"critical","plan":"numbered-plan-slug","message":"specific evidence and required correction"}]}; findings:[] means ACCEPT with zero blocking findings. Every finding must name an assigned plan; empty, malformed or multiple payloads are not acceptance.`
}
