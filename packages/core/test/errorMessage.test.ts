import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import {
  asRefusal,
  CAUSE_CHAIN_STEPS,
  errorCode,
  errorMessage,
  isRefusal,
  plainFailureCause,
  refusalOf,
  refusalReason,
  shownCause,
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

test("refusalOf labels a reason literally, keeping a leading refused: the reason itself carries", () => {
  expect(refusalOf("notes/a.md is outside")).toBe("refused: notes/a.md is outside")
  expect(refusalOf("refused:notes/a.md is outside")).toBe("refused: refused:notes/a.md is outside")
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

test("plainFailureCause names an errno code in words and never returns the raw message", async () => {
  const missing = await readdir(join(import.meta.dir, "absent-error-code-fixture")).catch(
    (error: unknown) => error,
  )
  expect(plainFailureCause(missing)).toBe("a state file is missing")
  const denied = Object.assign(new Error("EACCES: permission denied, open '/x/0a1b.stop'"), {
    code: "EACCES",
  })
  expect(plainFailureCause(denied)).toBe("permission was denied")
  expect(plainFailureCause(new Error("EISDIR: illegal operation on a directory, read"))).toBe(
    "an unexpected error occurred",
  )
  expect(plainFailureCause(new Error("refused: invalid factory checkpoint at /x: bad"))).toBe(
    "an unexpected error occurred",
  )
  expect(plainFailureCause("thrown text")).toBe("an unexpected error occurred")
})

/** An error whose cause is `cause`, as a read failure wrapped with its path is. */
const wrapping = (cause: unknown): Error => new Error("/x/factory.toml is unreadable", { cause })

/** The errno error a failed read throws. */
const errno = (code: string): Error => Object.assign(new Error(`${code}: failed`), { code })

test("plainFailureCause takes the errno code from the cause chain when the error has none, and its own code first", () => {
  expect(plainFailureCause(wrapping(errno("ENOTDIR")))).toBe("a state path is not a directory")
  expect(plainFailureCause(wrapping(wrapping(errno("EACCES"))))).toBe("permission was denied")
  expect(plainFailureCause(Object.assign(wrapping(errno("ENOTDIR")), { code: "EACCES" }))).toBe(
    "permission was denied",
  )
  expect(plainFailureCause(Object.assign(wrapping(errno("ENOTDIR")), { code: "EWHATEVER" }))).toBe(
    "an unexpected error occurred",
  )
  expect(plainFailureCause(wrapping("thrown text"))).toBe("an unexpected error occurred")
})

test("plainFailureCause reads the cause chain only a few steps deep, and ends on a cyclic one", () => {
  let deep: Error = errno("ENOTDIR")
  for (let step = 0; step <= CAUSE_CHAIN_STEPS; step += 1) {
    deep = wrapping(deep)
  }
  expect(plainFailureCause(deep)).toBe("an unexpected error occurred")
  const cyclic = new Error("loop")
  cyclic.cause = cyclic
  expect(plainFailureCause(cyclic)).toBe("an unexpected error occurred")
})

/** A message far past what a reply shows. */
const OVERLONG_MESSAGE = 5000
/** More than the message bound plus the plain words before it. */
const SHOWN_CAUSE_LIMIT = 500
/** Characters a GitHub token has after its prefix, enough to be recognised by shape. */
const TOKEN_BODY_CHARACTERS = 30

test("shownCause gives the plain words and the failure's own message on one bounded line", () => {
  expect(shownCause(new Error("EISDIR: illegal operation on a directory, read"))).toBe(
    "an unexpected error occurred: EISDIR: illegal operation on a directory, read",
  )
  const denied = Object.assign(new Error("EACCES: permission denied, open '/x/a.toml'"), {
    code: "EACCES",
  })
  expect(shownCause(denied)).toBe(
    "permission was denied: EACCES: permission denied, open '/x/a.toml'",
  )
  expect(shownCause(new Error("first\nsecond\u0000  third"))).toBe(
    "an unexpected error occurred: first second third",
  )
  expect(shownCause(new Error("e".repeat(OVERLONG_MESSAGE))).length).toBeLessThan(SHOWN_CAUSE_LIMIT)
})

test("shownCause gives a refusal's own reason alone, and no message when there is none", () => {
  expect(shownCause(new Error("refused: switch to trunk first"))).toBe("switch to trunk first")
  expect(shownCause("")).toBe("an unexpected error occurred")
})

test("shownCause removes credentials and the secret values it is given", () => {
  const token = `ghp_${"a".repeat(TOKEN_BODY_CHARACTERS)}`
  const shown = shownCause(
    new Error(`push to https://user:pw@host/r failed with ${token} and hunter2hunter2`),
    ["hunter2hunter2"],
  )
  expect(shown).not.toContain(token)
  expect(shown).not.toContain("hunter2hunter2")
  expect(shown).not.toContain("user:pw")
  expect(shown).toContain("[secret removed]")
})
