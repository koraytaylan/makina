/**
 * The comments intake posts on a tracker item. They tell the item's readers what happens to it and
 * never name the tool that posts them, one of its commands or one of its files: the people who
 * follow a ticket follow the work, and a person at the machine reads the commands in the
 * conversation's notices.
 */
import { countOf } from "./countText.ts"
import { excerpt } from "./excerpt.ts"
import { postedCode, postedRoleText } from "./intakeText.ts"
import { noneWorkedCause } from "./itemQuotation.ts"
import type { ReadCheck, TaskReading } from "./itemReadingTypes.ts"

/** When a blocked item is read again: once what its digest covers differs, or when it is asked for. */
const RETAKEN_ON_CHANGE =
  "It is read again once its title, its description or one of its sub-items changes, or once it is asked for again."

/** The comment on an item that was taken. */
const TAKEN_COMMENT =
  "This item is taken. It and its sub-items are being read, and what each needs before work starts is added to it as a comment. Progress is posted here."

/** Most files, commands or sub-items one line of a reading comment lists; the rest are counted. */
const MAX_LISTED = 30
/** Longest reading comment, in characters; the middle of a longer one is omitted. */
const MAX_READING_COMMENT_CHARACTERS = 12_000

/** An item key that is an issue number. */
const NUMBER_KEY = /^\d+$/u

/** A tracker item's key as a person writes a reference to it: `#12` for an issue number, else the key. */
function referenceTo(key: string): string {
  if (NUMBER_KEY.test(key)) {
    return `#${key}`
  }
  return key
}

/** `entries` joined with a comma, at most {@link MAX_LISTED} of them, and how many more there are. */
function listed(entries: readonly string[]): string {
  const shown = entries.slice(0, MAX_LISTED).join(", ")
  const more = entries.length - MAX_LISTED
  if (more > 0) {
    return `${shown}, and ${more} more`
  }
  return shown
}

/** The commands of `checks` as code, which a role named and no tracker takes for anything else. */
function commandsOf(root: string, checks: readonly ReadCheck[]): string {
  return listed(checks.map((check) => postedCode(root, check.command)))
}

/** One task's lines: only what the reader found, each part left out when it has nothing to say. */
function taskLines(root: string, task: TaskReading): string[] {
  const lines: string[] = []
  if (task.touches.length > 0) {
    lines.push(
      `- Files it changes: ${listed(task.touches.map((touch) => postedCode(root, touch)))}.`,
    )
  }
  if (task.checks.length > 0) {
    lines.push(`- Checks that prove it: ${commandsOf(root, task.checks)}.`)
  }
  if (task.dependsOn.length > 0) {
    lines.push(
      `- It waits for these sub-items to land first: ${listed(task.dependsOn.map(referenceTo))}.`,
    )
  }
  if (task.role === "architect") {
    lines.push("- It needs a shell from the start.")
  }
  if (task.notes.trim() !== "") {
    lines.push(`- Notes: ${postedRoleText(root, task.notes)}`)
  }
  return lines
}

/**
 * The comment on one sub-item that says what it needs before work starts, as read from it and from
 * the repository; undefined when the reader had nothing to add. Every file and command a reader
 * named is posted as code and its notes in the form a role's words are posted in.
 */
function partComment(root: string, task: TaskReading): string | undefined {
  const lines = taskLines(root, task)
  if (lines.length === 0) {
    return undefined
  }
  const lead =
    "What this sub-item needs before work starts, as read from it and from the repository:"
  return excerpt([lead, ...lines].join("\n"), MAX_READING_COMMENT_CHARACTERS)
}

/** What the readers found of an item as a whole, and what the host recorded. */
interface ItemFindings {
  /** The baseline check every task keeps passing, and the checks the finished work is judged by. */
  readonly baseline: ReadCheck
  readonly checks: readonly ReadCheck[]
  /** The reader's words on the item as a whole. */
  readonly notes: string
  /** The one task of an item without sub-items, whose lines the item's comment holds; absent otherwise. */
  readonly task?: TaskReading
  /** How many open sub-items are worked, each of which is one task. */
  readonly parts: number
  /** The keys of the open sub-items left out of the work; none when every one is worked. */
  readonly left?: readonly string[]
  /** The plan and the planning branch, names the host made. */
  readonly plan: string
  readonly branch: string
  /** `source.approve = "automatic"`: work starts at once. */
  readonly automatic: boolean
}

/** What happens after the reading, as the item's readers are told it. */
function nextSteps(automatic: boolean): string {
  if (automatic) {
    return "Work on it starts now."
  }
  return "Work on it starts once a person has approved it."
}

/** "is" for one, "are" for any other count. */
function isOrAre(count: number): string {
  if (count === 1) {
    return "is"
  }
  return "are"
}

/** What a comment on a sub-item's reason is called: "it" for one sub-item, "each" for several. */
function eachOrIt(count: number): string {
  if (count === 1) {
    return "it"
  }
  return "each"
}

/** How the item's comment says what the item is made of. */
function madeOf(findings: ItemFindings): string {
  if (findings.task !== undefined) {
    return "This item was read: it is one task."
  }
  const left = findings.left ?? []
  if (left.length === 0) {
    return `This item was read: it has ${countOf(findings.parts, "open sub-item")}, each of which is one task. What each needs before work starts was added to it as a comment.`
  }
  const open = findings.parts + left.length
  return `This item was read: it has ${countOf(open, "open sub-item")}. ${findings.parts} ${isOrAre(findings.parts)} worked, each as one task, and what each needs before work starts was added to it as a comment. ${left.length} ${isOrAre(left.length)} left out, with the reason as a comment on ${eachOrIt(left.length)}: ${listed(left.map(referenceTo))}.`
}

