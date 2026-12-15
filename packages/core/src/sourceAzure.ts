/**
 * The Azure Boards work source: the work items of a project that its issue filter selects, a comment on
 * one, and the workflow states the settings name for work started and work done.
 */
import {
  AZURE_SERVICE,
  type AzureCall,
  type AzureConnection,
  azureGet,
  azurePatch,
  azurePost,
  azureUrl,
  pageEntries,
  projectAddress,
  replyFailure,
  TOP_PARAMETER,
  workItemId,
} from "./azureApi.ts"
import { asRefusal } from "./errorMessage.ts"
import {
  ACCEPTANCE_CRITERIA_KEY,
  REPRO_STEPS_KEY,
  SYSTEM_ASSIGNED_TO_KEY,
  SYSTEM_CREATED_DATE_KEY,
  SYSTEM_DESCRIPTION_KEY,
  SYSTEM_HISTORY_KEY,
  SYSTEM_ID_KEY,
  SYSTEM_ITERATION_PATH_KEY,
  SYSTEM_STATE_KEY,
  SYSTEM_TAGS_KEY,
  SYSTEM_TEAM_PROJECT_KEY,
  SYSTEM_TITLE_KEY,
  SYSTEM_WORK_ITEM_TYPE_KEY,
} from "./externalKeys.ts"
import type { HttpLimits } from "./httpClient.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import { mapSequentially } from "./sequential.ts"
import { historyHtml, LISTING, type RepliedWorkItem, repliedWorkItem } from "./sourceAzureItem.ts"
import { issueSelected, queryableFilter } from "./sourceFilter.ts"
import type { IssueFilter } from "./types.ts"
import { type ItemMark, trackerTarget, type WorkItem, type WorkSource } from "./workSource.ts"

/** What the Azure Boards source admits and how it marks an item; `started` and `done` name workflow states. */
type AzureSourceSettings = IssueFilter & { readonly started?: string; readonly done?: string }

/**
 * The states in which a work item is finished in Azure's four built-in processes (Agile, Scrum, CMMI
 * and Basic). The list is fixed: a process that names its closed states otherwise needs `done` set to
 * the state a finished item ends in, which joins this list.
 */
const TERMINAL_STATES: readonly string[] = ["Done", "Closed", "Removed", "Resolved"]
/** Cap on the work items one listing answers; a longer one fails rather than answer part of it. */
const MAX_LISTED_ITEMS = 1000
/** Work items the batch call reads at most at once. */
const BATCH_SIZE = 200
/** The fields every work item is read with. */
const ITEM_FIELDS: readonly string[] = [
  SYSTEM_ID_KEY,
  SYSTEM_TITLE_KEY,
  SYSTEM_DESCRIPTION_KEY,
  SYSTEM_STATE_KEY,
  SYSTEM_TAGS_KEY,
  SYSTEM_ASSIGNED_TO_KEY,
  SYSTEM_ITERATION_PATH_KEY,
  SYSTEM_TEAM_PROJECT_KEY,
  SYSTEM_WORK_ITEM_TYPE_KEY,
  REPRO_STEPS_KEY,
  ACCEPTANCE_CRITERIA_KEY,
]
const CONTROL_CHARACTER = /\p{Cc}/u

/** `text` as a WIQL string literal, its single quotes doubled; refused when it holds a control character. */
function wiqlLiteral(text: string, what: string): string {
  if (CONTROL_CHARACTER.test(text)) {
    throw new Error(
      asRefusal(`the Azure DevOps ${what} holds a control character, which a query cannot carry`),
    )
  }
  return `'${text.replaceAll("'", "''")}'`
}

/** A work item field as a WIQL query names it. */
function wiqlField(key: string): string {
  return `[${key}]`
}

/** The terminal states: the fixed list and the state `done` names. */
function terminalStates(settings: AzureSourceSettings): readonly string[] {
  if (settings.done === undefined) {
    return TERMINAL_STATES
  }
  return [...TERMINAL_STATES, settings.done]
}

