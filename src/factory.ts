import { execFile } from "node:child_process"
import { readFile, writeFile, stat } from "node:fs/promises"
import { join } from "node:path"
import type { Checkpoint, FactoryConfig, Finding, Plan, Task, Verdict } from "./types.ts"
import { acquireLock, clearStopRequest, ensureGitignore, loadCheckpoint, saveCheckpoint, slugDir, stopRequested, taskState } from "./checkpoint.ts"
import {
  branchExists,
  commitAll,
  currentBranch,
  diffOmittingLockfiles,
  git,
  gitOk,
  isGitRepo,
  mergeBase,
  mergeBranch,
  revParse,
  statusClean,
  unresolvedPaths,
} from "./git.ts"
import { withFrontmatter } from "./plan.ts"
import {
  collectInstructionFiles,
  developFeedbackPacket,
  developPacket,
  integrationFixPacket,
  integrationPacket,
  resolveConflictPacket,
  reviewPacket,
  reviewerFixPacket,
  verdictRetryPacket,
} from "./prompts.ts"
import { recordPlanRun, recordRollupRow } from "./status.ts"
import { promptAndExtract, resolveRoleModels, spawnSession, type ResolvedModels, type SessionApi } from "./sessions.ts"
import { parseVerdict } from "./verdict.ts"

const GATE_TIMEOUT_MS = 15 * 60 * 1000
const MERGE_CAP = 3
const MERGE_REFILLS = 3
const MERGE_TOTAL_CAP = MERGE_CAP * MERGE_REFILLS

const DEVELOPER_RULES = [
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "shell", resource: "git add*", effect: "deny" },
  { action: "shell", resource: "git commit*", effect: "deny" },
  { action: "shell", resource: "git stash*", effect: "deny" },
  { action: "shell", resource: "git push*", effect: "deny" },
  { action: "shell", resource: "git rebase*", effect: "deny" },
  { action: "shell", resource: "git reset*", effect: "deny" },
  { action: "shell", resource: "git checkout*", effect: "deny" },
  { action: "shell", resource: "git switch*", effect: "deny" },
  { action: "shell", resource: "git merge*", effect: "deny" },
  { action: "shell", resource: "git branch*", effect: "deny" },
  { action: "shell", resource: "git worktree*", effect: "deny" },
  { action: "shell", resource: "git cherry-pick*", effect: "deny" },
  { action: "shell", resource: "git revert*", effect: "deny" },
]

const REVIEWER_RULES = [{ action: "edit", resource: "*", effect: "deny" }, ...DEVELOPER_RULES]

/** Edit pass: edit granted, git writes still denied. */
const EDIT_PASS_RULES = [...DEVELOPER_RULES]

export interface FactoryDeps {
  api: SessionApi
  root: string
  plan: Plan
  config: FactoryConfig
  /**
   * The invoking session's active model as a `provider/model[#variant]` id —
   * the fallback for roles left unset in `factory.toml`. When a role has
   * neither, the factory refuses rather than spawning a model-less child
   * session (the host would run it on an arbitrary catalog default).
   */
  invokingModel?: string
  invokingSessionID: string
  log: (message: string) => void
  /** One-way status line into the invoking chat (framed by the caller). */
  note: (message: string) => void
}

/** FactoryDeps plus the models resolved for every role — never model-less. */
interface Run extends FactoryDeps {
  models: ResolvedModels
}

interface TaskOutcome {
  task: Task
  ok: boolean
  detail: string
}

function runShell(workdir: string, command: string, timeoutMs = GATE_TIMEOUT_MS): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile("/bin/bash", ["-c", command], { cwd: workdir, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: number }).code === "number" ? ((error as { code: number }).code as number) : 124) : 0
      resolve({ code, output: `${stdout}\n${stderr}`.trim() })
    })
  })
}

async function pathPresent(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false)
}

async function writeTaskStatus(workdir: string, plan: Plan, task: Task, updates: Record<string, string>): Promise<void> {
  const path = join(workdir, plan.relPath, "tasks", `${task.file}.md`)
  const text = await readFile(path, "utf8")
  await writeFile(path, withFrontmatter(text, updates))
}

