/** The task review's convergence: findings reported per defect class and a later round bounded by its ledger. */
import type { TaskCheckpoint } from "./checkpointTypes.ts"
import { countOf } from "./countText.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { higherSeverity } from "./findingSeverity.ts"
import { atChangedCode, type ChangedLines, scopeCoversFinding } from "./reviewChangedLines.ts"
import type { TaskReviewScope } from "./taskReviewScopes.ts"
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

/** What separates the ids of a finding that restates several open entries: commas and spaces. */
const RESTATED_ID_SEPARATOR = /[\s,]+/u

/** The open entries a finding restates, in the order it names them; an id that names none is dropped. */
function restatedEntries(finding: Finding, ids: ReadonlySet<string>): string[] {
  return (finding.restates ?? "").split(RESTATED_ID_SEPARATOR).filter((id) => ids.has(id))
}

/** Folds a further report of a class into the entry that already holds it, keeping every site named and the higher severity. */
function foldRestatement(entry: Finding, finding: Finding): Finding {
  const notes = [entry.note, finding.note].filter((note) => note !== undefined)
  return {
    ...entry,
    severity: higherSeverity(entry.severity, finding.severity),
    ...(notes.length > 0 && { note: notes.join("\n") }),
  }
}

/**
 * The ledger after a verdict. A finding that names the open entry it restates, by `restates`,
 * replaces that entry in place, so a class reworded or re-sited is one entry rather than a copy.
 * A finding that restates several entries replaces the first and closes the others into it, and
 * a further finding restating an entry already replaced this round is folded into that entry,
 * so several reviewers of one round restating one class leave one entry.
 * An entry is retired only by its id in `resolved`, so a class the reviewer did not judge resolved
 * stays open and is judged again, unless a finding restates it. Every other finding is a class
 * matched by title or appended as a new one. Stored findings drop `restates`, because an id names
 * an entry only in the round that reported it.
 */
function advanceLedger(
  ledger: readonly Finding[],
  verdict: { resolved?: readonly string[]; findings: readonly Finding[] },
): Finding[] {
  const ids = new Set(ledger.map((_entry, index) => ledgerEntryId(index)))
  const restated = new Map<string, Finding>()
  const merged = new Set<string>()
  const fresh: Finding[] = []
  for (const finding of verdict.findings) {
    const { restates: _restates, ...entry } = finding
    const [first, ...others] = restatedEntries(finding, ids)
    if (first === undefined) {
      fresh.push(entry)
    } else {
      const held = restated.get(first)
      restated.set(first, (held && foldRestatement(held, entry)) ?? entry)
      for (const other of others) {
        merged.add(other)
      }
    }
  }
  const retired = new Set(verdict.resolved ?? [])
  const open: Finding[] = []
  ledger.forEach((entry, index) => {
    const id = ledgerEntryId(index)
    const replacement = restated.get(id)
    if (replacement !== undefined) {
      open.push(replacement)
    } else if (!(retired.has(id) || merged.has(id))) {
      open.push(entry)
    }
  })
  for (const finding of fresh) {
    const index = open.findIndex((entry) => entry.title === finding.title)
    if (index >= 0) {
      open[index] = finding
    } else {
      open.push(finding)
    }
  }
  return open
}

/** The defect classes a task's earlier rejected rounds left open, with the snapshot the last of them rejected. */
interface OpenLedger {
  entries: Finding[]
  rejectedHead?: string
  /** Whether the approved contract revision moved after the findings were raised, by an amendment or a repair. */
  contractChanged?: true
  /** The ruling of the plan amendment architect that left the record unchanged in a dispute over these findings. */
  dispute?: string
}

/**
 * What one packet is shown of the task's own changes since the rejected snapshot. They are measured against the
 * current review base, so merged-in integration work is not the task's delta.
 */
type LedgerChanges =
  /** The changes are unknown, so the packet judges the whole diff. */
  | { kind: "unmeasured" }
  /** The packet's own diff under review is the changes, so the ledger does not repeat them. */
  | { kind: "above" }
  /** The hunks the packet's scope holds; the other scopes' reviewers hold the rest. */
  | { kind: "scope"; diff: string }

/**
 * The open ledger of a task, or undefined for a first round. `contractChanged` says the approved
 * contract revision is no longer the one the findings were raised under.
 */
function openLedger(context: TaskRunContext, contractChanged: boolean): OpenLedger | undefined {
  const { reviewDispute, reviewLedger, reviewRejectedHead } = context.tstate
  if (!reviewLedger?.length) {
    return undefined
  }
  return {
    entries: reviewLedger,
    ...(reviewRejectedHead !== undefined && { rejectedHead: reviewRejectedHead }),
    ...(contractChanged && { contractChanged: true }),
    ...(reviewDispute !== undefined && { dispute: reviewDispute }),
  }
}

/**
 * What a ledger says when its findings are disputed: the implementing architect stood by the work
 * and a plan amendment architect left the record unchanged. Its ruling is a reading to check
 * against the record, never a verdict, so the reviewer still judges each finding itself.
 */
function disputeNote(ruling: string): string {
  return `

These findings are disputed. The implementing architect stood by the rejected work, and a plan amendment architect, asked to change the approved record, left it unchanged and reported:
${ruling}
That report is a reading to check, not a verdict. Read the approved plan record as it stands in this checkout and judge each finding against it yourself: retire by its id in "resolved" a finding that demands what the record does not require or that the record's own lines authorize, and keep a finding the record does require.`
}

/**
 * What a ledger says when the contract moved under it: a finding raised under the earlier revision
 * is judged against the record as it stands, so a reading an amendment superseded is retired rather
 * than demanded again.
 */
