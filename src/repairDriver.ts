import { createHash } from "node:crypto"
import { lstat, readFile, readlink } from "node:fs/promises"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { parseDeveloperReport } from "./developerReport.ts"
import { errorMessage } from "./errorMessage.ts"
import { type ReadinessModelLookup, verifyRepairFeasibility } from "./feasibility.ts"
import { gitOk } from "./git.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { verifyFactoryRunRecovery } from "./recover.ts"
import {
  finishRoleSession,
  type PromptOptions,
  promptAndExtract,
  type SessionApi,
  spawnSession,
  taskRoleApi,
} from "./sessions.ts"
import { structuredReply } from "./structuredReply.ts"
import type { TaskDriver, TaskProgress } from "./taskOrchestrator.ts"
import type { FactoryConfig } from "./types.ts"
import { parseVerdict } from "./verdict.ts"
import { architectVerificationRules } from "./verification.ts"

export type RepairRole = "orchestrator" | "reviewer" | "architect"

/**
 * Roles with their own pinned model: the orchestrator, and the architect that
 * runs both repair passes and independent review passes. The factory's
 * developer and reviewer overrides never apply to repair workers.
 */
export type RepairModelRole = "orchestrator" | "architect"

/** One repair scope and its pinned roles; workers never own acceptance or factory lifecycle state. */
export interface RepairDriverOptions {
  api: SessionApi
  root: string
  parentId: string
  brief: string
  config: FactoryConfig
  models: Record<RepairModelRole, string>
  turns: PromptOptions
  modelExists?: ReadinessModelLookup
}

/** Host-enforced architect repair/review loop, with bounded passes and independent acceptance. */
export class RepairDriver implements TaskDriver {
  readonly initial: TaskProgress = {
    stage: "architect",
    done: false,
    evidence:
      "Repair the targeted plans, then obtain independent review of the original refusal and required proofs.",
  }
  private readonly options: RepairDriverOptions
  private readonly api: SessionApi
  private readonly children = new Set<string>()
  private stage: TaskProgress["stage"] = "architect"
  private architectPasses = 0
  private readonly history: string[] = []
  private report?: string
  private revision = ""
  private terminal?: TaskProgress

  constructor(options: RepairDriverOptions) {
    this.options = options
    this.api = taskRoleApi(options.api, options.parentId)
  }

