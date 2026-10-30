import { expect, test } from "bun:test"
import { CREDENTIAL_HEX_LENGTH, newCredential } from "../src/claude/credential.ts"

/** Lower-case hex of 256 random bits. */
const CREDENTIAL_PATTERN = new RegExp(`^[0-9a-f]{${CREDENTIAL_HEX_LENGTH}}$`, "u")
/** Number of credentials drawn, all of which must be distinct. */
const DRAWS = 64

test("a bearer credential is 256 random bits as lower-case hex and never repeats", () => {
  const issued = new Set(Array.from({ length: DRAWS }, () => newCredential()))
  for (const credential of issued) {
    expect(credential).toMatch(CREDENTIAL_PATTERN)
  }
  expect(issued.size).toBe(DRAWS)
})
