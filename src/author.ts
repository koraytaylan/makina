import { cp, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { ensureDraftsDir, listDrafts, matchDraftName } from "./drafts.ts"
import { executionEnvironment } from "./execution.ts"
import { runPlanPreflight } from "./feasibility.ts"
import { gitOk, isGitRepo, revParse } from "./git.ts"
import { runExecutionChecks } from "./lifecycle.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { gatedTaskIssue, validatePlan } from "./plan.ts"
import { planningAttachments, planningCoordinator } from "./planningPrompts.ts"
import { verifyPlanRecordReadiness } from "./repair.ts"
import { admitSessionPrompt, type SessionApi } from "./sessions.ts"

const PLAN_NUMBER_WIDTH = 4
const PLAN_NUMBER_PREFIX_LENGTH = 4
const PLAN_NAME_SEPARATOR_LENGTH = 5
const DECIMAL_RADIX = 10

/** Host capabilities and objective for starting an orchestrated plan draft. */
export interface AuthorDeps {
  api: SessionApi
  root: string
  invokingSessionID: string
  objective: string
  /** Delivery for the authoring handoff prompt — the command's own delivery. */
  delivery?: "steer" | "queue"
  attachments?: Pick<Parameters<SessionApi["prompt"]>[0], "files" | "skills" | "agents">
  log: (message: string) => void
}

/** Existing plan directory names under docs/plans/. */
export async function existingPlans(root: string): Promise<string[]> {
  const plansDir = join(root, "docs", "plans")
  try {
    return (await readdir(plansDir)).filter((entry) => planDirectoryPattern.test(entry)).sort()
  } catch {
    return []
  }
}

/** The next free four-digit plan number for a repository. */
export function nextPlanNumber(plans: string[]): string {
  const numbers = plans
    .map((name) => Number.parseInt(name.slice(0, PLAN_NUMBER_PREFIX_LENGTH), DECIMAL_RADIX))
    .filter((n) => Number.isFinite(n))
  const next = (numbers.length > 0 ? Math.max(...numbers) : 0) + 1
  return String(next).padStart(PLAN_NUMBER_WIDTH, "0")
}

/**
 * Admit the planning role into the invoking chat, preserving its request and
 * attachments; no child, branch or model work is started by the command itself.
 */
export async function startPlanAuthor(deps: AuthorDeps): Promise<void> {
  const { root, invokingSessionID, objective } = deps
  const api = deps.api
  if (!(await isGitRepo(root))) {
    throw new Error(
      `refused: ${root} is not a git repository — /makina-plan authors plans that /makina-plan-approve publishes and /makina-implement lands inside git; run it inside a git repository`,
    )
  }
  await admitSessionPrompt(api, {
    ...planningAttachments(deps.attachments),
    sessionID: invokingSessionID,
    text: planningCoordinator(objective),
    delivery: deps.delivery ?? "steer",
  })
}

/** Repository and draft selection for the explicit publish-and-commit approval step. */
export interface ApproveDeps {
  root: string
  /** Draft number, name, or path; empty → the only staged draft. */
  arg: string
  log: (message: string) => void
}

/** Replace every occurrence of the old plan name in the plan's markdown files. */
async function rewritePlanName(dir: string, from: string, to: string): Promise<void> {
  await Promise.all(
    (await readdir(dir, { withFileTypes: true })).map(async (entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        await rewritePlanName(path, from, to)
        return
      }
      if (!entry.name.endsWith(".md")) {
        return
      }
      const text = await readFile(path, "utf8")
      if (text.includes(from)) {
        await writeFile(path, text.split(from).join(to))
      }
    }),
  )
}

/**
 * Approve a staged draft: validate it fail-closed, copy it into docs/plans/
 * (renumbering when its number was taken since drafting), and commit only the
 * plan directory. This is the only step of plan authoring that writes files
 * or commits in the repository. Returns the human-readable report.
 */
export async function approvePlan(deps: ApproveDeps): Promise<string> {
  const { root, arg, log } = deps
  if (!(await isGitRepo(root))) {
    throw new Error(
      `refused: ${root} is not a git repository — /makina-plan-approve publishes drafts into docs/plans/ and commits them; run it inside a git repository`,
    )
  }
  const staging = await ensureDraftsDir(root)
  const drafts = await listDrafts(root)
  const selection = selectDraft(drafts, arg, staging)
  if (typeof selection !== "string") {
    return selection.message
  }
  const name = selection

  const draftPath = join(staging, name)
  const { plan, issues } = await validatePlan(draftPath)
  if (!plan) {
    return `refused: draft ${name} does not satisfy the authoring contract — nothing was written to the repository:\n${issues.map((issue) => `- ${issue}`).join("\n")}`
  }
  const gated = gatedTaskIssue(plan)
  if (gated) {
    return `refused: draft ${name} does not satisfy the authoring contract — nothing was written to the repository:\n- ${gated}`
  }

  const publishAs = await publicationName(root, name, log)
  if (plan.preflightChecks) await verifyDraftPublication(root, draftPath, publishAs, log)
  const rel = join("docs", "plans", publishAs)
  const dest = join(root, rel)
  await copyDraft(root, draftPath, dest)
  const copiedIssue = await copiedDraftIssue(dest, publishAs)
  if (copiedIssue) return copiedIssue
  if (publishAs !== name) {
    await rewritePlanName(dest, name, publishAs)
    const rewrittenIssue = await copiedDraftIssue(dest, publishAs)
    if (rewrittenIssue) return rewrittenIssue
  }
  await gitOk(root, ["add", "--", rel])
  await gitOk(root, ["commit", "-m", `chore: author plan ${publishAs}`, "--", rel])
  const oid = await revParse(root, "HEAD")
  await rm(draftPath, { recursive: true, force: true })
  log(`approved: ${name} published as ${rel} (${oid.slice(0, 10)})`)

  return [
    `approved: plan ${publishAs} published at ${rel} and committed as ${oid.slice(0, 10)}`,
    ...(publishAs === name
      ? []
      : [`(renumbered from draft ${name} — the number was taken by a published plan)`]),
    "",
    ...plan.tasks.map((task) => `- ${task.id}: ${task.title}`),
    "",
    "Approval only publishes and commits the plan; implementation was not started.",
  ].join("\n")
}

