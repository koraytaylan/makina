/**
 * `/makina-implement <item>` when the settings name a tracker as the source of work: the number (or
 * key) is a tracker item, not a plan, and the item is implemented end to end. makina reads it with
 * its sub-items, adds what each needs as a comment on it, approves its plan as the settings say,
 * implements the plan, delivers it as the settings say, and applies any completion transition. It
 * is the watch scoped to that one item, so it shares the watch's exclusivity, stop control and
 * restart after a plugin reload, and ends once the item is complete, blocked, waiting for a person,
 * or left with work no plan can start; running the command again carries on from there, and reads
 * an item that was blocked again.
 */

import { APPROVE_COMMAND_NAME, IMPLEMENT_COMMAND_NAME, STOP_COMMAND_NAME } from "./commandText.ts"
import { loadFactoryConfig } from "./config.ts"
import { errorMessage, refusalReason } from "./errorMessage.ts"
import { beginItem, type ItemRequest, showReading } from "./itemAdmission.ts"
import { ITEM_TRACKER_FLAG } from "./nowAction.ts"
import { decimalArgumentPattern } from "./patterns.ts"
import type { MakinaToolResult } from "./pluginContract.ts"
import { isPositiveSafeInteger } from "./record.ts"
import { DIGEST_PATTERN } from "./sha256.ts"
import type { FactoryConfig } from "./types.ts"
import type { WatchWorkflows } from "./watch.ts"
import { itemRunName } from "./watchSession.ts"
import { sourceSkipsCompletion } from "./workSource.ts"

/** Positive base-10 issue number without leading zeros. */
const POSITIVE_ISSUE_NUMBER = /^[1-9]\d*$/u
/** A ticket key such as `ABC-123`. */
const TICKET_KEY = /^[A-Z][A-Z0-9_]*-\d+$/u
/** A numeric target with a sign or fraction is still an item argument, but cannot identify an item. */
const NUMBER_ARGUMENT = /^[+-]?\d+(?:\.\d+)?$/u
/** The issue-number prefix as displayed by the tracker. */
const ISSUE_PREFIX = /^#/u
/** A target that explicitly requests local plan resolution. */
const PLAN_TARGET_PREFIX = "plan:"

/**
 * The tracker item key `argument` names, or undefined when it names a plan. With no tracker in the
 * settings (the plan records are the source of work) every argument is a plan. Numeric trackers
 * accept decimal IDs with optional `#` and leading zeros, while Jira requires an issue key.
 * @throws {Error} When an item-shaped argument has no supported key for the tracker.
 */
function itemKeyOf(config: FactoryConfig, argument: string): string | undefined {
  if (config.source === undefined) {
    return undefined
  }
  const word = argument.trim()
  if (TICKET_KEY.test(word)) {
    return word
  }
  const hashed = word.startsWith("#") && !word.includes("/")
  const digits = word.replace(ISSUE_PREFIX, "")
  if (!(hashed || NUMBER_ARGUMENT.test(digits))) {
    return undefined
  }
  if (config.source.kind === "jira") {
    let plan = "<number>"
    if (decimalArgumentPattern.test(digits)) {
      plan = digits
    }
    throw new Error(
      `use a Jira issue key such as ABC-123, or ${PLAN_TARGET_PREFIX}${plan} for a local plan`,
    )
  }
  const number = Number(digits)
  if (!(decimalArgumentPattern.test(digits) && isPositiveSafeInteger(number))) {
    throw new Error(
      "use a positive decimal tracker item number such as 335 or #335, or plan:<number> for a local plan",
    )
  }
  return String(number)
}

/** The argument for local plan resolution after the command has ruled out tracker routing. */
function implementationPlanArgument(argument: string): string {
  if (argument.startsWith(PLAN_TARGET_PREFIX)) {
    return argument.slice(PLAN_TARGET_PREFIX.length).trim()
  }
  return argument
}

function refused(reason: string): MakinaToolResult {
  return { content: `Makina implementation refused: ${reason}`, failed: true }
}