const CONTRACT_CHANGED_NOTE = `

The approved plan record's revision moved after these findings were raised, and the plan's amendment authorizations list every amendment made to it. Judge each finding against the record as it stands now: a finding that demands what the record no longer requires, or whose reading an amendment names as superseded, is retired by its id in "resolved" and is not raised again.`

/**
 * The ledger section of one later-round packet: the open classes and the task's changes since the rejected
 * snapshot, so the round judges what it was told to fix and the delta instead of sampling the whole diff afresh.
 */
function reviewLedgerSection(ledger: OpenLedger, changes: LedgerChanges): string {
  const { rejectedHead } = ledger
  const entries = ledger.entries
    .map((finding, index) => {
      const site = (finding.file && ` (${finding.file})`) || ""
      const note = (finding.note && `\n  ${finding.note}`) || ""
      return `- ${ledgerEntryId(index)}: [${finding.severity ?? DEFAULT_FINDING_SEVERITY}] ${finding.title}${site}${note}`
    })
    .join("\n")
  return `# Review ledger
Earlier rounds of this task rejected snapshot ${rejectedHead ?? "(a snapshot this run no longer holds)"} with these findings, each a defect class. Judge every one of them, at every site of its class:
${entries}${(ledger.contractChanged && CONTRACT_CHANGED_NOTE) || ""}${(ledger.dispute !== undefined && disputeNote(ledger.dispute)) || ""}

# Changes since the rejected snapshot
${ledgerChanges(rejectedHead, changes)}

Judge first whether every ledger finding is resolved at every site of its class; an unresolved one stays a finding. Then raise a new defect class only for lines these changes touch, or where they break something the diff relied on; the rest of the diff was already reviewed against the same contract.

A ledger entry you judged resolved at every site of its class is retired: name its id in the verdict's "resolved" array, for example {"verdict": "REJECT", "findings": [], "resolved": ["L1"]}. An entry you neither retire nor raise again stays open and is judged again in the next round.

A still-open class you report again, under a new title or at other sites, names the entry it restates in that finding's "restates" field, for example {"title": "...", "file": "path:line", "restates": "L1"}. The host replaces that entry with your finding, so one class stays one entry; a class reported without "restates" is a new entry, even when it is the same defect. When several entries are one class, name them all, for example "restates": "L1, L3": your finding replaces the first and the others close into it.`
}

/** What a packet's ledger says of the task's changes since the rejected snapshot. */
function ledgerChanges(rejectedHead: string | undefined, changes: LedgerChanges): string {
  if (changes.kind === "above") {
    return "They are the diff under review above."
  }
  if (changes.kind === "scope" && changes.diff === "") {
    return "None of them touches your scope; each hunk is judged by the reviewer of the scope that holds it."
  }
  if (changes.kind === "scope") {
    return `Only the hunks your scope holds are shown; each other hunk is judged by the reviewer of the scope that holds it.\n\`\`\`diff\n${changes.diff}\n\`\`\``
  }
  if (rejectedHead === undefined) {
    return "```diff\n(the rejected snapshot is unknown; judge the whole diff)\n```"
  }
  return `\`\`\`diff\n(the changes since ${rejectedHead} could not be measured; judge the whole diff)\n\`\`\``
}

/**
 * The findings a later round may reject the task with, and those it may not. An open ledger class
 * (restated by its id or matched by its title) is always judged. Any other finding must cite code the
 * task changed since the rejected snapshot; a finding about untouched code was not a result of the
 * fix and is not judged again, so a round cannot reject on a fresh sample of code already reviewed.
 */
function settleLaterFindings(
  findings: readonly Finding[],
  ledger: readonly Finding[],
  changed: ChangedLines | undefined,
): { kept: Finding[]; dropped: Finding[] } {
  if (changed === undefined) {
    return { kept: [...findings], dropped: [] }
  }
  const ids = new Set(ledger.map((_entry, index) => ledgerEntryId(index)))
  const kept: Finding[] = []
  const dropped: Finding[] = []
  for (const finding of findings) {
    const restatesOpen = restatedEntries(finding, ids).length > 0
    const sameTitle = ledger.some((entry) => entry.title === finding.title)
    if (restatesOpen || sameTitle || atChangedCode(finding, changed)) {
      kept.push(finding)
    } else {
      dropped.push(finding)
    }
  }
  return { kept, dropped }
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

/**
 * The defect classes the task's review has not closed, named first in the failure so the one-line
 * cause the repair reads names them rather than the checklist's preamble.
 */
function openClasses(tstate: Pick<TaskCheckpoint, "reviewLedger">): string {
  const titles = (tstate.reviewLedger ?? []).map((finding) => finding.title)
  if (titles.length === 0) {
    return "no defect class is recorded"
  }
  return `${countOf(titles.length, "defect class")} still open: ${titles.join("; ")}`
}

function uncoveredOpenFindings(
  openBefore: readonly Finding[],
  narrowedScopes: readonly TaskReviewScope[],
  resolved?: readonly string[],
): { remaining: Finding[]; uncovered: Finding[] } {
  const remaining = advanceLedger(openBefore, { resolved, findings: [] })
  const uncovered = remaining.filter((entry) => !scopeCoversFinding(narrowedScopes, entry))
  return { remaining, uncovered }
}

export type { LedgerChanges, OpenLedger }
export {
  advanceLedger,
  CONTRACT_CHANGED_NOTE,
  DEFECT_CLASS_RULE,
  openClasses,
  openLedger,
  rejectionChecklist,
  reviewLedgerSection,
  settleLaterFindings,
  uncoveredOpenFindings,
}
