/**
 * The text intake writes: the framed quotation of untrusted text, the form of every posted text
 * and the notices. The comments it posts on an item are worded in `intakeComments.ts`.
 */
import { APPROVE_COMMAND_NAME } from "./commandText.ts"
import { excerpt, printableExcerpt, printableText } from "./excerpt.ts"
import {
  type IntakeRecord,
  type IntakeRetry,
  MAX_INTAKE_CAUSE_CHARACTERS,
} from "./intakeRecordShape.ts"
import type { LeftOut } from "./itemReadingTypes.ts"
import { redactUrlCredentials } from "./remoteRepository.ts"
import { sha256Hex } from "./sha256.ts"
import type { WorkItem, WorkItemBody, WorkSource } from "./workSource.ts"

/** Longest excerpt of an item's body a reading quotes. */
const MAX_OBJECTIVE_BODY_CHARACTERS = 8000
/**
 * Longest excerpt of one sub-item's body a reading quotes: as much as a source reads of one
 * description, since a sub-item holds a specification and the whole quotation has its own bound.
 */
const MAX_OBJECTIVE_PART_BODY_CHARACTERS = 20_000
/** Longest item or sub-item title a reading quotes. */
const MAX_OBJECTIVE_TITLE_CHARACTERS = 300
/** Most sub-items one item is quoted with: GitHub's own bound on the sub-issues of an issue. */
const MAX_OBJECTIVE_PARTS = 100
/**
 * Largest quotation of one item, with its sub-items, a reading role is given, in UTF-8 bytes as its
 * turn carries it: a quarter of what one role turn may hold on either host.
 */
