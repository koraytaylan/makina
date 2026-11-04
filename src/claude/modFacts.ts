/**
 * The Claude Code mod's facts posting: the main session's model and effort, posted to the engine on
 * each turn step when they differ from the last posted pair under the current bridge credential.
 */

import { asRefusal, errorMessage, plainCauseText } from "../errorMessage.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"
import { ignoreRejection } from "../noop.ts"
import { BRIDGE_FACTS_TOOL } from "./bridgeProtocol.ts"
import { parseHostFactsResult, parseToolPayload } from "./bridgeReplies.ts"
import { REFUSED_CAUSES } from "./modLoopDelivery.ts"
import { logTranscript, readBridgeToken, serverName } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import { PANE_TITLE } from "./paneModel.ts"

/** Registry name of the facts the mod last posted, so an unchanged turn step posts nothing. */
const FACTS_REGISTRY_NAME = "claudeModFacts"

/**
 * The facts last posted to the engine, as the key that identifies them, and the bridge credential they
 * were posted under: a new credential is a restarted engine that holds none of them. `failure` is the
 * text of the last failed turn-step post logged, cleared by a success, so a run of identical failures
 * writes one line.
 */
interface PostedFacts {
  key: string | undefined
  token: string | undefined
  failure: string | undefined
}

/** The shared facts state the turn steps post through. */
function postedFacts(): PostedFacts {
  return reloadSafeRegistry(
    FACTS_REGISTRY_NAME,
    (): PostedFacts => ({ key: undefined, token: undefined, failure: undefined }),
  )
}

/**
 * Posts the main session's model and effort to the engine when either differs from what was last
 * posted. The posted key is recorded only after the engine accepts the facts, so a refused post is
 * retried on the next step.
 */
async function postFacts($: ModHookContext, effort: string | number): Promise<void> {
  const facts = { model: await $.session.model(), effort: String(effort) }
  const key = JSON.stringify([facts.model, facts.effort])
  const token = await readBridgeToken($)
  const posted = postedFacts()
  if (posted.token !== token) {
    posted.key = undefined
    posted.token = token
  }
  if (posted.key === key) {
    return
  }
  const reply = parseHostFactsResult(
    parseToolPayload(await $.mcp.call(serverName($), BRIDGE_FACTS_TOOL, { ...facts, token })),
  )
  if (!reply.ok) {
    throw new Error(
      asRefusal(
        `${PANE_TITLE} did not record the model and effort: ${REFUSED_CAUSES[reply.reason]}`,
      ),
    )
  }
  // A credential that changed during the post belongs to a newer engine, which must be told again.
  if (posted.token === token) {
    posted.key = key
  }
}

/**
 * Posts the facts for one turn step; a failure never stops the turn. The failure is shown on the
 * transcript once per run of identical failures, and a success clears the run, so the next failure is shown again.
 */
function postFactsForStep($: ModHookContext, effort: string | number): void {
  ignoreRejection(
    postFacts($, effort).then(
      () => {
        postedFacts().failure = undefined
      },
      (error: unknown) => {
        const text = errorMessage(error)
        const posted = postedFacts()
        if (posted.failure === text) {
          return
        }
        posted.failure = text
        logTranscript($, `could not update the role model settings: ${plainCauseText(error)}`)
      },
    ),
  )
}

export { postFacts, postFactsForStep }
