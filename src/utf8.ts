/** First UTF-8 continuation byte value. */
const UTF8_CONTINUATION_START = 0x80
/** First byte value past the UTF-8 continuation range. */
const UTF8_CONTINUATION_END = 0xc0

/**
 * Whether a byte is a UTF-8 continuation byte (0x80 through 0xBF), which can
 * never begin a scalar; byte-bounded cuts move off these to stay on a scalar
 * boundary. A missing byte (`undefined`, past either end) is not one.
 */
export function isUtf8Continuation(byte: number | undefined): boolean {
  return byte !== undefined && byte >= UTF8_CONTINUATION_START && byte < UTF8_CONTINUATION_END
}
