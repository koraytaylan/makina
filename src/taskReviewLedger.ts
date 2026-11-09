/** The task review's convergence: findings reported per defect class and a later round bounded by its ledger. */
import { errorMessage } from "./errorMessage.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { changesSinceRejection } from "./reviewDiff.ts"
import { DEFAULT_FINDING_SEVERITY, type Finding } from "./types.ts"

/**
 * How a task reviewer reports: one finding per defect class, every site of the class listed, so the
 * fixer can close the class and a later round has nothing of it left to find.
 */
const DEFECT_CLASS_RULE = `# How to report findings
Report one finding per defect class: its title names the rule or requirement broken, and its note lists every site of that class in the diff under review, found by checking the whole diff for it, not a sample. A class with sites left unlisted comes back in the next round as a new finding, so list them all now.`

/**
 * The id a ledger entry carries in the review packet, so a verdict can retire it: `L1`, `L2`, … in
 * ledger order. The ids are the packet's own numbering and are rebuilt every round.
 */
function ledgerEntryId(index: number): string {
  return `L${index + 1}`
}

/**
 * The ledger entries that stay open after a verdict: every entry the verdict neither retired nor
 * raised again. An entry is retired only by its id in the verdict's `resolved` array, so a class
 * the reviewer did not judge resolved stays open and is judged again.
 */
function openLedger(ledger: readonly Finding[], resolved: readonly string[]): Finding[] {
  const retired = new Set(resolved)
  return ledger.filter((_entry, index) => !retired.has(ledgerEntryId(index)))
}

/**
 * The next ledger: the entries still open, a class raised again replacing its earlier entry, and
 * the round's new findings after them.
 */
function nextLedger(open: readonly Finding[], findings: readonly Finding[]): Finding[] {
  const ledger = [...open]
  for (const finding of findings) {
    const index = ledger.findIndex((entry) => entry.title === finding.title)
    if (index >= 0) {
      ledger[index] = finding
    } else {
      ledger.push(finding)
    }
  }
  return ledger
}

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
  if (!reviewLedger?.length) {
    return undefined
  }
  const entries = reviewLedger
    .map((finding, index) => {
      const site = (finding.file && ` (${finding.file})`) || ""
      const note = (finding.note && `\n  ${finding.note}`) || ""
      return `- ${ledgerEntryId(index)}: [${finding.severity ?? DEFAULT_FINDING_SEVERITY}] ${finding.title}${site}${note}`
    })
    .join("\n")
  const changes = await ledgerChanges(context, review, reviewRejectedHead)
  return `# Review ledger
Earlier rounds of this task rejected snapshot ${reviewRejectedHead ?? "(a snapshot this run no longer holds)"} with these findings, each a defect class. Judge every one of them, at every site of its class:
${entries}

# Changes since the rejected snapshot
${changes}

Judge first whether every ledger finding is resolved at every site of its class; an unresolved one stays a finding. Then raise a new defect class only for lines these changes touch, or where they break something the diff relied on; the rest of the diff was already reviewed against the same contract.

A ledger entry you judged resolved at every site of its class is retired: name its id in the verdict's "resolved" array, for example {"verdict": "REJECT", "findings": [], "resolved": ["L1"]}. An entry you neither retire nor raise again stays open and is judged again in the next round.`
}

/** The task's own changes since the rejected snapshot, or the whole diff when they cannot be measured. */
async function ledgerChanges(
  context: TaskRunContext,
  review: { head: string; base: string },
  rejectedHead: string | undefined,
): Promise<string> {
  if (rejectedHead === undefined) {
    return "```diff\n(the rejected snapshot is unknown; judge the whole diff)\n```"
  }
  let changes: string
  try {
    changes =
      (await changesSinceRejection(context.worktree, {
        base: review.base,
        rejectedHead,
        head: review.head,
        planPath: context.deps.plan.relPath,
      })) ??
      `(the changes since ${rejectedHead} conflict with the work merged in since; judge the whole diff)`
  } catch (error) {
    changes = `(the changes since ${rejectedHead} could not be computed: ${errorMessage(error)}; judge the whole diff)`
  }
  return `\`\`\`diff\n${changes}\n\`\`\``
}

/** The still-open defect classes as the fixer's checklist: each one a class to close at every site. */
function rejectionChecklist(open: readonly Finding[]): string {
  return [
    "Each finding is a defect class still open on this task, from this round or an earlier one: fix every site of each defect class in your touches, searching all of your work for it, not only the sites listed, because the next review checks the whole class. Close every site with the smallest change that makes the claim true, and keep the wording of a sentence the finding does not name: a rewrite of a sentence the review already accepted loses the detail it accepted, and the next review finds that detail missing.",
    "Files to commit (fix these findings):",
    ...open.map((finding) => {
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
    ...open.map((finding) => {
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

export { DEFECT_CLASS_RULE, nextLedger, openLedger, rejectionChecklist, reviewLedgerSection }