/**
 * The WIQL query that selects the project's work items by `settings`: not in a terminal state, every tag,
 * the assignee and the iteration path, oldest first. The title is not asked for, as the other sources do.
 * @throws {Error} A refusal when a condition holds a control character.
 */
function selectionQuery(settings: AzureSourceSettings): string {
  const states = terminalStates(settings).map((state) => wiqlLiteral(state, "state"))
  const clauses = [
    `${wiqlField(SYSTEM_TEAM_PROJECT_KEY)} = @project`,
    `${wiqlField(SYSTEM_STATE_KEY)} NOT IN (${states.join(",")})`,
    ...settings.labels.map(
      (label) => `${wiqlField(SYSTEM_TAGS_KEY)} CONTAINS ${wiqlLiteral(label, "tag")}`,
    ),
  ]
  if (settings.assignee !== undefined) {
    const assignee = wiqlLiteral(settings.assignee, "assignee")
    clauses.push(`${wiqlField(SYSTEM_ASSIGNED_TO_KEY)} = ${assignee}`)
  }
  if (settings.milestone !== undefined) {
    const path = wiqlLiteral(settings.milestone, "iteration path")
    clauses.push(`${wiqlField(SYSTEM_ITERATION_PATH_KEY)} = ${path}`)
  }
  const select = `SELECT ${wiqlField(SYSTEM_ID_KEY)} FROM WorkItems WHERE ${clauses.join(" AND ")}`
  return `${select} ORDER BY ${wiqlField(SYSTEM_CREATED_DATE_KEY)} ASC`
}

/** The ids the query lists, in its order. */
async function listedIds(call: AzureCall, query: string): Promise<readonly number[]> {
  const url = azureUrl(call.connection, "/wit/wiql", {
    [TOP_PARAMETER]: String(MAX_LISTED_ITEMS + 1),
  })
  const reply = await azurePost(call, url, { query }, { idempotent: true })
  if (!(isPlainRecord(reply) && Array.isArray(reply.workItems))) {
    throw replyFailure(LISTING, "without a list of work items")
  }
  if (reply.workItems.length > MAX_LISTED_ITEMS) {
    throw replyFailure(LISTING, `with more than ${MAX_LISTED_ITEMS} work items`)
  }
  const ids = reply.workItems.map((entry: unknown) => {
    if (!(isPlainRecord(entry) && isPositiveSafeInteger(entry.id))) {
      throw replyFailure(LISTING, "with a listed work item that has no id")
    }
    return entry.id
  })
  if (new Set(ids).size !== ids.length) {
    throw replyFailure(LISTING, "with a work item listed twice")
  }
  return ids
}

/**
 * The work items of one batch of `ids`, parsed. A work item the batch no longer returns, as one deleted
 * since the query ran, is left out; one it returns that the batch did not ask for, or twice, fails.
 */
async function batchItems(
  call: AzureCall,
  ids: readonly number[],
): Promise<readonly RepliedWorkItem[]> {
  const body = { ids, fields: ITEM_FIELDS, errorPolicy: "omit" }
  const reply = await azurePost(call, azureUrl(call.connection, "/wit/workitemsbatch"), body, {
    idempotent: true,
  })
  const address = projectAddress(call.connection)
  const asked = new Set(ids)
  const seen = new Set<number>()
  return pageEntries(reply, LISTING).flatMap((entry) => {
    if (entry === null) {
      return []
    }
    const found = repliedWorkItem(entry, address)
    if (!asked.has(found.id)) {
      throw replyFailure(LISTING, `with work item ${found.id}, which the query did not list`)
    }
    if (seen.has(found.id)) {
      throw replyFailure(LISTING, `with work item ${found.id} twice`)
    }
    seen.add(found.id)
    return [found]
  })
}

