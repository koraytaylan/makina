import { cp, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { LEGACY_APPROVAL_PREFIX } from "./approvalWording.ts"
import { APPROVE_COMMAND_NAME, IMPLEMENT_COMMAND_NAME, PLAN_COMMAND_NAME } from "./commandText.ts"
import { assertDraftsOutsideRepository, draftsDir, listDrafts, matchDraftNames } from "./drafts.ts"
import { errorMessage } from "./errorMessage.ts"
import { INVOKING_SESSION_ID_KEY, SESSION_ID_FIELD } from "./externalKeys.ts"
import {
  gitOk,
  resolveRevision,
  revParse,
  shortOid,
  tryRepositoryRoot,
  WITHOUT_HOOKS,
} from "./git.ts"
import { PLAN_NUMBER_WIDTH } from "./patterns.ts"
import { validatePlan } from "./plan.ts"
import { existingPlans, nextPlanNumber, parsePlanNumber } from "./planNumbers.ts"
import {
  listPlanningRecords,
  proveApprovalReadiness,
  reservedPlanNames,
  withApprovalCheckout,
} from "./planningBranch.ts"
import { planningAttachments, planningCoordinator } from "./planningPrompts.ts"
import { planRecordDir, relativeInside } from "./planPaths.ts"
import { admitSessionPrompt, type PromptAttachments, type SessionApi } from "./sessions.ts"
import type { ToolCalling } from "./types.ts"

/** Characters before a plan's slug in its canonical `NNNN-slug` name. */
const PLAN_SLUG_OFFSET = PLAN_NUMBER_WIDTH + "-".length
// Characters that may continue a plan-name token; a match bordered by one is a different name.
const PLAN_NAME_BOUNDARY = "[A-Za-z0-9_-]"

/** Host capabilities and objective for the main-chat planning handoff. */
interface AuthorDeps {
  api: SessionApi
  root: string
  [INVOKING_SESSION_ID_KEY]: string
  objective: string
  /** Delivery for the authoring handoff prompt — the command's own delivery. */
  delivery?: "steer" | "queue"
  attachments?: PromptAttachments
  /** How the model calls plugin tools in the handoff prompt. */
  toolCalling: ToolCalling
}

/**
 * Admit the planning role into the invoking chat, preserving its request and
 * attachments; no child, branch or model work is started by the command itself.
 */
async function startPlanAuthor(deps: AuthorDeps): Promise<void> {
  const { root, invokingSessionID, objective } = deps
  const { api } = deps
  if ((await tryRepositoryRoot(root)) === undefined) {
    throw new Error(
      `refused: ${root} is not a git repository — /${PLAN_COMMAND_NAME} authors plans that /${APPROVE_COMMAND_NAME} publishes and /${IMPLEMENT_COMMAND_NAME} lands inside git; run it inside a git repository`,
    )
  }
  await admitSessionPrompt(api, {
    ...planningAttachments(deps.attachments),
    [SESSION_ID_FIELD]: invokingSessionID,
    text: planningCoordinator(objective, deps.toolCalling),
    delivery: deps.delivery ?? "steer",
  })
}

/** Repository and draft selection for the explicit publish-and-commit approval step. */
interface ApproveDeps {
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
function replacePlanName(text: string, from: string, to: string): string {
  if (!text.includes(from)) {
    return text
  }
  const escaped = RegExp.escape(from)
  const token = new RegExp(`(?<!${PLAN_NAME_BOUNDARY})${escaped}(?!${PLAN_NAME_BOUNDARY})`, "gu")
  // A replacer function keeps `$` sequences in the new name literal.
  return text.replace(token, () => to)
}

/**
 * Replace whole-token occurrences of the old plan name in the plan's markdown files.
 * Directory entries carry their own (unfollowed) type, so a symbolic link or special
 * file copied in from staging is refused before anything is read or written through it.
 * @throws {Error} Naming the first entry that is neither a regular file nor a directory.
 */
async function rewritePlanName(dir: string, from: string, to: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true })
  const special = entries.find((entry) => !(entry.isFile() || entry.isDirectory()))
  if (special) {
    throw new Error(
      `refused: plan entry ${join(dir, special.name)} is a symbolic link or special file — nothing was committed`,
    )
  }
  await Promise.all(
    entries.map(async (entry) => {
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
 * are staged and `arg` is empty, several drafts share the number `arg` names, or
 * no staged draft matches `arg`.
 */
async function preselectLegacyDraft(root: string, arg: string): Promise<string> {
  return selectDraft(await listDrafts(root), arg, draftsDir(root))
}

/**
 * Legacy draft publication for `/makina-approve legacy/<N>`: validate a
 * staged external draft fail-closed, copy it into docs/plans/ (renumbering when
 * its number was taken since drafting), and commit only the plan directory.
 * Any failure after the copy starts removes the partially published directory.
 * Returns the human-readable report of a successful approval.
 * @throws {Error} With the refusal text, unchanged, when nothing is staged, the
 * selection matches no single draft, the draft or its copy breaks the authoring
 * contract, its number was taken while proofs ran, or HEAD or the staged draft moved
 * away from what the proofs ran on; nothing is committed then. A commit a user hook
 * changed is undone when it sits directly on the baseline, and reported otherwise.
 */
async function approvePlan(deps: ApproveDeps): Promise<string> {
  const { root, arg, log, signal } = deps
  signal?.throwIfAborted()
  if ((await tryRepositoryRoot(root)) === undefined) {
    throw new Error(
      `refused: ${root} is not a git repository — /${APPROVE_COMMAND_NAME} publishes drafts into docs/plans/ and commits them; run it inside a git repository`,
    )
  }
  // Selection only reads; a listed draft proves staging exists before its location is checked.
  const name = await preselectLegacyDraft(root, arg)
  const staging = await assertDraftsOutsideRepository(root)

  const draftPath = join(staging, name)
  const { plan, issues } = await validatePlan(draftPath)
  // Authoring validation already refuses gated tasks, so a validated plan has none.
  if (!plan) {
    throw new Error(
      `refused: draft ${name} does not satisfy the authoring contract — nothing was written to the repository:\n${issues.map((issue) => `- ${issue}`).join("\n")}`,
    )
  }

  const publishAs = await publicationName(root, name, log)
  const rel = planRecordDir(publishAs)
  const publication = { root, name, draftPath, publishAs, rel, dest: join(root, rel) }
  // Any declared proof is run: preflight feasibility or fresh-checkout execution witnesses.
  let proof: PublicationProof | undefined
  if (plan.preflightChecks || plan.executionChecks) {
    proof = await verifyDraftPublication(publication, log, signal)
  } else {
    proof = undefined
  }
  signal?.throwIfAborted()
  const oid = await publishDraft(publication, proof)
  const leftover = await removeApprovedDraft(draftPath, log)
  log(`approved: ${name} published as ${rel} (${shortOid(oid)})`)

  const renumbered: string[] = []
  if (publishAs !== name) {
    renumbered.push(
      `(renumbered from draft ${name} — the number was taken by a published plan or a planning batch)`,
    )
  }
  const leftoverLines: string[] = []
  if (leftover) {
    leftoverLines.push("", leftover)
  }
  return [
    `approved: plan ${publishAs} published at ${rel} and committed as ${shortOid(oid)}`,
    ...renumbered,
    "",
    ...plan.tasks.map((task) => `- ${task.id}: ${task.title}`),
    "",
    "Approval only publishes and commits the plan; implementation was not started.",
    ...leftoverLines,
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

/** What the publication proofs ran on: the baseline commit and the committed plan tree. */
interface PublicationProof {
  baseline: string
  tree: string
}

/**
 * Copy, rename and commit a validated draft; returns the commit OID and throws a refusal.
 * Only the plan path is committed, so unrelated staged work stays intact. On any
 * failure after the exclusive destination is created, the plan path is unstaged
 * and removed so a failed approval never leaves an untracked plan that later
 * approvals would count as a taken number. The number, chosen before the proofs
 * ran, is rechecked once this exclusive directory exists: every racing publisher
 * then sees the others' directories, so at most one of them can commit it.
 * When proofs ran, only their exact plan tree is published, and only on their baseline.
 * @throws {Error} When HEAD moved off the proved baseline, the staged copy differs
 * from the proved tree, or the (hooked) commit does not carry exactly the plan.
 */
async function publishDraft(
  publication: DraftPublication,
  proof?: PublicationProof,
): Promise<string> {
  const { root, name, draftPath, publishAs, rel, dest } = publication
  const baseline = await resolveRevision(root, "HEAD")
  if (proof && baseline !== proof.baseline) {
    throw new Error(
      `refused: HEAD moved from the proved baseline ${shortOid(proof.baseline)} while proofs ran — nothing was committed; retry approval to prove the draft on the current HEAD`,
    )
  }
  let created = false
  let committed = false
  try {
    await copyDraft(root, draftPath, dest, () => {
      created = true
    })
    await assertNumberFree(root, publishAs)
    if (publishAs !== name) {
      await rewritePlanName(dest, name, publishAs)
    }
    // Validate only the final content: the commit below publishes exactly this copy.
    await assertCopiedDraftValid(dest, publishAs)
    await gitOk(root, ["add", "--", rel])
    const staged = (await gitOk(root, ["write-tree", `--prefix=${rel}/`])).trim()
    if (proof && staged !== proof.tree) {
      throw new Error(
        `refused: the staged copy of ${publishAs} differs from the copy its proofs ran on — nothing was committed; retry approval`,
      )
    }
    // User hooks run on this commit, so its result is checked against the staged tree.
    await gitOk(root, ["commit", "-m", `docs(plans): publish legacy ${publishAs}`, "--", rel])
    committed = true
    const issue = await publishedCommitIssue(root, rel, baseline, staged)
    if (issue === undefined) {
      return await revParse(root, "HEAD")
    }
    if (issue.rolledBack) {
      committed = false
    }
    throw new Error(issue.message)
  } finally {
    // Once committed, the plan is published history and must not be deleted from the checkout.
    if (created && !committed) {
      await discardPublication(root, rel, dest)
    }
  }
}

/**
 * Check that the publication commit at HEAD is a single commit on `baseline` that
 * changes only `rel`, to exactly `tree`. A mismatching commit directly on the
 * baseline is undone with a compare-and-swap of the branch back to the baseline
 * (its staged index is then restored by the caller's discard); any other history
 * is left untouched and reported, so nothing beyond this commit is rewritten.
 * @returns Undefined when the commit is exact, else the refusal and whether it was undone.
 */
async function publishedCommitIssue(
  root: string,
  rel: string,
  baseline: string | undefined,
  tree: string,
): Promise<{ message: string; rolledBack: boolean } | undefined> {
  const oid = await revParse(root, "HEAD")
  const [parents, published, paths] = await Promise.all([
    gitOk(root, ["rev-list", "--parents", "--max-count=1", oid]),
    resolveRevision(root, `${oid}:${rel}`),
    gitOk(root, ["diff-tree", "-r", "-z", "--no-commit-id", "--name-only", "--root", oid]),
  ])
  // A root commit is on the baseline exactly when the branch was unborn.
  const parentIds = parents.trim().split(" ").slice(1)
  let onBaseline: boolean
  if (baseline === undefined) {
    onBaseline = parentIds.length === 0
  } else {
    onBaseline = parentIds.join(" ") === baseline
  }
  const exact =
    onBaseline &&
    published === tree &&
    paths
      .split("\0")
      .filter(Boolean)
      .every((path) => path.startsWith(`${rel}/`))
  if (exact) {
    return undefined
  }
  const differs = `refused: the publication commit ${shortOid(oid)} does not carry exactly the validated plan at ${rel} (a commit hook changed it)`
  if (!onBaseline || baseline === undefined) {
    let choice: string
    if (baseline) {
      choice = shortOid(baseline)
    } else {
      choice = "the unborn branch"
    }
    return {
      message: `${differs}, and it does not sit directly on ${choice}; HEAD was left as is — inspect and revert that commit by hand`,
      rolledBack: false,
    }
  }
  await gitOk(root, [
    "update-ref",
    "-m",
    "makina: undo refused legacy publication",
    "HEAD",
    baseline,
    oid,
  ])
  return {
    message: `${differs} — the commit was undone and nothing was published`,
    rolledBack: true,
  }
}

/** A plan name that holds its number; `branch` names the planning batch reserving it. */
interface TakenPlanName {
  name: string
  branch?: string
  approved?: boolean
}

/**
 * Every plan name whose number is unavailable to a legacy draft: the plans published in
 * the checkout plus every listed planning batch's reservations, approved and pending,
 * the same reservation rule planning branches number against. Publishing over a pending
 * batch's number would leave that reviewed batch permanently unapprovable, and an
 * approved batch's number may be absent from a checkout that is not its base branch.
 */
async function takenPlanNames(root: string): Promise<TakenPlanName[]> {
  const [published, records] = await Promise.all([existingPlans(root), listPlanningRecords(root)])
  return [...published.map((name): TakenPlanName => ({ name })), ...reservedPlanNames(records)]
}

/** How a refusal or log line names the planning batch that holds a number. */
function batchHolder(taken: TakenPlanName): string {
  let choice2: "approved" | "pending"
  if (taken.approved) {
    choice2 = "approved"
  } else {
    choice2 = "pending"
  }
  return `${choice2} planning batch ${taken.branch}`
}

/** @throws {Error} When a published plan or any listed planning batch (pending or approved) already holds `publishAs`'s number. */
async function assertNumberFree(root: string, publishAs: string): Promise<void> {
  const number = parsePlanNumber(publishAs)
  // Only the directory this publication just created is exempt: a batch's plan with the
  // identical name still reserves the number (copyDraft created this directory exclusively).
  const rival = (await takenPlanNames(root)).find(
    (taken) =>
      parsePlanNumber(taken.name) === number &&
      (taken.branch !== undefined || taken.name !== publishAs),
  )
  if (!rival) {
    return
  }
  let holder: string
  if (rival.branch) {
    holder = `${batchHolder(rival)} plan ${rival.name}`
  } else {
    holder = `concurrently published plan ${rival.name}`
  }
  throw new Error(
    `refused: plan number ${publishAs.slice(0, PLAN_NUMBER_WIDTH)} was taken by ${holder} while proofs ran — nothing was committed; retry approval to renumber`,
  )
}

/** Best-effort unstage of only the plan path, then removal of its directory. */
async function discardPublication(root: string, rel: string, dest: string): Promise<void> {
  // A failed commit leaves HEAD without the plan, so resetting the path restores its index entry.
  await gitOk(root, ["reset", "-q", "--", rel]).catch(() => undefined)
  await rm(dest, { recursive: true, force: true })
}

/**
 * Prove a legacy draft at its final path on a clean committed baseline, without publishing first.
 * @returns The baseline commit the proofs ran on and the plan tree they proved, which
 * publication must reproduce exactly.
 */
async function verifyDraftPublication(
  publication: DraftPublication,
  log: (message: string) => void,
  signal?: AbortSignal,
): Promise<PublicationProof> {
  const { root, name, draftPath, publishAs, rel: relPath } = publication
  return await withApprovalCheckout(root, "HEAD", log, async (directory) => {
    const baseline = await revParse(directory, "HEAD")
    const dest = join(directory, relPath)
    await copyDraft(directory, draftPath, dest)
    if (publishAs !== name) {
      await rewritePlanName(dest, name, publishAs)
    }
    const { plan, issues } = await validatePlan(dest)
    if (!plan) {
      throw new Error(
        `refused: draft ${name} published as ${publishAs} failed validation — nothing was committed: ${issues.join("; ")}`,
      )
    }
    await gitOk(directory, ["add", "--", relPath])
    // Hooks are disabled, as for the checkout itself, so nothing rewrites the proved copy.
    await gitOk(directory, [
      ...WITHOUT_HOOKS,
      "commit",
      "-m",
      `docs(plans): verify legacy ${publishAs}`,
    ])
    const tree = await revParse(directory, `HEAD:${relPath}`)
    // Legacy drafts predate execution checks; only declared witnesses are run.
    await proveApprovalReadiness(directory, plan, log, { requireExecutionChecks: false, signal })
    return { baseline, tree }
  })
}

/** @throws {Error} With the refusal when the copied draft at `dest` fails validation; the caller discards it. */
async function assertCopiedDraftValid(dest: string, name: string): Promise<void> {
  const { plan, issues } = await validatePlan(dest)
  if (!plan) {
    throw new Error(
      `refused: copied draft ${name} failed validation — nothing was committed: ${issues.join("; ")}`,
    )
  }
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
  if (relativeInside(await realpath(root), parent) === undefined) {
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

/** @throws {Error} With the refusal text {@link preselectLegacyDraft} documents. */
function selectDraft(drafts: string[], arg: string, staging: string): string {
  if (drafts.length === 0) {
    throw new Error(
      `nothing to approve: no legacy plan drafts are staged for this repository (${staging}) — approve a planning batch with /${APPROVE_COMMAND_NAME} <branch | N>`,
    )
  }
  if (arg === "") {
    if (drafts.length > 1) {
      throw new Error(
        `several drafts are staged — approve one by number or name:\n${drafts.map((draft) => `- ${draft}`).join("\n")}\n\nUsage: /${APPROVE_COMMAND_NAME} ${LEGACY_APPROVAL_PREFIX}<N | name>`,
      )
    }
    return drafts[0]
  }
  const matches = matchDraftNames(drafts, arg, staging)
  if (matches.length > 1) {
    throw new Error(
      `several staged drafts match '${arg}' — approve one by name:\n${matches.map((draft) => `- ${draft}`).join("\n")}\n\nUsage: /${APPROVE_COMMAND_NAME} ${LEGACY_APPROVAL_PREFIX}<N | name>`,
    )
  }
  if (matches[0] === undefined) {
    throw new Error(
      `no staged draft matches '${arg}'. Staged drafts:\n${drafts.map((draft) => `- ${draft}`).join("\n")}`,
    )
  }
  return matches[0]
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
  let by: string
  if (holder.branch) {
    by = batchHolder(holder)
  } else {
    by = "a published plan"
  }
  log(`draft ${name}'s number is taken by ${by} (${holder.name}) — publishing as ${publishAs}`)
  return publishAs
}

export { approvePlan, preselectLegacyDraft, replacePlanName, startPlanAuthor }