const MAX_ITEM_QUOTATION_BYTES = 262_144
/** Longest reason a notice quotes for a sub-item left out of an item's work. */
const MAX_NOTICE_REASON_CHARACTERS = 200
/** Most sub-items left out that one notice names; the rest are counted. */
const MAX_NOTICE_LEFT_OUT = 10
/** Longest item title a notice in the conversation quotes. */
const MAX_NOTICE_TITLE_CHARACTERS = 80
/** Hex digits of the item's digest that make its quotation's marker lines its own. */
const MARKER_DIGEST_CHARACTERS = 16
/** A backtick, written as a JSON escape so the quotation can open no code span or fence. */
const BACKTICK = /`/gu
const ESCAPED_BACKTICK = "\\u0060"
/** An absolute path of two or more parts that is not inside a URL or a relative path. */
const ABSOLUTE_PATH = /(?<![\w.~:/-])\/[^\s/'"`]+\/[^\s'"`]*/gu
/** What a local path outside the repository is posted as. */
const LOCAL_PATH = "<local path>"
const TRACKER_STATE_UNCHANGED = "The tracker state was left unchanged"

/** Keep uncut bodies in the original format. A digest object cannot collide with literal text. */
function digestBody({ body, bodyDigest }: WorkItemBody): string | { sha256: string } {
  if (bodyDigest === undefined) {
    return body
  }
  return { sha256: bodyDigest }
}

/** The whole title and description, sub-items and refusal determine retries. Comments never do. */
function itemDigest(item: WorkItemBody & Pick<WorkItem, "title" | "parts" | "refusal">): string {
  const parts = (item.parts ?? []).map((part) => [
    part.key,
    part.title,
    digestBody(part),
    part.open,
  ])
  const body = digestBody(item)
  if (parts.length === 0 && item.refusal === undefined) {
    return sha256Hex(JSON.stringify([item.title, body]))
  }
  return sha256Hex(JSON.stringify([item.title, body, parts, item.refusal ?? null]))
}

/**
 * `value` quoted as data for a role: one JSON line, its backticks escaped, between a BEGIN and an
 * END marker line that carry `label` and the start of `digest`. `digest` must be a digest of the
 * quoted text, which that text cannot contain, so no text can spell the closing marker.
 */
function quotedDataLines(label: string, digest: string, value: unknown): string[] {
  const quoted = JSON.stringify(value).replace(BACKTICK, () => ESCAPED_BACKTICK)
  const marker = `${label} ${digest.slice(0, MARKER_DIGEST_CHARACTERS)}`
  return [`BEGIN ${marker}`, quoted, `END ${marker}`]
}

/**
 * `text` as it may be posted on a tracker: no URL credential, the repository's own paths relative to
 * it, every other local path replaced, and bounded. A token never reaches intake's text at all.
 */
function postableText(root: string, text: string): string {
  const relative = text.split(`${root}/`).join("").split(root).join(".")
  const redacted = redactUrlCredentials(relative).replace(ABSOLUTE_PATH, () => LOCAL_PATH)
  return excerpt(redacted, MAX_INTAKE_CAUSE_CHARACTERS)
}

/** The start of a name a tracker would notify: `@name` on GitHub and GitLab, `@<id>` on Azure DevOps, `[~name]` on Jira. */
const MENTION_START = /@(?=\S)|\[(?=~)/gu
/**
 * The start of an issue or a request a forge would link, and close at the merge when a closing
 * keyword stands before it in a request's description: `#12` and `owner/name#12` on GitHub, GitLab
 * and Azure DevOps, `!12` on GitLab, and `GH-12` on GitHub where it stands alone. A `gh-12` inside a
 * longer name (`0003-gh-12-fix`, `plans/gh-12`, `gh-12.md`) is part of a plan, a branch or a file,
 * which a failure's cause names beside a role's words and a person copies: nothing is put in it.
 */
const REFERENCE_START = /[#!](?=\d)|(?<![\w/-])GH-(?=\d+(?![\w-]|\.\w))/giu
/**
 * A closing keyword of GitHub or GitLab right before a link or an issue key of another tracker,
 * which either closes at the merge as it closes a numbered reference. The link itself stays whole.
 */
const CLOSING_BEFORE_LINK =
  /\b(?:clos(?:e[sd]?|ing)|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing)|implement(?:s|ed|ing)?)(?=:?\s+(?:issues?\s+)?(?:https?:\/\/|[A-Z][A-Z0-9_]+-\d))/giu
/** A character no tracker shows and none reads as part of a name, a reference or a keyword. */
const ZERO_WIDTH_SPACE = "\u200B"

/** `text` with a zero-width space after each match of `pattern`, which leaves it reading the same. */
function brokenAfter(text: string, pattern: RegExp): string {
  return text.replace(pattern, (start) => `${start}${ZERO_WIDTH_SPACE}`)
}

/**
 * A role's own words as the host may post them: `postableText`, and nothing in them reaches a
 * person or another item. A zero-width space after each `@`, inside each `[~` and before the number
 * of each `#12`, `!12` and `GH-12` leaves the text reading the same, while the tracker no longer
 * takes what follows for a person, a group or everyone, nor for an issue or a request to link. The
 * host's own text, which may name an issue on purpose, is posted through `postableText` instead,
 * and so is every name the host made wherever it can be told from the role's words. Where it
 * cannot, in a failure's cause, a plan, a branch or a file that holds `gh-12` stays whole.
 */
function postedRoleText(root: string, text: string): string {
  return brokenAfter(brokenAfter(postableText(root, text), REFERENCE_START), MENTION_START)
}

/**
 * `text` as the log and the conversation are told it, and no tracker: bounded and without a URL
 * credential, every path in it kept. A refused request is named by its path, which
 * {@link postableText} takes for a local one and replaces, so only a posted text passes that.
 */
function toldText(text: string): string {
  return excerpt(redactUrlCredentials(text), MAX_INTAKE_CAUSE_CHARACTERS)
}

/**
 * A plan's or a task's title as the request of its own plan holds it, in the request's title and
 * description and nowhere else: bounded, without a URL credential, and with nothing in it that a
 * forge acts on. No name in it notifies anyone, as in {@link postedRoleText}; no `#12`, `!12` or
 * `GH-12` in it links an issue or a request, so no closing keyword before one closes it at the
 * merge; and a closing keyword no longer stands right before a link or another tracker's issue key.
 * The paths a title names are kept, which is right for the request alone: the request publishes the
 * branch the title is committed on, so replacing a path there would hide nothing and would spoil
 * the routes and files a title names. A text posted anywhere else, a tracker item's comment among
 * them, may be read where that branch is never published, and takes {@link postedRoleText}.
 */
function postedTitle(text: string): string {
  const unclosing = brokenAfter(toldText(text), CLOSING_BEFORE_LINK)
  return brokenAfter(brokenAfter(unclosing, REFERENCE_START), MENTION_START)
}

/** A run of backticks in a text. */
const BACKTICK_RUN = /`+/gu

/**
 * `text` as one code span of a posted text, in which no tracker or forge takes anything for a
 * name, a reference or a link: `postableText`, on one line, between delimiters one backtick longer
 * than the longest run of backticks in it, so nothing in the text can close the span. A line break
 * in the text is posted as a space, as a code span shows one. A space on each side keeps a backtick
 * at either end of the text apart from the delimiter; a forge shows neither space.
 */
function postedCode(root: string, text: string): string {
  const line = printableText(postableText(root, text)).trim()
  const runs = Array.from(line.matchAll(BACKTICK_RUN), (run) => run[0].length)
  const delimiter = "`".repeat(Math.max(0, ...runs) + 1)
  if (line === "" || line.startsWith("`") || line.endsWith("`")) {
    return `${delimiter} ${line} ${delimiter}`
  }
  return `${delimiter}${line}${delimiter}`
}

/**
 * How a text that a model may read names the item: its source and key, without its title, which
 * is text its tracker's users wrote.
 */
function itemKeyName(sourceName: WorkSource["name"], item: Pick<WorkItem, "key">): string {
  return `${sourceName} item ${item.key}`
}

/** How a notice names the item: its source, key and a bounded, printable title. */
function itemName(sourceName: WorkSource["name"], item: Pick<WorkItem, "key" | "title">): string {
  return `${itemKeyName(sourceName, item)} "${printableExcerpt(item.title, MAX_NOTICE_TITLE_CHARACTERS)}"`
}

/**
 * The sentence of a notice that names the sub-items left out of an item's work, each by key with its
 * reason bounded and on one line; empty when none was left out.
 */
function leftOutNotice(left: readonly LeftOut[]): string {
  if (left.length === 0) {
    return ""
  }
  const named = left
    .slice(0, MAX_NOTICE_LEFT_OUT)
    .map(({ key, reason }) => `${key} (${printableExcerpt(reason, MAX_NOTICE_REASON_CHARACTERS)})`)
  const more = left.length - MAX_NOTICE_LEFT_OUT
  if (more > 0) {
    named.push(`and ${more} more`)
  }
  return ` Left out of the work, each with its reason as a comment on it: ${named.join(", ")}.`
}

/**
 * The notice of an item that was read into `branch` and has not started: it awaits a person's
 * approval, or, with `cause`, starting it was refused and it starts once that is resolved.
 */
function awaitingNotice(name: string, branch: string, cause?: string): string {
  const approve = `/${APPROVE_COMMAND_NAME} ${branch}`
  if (cause === undefined) {
    return `Intake: ${name} was read into ${branch} and awaits approval. Approve it with ${approve}.`
  }
  return `Intake: ${name} was read into ${branch}. Starting it was refused: ${cause}. It starts once that is resolved and the item is asked for again or the watch runs; it can also be approved with ${approve}.`
}

/** The tracker may echo untrusted text in its refusal. Only people see it. */
function closeFailureText(retry: IntakeRetry, reader: "person" | "model" = "person"): string {
  if (reader === "model") {
    return "closing failed"
  }
  return `closing failed: ${printableText(retry.cause)}`
}

function intakeRetryTime(retry: IntakeRetry): string {
  return `retry from ${new Date(retry.at).toISOString()}`
}

/** Append only a known delivery problem. Older records have no delivery evidence. */
function completionWarning(delivery: IntakeRecord["completionDelivery"]): string {
  if (delivery === "refused") {
    return " The tracker refused the completion comment. Post it manually if needed."
  }
  if (delivery === "unconfirmed") {
    return " Delivery of the completion comment is unconfirmed. Check the tracker before posting manually."
  }
  return ""
}

export {
  awaitingNotice,
  closeFailureText,
  completionWarning,
  intakeRetryTime,
  itemDigest,
  itemKeyName,
  itemName,
  leftOutNotice,
  MAX_ITEM_QUOTATION_BYTES,
  MAX_OBJECTIVE_BODY_CHARACTERS,
  MAX_OBJECTIVE_PART_BODY_CHARACTERS,
  MAX_OBJECTIVE_PARTS,
  MAX_OBJECTIVE_TITLE_CHARACTERS,
  postableText,
  postedCode,
  postedRoleText,
  postedTitle,
  quotedDataLines,
  TRACKER_STATE_UNCHANGED,
  toldText,
}
