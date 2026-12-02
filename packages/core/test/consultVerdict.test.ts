import { expect, test } from "bun:test"
import { parseConsultVerdict } from "../src/consultVerdict.ts"
import { MAX_ROLE_SUMMARY_CHARACTERS } from "../src/excerpt.ts"

const fenced = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``

test("a viable verdict carries its direction", () => {
  expect(
    parseConsultVerdict(fenced({ verdict: "VIABLE", direction: "  Reuse the helper.  " })),
  ).toEqual({ verdict: "VIABLE", direction: "Reuse the helper." })
})

test("a blocked verdict carries its reason", () => {
  expect(
    parseConsultVerdict(fenced({ verdict: "BLOCKED", reason: "The touches omit the file." })),
  ).toEqual({ verdict: "BLOCKED", reason: "The touches omit the file." })
})

test.each([
  ["prose", "Try again."],
  ["an unknown verdict", fenced({ verdict: "MAYBE", direction: "x" })],
  ["a viable verdict with no direction", fenced({ verdict: "VIABLE" })],
  ["a viable verdict carrying a reason", fenced({ verdict: "VIABLE", reason: "x" })],
  ["a blank direction", fenced({ verdict: "VIABLE", direction: "   " })],
  ["a non-string reason", fenced({ verdict: "BLOCKED", reason: 3 })],
  [
    "a verdict with an extra key",
    fenced({ verdict: "VIABLE", direction: "x", status: "COMPLETE" }),
  ],
  [
    "two competing verdicts",
    `${fenced({ verdict: "VIABLE", direction: "x" })}\n${fenced({ verdict: "BLOCKED", reason: "y" })}`,
  ],
])("%s is no verdict", (_, reply) => {
  expect(parseConsultVerdict(reply)).toBeNull()
})

test("a direction past the role summary bound is cut, never refused", () => {
  const verdict = parseConsultVerdict(
    fenced({ verdict: "VIABLE", direction: "x".repeat(MAX_ROLE_SUMMARY_CHARACTERS * 2) }),
  )
  expect(verdict?.verdict).toBe("VIABLE")
  expect((verdict as { direction: string }).direction.length).toBeLessThanOrEqual(
    MAX_ROLE_SUMMARY_CHARACTERS,
  )
})
