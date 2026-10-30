import { randomBytes } from "node:crypto"

/** Random bytes behind each bearer credential the Claude engine issues (256 bits). */
const CREDENTIAL_BYTES = 32

/** Generates one bearer credential: CREDENTIAL_BYTES of CSPRNG output as lower-case hex. */
export function newCredential(): string {
  return randomBytes(CREDENTIAL_BYTES).toString("hex")
}
