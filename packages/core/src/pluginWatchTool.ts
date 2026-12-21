/**
 * The `watch` tool: continuous mode started, stopped and described from the conversation, and the
 * work it takes said in words. With a `source`, a start first replaces the `[source]` table of the
 * settings, after the source it names was listed once: a filter the tracker refuses, a variable
 * that is not set or a credential it does not take is a refusal with nothing written. `check` does
 * only that proof. No answer quotes a tracker's text, which reaches a model only as the framed
 * quotation intake builds: the selected items are named by key, and so is every item in a status.
 */
import { STOP_COMMAND_NAME, WATCH_COMMAND_TEXT, WATCH_STOP_ARGUMENT } from "./commandText.ts"
import { factoryConfigPath, writeFactoryConfigText } from "./config.ts"
import type { DirectWorkflows } from "./directWorkflows.ts"
import { asRefusal, errorMessage, refusalOf } from "./errorMessage.ts"
import { readWatchRecord, registeredWatchOf, unverifiedWatchText } from "./modeControl.ts"
import { startOperation } from "./operation.ts"
import { MAKINA_PERMISSIONS, toolResult } from "./permissions.ts"
import type { Log, MakinaTool, MakinaToolResult, ToolExecution } from "./pluginContract.ts"
import { isPlainRecord } from "./record.ts"
import { type SessionApi, sessionCheckoutRoot } from "./sessions.ts"
import { sourceSelection } from "./sourceSelection.ts"
import { itemRunName } from "./watchNames.ts"
import { watchStatusText } from "./watchStatus.ts"
import {
  type ProposedSettings,
  proposedSettings,
  rollbackProposedSettings,
  selectedItems,
  settingsState,
} from "./watchToolSettings.ts"

/** What one call asks for; `check` proves a source and changes nothing. */
const WATCH_TOOL_ACTIONS = ["start", "stop", "status", "check"] as const

type WatchToolAction = (typeof WATCH_TOOL_ACTIONS)[number]

/** The actions that take a `source`. */
const SOURCE_ACTIONS: readonly WatchToolAction[] = ["start", "check"]

/** What the tool is given beyond its input. */
interface WatchToolDependencies {
  readonly api: SessionApi
  readonly log: Log
  readonly direct: Pick<DirectWorkflows, "watch">
}

const TEXT = { type: "string" } as const

const WATCH_TOOL_DESCRIPTION = `Continuous mode for this session's repository, the same as /${WATCH_COMMAND_TEXT.name}. action=start starts the watch: it takes the work items the settings select one after another, reads each with its sub-items (an item is one plan, each open sub-item one task of it, and what each needs is added to it as a comment), implements them and delivers or lands them, until it is stopped; it keeps running in the background and reports to this conversation. action=stop ends it and the run it started. action=status describes it. With source, action=start first replaces the [source] table of .makina/factory.toml, which says what work the watch takes, and only after that source was listed once: when it cannot be listed nothing is written and nothing starts. action=check does only that proof, writes and starts nothing, and answers how many items the source selects now, with their keys. A Jira source takes jql, which must select only open issues that are ready to be worked, since every issue it returns is taken once (for example: project = ABC AND labels = makina AND statusCategory != Done), the optional workflow transition names started and done, and approve. A GitHub or GitLab source takes labels (left out, the one label makina), an optional assignee, milestone and title, and approve; its labels may be empty only beside an assignee or a milestone, because a title alone never selects work. An Azure DevOps source takes the same, read as an Azure Boards work item's tags (labels), the account's sign-in name (assignee) and the exact iteration path (milestone), and the optional Boards state names started and done, which differ by process, so none is set unless named. kind = plans takes the approved plan records, with an optional title. approve has no default: manual waits for a person to approve each read item with /makina-approve, automatic starts work on each with no approval; ask the person which they want unless they said. This tool never writes [jira], [github], [gitlab], [azure] or [delivery], which say where a token is sent and how finished work is delivered: a refusal names what a person adds to the file.`

