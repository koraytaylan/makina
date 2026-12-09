import { rm } from "node:fs/promises"
import {
  assertCopiedDraftValid,
  assertNumberFree,
  copyDraft,
  type DraftPublication,
  type PublicationProof,
} from "./authorDraftCopy.ts"
import { rewritePlanName } from "./authorPlanName.ts"
import { failAfterCleanup } from "./dispose.ts"
import { gitOk, shortOid } from "./git.ts"
import { resolveRevision, revParse } from "./gitRepository.ts"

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
 * from the proved tree, or the commit does not carry exactly the plan.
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
    // The commit reads the plan's files from the checkout again, so its result is checked
    // against the staged tree.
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
  } catch (error) {
    // Once committed, the plan is published history and must not be deleted from the checkout.
    if (created && !committed) {
      await failAfterCleanup(
        error,
        [
          // A failed commit leaves HEAD without the plan, so resetting the path restores its index entry.
          () => gitOk(root, ["reset", "-q", "--", rel]),
          () => rm(dest, { recursive: true, force: true }),
        ],
        `publication of ${publishAs}`,
      )
    }
    throw error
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
  const differs = `refused: the publication commit ${shortOid(oid)} does not carry exactly the validated plan at ${rel} (its files changed between staging and the commit)`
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

export { publishDraft }
