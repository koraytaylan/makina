import { expect, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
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
} from "../src/externalKeys.ts"
import { mapSequentially } from "../src/sequential.ts"
import type { FakeAzureBoards } from "./fakeAzureBoards.ts"
import { rejectionOf } from "./httpServer.ts"
import { itemOf, MAKINA, PROJECT, sourceOf, withAzure } from "./sourceAzureFixture.ts"

const LISTING = "Azure DevOps answered the work items the source's filter selects"
/** A work item the fake holds, which the replies below stand in for. */
const LISTED = { id: 1 }
const OTHER_ID = 2

/** The fields of a well-formed work item, with `changes` applied. */
function fieldsWith(changes: Record<string, unknown>): Record<string, unknown> {
  return {
    [SYSTEM_TITLE_KEY]: "Add a widget",
    [SYSTEM_STATE_KEY]: "New",
    [SYSTEM_ITERATION_PATH_KEY]: PROJECT,
    [SYSTEM_TEAM_PROJECT_KEY]: PROJECT,
    [SYSTEM_TAGS_KEY]: "makina",
    ...changes,
  }
}

function workItem(changes: Record<string, unknown>): unknown {
  return { id: LISTED.id, fields: fieldsWith(changes) }
}

/** Answer the listing with `listed` and the batch with `batch`, whatever the fake holds. */
function reply(azure: FakeAzureBoards, listed: unknown, batch: unknown): void {
  azure.intercept((request) => {
    if (request.path.endsWith("/wit/wiql")) {
      return Response.json(listed)
    }
    return Response.json(batch)
  })
}

/** Whether any request the fake received changed something. */
function changedSomething(azure: FakeAzureBoards): boolean {
  return azure.requests.some((request) => request.method === "PATCH")
}

async function failureOf(azure: FakeAzureBoards): Promise<string> {
  return errorMessage(await rejectionOf(sourceOf(azure).items(), "items"))
}

test("a malformed listing names what it lacks and no work item is read", async () => {
  const cases: [unknown, string][] = [
    ["listing", "without a list of work items"],
    [{}, "without a list of work items"],
    [{ workItems: "x" }, "without a list of work items"],
    [{ workItems: [{}] }, "with a listed work item that has no id"],
    [{ workItems: [{ id: "1" }] }, "with a listed work item that has no id"],
    [{ workItems: [LISTED, LISTED] }, "with a work item listed twice"],
  ]
  await withAzure(async (azure) => {
    const messages = await mapSequentially(cases, ([listed]) => {
      reply(azure, listed, {})
      return failureOf(azure)
    })
    expect(messages).toEqual(cases.map(([, what]) => `${LISTING} ${what}`))
    expect(azure.requests).toHaveLength(cases.length)
    expect(changedSomething(azure)).toBe(false)
  })
})

test("a malformed batch names what it lacks", async () => {
  const cases: [unknown, string][] = [
    ["batch", "with a page that is not a list"],
    [{ value: "x" }, "with a page that is not a list"],
    [{ value: ["x"] }, "with something other than a work item"],
    [{ value: [{ ...(workItem({}) as object), id: 0 }] }, "without a work item id"],
    [{ value: [{ id: 1 }] }, "without a work item's fields"],
    [{ value: [workItem({ [SYSTEM_TITLE_KEY]: null })] }, "without a work item title"],
    [{ value: [workItem({ [SYSTEM_STATE_KEY]: 1 })] }, "without a work item state"],
    [
      { value: [workItem({ [SYSTEM_ITERATION_PATH_KEY]: null })] },
      "without a work item iteration path",
    ],
    [
      { value: [workItem({ [SYSTEM_TEAM_PROJECT_KEY]: undefined })] },
      "without a work item project",
    ],
    [{ value: [workItem({ [SYSTEM_DESCRIPTION_KEY]: 5 })] }, "with a description that is not text"],
    [{ value: [workItem({ [REPRO_STEPS_KEY]: 5 })] }, "with repro steps that is not text"],
    [
      { value: [workItem({ [ACCEPTANCE_CRITERIA_KEY]: {} })] },
      "with acceptance criteria that is not text",
    ],
    [{ value: [workItem({ [SYSTEM_TAGS_KEY]: ["makina"] })] }, "with the tags that is not text"],
    [
      { value: [workItem({ [SYSTEM_ASSIGNED_TO_KEY]: "Ada" })] },
      "with an assignee that names no account",
    ],
    [
      { value: [workItem({ [SYSTEM_ASSIGNED_TO_KEY]: 5 })] },
      "with an assignee that is not an identity",
    ],
    [
      { value: [workItem({ [SYSTEM_ASSIGNED_TO_KEY]: { displayName: "Ada" } })] },
      "without an assignee's sign-in name (uniqueName)",
    ],
    [
      { value: [workItem({ [SYSTEM_ASSIGNED_TO_KEY]: { uniqueName: " " } })] },
      "without an assignee's sign-in name (uniqueName)",
    ],
    [
      { value: [{ ...(workItem({}) as object), id: OTHER_ID }] },
      "with work item 2, which the query did not list",
    ],
    [{ value: [workItem({}), workItem({})] }, "with work item 1 twice"],
  ]
  await withAzure(async (azure) => {
    const messages = await mapSequentially(cases, ([batch]) => {
      reply(azure, { workItems: [LISTED] }, batch)
      return failureOf(azure)
    })
    expect(messages).toEqual(cases.map(([, what]) => `${LISTING} ${what}`))
    expect(changedSomething(azure)).toBe(false)
  })
})

test("a well-formed work item with every optional field absent is taken", async () => {
  await withAzure(async (azure) => {
    reply(azure, { workItems: [LISTED] }, { count: 1, value: [workItem({})] })
    const items = await sourceOf(azure, MAKINA).items()
    expect(items.map((item) => item.title)).toEqual(["Add a widget"])
    expect(items[0]?.body).toBe("")
  })
})

test("a reply that is not the state of the work item fails the mark and sends nothing more", async () => {
  const cases: [unknown, string][] = [
    ["state", "without fields"],
    [{}, "without fields"],
    [{ fields: {} }, "without a state"],
    [{ fields: { [SYSTEM_STATE_KEY]: 5 } }, "without a state"],
  ]
  await withAzure(async (azure) => {
    const id = azure.addWorkItem({ title: "Add a widget" })
    const source = sourceOf(azure, { ...MAKINA, started: "Active" })
    const messages = await mapSequentially(cases, async ([state]) => {
      azure.intercept(() => Response.json(state))
      return errorMessage(await rejectionOf(source.mark(itemOf(id), "started"), "mark"))
    })
    expect(messages).toEqual(
      cases.map(([, what]) => `Azure DevOps answered the state of work item ${id} ${what}`),
    )
    expect(changedSomething(azure)).toBe(false)
    expect(azure.workItem(id).state).toBe("New")
  })
})
