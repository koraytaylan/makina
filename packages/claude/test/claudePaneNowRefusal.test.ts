/** The Now view's wire refuses what is not exactly it: requests, heads, pages and fragments out of their place. */
import { expect, test } from "bun:test"
import { MAX_CARD_AGENTS } from "@makina/core/cardAgents.ts"
import { nowView } from "@makina/core/nowView.ts"
import { MAX_NOW_URL_CHARACTERS } from "@makina/core/nowViewBounds.ts"
import { agent, inputs, NOW, plan, run, stage, task } from "@makina/core/test/nowViewFixture.ts"
import { PANE_DIGEST_CHARACTERS } from "../src/paneFields.ts"
import { cutText, paneNowParts } from "../src/paneNow.ts"
import { assemblePaneNow } from "../src/paneNowAssemble.ts"
import {
  encodePaneNowHead,
  type PaneNowFragment,
  type PaneNowHead,
  paneNowRequest,
  parsePaneNowHead,
  parsePaneNowPage,
  parsePaneNowRequest,
} from "../src/paneNowModel.ts"
import { approvalView, implementingView, readingView, watchingView } from "./claudePaneNowScenes.ts"

const NO_QUEUE = { head: { title: "", more: 0 }, items: [] }
const LONG = 4000
/** How many copies of one agent fragment overrun a section's count. */
const EXTRA_AGENTS = 20
/** A request's start the refusals count from, and the digest they name. */
const REQUEST_START = 7
const NAMED_DIGEST = "a".repeat(PANE_DIGEST_CHARACTERS)

test("a page request has one exact form", () => {
  const digest = NAMED_DIGEST
  expect(parsePaneNowRequest(paneNowRequest(digest, REQUEST_START))).toEqual({
    digest,
    start: REQUEST_START,
  })
  for (const refused of [
    "--pane-now",
    `--pane-now ${digest}`,
    `--pane-now ${digest} -1`,
    `--pane-now ${digest} 01`,
    `--pane-now ${digest} 1 2`,
    `--pane-now ${digest.toUpperCase()} 1`,
    `--pane-now ${digest.slice(1)} 1`,
    `--pane-nowx ${digest} 1`,
  ]) {
    expect(parsePaneNowRequest(refused), refused).toBeUndefined()
  }
})

test("a head with an unknown key, word, count or digest is refused", () => {
  const { head } = paneNowParts(readingView(), NO_QUEUE, () => undefined)
  const wire = JSON.parse(encodePaneNowHead(head)) as Record<string, unknown>
  expect(parsePaneNowHead(wire)).toEqual(head)
  const refusals: Record<string, unknown>[] = [
    { ...wire, extra: 1 },
    { ...wire, state: "sleeping" },
    { ...wire, total: 5000 },
    { ...wire, total: -1 },
    { ...wire, digest: "xyz" },
    { ...wire, hint: "x".repeat(LONG) },
    { ...wire, failures: Array.from({ length: LONG }, () => "line") },
    { ...wire, band: { subject: "a" } },
    { ...wire, watch: { kind: "maybe", text: "" } },
    { ...wire, counts: { plans: "3" } },
    { ...wire, queue: { title: "t" } },
  ]
  for (const refused of refusals) {
    expect(parsePaneNowHead(refused)).toBeUndefined()
  }
  const { digest: _digest, ...missing } = wire
  expect(parsePaneNowHead(missing)).toBeUndefined()
  expect(parsePaneNowHead("text")).toBeUndefined()
})

test("a page with a part it does not know, a key too many or a piece that does not parse is refused", () => {
  const { head, fragments } = paneNowParts(implementingView(), NO_QUEUE, () => undefined)
  const [first = {}, ...rest] = fragments as unknown as Record<string, unknown>[]
  const page = (list: unknown[]) =>
    JSON.stringify({ digest: head.digest, start: 0, fragments: list })
  expect(parsePaneNowPage(page([first, ...rest]))?.fragments).toHaveLength(fragments.length)
  expect(parsePaneNowPage(page([{ ...first, part: "footer" }]))).toBeUndefined()
  expect(parsePaneNowPage(page([{ ...first, extra: true }]))).toBeUndefined()
  expect(parsePaneNowPage(page([{ part: "agent", agent: { name: "x" } }]))).toBeUndefined()
  expect(parsePaneNowPage(page([{ part: "item", item: { key: "1" } }]))).toBeUndefined()
  expect(
    parsePaneNowPage(JSON.stringify({ digest: "zz", start: 0, fragments: [] })),
  ).toBeUndefined()
  expect(
    parsePaneNowPage(JSON.stringify({ digest: head.digest, start: -1, fragments: [] })),
  ).toBeUndefined()
  expect(parsePaneNowPage(JSON.stringify({ digest: head.digest, start: 0 }))).toBeUndefined()
  expect(parsePaneNowPage("{")).toBeUndefined()
})

