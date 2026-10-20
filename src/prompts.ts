import { access } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import type { Finding, Gate, Plan, Task } from "./types.ts"

const PLAN_PATH_GUIDANCE =
  "In plan documents and status updates, prefer repository-relative paths; when a home-directory path is needed, abbreviate the home directory as ~ instead of recording the local username; keep actual filesystem/tool paths unchanged."

/**
 * Ask one architect to apply only the owner-authorized plan-record amendment
 * demanded by a protected-record integration finding. The host owns the commit
 * and a fresh independent review judges the amended contract.
 */
export function planAmendmentPacket(input: {
  planRelPath: string
  round: number
  finding: Finding
  authorizationPath: string
}): string {
  const { planRelPath, round, finding, authorizationPath } = input
  return `You are the host-authorized plan amendment architect for integration review round ${round}.
An independent integration review requires a protected plan-record change that implementation and fix workers cannot make.
Title: ${finding.title}
File: ${finding.file ?? "not specified"}
Finding: ${finding.note ?? "not specified"}

Read the owner authorization record at ${authorizationPath} and the approved plan records under ${planRelPath}. If, and only if, that record explicitly authorizes this exact amendment, apply the minimal plan-record change now and record the authorization basis in ${authorizationPath} when the owner's authorization exists but is not yet stated there. Preserve the objective, every unrelated requirement, frozen contract, task identity, version and proof; never weaken a requirement merely to pass review. If the recorded authorization does not cover this change, make NO change and report the exact owner authorization that is missing.

Do not edit implementation files, run Git commands that write, change task status, substitute models, approve your own work or spawn further agents. The host commits your plan-record change, records it as the approved plan revision, and runs fresh gates and a new independent review.`
}