function watchToolDefinition(dependencies: WatchToolDependencies): MakinaTool {
  return {
    name: "watch",
    description: WATCH_TOOL_DESCRIPTION,
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...WATCH_TOOL_ACTIONS] },
        source: {
          type: "object",
          description: "The work the watch takes; only with action=start or action=check",
          properties: {
            kind: { type: "string", enum: ["jira", "github", "gitlab", "azure", "plans"] },
            approve: { type: "string", enum: ["manual", "automatic"] },
            jql: TEXT,
            started: TEXT,
            done: TEXT,
            labels: { type: "array", items: TEXT },
            assignee: TEXT,
            milestone: TEXT,
            title: TEXT,
          },
          required: ["kind"],
          additionalProperties: false,
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    permission: MAKINA_PERMISSIONS.watch,
    execute: (input, execution) => watchTool(dependencies, input, execution),
  }
}

/** One call's input, narrowed. */
interface WatchToolInput {
  readonly action: WatchToolAction
  readonly source?: unknown
}

function refusedCall(reason: string): MakinaToolResult {
  return { ...toolResult({ ok: false, error: reason }), failed: true }
}

/** The input narrowed, or why it is refused. */
function validatedInput(raw: unknown): WatchToolInput | string {
  if (!isPlainRecord(raw)) {
    return "the input must be an object with an action"
  }
  const action = WATCH_TOOL_ACTIONS.find((candidate) => candidate === raw.action)
  if (action === undefined) {
    return `action must be one of ${WATCH_TOOL_ACTIONS.map((name) => `'${name}'`).join(", ")}`
  }
  const unknown = Object.keys(raw).find((key) => key !== "action" && key !== "source")
  if (unknown !== undefined) {
    return `unknown argument '${unknown}'; the tool takes action and source`
  }
  if (raw.source === undefined) {
    return { action }
  }
  if (!SOURCE_ACTIONS.includes(action)) {
    return `source is taken only with action 'start' or 'check', not '${action}'`
  }
  return { action, source: raw.source }
}

/**
 * The refusal of a start while the run of one tracker item holds the watch's registration, or
 * undefined when none does: that run is not the watch, and a source saved under it would be read by
 * a run it was never meant for.
 */
async function itemRunRefusal(root: string, running: boolean): Promise<string | undefined> {
  if (!running) {
    return undefined
  }
  const item = (await readWatchRecord(root))?.item
  if (item === undefined) {
    return undefined
  }
  return refusalOf(
    `${itemRunName(item)} runs for this repository, not the watch: nothing was saved and no watch was started. Let it finish or end it with /${STOP_COMMAND_NAME}, then start the watch again`,
  )
}

/** One start or check: the conversation, its checkout and the narrowed input. */
interface WatchToolCall {
  readonly sessionId: string
  readonly root: string
  readonly input: WatchToolInput
  readonly signal: AbortSignal
}

async function startWatchAndRollback(
  dependencies: WatchToolDependencies,
  call: WatchToolCall,
  proposal: ProposedSettings,
): Promise<{ started: MakinaToolResult; savedSettings: boolean }> {
  try {
    const started = await dependencies.direct.watch({
      sessionId: call.sessionId,
      root: call.root,
      argument: "",
    })
    if (!started.failed) {
      return { started, savedSettings: proposal.changed }
    }
    const savedSettings = await rollbackProposedSettings(call.root, proposal, dependencies.log)
    return { started, savedSettings }
  } catch (error) {
    await rollbackProposedSettings(call.root, proposal, dependencies.log)
    throw error
  }
}

