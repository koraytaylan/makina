/** The Now view on the pane's wire: its head, its fragments and their pages, the digest, and every refusal. */
import { expect, test } from "bun:test"
import { END_CUT_MARK } from "@makina/core/excerpt.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import { WAITING_FOR_CHAT_NOTE } from "@makina/core/planningCard.ts"
import { inputs, inReview, plan, reading, record, task } from "@makina/core/test/nowViewFixture.ts"
import { required } from "@makina/core/test/required.ts"
import { CARD_START, sampleRow } from "@makina/core/test/workCardFixture.ts"
import { MAX_COMMAND_TEXT_CHARS } from "../src/bridgeProtocol.ts"
import {
  NO_HELD_NOW,
  PANE_NOW_CHANGED_TEXT,
  PANE_NOW_UNREADABLE_TEXT,
  readNow,
} from "../src/modPaneNow.ts"
import type { CommandOutcome } from "../src/modSupport.ts"
import { cutText, paneNowParts, paneNowReply, rememberPaneNow } from "../src/paneNow.ts"
import { assemblePaneNow } from "../src/paneNowAssemble.ts"
import {
  encodePaneNowHead,
  encodePaneNowPage,
  paneNowRequest,
  parsePaneNowHead,
  parsePaneNowPage,
} from "../src/paneNowModel.ts"
import { viewOf } from "./claudePaneNowLayout.ts"
import {
  approvalView,
  failedView,
  gatesView,
  implementingView,
  readingView,
  watchingView,
} from "./claudePaneNowScenes.ts"

const NO_QUEUE = { head: { title: "", more: 0 }, items: [] }
const ELEVEN = 11
const LONG = 4000
const FIRST_PAGE_END = 3
/** The room the cut-text test gives a line. */
const CUT_LIMIT = 40
const DIGEST_CHARACTERS = 16
/** A digit the kept digest of the page test cannot be made only of. */
const OTHER_DIGEST = "e"

/** Every state the pane is drawn in. */
const VIEWS: readonly [string, () => NowView][] = [
  ["reading", readingView],
  ["approval", approvalView],
  ["implementing", implementingView],
  ["gates", gatesView],
  ["failed", failedView],
  ["watching", watchingView],
]

/** A reading by eleven readers, the case the pane once called idle. */
function elevenReaders(): NowView {
  const rows = Array.from({ length: ELEVEN }, (_, index) =>
    sampleRow(`task:${index}`, {
      name: `${index} Reader ${index}`,
      state: "running",
      startedAt: CARD_START,
    }),
  )
  return viewOf(inputs({ workCards: [reading({ item: "128", title: "Usage chart" }, rows)] }))
}

/** The engine's answers to page requests, kept from `parts`, as the mod's request function reads them. */
function engineOver(parts: ReturnType<typeof paneNowParts>) {
  rememberPaneNow(parts)
  const asked: string[] = []
  const request = (args: string): Promise<CommandOutcome> => {
    asked.push(args)
    const text = paneNowReply(args)
    if (text === undefined) {
      return Promise.resolve({ ok: false, text: "no such request" })
    }
    return Promise.resolve({ ok: true, text })
  }
  return { request, asked }
}

test("the head and fragments of every state encode, parse and assemble back to the view", () => {
  for (const [name, make] of VIEWS) {
    const view = make()
    const { head, fragments } = paneNowParts(view, NO_QUEUE, () => undefined)
    expect(parsePaneNowHead(JSON.parse(encodePaneNowHead(head))), name).toEqual(head)
    const page = parsePaneNowPage(encodePaneNowPage({ digest: head.digest, start: 0, fragments }))
    expect(page?.fragments, name).toEqual(fragments)
    expect(assemblePaneNow(head, fragments)?.view, name).toEqual(view)
  }
})

test("planning waiting for its chat retains its wait over the wire and rejects invalid waits", () => {
  const view = viewOf(
    inputs({ workCards: [reading({ kind: "planning", note: WAITING_FOR_CHAT_NOTE })] }),
  )
  const { head, fragments } = paneNowParts(view, NO_QUEUE, () => undefined)
  const page = (parts: readonly unknown[]) =>
    JSON.stringify({ digest: head.digest, start: 0, fragments: parts })
  const parsed = parsePaneNowPage(page(fragments))
  expect(parsed?.fragments).toEqual(fragments)
  expect(assemblePaneNow(head, parsed?.fragments ?? [])?.view).toEqual(view)
  for (const waits of [true, "x".repeat(LONG)]) {
    expect(
      parsePaneNowPage(
        page(
          fragments.map((part) => {
            if (part.part === "block") {
              return { ...part, block: { ...part.block, waits } }
            }
            return part
          }),
        ),
      ),
    ).toBeUndefined()
  }
})

