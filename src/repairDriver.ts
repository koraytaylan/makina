import { createHash } from "node:crypto"
import { lstat, readFile, readlink } from "node:fs/promises"
import { join } from "node:path"
import { parseDeveloperReport } from "./developerReport.ts"
import { errorMessage } from "./errorMessage.ts"
import { gitOk } from "./git.ts"
import { planDirectoryPattern } from "./patterns.ts"
import {
  finishRoleSession,
  type PromptOptions,
  promptAndExtract,
  type SessionApi,
  spawnSession,
  taskRoleApi,
} from "./sessions.ts"
import type { TaskDriver, TaskProgress } from "./taskOrchestrator.ts"
import type { FactoryConfig } from "./types.ts"
import { parseVerdict } from "./verdict.ts"

export type RepairRole = "orchestrator" | "developer" | "reviewer" | "architect"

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

/** Host-enforced repair/review loop, with bounded architect takeover and independent acceptance. */
export class RepairDriver implements TaskDriver {
  readonly initial: TaskProgress = {
    stage: "develop",
    done: false,
    evidence:
      "Repair the targeted plans, then obtain independent review of the original refusal and required proofs.",
  }
  private readonly options: RepairDriverOptions
  private readonly api: SessionApi
  private readonly children = new Set<string>()
  private stage: TaskProgress["stage"] = "develop"
  private takeover?: true
  private failures = 0
  private architectPasses = 0
  private previousFailure = ""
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

  /** Deadlock reports transfer repair ownership to the architect, never bypassing independent review. */
  escalate(instructions: string, signal: AbortSignal): Promise<TaskProgress> {
    signal.throwIfAborted()
    if (this.terminal) return Promise.resolve(this.terminal)
    if (this.stage === "architect")
      throw new Error("refused: architect takeover is already active; advance the repair instead")
    this.takeover = true
    this.stage = "architect"
    this.history.push(
      `Orchestrator escalation: ${instructions || "Repair is deadlocked; diagnose and take over directly."}`,
    )
    return Promise.resolve(this.progress(this.history.join("\n\n")))
  }

  private async repair(instructions: string, signal: AbortSignal): Promise<TaskProgress> {
    const role = this.takeover ? "architect" : "developer"
    if (role === "architect") {
      if (this.architectPasses >= this.options.config.integrationReviewIterations)
        return this.fail("Architect repair/review budget exhausted")
      this.architectPasses += 1
    }
    this.report = await this.worker(role, instructions, signal)
    const report = parseDeveloperReport(this.report)
    if (report?.status !== "COMPLETE")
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
    const verdict = parseVerdict(reply)
    if (verdict?.verdict !== "ACCEPT")
      return this.reject(`Independent review did not accept:\n${reply}`)
    if (!reviewProofs(reply))
      return this.reject(`Reviewer acceptance has no valid targeted-plan proof record:\n${reply}`)
    const evidence = `Targeted plans repaired and independently verified.\n${this.report}\n${reply}`
    this.terminal = { stage: "done", done: true, evidence, outcome: { ok: true, detail: evidence } }
    return this.terminal
  }