/** What the proposed source selects, with the proof on the view while the tracker is asked. */
async function checkedItems(
  { log }: WatchToolDependencies,
  { root, signal }: WatchToolCall,
  proposal: ProposedSettings,
): Promise<Awaited<ReturnType<typeof selectedItems>>> {
  const operation = await startOperation(
    root,
    {
      name: "Source check",
      running: "Checking the source",
      title: sourceSelection(proposal.config),
      note: "Listing what the source selects, before anything is saved or started.",
      keeps: false,
    },
    log,
  ).catch((error: unknown) => {
    log(`could not show the check of the source: ${errorMessage(error)}`)
  })
  try {
    let bound = signal
    if (operation !== undefined) {
      bound = AbortSignal.any([signal, operation.stopped])
    }
    return await selectedItems(root, proposal.config, bound)
  } finally {
    await operation?.settle()
  }
}

/**
 * Prove the settings' source, then for a start save a changed source and start the watch. A watch
 * that already runs reads the settings at each pass, so a saved source needs no restart. A start
 * beside the run of one tracker item, or beside a registration whose lock cannot be verified, is
 * refused before anything is saved.
 */
async function startOrCheck(
  dependencies: WatchToolDependencies,
  call: WatchToolCall,
): Promise<MakinaToolResult> {
  const { root, input } = call
  const proposal = await proposedSettings(root, input.source)
  const selected = await checkedItems(dependencies, call, proposal)
  const answer = { selects: sourceSelection(proposal.config), ...selected }
  if (input.action === "check") {
    return toolResult({ ok: true, settings: settingsState(proposal, false), ...answer })
  }
  const registered = await registeredWatchOf(root)
  const unverified = unverifiedWatchText(registered?.lockError)
  if (unverified !== undefined) {
    // Whose registration it is cannot be told, so nothing is saved for a run it may not be meant for.
    return refusedCall(refusalOf(`nothing was saved and no watch was started: ${unverified}`))
  }
  const running = registered !== undefined
  const itemRun = await itemRunRefusal(root, running)
  if (itemRun !== undefined) {
    return refusedCall(itemRun)
  }
  if (proposal.changed) {
    await writeFactoryConfigText(root, proposal.text)
    dependencies.log(`source updated in ${factoryConfigPath(root)}`)
  }
  const settings = settingsState(proposal, true)
  if (running && proposal.changed) {
    const watch =
      "the watch already runs for this repository and reads the settings at each pass, so the saved source applies from its next pass"
    return toolResult({ ok: true, started: false, settings, watch, ...answer })
  }
  const { started, savedSettings } = await startWatchAndRollback(dependencies, call, proposal)
  if (started.failed) {
    return {
      ...toolResult({
        ok: false,
        error: started.content,
        settings: settingsState(proposal, savedSettings),
      }),
      failed: true,
    }
  }
  const result = toolResult({
    ok: true,
    started: true,
    settings,
    watch: started.content,
    ...answer,
  })
  return { ...result, started: true }
}

/** The watch command's own answer to a stop, as the tool's result. */
function relayed(result: MakinaToolResult): MakinaToolResult {
  if (result.failed) {
    return refusedCall(result.content)
  }
  return toolResult({ ok: true, watch: result.content })
}

/**
 * Answer one call. Every refusal is a result, never a throw: a source that cannot be listed, a
 * file that cannot be edited and a start the watch refuses each say why.
 */
async function watchTool(
  dependencies: WatchToolDependencies,
  rawInput: unknown,
  execution: Pick<ToolExecution, "sessionID" | "signal">,
): Promise<MakinaToolResult> {
  const input = validatedInput(rawInput)
  if (typeof input === "string") {
    return refusedCall(input)
  }
  try {
    const root = await sessionCheckoutRoot(dependencies.api, execution.sessionID, execution.signal)
    const sessionId = execution.sessionID
    if (input.action === "stop") {
      return relayed(
        await dependencies.direct.watch({ sessionId, root, argument: WATCH_STOP_ARGUMENT }),
      )
    }
    if (input.action === "status") {
      return toolResult({ ok: true, watch: await watchStatusText(root, sessionId, "model") })
    }
    return await startOrCheck(dependencies, { sessionId, root, input, signal: execution.signal })
  } catch (error) {
    return refusedCall(asRefusal(errorMessage(error)))
  }
}

export { type WatchToolDependencies, watchToolDefinition }