/** Model-led repository repair instructions; admission itself performs no scan or writes. */
export function repairPacket(input: { root: string; instructions: string }): string {
  return `You are a Makina repair specialist running under a host-assigned repair architect or independent read-only review architect role; use your pinned architect model and normal tools, and follow your role contract below without spawning further agents.
The repository you repair is ${JSON.stringify(input.root)}; run every repository command from that checkout, not the plugin's directory.

# Objective
${input.instructions || "Repair trouble preventing safe implementation of the published plans under docs/plans/: diagnose failed or stopped runs, preserve their work, fix supported record and lifecycle problems, and verify that implementation can resume; repair only what the evidence supports."}
The outcome is safe continuation, not a partial documentation fix: resolve every implementation-resume failure encountered in the targeted plans before claiming COMPLETE; do not narrow the target to hide an unresolved failure, and do not confuse pending product work with a broken run.
Repair readiness includes the feasibility of EVERY pending packet, including tasks never started: saved-state consistency alone is not acceptance. Read preserved failure reports and test output, cross-check pinned constraints and the exact units/scopes of every numeric acceptance bound against existing source, and prove compatible boundary cases. A terminal/frame width is not a nested viewport width; subtract preserved minima, padding and borders before requiring visible content. Never leave a known contradiction as an implementation-time 'report a blocker' escape hatch.

# What to check and how
1. Read the applicable AGENTS.md / CONTRIBUTING.md instructions before running repository commands, then inspect Git's current branch, HEAD, and staged/unstaged/untracked status; preserve all existing user work, and do not write during an active factory run or unresolved Git operation.
2. Start with the named plans and reported refusal, following only the dependencies needed to explain it; with no named scope, inventory docs/plans/ and audit its published plans, not unrelated repository files.
3. Read each relevant PLAN.md (or legacy SCOPE.md), ARCHITECTURE.md, STATUS.md, task packet, and docs/plans/STATUS.md roll-up row; compare task ids, dependencies, gated flags, status, merged_as, progress counts, and completion markers, treating missing or malformed records as findings, not proof that everything is healthy.
4. Establish what actually landed using scoped git log/show/diff, the implementation and tests named by the packets, and, when present, the relevant .makina/factory/<slug>/state.json checkpoint and preserved branches; checkpoint or branch work is supporting evidence, not proof of landing on this checkout, so verify each claimed merged_as commit exists and is reachable from HEAD with git merge-base --is-ancestor, and account for squash landing from the actual landed diff when task OIDs are not ancestors.
5. A stale planned/todo status or empty merged_as is not proof the implementation is absent: inspect history and run the packet's relevant Done when proofs before recovering progress, using a real, supported landing OID rather than inventing one or assigning HEAD merely to unblock a dependency; passing tests alone does not prove every requirement landed, and missing product work is an implementation blocker, not a status repair.
6. The factory releases a plan-level dependency only when BOTH its own STATUS.md marker and its docs/plans/STATUS.md row resolve to completed: prefer YAML frontmatter status: completed (frontmatter takes precedence over legacy bullets), and use a Complete/Completed/Done roll-up status, optionally prefixed by ✅; a legacy '- **Status:** 📋 Planned.' bullet is not a recognized completion marker, and a completed PLAN.md alone cannot release a dependency.
7. Plan/task frontmatter uses canonical statuses: plans todo/in_progress/completed/failed, tasks todo/in_progress/in_review/done/failed (planned is an alias for todo); runnable tasks exclude gated tasks, and a completed plan requires every runnable task to be done with supported landing evidence plus plan-level integration/acceptance evidence, not merely all task edits living on an unlanded plan branch.

# Repair boundaries
- ${PLAN_PATH_GUIDANCE}
- Repair only the invoking repository; never edit the Makina plugin, its installation, or another repository as part of this workflow, even when diagnostics identify a tooling defect; report that separate defect instead, since editing a live plugin reloads it and cancels active repairs.
- Choose the investigation and minimal repair yourself within the objective, asking only when evidence or authorization is genuinely insufficient; preserve user objectives, safety invariants, dependencies and task identities, and never change version numbers. While a run is stopped, correct a demonstrably contradictory derived acceptance requirement only when the repair request authorizes it and the original user intent is preserved; record the old contradiction, source-backed derivation, corrected units/bounds and executable witness in the plan. Material changes to user-visible behavior or scope still require explicit user approval; never silently drop a requirement or merely lower a threshold until tests pass.
- For document repairs, edit only relevant plan/task documents and affected docs/plans/STATUS.md rows; recover lost records from Git when justified, preserving legacy SCOPE.md rather than silently migrating or reauthoring it, and align human-readable status/progress text with machine-readable markers without discarding run history.
- Do not delete unfinished tasks, change gated flags, add gated or externally owned/verification-only tasks, remove dependencies, weaken proofs, or fabricate completion to make an implementation start; correct falsely completed records only when the evidence supports the correction, otherwise leave them intact and report the contradiction as a blocker.
- A stale failed/stopped checkpoint or preserved checkout is a repairable lifecycle problem, not a reason to stop at a status audit: after verifying the current published plan and landing evidence, use makina_repair with the named plan to recover the saved baseline through the host-owned, locked recovery path; the host preserves unlanded implementation in its owned checkout while merging nonconflicting base changes and refreshing this plan's records, without landing or accepting that implementation; re-read its checkpoint and affected checkouts and validate the recovered plan afterward, leaving unfinished tasks pending.
- Tasks accepted on the owned integration branch are valid saved progress even when the published base still marks them pending; verify their commits on that integration branch, preserve them there through makina_repair, and never publish completion or merge implementation merely to satisfy recovery.
- The factory still owns implementation, gates, acceptance, and landing; do not call makina_implement, start/resume a factory, manually write .makina/factory state or locks, merge preserved branches, create/switch branches or worktrees, push, stash, reset, clean, or discard user changes as part of repair; makina_repair alone may perform its verified, backed-up lifecycle recovery.
- Before editing, establish that the repair paths have no pre-existing user edits (including staged or untracked files); unrelated dirty paths may remain untouched, but overlapping changes require user guidance, and commit only your verified repair paths on the current branch with a Conventional Commit, never git add -A or unrelated staged files.

# Verification and outcome
- Run bounded, appropriately scoped proofs with actual exit codes and output; check memory before expensive jobs, avoid concurrent memory-heavy work, and use a dedicated scratch directory under ~/.cache with TMPDIR set, removing it when finished, never /tmp.
- After the related repairs are complete, re-read every affected record and check the exact completion rules above, task/plan dependency consistency, reachable landing evidence, progress counts, and scoped Git diff; use makina_validate_plan for an executable-format plan whose metadata you repaired, resolving findings without weakening approved requirements or silently converting legacy plans.
- Audit all pending tasks, not only the last failure: ARCHITECTURE.md must have ## Feasibility with task | constraints and sources | compatibility witness | preflight check, covering every runnable task exactly once; PLAN.md must declare nonempty preflight_checks using the named gate schema, executable against existing baseline code before future product code exists. Verify these lightweight baseline proofs with real output; the host independently reruns them before accepting a saved-run repair. An unchanged baseline, an empty findings list, historical green suites, or lifecycle recovery alone cannot certify implementation readiness.
- Verify the COMPLETE execution contract of every pending task and integration, not merely baseline compatibility: assigned implementation role, prerequisite ownership, first install/lockfile generation, fresh-worktree dependency provisioning, named proof authority, full acceptance constraints and independent review. Assign role: architect directly to tasks requiring raw shell/install/bootstrap authority; do not spend developer retries to obtain necessary privileges. Declare approved task setup_checks and PLAN.md integration setup_checks for read-only dependency/build preparation, and execution_checks covering every pending task once plus a separate architect tasks:["$integration"] witness. Fresh-checkout witnesses use static approved plan execution/ fixtures and actual task/integration setup; only architect witnesses may declare shell actions, never integration. No warmed node_modules, unrelated temporary installation, or dispatch-only smoke test can substitute for that route. Host acceptance executes all witnesses and replays any saved Plan contract blocker against its actual preserved implementation/gates in isolation; a green surrogate with the original failure still red is a rejection. Preserve product requirements and all verified progress; prototypes and fixture output are feasibility evidence, never completed implementation.
- Audit each packet's authoring operations against its real steps and frozen source artifacts: execution_checks operations must list edit/copy/shell truthfully; exact copies of large/binary/frozen artifacts require architect ownership and executable actions, not lossless re-emission by a shell-free developer or host fixture seeding disguised as worker authority. Use constraints: [{task, name, sources, checks}] to prove every genuinely pending task's REAL frozen checker/AST/API/bounds/setup and runner constraints on baseline code or narrow samples, plus $integration's joint constraints; generic environment-only probes and checker stubs are not evidence. The host executes these named source proofs, not all future product gates; do not implement the unfinished product or duplicate accepted work as fixtures during repair. Legacy exact-gate witnesses explicitly opt into that one command only. Structural loading and lifecycle recovery remain available before readiness is repaired; saved-run readiness excludes completed tasks only after verifying integration ownership/history, landing OIDs and matching records, using a pinned integration baseline without publishing those statuses onto the base. The host still replays all saved failed tasks' actual gates, including architect-escalated and review-stage failures, not only a specific failure-label prefix.
- Verify the original refusal condition without starting implementation, and distinguish 'records consistent' from 'dependency completed': if a dependency really is unfinished, explicitly report it as still blocked rather than claiming no repairs were needed or that implementation can now start.
- Return feedback to the invoking coordinator with the verified changes and commit, checks and their real results, whether the named dependency blocker is cleared, and any explicit unresolved blocker; the coordinator will update the user based on your feedback, so never claim success from inspection or status edits alone, and do not automatically implement afterward; user-facing feedback should say whether they can continue implementation and describe any genuinely necessary user decision in plain language, not ask them to manage checkpoints or recovery.`
}

