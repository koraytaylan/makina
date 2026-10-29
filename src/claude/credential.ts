import { randomBytes } from "node:crypto"

/** Random bytes behind each bearer credential the Claude engine issues (256 bits). */
const CREDENTIAL_BYTES = 32
/** Hex digits that spell one byte in a credential. */
const HEX_DIGITS_PER_BYTE = 2
/** Length of a bearer credential's lower-case hex text. */
export const CREDENTIAL_HEX_LENGTH = CREDENTIAL_BYTES * HEX_DIGITS_PER_BYTE

/** Generates one bearer credential: CREDENTIAL_BYTES of CSPRNG output as lower-case hex. */
export function newCredential(): string {
  return randomBytes(CREDENTIAL_BYTES).toString("hex")
}
