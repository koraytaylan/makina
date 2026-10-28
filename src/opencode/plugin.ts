/**
 * The OpenCode binding of the host-neutral core in `../plugin.ts`: it registers
 * the core's tools and commands through OpenCode's editors, looks role models up
 * in OpenCode's catalog, moves an initialized session, and keeps a background
 * run's invoking location loaded.
 */

import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { appendDiagnostic } from "../diagnostics.ts"
import { errorMessage } from "../errorMessage.ts"
import { ignoreRejection } from "../noop.ts"
import { MAKINA_TOOL_NAMESPACE } from "../permissions.ts"
import { type MakinaHost, type MakinaSetupOptions, startMakina } from "../plugin.ts"
import {
  boundedHostRequest,
  HOST_REQUEST_TIMEOUT_MS,
  notifier,
  parseModelRef,
  type SessionApi,
} from "../sessions.ts"
import type { ModelRef } from "../types.ts"
import { moveInitializedSession } from "./initSession.ts"
import { anchorTitle, startLocationAnchor } from "./locationAnchor.ts"
import { addMakinaTool, pluginSessions } from "./pluginSessions.ts"

/** The core's view of one OpenCode plugin instance. */
function openCodeHost(
  context: PluginContext,
  sessions: Awaited<ReturnType<typeof pluginSessions>>,
): MakinaHost {
  const { api } = sessions
  // One stateless catalog lookup shared by planning, repair and every factory admission.
  const lookup = modelLookup(context)
  return {
    sessions,
    // Older hosts and fixtures may omit the location even though the type requires it.
    get directory() {
      const location: PluginContext["location"] | undefined = context.location
      return location?.directory
    },
    modelExists: (model, directory, signal) => lookup(parseModelRef(model), directory, signal),
    registerTools: (tools) =>
      context.tool.transform((editor) => {
        editor.namespace(MAKINA_TOOL_NAMESPACE)
        for (const tool of tools) {
          addMakinaTool(editor, tool)
        }
      }),
    registerCommands: (commands) =>
      context.command.transform((editor) => {
        for (const command of commands) {
          editor.add(command)
        }
      }),
    moveSession: sessionMover(context, api),
    // OpenCode unloads an idle location, and with it this run, and a background
    // run has no executing session of its own there, so an anchor holds the
    // invoking location until the run settles.
    keepRunLocationLoaded: ({ invokingSessionID, log, plan }) => {
      const { slug, relPath: planPath } = plan
      const notify = notifier(api, invokingSessionID)
      return startLocationAnchor(api, {
        parentID: invokingSessionID,
        title: anchorTitle(slug),
        onHeld: (sessionId) =>
          appendDiagnostic(`location anchor ${sessionId} holds the location of ${slug}`),
        onLost: (message) => appendDiagnostic(`location anchor for ${slug} lost: ${message}`),
        onFailure: (message) => {
          appendDiagnostic(`location anchor for ${slug} failed: ${message}`)
          log(`makina location anchor for ${slug} failed: ${message}`)
          ignoreRejection(notify.notice(anchorFailureNotice(planPath, message)))
        },
      })
    },
  }
}

/** The host's session move for `/makina-init`; absent when the session domain cannot move. */
function sessionMover(context: PluginContext, api: SessionApi): MakinaHost["moveSession"] {
  const move = api.move?.bind(api)
  if (!move) {
    return undefined
  }
  return (sessionId, directory) =>
    moveInitializedSession({ api, move }, context.event, { sessionId, directory })
}

/**
 * One bounded host catalog lookup shared by planning, repair and factory runs:
 * a model is available only when enabled with the exact provider, id and
 * variant. A failed or timed-out catalog request rethrows naming the outage, so
 * callers fail closed without misreporting it as an unavailable model.
 */
function modelLookup(
  context: PluginContext,
): (ref: ModelRef, directory: string, signal?: AbortSignal) => Promise<boolean> {
  return async (ref, directory, signal) => {
    let output: Awaited<ReturnType<PluginContext["model"]["list"]>>
    try {
      output = await boundedHostRequest(
        (requestSignal) =>
          context.model.list({ location: { directory } }, { signal: requestSignal }),
        HOST_REQUEST_TIMEOUT_MS,
        "host model catalog request timed out",
        signal,
      )
    } catch (error) {
      // Caller cancellation keeps its own error; only host outages are relabelled.
      if (signal?.aborted) throw error
      throw new Error(`model catalog lookup failed: ${errorMessage(error)}`, { cause: error })
    }
    return output.data.some(
      (entry) =>
        entry.enabled &&
        entry.providerID === ref.providerID &&
        entry.id === ref.id &&
        (!ref.variant || entry.variants.some((variant) => variant.id === ref.variant)),
    )
  }
}

/** Install the server-side tools and commands exposed by the Makina plugin. */
export async function setupMakina(
  context: PluginContext,
  options: MakinaSetupOptions = {},
): Promise<() => Promise<void>> {
  const sessions = await pluginSessions(context)
  return startMakina(openCodeHost(context, sessions), options)
}

/** Why a run's location may unload under it, and what then happens. */
export function anchorFailureNotice(planPath: string, cause: string): string {
  return `Makina could not keep this location loaded for ${planPath}: ${cause}. OpenCode unloads a location without executing sessions after its experimental.location_idle_timeout (60 minutes by default), which interrupts the run; it resumes automatically once the location reloads, or never unloads with experimental.location_idle_timeout set to false.`
}