/** Every listed work item, read in batches, in the query's order. */
async function listedItems(
  call: AzureCall,
  ids: readonly number[],
): Promise<readonly RepliedWorkItem[]> {
  const batches: (readonly number[])[] = []
  for (let start = 0; start < ids.length; start += BATCH_SIZE) {
    batches.push(ids.slice(start, start + BATCH_SIZE))
  }
  const read = await mapSequentially(batches, (batch) => batchItems(call, batch))
  const byId = new Map(read.flat().map((found) => [found.id, found]))
  return ids.flatMap((id) => byId.get(id) ?? [])
}

/** Whether two names are the same, case ignored: Azure compares states and project names so. */
function sameName(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase()
}

/**
 * The work items `settings` selects. Every condition is checked again on each work item Azure returns,
 * by the rule the other sources keep, so a service that filters less than it was asked never widens what
 * is taken: the tags are compared whole (a query's `CONTAINS` matches a part of a tag), and the state and
 * the project are checked too.
 */
async function selectedItems(
  call: AzureCall,
  settings: AzureSourceSettings,
  query: string,
  only: string | undefined,
): Promise<readonly WorkItem[]> {
  const terminal = terminalStates(settings)
  let ids: readonly number[]
  if (only === undefined) {
    ids = await listedIds(call, query)
  } else {
    ids = [workItemId(only)]
  }
  const found = await listedItems(call, ids)
  return found.flatMap((work) => {
    const open = !terminal.some((state) => sameName(state, work.state))
    const here = sameName(work.project, call.connection.project)
    if (open && here && issueSelected(settings, work.facts)) {
      return [work.item]
    }
    return []
  })
}

/** The state work item `id` is in now. */
async function currentState(call: AzureCall, id: number): Promise<string> {
  const subject = `the state of work item ${id}`
  const url = azureUrl(call.connection, `/wit/workitems/${id}`, { fields: SYSTEM_STATE_KEY })
  const reply = await azureGet(call, url)
  if (!(isPlainRecord(reply) && isPlainRecord(reply.fields))) {
    throw replyFailure(subject, "without fields")
  }
  const state = reply.fields[SYSTEM_STATE_KEY]
  if (typeof state !== "string") {
    throw replyFailure(subject, "without a state")
  }
  return state
}

/** The state the settings name for `mark`, or undefined when none is set. */
function markState(settings: AzureSourceSettings, mark: ItemMark): string | undefined {
  if (mark === "started") {
    return settings.started
  }
  return settings.done
}

/**
 * The work source over the Azure Boards work items of the project `connection` names that `settings`
 * selects, oldest first; `limits` bounds every request and is left out in production. Refused when the
 * filter cannot be asked for.
 */
function azureSource(
  connection: AzureConnection,
  settings: AzureSourceSettings,
  limits?: HttpLimits,
): WorkSource {
  queryableFilter(settings, AZURE_SERVICE)
  const query = selectionQuery(settings)
  const reach = (signal: AbortSignal | undefined): AzureCall => ({ connection, limits, signal })
  return {
    target: trackerTarget("azure", connection.apiUrl, connection.project),
    name: AZURE_SERVICE,
    items: (signal, options) => selectedItems(reach(signal), settings, query, options?.only),
    comment: async (item: WorkItem, text: string, signal?: AbortSignal) => {
      const id = workItemId(item.key)
      const operation = {
        op: "add",
        path: `/fields/${SYSTEM_HISTORY_KEY}`,
        value: historyHtml(text),
      }
      await azurePatch(reach(signal), azureUrl(connection, `/wit/workitems/${id}`), [operation])
    },
    mark: async (item: WorkItem, mark: ItemMark, signal?: AbortSignal) => {
      const id = workItemId(item.key)
      const wanted = markState(settings, mark)
      if (wanted === undefined) {
        return
      }
      const call = reach(signal)
      if (sameName(await currentState(call, id), wanted)) {
        return
      }
      const operation = { op: "add", path: `/fields/${SYSTEM_STATE_KEY}`, value: wanted }
      await azurePatch(call, azureUrl(connection, `/wit/workitems/${id}`), [operation])
    },
  }
}

export type { AzureSourceSettings }
export { azureSource }
