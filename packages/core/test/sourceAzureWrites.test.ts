import { expect, test } from "bun:test"
import { AZURE_API_VERSION } from "../src/azureApi.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { CONTENT_TYPE_HEADER, SYSTEM_HISTORY_KEY, SYSTEM_STATE_KEY } from "../src/externalKeys.ts"
import { azureSource } from "../src/sourceAzure.ts"
import { FAKE_AZURE_BOARDS_LIMITS } from "./fakeAzureBoards.ts"
import { rejectionOf } from "./httpServer.ts"
import {
  itemOf,
  MAKINA,
  methods,
  PROJECT,
  sourceOf,
  TOKEN,
  withAzure,
} from "./sourceAzureFixture.ts"

const JSON_PATCH = "application/json-patch+json"
/** The requests the marks of the first test send in all. */
const MARK_REQUESTS = 6
/** A work item number the reference is written for. */
const REFERENCED = 42

test("comment adds one history entry, escaped, as a JSON Patch, with nothing added to the text", async () => {
  await withAzure(async (azure) => {
    const id = azure.addWorkItem({ title: "Add a widget", tags: ["makina"] })
    await sourceOf(azure).comment(itemOf(id), 'Blocked:\r\nneeds a < b & "c"\n\n@ada')
    expect(azure.workItem(id).history).toEqual([
      "Blocked:<br>needs a &lt; b &amp; &quot;c&quot;<br><br>@ada",
    ])
    const [request] = azure.requests
    expect(request?.method).toBe("PATCH")
    expect(request?.headers.get(CONTENT_TYPE_HEADER)).toBe(JSON_PATCH)
    expect(request?.body).toEqual([
      {
        op: "add",
        path: `/fields/${SYSTEM_HISTORY_KEY}`,
        value: "Blocked:<br>needs a &lt; b &amp; &quot;c&quot;<br><br>@ada",
      },
    ])
    expect(azure.workItem(id).state).toBe("New")
  })
})

test("mark moves the work item to the state the settings name, and sends nothing when it is there or none is named", async () => {
  await withAzure(async (azure) => {
    const id = azure.addWorkItem({ title: "Add a widget", tags: ["makina"] })
    const source = sourceOf(azure, { ...MAKINA, started: "Active", done: "Closed" })
    await source.mark(itemOf(id), "started")
    expect(azure.workItem(id).state).toBe("Active")
    await source.mark(itemOf(id), "started")
    expect(methods(azure)).toEqual(["GET", "PATCH", "GET"])
    expect(azure.requests[1]?.body).toEqual([
      { op: "add", path: `/fields/${SYSTEM_STATE_KEY}`, value: "Active" },
    ])
    expect(azure.requests[0]?.query).toEqual({
      fields: SYSTEM_STATE_KEY,
      "api-version": AZURE_API_VERSION,
    })
    await source.mark(itemOf(id), "done")
    expect(azure.workItem(id).state).toBe("Closed")
    await source.mark(itemOf(id), "done")
    expect(azure.requests).toHaveLength(MARK_REQUESTS)
    const sent = azure.requests.length
    await sourceOf(azure).mark(itemOf(id), "started")
    await sourceOf(azure, { ...MAKINA, started: "Active" }).mark(itemOf(id), "done")
    expect(azure.requests).toHaveLength(sent)
  })
})

test("a state is compared without regard to case", async () => {
  await withAzure(async (azure) => {
    const id = azure.addWorkItem({ title: "Add a widget", state: "Closed" })
    await sourceOf(azure, { ...MAKINA, done: "closed" }).mark(itemOf(id), "done")
    expect(methods(azure)).toEqual(["GET"])
  })
})

test("a state the service refuses fails with its refusal and leaves the work item as it was", async () => {
  await withAzure(async (azure) => {
    const id = azure.addWorkItem({ title: "Add a widget", state: "New" })
    const failure = await rejectionOf(
      sourceOf(azure, { ...MAKINA, started: "Doing" }).mark(itemOf(id), "started"),
      "mark",
    )
    expect(errorMessage(failure)).toContain("TF401347")
    expect(azure.workItem(id).state).toBe("New")
    expect(azure.workItem(id).history).toEqual([])
  })
})

test("a wrong token fails the listing, and a comment is not applied", async () => {
  await withAzure(async (azure) => {
    const id = azure.addWorkItem({ title: "Add a widget", tags: ["makina"] })
    const source = azureSource(
      { ...azure.connection, token: "wrong" },
      MAKINA,
      FAKE_AZURE_BOARDS_LIMITS,
    )
    expect(errorMessage(await rejectionOf(source.items(), "items"))).toContain("401")
    await rejectionOf(source.comment(itemOf(id), "x"), "comment")
    expect(azure.workItem(id).history).toEqual([])
  })
})

test("reference is the work item's number, and the source is named Azure DevOps", async () => {
  await withAzure((azure) => {
    expect(sourceOf(azure).reference(itemOf(REFERENCED))).toBe(`#${REFERENCED}`)
    expect(sourceOf(azure).name).toBe("Azure DevOps")
    return Promise.resolve()
  })
})

test("an item key that is not a work item id is refused and nothing is sent", async () => {
  await withAzure(async (azure) => {
    const source = sourceOf(azure, { ...MAKINA, started: "Active" })
    const keys = ["", "0", "07", "1/../2", "ABC-1", "1e3"]
    const failures = await Promise.all(
      keys.map(async (key) => {
        const item = { ...itemOf(1), key }
        const reference = Promise.resolve().then(() => source.reference(item))
        return [
          errorMessage(await rejectionOf(source.comment(item, "x"), "comment")),
          errorMessage(await rejectionOf(source.mark(item, "started"), "mark")),
          errorMessage(await rejectionOf(reference, "reference")),
        ]
      }),
    )
    expect(failures).toEqual(
      keys.map((key) => {
        const refusal = `refused: the Azure DevOps work item key "${key}" is not a work item id`
        return [refusal, refusal, refusal]
      }),
    )
    expect(azure.requests).toEqual([])
  })
})

test("a filter that cannot be asked for is refused before any request", () => {
  const connection = { apiUrl: "https://dev.azure.com/org", project: PROJECT, token: TOKEN }
  expect(() => azureSource(connection, { labels: ["a,b"] })).toThrow(
    'refused: the Azure DevOps issue label "a,b" must be one non-empty label without a comma',
  )
  expect(() => azureSource(connection, { labels: [] })).toThrow(
    "refused: a Azure DevOps source needs a label, an assignee or a milestone to select issues by, since anyone who may open an issue chooses its title",
  )
})

test("a condition with a control character is refused before any request", () => {
  const connection = { apiUrl: "https://dev.azure.com/org", project: PROJECT, token: TOKEN }
  const refuse = (what: string) =>
    `refused: the Azure DevOps ${what} holds a control character, which a query cannot carry`
  expect(() => azureSource(connection, { labels: ["a\nb"] })).toThrow(refuse("tag"))
  expect(() => azureSource(connection, { labels: [], assignee: "a\u0000b" })).toThrow(
    refuse("assignee"),
  )
  expect(() => azureSource(connection, { labels: [], milestone: "a\tb" })).toThrow(
    refuse("iteration path"),
  )
  expect(() => azureSource(connection, { ...MAKINA, done: "a\u0007b" })).toThrow(refuse("state"))
})
