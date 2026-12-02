import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { sha256Hex } from "../src/sha256.ts"

/** Lowercase hex form of a 256-bit digest. */
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u

/** The incremental Node hasher the one-shot helper must reproduce byte for byte. */
function referenceDigest(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex")
}

test("hashes strings as UTF-8 and buffers as their bytes, to lowercase hex", () => {
  for (const input of ["", "abc", "é", "a\0b"]) {
    expect(sha256Hex(input)).toMatch(SHA256_HEX_PATTERN)
    expect(sha256Hex(input)).toBe(referenceDigest(input))
    expect(sha256Hex(Buffer.from(input, "utf8"))).toBe(sha256Hex(input))
  }
  expect(sha256Hex("abc")).not.toBe(sha256Hex("abd"))
})
