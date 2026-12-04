/** The intake round of the live GitHub check: what the source selects, its comment and its close. */
import { mapSequentially } from "@makina/core/sequential.ts"
import { workSourceOf } from "@makina/core/services.ts"
import type { WorkItem } from "@makina/core/workSource.ts"
import {
  createdNumber,
  LIVE_LABEL,
  LIVE_TITLE,
  type LiveCheck,
  record,
  settled,
} from "./liveCheck.ts"

/** One issue the round opens: its title, and whether it carries the label and the assignee. */
interface Opened {
  readonly title: string
  readonly labelled: boolean
  readonly assigned: boolean
}

/** Two issues every condition selects, between three that each miss one condition. */
const ISSUES: readonly Opened[] = [
  { title: `First ${LIVE_TITLE}`, labelled: true, assigned: true },
  { title: `A ${LIVE_TITLE} without the label`, labelled: false, assigned: true },
  { title: `A ${LIVE_TITLE} assigned to nobody`, labelled: true, assigned: false },
  { title: "Another title", labelled: true, assigned: true },
  { title: `Second ${LIVE_TITLE.toUpperCase()}`, labelled: true, assigned: true },
]
const SELECTED = [0, ISSUES.length - 1]
/** What the source posts on an issue; the service must hold it unchanged. */
const LIVE_COMMENT = "A comment from the live check."

const keysOf = (items: readonly WorkItem[]): string => items.map((item) => item.key).join()

async function openIssue(live: LiveCheck, issue: Opened): Promise<number> {
  const body: Record<string, unknown> = { title: issue.title, body: `Body of ${issue.title}.` }
  if (issue.labelled) {
    body.labels = [LIVE_LABEL]
  }
  if (issue.assigned) {
    body.assignees = [live.account]
  }
  return createdNumber(await live.api.send("POST", "/issues", body, undefined), "a new issue")
}

/**
 * The source selects exactly the issues every condition admits, oldest first; its comment is the
 * text alone; `done` closes the issue, and a closed issue is no longer selected.
 */
async function intakeRound(live: LiveCheck): Promise<void> {
  const { api, check } = live
  await api.send("POST", "/labels", { name: LIVE_LABEL, color: "1f5eff" }, undefined)
  // One after another, so their numbers and creation times are in the order given.
  const numbers = await mapSequentially(ISSUES, (issue) => openIssue(live, issue))
  const expected = SELECTED.map((index) => String(numbers[index]))
  const source = await workSourceOf(live)
  if (source === undefined) {
    throw new Error("the settings name a GitHub source, and none was built")
  }
  const items = await settled(
    () => source.items(),
    (listed) => keysOf(listed) === expected.join(),
  )
  check(
    keysOf(items) === expected.join(),
    `the source selects issues ${expected.join(" and ")} of ${numbers.length}, oldest first: label, assignee and title together`,
    `; it selected ${keysOf(items)}`,
  )
  const [first] = items
  if (first === undefined) {
    throw new Error("no issue was selected")
  }
  check(first.body === `Body of ${ISSUES[0]?.title}.`, "a selected issue carries its body")
  await source.comment(first, LIVE_COMMENT)
  const comments = await api.list(`/issues/${first.key}/comments`, {}, "the comments", undefined)
  const last = record(comments.items.at(-1), "the issue's comments")
  check(last.body === LIVE_COMMENT, "the comment the source posts is the text alone, nothing added")
  check(source.reference(first).includes(`#${first.key}`), "the reference names the issue")
  await source.mark(first, "done")
  const closed = record(
    await api.send("GET", `/issues/${first.key}`, undefined, undefined),
    "an issue",
  )
  check(closed.state === "closed", "the done mark closes the issue")
  const left = await settled(
    () => source.items(),
    (listed) => keysOf(listed) === expected.slice(1).join(),
  )
  check(
    keysOf(left) === expected.slice(1).join(),
    "a closed issue is no longer selected",
    `; it selected ${keysOf(left)}`,
  )
}

export { intakeRound }