test("a plan outside the automatic selection keeps its manual start through the pane wire", () => {
  const view = viewOf(
    inputs({
      plans: [plan("0001-billing"), plan("0002-search")],
      settings: { delivers: false, selection: "billing plans", planFilter: { title: "billing" } },
    }),
  )
  const { head, fragments } = paneNowParts(view, NO_QUEUE, () => undefined)
  const page = parsePaneNowPage(encodePaneNowPage({ digest: head.digest, start: 0, fragments }))
  const manual = assemblePaneNow(head, page?.fragments ?? [])?.view.quiet.find(
    ({ id }) => id === "manual-start",
  )
  expect(manual?.kind === "rows" && manual.rows[0]?.actions).toEqual([
    { kind: "start", label: "start", primary: false, plan: "0002-search" },
  ])
})

test("a view of eleven readers is read through its pages whole, each reply within the bound", async () => {
  const view = elevenReaders()
  const parts = paneNowParts(view, NO_QUEUE, () => undefined)
  const { request, asked } = engineOver(parts)
  const replies = parts.fragments.length
  expect(replies).toBeGreaterThan(ELEVEN)
  for (let start = 0; start < replies; start += 1) {
    const text = paneNowReply(paneNowRequest(parts.head.digest, start)) ?? ""
    expect(text.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  }
  const read = await readNow(request, parts.head, NO_HELD_NOW)
  expect(typeof read).toBe("object")
  expect(typeof read === "object" && read.now?.view).toEqual(view)
  expect(asked.length).toBeGreaterThan(0)
  expect(asked.length).toBeLessThanOrEqual(parts.head.total)
})

test("the digest names the head and the fragments, and changes with either", () => {
  const view = implementingView()
  const same = paneNowParts(view, NO_QUEUE, () => undefined)
  expect(paneNowParts(view, NO_QUEUE, () => undefined).head.digest).toBe(same.head.digest)
  expect(paneNowParts(failedView(), NO_QUEUE, () => undefined).head.digest).not.toBe(
    same.head.digest,
  )
  const queued = { head: { title: "GitHub", more: 0 }, items: [] }
  expect(paneNowParts(view, queued, () => undefined).head.digest).not.toBe(same.head.digest)
})

test("a page asked under another digest answers the kept digest with no fragments", () => {
  const parts = paneNowParts(approvalView(), NO_QUEUE, () => undefined)
  rememberPaneNow(parts)
  const other = OTHER_DIGEST.repeat(DIGEST_CHARACTERS)
  const page = parsePaneNowPage(paneNowReply(paneNowRequest(other, 0)) ?? "")
  expect(page).toEqual({ digest: parts.head.digest, start: 0, fragments: [] })
  expect(paneNowReply("--pane-now nonsense 0")).toBeUndefined()
  expect(paneNowReply("--pane")).toBeUndefined()
})

test("a piece with text far over the bound is cut until it fits one reply", () => {
  const long = "x".repeat(LONG)
  const view = viewOf(
    inputs({
      workCards: [reading({ item: "128", title: long }, [sampleRow("task:1", { name: long })])],
    }),
  )
  const parts = paneNowParts(view, NO_QUEUE, () => undefined)
  for (const fragment of parts.fragments) {
    expect(JSON.stringify(fragment).length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS / 2)
  }
  expect(encodePaneNowHead(parts.head).length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS / 2)
  expect(assemblePaneNow(parts.head, parts.fragments)).toBeDefined()
})

test("a cut text keeps its start, ends with the cut mark and stays one printable line", () => {
  const cut = cutText(
    { title: `a\nb ${"x".repeat(LONG)}`, rows: ["short", "y".repeat(LONG)] },
    CUT_LIMIT,
  ) as {
    title: string
    rows: string[]
  }
  expect(cut.title).toStartWith("a b xxx")
  expect(cut.title).toEndWith(END_CUT_MARK)
  expect(cut.title).not.toContain("\n")
  expect(cut.title.length).toBeLessThanOrEqual(CUT_LIMIT)
  expect(cut.rows[0]).toBe("short")
  expect(cut.rows[1]).toEndWith(END_CUT_MARK)
})

test("the held view is kept while its digest is current, and a stale sequence leaves it", async () => {
  const parts = paneNowParts(failedView(), NO_QUEUE, () => undefined)
  const { request, asked } = engineOver(parts)
  const first = await readNow(request, parts.head, NO_HELD_NOW)
  if (typeof first === "string") {
    throw new Error(first)
  }
  const count = asked.length
  expect(await readNow(request, parts.head, first)).toBe(first)
  expect(asked).toHaveLength(count)
  const next = paneNowParts(approvalView(), NO_QUEUE, () => undefined)
  rememberPaneNow(next)
  expect(await readNow(request, parts.head, NO_HELD_NOW)).toBe(PANE_NOW_CHANGED_TEXT)
  expect(await readNow(request, parts.head, first)).toBe(first)
})

test("a refused, unreadable or malformed page is the failure's text and the view is not drawn half read", async () => {
  const parts = paneNowParts(approvalView(), NO_QUEUE, () => undefined)
  rememberPaneNow(parts)
  const refused = () => Promise.resolve({ ok: false, text: "engine refused" })
  expect(await readNow(refused, parts.head, NO_HELD_NOW)).toBe("engine refused")
  const garbage = () => Promise.resolve({ ok: true, text: "not json" })
  expect(await readNow(garbage, parts.head, NO_HELD_NOW)).toBe(PANE_NOW_UNREADABLE_TEXT)
  const empty = () =>
    Promise.resolve({
      ok: true,
      text: encodePaneNowPage({ digest: parts.head.digest, start: 0, fragments: [] }),
    })
  expect(await readNow(empty, parts.head, NO_HELD_NOW)).toBe(PANE_NOW_CHANGED_TEXT)
  const early = (args: string) => {
    const text = paneNowReply(args) ?? ""
    const page = required(parsePaneNowPage(text), "the early page")
    const cut = {
      digest: parts.head.digest,
      start: 0,
      fragments: page.fragments.slice(0, FIRST_PAGE_END),
    }
    return Promise.resolve({ ok: true, text: encodePaneNowPage(cut) })
  }
  expect(typeof (await readNow(early, parts.head, NO_HELD_NOW))).toBe("string")
})

/** A view with what the wire gained: auto mode, the item, check and start actions, a request's address and the watch's list. */
function completeView(auto: boolean): NowView {
  return viewOf(
    inputs({
      auto,
      plans: [
        plan("0001-a", { staged: true, planningBranch: "plans/a", tasks: [task("t1")] }),
        inReview("0003-c"),
      ],
      intake: [
        record("200", { state: "blocked", cause: "no such file" }),
        record("201", { state: "planning" }),
      ],
    }),
  )
}

test("auto mode, the item, check and start actions, a request's address and the watch's list cross the wire whole", () => {
  for (const auto of [true, false]) {
    const view = completeView(auto)
    expect(view.opens.length).toBeGreaterThan(0)
    const { head, fragments } = paneNowParts(view, NO_QUEUE, () => undefined)
    expect(head.auto).toBe(view.auto)
    expect(head.opens).toEqual(view.opens)
    expect(parsePaneNowHead(JSON.parse(encodePaneNowHead(head)))).toEqual(head)
    expect(assemblePaneNow(head, fragments)?.view).toEqual(view)
  }
  expect(completeView(true).auto).toBe("Auto mode is on: it starts the next plan by itself.")
  const written = JSON.stringify(completeView(false))
  for (const word of [
    '"kind":"item"',
    '"kind":"check"',
    '"start":true',
    '"url":"https://forge.example/41"',
    '"for-watch"',
  ]) {
    expect(written, word).toContain(word)
  }
})

test("a head without its opens, or with a badly shaped auto line, is refused", () => {
  const { head } = paneNowParts(completeView(true), NO_QUEUE, () => undefined)
  const { opens: _opens, ...withoutOpens } = head
  expect(parsePaneNowHead(JSON.parse(JSON.stringify(withoutOpens)))).toBeUndefined()
  expect(parsePaneNowHead(JSON.parse(JSON.stringify({ ...head, auto: 7 })))).toBeUndefined()
})
