import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { errorCode, errorMessage } from "../src/errorMessage.ts"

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
