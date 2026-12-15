/**
 * Tests for `readHeldLines` live-refresh paging: clean unchanged reuse, one retry on mid-read digest
 * change when prior lines are already held, fallback to held lines if the retry still races, and
 * `changedText` error when no prior held lines exist.
 */
import { expect, test } from "bun:test"
import { readHeldLines } from "../src/modPanePages.ts"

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
  )
  expect(result).toEqual({ digest: DIGEST_TWO, lines: ["line-1", "line-2"] })
})