  /** Only the bound orchestrator advances workers; success requires a fresh, unchanged review snapshot. */
  async advance(instructions: string, signal: AbortSignal): Promise<TaskProgress> {
    if (this.terminal) return this.terminal
    signal.throwIfAborted()
    try {
      return this.stage === "review"
        ? await this.review(instructions, signal)
        : await this.repair(instructions, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (this.children.size)
        return this.fail(`Role cleanup could not be confirmed: ${errorMessage(error)}`)
      return this.reject(`Role execution failed: ${errorMessage(error)}`)
    }
  }

  /** Redirect a deadlocked repair to a fresh architect pass, never bypassing independent review. */
  escalate(instructions: string, signal: AbortSignal): Promise<TaskProgress> {
    signal.throwIfAborted()
    if (this.terminal) return Promise.resolve(this.terminal)
    this.stage = "architect"
    this.history.push(
      `Orchestrator escalation: ${instructions || "Repair is deadlocked; diagnose and take over directly."}`,
    )
    return Promise.resolve(this.progress(this.history.join("\n\n")))
  }

  private async repair(instructions: string, signal: AbortSignal): Promise<TaskProgress> {
    if (this.architectPasses >= this.options.config.integrationReviewIterations)
      return this.fail("Architect repair/review budget exhausted")
    this.architectPasses += 1
    this.report = await this.worker("architect", instructions, signal)
    const report = parseDeveloperReport(this.report)
    if (!report)
      return this.fail(
        `Invalid repair report: return one JSON object with status, summary, attempted, reason, and failed; no missing or contradictory diagnostics.\n${this.report}`,
      )
    if (report.status !== "COMPLETE")
      return this.reject(`Repair attempt did not complete:\n${this.report}`)
    this.revision = await repairSnapshot(this.options.root)
    this.stage = "review"
    return this.progress(
      `Worker report (not acceptance):\n${this.report}\nAn independent reviewer must now verify the targeted plans and original refusal.`,
    )
  }

  private async review(instructions: string, signal: AbortSignal): Promise<TaskProgress> {
    if ((await repairSnapshot(this.options.root)) !== this.revision)
      return this.reject(
        "Repository changed after repair; re-establish and verify the repair before review",
      )
    const reply = await this.worker("reviewer", instructions, signal)
    if ((await repairSnapshot(this.options.root)) !== this.revision)
      return this.reject(
        "Reviewer changed the repository; review is invalid and the changes must be investigated, not accepted",
      )
    const review = structuredReply(reply)
    const verdict = review ? parseVerdict(JSON.stringify(review)) : null
    if (!verdict)
      return this.fail(
        `Invalid independent review report; no repair audit was restarted.\n${reply}`,
      )
    if (verdict?.verdict !== "ACCEPT")
      return this.reject(`Independent review did not accept:\n${reply}`)
    if (!(review && reviewProofs(review)))
      return this.fail(
        `Reviewer acceptance has no valid targeted-plan proof record: ${reviewProofIssue(review)}; no repair audit was restarted.\n${reply}`,
      )
    const executionEvidence: string[] = []
    await (review.targets as string[]).reduce(async (previous, target) => {
      await previous
      await verifyFactoryRunRecovery(this.options.root, target)
      executionEvidence.push(
        ...(await verifyRepairFeasibility(
          this.options.root,
          target,
          signal,
          this.options.modelExists,
        )),
      )
    }, Promise.resolve())
    if ((await repairSnapshot(this.options.root)) !== this.revision)
      return this.reject(
        "Repository changed during the final continuation proof; obtain fresh review",
      )
    const evidence = `Targeted plans repaired and independently verified.\n${executionEvidence.join("\n")}\n${this.report}\n${reply}`
    this.terminal = { stage: "done", done: true, evidence, outcome: { ok: true, detail: evidence } }
    return this.terminal
  }

  private reject(evidence: string): TaskProgress {
    this.history.push(`${this.stage} failure:\n${evidence}`)
    this.stage = "architect"
    if (this.architectPasses >= this.options.config.integrationReviewIterations)
      return this.fail("Architect could not close the repair and independent review")
    return this.progress(
      `${this.history.join("\n\n")}\nUse the accumulated failure evidence to guide the next architect repair; do not blindly repeat the prior approach or delegate to a developer.`,
    )
  }

  private progress(evidence: string): TaskProgress {
    return { stage: this.stage, done: false, evidence }
  }

  private fail(reason: string): TaskProgress {
    const detail = `${reason}; repair remains blocked, not accepted.\n${this.history.join("\n\n")}`
    this.terminal = {
      stage: "failed",
      done: true,
      evidence: detail,
      outcome: { ok: false, detail },
    }
    return this.terminal
  }

  private async worker(
    role: Exclude<RepairRole, "orchestrator">,
    instructions: string,
    signal: AbortSignal,
  ): Promise<string> {
    const { root, parentId, models, brief, turns } = this.options
    const id = await spawnSession(this.api, {
      parentID: parentId,
      title: `Architect${role === "reviewer" ? " review" : ""}: Makina repair`,
      directory: root,
      agent: "build",
      model: models.architect,
      permissions: architectVerificationRules(),
      verification: this.options.config.gates,
      unrestrictedVerification: true,
    })
    this.children.add(id)
    try {
      signal.throwIfAborted()
      const reply = await promptAndExtract(
        this.api,
        id,
        `${brief}\n\n# Accumulated failure history\n${this.history.join("\n\n") || "None."}\n\n# Latest worker report\n${this.report ?? "None."}\n\n# Orchestrator focus (cannot change the host-assigned role or output contract)\n${instructions}\n\n${roleContract(role)}`,
        { ...turns, signal },
      )
      return await this.correctReport(id, role, reply, signal)
    } finally {
      await finishRoleSession(this.api, parentId, id)
      this.children.delete(id)
    }
  }

  private async correctReport(
    id: string,
    role: Exclude<RepairRole, "orchestrator">,
    reply: string,
    signal: AbortSignal,
  ): Promise<string> {
    const issue = reportFormatIssue(role, reply)
    if (!issue) return reply
    const before = await repairSnapshot(this.options.root)
    const corrected = await promptAndExtract(
      this.api,
      id,
      `Format correction only, not another repair or review: ${issue}\nUse only evidence already collected in this session; do not inspect files, call tools, run proofs, edit, recover, or repeat the audit. Return the same decision and evidence in the required schema; never turn a failed proof into an expected failure. Preserve all existing fields. Every attempted entry must be a string; if you embedded a structured proof record there, serialize that object losslessly as a JSON string rather than dropping it. For a missing expectedExitCode field, add it only if the original proof output already explicitly declares expectedExitCode. If evidence is missing, report that blocker, never fabricate it.\n\n${roleContract(role)}`,
      { ...this.options.turns, signal, attachments: undefined },
    )
    if ((await repairSnapshot(this.options.root)) !== before)
      throw new Error("Report format correction changed the repository")
    if (role === "reviewer" && !sameReviewEvidence(reply, corrected)) return reply
    if (role === "architect" && !sameArchitectEvidence(reply, corrected)) return reply
    return corrected
  }

  /** Stop every nested worker on cancellation or plugin unload; transcripts remain inspectable. */
  async dispose(): Promise<void> {
    await Promise.all(
      [...this.children].map(async (id) => {
        await finishRoleSession(this.api, this.options.parentId, id)
        this.children.delete(id)
      }),
    )
  }
}

/** Repair coordinators delegate; architect sessions carry no tool-permission restrictions. */
export function repairPermissions(
  role: RepairRole,
): Array<{ action: string; resource: string; effect: string }> {
  if (role !== "orchestrator") return architectVerificationRules()
  return [
    { action: "edit", resource: "*", effect: "deny" },
    ...[
      "makina_implement",
      "makina_repair_feedback",
      "subagent",
      "makina_task",
      "makina_repair",
    ].map((action) => ({ action, resource: "*", effect: "deny" })),
    { action: "shell", resource: "*", effect: "deny" },
    { action: "makina_task", resource: "*", effect: "allow" },
  ]
}

function roleContract(role: Exclude<RepairRole, "orchestrator">): string {
  if (role === "reviewer")
    return `# Independent read-only repair review architect
For intentional negative tests, declare expectedExitCode explicitly and explain the expected refusal in output; never relabel a failed required proof as an expected result, and do not treat genuinely unfinished downstream implementation as a failed lifecycle repair when the run is safely resumable and its records remain pending.
The expectedExitCode must be a JSON field on each negative check, NOT merely text in output: {"command":"git merge-base --is-ancestor <commit> HEAD","exitCode":1,"expectedExitCode":1,"output":"actual output (empty if silent)"} proves an intentionally absent ancestor; ordinary successful checks have exitCode:0 and expectedExitCode:0 (or omit expectedExitCode only when it is zero).
The repair protocol above is your verification checklist, NOT permission to edit or invoke recovery; inspect the actual repository independently, rerun the targeted plans' relevant validation and original refusal checks without starting implementation, and verify landing evidence, completion/dependency consistency, preserved scope, and worker claims against real command exit codes and output.
Reject incomplete repairs, fabricated completion, weakened requirements, or unexplained edits; a developer saying COMPLETE or passing syntax checks is not evidence the targeted plans are repaired; an unresolved implementation-resume failure cannot be excluded merely because a document change succeeded.
Audit every pending packet's feasibility, including unstarted tasks: independently derive bounds and units from source, verify compatibility witnesses and baseline preflight_checks, and trace each original failure to its actual correction; lifecycle consistency alone cannot justify ACCEPT, and contradictory acceptance must be repaired within authorized intent or remain a blocker.
Audit every pending task's complete execution route and the integration route: role assignment and actual permissions, prerequisite/setup ownership, first dependency install and lockfile creation, fresh sibling worktree preparation, exact proof command and its runner/input closure, review and joint acceptance constraints. Require execution_checks covering all pending tasks and $integration with approved static fixtures, real setup_checks and architect-only shell actions where needed; do not accept a manual installation in a different temporary directory as proof the host provisions actual worktrees. Require bootstrap/native/setup tasks to be assigned role: architect directly when developer tools cannot implement them. Verify saved structural failures against the preserved implementation's actual gate, not only a prototype; the host independently repeats that proof. A green baseline compatibility script or an orchestrator reaching dispatch is not full execution readiness.
Individually audit packet steps against declared execution operations: edit-only developers cannot perform exact filesystem copies of large/frozen artifacts, and host fixture seeding does not prove that authority. Require architect ownership and demonstrated actions for copy/shell operations. Prefer constraints: [{task, name, sources, checks}] with tracked real sources and baseline/narrow-sample proofs covering each pending task and $integration; inspect real gate/AST/API/policy constraints, required external names, boundary values, setup and runner authority, not unrelated generic tests or checker stubs. Feasibility does not require all future product gates or unfinished implementations to exist; the host executes the declared source-specific checks rather than automatically running packet/full-product acceptance. Legacy exact-gate witnesses opt into their one explicit command. Structural validation/loading and safe lifecycle recovery are separate from readiness, so older metadata can be repaired; verify saved integration landings and matching records before excluding accepted tasks, use the pinned integration baseline, and never publish those completions on the base. Saved failure replay still applies to all failed tasks; independence and pinned models remain mandatory.
Return only JSON: {"verdict":"ACCEPT"|"REJECT","findings":[{"title":"specific failure","file":"path","fix":"required correction","note":"observed command and output"}],"targets":["targeted plan slug"],"checks":[{"command":"independent proof command actually run","exitCode":0,"output":"actual output (empty if silent)"}]}; ACCEPT requires zero findings, nonempty targets and checks, and successful relevant proofs of the targeted repair and original refusal; never edit, commit, recover lifecycle state, or spawn agents.`
  return `# Architect repair worker
Inspect all prior evidence, diagnose the root cause, and perform the repair yourself, not merely advise or return it to another developer.
Architect output schema: {"status":"COMPLETE"|"FAILED","summary":"targeted plans, changes and actual proof results","attempted":["actual approach or command and result"],"reason":"empty only for COMPLETE","failed":["actual failed proof or blocker"]}. Both attempted and failed are arrays of strings, never objects; for COMPLETE use failed:[], and independent review verdicts belong to the reviewer, not inside attempted.
Return only JSON with status (COMPLETE or FAILED), summary (targeted plans, actual changes, commits, original refusal check and proof results), attempted (nonempty list of approaches/commands), reason (empty only for COMPLETE), and failed (nonempty failed proofs/blockers for FAILED, otherwise []); COMPLETE is only a worker claim and must still pass independent review.`
}

function reportFormatIssue(
  role: Exclude<RepairRole, "orchestrator">,
  reply: string,
): string | undefined {
  if (role === "architect")
    return parseDeveloperReport(reply)
      ? undefined
      : "Invalid repair report: return one JSON object with status, summary, attempted, reason, and failed; preserve all diagnostics."
  const review = structuredReply(reply)
  const verdict = review ? parseVerdict(JSON.stringify(review)) : null
  if (!verdict) return "Invalid review JSON: return one unambiguous verdict object."
  if (verdict.verdict === "REJECT") return undefined
  return reviewProofIssue(review)
}

function reviewProofIssue(review: Record<string, unknown> | null): string | undefined {
  if (!review) return "missing review object"
  if (reviewProofs(review)) return undefined
  if (Array.isArray(review.checks)) {
    const index = review.checks.findIndex(
      (check) =>
        check && typeof check === "object" && check.exitCode !== (check.expectedExitCode ?? 0),
    )
    if (index >= 0)
      return `checks[${index}] has exitCode different from expectedExitCode (default 0); declare intentional negative-test expectedExitCode as a JSON field, not inside output`
  }
  return "targets must be nonempty plan slugs and checks must contain command, integer exitCode, optional matching expectedExitCode, and output"
}

/** A formatting retry cannot rewrite the verdict, targets, findings, or observed command results. */
function sameReviewEvidence(original: string, corrected: string): boolean {
  const before = structuredReply(original)
  const after = structuredReply(corrected)
  if (!(before && after)) return false
  return isDeepStrictEqual(before, after) || sameAnnotatedProofs(before, after)
}

const EXPECTED_EXIT_ANNOTATION = /\bexpectedExitCode\s*[:=]\s*(-?\d+)\b/u

function sameArchitectEvidence(original: string, corrected: string): boolean {
  const before = structuredReply(original)
  const after = structuredReply(corrected)
  if (!(before && after)) return false
  return Object.entries(before).every(([key, value]) =>
    key === "attempted"
      ? sameAttemptedEvidence(value, after[key])
      : isDeepStrictEqual(value, after[key]),
  )
}

function sameAttemptedEvidence(before: unknown, after: unknown): boolean {
  if (!(Array.isArray(before) && Array.isArray(after)) || before.length !== after.length)
    return false
  return before.every((entry: unknown, index) => {
    if (isDeepStrictEqual(entry, after[index])) return true
    if (!entry || typeof entry !== "object" || typeof after[index] !== "string") return false
    try {
      return isDeepStrictEqual(entry, JSON.parse(after[index]))
    } catch {
      return false
    }
  })
}

function sameAnnotatedProofs(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  if (!(Array.isArray(before.checks) && Array.isArray(after.checks))) return false
  const normalized = before.checks.map((check: unknown) => {
    if (!check || typeof check !== "object") return check
    const proof = check as Record<string, unknown>
    if (proof.expectedExitCode !== undefined || typeof proof.output !== "string") return proof
    const expected = EXPECTED_EXIT_ANNOTATION.exec(proof.output)?.[1]
    return expected === undefined ? proof : { ...proof, expectedExitCode: Number(expected) }
  })
  return isDeepStrictEqual({ ...before, checks: normalized }, after)
}

function reviewProofs(value: Record<string, unknown>): boolean {
  return (
    Array.isArray(value.targets) &&
    value.targets.length > 0 &&
    value.targets.every(
      (target) => typeof target === "string" && planDirectoryPattern.test(target),
    ) &&
    Array.isArray(value.checks) &&
    value.checks.length > 0 &&
    value.checks.every((check: unknown) => {
      if (!check || typeof check !== "object") return false
      const proof = check as {
        command?: unknown
        exitCode?: unknown
        expectedExitCode?: unknown
        output?: unknown
      }
      return (
        typeof proof.command === "string" &&
        proof.command.trim() !== "" &&
        Number.isInteger(proof.exitCode) &&
        proof.exitCode === (proof.expectedExitCode ?? 0) &&
        typeof proof.output === "string"
      )
    })
  )
}

async function repairSnapshot(root: string): Promise<string> {
  const head = await gitOk(root, ["rev-parse", "HEAD"])
  const diff = await gitOk(root, ["diff", "--binary", "HEAD"])
  const status = await gitOk(root, ["status", "--porcelain"])
  const paths = (
    await gitOk(root, [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      "docs/plans",
    ])
  )
    .split("\0")
    .filter(Boolean)
  const slugs = [
    ...new Set(
      paths
        .map((path) => path.split("/")[2])
        .filter((slug) => slug !== undefined && planDirectoryPattern.test(slug)),
    ),
  ]
  const protectedRecords = [
    ...paths,
    ".makina/factory.toml",
    ...slugs.map((slug) => `.makina/factory/${slug}/state.json`),
  ]
  const records = await Promise.all(protectedRecords.map((path) => recordDigest(root, path)))
  return createHash("sha256").update(JSON.stringify({ head, diff, status, records })).digest("hex")
}

async function recordDigest(root: string, path: string): Promise<string> {
  const file = join(root, path)
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!info) return `${path}:deleted`
  const content = info.isSymbolicLink() ? await readlink(file) : await readFile(file)
  return `${path}:${info.mode}:${createHash("sha256").update(content).digest("hex")}`
}
