/**
 * Test-only stdio entry of the Claude Code engine. It serves exactly as the production entry does,
 * but writes the bridge credential under the scratch root the test names, so no test touches a live
 * plugin root.
 */

import { runSession } from "../src/claude/server.ts"

/** Environment variable the signal test sets to its scratch credential root. */
const CREDENTIAL_ROOT_VARIABLE = "MAKINA_TEST_CREDENTIAL_ROOT"

const credentialRoot = Bun.env[CREDENTIAL_ROOT_VARIABLE]
if (!credentialRoot) {
  throw new Error(`${CREDENTIAL_ROOT_VARIABLE} is not set`)
}
runSession(credentialRoot)
