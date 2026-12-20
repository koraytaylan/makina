/**
 * The OpenCode binding of the host-neutral core in `../plugin.ts`: it registers
 * the core's tools and commands through OpenCode's editors, looks role models up
 * in OpenCode's catalog, moves an initialized session, and keeps a background
 * run's invoking location loaded.
 */

import { STOP_PLAN_DESCRIPTION } from "@makina/core/commandText.ts"
import { appendDiagnostic } from "@makina/core/diagnostics.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { PARENT_ID_KEY } from "@makina/core/externalKeys.ts"
import type { TaskCardEvent } from "@makina/core/factoryTypes.ts"
import type { ReadinessModelLookup } from "@makina/core/feasibilityModels.ts"
import { ignoreRejection, noop } from "@makina/core/noop.ts"
import { MAKINA_TOOL_NAMESPACE } from "@makina/core/permissions.ts"
import { startMakina } from "@makina/core/plugin.ts"
import type { MakinaHost, MakinaSetupOptions } from "@makina/core/pluginContract.ts"
import { notifier } from "@makina/core/sessionActivity.ts"
import {
  boundedHostRequest,
  HOST_REQUEST_TIMEOUT_MS,
  type SessionApi,
} from "@makina/core/sessions.ts"
import { stageRecorder } from "@makina/core/stageRecord.ts"
import { taskLogRecorder } from "@makina/core/taskLogFile.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { moveInitializedSession } from "./initSession.ts"
import { parseModelRef } from "./modelGrammar.ts"
import { pluginSessions } from "./pluginSessions.ts"
import { addMakinaTool } from "./pluginSessionTools.ts"
import { startRunStatus } from "./runStatus.ts"

/** The stage listener of an OpenCode instance: each run's stage record and its tasks' full logs, on disk. */
function taskStageListener(
  recordStage: ReturnType<typeof stageRecorder>,
): (event: TaskCardEvent) => void {
  const recordLog = taskLogRecorder(appendDiagnostic)
  return (event) => {
    recordStage(event)
    recordLog(event)
  }
}

