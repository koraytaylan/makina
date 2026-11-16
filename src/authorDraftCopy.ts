import { cp, mkdir, readdir, realpath, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { LEGACY_APPROVAL_PREFIX } from "./approvalWording.ts"
import { PLAN_SLUG_OFFSET, rewritePlanName } from "./authorPlanName.ts"
import { APPROVE_COMMAND_NAME } from "./commandText.ts"
import { matchDraftNames } from "./drafts.ts"
import { gitOk, WITHOUT_HOOKS } from "./git.ts"
import { revParse } from "./gitRepository.ts"
import { PLAN_NUMBER_WIDTH } from "./patterns.ts"
import { validatePlan } from "./plan.ts"
import { existingPlans, nextPlanNumber, parsePlanNumber } from "./planNumbers.ts"
import { proveApprovalReadiness, withApprovalCheckout } from "./planningApprovalChecks.ts"
import { reservedPlanNames } from "./planningBriefs.ts"
import { listPlanningRecords } from "./planningRecords.ts"
import { relativeInside } from "./planPaths.ts"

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
  progress?: (message: string) => void,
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
    await proveApprovalReadiness(directory, plan, log, {
      requireExecutionChecks: false,
      signal,
      onProgress: (gate) => progress?.(`Proving ${name}: ${gate.gate.name}`),
    })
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

export type { DraftPublication, PublicationProof }
export {
  assertCopiedDraftValid,
  assertNumberFree,
  copyDraft,
  discardPublication,
  publicationName,
  selectDraft,
  verifyDraftPublication,
}
