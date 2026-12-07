/** The REST API 7.0 endpoints the loopback Azure Boards of `fakeAzureBoards.ts` serves, over its in-memory state. */
import { AZURE_API_VERSION } from "../src/azureApi.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { CONTENT_TYPE_HEADER, SYSTEM_HISTORY_KEY, SYSTEM_STATE_KEY } from "../src/externalKeys.ts"
import { isPlainRecord, isPositiveSafeInteger } from "../src/record.ts"
import type { FakeAzureRequest } from "./fakeAzureBoards.ts"
import { type FakeAzureBoardsState, workItemJson } from "./fakeAzureBoardsState.ts"
import { wiqlMatches } from "./fakeAzureBoardsWiql.ts"
import { BAD_REQUEST, NOT_FOUND } from "./httpServer.ts"

/** Azure's answer to a body that is not JSON Patch. */
const UNSUPPORTED_MEDIA_TYPE = 415
/** The most work items one batch call reads. */
const BATCH_LIMIT = 200
const JSON_PATCH = "application/json-patch+json"
const FIELD_PATH = "/fields/"
/** A work item path: its id. */
const ITEM_PATH = /^\/wit\/workitems\/(?<id>\d+)$/u

function failure(message: string, status = BAD_REQUEST): Response {
  return Response.json({ message }, { status })
}

function recordBody(request: FakeAzureRequest): Record<string, unknown> {
  if (isPlainRecord(request.body)) {
    return request.body
  }
  return {}
}

function wiql(azure: FakeAzureBoardsState, request: FakeAzureRequest): Response {
  const { query } = recordBody(request)
  if (typeof query !== "string") {
    return failure("the fake WIQL call has no query")
  }
  const top = Number(request.query.$top)
  if (!isPositiveSafeInteger(top)) {
    return failure("the fake WIQL call has no $top")
  }
  let matches: readonly { readonly id: number }[]
  try {
    matches = wiqlMatches(query, azure.options.project, [...azure.items.values()])
  } catch (error) {
    return failure(errorMessage(error))
  }
  const workItems = matches.slice(0, top).map(({ id }) => ({ id, url: `https://fake.test/${id}` }))
  return Response.json({ queryType: "flat", queryResultType: "workItem", workItems })
}

function batch(azure: FakeAzureBoardsState, request: FakeAzureRequest): Response {
  const { ids, fields, errorPolicy } = recordBody(request)
  if (!(Array.isArray(ids) && ids.every((id) => isPositiveSafeInteger(id)))) {
    return failure("the fake batch call has no list of ids")
  }
  if (ids.length > BATCH_LIMIT) {
    return failure(`the fake batch call is asked for more than ${BATCH_LIMIT} work items`)
  }
  let requested: string[] | undefined
  if (Array.isArray(fields)) {
    requested = fields.map(String)
  }
  const found = ids.map((id: number) => azure.items.get(id))
  if (errorPolicy !== "omit" && found.includes(undefined)) {
    return failure("a work item of the batch does not exist", NOT_FOUND)
  }
  const value = found.map((item) => {
    if (item === undefined) {
      return null
    }
    return workItemJson(item, requested)
  })
  return Response.json({ count: value.length, value })
}

/** One JSON Patch operation of a work item update: an `add` of a field the fake knows. */
interface FieldUpdate {
  readonly field: string
  readonly value: string
}

/** The updates a JSON Patch body holds, or the reason the fake refuses it. */
function fieldUpdates(azure: FakeAzureBoardsState, body: unknown): readonly FieldUpdate[] | string {
  if (!Array.isArray(body)) {
    return "the work item update is not a list of operations"
  }
  const updates: FieldUpdate[] = []
  for (const operation of body) {
    if (!(isPlainRecord(operation) && operation.op === "add")) {
      return "the fake takes only add operations"
    }
    const { path, value } = operation
    if (typeof path !== "string" || !path.startsWith(FIELD_PATH) || typeof value !== "string") {
      return "the fake takes only a text value for a field"
    }
    const field = path.slice(FIELD_PATH.length)
    if (field !== SYSTEM_HISTORY_KEY && field !== SYSTEM_STATE_KEY) {
      return `the fake does not update ${field}`
    }
    if (field === SYSTEM_STATE_KEY && !azure.options.states.includes(value)) {
      return `TF401347: The state ${value} is not valid for this work item`
    }
    updates.push({ field, value })
  }
  return updates
}

function update(azure: FakeAzureBoardsState, id: number, request: FakeAzureRequest): Response {
  const item = azure.items.get(id)
  if (item === undefined) {
    return failure(`TF401232: Work item ${id} does not exist`, NOT_FOUND)
  }
  if (request.headers.get(CONTENT_TYPE_HEADER)?.split(";")[0] !== JSON_PATCH) {
    return failure("the work item update is not a JSON Patch document", UNSUPPORTED_MEDIA_TYPE)
  }
  const updates = fieldUpdates(azure, request.body)
  if (typeof updates === "string") {
    return failure(updates)
  }
  for (const entry of updates) {
    if (entry.field === SYSTEM_STATE_KEY) {
      item.state = entry.value
    } else {
      item.history.push(entry.value)
    }
  }
  item.revision += 1
  return Response.json(workItemJson(item, undefined))
}

function readItem(azure: FakeAzureBoardsState, id: number, request: FakeAzureRequest): Response {
  const item = azure.items.get(id)
  if (item === undefined) {
    return failure(`TF401232: Work item ${id} does not exist`, NOT_FOUND)
  }
  const { fields } = request.query
  return Response.json(workItemJson(item, fields?.split(",")))
}

/** Answer `request`, whose URL is `url`, from the state; 404 for a path the fake does not serve. */
function routeFakeAzureBoards(
  azure: FakeAzureBoardsState,
  request: FakeAzureRequest,
  url: URL,
): Response {
  const root = `/${azure.options.organization}/${azure.options.project}/_apis`
  const path = decodeURIComponent(url.pathname)
  if (!path.startsWith(`${root}/`)) {
    return failure(`the fake serves nothing at ${path}`, NOT_FOUND)
  }
  if (request.query["api-version"] !== AZURE_API_VERSION) {
    return failure(`the fake serves only api-version ${AZURE_API_VERSION}`)
  }
  const route = path.slice(root.length)
  const id = ITEM_PATH.exec(route)?.groups?.id
  if (route === "/wit/wiql" && request.method === "POST") {
    return wiql(azure, request)
  }
  if (route === "/wit/workitemsbatch" && request.method === "POST") {
    return batch(azure, request)
  }
  if (id !== undefined && request.method === "GET") {
    return readItem(azure, Number(id), request)
  }
  if (id !== undefined && request.method === "PATCH") {
    return update(azure, Number(id), request)
  }
  return failure(`the fake serves nothing at ${request.method} ${route}`, NOT_FOUND)
}

export { routeFakeAzureBoards }
