/**
 * One Azure Boards work item of a reply as the work source reads it: its text, which Azure keeps as HTML,
 * and what the issue filter reads. Also the HTML a comment is posted as.
 */
import { replyFailure } from "./azureApi.ts"
import { excerpt } from "./excerpt.ts"
import {
  ACCEPTANCE_CRITERIA_KEY,
  REPRO_STEPS_KEY,
  SYSTEM_ASSIGNED_TO_KEY,
  SYSTEM_DESCRIPTION_KEY,
  SYSTEM_ITERATION_PATH_KEY,
  SYSTEM_STATE_KEY,
  SYSTEM_TAGS_KEY,
  SYSTEM_TEAM_PROJECT_KEY,
  SYSTEM_TITLE_KEY,
} from "./externalKeys.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import type { IssueFacts } from "./sourceFilter.ts"
import { MAX_ITEM_BODY_CHARACTERS } from "./sourceGithubIssue.ts"
import type { WorkItem } from "./workSource.ts"

/** How every failure names the listing. */
const LISTING = "the work items the source's filter selects"

/** The separator Azure Boards keeps a work item's tags apart with. */
const TAG_SEPARATOR = ";"

/** One work item a listing returned. Its title and body are untrusted text. */
interface RepliedWorkItem {
  readonly id: number
  readonly item: WorkItem
  readonly facts: IssueFacts
  /** The work item's state, as Azure names it. */
  readonly state: string
  /** The project that holds the work item. */
  readonly project: string
}

/** A closing block tag, which ends a line of the text. */
const BLOCK_END = /<\/(?:p|div|li|ul|ol|h[1-6]|tr|table|blockquote|pre|section|article)\s*>/giu
const LINE_BREAK = /<br\b[^<>]*>/giu
const LIST_START = /<[ou]l\b[^<>]*>/giu
const LIST_ITEM_START = /<li\b[^<>]*>/giu
const CELL_END = /<\/t[dh]\s*>/giu
/**
 * Any other tag. Only a name that starts with a letter is one, so a bare `<` stays text, and the
 * pattern cannot run past the next `<`, so a text of unclosed tags is read in linear time.
 */
const TAG = /<[/!]?[A-Za-z][^<>]*>/gu
const CARRIAGE_RETURN = /\r\n?/gu
const NO_BREAK_SPACE = / /gu
const BLANK_LINES = /\n{3,}/gu
/** A character reference: a decimal or hexadecimal code point, or a short name. */
const ENTITY =
  /&(?:#(?<decimal>[0-9]{1,7})|#[xX](?<hex>[0-9A-Fa-f]{1,6})|(?<name>[A-Za-z]{2,6}));/gu
const CONTROL_CHARACTER = /\p{Cc}/u
const HTML_SPECIAL = /[&<>"]/gu
const NEWLINE = /\n/gu

/** The named references a work item's HTML uses; any other name is left as written. */
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
}
const ESCAPED: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
}

const HEX_RADIX = 16
const DECIMAL_RADIX = 10
const MAX_CODE_POINT = 0x10_ff_ff
const SURROGATE_FIRST = 0xd8_00
const SURROGATE_LAST = 0xdf_ff
const REPLACEMENT_CHARACTER = "�"

/** The character a numeric reference names; a space for a control character, U+FFFD for no character. */
function referencedCharacter(codePoint: number): string {
  const surrogate = codePoint >= SURROGATE_FIRST && codePoint <= SURROGATE_LAST
  if (codePoint === 0 || codePoint > MAX_CODE_POINT || surrogate) {
    return REPLACEMENT_CHARACTER
  }
  const character = String.fromCodePoint(codePoint)
  if (CONTROL_CHARACTER.test(character) && character !== "\n" && character !== "\t") {
    return " "
  }
  return character
}

/** One character reference as its character, in one pass, so `&amp;lt;` becomes `&lt;` and not `<`. */
function decodedEntity(
  whole: string,
  decimal: string | undefined,
  hex: string | undefined,
  name: string | undefined,
): string {
  if (decimal !== undefined) {
    return referencedCharacter(Number.parseInt(decimal, DECIMAL_RADIX))
  }
  if (hex !== undefined) {
    return referencedCharacter(Number.parseInt(hex, HEX_RADIX))
  }
  return NAMED_ENTITIES[(name ?? "").toLowerCase()] ?? whole
}

/**
 * The plain text of the HTML a work item keeps its description in: block tags and `<br>` end a line, a
 * list item starts with a dash, every other tag is dropped, the common character references are
 * decoded, and runs of blank lines collapse. Nothing in it is interpreted or fetched.
 */
function htmlText(html: string): string {
  const stripped = html
    .replace(CARRIAGE_RETURN, () => "\n")
    .replace(LIST_START, () => "\n")
    .replace(LIST_ITEM_START, () => "- ")
    .replace(LINE_BREAK, () => "\n")
    .replace(BLOCK_END, () => "\n")
    .replace(CELL_END, () => " ")
    .replace(TAG, () => "")
  const decoded = stripped
    .replace(ENTITY, (whole: string, decimal?: string, hex?: string, name?: string): string =>
      decodedEntity(whole, decimal, hex, name),
    )
    .replace(NO_BREAK_SPACE, () => " ")
  const lines = decoded.split("\n").map((line) => line.trimEnd())
  return lines
    .join("\n")
    .replace(BLANK_LINES, () => "\n\n")
    .trim()
}

