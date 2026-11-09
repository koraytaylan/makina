/** The task review's convergence: findings reported per defect class and a later round bounded by its ledger. */
import { errorMessage } from "./errorMessage.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { changesSinceRejection } from "./reviewDiff.ts"
import { DEFAULT_FINDING_SEVERITY, type Verdict } from "./types.ts"

/**
 * How a task reviewer reports: one finding per defect class, every site of the class listed, so the
 * fixer can close the class and a later round has nothing of it left to find.
 */
const DEFECT_CLASS_RULE = `# How to report findings
Report one finding per defect class: its title names the rule or requirement broken, and its note lists every site of that class in the diff under review, found by checking the whole diff for it, not a sample. A class with sites left unlisted comes back in the next round as a new finding, so list them all now.`

/**
 * The ledger of a task's earlier rejected rounds and the task's own changes since the last rejected
 * snapshot, measured against the current review `base` so merged-in integration work is not the
 * task's delta, so a later round judges what it was told to fix and the delta instead of sampling
 * the whole diff afresh; undefined for a first round.
 */
async function reviewLedgerSection(
  context: TaskRunContext,
  review: { head: string; base: string },
): Promise<string | undefined> {
  const { reviewLedger, reviewRejectedHead } = context.tstate
  if (!reviewLedger?.length || reviewRejectedHead === undefined) {
    return undefined
  }
  const entries = reviewLedger
    .map((finding) => {
      const site = (finding.file && ` (${finding.file})`) || ""
      const note = (finding.note && `\n  ${finding.note}`) || ""
      return `- [${finding.severity ?? DEFAULT_FINDING_SEVERITY}] ${finding.title}${site}${note}`
    })
    .join("\n")
  let changes: string
  try {
    changes =
      (await changesSinceRejection(context.worktree, {
        base: review.base,
        rejectedHead: reviewRejectedHead,
        head: review.head,
        planPath: context.deps.plan.relPath,
      })) ??
      `(the changes since ${reviewRejectedHead} conflict with the work merged in since; judge the whole diff)`
  } catch (error) {
    changes = `(the changes since ${reviewRejectedHead} could not be computed: ${errorMessage(error)}; judge the whole diff)`
  }
  return `# Review ledger
Earlier rounds of this task rejected snapshot ${reviewRejectedHead} with these findings, each a defect class:
${entries}

# Changes since the rejected snapshot
\`\`\`diff
${changes}
\`\`\`

Judge first whether every ledger finding is resolved at every site of its class; an unresolved one stays a finding. Then raise a new defect class only for lines these changes touch, or where they break something the diff relied on; the rest of the diff was already reviewed against the same contract.`
}

/** The rejected verdict as the fixer's checklist: each finding a defect class to close at every site. */
function rejectionChecklist(verdict: Verdict): string {
  const { findings } = verdict
  return [
    "Each finding is a defect class: fix every site of each defect class in your touches, searching all of your work for it, not only the sites listed, because the next review checks the whole class.",
    "Files to commit (fix these findings):",
    ...findings.map((finding) => {
      let choice6: string
      if (finding.fix) {
        choice6 = ` — ${finding.fix}`
      } else {
        choice6 = ""
      }
      return `- ${finding.file ?? "(file n/a)"}: ${finding.title}${choice6}`
    }),
    "Files to undo (collateral edits, if any): none known",
    "",
    "Reviewer notes:",
    ...findings.map((finding) => {
      let choice7: string
      if (finding.note) {
        choice7 = `\n  ${finding.note}`
      } else {
        choice7 = ""
      }
      return `- [${finding.severity ?? DEFAULT_FINDING_SEVERITY}] ${finding.title}${choice7}`
    }),
  ].join("\n")
}

export { DEFECT_CLASS_RULE, rejectionChecklist, reviewLedgerSection }
