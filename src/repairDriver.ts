import { createHash } from "node:crypto"
import { lstat, readFile, readlink } from "node:fs/promises"
import { join } from "node:path"
import { parseDeveloperReport } from "./developerReport.ts"
import { errorMessage } from "./errorMessage.ts"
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

/** One repair scope and its pinned roles; workers never own acceptance or factory lifecycle state. */
export interface RepairDriverOptions {
  api: SessionApi
  root: string
  parentId: string
  brief: string
  config: FactoryConfig
  models: Record<RepairRole, string>
  turns: PromptOptions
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
      return this.reject(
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
    if (verdict?.verdict !== "ACCEPT")
      return this.reject(`Independent review did not accept:\n${reply}`)
    if (!(review && reviewProofs(review)))
      return this.reject(`Reviewer acceptance has no valid targeted-plan proof record:\n${reply}`)
    await Promise.all(
      (review.targets as string[]).map((target) =>
        verifyFactoryRunRecovery(this.options.root, target),
      ),
    )
    if ((await repairSnapshot(this.options.root)) !== this.revision)
      return this.reject(
        "Repository changed during the final continuation proof; obtain fresh review",
      )
    const evidence = `Targeted plans repaired and independently verified.\n${this.report}\n${reply}`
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
      return await promptAndExtract(
        this.api,
        id,
        `${brief}\n\n# Accumulated failure history\n${this.history.join("\n\n") || "None."}\n\n# Latest worker report\n${this.report ?? "None."}\n\n# Orchestrator focus (cannot change the host-assigned role or output contract)\n${instructions}\n\n${roleContract(role)}`,
        { ...turns, signal },
      )
    } finally {
      await finishRoleSession(this.api, parentId, id)
      this.children.delete(id)
    }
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
The repair protocol above is your verification checklist, NOT permission to edit or invoke recovery; inspect the actual repository independently, rerun the targeted plans' relevant validation and original refusal checks without starting implementation, and verify landing evidence, completion/dependency consistency, preserved scope, and worker claims against real command exit codes and output.
Reject incomplete repairs, fabricated completion, weakened requirements, or unexplained edits; a developer saying COMPLETE or passing syntax checks is not evidence the targeted plans are repaired; an unresolved implementation-resume failure cannot be excluded merely because a document change succeeded.
Return only JSON: {"verdict":"ACCEPT"|"REJECT","findings":[{"title":"specific failure","file":"path","fix":"required correction","note":"observed command and output"}],"targets":["targeted plan slug"],"checks":[{"command":"independent proof command actually run","exitCode":0,"output":"actual output (empty if silent)"}]}; ACCEPT requires zero findings, nonempty targets and checks, and successful relevant proofs of the targeted repair and original refusal; never edit, commit, recover lifecycle state, or spawn agents.`
  return `# Architect repair worker
Inspect all prior evidence, diagnose the root cause, and perform the repair yourself, not merely advise or return it to another developer.
Return only JSON with status (COMPLETE or FAILED), summary (targeted plans, actual changes, commits, original refusal check and proof results), attempted (nonempty list of approaches/commands), reason (empty only for COMPLETE), and failed (nonempty failed proofs/blockers for FAILED, otherwise []); COMPLETE is only a worker claim and must still pass independent review.`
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
  const protectedRecords = [...paths, ...slugs.map((slug) => `.makina/factory/${slug}/state.json`)]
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
