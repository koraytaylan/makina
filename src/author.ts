import { cp, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { draftsDir, ensureDraftsDir, listDrafts, matchDraftName } from "./drafts.ts"
import { errorMessage } from "./errorMessage.ts"
import { gitOk, isGitRepo, revParse, shortOid, WITHOUT_HOOKS } from "./git.ts"
import { PLAN_NUMBER_WIDTH } from "./patterns.ts"
import { gatedTaskIssue, validatePlan } from "./plan.ts"
import { existingPlans, nextPlanNumber, parsePlanNumber } from "./planNumbers.ts"
import {
  listPlanningRecords,
  proveApprovalReadiness,
  withApprovalCheckout,
} from "./planningBranch.ts"
import { planningAttachments, planningCoordinator } from "./planningPrompts.ts"
import type { PlanningAttachments } from "./planningTypes.ts"
import { planRecordDir } from "./planPaths.ts"
import { admitSessionPrompt, type SessionApi } from "./sessions.ts"

/** Characters before a plan's slug in its canonical `NNNN-slug` name. */
const PLAN_SLUG_OFFSET = PLAN_NUMBER_WIDTH + "-".length
// Characters that may continue a plan-name token; a match bordered by one is a different name.
const PLAN_NAME_BOUNDARY = "[A-Za-z0-9_-]"

/** Host capabilities and objective for the main-chat planning handoff. */
export interface AuthorDeps {
  api: SessionApi
  root: string
  invokingSessionID: string
  objective: string
  /** Delivery for the authoring handoff prompt — the command's own delivery. */
  delivery?: "steer" | "queue"
  attachments?: PlanningAttachments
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
  /** Cancels the publication proof; nothing is published once it aborts. */
  signal?: AbortSignal
}

/**
 * Replace whole-token occurrences of `from` in `text`, leaving longer names that merely
 * share it as a prefix or suffix (such as a published `0002-auth-core`) untouched.
 */
export function replacePlanName(text: string, from: string, to: string): string {
  if (!text.includes(from)) return text
  const escaped = RegExp.escape(from)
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
 * Read-only selection of the staged legacy draft `arg` names (empty selects the
 * only staged draft), so a command can refuse a bad selection before admitting
 * any background work. It never writes: staging is named, not created.
 * @returns The selected draft's directory name inside the staging area.
 * @throws {Error} With the refusal text when nothing is staged, several drafts
 * are staged and `arg` is empty, or no staged draft matches `arg`.
 */
export async function preselectLegacyDraft(root: string, arg: string): Promise<string> {
  const selection = selectDraft(await listDrafts(root), arg, draftsDir(root))
  if (typeof selection !== "string") throw new Error(selection.message)
  return selection
}

/**
 * Legacy draft publication for `/makina-plan-approve legacy/<N>`: validate a
 * staged external draft fail-closed, copy it into docs/plans/ (renumbering when
 * its number was taken since drafting), and commit only the plan directory.
 * Any failure after the copy starts removes the partially published directory.
 * Returns the human-readable report of a successful approval.
 * @throws {Error} With the refusal text, unchanged, when nothing is staged, the
 * selection matches no single draft, the draft or its copy breaks the authoring
 * contract, or its number was taken while proofs ran; nothing is committed then.
 */
export async function approvePlan(deps: ApproveDeps): Promise<string> {
  const { root, arg, log, signal } = deps
  signal?.throwIfAborted()
  if (!(await isGitRepo(root))) {
    throw new Error(
      `refused: ${root} is not a git repository — /makina-plan-approve publishes drafts into docs/plans/ and commits them; run it inside a git repository`,
    )
  }
  const staging = await ensureDraftsDir(root)
  const name = await preselectLegacyDraft(root, arg)

  const draftPath = join(staging, name)
  const { plan, issues } = await validatePlan(draftPath)
  if (!plan) {
    throw new Error(
      `refused: draft ${name} does not satisfy the authoring contract — nothing was written to the repository:\n${issues.map((issue) => `- ${issue}`).join("\n")}`,
    )
  }
  const gated = gatedTaskIssue(plan)
  if (gated) {
    throw new Error(
      `refused: draft ${name} does not satisfy the authoring contract — nothing was written to the repository:\n- ${gated}`,
    )
  }

  const publishAs = await publicationName(root, name, log)
  const rel = planRecordDir(publishAs)
  const publication = { root, name, draftPath, publishAs, rel, dest: join(root, rel) }
  // Any declared proof is run: preflight feasibility or fresh-checkout execution witnesses.
  if (plan.preflightChecks || plan.executionChecks)
    await verifyDraftPublication(publication, log, signal)
  signal?.throwIfAborted()
  const oid = await publishDraft(publication)
  const leftover = await removeApprovedDraft(draftPath, log)
  log(`approved: ${name} published as ${rel} (${shortOid(oid)})`)

  return [
    `approved: plan ${publishAs} published at ${rel} and committed as ${shortOid(oid)}`,
    ...(publishAs === name
      ? []
      : [
          `(renumbered from draft ${name} — the number was taken by a published plan or a pending planning batch)`,
        ]),
    "",
    ...plan.tasks.map((task) => `- ${task.id}: ${task.title}`),
    "",
    "Approval only publishes and commits the plan; implementation was not started.",
    ...(leftover ? ["", leftover] : []),
  ].join("\n")
}

/**
 * Remove the staged draft of a plan that is already committed. The commit stands either
 * way, so a removal failure is logged and returned as a note for the success report
 * instead of being thrown: a reported failure would invite a retry that publishes the
 * still-staged draft again under a new number.
 */
async function removeApprovedDraft(
  draftPath: string,
  log: (message: string) => void,
): Promise<string | undefined> {
  try {
    await rm(draftPath, { recursive: true, force: true })
    return undefined
  } catch (error) {
    log(`approved draft removal failed: ${draftPath}: ${errorMessage(error)}`)
    return `warning: the staged draft ${draftPath} could not be removed (${errorMessage(error)}); delete it by hand so it is not approved again`
  }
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
 * Copy, rename and commit a validated draft; returns the commit OID and throws a refusal.
 * Only the plan path is committed, so unrelated staged work stays intact. On any
 * failure after the exclusive destination is created, the plan path is unstaged
 * and removed so a failed approval never leaves an untracked plan that later
 * approvals would count as a taken number. The number, chosen before the proofs
 * ran, is rechecked once this exclusive directory exists: every racing publisher
 * then sees the others' directories, so at most one of them can commit it.
 */
async function publishDraft(publication: DraftPublication): Promise<string> {
  const { root, name, draftPath, publishAs, rel, dest } = publication
  let created = false
  let committed = false
  try {
    await copyDraft(root, draftPath, dest, () => {
      created = true
    })
    const collision = await numberCollision(root, publishAs)
    if (collision) throw new Error(collision)
    if (publishAs !== name) await rewritePlanName(dest, name, publishAs)
    // Validate only the final content: the commit below publishes exactly this copy.
    const copiedIssue = await copiedDraftIssue(dest, publishAs)
    if (copiedIssue) throw new Error(copiedIssue)
    await gitOk(root, ["add", "--", rel])
    await gitOk(root, ["commit", "-m", `docs(plans): publish legacy ${publishAs}`, "--", rel])
    committed = true
    return await revParse(root, "HEAD")
  } finally {
    // Once committed, the plan is published history and must not be deleted from the checkout.
    if (created && !committed) await discardPublication(root, rel, dest)
  }
}

/** A plan name that holds its number; `branch` names the pending planning batch reserving it. */
interface TakenPlanName {
  name: string
  branch?: string
}

/**
 * Every plan name whose number is unavailable to a legacy draft: the plans published in
 * the checkout plus those reserved by unapproved planning batches, the same reservation
 * rule planning branches number against. Publishing over a pending batch's number would
 * leave that reviewed batch permanently unapprovable.
 */
async function takenPlanNames(root: string): Promise<TakenPlanName[]> {
  const [published, records] = await Promise.all([existingPlans(root), listPlanningRecords(root)])
  return [
    ...published.map((name): TakenPlanName => ({ name })),
    ...records
      .filter((record) => !record.approvedOid)
      .flatMap((record) =>
        record.plans.map((plan): TakenPlanName => ({ name: plan.slug, branch: record.branch })),
      ),
  ]
}

/** A refusal when a published plan or a pending planning batch already holds `publishAs`'s number. */
async function numberCollision(root: string, publishAs: string): Promise<string | undefined> {
  const number = parsePlanNumber(publishAs)
  // Only the directory this publication just created is exempt: a pending batch's plan with
  // the identical name still reserves the number.
  const rival = (await takenPlanNames(root)).find(
    (taken) =>
      parsePlanNumber(taken.name) === number &&
      (taken.branch !== undefined || taken.name !== publishAs),
  )
  if (!rival) return undefined
  const holder = rival.branch
    ? `pending planning batch ${rival.branch} plan ${rival.name}`
    : `concurrently published plan ${rival.name}`
  return `refused: plan number ${publishAs.slice(0, PLAN_NUMBER_WIDTH)} was taken by ${holder} while proofs ran — nothing was committed; retry approval to renumber`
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
  signal?: AbortSignal,
): Promise<void> {
  const { root, name, draftPath, publishAs, rel: relPath } = publication
  await withApprovalCheckout(root, "HEAD", log, async (directory) => {
    const dest = join(directory, relPath)
    await copyDraft(directory, draftPath, dest)
    if (publishAs !== name) await rewritePlanName(dest, name, publishAs)
    const { plan, issues } = await validatePlan(dest)
    if (!plan) throw new Error(`invalid approval baseline: ${issues.join("; ")}`)
    await gitOk(directory, ["add", "--", relPath])
    // Hooks are disabled, as for the checkout itself, so nothing rewrites the proved copy.
    await gitOk(directory, [
      ...WITHOUT_HOOKS,
      "commit",
      "-m",
      `docs(plans): verify legacy ${publishAs}`,
    ])
    // Legacy drafts predate execution checks; only declared witnesses are run.
    await proveApprovalReadiness(directory, plan, log, { requireExecutionChecks: false, signal })
  })
}

/** A refusal when the copied draft at `dest` fails validation; the caller discards it. */
async function copiedDraftIssue(dest: string, name: string): Promise<string | undefined> {
  const { plan, issues } = await validatePlan(dest)
  if (plan) return undefined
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
      message: `nothing to approve: no legacy plan drafts are staged for this repository (${staging}) — approve a planning batch with /makina-plan-approve <branch | N>`,
    }
  }
  if (arg === "") {
    if (drafts.length > 1) {
      return {
        message: `several drafts are staged — approve one by number or name:\n${drafts.map((draft) => `- ${draft}`).join("\n")}\n\nUsage: /makina-plan-approve legacy/<N | name>`,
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
  const taken = await takenPlanNames(root)
  const number = parsePlanNumber(name)
  const holder = taken.find((existing) => parsePlanNumber(existing.name) === number)
  if (holder === undefined) {
    return name
  }
  const publishAs = `${nextPlanNumber(taken.map((existing) => existing.name))}-${name.slice(PLAN_SLUG_OFFSET)}`
  const by = holder.branch ? `pending planning batch ${holder.branch}` : "a published plan"
  log(`draft ${name}'s number is taken by ${by} (${holder.name}) — publishing as ${publishAs}`)
  return publishAs
}