/** Run the factory on one plan. Returns the human-readable report. */
export async function runFactory(deps: FactoryDeps): Promise<string> {
  const { root, plan, config, invokingSessionID } = deps
  const { log, note } = deps
  const slug = plan.slug
  const planBranch = `plan/${slug}`
  const integrationWorktree = join(slugDir(root, slug), "wt", "plan")

  // ---- Preflight ---------------------------------------------------------
  if (!(await isGitRepo(root))) {
    return `refused: ${root} is not a git repository — the makina factory works inside git repositories only (it creates per-task worktrees, branches, and landings)`
  }
  const { models, missing } = resolveRoleModels(config.models, deps.invokingModel)
  if (models === undefined) {
    return (
      `refused: no model for the ${missing.join(", ")} role(s) — set each role's model in .makina/factory.toml ([models], via /makina-config or the makina_config tool), ` +
      "or select a model in the invoking session so unset roles can inherit it; " +
      "child sessions are never spawned model-less, because the host would otherwise run them on an arbitrary catalog default"
    )
  }
  const run: Run = { ...deps, models }
  const branch = await currentBranch(root)
  if (branch !== config.baseBranch) {
    return `refused: the repository is on '${branch}' but base_branch is '${config.baseBranch}' — check out the base branch first`
  }
  if (await ensureGitignore(root)) {
    await commitAll(root, "chore: ignore makina factory state")
    log("appended /.makina/factory/ to .gitignore and committed it on the base branch")
  }
  if (!(await statusClean(root))) {
    return "refused: the working tree is not clean — commit or stash before running the factory"
  }

  const release = await acquireLock(root, slug)
  try {
    await clearStopRequest(root, slug)
    const base = await revParse(root, config.baseBranch)
    const checkpoint: Checkpoint = (await loadCheckpoint(root, slug)) ?? {
      slug,
      planDir: plan.relPath,
      baseBranch: config.baseBranch,
      base,
      phase: "registered",
      planBranch,
      integrationWorktree,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      invokingSessionID,
      tasks: {},
    }
    checkpoint.baseBranch = config.baseBranch
    checkpoint.planBranch = planBranch
    checkpoint.integrationWorktree = integrationWorktree
    checkpoint.invokingSessionID = invokingSessionID
    checkpoint.phase = "running"
    await saveCheckpoint(root, checkpoint)

    // ---- Registration: the integration worktree on plan/<slug> ----------
    if (!(await pathPresent(integrationWorktree))) {
      if (await branchExists(root, planBranch)) {
        await gitOk(root, ["worktree", "add", integrationWorktree, planBranch])
        log(`resumed: attached integration worktree to existing ${planBranch}`)
      } else {
        await gitOk(root, ["worktree", "add", "-b", planBranch, integrationWorktree, config.baseBranch])
        log(`registered: ${planBranch} off ${config.baseBranch} at ${base.slice(0, 10)}`)
      }
    } else {
      log(`resumed: integration worktree for ${planBranch} already attached`)
    }

    // ---- Task pool --------------------------------------------------------
    const statuses = new Map<string, string>(plan.tasks.map((task) => [task.id, task.status === "failed" ? "todo" : task.status]))
    for (const task of plan.tasks) {
      if (checkpoint.tasks[task.id]?.stage === "done") statuses.set(task.id, "done")
    }
    const runnable = plan.tasks.filter((task) => !task.gated)
    const skipped = plan.tasks.filter((task) => task.gated).map((task) => task.id)
    const failed: string[] = []

    // Landings on the plan branch are serialized; everything else is parallel.
    let landChain: Promise<unknown> = Promise.resolve()
    const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
      const run = landChain.then(fn, fn)
      landChain = run.catch(() => {})
      return run
    }

    const ready = (task: Task): boolean => {
      const status = statuses.get(task.id)
      if (status === "done" || status === "failed") return false
      return task.dependsOn.every((dep) => statuses.get(dep) === "done")
    }

    const queue = [...runnable.filter((task) => statuses.get(task.id) !== "done" && statuses.get(task.id) !== "failed")]
    if (queue.length === 0) {
      return `nothing to run: every task of ${slug} is already done or gated — a plan that would dispatch nothing is refused`
    }
    note(
      `Factory ${slug} started: ${runnable.length} runnable task(s)${skipped.length ? `, ${skipped.length} gated skipped` : ""}, concurrency ${config.concurrency}, base branch ${config.baseBranch}. ` +
        `Live progress is visible in the Makina dashboard and the server log; this chat receives the report when the run finishes.`,
    )

    const worker = async (): Promise<void> => {
      for (;;) {
        if (await stopRequested(root, slug)) return
        const task = queue.find(ready)
        if (!task) return
        queue.splice(queue.indexOf(task), 1)
        const retryTask = task.status === "failed" || checkpoint.tasks[task.id]?.stage === "failed" ? { ...task, status: "failed" as const } : task
        const outcome = await runTask(run, checkpoint, retryTask, statuses, serialized)
        if (!outcome.ok) failed.push(task.id)
        const landedCount = runnable.filter((t) => statuses.get(t.id) === "done").length
        log(`factory ${slug}: ${landedCount}/${runnable.length} landed — ${task.id} ${outcome.ok ? "landed" : `failed: ${outcome.detail}`}`)
      }
    }

    await Promise.all(Array.from({ length: Math.max(1, config.concurrency) }, () => worker()))

    if (await stopRequested(root, slug)) {
      checkpoint.phase = "stopped"
      await saveCheckpoint(root, checkpoint)
      const landedCount = runnable.filter((task) => statuses.get(task.id) === "done").length
      const message = `stopped safely: ${landedCount}/${runnable.length} task(s) landed; in-flight tasks finished before stopping, and the plan branch ${planBranch} is preserved — resume with /makina-implement ${slug}`
      log(`factory ${slug}: stop completed at a safe task boundary (${landedCount}/${runnable.length} landed)`)
      return message
    }

    if (failed.length > 0) {
      checkpoint.phase = "failed"
      await saveCheckpoint(root, checkpoint)
      const blocked = runnable.filter((task) => statuses.get(task.id) !== "done" && !failed.includes(task.id)).map((task) => task.id)
      return (
        `failed: task(s) ${failed.join(", ")} exhausted their caps` +
        (blocked.length ? `; task(s) ${blocked.join(", ")} were blocked by them` : "") +
        ` — the plan branch ${planBranch} keeps every landed task; rerun /makina-implement to retry the failed ones`
      )
    }

    // ---- Integration review ----------------------------------------------
    if (await stopRequested(root, slug)) {
      checkpoint.phase = "stopped"
      await saveCheckpoint(root, checkpoint)
      return `stopped safely before integration review; the plan branch ${planBranch} is preserved — resume with /makina-implement ${slug}`
    }
    checkpoint.phase = "integrating"
    await saveCheckpoint(root, checkpoint)
    log(`Factory ${slug}: all runnable tasks landed; starting integration gates and review.`)
    const integration = await integrationReview(run, checkpoint, integrationWorktree)
    if (await stopRequested(root, slug)) {
      checkpoint.phase = "stopped"
      await saveCheckpoint(root, checkpoint)
      return `stopped safely after integration review; the plan branch ${planBranch} is preserved — resume with /makina-implement ${slug}`
    }
    if (!integration.ok) {
      checkpoint.phase = "failed"
      await saveCheckpoint(root, checkpoint)
      return `failed: integration review did not close (${integration.detail}) — the plan branch ${planBranch} is not landed; every task stays landed; rerun /makina-implement to restart only this stage`
    }
    log(`Factory ${slug}: integration review accepted; landing the plan on ${config.baseBranch}.`)

    // ---- Roll-up, landing, purge ------------------------------------------
    await recordPlanRun(join(integrationWorktree, plan.relPath), `completed ${runnable.length}/${runnable.length}${skipped.length ? `, ${skipped.length} gated skipped` : ""}; integration rounds ${integration.detail}`)
    const rolledUp = await recordRollupRow(integrationWorktree, slug, "✅ Complete", `${runnable.length}/${runnable.length}`)
    if (rolledUp) log("updated the docs/plans/STATUS.md roll-up row on the plan branch")
    await commitAll(integrationWorktree, `chore: record completion of ${slug}`)

    if (config.landStrategy === "merge") {
      await gitOk(root, ["merge", "--no-ff", planBranch, "-m", `chore: merge plan ${slug}`])
    } else {
      await gitOk(root, ["merge", "--squash", planBranch])
      const taskLines = plan.tasks
        .filter((task) => !task.gated && statuses.get(task.id) === "done")
        .map((task) => `- ${task.id}: ${task.title}${checkpoint.tasks[task.id]?.landingOid ? ` (merged as ${checkpoint.tasks[task.id].landingOid})` : ""}`)
        .join("\n")
      await commitAll(
        root,
        `chore: land plan ${slug}\n\nPlan ${plan.relPath} executed by the makina factory: ${runnable.length} task(s) landed, integration review closed after ${integration.detail} round(s)` +
          (skipped.length ? `, ${skipped.length} gated task(s) skipped` : "") +
          `.\n\nTasks:\n${taskLines}\n\nGates:\n${config.gates.map((gate) => `- ${gate.name}: ${gate.command}`).join("\n")}\n`,
      )
    }
    const landed = await revParse(root, "HEAD")

    await git(root, ["worktree", "remove", "--force", integrationWorktree])
    await git(root, ["branch", "-D", planBranch])
    await git(root, ["worktree", "prune"])
    checkpoint.phase = "landed"
    await saveCheckpoint(root, checkpoint)

    return (
      `completed: plan ${slug} — ${runnable.length}/${runnable.length} task(s) landed` +
      (skipped.length ? `, ${skipped.length} gated task(s) skipped` : "") +
      `, integration review closed after ${integration.detail} round(s), landed on ${config.baseBranch} as ${landed.slice(0, 10)} (${config.landStrategy})`
    )
  } finally {
    await release()
  }
}

