import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import {
  asRefusal,
  errorCode,
  errorMessage,
  isRefusal,
  refusalReason,
} from "../src/errorMessage.ts"

test("errorMessage reads an Error's message and stringifies any other thrown value", () => {
  expect(errorMessage(new Error("broken"))).toBe("broken")
  expect(errorMessage("plain")).toBe("plain")
  expect(errorMessage(undefined)).toBe("undefined")
})

test("errorCode prefers a real errno code and falls back to the message", async () => {
  const missing = await readdir(join(import.meta.dir, "absent-error-code-fixture")).catch(
    (error: unknown) => error,
  )
  expect(errorCode(missing)).toBe("ENOENT")
  expect(errorCode(new Error("no code"))).toBe("no code")
  expect(errorCode("thrown text")).toBe("thrown text")
  expect(errorCode(null)).toBe("null")
  expect(errorCode(undefined)).toBe("undefined")
})

test.each([
  ["refused: unpublished plan", true, "unpublished plan", "refused: unpublished plan"],
  ["refused:unpublished plan", true, "unpublished plan", "refused: unpublished plan"],
  ["refused:   spaced", true, "spaced", "refused: spaced"],
  ["lock held", false, "lock held", "refused: lock held"],
  ["not refused: inner", false, "not refused: inner", "refused: not refused: inner"],
  ["Refused: case", false, "Refused: case", "refused: Refused: case"],
])("refusal helpers treat %p consistently", (message, refusal, reason, label) => {
  expect(isRefusal(message)).toBe(refusal)
  expect(refusalReason(message)).toBe(reason)
  expect(asRefusal(message)).toBe(label)
  // Labelling is idempotent: the prefix is carried exactly once.
  expect(asRefusal(asRefusal(message))).toBe(label)
})