/**
 * The comment on an item that was read: what it is made of, the checks every task keeps passing and
 * the finished work is judged by, the reader's notes on the whole item, the plan and the branch it
 * is recorded on, and what happens next. `plan` and `branch` are names the host made and are shown
 * as they are; the commands and files are posted as code and the notes in a role's form.
 */
function readComment(root: string, findings: ItemFindings): string {
  const { baseline, checks, notes, task, plan, branch, automatic } = findings
  const sections = [madeOf(findings)]
  if (task !== undefined) {
    const lines = taskLines(root, task)
    if (lines.length > 0) {
      sections.push(
        [
          "What it needs before work starts, as read from it and from the repository:",
          ...lines,
        ].join("\n"),
      )
    }
  }
  const judged = [
    `Every task keeps this check passing, as it does on the base now: ${postedCode(root, baseline.command)}.`,
  ]
  if (checks.length > 0) {
    judged.push(`The finished work is judged by: ${commandsOf(root, checks)}.`)
  }
  if (notes.trim() !== "") {
    judged.push(`Notes on the whole item: ${postedRoleText(root, notes)}`)
  }
  sections.push(judged.join("\n"))
  sections.push(`It is recorded as plan ${plan} on branch ${branch}. ${nextSteps(automatic)}`)
  return excerpt(sections.join("\n\n"), MAX_READING_COMMENT_CHARACTERS)
}

/** The comment on an item whose plan is approved. */
function approvedComment(branch: string, plans: readonly string[]): string {
  if (plans.length === 1) {
    return `Work on this item starts now, as plan ${plans.join(", ")} on branch ${branch}. It is closed when the plan is complete.`
  }
  return `Work on this item starts now, as plans ${plans.join(", ")} on branch ${branch}. It is closed when every plan is complete.`
}

/**
 * The comment on an item that could not be started; `cause` is already in the form it is posted in:
 * the host's own form, or a role's when the cause may hold a reader's words.
 */
function blockedComment(cause: string): string {
  return `This item could not be started: ${cause}\n\n${RETAKEN_ON_CHANGE}`
}

function wasOrWere(count: number): string {
  if (count === 1) {
    return "was"
  }
  return "were"
}

function staysOrStay(count: number): string {
  if (count === 1) {
    return "stays"
  }
  return "stay"
}

/**
 * The comment on an item whose plans are complete, counting the sub-items closed with it and naming
 * the ones that were left out of its work, which stay open.
 */
function completionComment(
  plans: readonly string[],
  parts: readonly string[],
  left: readonly string[] = [],
): string {
  const sentences = [`Every plan of this item is complete: ${plans.join(", ")}.`]
  if (parts.length > 0) {
    sentences.push(
      `Its ${countOf(parts.length, "sub-item")} ${wasOrWere(parts.length)} closed with it.`,
    )
  }
  if (left.length > 0) {
    sentences.push(
      `${countOf(left.length, "sub-item")} ${wasOrWere(left.length)} left out and ${staysOrStay(left.length)} open: ${listed(left.map(referenceTo))}.`,
    )
  }
  return sentences.join(" ")
}

/** What a person may do with a sub-item the reading left out. */
const LEFT_OUT_STAYS_OPEN =
  "It stays open: close it if it is not wanted, or rewrite it so that it can be worked."

/**
 * Where a sub-item left out stands in its item: the `rest` of the item starts without it, `none`
 * of the item's several open sub-items can be worked, or it is the item's `only` open sub-item.
 */
type LeftOutStanding = "rest" | "none" | "only"

/** How the comment on a sub-item left out begins, by where it stands in the item `item` refers to. */
const LEFT_OUT_LEADS: Record<LeftOutStanding, (item: string) => string> = {
  rest: (item) => `This sub-item is left out of the work on ${item}, which starts without it`,
  none: (item) =>
    `This sub-item cannot be worked, and neither can any other open sub-item of ${item}, so no work on ${item} starts`,
  only: (item) =>
    `This sub-item cannot be worked, and it is the only open sub-item of ${item}, so no work on ${item} starts`,
}

/**
 * The comment on a sub-item the reading left out, with the reader's reason in the form a role's
 * words are posted in.
 */
function leftOutComment(
  root: string,
  itemKey: string,
  reason: string,
  standing: LeftOutStanding,
): string {
  const lead = LEFT_OUT_LEADS[standing](referenceTo(itemKey))
  return `${lead}: ${postedRoleText(root, reason)}\n\n${LEFT_OUT_STAYS_OPEN}`
}

/**
 * The host's cause of an item none of whose `count` open sub-items can be worked, each of which
 * holds its reader's reason as a comment.
 */
function noneWorkedBlock(count: number): string {
  return `${noneWorkedCause(count)}; the reason is a comment on ${eachOrIt(count)}`
}

export type { ItemFindings, LeftOutStanding }
export {
  approvedComment,
  blockedComment,
  completionComment,
  leftOutComment,
  MAX_LISTED,
  MAX_READING_COMMENT_CHARACTERS,
  noneWorkedBlock,
  partComment,
  RETAKEN_ON_CHANGE,
  readComment,
  TAKEN_COMMENT,
}
