import { expect, test } from "bun:test"
import { newCredential } from "../src/claude/credential.ts"

/** Lower-case hex digits in a credential: 256 random bits at four bits per digit. */
const CREDENTIAL_HEX_LENGTH = 64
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
