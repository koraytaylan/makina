import { cp, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import {
  ensureDraftsDir,
  formatPlanNumber,
  listDrafts,
  matchDraftName,
  PLAN_NUMBER_WIDTH,
  parsePlanNumber,
} from "./drafts.ts"
import { executionEnvironment } from "./execution.ts"
import { runPlanPreflight } from "./feasibility.ts"
import { gitOk, isGitRepo, revParse } from "./git.ts"
import { runExecutionChecks } from "./lifecycle.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { gatedTaskIssue, validatePlan } from "./plan.ts"
import { planningAttachments, planningCoordinator } from "./planningPrompts.ts"
import { verifyPlanRecordReadiness } from "./repair.ts"
import { admitSessionPrompt, type SessionApi } from "./sessions.ts"

/** Characters before a plan's slug in its canonical `NNNN-slug` name. */
const PLAN_SLUG_OFFSET = PLAN_NUMBER_WIDTH + "-".length
// Characters that may continue a plan-name token; a match bordered by one is a different name.
const PLAN_NAME_BOUNDARY = "[A-Za-z0-9_-]"
const regexSpecialCharacters = /[.*+?^${}()|[\]\\]/gu

/** Host capabilities and objective for the main-chat planning handoff. */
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

/**
 * Existing plan directory names under docs/plans/; a missing directory has none.
 * @throws {Error} For any other read failure, so numbering and collision checks
 * fail closed instead of treating an unreadable directory as empty.
 */
export async function existingPlans(root: string): Promise<string[]> {
  const plansDir = join(root, "docs", "plans")
  try {
    return (await readdir(plansDir)).filter((entry) => planDirectoryPattern.test(entry)).sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

/**
 * The next free four-digit plan number for a repository.
 * @throws {Error} When the highest existing number leaves no four-digit successor.
 */
export function nextPlanNumber(plans: string[]): string {
  const highest = plans.reduce((max, name) => Math.max(max, parsePlanNumber(name) ?? 0), 0)
  return formatPlanNumber(highest + 1)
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

/**
 * Replace whole-token occurrences of `from` in `text`, leaving longer names that merely
 * share it as a prefix or suffix (such as a published `0002-auth-core`) untouched.
 */
export function replacePlanName(text: string, from: string, to: string): string {
  if (!text.includes(from)) return text
  const escaped = from.replace(regexSpecialCharacters, "\\$&")
  const token = new RegExp(`(?<!${PLAN_NAME_BOUNDARY})${escaped}(?!${PLAN_NAME_BOUNDARY})`, "gu")
  // A replacer function keeps `$` sequences in the new name literal.
  return text.replace(token, () => to)
}

/** Replace whole-token occurrences of the old plan name in the plan's markdown files. */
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
      const rewritten = replacePlanName(text, from, to)
      if (rewritten !== text) {
        await writeFile(path, rewritten)
      }
    }),
  )
}

/**
 * Legacy draft publication for `/makina-plan-approve legacy/<N>`: validate a
 * staged external draft fail-closed, copy it into docs/plans/ (renumbering when
 * its number was taken since drafting), and commit only the plan directory.
 * Any failure after the copy starts removes the partially published directory.
 * Returns the human-readable report.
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
  const rel = join("docs", "plans", publishAs)
  const publication = { root, name, draftPath, publishAs, rel, dest: join(root, rel) }
  if (plan.preflightChecks) await verifyDraftPublication(publication, log)
  const published = await publishDraft(publication)
  if (typeof published !== "string") return published.refusal
  const oid = published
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

/** Where a validated legacy draft is copied and committed in the user's checkout. */
interface DraftPublication {
  root: string
  name: string
  draftPath: string
  publishAs: string
  rel: string
  dest: string
}

/**
 * Copy, rename and commit a validated draft; returns the commit OID or a refusal.
 * Only the plan path is committed, so unrelated staged work stays intact. On any
 * failure after the exclusive destination is created, the plan path is unstaged
 * and removed so a failed approval never leaves an untracked plan that later
 * approvals would count as a taken number.
 */
async function publishDraft(publication: DraftPublication): Promise<string | { refusal: string }> {
  const { root, name, draftPath, publishAs, rel, dest } = publication
  let created = false
  let committed = false
  try {
    await copyDraft(root, draftPath, dest, () => {
      created = true
    })
    const copiedIssue = await copiedDraftIssue(dest, publishAs)
    if (copiedIssue) return { refusal: copiedIssue }
    if (publishAs !== name) {
      await rewritePlanName(dest, name, publishAs)
      const rewrittenIssue = await copiedDraftIssue(dest, publishAs)
      if (rewrittenIssue) return { refusal: rewrittenIssue }
    }
    await gitOk(root, ["add", "--", rel])
    await gitOk(root, ["commit", "-m", `chore: author plan ${publishAs}`, "--", rel])
    committed = true
    return await revParse(root, "HEAD")
  } catch (error) {
    // Once committed, the plan is published history and must not be deleted from the checkout.
    if (created && !committed) await discardPublication(root, rel, dest)
    throw error
  }
}

/** Best-effort unstage of only the plan path, then removal of its directory. */
async function discardPublication(root: string, rel: string, dest: string): Promise<void> {
  // A failed commit leaves HEAD without the plan, so resetting the path restores its index entry.
  await gitOk(root, ["reset", "-q", "--", rel]).catch(() => undefined)
  await rm(dest, { recursive: true, force: true })
}

/** Prove a legacy draft at its final path on a clean committed baseline, without publishing first. */
async function verifyDraftPublication(
  publication: DraftPublication,
  log: (message: string) => void,
): Promise<void> {
  const { root, name, draftPath, publishAs, rel: relPath } = publication
  const environment = await executionEnvironment(root)
  const directory = join(environment.variables.TMPDIR!, "legacy-approval")
  let attached = false
  try {
    await gitOk(root, ["worktree", "add", "--detach", directory, "HEAD"])
    attached = true
    const dest = join(directory, relPath)
    await copyDraft(directory, draftPath, dest)
    if (publishAs !== name) await rewritePlanName(dest, name, publishAs)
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

/**
 * Refuse an escaping parent path or an existing destination before copying a staged draft.
 * `onCreated` runs once the exclusive destination exists, so callers own its cleanup.
 */
async function copyDraft(
  root: string,
  draftPath: string,
  dest: string,
  onCreated?: () => void,
): Promise<void> {
  await mkdir(dirname(dest), { recursive: true })
  const parent = await realpath(dirname(dest))
  const parentRel = relative(await realpath(root), parent)
  if (parentRel === ".." || parentRel.startsWith("../")) {
    throw new Error("refused: docs/plans resolves outside the repository")
  }
  // Exclusive creation prevents a concurrent approval from overwriting this plan.
  await mkdir(dest)
  onCreated?.()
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
  const number = parsePlanNumber(name)
  const numberIsTaken = published.some((existing) => parsePlanNumber(existing) === number)
  if (!numberIsTaken) {
    return name
  }
  const publishAs = `${nextPlanNumber(published)}-${name.slice(PLAN_SLUG_OFFSET)}`
  log(`draft ${name}'s number is taken by a published plan — publishing as ${publishAs}`)
  return publishAs
}
