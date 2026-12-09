/**
 * A plan's documents on the Claude Code dashboard pane's wire: the request's exact form and the page's
 * exact form with every bound and refusal the parser holds.
 */

import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { excerpt, printableLines } from "@makina/core/excerpt.ts"
import { MAX_COMMAND_TEXT_CHARS } from "../src/bridgeProtocol.ts"
import {
  encodePanePlanDocPage,
  PANE_PLAN_DOC_LINE_CHARACTERS,
  PANE_PLAN_DOC_MAX_LINES,
  PANE_PLAN_DOC_PAGE_CHARACTERS,
  type PanePlanDocLine,
  panePlanDocRequest,
  parsePanePlanDocPage,
  parsePanePlanDocRequest,
} from "../src/panePlanDocModel.ts"

const PLAN = "0007-read-widget"

const DIGEST = createHash("sha256").update("[]").digest("hex")

const LINES: readonly PanePlanDocLine[] = [
  { kind: "file", text: "PLAN.md" },
  { kind: "text", text: "# Plan" },
  { kind: "note", text: "(empty)" },
]

const PAGE = { digest: DIGEST, total: 3, start: 0, lines: LINES }

/** The JSON text of `PAGE` with the fields of `overrides` replaced, as the wire would carry it. */
function pageWith(overrides: Record<string, unknown>): string {
  return JSON.stringify({ ...PAGE, ...overrides })
}

test("a request has one exact form, and its start is a whole number without a sign or leading zero", () => {
  const request = { plan: PLAN, start: 40 }
  expect(parsePanePlanDocRequest(panePlanDocRequest(request))).toEqual(request)
  expect(parsePanePlanDocRequest(`--pane-plan ${PLAN} 0`)).toEqual({ plan: PLAN, start: 0 })
})

test("a request is refused unless it is exactly its form", () => {
  const refused: Record<string, string> = {
    "a sign": `--pane-plan ${PLAN} -1`,
    "a plus sign": `--pane-plan ${PLAN} +1`,
    "a leading zero": `--pane-plan ${PLAN} 01`,
    "a fraction": `--pane-plan ${PLAN} 1.5`,
    "no start": `--pane-plan ${PLAN}`,
    "an extra field": `--pane-plan ${PLAN} 0 0`,
    "another request's argument": `--pane-plans ${PLAN} 0`,
    "the task log's argument": `--pane-log ${PLAN} 0`,
    "an empty plan": "--pane-plan  0",
    "a start past a safe integer": `--pane-plan ${PLAN} 9007199254740993`,
  }
  for (const [name, text] of Object.entries(refused)) {
    expect({ name, request: parsePanePlanDocRequest(text) }).toEqual({ name, request: undefined })
  }
})

test("a request names its plan by a plan slug, never a path", () => {
  for (const plan of ["..", "a/b", "../0007-read-widget", "0007-Read", "-a", "a--b"]) {
    expect(parsePanePlanDocRequest(`--pane-plan ${plan} 0`)).toBeUndefined()
  }
})

test("a page parses back to what was encoded", () => {
  expect(parsePanePlanDocPage(encodePanePlanDocPage(PAGE))).toEqual(PAGE)
  const empty = { digest: DIGEST, total: 0, start: 0, lines: [] }
  expect(parsePanePlanDocPage(encodePanePlanDocPage(empty))).toEqual(empty)
})

test("a page is refused for each way it can be malformed, and nothing of it is kept", () => {
  const longLine = { kind: "text", text: "x".repeat(PANE_PLAN_DOC_LINE_CHARACTERS + 1) }
  const refused: Record<string, string> = {
    "an unknown kind": pageWith({ lines: [{ kind: "shout", text: "x" }], total: 1 }),
    "a line with an extra key": pageWith({
      lines: [{ kind: "text", text: "x", extra: 1 }],
      total: 1,
    }),
    "a line without a text": pageWith({ lines: [{ kind: "text" }], total: 1 }),
    "a text that is not a string": pageWith({ lines: [{ kind: "text", text: 4 }], total: 1 }),
    "a text over its bound": pageWith({ lines: [longLine], total: 1 }),
    "a control character": pageWith({ lines: [{ kind: "text", text: "a\u001b[31mb" }], total: 1 }),
    "a line break inside a text": pageWith({ lines: [{ kind: "text", text: "a\nb" }], total: 1 }),
    "a lone surrogate": pageWith({ lines: [{ kind: "text", text: "a\ud800b" }], total: 1 }),
    "a page with an extra key": pageWith({ extra: true }),
    "a page without a digest": JSON.stringify({ total: 3, start: 0, lines: LINES }),
    "a digest that is not a digest": pageWith({ digest: "not-a-digest" }),
    "an upper-case digest": pageWith({ digest: DIGEST.toUpperCase() }),
    "a negative total": pageWith({ total: -1 }),
    "a fractional start": pageWith({ start: 0.5 }),
    "lines past the total": pageWith({ start: 1 }),
    "a total past the bound": pageWith({ total: PANE_PLAN_DOC_MAX_LINES + 2 }),
    "lines that are not a list": pageWith({ lines: "PLAN.md" }),
    "a page that is not an object": JSON.stringify([PAGE]),
    "text that is not JSON": "{not json",
  }
  for (const [name, text] of Object.entries(refused)) {
    expect({ name, page: parsePanePlanDocPage(text) }).toEqual({ name, page: undefined })
  }
})

test("a page longer than one command reply is refused, and a cut one is never read as a page", () => {
  const filler = { kind: "text" as const, text: "x".repeat(PANE_PLAN_DOC_LINE_CHARACTERS) }
  const lines = Array.from({ length: 6 }, () => filler)
  const page = encodePanePlanDocPage({ digest: DIGEST, total: lines.length, start: 0, lines })
  expect(page.length).toBeGreaterThan(PANE_PLAN_DOC_PAGE_CHARACTERS)
  expect(parsePanePlanDocPage(page)).toBeUndefined()
  expect(
    parsePanePlanDocPage(excerpt(printableLines(page), MAX_COMMAND_TEXT_CHARS)),
  ).toBeUndefined()
})

test("a page whose total is the largest the bound allows, a note included, is accepted", () => {
  const total = PANE_PLAN_DOC_MAX_LINES + 1
  const page = { digest: DIGEST, total, start: total - 1, lines: [LINES[2] as PanePlanDocLine] }
  expect(parsePanePlanDocPage(encodePanePlanDocPage(page))).toEqual(page)
})
