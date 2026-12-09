/** What the readers of a tracker item answer, and the fail-closed parse of each reply. */
import { errorMessage } from "./errorMessage.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import {
  checksField,
  dependsOnField,
  MAX_ITEM_CHECKS,
  MAX_PART_CHECKS,
  MAX_READ_SETUP,
  MAX_READ_TOOLCHAINS,
  nameCollision,
  notesField,
  refuseUnknownKeys,
  roleField,
  taskBaselineName,
  touchesField,
} from "./itemReadingFields.ts"
import type { ReadCheck, ReadRole } from "./itemReadingTypes.ts"
import { declaresRejection } from "./planningProposal.ts"
import { structuredReply } from "./structuredReply.ts"
import { parseToolchains } from "./toolchains.ts"

const ITEM_KEYS: ReadonlySet<string> = new Set([
  "toolchains",
  "setup",
  "baseline",
  "checks",
  "notes",
])
const PART_KEYS: ReadonlySet<string> = new Set(["touches", "checks", "dependsOn", "role", "notes"])

/** What the item reader found, or its reason to decline the item. */
type ItemReply =
  | { readonly kind: "rejected"; readonly reason: string }
  | {
      readonly kind: "reading"
      readonly toolchains: readonly string[]
      readonly setup: readonly ReadCheck[]
      readonly baseline: ReadCheck
      readonly checks: readonly ReadCheck[]
      readonly notes: string
    }

/** What one part reader found, or its reason to decline its task. */
type PartReply =
  | { readonly kind: "rejected"; readonly reason: string }
  | {
      readonly kind: "reading"
      readonly touches: readonly string[]
      readonly checks: readonly ReadCheck[]
      readonly dependsOn: readonly string[]
      readonly role: ReadRole
      readonly notes: string
    }

/** What an item reader's check names must keep clear of: the names the repository's settings already use. */
interface ItemReplyContext {
  readonly reserved: ReadonlySet<string>
}

/** What a part reader's reply is judged against. */
interface PartReplyContext {
  /** The keys of the other tasks of the item, which its `dependsOn` may name. */
  readonly keys: readonly string[]
  /** The check names the task's own may not take: every name of the item's checks and of the settings. */
  readonly reserved: ReadonlySet<string>
}
function rejection(record: Record<string, unknown>): { kind: "rejected"; reason: string } {
  if (Object.keys(record).length > 1) {
    throw new Error("rejected must be the only key of a rejection")
  }
  if (typeof record.rejected !== "string" || record.rejected.trim() === "") {
    throw new Error("rejected must be a nonempty reason")
  }
  return { kind: "rejected", reason: excerpt(record.rejected, MAX_ROLE_SUMMARY_CHARACTERS) }
}

function itemAnswer(record: Record<string, unknown>, context: ItemReplyContext): ItemReply {
  refuseUnknownKeys(record, ITEM_KEYS)
  const { toolchains: declared, issues } = parseToolchains(record.toolchains)
  if (declared === undefined || issues.length > 0) {
    throw new Error(issues[0] ?? "toolchains must be a list of program names")
  }
  if (declared.length === 0 || declared.length > MAX_READ_TOOLCHAINS) {
    throw new Error(`toolchains must list 1 to ${MAX_READ_TOOLCHAINS} program names`)
  }
  const setup = checksField(record.setup, "setup", { min: 0, max: MAX_READ_SETUP })
  const [baseline] = checksField([record.baseline], "baseline", { min: 1, max: 1 })
  const checks = checksField(record.checks, "checks", { min: 0, max: MAX_ITEM_CHECKS })
  if (baseline === undefined) {
    throw new Error("baseline must be one check")
  }
  // The baseline also stands among every task's checks, under a name of its own.
  const taken = nameCollision(
    [...setup, baseline, ...checks]
      .map((check) => check.name)
      .concat(taskBaselineName(baseline.name)),
    context.reserved,
  )
  if (taken !== undefined) {
    throw new Error(taken)
  }
  return {
    kind: "reading",
    toolchains: declared,
    setup,
    baseline,
    checks,
    notes: notesField(record.notes),
  }
}

