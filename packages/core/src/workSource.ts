/**
 * The work source port: what intake needs from a tracker whose items are objectives to plan. The
 * `plans` source has no adapter, because its work is the plan records themselves.
 */

/**
 * One sub-item of an item, such as a GitHub sub-issue: part of what its item asks for, planned with
 * it and closed with it. Its title and body are untrusted text.
 */
interface WorkItemPart {
  /** The part's stable key in its tracker, as an item's is. */
  readonly key: string
  /** Empty for a closed part the source does not trust. */
  readonly title: string
  /** The description as plain text; empty for a part without one and for a closed part. */
  readonly body: string
  readonly url: string
  /** Whether the part is still open: only an open part is work, and only it is closed with its item. */
  readonly open: boolean
}

/** One admitted open item of a tracker. Its title and body are untrusted text. */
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
   * Why the item cannot be planned whole as its tracker holds it, such as a sub-item the source does
   * not trust. Intake blocks such an item with this cause and never plans a part of it.
   */
  readonly refusal?: string
}

/** What the tracker is told about an item: work began, or the work is merged or landed. */
type ItemMark = "started" | "done"

/** One tracker's admitted items. Every operation honors `signal` and never returns unvalidated data. */
interface WorkSource {
  /** The service's name as a person reads it. */
  readonly name: "GitHub" | "GitLab" | "Azure DevOps" | "Jira"
  /** The open items the configured gate admits, oldest first, within the client's page cap. */
  readonly items: (signal?: AbortSignal) => Promise<readonly WorkItem[]>
  /** Post `text` on the item with nothing added to it. */
  readonly comment: (item: WorkItem, text: string, signal?: AbortSignal) => Promise<void>
  /** Apply the mark where the tracker has one configured or built in; otherwise do nothing. */
  readonly mark: (item: WorkItem, mark: ItemMark, signal?: AbortSignal) => Promise<void>
  /** The text a request's body carries so its forge links the item, and closes it where it can. */
  readonly reference: (item: WorkItem) => string
}

export type { ItemMark, WorkItem, WorkItemPart, WorkSource }
