/** Recognises a planning batch's approval commit on the base branch, including a landing whose record write was lost. */
import { gitOk } from "./git.ts"
import { BRANCH_REF_PREFIX, resolveRevision } from "./gitRepository.ts"
import { diffNameOnly } from "./gitStatus.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { confinedToBatchPlans } from "./planningValidation.ts"
import { planRecordDir } from "./planPaths.ts"

/** Subject of the host's approval commit, which also identifies an unrecorded landing. */
function approvalSubject(record: PlanningRecord): string {
  return `docs(plans): approve ${record.branch}`
}

/**
 * Find this batch's approval commit already on the base branch's first-parent history
 * after `baseOid`, for a landing whose record write was lost. Only the host's exact
 * subject, a parent without any of the batch's plans, a diff confined to those plans,
 * and plan trees identical to the reviewed commit identify it; content that reached
 * the base by any other route is not accepted as this approval.
 */
async function unrecordedLanding(
  root: string,
  record: PlanningRecord,
  readyOid: string,
): Promise<string | undefined> {
  // A failed history read throws with Git's diagnostics; it never reads as "not landed".
  const history = await gitOk(root, [
    "log",
    "--first-parent",
    "--format=%H %P%x00%s",
    `${BRANCH_REF_PREFIX}${record.baseBranch}`,
    `^${record.baseOid}`,
  ])
  const subject = approvalSubject(record)
  const candidates = history
    .split("\n")
    .map((line) => line.split("\0"))
    .filter(([, title]) => title === subject)
    .map(([ids]) => {
      const [oid, parent = ""] = ids.split(" ")
      return { oid, parent }
    })
    .filter((candidate) => candidate.parent !== "")
  const verdicts = await Promise.all(
    candidates.map((candidate) => isRecordedLanding(root, record, readyOid, candidate)),
  )
  return candidates.find((_, index) => verdicts[index])?.oid
}

async function isRecordedLanding(
  root: string,
  record: PlanningRecord,
  readyOid: string,
  { oid, parent }: { oid: string; parent: string },
): Promise<boolean> {
  const paths = await diffNameOnly(root, [parent, oid])
  if (paths.length === 0 || !confinedToBatchPlans(record, paths)) {
    return false
  }
  const trees = await Promise.all(
    record.plans.map(async (plan) => {
      const path = planRecordDir(plan.slug)
      const [landed, reviewed, previous] = await Promise.all(
        [oid, readyOid, parent].map((commit) => resolveRevision(root, `${commit}:${path}`)),
      )
      return landed !== undefined && landed === reviewed && previous === undefined
    }),
  )
  return trees.every(Boolean)
}

export { approvalSubject, isRecordedLanding, unrecordedLanding }