function partAnswer(record: Record<string, unknown>, context: PartReplyContext): PartReply {
  refuseUnknownKeys(record, PART_KEYS)
  const touches = touchesField(record.touches)
  const checks = checksField(record.checks, "checks", { min: 0, max: MAX_PART_CHECKS })
  const taken = nameCollision(
    checks.map((check) => check.name),
    context.reserved,
  )
  if (taken !== undefined) {
    throw new Error(taken)
  }
  return {
    kind: "reading",
    touches,
    checks,
    dependsOn: dependsOnField(record.dependsOn, context.keys),
    role: roleField(record.role),
    notes: notesField(record.notes),
  }
}

/** One reply, read as a single JSON object and then as `read` judges it; any refusal names `reader`. */
function parsed<T>(
  reply: string,
  reader: string,
  read: (record: Record<string, unknown>) => T | { kind: "rejected"; reason: string },
): T | { kind: "rejected"; reason: string } {
  const record = structuredReply(reply)
  if (!record) {
    throw new Error(`${reader} reply is not exactly one JSON object`)
  }
  try {
    if (record.rejected !== undefined) {
      return rejection(record)
    }
    return read(record)
  } catch (error) {
    throw new Error(`${reader} reply is invalid: ${errorMessage(error)}`, { cause: error })
  }
}

/**
 * Parse the item reader's reply. Anything but exactly one JSON object of the contract's shape fails
 * closed, so no plan record follows it.
 * @throws {Error} Naming the offending field.
 */
function parseItemReply(reply: string, context: ItemReplyContext): ItemReply {
  return parsed(reply, "item reader", (record) => itemAnswer(record, context))
}

/**
 * Parse one part reader's reply.
 * @throws {Error} Naming the offending field.
 */
function parsePartReply(reply: string, context: PartReplyContext): PartReply {
  return parsed(reply, "part reader", (record) => partAnswer(record, context))
}

/** Why an item reader's reply does not parse, or undefined when it does. */
function itemReplyIssue(reply: string, context: ItemReplyContext): string | undefined {
  try {
    parseItemReply(reply, context)
    return undefined
  } catch (error) {
    return errorMessage(error)
  }
}

/** Why a part reader's reply does not parse, or undefined when it does. */
function partReplyIssue(reply: string, context: PartReplyContext): string | undefined {
  try {
    parsePartReply(reply, context)
    return undefined
  } catch (error) {
    return errorMessage(error)
  }
}

/** One format correction of a reader's reply: how to tell it is refused, and what to ask. */
interface ReplyCorrection {
  /** Names the reader in a refusal. */
  readonly reader: string
  readonly issue: (reply: string) => string | undefined | Promise<string | undefined>
  readonly prompt: (issue: string) => string
}

/**
 * `reply` after at most one format correction in the reader's own session. A corrected reply that is
 * still invalid fails closed at the caller's parse. A correction never turns a rejection into a
 * reading: one that discarded the rejection is dropped and `reply` stays, which the caller's parse
 * refuses like any reply that stayed invalid.
 */
async function correctedReply(
  reply: string,
  ask: (prompt: string) => Promise<string>,
  correction: ReplyCorrection,
): Promise<string> {
  const issue = await correction.issue(reply)
  if (issue === undefined) {
    return reply
  }
  const corrected = await ask(correction.prompt(issue))
  if (declaresRejection(reply) && !declaresRejection(corrected)) {
    return reply
  }
  return corrected
}

export type { ItemReply, ItemReplyContext, PartReply, PartReplyContext, ReplyCorrection }
export { correctedReply, itemReplyIssue, parseItemReply, parsePartReply, partReplyIssue }
