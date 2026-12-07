/** The in-memory state of the loopback Azure Boards of `fakeAzureBoards.ts`, the JSON it renders and the changes a test makes. */
import {
  ACCEPTANCE_CRITERIA_KEY,
  REPRO_STEPS_KEY,
  SYSTEM_ASSIGNED_TO_KEY,
  SYSTEM_DESCRIPTION_KEY,
  SYSTEM_ID_KEY,
  SYSTEM_ITERATION_PATH_KEY,
  SYSTEM_STATE_KEY,
  SYSTEM_TAGS_KEY,
  SYSTEM_TEAM_PROJECT_KEY,
  SYSTEM_TITLE_KEY,
  SYSTEM_WORK_ITEM_TYPE_KEY,
} from "../src/externalKeys.ts"

/** An account as a work item's assignee names it. */
interface FakeIdentity {
  readonly displayName: string
  readonly uniqueName: string
}

interface FakeWorkItem {
  readonly id: number
  title: string
  description?: string
  reproSteps?: string
  acceptanceCriteria?: string
  state: string
  tags: string[]
  /** An identity, or the older `Display Name <unique@name>` text; absent when unassigned. */
  assignedTo?: FakeIdentity | string
  iterationPath: string
  teamProject: string
  workItemType: string
  /** The history entries posted on the work item, as the HTML Azure keeps them as. */
  readonly history: string[]
  revision: number
}

/** A work item to add: its title, and any field that differs from the defaults. */
type FakeWorkItemInput = Partial<Omit<FakeWorkItem, "id" | "history" | "revision">> & {
  readonly title: string
}

interface FakeAzureBoardsOptions {
  readonly project: string
  readonly token: string
  /** The collection the project is under, the first segment of the path. */
  readonly organization?: string
  /** The states a work item may be moved to; a move to another is refused. */
  readonly states?: readonly string[]
}

/** The fake's state, shared with its routes. */
interface FakeAzureBoardsState {
  readonly options: Required<FakeAzureBoardsOptions>
  readonly items: Map<number, FakeWorkItem>
  readonly nextId: () => number
}

const DEFAULT_ORGANIZATION = "org"
const DEFAULT_STATES: readonly string[] = ["New", "Active", "Resolved", "Closed", "Done", "Removed"]
const FIRST_REVISION = 1

function fakeAzureBoardsState(options: FakeAzureBoardsOptions): FakeAzureBoardsState {
  let id = 0
  return {
    options: {
      project: options.project,
      token: options.token,
      organization: options.organization ?? DEFAULT_ORGANIZATION,
      states: options.states ?? DEFAULT_STATES,
    },
    items: new Map(),
    nextId: () => {
      id += 1
      return id
    },
  }
}

/** The work item `id`, or the failure naming what the fake lacks. */
function workItemOf(azure: FakeAzureBoardsState, id: number): FakeWorkItem {
  const found = azure.items.get(id)
  if (found === undefined) {
    throw new Error(`the fake Azure Boards holds no work item ${id}`)
  }
  return found
}

function identityJson(assigned: FakeIdentity | string): unknown {
  if (typeof assigned === "string") {
    return assigned
  }
  return {
    displayName: assigned.displayName,
    url: "https://spsprodcus1.vssps.visualstudio.com/fake",
    id: "00000000-0000-0000-0000-000000000001",
    uniqueName: assigned.uniqueName,
    imageUrl: "https://dev.azure.com/org/_apis/GraphProfile/MemberAvatars/fake",
    descriptor: "aad.fake",
  }
}

/** Every field the work item holds, by its wire name; a field that is empty is left out, as Azure does. */
function allFields(item: FakeWorkItem): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    [SYSTEM_ID_KEY]: item.id,
    [SYSTEM_TITLE_KEY]: item.title,
    [SYSTEM_STATE_KEY]: item.state,
    [SYSTEM_ITERATION_PATH_KEY]: item.iterationPath,
    [SYSTEM_TEAM_PROJECT_KEY]: item.teamProject,
    [SYSTEM_WORK_ITEM_TYPE_KEY]: item.workItemType,
  }
  const optional: [string, unknown][] = [
    [SYSTEM_DESCRIPTION_KEY, item.description],
    [REPRO_STEPS_KEY, item.reproSteps],
    [ACCEPTANCE_CRITERIA_KEY, item.acceptanceCriteria],
  ]
  for (const [key, value] of optional) {
    if (value !== undefined) {
      fields[key] = value
    }
  }
  if (item.tags.length > 0) {
    fields[SYSTEM_TAGS_KEY] = item.tags.join("; ")
  }
  if (item.assignedTo !== undefined) {
    fields[SYSTEM_ASSIGNED_TO_KEY] = identityJson(item.assignedTo)
  }
  return fields
}

/** The work item as Azure renders it with `requested` fields, or all when none are asked for. */
function workItemJson(
  item: FakeWorkItem,
  requested: readonly string[] | undefined,
): Record<string, unknown> {
  const all = allFields(item)
  let fields = all
  if (requested !== undefined) {
    fields = Object.fromEntries(Object.entries(all).filter(([key]) => requested.includes(key)))
  }
  return { id: item.id, rev: item.revision, fields }
}

/** The changes a test makes to the work items between calls. */
function workItemChanges(azure: FakeAzureBoardsState) {
  return {
    /** Add a work item (new, in the project, a task, in the project's root iteration) and answer its id. */
    addWorkItem: (input: FakeWorkItemInput): number => {
      const id = azure.nextId()
      azure.items.set(id, {
        id,
        state: "New",
        tags: [],
        iterationPath: azure.options.project,
        teamProject: azure.options.project,
        workItemType: "Task",
        history: [],
        revision: FIRST_REVISION,
        ...input,
      })
      return id
    },
    /** The live record of the work item `id`. */
    workItem: (id: number): FakeWorkItem => workItemOf(azure, id),
    setState: (id: number, state: string): void => {
      workItemOf(azure, id).state = state
    },
    /** Delete the work item, as someone does between a query and its batch. */
    remove: (id: number): void => {
      workItemOf(azure, id)
      azure.items.delete(id)
    },
  }
}

export type { FakeAzureBoardsOptions, FakeAzureBoardsState, FakeIdentity, FakeWorkItem }
export { fakeAzureBoardsState, workItemChanges, workItemJson, workItemOf }
