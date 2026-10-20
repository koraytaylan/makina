import { expect, test } from "bun:test"
import { isUtf8Continuation } from "../src/utf8.ts"

/** Every value one byte can hold. */
const BYTE_VALUES = 256
/** The UTF-8 continuation range is exactly 0x80 through 0xBF inclusive. */
const CONTINUATION_FIRST = 0x80
const CONTINUATION_LAST = 0xbf

test("exactly the bytes 0x80 through 0xBF are UTF-8 continuation bytes", () => {
  for (let byte = 0; byte < BYTE_VALUES; byte += 1) {
    expect(isUtf8Continuation(byte)).toBe(byte >= CONTINUATION_FIRST && byte <= CONTINUATION_LAST)
  }
  expect(isUtf8Continuation(undefined)).toBe(false)
})

test.each(["a", "é", "€", "😀"])("only the lead byte of %s starts a scalar", (scalar) => {
  const [lead, ...rest] = Buffer.from(scalar)
  expect(isUtf8Continuation(lead)).toBe(false)
  expect(rest.every(isUtf8Continuation)).toBe(true)
})