  private reject(evidence: string): TaskProgress {
    this.failures += 1
    this.history.push(`${this.stage} failure:\n${evidence}`)
    const repeated = evidence === this.previousFailure
    this.previousFailure = evidence
    if (repeated || this.failures > this.options.config.developerRetries) this.takeover = true
    this.stage = this.takeover ? "architect" : "develop"
    if (this.takeover && this.architectPasses >= this.options.config.integrationReviewIterations)
      return this.fail("Architect could not close the repair and independent review")
    return this.progress(
      `${this.history.join("\n\n")}\n${this.takeover ? "Architect takeover: diagnose and repair directly; do not return the work to a developer." : "Use the accumulated failure evidence to correct the repair; do not blindly repeat the prior approach."}`,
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
      title: `${role === "reviewer" ? "Reviewer" : role === "architect" ? "Architect" : "Developer"}: Makina repair`,
      directory: root,
      agent: "build",
      model: models[role],
      permissions: repairPermissions(root, role),
    })
    this.children.add(id)
    try {
      signal.throwIfAborted()
      return await promptAndExtract(
        this.api,
        id,
        `${brief}\n\n${roleContract(role)}\n\n# Accumulated failure history\n${this.history.join("\n\n") || "None."}\n\n# Latest worker report\n${this.report ?? "None."}\n\n# Orchestrator instructions\n${instructions}`,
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

/** Role boundaries match implementation: coordinators delegate, reviewers inspect, repairers edit only plan records. */
export function repairPermissions(
  root: string,
  role: RepairRole,
): Array<{ action: string; resource: string; effect: string }> {
  const rules = [
    { action: "edit", resource: "*", effect: "deny" },
    ...[
      "makina_implement",
      "makina_repair_feedback",
      "subagent",
      "makina_task",
      "makina_repair",
    ].map((action) => ({ action, resource: "*", effect: "deny" })),
  ]
  if (role === "orchestrator")
    return [
      ...rules,
      { action: "shell", resource: "*", effect: "deny" },
      { action: "makina_task", resource: "*", effect: "allow" },
    ]
  if (role !== "reviewer")
    rules.push(
      { action: "edit", resource: `${root}/docs/plans/**`, effect: "allow" },
      { action: "makina_repair", resource: "*", effect: "allow" },
    )
  const blocked = [
    "push",
    "stash",
    "reset",
    "clean",
    "checkout",
    "switch",
    "merge",
    "branch",
    "worktree",
    "rebase",
    "cherry-pick",
    "revert",
  ]
  if (role === "reviewer") blocked.push("add", "commit", "restore", "update-ref", "commit-tree")
  return [
    ...rules,
    ...blocked.map((command) => ({ action: "shell", resource: `git ${command}*`, effect: "deny" })),
  ]
}

function roleContract(role: Exclude<RepairRole, "orchestrator">): string {
  if (role === "reviewer")
    return `# Independent read-only repair reviewer
The repair protocol above is your verification checklist, NOT permission to edit or invoke recovery; inspect the actual repository independently, rerun the targeted plans' relevant validation and original refusal checks without starting implementation, and verify landing evidence, completion/dependency consistency, preserved scope, and worker claims against real command exit codes and output.
Reject incomplete repairs, fabricated completion, weakened requirements, or unexplained edits; a developer saying COMPLETE or passing syntax checks is not evidence the targeted plans are repaired.
Return only JSON: {"verdict":"ACCEPT"|"REJECT","findings":[{"title":"specific failure","file":"path","fix":"required correction","note":"observed command and output"}],"targets":["targeted plan slug"],"checks":[{"command":"independent proof command actually run","exitCode":0,"output":"actual output (empty if silent)"}]}; ACCEPT requires zero findings, nonempty targets and checks, and successful relevant proofs of the targeted repair and original refusal; never edit, commit, recover lifecycle state, or spawn agents.`
  return `# ${role === "architect" ? "Architect repair takeover" : "Developer repair worker"}
${role === "architect" ? "The repair is failing or deadlocked; inspect all prior evidence, diagnose the root cause, and perform the repair yourself, not merely advise or return it to another developer." : "Perform the targeted repair yourself using the protocol above."}
Return only JSON with status (COMPLETE or FAILED), summary (targeted plans, actual changes, commits, original refusal check and proof results), attempted (nonempty list of approaches/commands), reason (empty only for COMPLETE), and failed (nonempty failed proofs/blockers for FAILED, otherwise []); COMPLETE is only a worker claim and must still pass independent review.`
}

function reviewProofs(reply: string): boolean {
  try {
    const value = JSON.parse(reply) as { targets?: unknown; checks?: unknown }
    return (
      Array.isArray(value.targets) &&
      value.targets.length > 0 &&
      value.targets.every((target) => typeof target === "string" && target.trim() !== "") &&
      Array.isArray(value.checks) &&
      value.checks.length > 0 &&
      value.checks.every((check: unknown) => {
        if (!check || typeof check !== "object") return false
        const proof = check as { command?: unknown; exitCode?: unknown; output?: unknown }
        return (
          typeof proof.command === "string" &&
          proof.command.trim() !== "" &&
          proof.exitCode === 0 &&
          typeof proof.output === "string"
        )
      })
    )
  } catch {
    return false
  }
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