/** `text` as the HTML of a history entry: special characters escaped and each line break a `<br>`. */
function historyHtml(text: string): string {
  return text
    .replace(CARRIAGE_RETURN, () => "\n")
    .replace(HTML_SPECIAL, (character) => ESCAPED[character] ?? character)
    .replace(NEWLINE, () => "<br>")
}

/** A string field of `fields`, or the failure naming `what` it lacks. */
function requiredText(fields: Record<string, unknown>, key: string, what: string): string {
  const value = fields[key]
  if (typeof value !== "string") {
    throw replyFailure(LISTING, `without ${what}`)
  }
  return value
}

/** A string field that Azure leaves out when it is empty; undefined then. */
function optionalText(
  fields: Record<string, unknown>,
  key: string,
  what: string,
): string | undefined {
  const value = fields[key]
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== "string") {
    throw replyFailure(LISTING, `with ${what} that is not text`)
  }
  return value
}

/** The account in the form `Display Name <unique@name>` an older server gives an assignee. */
const ANGLE_ACCOUNT = /<(?<account>[^<>]+)>\s*$/u

/** The sign-in names the work item is assigned to: none, or the one account it names. */
function assignees(fields: Record<string, unknown>): string[] {
  const value = fields[SYSTEM_ASSIGNED_TO_KEY]
  if (value === undefined || value === null) {
    return []
  }
  if (typeof value === "string") {
    const account = ANGLE_ACCOUNT.exec(value)?.groups?.account
    if (account === undefined) {
      throw replyFailure(LISTING, "with an assignee that names no account")
    }
    return [account.trim()]
  }
  if (!isPlainRecord(value)) {
    throw replyFailure(LISTING, "with an assignee that is not an identity")
  }
  const name = value.uniqueName
  if (typeof name !== "string" || name.trim() === "") {
    throw replyFailure(LISTING, "without an assignee's sign-in name (uniqueName)")
  }
  return [name.trim()]
}

/** The tags of the work item, which Azure joins with a semicolon; none when it has none. */
function tags(fields: Record<string, unknown>): string[] {
  const text = optionalText(fields, SYSTEM_TAGS_KEY, "the tags")
  if (text === undefined) {
    return []
  }
  return text
    .split(TAG_SEPARATOR)
    .map((tag) => tag.trim())
    .filter((tag) => tag !== "")
}

/** The text of a work item's HTML field, headed when `heading` is given and the field is not empty. */
function section(
  fields: Record<string, unknown>,
  key: string,
  what: string,
  heading?: string,
): string {
  const text = htmlText(optionalText(fields, key, what) ?? "")
  if (text === "" || heading === undefined) {
    return text
  }
  return `${heading}\n${text}`
}

/** The description, the repro steps and the acceptance criteria of a work item as one bounded plain text. */
function itemBody(fields: Record<string, unknown>): string {
  const parts = [
    section(fields, SYSTEM_DESCRIPTION_KEY, "a description"),
    section(fields, REPRO_STEPS_KEY, "repro steps", "Repro steps:"),
    section(fields, ACCEPTANCE_CRITERIA_KEY, "acceptance criteria", "Acceptance criteria:"),
  ]
  return excerpt(parts.filter((part) => part !== "").join("\n\n"), MAX_ITEM_BODY_CHARACTERS)
}

/**
 * The work item `value` holds, a member of a batch reply; `address` is its project's web address.
 * @throws {Error} Naming what the reply lacks or holds with the wrong type.
 */
function repliedWorkItem(value: unknown, address: string): RepliedWorkItem {
  if (!isPlainRecord(value)) {
    throw replyFailure(LISTING, "with something other than a work item")
  }
  const { id, fields } = value
  if (!isPositiveSafeInteger(id)) {
    throw replyFailure(LISTING, "without a work item id")
  }
  if (!isPlainRecord(fields)) {
    throw replyFailure(LISTING, "without a work item's fields")
  }
  const title = requiredText(fields, SYSTEM_TITLE_KEY, "a work item title")
  return {
    id,
    item: {
      key: String(id),
      title,
      body: itemBody(fields),
      url: `${address}/_workitems/edit/${id}`,
    },
    facts: {
      title,
      labels: tags(fields),
      assignees: assignees(fields),
      milestone: requiredText(fields, SYSTEM_ITERATION_PATH_KEY, "a work item iteration path"),
    },
    state: requiredText(fields, SYSTEM_STATE_KEY, "a work item state"),
    project: requiredText(fields, SYSTEM_TEAM_PROJECT_KEY, "a work item project"),
  }
}

export type { RepliedWorkItem }
export { historyHtml, htmlText, LISTING, repliedWorkItem }
