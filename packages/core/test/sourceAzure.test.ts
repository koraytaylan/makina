import { expect, test } from "bun:test"
import { AZURE_API_VERSION } from "../src/azureApi.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { AUTHORIZATION_HEADER } from "../src/externalKeys.ts"
import { basicAuthorization } from "../src/serviceToken.ts"
import { rejectionOf } from "./httpServer.ts"
import { MAKINA, methods, sourceOf, TOKEN, titles, withAzure } from "./sourceAzureFixture.ts"

/** More work items than one batch holds, and the batches that read them. */
const MANY_ITEMS = 450
const BATCH_SIZE = 200
const LAST_BATCH = 50
const BATCH_SIZES = [BATCH_SIZE, BATCH_SIZE, LAST_BATCH]
/** The most work items one listing answers. */
const LISTING_CAP = 1000
/** The work items the widening service lists, which are all the fake holds. */
const HELD_COUNT = 6
const HELD_ITEMS = Array.from({ length: HELD_COUNT }, (_, index) => ({ id: index + 1 }))

test("items are the open tagged work items, oldest first, keyed by id, with their web address", async () => {
  await withAzure(async (azure) => {
    const first = azure.addWorkItem({
      title: "Add a widget",
      description: "<p>Make it blue.</p>",
      tags: ["makina"],
    })
    azure.addWorkItem({ title: "Untagged", tags: ["bug"] })
    azure.addWorkItem({ title: "Closed", tags: ["makina"], state: "Closed" })
    azure.addWorkItem({ title: "No body", tags: ["bug", "makina"] })
    azure.addWorkItem({ title: "Third", tags: ["makina"], state: "Active" })
    const items = await sourceOf(azure).items()
    expect(items.map((item) => item.title)).toEqual(["Add a widget", "No body", "Third"])
    expect(items[0]).toEqual({
      key: String(first),
      title: "Add a widget",
      body: "Make it blue.",
      url: `${azure.connection.apiUrl}/Widgets%20Team/_workitems/edit/${first}`,
    })
    expect(items[1]?.body).toBe("")
  })
})

test("the query is the project's open work items by every condition, and every request carries the token", async () => {
  await withAzure(async (azure) => {
    azure.addWorkItem({
      title: "Mine",
      tags: ["makina", "O'Neil"],
      assignedTo: { displayName: "Ada", uniqueName: "ada@example.com" },
      iterationPath: "Widgets Team\\Sprint 1",
    })
    const settings = {
      labels: ["makina", "O'Neil"],
      assignee: "ada@example.com",
      milestone: "Widgets Team\\Sprint 1",
      done: "Shipped",
    }
    expect(await titles(azure, settings)).toEqual(["Mine"])
    const [listing, batch] = azure.requests
    expect(listing?.method).toBe("POST")
    expect(listing?.query).toEqual({ $top: "1001", "api-version": AZURE_API_VERSION })
    expect(listing?.body).toEqual({
      query: [
        "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project",
        "AND [System.State] NOT IN ('Done','Closed','Removed','Resolved','Shipped')",
        "AND [System.Tags] CONTAINS 'makina' AND [System.Tags] CONTAINS 'O''Neil'",
        "AND [System.AssignedTo] = 'ada@example.com'",
        "AND [System.IterationPath] = 'Widgets Team\\Sprint 1'",
        "ORDER BY [System.CreatedDate] ASC",
      ].join(" "),
    })
    expect(batch?.path).toEndWith("/Widgets%20Team/_apis/wit/workitemsbatch")
    expect(batch?.body).toMatchObject({ ids: [1], errorPolicy: "omit" })
    const credential = basicAuthorization("", TOKEN)
    expect(azure.requests.map((request) => request.headers.get(AUTHORIZATION_HEADER))).toEqual([
      credential,
      credential,
    ])
  })
})

test("a tag matches whole and without regard to case, though the service matches a part of it", async () => {
  await withAzure(async (azure) => {
    azure.addWorkItem({ title: "Longer tag", tags: ["makina-later"] })
    azure.addWorkItem({ title: "Other case", tags: ["bug", "MAKINA"] })
    azure.addWorkItem({ title: "Both", tags: ["makina", "ready"] })
    azure.addWorkItem({ title: "One only", tags: ["ready"] })
    expect(await titles(azure, MAKINA)).toEqual(["Other case", "Both"])
    expect(await titles(azure, { labels: ["makina", "ready"] })).toEqual(["Both"])
  })
})

test("an assignee alone is asked for by sign-in name and matches that name, not a display name", async () => {
  await withAzure(async (azure) => {
    azure.addWorkItem({
      title: "Mine",
      assignedTo: { displayName: "Ada", uniqueName: "Ada@Example.com" },
    })
    azure.addWorkItem({ title: "Older form", assignedTo: "Ada Lovelace <ada@example.com>" })
    azure.addWorkItem({
      title: "Named like it",
      assignedTo: { displayName: "ada@example.com", uniqueName: "eve@example.com" },
    })
    azure.addWorkItem({
      title: "Theirs",
      assignedTo: { displayName: "Bo", uniqueName: "bo@example.com" },
    })
    azure.addWorkItem({ title: "Unassigned" })
    expect(await titles(azure, { labels: [], assignee: "ada@example.com" })).toEqual([
      "Mine",
      "Older form",
    ])
  })
})