/** One task through develop → gates → review → land, honoring the caps. */
async function runTask(
  deps: Run,
  checkpoint: Checkpoint,
  task: Task,
  statuses: Map<string, string>,
  serialized: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<TaskOutcome> {
  const { api, root, plan, config, invokingSessionID, log, models } = deps
  const tstate = taskState(checkpoint, task.id)
  const worktree = tstate.worktree || join(slugDir(root, plan.slug), "wt", task.id)
  const taskBranch = tstate.branch || `makina/${plan.slug}/${task.id}`
  tstate.worktree = worktree
  tstate.branch = taskBranch
  await saveCheckpoint(root, checkpoint)

  const fail = async (detail: string): Promise<TaskOutcome> => {
    statuses.set(task.id, "failed")
    await writeTaskStatus(worktree, plan, task, { status: "failed" }).catch(() => {})
    await commitAll(worktree, `chore: mark task ${task.id} failed`).catch(() => {})
    tstate.stage = "failed"
    await saveCheckpoint(root, checkpoint)
    log(`task ${task.id}: failed — ${detail.split("\n")[0]}`)
    return { task, ok: false, detail }
  }

  // Stable task worktree, branched off the plan branch.
  if (!(await pathPresent(worktree))) {
    if (await branchExists(root, taskBranch)) {
      await gitOk(root, ["worktree", "add", worktree, taskBranch])
      log(`task ${task.id}: reattached worktree on ${taskBranch}`)
    } else {
      await gitOk(root, ["worktree", "add", "-b", taskBranch, worktree, checkpoint.planBranch])
      log(`task ${task.id}: worktree on ${taskBranch}`)
    }
  } else {
    log(`task ${task.id}: resuming in existing worktree`)
  }

  // Claim.
  if (task.status === "todo") {
    await writeTaskStatus(worktree, plan, task, { status: "in_progress" })
    await commitAll(worktree, `chore: claim task ${task.id}`)
  } else if (task.status === "failed") {
    tstate.gateAttempts = 0
    tstate.reviewAttempts = 0
    tstate.mergeAttempts = 0
    tstate.transientRetries = 0
    await writeTaskStatus(worktree, plan, task, { status: "in_progress" })
    await commitAll(worktree, `chore: retry task ${task.id}`)
    log(`task ${task.id}: retrying with a fresh budget`)
  }

  // Develop: a fresh session with the full packet (resumes spawn a fresh
  // session with the full packet; the stable worktree keeps the prior work).
  const instructions = await collectInstructionFiles(worktree, task.touches)
  const packet = developPacket({ plan, task, worktree, root, gates: config.gates, instructions })
  let developerSessionID: string | undefined
  const develop = async (prompt: string): Promise<void> => {
    if (!developerSessionID) {
      developerSessionID = await spawnSession(api, {
        parentID: invokingSessionID,
        title: `[makina/${plan.slug}] develop ${task.id}`,
        directory: worktree,
        agent: "build",
        permissions: DEVELOPER_RULES,
        model: models.developer,
      })
      log(`Factory ${plan.slug}: developer subagent started for task ${task.id} — ${task.title}.`)
    }
    tstate.stage = "develop"
    await saveCheckpoint(root, checkpoint)
    await promptAndExtract(api, developerSessionID, prompt, { retries: config.agentRetries, backoffMs: config.agentRetryBackoffMs })
  }

  const resumedMidReview = task.status === "in_review"
  if (!resumedMidReview) await develop(packet)

  for (;;) {
    // ---- Gates ----
    tstate.stage = "gate"
    await saveCheckpoint(root, checkpoint)
    const gateResults: string[] = []
    let gatesOk = true
    for (const gate of config.gates) {
      const result = await runShell(worktree, gate.command)
      gateResults.push(`gate '${gate.name}' (${gate.command}) -> exit ${result.code}${result.code !== 0 ? `\n${result.output.split("\n").slice(-40).join("\n")}` : ""}`)
      if (result.code !== 0) gatesOk = false
    }
    if (!gatesOk) {
      tstate.gateAttempts++
      await saveCheckpoint(root, checkpoint)
      if (tstate.gateAttempts >= config.gateIterations) {
        return fail(`gate(s) failed after ${tstate.gateAttempts} attempts:\n${gateResults.join("\n")}`)
      }
      log(`task ${task.id}: gate failure ${tstate.gateAttempts}/${config.gateIterations}, returning output to the developer`)
      await develop(developFeedbackPacket(gateResults.join("\n\n")))
      continue
    }

    // ---- Review (a fresh reviewer each round, memoryless) ----
    await writeTaskStatus(worktree, plan, task, { status: "in_review" })
    if (!(await statusClean(worktree))) {
      await commitAll(worktree, `chore: submit task ${task.id} for review`)
    }
    tstate.stage = "review"
    await saveCheckpoint(root, checkpoint)
    const diffBase = await mergeBase(worktree, checkpoint.planBranch, "HEAD")
    const diff = await diffOmittingLockfiles(worktree, diffBase, "HEAD")
    const reviewerSessionID = await spawnSession(api, {
      parentID: invokingSessionID,
      title: `[makina/${plan.slug}] review ${task.id}`,
      directory: worktree,
      agent: "build",
      permissions: REVIEWER_RULES,
      model: models.reviewer,
    })
    log(`Factory ${plan.slug}: reviewer subagent started for task ${task.id}.`)
    let verdict: Verdict | null
    let reviewText = await promptAndExtract(api, reviewerSessionID, reviewPacket({ task, diff, instructions, root: worktree }), {
      retries: config.agentRetries,
      backoffMs: config.agentRetryBackoffMs,
    })
    verdict = parseVerdict(reviewText)
    if (!verdict) {
      // Malformed verdict JSON: one retry without consuming the review cap.
      reviewText = await promptAndExtract(api, reviewerSessionID, verdictRetryPacket(), { retries: config.agentRetries, backoffMs: config.agentRetryBackoffMs })
      verdict = parseVerdict(reviewText)
    }

    if (verdict && verdict.verdict === "ACCEPT") {
      await api.remove({ sessionID: reviewerSessionID }).catch(() => {})
      if (developerSessionID) await api.remove({ sessionID: developerSessionID }).catch(() => {})
      const landed = await landTask(deps, checkpoint, task, serialized)
      if (!landed) return fail("landing exhausted its merge budget")
      statuses.set(task.id, "done")
      return { task, ok: true, detail: landed }
    }

    // REJECT (or still-malformed): back to the developer as a junior checklist.
    const malformed = !verdict
    const findings: Finding[] = verdict?.findings ?? [{ title: "reviewer reply was not a valid verdict object after one retry", severity: "major" }]
    await api.remove({ sessionID: reviewerSessionID }).catch(() => {})
    if (malformed) {
      tstate.transientRetries++
      if (tstate.transientRetries >= config.agentRetries) {
        return fail("reviewer never produced a valid verdict object")
      }
    }
    tstate.reviewAttempts++
    await saveCheckpoint(root, checkpoint)
    if (tstate.reviewAttempts >= config.reviewerIterations) {
      log(`task ${task.id}: review cap exhausted, running one reviewer edit pass`)
      const fixerSessionID = await spawnSession(api, {
        parentID: invokingSessionID,
        title: `[makina/${plan.slug}] fix ${task.id}`,
        directory: worktree,
        agent: "build",
        permissions: EDIT_PASS_RULES,
        model: models.reviewer,
      })
      log(`Factory ${plan.slug}: reviewer-fix subagent started for task ${task.id}.`)
      await promptAndExtract(api, fixerSessionID, reviewerFixPacket(findings), { retries: config.agentRetries, backoffMs: config.agentRetryBackoffMs })
      await api.remove({ sessionID: fixerSessionID }).catch(() => {})
      if (!(await statusClean(worktree))) {
        await commitAll(worktree, `chore: apply review fixes for ${task.id}`)
      }
      const regates = await Promise.all(config.gates.map(async (gate) => (await runShell(worktree, gate.command)).code === 0))
      if (regates.every(Boolean)) {
        const landed = await landTask(deps, checkpoint, task, serialized)
        if (!landed) return fail("landing exhausted its merge budget")
        statuses.set(task.id, "done")
        return { task, ok: true, detail: landed }
      }
      return fail("the reviewer edit pass did not pass the gates")
    }

    log(`task ${task.id}: review reject ${tstate.reviewAttempts}/${config.reviewerIterations}, sending findings back as a checklist`)
    const checklist = [
      "Files to commit (fix these findings):",
      ...findings.map((f) => `- ${f.file ?? "(file n/a)"}: ${f.title}${f.fix ? ` — ${f.fix}` : ""}`),
      "Files to undo (collateral edits, if any): none known",
      "",
      "Reviewer notes:",
      ...findings.map((f) => `- [${f.severity ?? "major"}] ${f.title}${f.note ? `\n  ${f.note}` : ""}`),
    ].join("\n")
    await develop(developFeedbackPacket(checklist))
  }
}

/** Merge the task branch into the plan branch; replay conflicts into the task worktree. */
async function landTask(
  deps: Run,
  checkpoint: Checkpoint,
  task: Task,
  serialized: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<string | undefined> {
  const { api, root, plan, invokingSessionID, log, models } = deps
  const integrationWorktree = checkpoint.integrationWorktree
  const taskBranch = checkpoint.tasks[task.id].branch
  const worktree = checkpoint.tasks[task.id].worktree

  for (let attempt = 1; ; attempt++) {
    checkpoint.tasks[task.id].mergeAttempts = attempt
    await saveCheckpoint(root, checkpoint)
    if (attempt > MERGE_TOTAL_CAP) return undefined
    if (attempt > MERGE_CAP && (attempt - 1) % MERGE_CAP === 0) {
      log(`task ${task.id}: merge retry budget refilled (attempt ${attempt})`)
    }
    const result = await serialized(() => mergeBranch(integrationWorktree, taskBranch, `chore: land task ${task.id}`))
    if (result.code === 0 && result.conflicts.length === 0) {
      const taskOid = await revParse(worktree, "HEAD")
      const landed = await serialized(async () => {
        await writeTaskStatus(integrationWorktree, plan, task, { status: "done", merged_as: `"${taskOid}"` })
        return commitAll(integrationWorktree, `chore: record landing of ${task.id}`)
      })
      await gitOk(root, ["worktree", "remove", "--force", worktree])
      await git(root, ["branch", "-D", taskBranch]).catch(() => {})
      checkpoint.tasks[task.id].stage = "done"
      checkpoint.tasks[task.id].landingOid = taskOid
      await saveCheckpoint(root, checkpoint)
      log(`task ${task.id}: landed on ${checkpoint.planBranch} as ${taskOid.slice(0, 10)}`)
      return taskOid.slice(0, 10)
    }

    // Conflict: replay into the task worktree and hand it back to a developer.
    await gitOk(integrationWorktree, ["merge", "--abort"])
    log(`task ${task.id}: plan-branch landing conflicted, replaying into the task worktree`)
    const replay = await mergeBranch(worktree, checkpoint.planBranch, `chore: merge plan head into ${task.id}`)
    if (replay.code === 0 && replay.conflicts.length === 0) continue
    const instructions = await collectInstructionFiles(worktree, task.touches)
    const resolverSessionID = await spawnSession(api, {
      parentID: invokingSessionID,
      title: `[makina/${plan.slug}] resolve ${task.id}`,
      directory: worktree,
      agent: "build",
      permissions: DEVELOPER_RULES,
      model: models.developer,
    })
    log(`Factory ${plan.slug}: conflict-resolution subagent started for task ${task.id}.`)
    await promptAndExtract(api, resolverSessionID, resolveConflictPacket(replay.conflicts), { retries: deps.config.agentRetries, backoffMs: deps.config.agentRetryBackoffMs })
    await api.remove({ sessionID: resolverSessionID }).catch(() => {})
    if ((await unresolvedPaths(worktree)).length > 0) continue
    await commitAll(worktree, `chore: resolve plan-branch conflicts for ${task.id}`)
  }
}

async function integrationReview(deps: Run, checkpoint: Checkpoint, integrationWorktree: string): Promise<{ ok: boolean; detail: string }> {
  const { api, plan, config, invokingSessionID, log, models } = deps
  for (let round = 1; round <= config.integrationReviewIterations; round++) {
    const gateResults: string[] = []
    let gatesOk = true
    for (const gate of config.gates) {
      const result = await runShell(integrationWorktree, gate.command)
      gateResults.push(`gate '${gate.name}' -> exit ${result.code}${result.code !== 0 ? `\n${result.output.split("\n").slice(-40).join("\n")}` : ""}`)
      if (result.code !== 0) gatesOk = false
    }
    if (!gatesOk) {
      log(`integration round ${round}: gates failed on the plan branch, running a fix pass`)
      await integrationFix(deps, integrationWorktree, [{ title: "gates failed on the plan branch", severity: "blocker", note: gateResults.join("\n") }], round)
      continue
    }

    const head = await revParse(integrationWorktree, "HEAD")
    const instructions = await collectInstructionFiles(integrationWorktree, plan.tasks.flatMap((task) => task.touches))
    const reviewerSessionID = await spawnSession(api, {
      parentID: invokingSessionID,
      title: `[makina/${plan.slug}] integration round ${round}`,
      directory: integrationWorktree,
      agent: "build",
      permissions: REVIEWER_RULES,
      model: models.architect,
    })
    log(`Factory ${plan.slug}: integration reviewer subagent started (round ${round}).`)
    const text = await promptAndExtract(
      api,
      reviewerSessionID,
      integrationPacket({ plan, root: integrationWorktree, worktree: integrationWorktree, base: checkpoint.base, head, instructions, gatesOutput: gateResults.join("\n") }),
      { retries: config.agentRetries, backoffMs: config.agentRetryBackoffMs },
    )
    let verdict = parseVerdict(text)
    if (!verdict) {
      const retryText = await promptAndExtract(api, reviewerSessionID, verdictRetryPacket(), { retries: config.agentRetries, backoffMs: config.agentRetryBackoffMs }).catch(() => "")
      verdict = parseVerdict(retryText)
    }
    await api.remove({ sessionID: reviewerSessionID }).catch(() => {})
    if (verdict && verdict.verdict === "ACCEPT") {
      log(`integration round ${round}: ACCEPT`)
      return { ok: true, detail: String(round) }
    }
    const findings: Finding[] = verdict?.findings ?? [{ title: "integration reviewer produced no valid verdict", severity: "blocker" }]
    log(`integration round ${round}: REJECT with ${findings.length} finding(s), running a fix pass`)
    await integrationFix(deps, integrationWorktree, findings, round)
  }
  return { ok: false, detail: `caps exhausted at ${config.integrationReviewIterations} rounds` }
}

async function integrationFix(deps: Run, integrationWorktree: string, findings: Finding[], round: number): Promise<void> {
  const { api, plan, config, invokingSessionID, log, models } = deps
  const fixerSessionID = await spawnSession(api, {
    parentID: invokingSessionID,
    title: `[makina/${plan.slug}] integration fix round ${round}`,
    directory: integrationWorktree,
    agent: "build",
    permissions: EDIT_PASS_RULES,
    model: models.architect,
  })
  log(`Factory ${plan.slug}: integration-fix subagent started (round ${round}).`)
  await promptAndExtract(api, fixerSessionID, integrationFixPacket(findings, round), { retries: config.agentRetries, backoffMs: config.agentRetryBackoffMs })
  await api.remove({ sessionID: fixerSessionID }).catch(() => {})
  if (!(await statusClean(integrationWorktree))) {
    await commitAll(integrationWorktree, `chore: address integration round ${round} findings`)
  }
}
