/**
 * A reader's reply judged beyond its shape: the item reader's toolchains and the part reader's
 * touches and checks against the machine and the checkout they were read on. A reply refused here is
 * refused by the reader's one format correction and by the parse that follows it alike.
 */
import { errorMessage } from "./errorMessage.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { directoryTouchIssue } from "./itemReadingFields.ts"
import {
  type ItemReply,
  type ItemReplyContext,
  type PartReply,
  type PartReplyContext,
  parseItemReply,
  parsePartReply,
} from "./itemReadingReply.ts"
import {
  itemToolchainIssues,
  type LoginVariables,
  partToolchainIssues,
} from "./itemReadingToolchains.ts"
import type { Gate } from "./types.ts"

/** The lead of a part reader's refusal of a reply's content, which a task left out for it drops. */
const PART_INVALID_LEAD = "part reader reply is invalid: "

/** What an item reader's reply is judged against beyond its shape: the login machine and the configured gates. */
interface ItemMachine {
  readonly variables: LoginVariables
  readonly gates: readonly Gate[]
}

/** What a part reader's reply is judged against beyond its shape: the checkout it read, and the item's toolchains on the login machine. */
interface PartCheckout {
  readonly directory: string
  readonly toolchains: readonly string[]
  readonly variables: LoginVariables
}

/**
 * One item reader's reply as `parseItemReply` reads it, then judged against the login machine: a
 * toolchain that is no program there, and a check or a gate that runs a program installed under the
 * home directory which the toolchains leave out, are refused.
 * @throws {Error} Naming the offending field or program.
 */
async function checkedItemReply(
  reply: string,
  context: ItemReplyContext,
  machine: ItemMachine,
): Promise<ItemReply> {
  const answer = parseItemReply(reply, context)
  if (answer.kind === "reading") {
    const issues = await itemToolchainIssues(answer, machine.gates, machine.variables)
    if (issues.length > 0) {
      throw new Error(`item reader reply is invalid: ${issues.join("; ")}`)
    }
  }
  return answer
}

/** Why an item reader's reply is refused by {@link checkedItemReply}, or undefined when it is not. */
async function checkedItemReplyIssue(
  reply: string,
  context: ItemReplyContext,
  machine: ItemMachine,
): Promise<string | undefined> {
  try {
    await checkedItemReply(reply, context, machine)
    return undefined
  } catch (error) {
    return errorMessage(error)
  }
}

/**
 * One part reader's reply as `parsePartReply` reads it, then judged against the checkout the reader
 * read and the login machine: a touch that is an existing directory there, and a check that runs a
 * program installed under the home directory which the item's toolchains leave out, are refused.
 * @throws {Error} Naming the offending field or program.
 */
async function checkedPartReply(
  reply: string,
  context: PartReplyContext,
  checkout: PartCheckout,
): Promise<PartReply> {
  const answer = parsePartReply(reply, context)
  if (answer.kind === "reading") {
    const issues = await partReadingIssues(answer, checkout)
    if (issues.length > 0) {
      throw new Error(`${PART_INVALID_LEAD}${issues.join("; ")}`)
    }
  }
  return answer
}

async function partReadingIssues(
  answer: Extract<PartReply, { kind: "reading" }>,
  checkout: PartCheckout,
): Promise<string[]> {
  const directory = await directoryTouchIssue(answer.touches, checkout.directory)
  const toolchains = await partToolchainIssues(
    answer.checks,
    checkout.toolchains,
    checkout.variables,
  )
  if (directory === undefined) {
    return toolchains
  }
  return [directory, ...toolchains]
}

/** Why a part reader's reply is refused by {@link checkedPartReply}, or undefined when it is not. */
async function checkedPartReplyIssue(
  reply: string,
  context: PartReplyContext,
  checkout: PartCheckout,
): Promise<string | undefined> {
  try {
    await checkedPartReply(reply, context, checkout)
    return undefined
  } catch (error) {
    return errorMessage(error)
  }
}

/** Why no usable reading of a task could be made, from the refusal of its last reader's reply. */
function unusablePartCause(refusal: string): string {
  let issue = refusal
  if (refusal.startsWith(PART_INVALID_LEAD)) {
    issue = refusal.slice(PART_INVALID_LEAD.length)
  }
  return `no usable reading of it could be made: ${excerpt(issue, MAX_ROLE_SUMMARY_CHARACTERS)}`
}

export type { ItemMachine, PartCheckout }
export {
  checkedItemReply,
  checkedItemReplyIssue,
  checkedPartReply,
  checkedPartReplyIssue,
  unusablePartCause,
}