test("a milestone alone is an exact iteration path and a title narrows by its text, case ignored", async () => {
  await withAzure(async (azure) => {
    azure.addWorkItem({
      title: "Fix billing totals",
      iterationPath: "Widgets Team\\Sprint 1",
      tags: ["makina"],
    })
    azure.addWorkItem({ title: "Payroll", iterationPath: "Widgets Team\\Sprint 1" })
    azure.addWorkItem({ title: "Later", iterationPath: "Widgets Team\\Sprint 1\\Week 2" })
    azure.addWorkItem({ title: "None" })
    const milestone = "Widgets Team\\Sprint 1"
    expect(await titles(azure, { labels: [], milestone })).toEqual([
      "Fix billing totals",
      "Payroll",
    ])
    expect(await titles(azure, { labels: [], milestone, title: "BILLING" })).toEqual([
      "Fix billing totals",
    ])
  })
})

test("a service that answers more than it was asked for widens nothing", async () => {
  await withAzure(async (azure) => {
    azure.addWorkItem({ title: "Wanted", tags: ["makina"] })
    azure.addWorkItem({ title: "Untagged", tags: ["bug"] })
    azure.addWorkItem({ title: "Closed", tags: ["makina"], state: "Closed" })
    azure.addWorkItem({ title: "Shipped", tags: ["makina"], state: "shipped" })
    azure.addWorkItem({ title: "Other project", tags: ["makina"], teamProject: "Elsewhere" })
    azure.addWorkItem({
      title: "Our project, other case",
      tags: ["makina"],
      teamProject: "WIDGETS TEAM",
    })
    azure.intercept((request) => {
      if (request.path.endsWith("/wit/wiql")) {
        return Response.json({ workItems: HELD_ITEMS })
      }
    })
    expect(await titles(azure, { ...MAKINA, done: "Shipped" })).toEqual([
      "Wanted",
      "Our project, other case",
    ])
  })
})

test("more than a thousand listed work items fail and read none of them", async () => {
  await withAzure(async (azure) => {
    azure.intercept(() => {
      const workItems = Array.from({ length: LISTING_CAP + 1 }, (_, index) => ({ id: index + 1 }))
      return Response.json({ workItems })
    })
    const failure = await rejectionOf(sourceOf(azure).items(), "items")
    expect(errorMessage(failure)).toBe(
      "Azure DevOps answered the work items the source's filter selects with more than 1000 work items",
    )
    expect(methods(azure)).toEqual(["POST"])
  })
})

test("work items are read in batches of 200 and keep the query's order across them", async () => {
  await withAzure(async (azure) => {
    for (let index = 1; index <= MANY_ITEMS; index += 1) {
      azure.addWorkItem({ title: `Item ${index}`, tags: ["makina"] })
    }
    const items = await sourceOf(azure).items()
    expect(items.map((item) => item.key)).toEqual(
      Array.from({ length: MANY_ITEMS }, (_, index) => String(index + 1)),
    )
    const sizes = azure.requests
      .filter((request) => request.path.endsWith("/wit/workitemsbatch"))
      .map((request) => (request.body as { ids: number[] }).ids.length)
    expect(sizes).toEqual(BATCH_SIZES)
  })
})

test("a work item deleted since the query ran is left out", async () => {
  await withAzure(async (azure) => {
    azure.addWorkItem({ title: "Stays", tags: ["makina"] })
    const gone = azure.addWorkItem({ title: "Deleted", tags: ["makina"] })
    azure.addWorkItem({ title: "Also stays", tags: ["makina"] })
    azure.intercept((request) => {
      if (request.path.endsWith("/wit/workitemsbatch")) {
        azure.remove(gone)
      }
    })
    expect(await titles(azure, MAKINA)).toEqual(["Stays", "Also stays"])
  })
})

test("a named work item reads a single id and still checks tags and state", () =>
  withAzure(async (azure) => {
    const source = sourceOf(azure)
    const ignored = azure.addWorkItem({ title: "Other", tags: ["makina-other"] })
    const done = azure.addWorkItem({ title: "Done", tags: ["makina"], state: "Closed" })
    const id = azure.addWorkItem({ title: "Selected", tags: ["makina"] })
    const named = (key: number) => source.items(undefined, { only: String(key) })
    expect((await named(id)).map((item) => item.title)).toEqual(["Selected"])
    expect(azure.requests.map((request) => request.body)).toEqual([
      expect.objectContaining({ ids: [id] }),
    ])
    expect(await named(ignored)).toEqual([])
    expect(await named(done)).toEqual([])
  }))
