/** Creates a planning batch's dedicated branch and worktree without touching the user's checkout, claiming a free branch name atomically. */
import { mkdir, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import { failAfterCleanup } from "./dispose.ts"
import { lstatIfPresent } from "./fsPath.ts"
import { git, gitOk } from "./git.ts"
import { BRANCH_REF_PREFIX, branchExists, revParse } from "./gitRepository.ts"
import { removeRegisteredWorktree, serializedWorktree } from "./gitWorktree.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { formatPlanNumber, parsePlanNumber } from "./planNumbers.ts"
import { numberPlanBriefs, reservedPlanNames, validatePlanningSlug } from "./planningBriefs.ts"
import { PLANNING_RECORD_EXTENSION, planningDirectory } from "./planningRecordRead.ts"
import { listPlanningRecords, savePlanningRecord } from "./planningRecords.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { PLAN_RECORDS_ROOT } from "./planPaths.ts"
import { foldSequentially, REPEAT, repeatSequentially } from "./sequential.ts"
import { repositoryIdentity } from "./stateHome.ts"

const PUBLISHED_PLANS_PREFIX = `${PLAN_RECORDS_ROOT}/`
/** The `git ls-tree` entry prefix of a directory (a tree object). */
const TREE_ENTRY_PREFIX = "040000 tree "

/** Create a dedicated branch without switching or writing into the user's checkout. */
async function createPlanningBranch(
  root: string,
  slug: string,
  baseBranch: string,
  briefs: unknown,
): Promise<PlanningRecord> {
  validatePlanningSlug(slug)
  const repository = await repositoryIdentity(root)
  const baseOid = await revParse(root, `${BRANCH_REF_PREFIX}${baseBranch}`)
  await validateBaseTree(root, baseOid)
  const published = await publishedPlans(root, baseOid)
  const records = await listPlanningRecords(root)
  const plans = numberPlanBriefs(briefs, [
    ...published,
    ...reservedPlanNames(records).map((reserved) => reserved.name),
  ])
  const branch = await claimPlanningBranch(root, slug, baseOid)
  const directory = join(planningDirectory(repository), branch.slice(PLANNING_BRANCH_PREFIX.length))
  const record: PlanningRecord = {
    branch,
    root,
    repository,
    directory,
    baseBranch,
    baseOid,
    plans,
  }
  const made: MadeParts = { attached: false, saved: false }
  try {
    await mkdir(dirname(directory), { recursive: true })
    // Hooks are disabled so a post-checkout hook cannot dirty the host-owned planning checkout.
    await serializedWorktree(() => gitOk(root, ["worktree", "add", directory, branch]))
    made.attached = true
    await safePlanningParents(directory, PLAN_RECORDS_ROOT)
    await savePlanningRecord(record)
    made.saved = true
    await assertNumbersStillFree(root, record)
  } catch (error) {
    await discardPlanningBranch(error, root, record, { made, expectedOid: record.baseOid })
  }
  return record
}

/** What a creation or a reading already made of a planning batch: its worktree attached, its record saved. */
interface MadeParts {
  attached: boolean
  saved: boolean
}

/**
 * Refuse a batch whose numbers another batch reserved while it was created. Numbering read the
 * records before this one was saved, so a batch another process saved in between can hold the
 * same numbers; read again once both are saved, at least one of the two sees the other.
 * @throws {Error} Naming the number and the batch that reserved it.
 */
async function assertNumbersStillFree(root: string, record: PlanningRecord): Promise<void> {
  const numbers = new Set(record.plans.map((plan) => parsePlanNumber(plan.slug)))
  const rival = reservedPlanNames(await listPlanningRecords(root)).find(
    (reserved) => reserved.branch !== record.branch && numbers.has(parsePlanNumber(reserved.name)),
  )
  if (rival) {
    const number = formatPlanNumber(parsePlanNumber(rival.name) ?? 0)
    throw new Error(
      `plan number ${number} was reserved by planning batch ${rival.branch} while ${record.branch} was created; nothing was authored, so plan again to number the batch anew`,
    )
  }
}

/**
 * Atomically claim the first free `plans/<slug>[-N]` branch at `baseOid`. Names in
 * the `taken` snapshot (by default the current `plans/` branches) are skipped, and
 * each candidate is created with a create-only `update-ref` (the all-zero old value
 * fails when the ref exists), so a concurrent process that claimed the name after
 * the snapshot is never overwritten: the claim moves on to the next suffix. Any
 * other failure propagates. The returned branch was created by this call alone.
 */
async function claimPlanningBranch(
  root: string,
  slug: string,
  baseOid: string,
  taken?: ReadonlySet<string>,
): Promise<string> {
  const snapshot = taken ?? (await planningBranchNames(root))
  // The all-zero object name of the repository's hash format (SHA-1 or SHA-256).
  const absent = "0".repeat(baseOid.length)
  // Attempt 0 is the bare slug; attempt N > 0 is the `-${N + 1}` suffix.
  return await repeatSequentially(async (attempt) => {
    let choice: string
    if (attempt === 0) {
      choice = ""
    } else {
      choice = `-${attempt + 1}`
    }
    const branch = `${PLANNING_BRANCH_PREFIX}${slug}${choice}`
    if (snapshot.has(branch)) {
      return REPEAT
    }
    const claim = await git(root, ["update-ref", `${BRANCH_REF_PREFIX}${branch}`, baseOid, absent])
    if (claim.code === 0) {
      return branch
    }
    // Only a name another process now holds advances the suffix; a ref that still does
    // not exist means the claim failed for a real reason, which must not be masked.
    if (await branchExists(root, branch)) {
      return REPEAT
    }
    throw new Error(`cannot create planning branch ${branch}: ${claim.stderr.trim()}`)
  })
}

/** Current `plans/` branch names, used to skip names that are certainly taken. */
async function planningBranchNames(root: string): Promise<Set<string>> {
  // `strip=2` always yields the exact `plans/...` name; `short` turns into `heads/plans/...`
  // when a tag or remote ref shares the name, which would hide the existing branch.
  return new Set(
    (
      await gitOk(root, [
        "for-each-ref",
        "--format=%(refname:strip=2)",
        `${BRANCH_REF_PREFIX}${PLANNING_BRANCH_PREFIX}`,
      ])
    )
      .trim()
      .split("\n"),
  )
}

/**
 * Remove a planning branch and worktree, with the record a refused creation or an abandoned
 * reading saved, then rethrow `error`: nothing could list, approve or clean them up, and a retry
 * would otherwise take a suffixed name. Only a branch the caller claimed with
 * {@link claimPlanningBranch} reaches here, so a concurrent process's branch of the same name is
 * never a candidate. A failed add's registration is removed only if it belongs to the claimed
 * branch. The branch is deleted only while it still points at `expectedOid` (an atomic
 * compare-and-delete): the planning baseline for a branch nothing was committed on,
 * or the commit the caller made on it, so no commit the caller did not make is lost.
 * A failed step never skips a later one, and is thrown
 * beside `error` through {@link failAfterCleanup}, never in its place.
 * @param discard What the caller made, and the commit its branch must still point at.
 * @throws {unknown} Always: `error`, or both it and the cleanup failure aggregated.
 */
async function discardPlanningBranch(
  error: unknown,
  root: string,
  record: PlanningRecord,
  discard: { readonly made: MadeParts; readonly expectedOid: string },
): Promise<never> {
  const { made, expectedOid } = discard
  const label = `planning branch ${record.branch}`
  let claimedBranch: string | undefined
  if (!made.attached) {
    claimedBranch = record.branch
  }
  const steps = [
    () => serializedWorktree(() => removeRegisteredWorktree(root, record.directory, claimedBranch)),
    () => gitOk(root, ["update-ref", "-d", `${BRANCH_REF_PREFIX}${record.branch}`, expectedOid]),
  ]
  if (made.saved) {
    // The record goes first, so no listing finds a batch whose checkout is being removed.
    steps.unshift(() => rm(`${record.directory}${PLANNING_RECORD_EXTENSION}`))
  }
  return await failAfterCleanup(error, steps, label)
}

/**
 * Plan directories published at `oid`. An absent plans directory lists nothing,
 * while any real Git failure propagates, so numbering never treats an unreadable
 * tree as empty and reserves numbers that collide with published plans.
 */
async function publishedPlans(root: string, oid: string): Promise<string[]> {
  const listing = await gitOk(root, [
    "ls-tree",
    "--full-tree",
    "--name-only",
    "-z",
    oid,
    "--",
    PUBLISHED_PLANS_PREFIX,
  ])
  return listing
    .split("\0")
    .filter((path) => path.startsWith(PUBLISHED_PLANS_PREFIX))
    .map((path) => path.slice(PUBLISHED_PLANS_PREFIX.length))
    .filter((name) => planDirectoryPattern.test(name))
}

/**
 * Require every existing component of the plan records root at `oid` to be a tree,
 * walking {@link PLAN_RECORDS_ROOT} one segment at a time; the first absent segment
 * ends the check because the planning branch creates the rest.
 */
async function validateBaseTree(root: string, oid: string): Promise<void> {
  await foldSequentially<string, string | undefined>(
    PLAN_RECORDS_ROOT.split("/"),
    "",
    async (parent, segment) => {
      if (parent === undefined) {
        return
      }
      let tree: string
      if (parent) {
        tree = `${oid}:${parent}`
      } else {
        tree = oid
      }
      let path: string
      if (parent) {
        path = `${parent}/${segment}`
      } else {
        path = segment
      }
      const entry = await gitOk(root, ["ls-tree", tree, "--", segment])
      if (!entry) {
        return
      }
      if (!entry.startsWith(TREE_ENTRY_PREFIX)) {
        throw new Error(`unsafe planning directory: ${path}`)
      }
      return path
    },
  )
}

/** Reject symlink ancestors before giving workers write access to exact plan paths. */
async function safePlanningParents(root: string, path: string): Promise<void> {
  let current = root
  const parents = path.split("/").map((component) => {
    current = join(current, component)
    return current
  })
  await Promise.all(
    parents.map(async (parent) => {
      const info = await lstatIfPresent(parent)
      if (info && (!info.isDirectory() || info.isSymbolicLink())) {
        throw new Error(`unsafe planning directory: ${parent}`)
      }
    }),
  )
}

export type { MadeParts }
export { claimPlanningBranch, createPlanningBranch, discardPlanningBranch, safePlanningParents }
