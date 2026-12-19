/**
 * The Jira work source, on Jira Cloud and Jira Data Center: the issues a JQL filter admits, a comment on
 * one, and the workflow transitions the settings name for work started and work done.
 */
import { printableExcerpt } from "./excerpt.ts"
import type { HttpLimits } from "./httpClient.ts"
import {
  issueKey,
  JIRA_SERVICE,
  type JiraConnection,
  type JiraContext,
  jiraCall,
  jiraContext,
  listOf,
  recordOf,
  textOf,
} from "./jiraApi.ts"
import { searchIssues } from "./jiraSearch.ts"
import { sha256Hex } from "./sha256.ts"
import { type ItemMark, trackerTarget, type WorkItem, type WorkSource } from "./workSource.ts"

/** What the Jira source admits and how it marks an item; `started` and `done` name workflow transitions. */
interface JiraSourceSettings {
  readonly jql: string
  readonly started?: string
  readonly done?: string
}

/** One transition an issue offers. */
interface Transition {
  readonly id: string
  readonly name: string
}

/** Cap on one name Jira gave, quoted in a failure. */
const MAX_QUOTED_NAME_CHARACTERS = 80
/** Cap on the list of available transition names quoted in a failure. */
const MAX_QUOTED_NAMES_CHARACTERS = 600
const SCAN_CURSORS = { cloud: "token", datacenter: "offset" } as const

/** Whether two workflow names are the same, ignoring case and surrounding whitespace. */
function sameName(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase()
}

function quotedName(name: string): string {
  return `"${printableExcerpt(name, MAX_QUOTED_NAME_CHARACTERS)}"`
}

/** The transitions issue `key` offers now. */
async function availableTransitions(
  context: JiraContext,
  key: string,
  signal: AbortSignal | undefined,
): Promise<readonly Transition[]> {
  const operation = `the transitions of ${key}`
  const reply = recordOf(
    await jiraCall(context, "GET", `/issue/${key}/transitions`, { signal }),
    operation,
    "a reply",
  )
  return listOf(reply.transitions, operation, "transitions").map((value, index) => {
    const transition = recordOf(value, operation, `transitions[${index}]`)
    return {
      id: textOf(transition.id, operation, `transitions[${index}].id`),
      name: textOf(transition.name, operation, `transitions[${index}].name`),
    }
  })
}

/** The name of the status issue `key` is in now. */
async function currentStatus(
  context: JiraContext,
  key: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  const operation = `the status of ${key}`
  const query = { fields: "status" }
  const issue = recordOf(
    await jiraCall(context, "GET", `/issue/${key}`, { query, signal }),
    operation,
    "a reply",
  )
  const fields = recordOf(issue.fields, operation, "fields")
  const status = recordOf(fields.status, operation, "fields.status")
  return textOf(status.name, operation, "fields.status.name")
}

/**
 * Apply the transition named `wanted` (ignoring case) to issue `key`. When the issue offers none by that
 * name and its status already has that name, the work was already moved and nothing is sent; otherwise it
 * fails naming the issue, the transition and the names on offer.
 */
async function applyTransition(
  context: JiraContext,
  key: string,
  wanted: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const transitions = await availableTransitions(context, key, signal)
  const match = transitions.find((transition) => sameName(transition.name, wanted))
  if (match !== undefined) {
    const body = { transition: { id: match.id } }
    await jiraCall(context, "POST", `/issue/${key}/transitions`, { body, signal })
    return
  }
  const status = await currentStatus(context, key, signal)
  if (sameName(status, wanted)) {
    return
  }
  let offered = "it offers no transition"
  if (transitions.length > 0) {
    const names = transitions.map((transition) => quotedName(transition.name)).join(", ")
    offered = `it offers ${printableExcerpt(names, MAX_QUOTED_NAMES_CHARACTERS)}`
  }
  throw new Error(
    `the Jira issue ${key} cannot take the transition ${quotedName(wanted)}: ${offered}, and its status is ${quotedName(status)}`,
  )
}

/** The transition the settings name for `mark`, or undefined when none is set. */
function markTransition(settings: JiraSourceSettings, mark: ItemMark): string | undefined {
  if (mark === "started") {
    return settings.started
  }
  return settings.done
}

/**
 * The work source over Jira issues `settings.jql` selects, oldest first by creation unless the query
 * orders them itself. Refused when a Cloud connection has no account email.
 */
function jiraSource(
  connection: JiraConnection,
  settings: JiraSourceSettings,
  limits?: HttpLimits,
): WorkSource {
  const context = jiraContext(connection, limits)
  return {
    target: trackerTarget("jira", connection.site, connection.deployment),
    scanKey: sha256Hex(settings.jql),
    scanCursor: SCAN_CURSORS[connection.deployment],
    name: JIRA_SERVICE,
    items: (signal, options = {}) => searchIssues(context, settings.jql, signal, options),
    comment: async (item: WorkItem, text: string, signal?: AbortSignal) => {
      const path = `/issue/${issueKey(item.key)}/comment`
      await jiraCall(context, "POST", path, { body: { body: text }, signal })
    },
    mark: async (item: WorkItem, mark: ItemMark, signal?: AbortSignal) => {
      const wanted = markTransition(settings, mark)
      if (wanted !== undefined) {
        await applyTransition(context, issueKey(item.key), wanted, signal)
      }
    },
  }
}

export type { JiraSourceSettings }
export { jiraSource }
