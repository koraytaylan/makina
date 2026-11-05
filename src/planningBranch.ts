/** Creates a planning batch's dedicated branch and worktree without touching the user's checkout, claiming a free branch name atomically. */
import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import { lstatIfPresent } from "./fsPath.ts"
import { git, gitOk, WITHOUT_HOOKS } from "./git.ts"
import { branchExists, revParse } from "./gitRepository.ts"
import { serializedWorktree } from "./gitWorktree.ts"
import { noop } from "./noop.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { numberPlanBriefs, reservedPlanNames, validatePlanningSlug } from "./planningBriefs.ts"
import { listPlanningRecords, planningDirectory, savePlanningRecord } from "./planningRecords.ts"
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
  const baseOid = await revParse(root, `refs/heads/${baseBranch}`)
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
  let attached = false
  try {
    await mkdir(dirname(directory), { recursive: true })
    // Hooks are disabled so a post-checkout hook cannot dirty the host-owned planning checkout.
    await serializedWorktree(() =>
      gitOk(root, [...WITHOUT_HOOKS, "worktree", "add", directory, branch]),
    )
    attached = true
    await safePlanningParents(directory, PLAN_RECORDS_ROOT)
    await savePlanningRecord(record)
  } catch (error) {
    await discardUnrecordedBranch(root, record, attached)
    throw error
  }
  return record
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
    const claim = await git(root, ["update-ref", `refs/heads/${branch}`, baseOid, absent])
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
        `refs/heads/${PLANNING_BRANCH_PREFIX}`,
      ])
    )
      .trim()
      .split("\n"),
  )
}

/**
 * Best-effort removal of a planning branch and worktree whose record was never
 * published: nothing could list, approve or clean them up, and a retry would
 * otherwise take a suffixed name. Only a branch this attempt claimed with
 * {@link claimPlanningBranch} reaches here, so a concurrent process's branch of
 * the same name is never a candidate. The worktree is removed only when this
 * attempt attached it, and the branch is deleted only while it still points at
 * the planning baseline (an atomic compare-and-delete), so no planning commit is
 * lost. Cleanup failures never replace the original error.
 */
async function discardUnrecordedBranch(
  root: string,
  record: PlanningRecord,
  attached: boolean,
): Promise<void> {
  await serializedWorktree(async () => {
    if (attached) {
      await gitOk(root, ["worktree", "remove", "--force", record.directory]).catch(noop)
    }
    await gitOk(root, ["worktree", "prune"]).catch(noop)
  })
  await gitOk(root, ["update-ref", "-d", `refs/heads/${record.branch}`, record.baseOid]).catch(noop)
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

export { claimPlanningBranch, createPlanningBranch, safePlanningParents }
