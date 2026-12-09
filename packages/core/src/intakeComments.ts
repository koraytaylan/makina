/**
 * The comments intake posts on a tracker item. They tell the item's readers what happens to it and
 * never name the tool that posts them, one of its commands or one of its files: the people who
 * follow a ticket follow the work, and a person at the machine reads the commands in the
 * conversation's notices.
 */
import { countOf } from "./countText.ts"
import { excerpt } from "./excerpt.ts"
import { postedCode, postedRoleText } from "./intakeText.ts"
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
  /** How many open sub-items the item has, each of which is one task. */
  readonly parts: number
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

/** How the item's comment says what the item is made of. */
function madeOf(findings: ItemFindings): string {
  if (findings.task !== undefined) {
    return "This item was read: it is one task."
  }
  return `This item was read: it has ${countOf(findings.parts, "open sub-item")}, each of which is one task. What each needs before work starts was added to it as a comment.`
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

function wereClosed(count: number): string {
  if (count === 1) {
    return "was"
  }
  return "were"
}

/** The comment on an item whose plans are complete, counting the sub-items closed with it. */
function completionComment(plans: readonly string[], parts: readonly string[]): string {
  const completed = `Every plan of this item is complete: ${plans.join(", ")}.`
  if (parts.length === 0) {
    return completed
  }
  return `${completed} Its ${countOf(parts.length, "sub-item")} ${wereClosed(parts.length)} closed with it.`
}

export type { ItemFindings }
export {
  approvedComment,
  blockedComment,
  completionComment,
  MAX_LISTED,
  MAX_READING_COMMENT_CHARACTERS,
  partComment,
  RETAKEN_ON_CHANGE,
  readComment,
  TAKEN_COMMENT,
}
