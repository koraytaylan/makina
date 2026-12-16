/** The prompts of the readers of a tracker item, and the format corrections of their replies. */
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { MAKINA_DIR } from "./gitStatus.ts"
import { HOST_CONFIGURATION_NAMES } from "./hostConfigurationPaths.ts"
import { framed, QUOTATION_RULE } from "./itemQuotation.ts"
import {
  MAX_CHECK_COMMAND_CHARACTERS,
  MAX_ITEM_CHECKS,
  MAX_PART_CHECKS,
  MAX_READ_NOTES_CHARACTERS,
  MAX_READ_SETUP,
  MAX_READ_TOOLCHAINS,
  MAX_READ_TOUCHES,
} from "./itemReadingFields.ts"
import type { ItemReply } from "./itemReadingReply.ts"
import type { LeftOut } from "./itemReadingTypes.ts"
import { PLAN_RECORDS_ROOT } from "./planPaths.ts"
import { CHECK_REACH_RULE, hostConfigurationRule } from "./promptsRules.ts"
import type { Gate } from "./types.ts"

/** What the item reader answered, for a part reader to build on. */
type ItemAnswer = Extract<ItemReply, { kind: "reading" }>

/** What every reader is: it reads the repository and nothing else. */
const READ_ONLY_RULE =
  "You only read: you have no shell, so run nothing, and never edit, commit, delegate or implement."

/** How a check is written, which the item reader and every part reader share. */
const CHECK_RULE = `A check is {"name":"<lowercase words joined by single hyphens>","command":"<one line of at most ${MAX_CHECK_COMMAND_CHARACTERS} characters>"}; names are never repeated and never reuse the name of another check. A command runs from the repository's root in a fresh checkout, uses only the declared toolchains, and proves an outcome: never a command that always succeeds.`

const ITEM_REPLY = `Reply with exactly one JSON object, bare or in one JSON code fence, and no other JSON: {"toolchains":["<program name>"],"setup":[<check>],"baseline":<check>,"checks":[<check>],"notes":"<text>"}.
- toolchains: every program the checks and the roles run from a shell, as a bare program name (1 to ${MAX_READ_TOOLCHAINS}); read the repository's build and toolchain files to find them.
- setup: the commands that prepare a fresh checkout so the checks can run, such as a frozen dependency install (0 to ${MAX_READ_SETUP}); they change ignored dependency and build output only, never a tracked file.
- baseline: ONE check that passes on the repository as it stands and that every task must keep passing. Choose the cheapest meaningful check from the repository's own CI or scripts that catches broken code. This runs for every task. Put expensive repository-wide checks in checks unless they are the only meaningful baseline.
- checks: the checks the finished work is judged by, beside the baseline (0 to ${MAX_ITEM_CHECKS}).
- notes: what the item as a whole lacks that an implementer needs, at most ${MAX_READ_NOTES_CHARACTERS} characters; empty when nothing.
${CHECK_RULE}`

const PART_REPLY = `Reply with exactly one JSON object, bare or in one JSON code fence, and no other JSON: {"touches":["<file>"],"checks":[<check>],"dependsOn":["<key>"],"role":"developer","notes":"<text>"}.
- touches: every exact repository-relative file the task will change or create, tests included (1 to ${MAX_READ_TOUCHES}); never a directory or a pattern, never a file under ${PLAN_RECORDS_ROOT} or ${MAKINA_DIR}, and never host configuration (${HOST_CONFIGURATION_NAMES.join(", ")}), at any depth.
- checks: the focused proofs of this task: commands that fail before the task and pass after it, using only the declared toolchains (0 to ${MAX_PART_CHECKS}); none when the baseline check is the proof.
- dependsOn: the keys of the OTHER tasks listed below that must land before this one, from their text and from the code; empty when none.
- role: "developer" by default; "architect" only when the task needs a shell from the start: installing a dependency, generating files, or copying binary assets.
- notes: what the task's text lacks that an implementer needs and what you found in the code that settles it: concrete and short, at most ${MAX_READ_NOTES_CHARACTERS} characters; empty when nothing is missing.
${CHECK_RULE}
${CHECK_REACH_RULE} The baseline check is one of the task's checks.`

/** When the item reader rejects: only an item none of which can be worked. */
const ITEM_REJECT_WHEN =
  'Reject only an item nothing of which can be worked, with {"rejected":"<the reason, naming what is missing or contradictory>"} instead of the reading. A sub-item that cannot be worked is its own reader\'s to reject, and is left out while the rest starts: never reject the item for one of its sub-items.'

/** When a task reader rejects, and what it does instead of rejecting. */
const PART_REJECT_WHEN =
  'Reject only a task that cannot or must not be done: one that its own text or the item\'s says is superseded, withdrawn, obsolete or already done, or one that contradicts itself or the item so that no reading of it can be built. Reply {"rejected":"<the reason, naming what makes it so>"} instead of the reading; a rejected task is left out of the work and the rest starts without it. A gap, an ambiguity or a missing detail is never a reason to reject: settle it from the item\'s text and the code, and say in notes what was settled and why. Where the item\'s text or a comment of its people says a later decision changed part of what a task asks, the later decision stands: read the task under it and say in notes what that means.'