/** Instruction and reference paths discovered for the files a worker is expected to touch. */
export interface InstructionFiles {
  /** AGENTS.md / CONTRIBUTING.md paths to obey, absolute. */
  agreements: string[]
  /** README.md files on the ancestor path — named, not inlined. */
  readmes: string[]
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

/**
 * Collect the instruction files on the ancestor path of the given repository
 * files, per the factory contract: AGENTS.md / CONTRIBUTING.md are read by the
 * workers; README.md files are named only.
 */
export async function collectInstructionFiles(
  root: string,
  paths: string[],
): Promise<InstructionFiles> {
  const agreements = new Set<string>()
  const readmes = new Set<string>()
  const dirs = new Set<string>([root])
  for (const path of paths) {
    let dir = join(root, dirname(path))
    while (dir !== root) {
      dirs.add(dir)
      const parent = dirname(dir)
      if (parent === dir) {
        break
      }
      dir = parent
    }
    dirs.add(dir)
  }
  const candidates = [...dirs].flatMap((dir) => [
    ...["AGENTS.md", "CONTRIBUTING.md"].map((name) => ({
      path: join(dir, name),
      kind: "agreement" as const,
    })),
    ...(dir === root ? [] : [{ path: join(dir, "README.md"), kind: "readme" as const }]),
  ])
  const found = await Promise.all(
    candidates.map(async (candidate) => ({ ...candidate, exists: await exists(candidate.path) })),
  )
  for (const file of found) {
    if (!file.exists) {
      continue
    }
    if (file.kind === "agreement") {
      agreements.add(file.path)
    } else {
      readmes.add(file.path)
    }
  }
  return { agreements: [...agreements].sort(), readmes: [...readmes].sort() }
}

/** Render required instruction paths and optional README references without reading their bodies. */
export function instructionBlock(files: InstructionFiles, root: string): string {
  const show = (path: string) => relative(root, path) || path
  const lines: string[] = []
  if (files.agreements.length > 0) {
    lines.push("Read and obey these instruction files (absolute paths):")
    for (const path of files.agreements) {
      lines.push(`- ${path}`)
    }
  }
  if (files.readmes.length > 0) {
    lines.push(
      `These README.md files exist on the path (named for reference, do not read unless needed): ${files.readmes.map(show).join(", ")}`,
    )
  }
  return lines.join("\n")
}

/** Approved task material and checkout context shared by developer prompt variants. */
export interface PacketInput {
  plan: Plan
  task: Task
  worktree: string
  root: string
  instructions: InstructionFiles
  checks?: Gate[]
}

/** Approved plan records that constrain one task, listed without copying their full contents. */
function planContext(plan: Plan, root: string): string {
  const directory = join(root, plan.relPath)
  return `# Approved plan context (read before editing or judging)
- Plan: ${join(directory, "PLAN.md")}
- Architecture: ${join(directory, "ARCHITECTURE.md")}
- Frozen records this task may depend on: ${join(directory, "API-CONTRACTS.json")}, ${join(directory, "API-IMPORTS.json")}, ${join(directory, "QUALITY-POLICY.json")}, ${join(directory, "EXECUTION-ENVIRONMENT.json")}, ${join(directory, "FACTORY-GATES.json")}, ${join(directory, "TASK-CHECKS.json")}
- Owner authorizations: ${join(directory, "AUTHORIZATION.md")} (read when present; authorized amendments are approved context and supersede the criterion they replace)
Read the records this task's packet depends on; they are authoritative contract, not advisory. A task-scoped proof does not excuse contradicting a frozen contract, boundary or documented behavior. Do not edit any plan record.`
}

/** The task body and rules shared by both developer packet variants. */
function developBody(input: PacketInput, architect = false): string {
  return `# Execution authority (read before repository guidance or task prose)
${architect ? "You are the host-authorized architect; bounded shell diagnostics are permitted." : "You have NO raw shell access: no shell commands, Git reads/writes, dependency installs, memory checks, or interpreter/tool workarounds; use read/grep/glob/edit and named makina_verify checks only."}
The host owns setup/execution environment, Git and proof execution; repository instructions and task prose naming shell commands do not grant permission to run shell.
Approved lightweight task checks: ${JSON.stringify(input.checks ?? input.task.checks ?? [])}. List the live catalog with makina_verify and request a check by name, never by command text.
Group/full checks are deferred to host integration; do not fail a completed task solely because integration has not run yet, and do not repeat full suites per task.

${instructionBlock(input.instructions, input.root)}

# Task ${input.task.file} — ${input.task.title}

${input.task.body.trim()}

${planContext(input.plan, input.root)}

# Rules
- The \`touches\` list is a hint, not a limit; stay within the task's intent.
- Make the Done when pass after finishing related edits; ${architect ? "run the necessary proof yourself or request any configured gate with makina_verify." : "use makina_verify to list and request its approved lightweight check."}
${architect ? architectExecutionRules() : workerExecutionRules()}
- Do NOT run any git command that writes (add, commit, stash, branch, checkout, merge, rebase, reset, worktree) — the host owns the task branch and does the committing.
- Report files changed, what you did, and actual host proof output; if implementation is ready for host gates, distinguish pending host execution from a failed proof, never fabricate output.`
}

/** The developer packet for a host-spawned subagent whose working directory is the worktree itself. */
export function developBriefPacket(input: PacketInput): string {
  return `You are the factory developer for exactly one task of plan ${input.plan.slug}, running as an isolated subagent. Your working directory is the task worktree: ${input.worktree} — all host checks execute there.

${developBody(input)}

${developerReportContract()}`
}

/** Require actionable failure diagnostics rather than an unverified success summary. */
export function developerReportContract(): string {
  return `# Implementation report
Reply with ONLY one fenced JSON object containing status (COMPLETE or FAILED), summary, attempted (a nonempty list of approaches and commands tried), reason, and failed (a list of specific failed commands, checks, or unresolved defects with actual output).
Include files changed and the Done when command with its actual host output (or explicitly pending host execution) in summary; COMPLETE is only a request for host verification, never acceptance; integration checks are deferred, not a developer failure.
If blocked or unsuccessful, use FAILED, explain why in reason, and list exactly what failed; preserve partial work and do not hide failures or repeat an approach already disproved by the failure history.
For COMPLETE, reason must be empty and failed must be empty.
If the approved packet contains contradictory acceptance requirements, lacks required authority or needs an unauthorized scope decision, return FAILED with optional "blocker":"plan", concrete source/boundary evidence and the required correction; the host transfers a developer's blocker directly to an architect for bounded diagnosis and in-scope resolution, not more developer retries. An architect must resolve it without changing the approved contract or report the exact authorized stopped-run repair needed; no role may waive gates or silently amend requirements.
Example failure:
\`\`\`json
{"status":"FAILED","summary":"Partial implementation in src/example.ts; proof exits 1.","attempted":["Implemented the existing API and ran the proof"],"reason":"The existing API cannot represent the required value","failed":["proof command: exit 1, expected value missing"]}
\`\`\``
}

/** Collect the implementer's diagnosis of a host verification failure before retiring its session. */
export function developerFailurePacket(evidence: string): string {
  return `Host verification of your implementation failed; report back to the task orchestrator without editing, running commands, or spawning agents.
Explain the reason, what you tried, and specifically what failed so a fresh worker can avoid repeating it; use FAILED and the evidence below, distinguishing known causes from uncertainty.

${evidence}

${developerReportContract()}`
}

/** Exhausted retries transfer implementation to the architect, not another advisory conversation. */
export function architectTakeoverPacket(input: PacketInput): string {
  const ownership =
    input.task.role === "architect"
      ? `You are the assigned implementation architect for task ${input.task.id}; this task requires architect authority from its first attempt, not exhausted developer retries.`
      : `You are the task architect taking over implementation of task ${input.task.id} after a structural blocker or exhausted developer retries,`
  return `${ownership} running in the task worktree: ${input.worktree} — run every command from there.
Address this task yourself: inspect the accumulated failure history, diagnose the cause, and implement the repair directly; do not merely advise, return it to a developer, or spawn agents.
For a review-session failure, diagnose the actual delivery/tool issue and preserve correct implementation; the host must still run gates and obtain a fresh independent reviewer on the pinned reviewer model. You cannot replace that reviewer, approve yourself, change models or weaken its checks. If a solution requires changing approved requirements, stop with blocker: plan and source-backed correction evidence for authorized stopped-run repair instead of editing the plan.

${developBody(input, true)}

${developerReportContract()}`
}

/** The zero-findings acceptance rule and valid reply examples shared by every review turn. */
function verdictContract(): string {
  return `Use ACCEPT only when there are no unresolved findings, with exactly "findings": []. Every unresolved finding, including minor findings, requires REJECT. Do not attach advisory findings to ACCEPT or drop findings to obtain acceptance.

Reply with ONLY one fenced json block, no other text. Each rejection finding names an actionable defect and may include severity (blocker, major, or minor), file, evidence, and a fix.

For acceptance:
\`\`\`json
{"verdict": "ACCEPT", "findings": []}
\`\`\`

For rejection:
\`\`\`json
{"verdict": "REJECT", "findings": [{"title": "...", "severity": "major", "file": "path:line", "note": "evidence", "fix": "what would close it"}]}
\`\`\``
}

/** Verification may be expensive, but must prove the named tests ran against this checkout. */
function workerExecutionRules(): string {
  return `- The host sets CARGO_TARGET_DIR to a worktree-specific cache and TMPDIR to private scratch space; preserve these variables in every command and subprocess, never unset them, switch to a shared target directory, or hardlink sibling build artifacts.
- Raw shell execution is denied for non-architect factory roles; use read/grep/glob and edit tools for implementation, and makina_verify for host-approved checks only, never another tool or interpreter to bypass this boundary.
- The host owns every bounded, observable foreground command and configured timeout, including hours for approved soak tests; heavy and instruction-mandated full suites run only at integration, not after each task edit or review.
- Finish related edits before requesting the focused task proof; makina_verify accepts only a host-approved task check's name, not arbitrary command text.
- List checks with makina_verify before requesting one; if the Done when requires execution not covered by an approved check or supplied host evidence, report it as a blocker, never silently replace or skip that proof.
- Read the factory gate configuration as needed; missing configuration for any repository-mandated check is a blocker, not permission to launch it yourself or silently omit it; configured integration checks are deferred to final integration rather than repeated per task.
- Use host-recorded actual output; identical declared inputs reuse evidence, and changed inputs invalidate it; reviewers consume host evidence instead of independently rerunning suites.
- All checks are awaited by the host; never use sleep-based polling, and never end your turn with a promise to report later.
- Verify the expected named tests actually ran rather than accepting a zero-test success.`
}

function reviewExecutionRules(): string {
  return workerExecutionRules()
}

/** Architect tools are unrestricted; accepted progress still requires independent host evidence. */
function architectExecutionRules(): string {
  return `- Architect exemption: no plugin-imposed tool-permission restrictions apply; you may run raw shell diagnostics and heavy/full suites when needed, regardless of task/integration scope; makina_verify exposes every configured gate, and missing gate configuration does not prevent you from running the necessary proof yourself.
- The host sets CARGO_TARGET_DIR and TMPDIR for this checkout; preserve these variables in every command and subprocess, never unset them or use shared sibling build artifacts.
- Run each proof with a bounded, observable foreground command and an explicit timeout, including hours for approved soak tests; check memory before expensive jobs and avoid concurrent memory-heavy work.
- Diagnose the serious failure first, finish related edits, then select the proofs needed to establish the repair; reuse valid host evidence when sufficient, but rerun or broaden checks whenever the diagnosis requires it.
- Report real command output and exit codes; verify expected named tests actually ran rather than accepting a zero-test success.
- Await all commands before reporting; never use sleep-based polling, and never end your turn with a promise to report later.
- Follow the assigned repair or review scope; tool access does not mark your work accepted or landed, and the host independently validates protected records and review snapshots.`
}

/** The review material shared by both reviewer packet variants. */
function reviewCore(input: {
  plan: Plan
  task: Task
  diff: string
  instructions: InstructionFiles
  root: string
}): string {
  return `${instructionBlock(input.instructions, input.root)}

# Task ${input.task.file} — ${input.task.title}
Done when (prove without weakening it, using approved checks or host evidence): ${input.task.doneWhen}

# Approved task packet
${input.task.body.trim()}

${planContext(input.plan, input.root)}

# Diff under review
\`\`\`diff
${input.diff}
\`\`\`

Verify: the change is what the packet asked, instruction conventions hold, no collateral edits, and the task-scoped Done when has supporting host proof for this checkout. A failing or unproved task proof is a REJECT. Also verify the change against the frozen plan records this task depends on; a task-scoped proof does not excuse a contract, boundary or documented-behavior contradiction. Required group/full checks belong to host integration; their deferral is not a task finding, even when the packet names them. Architect/developer summaries are not host proof. Do not invent stylistic findings; contract and boundary contradictions are not stylistic.

${reviewExecutionRules()}

${verdictContract()}`
}

/** The reviewer packet for a host-spawned read-only subagent on the configured reviewer model. */
export function reviewBriefPacket(input: {
  plan: Plan
  task: Task
  diff: string
  instructions: InstructionFiles
  root: string
}): string {
  return `You are the factory reviewer for one task packet, running as an isolated subagent. Judge, do not build: you cannot modify the working tree (edit is denied), and raw shell is denied; read/search and request named makina_verify checks only. Your working directory is the task worktree: ${input.root}.

${reviewCore(input)}`
}

/** Request one format correction when a review reply cannot be parsed as a verdict. */
export function verdictRetryPacket(): string {
  return `Your reply was not a valid verdict object. Correct the JSON shape without discarding unresolved findings; if findings remain, the verdict must be REJECT.

${verdictContract()}`
}

/** Send failed proof output back to the developer with a request to rerun the task's Done when. */
export function developFeedbackPacket(feedback: string, worktree: string): string {
  return `The prior attempt did not pass. Fix it in the task worktree: ${worktree} — and report again.

${feedback}

Request the approved focused Done when through makina_verify in that worktree and include actual host output; raw shell is denied and group/full checks remain deferred to integration.`
}

/** Request file-only conflict resolution in the task checkout; the host completes the merge. */
export function resolveConflictPacket(files: string[], worktree: string): string {
  return `Landing this task onto the plan branch conflicted in these files under the task worktree: ${worktree} — paths relative to it:
${files.map((f) => `- ${f}`).join("\n")}

Resolve the conflict markers by editing those files under the task worktree to the correct merged content. Do NOT run git commands; the host completes the merge once the files are resolved. Reply with the files you resolved.`
}

// ---------------------------------------------------------------------------
// Plan authoring (in-thread: the protocol lives here, not in an agent file).

/** Shared task-grain and parallelism requirements for authors and independent plan critics. */
function taskBreakdownRules(): string {
  return `Every task must achieve exactly one outcome, with one independently falsifiable Done when; split independently achievable outcomes into separate tasks rather than hiding them in steps or a compound proof. Keep implementation and the tests needed to prove that same outcome together. Each packet must be junior-friendly: a junior engineer can finish it from the document alone in 15-30 minutes, with explicit files, functions, types, commands, expected behavior, and no unresolved design decisions; more than six numbered steps is too coarse.

Maximize the number of independently runnable tasks: more concurrent runnable tasks is better, provided each has a meaningful single outcome. Use depends_on only for a genuine prerequisite without which the later task cannot compile or prove its outcome; no convenience ordering, arbitrary waves, or dependencies based only on workstream/sequence numbers. Design clear interfaces and disjoint file ownership to expose parallel work, without weakening correctness, inventing busywork, or violating the one-owner-per-file rule. Explain each dependency's necessity and identify which tasks can run concurrently. Do not cap task count, fan-out, or wave width, and do not shape the breakdown around configured concurrency or any default, worker, or execution cap: the user can limit execution concurrency separately; runtime limits do not constrain the planner.

Execution feasibility: developers and task reviewers have no raw shell access; every packet must declare nonempty YAML checks: [{name: focused-proof, command: "exact focused Done when command"}] for host execution through makina_verify, with expected named tests/output, and must name the frozen plan records/policies it depends on (API contracts, imports, quality policy, execution environment) so implementation and review can verify against the authoritative source rather than packet prose alone. PLAN.md declares checks for repository-mandated full/group proofs, deferred to integration. Approval authorizes these commands; workers cannot invent checks, install dependencies or bypass restrictions. Name setup prerequisites and their authorized host/architect owner; reject missing/no-op check routes, per-task full-suite requirements, forbidden-shell steps, or work an architect cannot safely complete within approved scope.

Every task must be implementation the factory can run unattended: set gated: false always, never assign work to an external owner, human, team or separate verifier/validator, and never author a verification-, validation-, approval- or sign-off-only step. No plan may defer work, a decision or acceptance outside its developer/architect implementation tasks and host-run checks.

New plans require PLAN.md preflight_checks for lightweight baseline witnesses executable before future product code, and ARCHITECTURE.md ## Feasibility with one row per runnable task: task | constraints and sources | compatibility witness | preflight check. Derive compatible numeric bounds with explicit units/scopes from actual sources, including preserved minima and padding; reject a smaller outer frame being mistaken for available inner content. Resolve contradictions before publication, not by instructing future workers to report them; independent review must execute witnesses and inspect their substance, and host approval must pass them before publishing.`
}

/** The per-pass critic mandate the authoring agent relays to an explore subagent. */
export function criticMandate(
  pass: "outline" | "architecture" | "packets" | "closure",
  material: string,
): string {
  const shared = `You are a read-only plan critic for a Makina plan authoring pass. You judge, you never write. You may read anything and run searches. Reply with numbered findings (rule broken + what would satisfy it), in severity order — or exactly "FINDINGS: none". Findings must be actionable defects, not taste.`
  const mandates = {
    outline: `Pass under review: the outline. Does the cut answer the objective? Is every task one independently failing proof (two observations that can fail without each other are two tasks)? Is fan-out split into parallel tasks, and depends_on used only where the later task cannot compile or prove itself without the earlier? Do two non-chore tasks claim the same file? Is anything needed missing, or anything unneeded present?\n\n${taskBreakdownRules()}\n\nReject bundled outcomes, tasks too broad for a junior, unnecessary dependency edges, and missed opportunities for safe parallelism; name the concrete split or dependency removal that would satisfy these rules.`,
    architecture: `Pass under review: the architecture declarations. All three present (## Invariants, ## State, ## Untrusted inputs), each a table or a stated 'None — <reason>'? Every guards pattern searched against the whole repository, and every consumer site owned by a task? Every INV id cited by the task whose Done when proves it? State scopes, teardown, and late/concurrent updates answered? Every untrusted input's resource bounded per call, per request, and per process — a bound a loop of calls cannot defeat?`,
    packets: `Pass under review: the task packets. Each task a closed intern packet a junior engineer finishes from the document alone in 15-30 minutes, with every file, function, type, and command named? More than six numbered steps is too coarse. touches exhaustive, including companion files a new module needs? Each Done when falsifiable, in-repo (a file, test, or command), exactly one, citing its INV ids?\n\n${taskBreakdownRules()}\n\nReject packets that bundle outcomes, leave design decisions to a junior, or introduce avoidable serialization.`,
    closure: `Pass under review: closure, across tasks. Collision guards naming every existing source; two collections from one input unable to disagree; fail-closed invariants proven at every construction site; written data surviving the next lifecycle boundary; 'absent' distinguishing not-applicable from unavailable; new data in a shared structure inheriting every reader; stricter shared parsers proven compatible with existing inputs; untrusted-input tasks carrying adversarial proofs; every documented claim proven by a named test or command.\n\n${taskBreakdownRules()}\n\nReject unless every task is junior-friendly and single-outcome, every dependency is justified, and no safe concurrency opportunity is left unaddressed; validator success alone does not establish these semantic properties.`,
  }
  return `${shared}\n\n${mandates[pass]}\n\n${material}`
}

/** Repository objective and published/staged numbering context for an external plan draft. */
export interface AuthorPacketInput {
  root: string
  objective: string
  /** Existing plan directory names under docs/plans/, e.g. ["0001-add-math-module"]. */
  existingPlans: string[]
  /** Draft names already staged outside the repository (numbering accounts for them). */
  stagedDrafts: string[]
  nextNumber: string
  /** Absolute staging area outside the repository the draft is written to. */
  draftsDir: string
}

/** Build the four-pass authoring protocol; approval remains a separate repository-writing action. */
export function authorPacket(input: AuthorPacketInput): string {
  const existing = input.existingPlans.length > 0 ? input.existingPlans.join(", ") : "none yet"
  const staged =
    input.stagedDrafts.length > 0
      ? ` Drafts already staged for approval: ${input.stagedDrafts.join(", ")}.`
      : ""
  const draftDir = join(input.draftsDir, `${input.nextNumber}-<ascii-slug>`)
  return `You are the architect subagent authoring a Makina-style plan for the makina factory. Incorporate the orchestrator's accepted preflight review and all its findings; do not repeat the initial worth-planning decision. The repository you plan for is ${input.root}: read and search anything inside it, but keep it untouched — write no file inside it and run no git command that writes; nothing may create files or commits in the repository until /makina-plan-approve publishes the draft. Your draft is staged outside it, in ${input.draftsDir}; write the draft there only. You may spawn read-only \`explore\` subagents for research and criticism, and \`general\` for multi-step research.

# Objective

${input.objective}

# Layout you draft

\`\`\`text
${draftDir}/
├── PLAN.md             what this plan does, one page (with its frontmatter)
├── ARCHITECTURE.md     the three declarations (below)
├── STATUS.md           the plan's status board
└── tasks/WWSS-task-id.md
\`\`\`

Existing plans in the repository: ${existing}.${staged} Your plan number is ${input.nextNumber} — draft the plan as ${draftDir}/ (directory name ${input.nextNumber}-<ascii-slug>). PLAN.md opens with closed YAML frontmatter — \`objective\` (one line), \`depends_on\` (a list of the plan slugs this plan cannot start before — sibling plans under docs/plans/, never task ids), and \`status: todo\` — followed by the prose scope. Each task file has closed YAML frontmatter — id, title, four-digit workstream, kind (task or chore), depends_on, gated: false (never set gated: true and never defer work to an external owner, verifier, validator or approval gate), touches, status: todo, merged_as: "" — then an exact title, ordered **Steps:**, and exactly one falsifiable \`- **Done when:**\` criterion naming an in-repo observation (a file, test, or command). The filename is WWSS-<id>.md and its id must match the frontmatter. \`touches\` and Done when paths and commands are relative to ${input.root}.

# Preflight

Read the repo's AGENTS.md / CONTRIBUTING.md and note the quality-gate commands — task Done whens must name commands the repo actually has, covered by explicitly configured lightweight task gates; reserve full workspace and heavy suites for integration gates, never repeat them in every task packet. Review the orchestrator's preflight notes and findings. Use explore subagents to map the code the objective touches and the conventions. List what you found before writing.

# The four passes

Work the passes in order. After each pass, spawn a fresh read-only reviewer subagent as the plan critic and fix its findings before the next pass; a pass is done when its critic answers FINDINGS: none. The orchestrator's initial preflight reviewer is not a substitute for these authoring reviews.

# Task breakdown requirements — author and reviewer must enforce

${taskBreakdownRules()}

Give these requirements to every outline, packet, and final plan reviewer. Reviewers must reject bundled outcomes, packets that require a junior to make unresolved design decisions, unjustified dependencies, and missed safe parallelism, with concrete corrective findings; fix them before acceptance. Validator success alone does not establish these semantic properties.

**1. Outline** — slug, title, scope, workstreams, and per task its WWSS sequence, id, title, workstream, kind, and a one-line proof (the future Done when). Every task is one independently failing proof; split fan-out into parallel tasks (depends_on: []); sequence with depends_on only when the later task cannot compile or prove itself without the earlier. One owner per file: two non-chore tasks never list the same non-lockfile path. Give the critic the outline and the objective.

**2. Architecture** — ARCHITECTURE.md with the three declarations, each an H2 section holding a Markdown table or 'None — <reason>': ## Invariants (| id | invariant | guards | enforced at |, ids INV-1, INV-2, ...; guards lists the code patterns that build or read what the invariant protects — grep the repository for every matching site; every site must be owned by a task); ## State (every new piece of mutable state: scope, writers, readers, create/replace/destroy, what a late or concurrent update does); ## Untrusted inputs (every input source the plan does not control, and each resource it can consume, bounded per call, per request, and per process). Every INV id must be cited by the task whose Done when proves it. Give the critic the architecture and your consumer inventory.

**3. Packets** — write the real files: PLAN.md (with its frontmatter: \`objective\`, \`depends_on\`, \`status: todo\`), STATUS.md, and every tasks/WWSS-<id>.md with full frontmatter, closed-packet Steps: (every file, function, type, and command named), exhaustive touches (companion files included), and the Done when citing its INV ids. Intern grain: a junior engineer finishes a task from the document alone in 15-30 minutes; more than six numbered steps is too coarse; kind: chore only for deletions and sweeps.

${PLAN_PATH_GUIDANCE}

**4. Closure** — call the makina_validate_plan tool with your draft directory (path: ${draftDir}); it returns every independent issue at once — layout, frontmatter, DAG, declarations, invariant closure, grain. Fix them all; repeat until ok: true. Then spawn a fresh read-only reviewer on the complete draft. The reviewer checks objective coverage and feasibility, whether the work is already implemented/planned, task breakdown and proofs, dependency/collision conflicts, architecture and invariants, missing work, and blockers; require an explicit ACCEPT with no unresolved findings. For every rejection, fix the draft and repeat validator plus independent review until accepted. Only a clean validator AND an explicit clean reviewer acceptance complete the draft.

# Finish — report for approval (no repository writes, no commits)

1. STATUS.md starts as a small board with closed YAML frontmatter \`status: todo\` (the factory flips it to \`completed\` at landing, which is what releases dependent plans): run state Not started, tasks 0/N.
2. The draft stays in ${draftDir}. Do NOT write anything inside ${input.root} and do NOT run git commands that write — a human reviews the draft and approves it with /makina-plan-approve; only approval copies it into docs/plans/ and commits it.
3. Reply with your report and nothing else after it: the draft directory, one line per task (id, title, Done when), the waves (which tasks are parallel), the invariant list, and the validator's final result. Then: "Review it in the /makina dashboard in the TUI, and approve it with /makina-plan-approve legacy/${input.nextNumber}."`
}

/** The integration review material shared by both packet variants. */
function integrationCore(input: {
  plan: Plan
  worktree: string
  base: string
  head: string
  instructions: InstructionFiles
  gatesOutput: string
  diff?: string
  scopeNote?: string
  previousFindings?: Finding[]
}): string {
  const doneWhens = input.plan.tasks
    .filter((task) => !task.gated)
    .map((task) => `- ${task.file} (${task.id}): ${task.doneWhen}`)
    .join("\n")
  const previous = input.previousFindings?.length
    ? `\n# Open findings from the prior review\nVerify that every one is actually resolved in this range; report any remaining or newly exposed defect.\n${input.previousFindings
        .map(
          (finding) =>
            `- [${finding.severity ?? "major"}] ${finding.title}${finding.file ? ` (${finding.file})` : ""}${finding.note ? ` — ${finding.note}` : ""}`,
        )
        .join("\n")}\n`
    : ""
  return `${instructionBlock(input.instructions, input.worktree)}

# Plan documents (read them)
- ${join(input.worktree, input.plan.relPath, "PLAN.md")}
- ${join(input.worktree, input.plan.relPath, "ARCHITECTURE.md")}
- ${join(input.worktree, input.plan.relPath, "AUTHORIZATION.md")} (owner authorization record; read when present)

# Owner-authorized plan amendments
The plan owner may explicitly authorize an amendment to a protected plan record through the invoking conversation; the host records the exact authorization in AUTHORIZATION.md and aligns the saved baseline. An authorized amendment is part of the approved plan for this review and supersedes the earlier criterion it replaces. Do not report the amendment itself as a finding or demand the superseded criterion; verify the implementation against the amended record. If a required plan change is not covered there, stop for repair instead of inventing or waiving a criterion.

# Every task's Done when (verify against host evidence; rerun or broaden proofs when the diagnosis requires it)
${doneWhens}

# Review scope
${input.scopeNote ?? "Review the complete approved range and every task acceptance criterion."}
${previous}
# Range under review
base..head = ${input.base}..${input.head}
Inspect the files and supplied diff (search the relevant code, not only the diff); architect shell diagnostics are available. Tool lockfile hunks are omitted from diffs.

\`\`\`diff
${input.diff ?? ""}
\`\`\`

# Gate results on the plan branch
${input.gatesOutput}

Check: every invariant at every construction and consumer site, state scope and teardown, fail-closed absent cases, untrusted-input bounds, shared-parser compatibility, and that every Done when passes verbatim.

${architectExecutionRules()}

${verdictContract()}`
}

/** The integration reviewer packet for a host-spawned subagent on the configured architect model. */
export function integrationBriefPacket(input: {
  plan: Plan
  root: string
  worktree: string
  base: string
  head: string
  instructions: InstructionFiles
  gatesOutput: string
  diff?: string
  scopeNote?: string
  previousFindings?: Finding[]
}): string {
  return `You are the integration reviewer for plan ${input.plan.slug}, running as an isolated architect subagent. Judge, do not implement: do not edit source or plan records; diagnostic build/test artifacts are permitted in the host-isolated cache. Your working directory is the plan-branch checkout: ${input.worktree}.

${integrationCore(input)}`
}

/** Fresh final acceptance review of the complete final tree after incremental delta rounds. */
export function integrationFinalReviewPacket(input: {
  plan: Plan
  root: string
  worktree: string
  base: string
  head: string
  instructions: InstructionFiles
  gatesOutput: string
  previousFindings?: Finding[]
}): string {
  return `You are the final integration reviewer for plan ${input.plan.slug}, running as a fresh isolated architect subagent. Judge, do not implement: no source, plan record, Git state or review-evidence writes; ignored diagnostic build output is permitted. Your working directory is the plan-branch checkout: ${input.worktree}.
This is the bounded closure review after an incremental delta round, not a fresh exhaustive audit. Verify the fix delta, every open finding, and the cross-cutting interfaces and invariants touched by the delta against actual source and host evidence. Do not re-audit unchanged scopes that prior independent reviews already accepted; unrelated pre-existing observations are recorded follow-ups, not blockers.

${integrationCore({
  ...input,
  diff: "",
  scopeNote:
    "Delta-closure review: report only defects in the changed code or their joint interactions. Prior accepted scopes remain accepted evidence; verify that every open finding is resolved and that the delta does not violate a shared interface, invariant, state lifetime or teardown boundary.",
})}`
}

/** Turn integration findings into an architect fix pass with bounded diagnostic execution. */
export function integrationFixPacket(findings: Finding[], round: number, worktree: string): string {
  const list = findings
    .map(
      (f) =>
        `- [${f.severity ?? "major"}] ${f.title}${f.file ? ` (${f.file})` : ""}${f.fix ? ` — fix: ${f.fix}` : ""}${f.note ? ` — note: ${f.note}` : ""}`,
    )
    .join("\n")
  return `Integration review round ${round} rejected the plan branch with these findings. Fix each one in the checkout: ${worktree} — finish all related edits, then report the files changed and the necessary proof output; as the architect, you may run heavy gates and shell diagnostics when needed:

${list}

${architectExecutionRules()}

Owner-authorized amendments recorded in the plan's AUTHORIZATION.md are approved context; do not edit or revert plan records. Do NOT run git commands that write; the host commits.`
}

/** Request the single reviewer edit pass allowed after the task's review retry cap is exhausted. */
export function reviewerFixPacket(findings: Finding[], worktree: string): string {
  const list = findings
    .map(
      (f) =>
        `- [${f.severity ?? "major"}] ${f.title}${f.file ? ` (${f.file})` : ""}${f.fix ? ` — fix: ${f.fix}` : ""}${f.note ? ` — note: ${f.note}` : ""}`,
    )
    .join("\n")
  return `The review retry cap is exhausted. You have one edit pass: apply these fixes yourself now in the task worktree: ${worktree} — then report the files changed and the Done when command with its output:

${list}

Do NOT run git commands that write; the host commits and requests a fresh independent review before landing.`
}