/** Prove a legacy draft at its final path on a clean committed baseline, without publishing first. */
async function verifyDraftPublication(
  root: string,
  draftPath: string,
  publishAs: string,
  log: (message: string) => void,
): Promise<void> {
  const environment = await executionEnvironment(root)
  const directory = join(environment.variables.TMPDIR!, "legacy-approval")
  let attached = false
  try {
    await gitOk(root, ["worktree", "add", "--detach", directory, "HEAD"])
    attached = true
    const relPath = join("docs", "plans", publishAs)
    const dest = join(directory, relPath)
    await copyDraft(directory, draftPath, dest)
    await rewritePlanName(dest, draftPath.split("/").pop()!, publishAs)
    const { plan, issues } = await validatePlan(dest)
    if (!plan) throw new Error(`invalid approval baseline: ${issues.join("; ")}`)
    await gitOk(directory, ["add", "--", relPath])
    await gitOk(directory, ["commit", "-m", `docs(plans): verify legacy ${publishAs}`])
    await verifyPlanRecordReadiness(directory, plan)
    await runPlanPreflight(plan, directory, log)
    if (plan.executionChecks) await runExecutionChecks(directory, plan, log)
  } finally {
    try {
      if (attached) await gitOk(root, ["worktree", "remove", "--force", directory])
    } finally {
      await environment.dispose()
    }
  }
}

/** Remove a copied draft that fails validation so it cannot be committed as approved. */
async function copiedDraftIssue(dest: string, name: string): Promise<string | undefined> {
  const { plan, issues } = await validatePlan(dest)
  if (plan) return undefined
  await rm(dest, { recursive: true, force: true })
  return `refused: copied draft ${name} failed validation — nothing was committed: ${issues.join("; ")}`
}

/** Refuse an escaping parent path or an existing destination before copying a staged draft. */
async function copyDraft(root: string, draftPath: string, dest: string): Promise<void> {
  await mkdir(dirname(dest), { recursive: true })
  const parent = await realpath(dirname(dest))
  const parentRel = relative(await realpath(root), parent)
  if (parentRel === ".." || parentRel.startsWith("../")) {
    throw new Error("refused: docs/plans resolves outside the repository")
  }
  // Exclusive creation prevents a concurrent approval from overwriting this plan.
  await mkdir(dest)
  await Promise.all(
    (await readdir(draftPath)).map((entry) =>
      cp(join(draftPath, entry), join(dest, entry), {
        recursive: true,
        force: false,
        errorOnExist: true,
      }),
    ),
  )
}

function selectDraft(drafts: string[], arg: string, staging: string): string | { message: string } {
  if (drafts.length === 0) {
    return {
      message: `nothing to approve: no staged plan drafts for this repository (${staging}) — author one with /makina-plan <objective>`,
    }
  }
  if (arg === "") {
    if (drafts.length > 1) {
      return {
        message: `several drafts are staged — approve one by number or name:\n${drafts.map((draft) => `- ${draft}`).join("\n")}\n\nUsage: /makina-plan-approve <N | name>`,
      }
    }
    return drafts[0]
  }
  const match = matchDraftName(drafts, arg, staging)
  return (
    match ?? {
      message: `no staged draft matches '${arg}'. Staged drafts:\n${drafts.map((draft) => `- ${draft}`).join("\n")}`,
    }
  )
}

async function publicationName(
  root: string,
  name: string,
  log: (message: string) => void,
): Promise<string> {
  const published = await existingPlans(root)
  const numberIsTaken = published.some(
    (existing) =>
      existing.slice(0, PLAN_NUMBER_PREFIX_LENGTH) === name.slice(0, PLAN_NUMBER_PREFIX_LENGTH),
  )
  if (!numberIsTaken) {
    return name
  }
  const publishAs = `${nextPlanNumber(published)}-${name.slice(PLAN_NAME_SEPARATOR_LENGTH)}`
  log(`draft ${name}'s number is taken by a published plan — publishing as ${publishAs}`)
  return publishAs
}
