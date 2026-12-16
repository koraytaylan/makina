/**
 * The work source port: what intake needs from a tracker whose items are the work itself. An item
 * is read, never planned: it becomes one plan, and each of its open sub-items one task of it. The
 * `plans` source has no adapter, because its work is the plan records themselves.
 */

import { createHash } from "node:crypto"
import { printableStart } from "./excerpt.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { frameRecord } from "./snapshotEntries.ts"
import type { SourceSettings } from "./types.ts"

/** The namespace of an item key, independent of credentials and selection filters. */
interface TrackerTarget {
  readonly source: SourceSettings["kind"]
  readonly tracker: string
}

/** The resolved destination a person confirms, independent of tracker-provided links and titles. */
interface TrackerDestination extends TrackerTarget {
  readonly location: string
}

const SERVICE_LABELS = {
  github: "GitHub",
  gitlab: "GitLab",
  azure: "Azure DevOps",
  jira: "Jira",
} as const
const LOCATION_CHARACTERS = 200

function trackerDestination(
  source: TrackerTarget["source"],
  endpoint: string,
  project: string,
): TrackerDestination {
  const { origin, pathname } = new URL(endpoint)
  return {
    ...trackerTarget(source, endpoint, project),
    location: printableStart(
      `${SERVICE_LABELS[source]} ${project} at ${origin}${pathname}`,
      LOCATION_CHARACTERS,
    ),
  }
}

/** Use the resolved API endpoint, including the installation path, never a returned item's web link. */
function trackerTarget(
  source: TrackerTarget["source"],
  endpoint: string,
  project: string,
): TrackerTarget {
  const hash = createHash("sha256")
  frameRecord(hash, source)
  frameRecord(hash, new URL(endpoint).href)
  frameRecord(hash, project.toLowerCase())
  return { source, tracker: hash.digest("hex") }
}

/**
 * One sub-item of an item, such as a GitHub sub-issue: part of what its item asks for, read with it
 * as one task and closed with it. Its title, body and comments are untrusted text.
 */
interface WorkItemPart {
  /** The part's stable key in its tracker, as an item's is. */
  readonly key: string
  /** The part's own title. */
  readonly title: string
  /** The description as plain text; empty for a part without one and for a closed part. */
  readonly body: string
  readonly url: string
  /** Whether the part is still open: only an open part is work, and only it is closed with its item. */
  readonly open: boolean
  /**
   * The comments on the part that its source trusts, oldest first, each bounded. Absent until the
   * item is read whole ({@link WorkSource.read}), and for a part without any.
   */
  readonly comments?: readonly string[]
  /**
   * The keys of the other open parts of the same item that the tracker says this part waits for.
   * Absent until the item is read whole, and for a part that waits for none.
   */
  readonly blockedBy?: readonly string[]
}

/** One admitted open item of a tracker. Its title, body and comments are untrusted text. */
interface WorkItem {
  /** The item's stable key in its tracker: an issue number or a ticket key such as `ABC-123`. */
  readonly key: string
  readonly title: string
  /** The description as plain text; empty when the item has none. */
  readonly body: string
  readonly url: string
  /** The item's sub-items, in the tracker's order; absent for an item without any. */
  readonly parts?: readonly WorkItemPart[]
  /**
   * The comments on the item that its source trusts, oldest first, each bounded. Absent until the
   * item is read whole ({@link WorkSource.read}), and for an item without any.
   */
  readonly comments?: readonly string[]
  /**
   * Why the item cannot be worked whole as its tracker holds it, such as an open sub-item that has
   * sub-items of its own. Intake blocks such an item with this cause and never works a part of it.
   */
  readonly refusal?: string
}

/** What the tracker is told about an item: work began, or the work is merged or landed. */
type ItemMark = "started" | "done"

/** Jira and Azure apply a completion transition only when the source names one. */
function sourceSkipsCompletion(source: SourceSettings | undefined): boolean {
  return (source?.kind === "jira" || source?.kind === "azure") && source.done === undefined
}

/** The source confirmed inconsistent data for this item alone. Other requests can proceed. */
class ItemRetrievalError extends HttpRequestError {
  constructor(service: string, message: string) {
    super(service, "malformed", message)
  }
}

/** Options controlling how much detail {@link WorkSource.items} fetches for each item. */
interface WorkItemsOptions {
  /** Restrict selection to this key at the tracker, even beyond the queue's page cap. */
  readonly only?: string | undefined
  /** Whether to fetch sub-issues (`parts`) for each selected item; defaults to `true`. */
  readonly includeParts?: boolean
}

/** One tracker's admitted items. Every operation honors `signal` and never returns unvalidated data. */
interface WorkSource {
  readonly target: TrackerTarget
  /** The service's name as a person reads it. */
  readonly name: "GitHub" | "GitLab" | "Azure DevOps" | "Jira"
  /** The open items the configured gate admits, oldest first, within the client's page cap. */
  readonly items: (signal?: AbortSignal, options?: WorkItemsOptions) => Promise<readonly WorkItem[]>
  /**
   * `item` read whole, the one time it is taken: with the trusted comments on it and on each of its
   * open parts, and with what each open part waits for. `own` holds the ids of the comments makina
   * posted, which are never read back as a person's. Absent where a tracker's comments are not
   * read: the item is then worked from its title and description alone.
   */
  readonly read?: (
    item: WorkItem,
    own: readonly string[],
    signal?: AbortSignal,
  ) => Promise<WorkItem>
  /** Adds sub-items to a shallow listing, or returns undefined if a refresh drops the item. */
  readonly withParts?: (item: WorkItem, signal?: AbortSignal) => Promise<WorkItem | undefined>
  /**
   * Post `text` on the item with nothing added to it. Resolves with the id of the comment it
   * became, for {@link WorkSource.read}'s `own`; undefined where the tracker gives none.
   */
  readonly comment: (
    item: WorkItem,
    text: string,
    signal?: AbortSignal,
  ) => Promise<string | undefined>
  /** Apply the mark where the tracker has one configured or built in; otherwise do nothing. */
  readonly mark: (item: WorkItem, mark: ItemMark, signal?: AbortSignal) => Promise<void>
}

export type {
  ItemMark,
  TrackerDestination,
  TrackerTarget,
  WorkItem,
  WorkItemPart,
  WorkItemsOptions,
  WorkSource,
}
export {
  ItemRetrievalError,
  SERVICE_LABELS,
  sourceSkipsCompletion,
  trackerDestination,
  trackerTarget,
}