/** The core's view of one OpenCode plugin instance. */
function openCodeHost(
  context: PluginContext,
  sessions: Awaited<ReturnType<typeof pluginSessions>>,
  recordStage: ReturnType<typeof stageRecorder>,
): MakinaHost {
  const { api } = sessions
  return {
    sessions,
    // Older hosts and fixtures may omit the location even though the type requires it.
    get directory() {
      const location: PluginContext["location"] | undefined = context.location
      return location?.directory
    },
    modelExists: modelLookup(context),
    stopPlanDescription: `${STOP_PLAN_DESCRIPTION} in a dialog on OpenCode.`,
    // The TUI draws the run view in its own process, so the stages reach it through each run's record.
    onTaskStage: taskStageListener(recordStage),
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
    // invoking location until the run settles; it also shows the run's live
    // status, with an executing child session per host sweep.
    keepRunLocationLoaded: ({ invokingSessionID, log, plan, root }) => {
      const { slug, relPath: planPath } = plan
      const notify = notifier(api, invokingSessionID)
      let forgetRoleParent: () => void = noop
      const release = startRunStatus(api, {
        [PARENT_ID_KEY]: invokingSessionID,
        root,
        slug,
        report: (message) => appendDiagnostic(`run status for ${slug}: ${message}`),
        onHeld: (sessionId) => {
          // The run's roles hang under its anchor, which no completion notice can wake.
          forgetRoleParent()
          forgetRoleParent = sessions.holdRoleParent(invokingSessionID, sessionId)
          appendDiagnostic(`location anchor ${sessionId} holds the location of ${slug}`)
        },
        onLost: (message) => {
          forgetRoleParent()
          appendDiagnostic(`location anchor for ${slug} lost: ${message}`)
        },
        onFailure: (message) => {
          appendDiagnostic(`location anchor for ${slug} failed: ${message}`)
          log(`makina location anchor for ${slug} failed: ${message}`)
          ignoreRejection(notify.notice(anchorFailureNotice(planPath, message)))
        },
      })
      return async () => {
        forgetRoleParent()
        await release()
      }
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

/** How long a model catalog listing for one directory stays fresh before re-fetching. */
const MODEL_CATALOG_TTL_MS = 15_000

type CatalogData = Awaited<ReturnType<PluginContext["model"]["list"]>>["data"]

interface CatalogCacheEntry {
  readonly expiresAt: number
  readonly data: CatalogData
}

/** Races `work` against `signal` without aborting `work` when a single caller cancels. */
function awaitWithinSignal<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) {
    return work
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason)
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

interface InFlightCatalog {
  readonly promise: Promise<CatalogData>
  readonly controller: AbortController
  waiters: number
  settled: boolean
}

function getOrStartCatalog(
  context: PluginContext,
  directory: string,
  cache: Map<string, CatalogCacheEntry>,
  inFlight: Map<string, InFlightCatalog>,
): InFlightCatalog {
  const existing = inFlight.get(directory)
  if (existing !== undefined) {
    return existing
  }
  const controller = new AbortController()
  const entry: InFlightCatalog = {
    promise: undefined as unknown as Promise<CatalogData>,
    controller,
    waiters: 0,
    settled: false,
  }
  const promise = boundedHostRequest(
    (requestSignal) => context.model.list({ location: { directory } }, { signal: requestSignal }),
    HOST_REQUEST_TIMEOUT_MS,
    "host model catalog request timed out",
    controller.signal,
  )
    .then((output) => {
      cache.set(directory, { expiresAt: Date.now() + MODEL_CATALOG_TTL_MS, data: output.data })
      return output.data
    })
    .finally(() => {
      entry.settled = true
      if (inFlight.get(directory) === entry) {
        inFlight.delete(directory)
      }
    })
  ignoreRejection(promise)
  const started: InFlightCatalog = { promise, controller, waiters: 0, settled: false }
  // Preserve `entry.settled` reference updated by `.finally` on resolution/rejection.
  Object.assign(entry, started)
  inFlight.set(directory, entry)
  return entry
}

async function awaitSharedCatalog(
  entry: InFlightCatalog,
  directory: string,
  inFlight: Map<string, InFlightCatalog>,
  signal: AbortSignal | undefined,
): Promise<CatalogData> {
  entry.waiters += 1
  try {
    return await awaitWithinSignal(entry.promise, signal)
  } finally {
    entry.waiters -= 1
    if (!entry.settled && entry.waiters === 0 && inFlight.get(directory) === entry) {
      inFlight.delete(directory)
      entry.controller.abort(signal?.reason)
    }
  }
}

/**
 * One bounded host catalog lookup shared by planning, repair and factory runs:
 * a model is available only when enabled with the exact provider, id and
 * variant. A failed or timed-out catalog request rethrows naming the outage, so
 * callers fail closed without misreporting it as an unavailable model. An
 * invalid reference throws before any catalog request is sent.
 */
function modelLookup(context: PluginContext): ReadinessModelLookup {
  const cache = new Map<string, CatalogCacheEntry>()
  const inFlight = new Map<string, InFlightCatalog>()
  return async (model, directory, signal) => {
    const ref = parseModelRef(model)
    signal?.throwIfAborted()
    const hit = cache.get(directory)
    try {
      let data: CatalogData
      if (hit !== undefined && hit.expiresAt > Date.now()) {
        ;({ data } = hit)
      } else {
        const entry = getOrStartCatalog(context, directory, cache, inFlight)
        data = await awaitSharedCatalog(entry, directory, inFlight, signal)
      }
      return data.some(
        (entry) =>
          entry.enabled &&
          entry.providerID === ref.providerID &&
          entry.id === ref.id &&
          (!ref.variant || entry.variants.some((variant) => variant.id === ref.variant)),
      )
    } catch (error) {
      // Caller cancellation keeps its own error; only host outages are relabelled.
      if (signal?.aborted) {
        throw error
      }
      throw new Error(`model catalog lookup failed: ${errorMessage(error)}`, { cause: error })
    }
  }
}

/** Install the server-side tools and commands exposed by the Makina plugin. */
export async function setupMakina(
  context: PluginContext,
  options: MakinaSetupOptions = {},
): Promise<() => Promise<void>> {
  const sessions = await pluginSessions(context)
  const recordStage = stageRecorder(appendDiagnostic)
  const unload = await startMakina(openCodeHost(context, sessions, recordStage), options)
  return async () => {
    try {
      await unload()
    } finally {
      await recordStage.drain()
    }
  }
}

/** Why a run's location may unload under it, and what then happens. */
export function anchorFailureNotice(planPath: string, cause: string): string {
  return `Makina could not keep this location loaded for ${planPath}: ${cause}. OpenCode unloads a location without executing sessions after its experimental.location_idle_timeout (60 minutes by default), which interrupts the run; it resumes automatically once the location reloads, or never unloads with experimental.location_idle_timeout set to false.`
}