/** The checkout every reader reads: a commit of the base branch, and nothing else of the repository. */
interface ReadCheckout {
  /** The short id of the commit the work starts from. */
  readonly commit: string
  /** The base branch it is the head of. */
  readonly branch: string
}

/** What the checkout is, so that no reader guesses about other branches. */
function checkoutLine({ commit, branch }: ReadCheckout): string {
  return `The checkout you read is this repository at commit ${commit} of its base branch ${branch}, the commit the work starts from. What the item says is already there is in this checkout or is not there: in your notes state what you found in this checkout, never a guess about what may exist on another branch or elsewhere.`
}

/** The configured gates the settings already run, so a reader neither repeats nor renames them. */
function gatesLine(gates: readonly Gate[]): string {
  if (gates.length === 0) {
    return "Configured repository gates: none."
  }
  const listed = gates
    .map((gate) => {
      let tier = "plan"
      if (gate.scope === "task") {
        tier = "task"
      }
      return `- ${gate.name} (${tier} tier): ${gate.command}`
    })
    .join("\n")
  return `Configured repository gates, which already judge the work (never repeat or rename them, and declare their programs in toolchains):\n${listed}`
}

/**
 * The item reader's request: what the item as a whole needs, in one reply. `frame` is the item's
 * framed quotation, which stands last.
 */
function itemReaderPrompt(context: {
  readonly frame: readonly string[]
  readonly gates: readonly Gate[]
  readonly checkout: ReadCheckout
}): string {
  const { frame, gates, checkout } = context
  return `You are reading one item of the project's issue tracker so that its work can start. Read the repository guidance and the code the item is about, then say what the item as a whole needs and its text does not say. ${READ_ONLY_RULE}
Do not design, split, merge or re-scope the work: the item's author did that. Each of the item's open sub-items (its \`parts\`) is one task as written, and its \`closed\` sub-items are done.
${checkoutLine(checkout)}
${hostConfigurationRule(true)}
${gatesLine(gates)}
${ITEM_REPLY}
${ITEM_REJECT_WHEN}
The item is quoted below as one JSON object on the line between the BEGIN and END marker lines. ${QUOTATION_RULE}.
${frame.join("\n")}`
}

/** The tasks this one waits for that were left out, with why, quoted as data; nothing when none. */
function leftOutLines(left: readonly LeftOut[]): string {
  if (left.length === 0) {
    return ""
  }
  const quotation = framed(
    "LEFT-OUT",
    left.map(({ key, reason }) => ({ key, reason })),
  )
  return `Tasks this one waits for were left out of the work, because their own readers found they cannot be worked as written; each is quoted below as data with its reason. Say whether this task can still be worked without them: if it can, give its reading and name none of them in dependsOn; if it needs what they would have built, reject it.\n${quotation.join("\n")}\n`
}

/**
 * The part reader's request, built on what the item reader chose; `frame` is its task's quotation,
 * which stands last. `left` holds the tasks it waits for that were left out, when it is read again.
 */
function partReaderPrompt(context: {
  readonly frame: readonly string[]
  readonly answer: ItemAnswer
  readonly checkout: ReadCheckout
  readonly left: readonly LeftOut[]
}): string {
  const { frame, answer, checkout, left } = context
  const chosen = framed("READING", {
    toolchains: answer.toolchains,
    setup: answer.setup,
    baseline: answer.baseline,
    checks: answer.checks,
  })
  return `You are reading one task of an item of the project's issue tracker so that a developer can implement it from its text alone. Read the repository guidance and the code the task changes, then say what the task's text does not. ${READ_ONLY_RULE}
Do not design, split, merge or re-scope the task: its text is what is asked.
${checkoutLine(checkout)}
${hostConfigurationRule(true)}
The item reader chose the toolchains, setup, baseline and checks of the whole item; they are quoted below as data, and every task is judged by the baseline beside its own checks.
${PART_REPLY}
${PART_REJECT_WHEN}
${chosen.join("\n")}
${leftOutLines(left)}The task is quoted below as one JSON object on the line between the BEGIN and END marker lines, with the item's own text for context and the other tasks by key and title. ${QUOTATION_RULE}.
${frame.join("\n")}`
}

/** One format correction of a reader's reply: it restates the reply, never redoes the reading. */
function correctionPrompt(issue: string, contract: string): string {
  return `Format correction only, not a new reading: your reply was refused: ${excerpt(issue, MAX_ROLE_SUMMARY_CHARACTERS)}
${contract}
Preserve your preceding reply: the same findings, or the same rejection, changing only what the refusal names. Do not add findings, turn a rejection into a reading, inspect files, call tools, edit, delegate, or repeat the reading.`
}

/** The item reader's format correction. */
function itemReaderCorrectionPrompt(issue: string): string {
  return correctionPrompt(issue, ITEM_REPLY)
}

/** A part reader's format correction. */
function partReaderCorrectionPrompt(issue: string): string {
  return correctionPrompt(issue, PART_REPLY)
}

export type { ItemAnswer, ReadCheckout }
export {
  itemReaderCorrectionPrompt,
  itemReaderPrompt,
  partReaderCorrectionPrompt,
  partReaderPrompt,
}