/** The fragments of a view, with `change` applied to the list. */
function reordered(change: (list: PaneNowFragment[]) => PaneNowFragment[]) {
  const { head, fragments } = paneNowParts(implementingView(), NO_QUEUE, () => undefined)
  const list = change([...fragments])
  return assemblePaneNow({ ...head, total: list.length }, list)
}

test("fragments out of their place, past their bound or short of the head's total are not a view", () => {
  expect(reordered((list) => list)).toBeDefined()
  expect(reordered((list) => list.slice(1))).toBeUndefined()
  expect(reordered((list) => [...list].reverse())).toBeUndefined()
  const agentAt = (list: PaneNowFragment[]) =>
    list.findIndex((fragment) => fragment.part === "agent")
  expect(
    reordered((list) => {
      const [moved] = list.splice(agentAt(list), 1)
      if (moved === undefined) {
        return list
      }
      return [moved, ...list]
    }),
  ).toBeUndefined()
  expect(
    reordered((list) => {
      const index = agentAt(list)
      const extra = list[index]
      if (extra === undefined) {
        return list
      }
      return [
        ...list.slice(0, index + 1),
        ...Array.from({ length: EXTRA_AGENTS }, () => extra),
        ...list.slice(index + 1),
      ]
    }),
  ).toBeUndefined()
  const { head, fragments } = paneNowParts(implementingView(), NO_QUEUE, () => undefined)
  expect(assemblePaneNow({ ...head, total: fragments.length + 1 }, fragments)).toBeUndefined()
})

test("a view holds blocks exactly when it holds no idle view", () => {
  const { head, fragments } = paneNowParts(implementingView(), NO_QUEUE, () => undefined)
  const idle = { headline: "Nothing is running.", lines: [] }
  expect(assemblePaneNow({ ...head, idle }, fragments)).toBeUndefined()
  const quiet = paneNowParts(watchingView(), NO_QUEUE, () => undefined)
  const { idle: _idle, ...withoutIdle } = quiet.head as PaneNowHead & { idle?: unknown }
  expect(assemblePaneNow(withoutIdle as PaneNowHead, quiet.fragments)).toBeUndefined()
})

test("a section that lists more than its count says is not a view", () => {
  const { head, fragments } = paneNowParts(approvalView(), NO_QUEUE, () => undefined)
  const shrunk = fragments.map((fragment): PaneNowFragment => {
    if (fragment.part === "section" && fragment.section.kind === "rows") {
      return { ...fragment, section: { ...fragment.section, count: 1 } }
    }
    return fragment
  })
  expect(assemblePaneNow(head, shrunk)).toBeUndefined()
})

test("twelve gate track steps and fitted identifier fields survive the wire intact", () => {
  const gates = Array.from({ length: MAX_CARD_AGENTS }, (_, i) =>
    agent(`g-${i}`, { kind: "gate", role: `gate-${i}`, state: "done" }),
  )
  const view = nowView(
    inputs({
      plans: [
        plan("0001-very-long-plan-slug-for-testing", { execution: "running", tasks: [task("t1")] }),
      ],
      runs: [
        run("0001-very-long-plan-slug-for-testing", {
          integration: stage("gates", { agents: gates, note: "x".repeat(LONG) }),
        }),
      ],
    }),
    NOW,
  )
  const agentUuid = "11111111-2222-4333-8444-555555555555"
  const { head, fragments } = paneNowParts(view, NO_QUEUE, () => agentUuid)
  expect(assemblePaneNow(head, fragments)?.view.blocks[0]?.sections[0]).toBeDefined()
  const cardFragment = fragments.find((f) => f.part === "card")
  expect(cardFragment?.part === "card" && cardFragment.card.agentId).toBe(agentUuid)
  expect(cardFragment?.part === "card" && cardFragment.card.track).toHaveLength(MAX_CARD_AGENTS)
  const longUrl = `https://forge.example/${"a".repeat(MAX_NOW_URL_CHARACTERS - "https://forge.example/".length)}`
  const shortLimit = 24
  const fittedFragment = cutText(
    {
      part: "row",
      quiet: true,
      row: {
        id: "id-long-enough-to-keep-intact-over-24-chars",
        mark: "waiting",
        label: "x".repeat(LONG),
        plan: "0001-very-long-plan-slug-for-testing",
        task: "task-id-past-24-characters",
        url: longUrl,
        actions: [],
      },
    },
    shortLimit,
  ) as { row: { id: string; plan: string; task: string; url: string; label: string } }
  expect(fittedFragment.row).toMatchObject({
    id: "id-long-enough-to-keep-intact-over-24-chars",
    plan: "0001-very-long-plan-slug-for-testing",
    task: "task-id-past-24-characters",
    url: longUrl,
  })
  expect(fittedFragment.row.label.length).toBeLessThanOrEqual(shortLimit)
})