/** How the item's plan is approved, as the start line says it: automatically, work starts with no approval. */
function approvalText(config: FactoryConfig): string {
  if (config.source?.approve === "automatic") {
    return "starts work with no approval"
  }
  return `waits for your /${APPROVE_COMMAND_NAME} before it starts work`
}

/** How the finished plan leaves the machine, as the start line says it. */
function deliveryText(config: FactoryConfig): string {
  if (config.delivery === undefined) {
    return `lands the finished plan on ${config.baseBranch}`
  }
  return `delivers the finished plan as a request on "${config.delivery.remote}" and follows it to its merge`
}

/** The line a started item run answers with. */
function startedText(config: FactoryConfig, request: ItemRequest): string {
  const approval = approvalText(config)
  const delivery = deliveryText(config)
  let completion = "closes the item with its sub-items when its plan is complete"
  if (sourceSkipsCompletion(config.source)) {
    completion = "leaves the tracker state unchanged when its plan is complete"
  }
  return `${itemRunName(request.item)} started: it reads the item with its sub-items and adds what each needs as a comment on it, ${approval}, ${delivery}, and ${completion}. /${STOP_COMMAND_NAME} ends it; /${IMPLEMENT_COMMAND_NAME} ${request.item} again carries on.`
}

/**
 * Start the end-to-end implementation of one tracker item, detached for the plugin's lifetime.
 * @returns The line it started with, or the refusal: no tracker, an item the settings do not select,
 * a mode that already runs, settings that cannot be read, or a person's stop.
 */
async function startItemImplement(
  workflows: WatchWorkflows,
  request: ItemRequest,
  config: FactoryConfig,
): Promise<MakinaToolResult> {
  const reading = await showReading(workflows, request)
  const reason = await beginItem(workflows, request, config, reading?.stopped)
  if (reason === undefined) {
    await reading?.settle()
    return { content: startedText(config, request), started: true }
  }
  if (reading?.stopped.aborted) {
    await reading.settle()
    return refused(`you stopped the start of item ${request.item}`)
  }
  await reading?.settle({
    state: "failed",
    cause: reason,
    retry: { kind: "start", label: "try again", target: request.item },
  })
  return refused(reason)
}

/**
 * Start the end-to-end run of the tracker item `argument` names, or answer undefined when it names a
 * plan, so the caller goes on with the plan it names: the one question both hosts' commands ask
 * before they resolve a plan. A confirmed item can never fall through to a plan.
 */
async function startItemIfNamed(
  workflows: WatchWorkflows,
  request: Pick<ItemRequest, "sessionId" | "root"> & { readonly argument: string },
): Promise<MakinaToolResult | undefined> {
  const { sessionId, root, argument } = request
  if (argument.startsWith(PLAN_TARGET_PREFIX)) {
    if (implementationPlanArgument(argument) === "") {
      return refused("name a local plan after plan:, for example plan:335")
    }
    return undefined
  }
  let config: FactoryConfig
  const pinned = argument.startsWith(ITEM_TRACKER_FLAG)
  try {
    config = await loadFactoryConfig(root, { apply: false })
  } catch (error) {
    if (!pinned) {
      return undefined
    }
    return refused(`the factory settings cannot be read: ${refusalReason(errorMessage(error))}`)
  }
  if (pinned) {
    const [flag, tracker, item, extra] = argument.split(" ")
    if (
      flag !== ITEM_TRACKER_FLAG ||
      !tracker ||
      !DIGEST_PATTERN.test(tracker) ||
      !item ||
      extra !== undefined ||
      !(POSITIVE_ISSUE_NUMBER.test(item) || TICKET_KEY.test(item))
    ) {
      return refused(
        "the dashboard item or its tracker cannot be verified. Refresh the dashboard and select the item again.",
      )
    }
    return await startItemImplement(workflows, { sessionId, root, item, tracker }, config)
  }
  let item: string | undefined
  try {
    item = itemKeyOf(config, argument)
  } catch (error) {
    return refused(errorMessage(error))
  }
  if (item === undefined) {
    return undefined
  }
  return await startItemImplement(workflows, { sessionId, root, item }, config)
}

export { implementationPlanArgument, itemKeyOf, startItemIfNamed }
