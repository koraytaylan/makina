/**
 * The Claude Code mod's facts posting: the main session's model and effort, posted to the engine on
 * each turn step, and before each command run, when they differ from the last posted pair under the
 * current bridge credential.
 */

import { asRefusal, errorMessage, plainCauseText } from "../../core/src/errorMessage.ts"
import { EFFORT_LEVEL_KEY, MODEL_SETTINGS_KEY } from "../../core/src/externalKeys.ts"
import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import { ignoreRejection } from "../../core/src/noop.ts"
import { isPlainRecord } from "../../core/src/record.ts"
import { BRIDGE_FACTS_CALL, type BridgeRefusalReason } from "./bridgeProtocol.ts"
import { parseHostFactsResult } from "./bridgeReplies.ts"
import { callEngineAt, engineAccess, logDebug, logTranscript } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import { PANE_TITLE } from "./paneModel.ts"

/** Why the engine refused a mod reply, in plain words for the person. */
const REFUSED_CAUSES: Readonly<Record<BridgeRefusalReason, string>> = {
  "invalid-arguments": "the reply was not in a form the Makina engine accepts",
  unauthorized: "the connection key is missing or wrong",
  "payload-too-large": "the reply was too large for the connection",
  "unknown-id": "no request is waiting for this reply any more",
  closed: "the connection to the Makina engine is closed",
  "lane-full": "the Makina engine is busy with other calls",
  "unknown-command": "the Makina engine does not know this command",
  "command-failed": "the command did not complete",
  "nothing-to-stop": "there was nothing to stop",
}

/** Registry name of the facts the mod last posted, so an unchanged turn step posts nothing. */
const FACTS_REGISTRY_NAME = "claudeModFacts"

/**
 * The facts last posted to the engine, as the key that identifies them, and the bridge credential they
 * were posted under: a new credential is a restarted engine that holds none of them. `failure` is the
 * text of the last failed turn-step post logged, cleared by a success, so a run of identical failures
 * writes one line. `effort` is the effort of the latest turn step, which a command run posts in
 * preference to the settings.
 */
interface PostedFacts {
  key: string | undefined
  token: string | undefined
  failure: string | undefined
  effort: string | undefined
}

/** The shared facts state the turn steps post through. */
function postedFacts(): PostedFacts {
  return reloadSafeRegistry(
    FACTS_REGISTRY_NAME,
    (): PostedFacts => ({
      key: undefined,
      token: undefined,
      failure: undefined,
      effort: undefined,
    }),
  )
}

/**
 * Posts the main session's model and effort to the engine when either differs from what was last
 * posted. The posted key is recorded only after the engine accepts the facts, so a refused post is
 * retried on the next step.
 */
async function postFacts($: ModHookContext, effort: string | number): Promise<void> {
  await postFactPair($, await $.session.model(), String(effort))
}

/** Posts one model and effort pair, as postFacts does once the model is read. */
async function postFactPair($: ModHookContext, model: string, effort: string): Promise<void> {
  const facts = { model, effort }
  const key = JSON.stringify([facts.model, facts.effort])
  const access = await engineAccess($)
  const { token } = access
  const posted = postedFacts()
  if (posted.token !== token) {
    posted.key = undefined
    posted.token = token
  }
  if (posted.key === key) {
    return
  }
  const reply = parseHostFactsResult(
    await callEngineAt($, access, { name: BRIDGE_FACTS_CALL, body: facts }),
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
  postedFacts().effort = String(effort)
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

/** A settings effort level as Claude Code's settings hold it, a level name or a number; anything else is none. */
function settingsEffort(value: unknown): string | undefined {
  if (typeof value === "string" && value !== "") {
    return value
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value)
  }
  return undefined
}

/**
 * The effort Claude Code resolves for `model` from its merged settings: the `effortLevel` of the
 * model's own `modelSettings` entry, keyed by the exact model the session reports, else the top-level
 * `effortLevel`; undefined when neither holds one.
 */
async function settingsEffortFor($: ModHookContext, model: string): Promise<string | undefined> {
  const settings: unknown = await $.settings.read()
  if (!isPlainRecord(settings)) {
    return undefined
  }
  const perModel = settings[MODEL_SETTINGS_KEY]
  const entry = isPlainRecord(perModel) && Object.hasOwn(perModel, model) && perModel[model]
  if (isPlainRecord(entry)) {
    const level = settingsEffort(entry[EFFORT_LEVEL_KEY])
    if (level !== undefined) {
      return level
    }
  }
  return settingsEffort(settings[EFFORT_LEVEL_KEY])
}

/**
 * Posts the main session's model and effort before a command runs in the engine, so a start command
 * in a session with no model turn yet finds them: the effort is the latest turn step's, else the one
 * Claude Code resolves from its settings. With neither, nothing is posted and the engine's own
 * refusal stands. A failure is logged to debug and never stops the command, whose own result then
 * reports any refusal.
 */
async function postFactsBeforeCommand($: ModHookContext): Promise<void> {
  try {
    const model = await $.session.model()
    const effort = postedFacts().effort ?? (await settingsEffortFor($, model))
    if (effort !== undefined) {
      await postFactPair($, model, effort)
    }
  } catch (error) {
    logDebug(
      $,
      `could not update the role model settings before the command: ${plainCauseText(error)}`,
    )
  }
}

/**
 * Posts the facts once when nothing was posted yet: a fresh session's first turn may be far off, and a
 * saved run waits for the model to resume with. Turn steps and commands keep them current after that.
 */
async function postFirstFacts($: ModHookContext): Promise<void> {
  if (postedFacts().key === undefined) {
    await postFactsBeforeCommand($)
  }
}

export {
  FACTS_REGISTRY_NAME,
  postFacts,
  postFactsBeforeCommand,
  postFactsForStep,
  postFirstFacts,
  REFUSED_CAUSES,
}
