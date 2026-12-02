/**
 * The work source port: what intake needs from a tracker whose items are objectives to plan. The
 * `plans` source has no adapter, because its work is the plan records themselves.
 */

/** One admitted open item of a tracker. Its title and body are untrusted text. */
interface WorkItem {
  /** The item's stable key in its tracker: an issue number or a ticket key such as `ABC-123`. */
  readonly key: string
  readonly title: string
  /** The description as plain text; empty when the item has none. */
  readonly body: string
  readonly url: string
}

/** What the tracker is told about an item: work began, or the work is merged or landed. */
type ItemMark = "started" | "done"

/** One tracker's admitted items. Every operation honors `signal` and never returns unvalidated data. */
interface WorkSource {
  /** The service's name as a person reads it. */
  readonly name: "GitHub" | "GitLab" | "Jira"
  /** The open items the configured gate admits, oldest first, within the client's page cap. */
  readonly items: (signal?: AbortSignal) => Promise<readonly WorkItem[]>
  readonly comment: (item: WorkItem, text: string, signal?: AbortSignal) => Promise<void>
  /** Apply the mark where the tracker has one configured or built in; otherwise do nothing. */
  readonly mark: (item: WorkItem, mark: ItemMark, signal?: AbortSignal) => Promise<void>
  /** The text a request's body carries so its forge links the item, and closes it where it can. */
  readonly reference: (item: WorkItem) => string
}

export type { ItemMark, WorkItem, WorkSource }
