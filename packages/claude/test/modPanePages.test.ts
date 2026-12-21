/**
 * Tests for `readHeldLines` live-refresh paging: clean unchanged reuse, one retry on mid-read digest
 * change when prior lines are already held, fallback to held lines if the retry still races, and
 * `changedText` error when no prior held lines exist.
 */
import { expect, test } from "bun:test"
import { PLAN_SCOPE_DOCUMENT } from "@makina/core/planPaths.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { MAX_TASK_LOG_FILE_LINES } from "@makina/core/taskLog.ts"
import { readPlanDocs } from "../src/modPaneDocs.ts"
import { readHeldLines } from "../src/modPanePages.ts"
import { encodePanePlanDocPage, parsePanePlanDocRequest } from "../src/panePlanDocModel.ts"

const DIGEST_ONE = "digest-one"
const DIGEST_TWO = "digest-two"
const DIGEST_THREE = "digest-three"
const CHANGED_TEXT = "The list changed while it was being read."

test("readHeldLines returns changedText on a digest mismatch with no prior held object", async () => {
  const result = await readHeldLines<string>(
    (start) => {
      if (start === 0) {
        return Promise.resolve({ digest: DIGEST_ONE, total: 2, start: 0, lines: ["line-1"] })
      }
      return Promise.resolve({ digest: DIGEST_TWO, total: 2, start: 1, lines: ["line-2"] })
    },
    undefined,
    CHANGED_TEXT,
    "log",
  )
  expect(result).toBe(CHANGED_TEXT)
})

test("readHeldLines retries once on a mid-read digest mismatch when held is an object", async () => {
  const starts: number[] = []
  let round = 0
  const result = await readHeldLines<string>(
    (start) => {
      starts.push(start)
      if (start === 0) {
        round += 1
        if (round === 1) {
          return Promise.resolve({ digest: DIGEST_ONE, total: 2, start: 0, lines: ["old-1"] })
        }
        return Promise.resolve({ digest: DIGEST_TWO, total: 2, start: 0, lines: ["new-1"] })
      }
      return Promise.resolve({ digest: DIGEST_TWO, total: 2, start: 1, lines: ["new-2"] })
    },
    { digest: "prior-digest", lines: ["prior-1"] },
    CHANGED_TEXT,
    "log",
  )
  expect(starts).toEqual([0, 1, 0, 1])
  expect(result).toEqual({ digest: DIGEST_TWO, lines: ["new-1", "new-2"] })
})

test("readHeldLines falls back to held lines if the single retry still hits a digest mismatch", async () => {
  const held = { digest: DIGEST_ONE, lines: ["kept-1"] }
  let pageCount = 0
  const result = await readHeldLines<string>(
    (start) => {
      pageCount += 1
      if (start === 0) {
        return Promise.resolve({ digest: DIGEST_TWO, total: 2, start: 0, lines: ["fresh-1"] })
      }
      return Promise.resolve({ digest: DIGEST_THREE, total: 2, start: 1, lines: ["fresh-2"] })
    },
    held,
    CHANGED_TEXT,
    "log",
  )
  expect(pageCount).toBe(2 + 2)
  expect(result).toBe(held)
})

test("readHeldLines settles append-only streaming growth on retry instead of staying frozen on stale held", async () => {
  const held = { digest: DIGEST_ONE, lines: ["line-1"] }
  const result = await readHeldLines<string>(
    (start) => {
      if (start === 0) {
        return Promise.resolve({ digest: DIGEST_TWO, total: 2, start: 0, lines: ["line-1"] })
      }
      return Promise.resolve({
        digest: DIGEST_THREE,
        total: 3,
        start: 1,
        lines: ["line-2", "line-3"],
      })
    },
    held,
    CHANGED_TEXT,
    "log",
  )
  expect(result).toEqual({ digest: DIGEST_TWO, lines: ["line-1", "line-2"] })
})

test("growing plan documents with an unchanged first page never mix revisions on retry", async () => {
  const first = { kind: "file", text: PLAN_SCOPE_DOCUMENT } as const
  const held = { digest: sha256Hex("old"), lines: [first] }
  const rewritten = [
    { kind: "text", text: "Revised scope" },
    { kind: "text", text: "New requirement" },
  ] as const
  const result = await readPlanDocs(
    (args) => {
      const page = parsePanePlanDocRequest(args)
      if (!page) {
        throw new Error("Invalid plan page request")
      }
      const { start } = page
      let text: string
      if (start === 0) {
        text = encodePanePlanDocPage({
          digest: sha256Hex("intermediate"),
          total: 2,
          start,
          lines: [first],
        })
      } else {
        text = encodePanePlanDocPage({
          digest: sha256Hex("revised"),
          total: 1 + rewritten.length,
          start,
          lines: rewritten,
        })
      }
      return Promise.resolve({ ok: true, text })
    },
    { plan: "0007-read-widget" },
    held,
  )
  expect(result).toBe(held)
})

test("a task log that reaches its rolling limit during a retry keeps the last complete log", async () => {
  const entries = Array.from({ length: MAX_TASK_LOG_FILE_LINES + 1 }, (_, index) => index)
  const held = { digest: "prior", lines: [entries[0]] }
  const beforeRotation = entries.slice(0, -2)
  const rotated = entries.slice(1)
  const pages = [
    { digest: DIGEST_ONE, total: beforeRotation.length - 1, lines: [entries[0]] },
    { digest: DIGEST_TWO, total: beforeRotation.length, lines: beforeRotation.slice(1) },
    { digest: DIGEST_TWO, total: beforeRotation.length, lines: [entries[0]] },
    { digest: DIGEST_THREE, total: rotated.length, lines: rotated.slice(1) },
  ]
  const result = await readHeldLines<number>(
    (start) => {
      const page = pages.shift()
      if (!page) {
        throw new Error("Unexpected log page request")
      }
      return Promise.resolve({ ...page, start })
    },
    held,
    CHANGED_TEXT,
    "log",
  )
  expect(pages).toHaveLength(0)
  expect(result).toBe(held)
})
