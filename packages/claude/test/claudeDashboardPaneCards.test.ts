/** A card on the pane's wire: the role agent its press opens, its newest log lines, and the bound of a page of cards. */
import { expect, test } from "bun:test"
import { MAX_NOW_LOG_LINES } from "@makina/core/nowViewBounds.ts"
import { task as nowTask, plan, saved } from "@makina/core/test/nowViewFixture.ts"
import { MAX_COMMAND_TEXT_CHARS } from "../src/bridgeProtocol.ts"
import { paneNowParts } from "../src/paneNow.ts"
import { assemblePaneNow } from "../src/paneNowAssemble.ts"
import { parsePaneNowPage } from "../src/paneNowModel.ts"
import { paneLines, widest } from "./claudePaneNowLayout.ts"
import { implementingView } from "./claudePaneNowScenes.ts"

const NO_QUEUE = { head: { title: "", more: 0 }, items: [] }
const LONG = 400
/** A log line that is no text. */
const NOT_TEXT = 3
/** The task whose card the agent tests name. */
const TASK = "t2"

/** The kept pieces of the implementing scene, its tasks' agents named by `agentOf`. */
function partsWith(agentOf: (plan: string, task: string) => string | undefined) {
  return paneNowParts(implementingView(), NO_QUEUE, agentOf)
}

/** A page carrying `fragments` under the digest of `parts`, as the engine sends it, as parsed JSON. */
function pageOf(parts: ReturnType<typeof partsWith>, fragments: unknown[]): string {
  return JSON.stringify({ digest: parts.head.digest, start: 0, fragments })
}

test("a card's role agent reaches its card, only its task's, and survives the wire", () => {
  const parts = partsWith((_plan, task) => {
    if (task === TASK) {
      return "agent-1"
    }
  })
  const cards = parts.fragments.flatMap((fragment) => {
    if (fragment.part === "card") {
      return [fragment.card]
    }
    return []
  })
  expect(cards.filter((card) => card.agentId !== undefined).map((card) => card.task)).toEqual([
    TASK,
  ])
  const page = parsePaneNowPage(pageOf(parts, parts.fragments))
  expect(page?.fragments).toEqual(parts.fragments)
  expect(assemblePaneNow(parts.head, parts.fragments)).toBeDefined()
})

test("verification totals survive the Claude pane wire and fit its narrow drawing", () => {
  const columns = 33
  const view = implementingView({
    plans: [
      plan("0001-a", {
        execution: "running",
        checkpoint: saved("0001-a", {
          phase: "running",
          verification: {
            scans: 8,
            scanMs: 9000,
            inputMs: 3200,
            lookupMs: 1100,
            commands: 3,
            commandMs: 120_000,
            reused: 5,
            waitMs: 4000,
          },
        }),
        tasks: [nowTask("t1")],
      }),
    ],
  })
  const parts = paneNowParts(view, NO_QUEUE, () => undefined)
  const page = parsePaneNowPage(pageOf(parts, parts.fragments))
  expect(page?.fragments).toEqual(parts.fragments)
  const lines = paneLines(view, columns)
  const rendered = lines.join("\n")
  expect(rendered).toContain("VERIFICATION AT LAST SAVE")
  expect(rendered).toContain("Checkout scans 8 · 9s")
  expect(rendered).toContain("Inputs 3s · lookup 1s")
  expect(rendered).toContain("Gate commands 3 · 2m 0s")
  expect(rendered).toContain("Reused 5 · slot wait 4s")
  expect(widest(lines)).toBeLessThanOrEqual(columns)
})

test("a malformed agent id refuses the page, and a card with no agent carries none", () => {
  const parts = partsWith(() => undefined)
  const card = parts.fragments.find((fragment) => fragment.part === "card")
  expect(card).toBeDefined()
  if (card?.part !== "card") {
    return
  }
  expect(card.card.agentId).toBeUndefined()
  for (const forged of ["../escape", "agent 1", "", "a".repeat(LONG)]) {
    const tampered = { ...card, card: { ...card.card, agentId: forged } }
    expect(parsePaneNowPage(pageOf(parts, [tampered])), forged).toBeUndefined()
  }
})

test("a card's newest log lines reach the wire, and one line too many or a line that is no text is refused", () => {
  const parts = partsWith(() => undefined)
  const first = parts.fragments.find((fragment) => fragment.part === "card")
  if (first?.part !== "card") {
    throw new Error("the implementing scene has a card")
  }
  const newest = ["› review · round 2", "$ lint: 3 errors"]
  const card = { ...first, card: { ...first.card, log: newest } }
  expect(newest).toHaveLength(MAX_NOW_LOG_LINES)
  expect(parsePaneNowPage(pageOf(parts, [card]))?.fragments).toEqual([card])
  const lines = [...newest, "one too many"]
  for (const log of [lines, [NOT_TEXT], ["x".repeat(LONG)]]) {
    const tampered = { ...card, card: { ...card.card, log } }
    expect(parsePaneNowPage(pageOf(parts, [tampered])), JSON.stringify(log)).toBeUndefined()
  }
})

test("cards whose every text is at its longest are cut so each fits one reply", () => {
  const long = "q".repeat(LONG)
  const view = implementingView()
  const [block] = view.blocks
  if (block === undefined) {
    throw new Error("the implementing scene has a block")
  }
  const longer = {
    ...view,
    blocks: [
      {
        ...block,
        sections: block.sections.map((section) => {
          if (!("cards" in section)) {
            return section
          }
          return {
            ...section,
            cards: section.cards.map((card) => ({
              ...card,
              title: long,
              cause: long,
              log: [long, long],
              agents: card.agents.map((agent) => ({ ...agent, name: long })),
            })),
          }
        }),
      },
    ],
  }
  const parts = paneNowParts(longer, NO_QUEUE, () => undefined)
  for (const fragment of parts.fragments) {
    expect(JSON.stringify(fragment).length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS / 2)
  }
  expect(assemblePaneNow(parts.head, parts.fragments)).toBeDefined()
})
