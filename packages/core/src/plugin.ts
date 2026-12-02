import { abortBackgroundRuns, drainBackgroundRuns } from "./backgroundRun.ts"
import { setHostConcurrencyCeiling } from "./configBasic.ts"
import { appendDiagnostic } from "./diagnostics.ts"
import { directWorkflows } from "./directWorkflows.ts"
import { disposeInOrder, failAfterCleanup } from "./dispose.ts"
import { errorMessage } from "./errorMessage.ts"
import type { HostPlatform } from "./hostPlatform.ts"
import { unsupportedHostRefusal } from "./hostSupport.ts"
import { ignoreRejection, noop } from "./noop.ts"
import { Planning } from "./planning.ts"
import { autoResumeInterruptedRuns, DEFAULT_LOCK_WAIT } from "./pluginAutoResume.ts"
import { makinaCommands } from "./pluginCommands.ts"
import {
  type AutoResumeScope,
  type Log,
  type MakinaHost,
  type MakinaSetupOptions,
  type PluginWorkflows,
  toolCallingOf,
} from "./pluginContract.ts"
import { PluginLifetime, trackingInto } from "./pluginLifetime.ts"
import { makinaTools } from "./pluginTools.ts"
import { RepairAgents } from "./repairAgent.ts"
import { interruptSession } from "./runControl.ts"
import { HOST_REQUEST_TIMEOUT_MS, type SessionApi } from "./sessions.ts"
import { trackAutoResumePass } from "./supervisedRuns.ts"
import { resumeWatchAtLoad } from "./watchResume.ts"

/** Owner named in the aggregated failure of plugin unload cleanup. */
const PLUGIN_CLEANUP_LABEL = "makina plugin"

/**
 * The repairs and planning a chat starts, and the session set they record into. Unload interrupts any
 * session in that set that its owner's finish did not release.
 */
function chatWorkflows(host: MakinaHost, log: Log) {
  const chatSessions = new Set<string>()
  const tracking = trackingInto(chatSessions)
  const repairs = new RepairAgents(
    {
      api: host.sessions.api,
      modelExists: host.modelExists,
      toolCalling: toolCallingOf(host),
      onTaskStage: host.onTaskStage,
    },
    tracking,
  )
  const planning = new Planning(host.sessions.api, host.modelExists, log, {
    toolCalling: toolCallingOf(host),
    tracking,
  })
  return {
    repairs,
    planning,
    /** Planning and repairs stop their own sessions, then any session a finish left live is interrupted. */
    dispose: () =>
      disposeInOrder(
        [
          () => planning.dispose(),
          () => repairs.dispose(),
          () => interruptLiveSessions(host.sessions.api, chatSessions, log),
        ],
        PLUGIN_CLEANUP_LABEL,
      ),
  }
}

/** Bind what the tools, commands and auto-resume of one plugin instance run through. */
function pluginWorkflows(
  host: MakinaHost,
  chat: Pick<PluginWorkflows, "repairs" | "planning">,
  lifetime: PluginLifetime,
  log: Log,
): PluginWorkflows {
  return {
    api: host.sessions.api,
    log,
    modelExists: host.modelExists,
    repairs: chat.repairs,
    planning: chat.planning,
    lifetime,
    keepRunLocationLoaded: host.keepRunLocationLoaded,
    toolCalling: toolCallingOf(host),
    onTaskStage: host.onTaskStage,
  }
}

/** Interrupts each session still recorded after its owner's teardown; a session its finish released is gone. */
function interruptLiveSessions(api: SessionApi, sessions: Set<string>, log: Log): Promise<void> {
  return Promise.all(
    [...sessions].map((id) => interruptSession(api, id, HOST_REQUEST_TIMEOUT_MS, log)),
  ).then(noop)
}

/**
 * Refuses a system makina does not run on before anything is registered, since every command would
 * fail there later and obscurely. No disposer reaches the host on a failed start, so the host's
 * sessions are disposed here.
 */
async function requireSupportedHost(
  host: MakinaHost,
  platform: HostPlatform | undefined,
): Promise<void> {
  const unsupported = unsupportedHostRefusal(platform)
  if (unsupported !== undefined) {
    await failAfterCleanup(
      new Error(unsupported),
      [() => host.sessions.dispose()],
      PLUGIN_CLEANUP_LABEL,
    )
  }
}

/**
 * Install Makina's tools and commands on `host`, then auto-resume its
 * interrupted runs; the returned unload aborts and drains this instance's work.
 * @throws {Error} A refusal on a system makina does not run on, after the host's sessions are disposed.
 */
async function startMakina(
  host: MakinaHost,
  options: MakinaSetupOptions = {},
): Promise<() => Promise<void>> {
  await requireSupportedHost(host, options.platform)
  const { sessions } = host
  setHostConcurrencyCeiling(host.concurrencyCeiling)
  const { autoResumeLockWait = DEFAULT_LOCK_WAIT } = options
  const log: Log = options.log ?? appendDiagnostic
  const chat = chatWorkflows(host, log)
  // Unload aborts pending admissions and deferred auto-resume waits, then waits for them.
  const lifetime = new PluginLifetime()
  const workflows = pluginWorkflows(host, chat, lifetime, log)
  let registered: Awaited<ReturnType<typeof registerWorkflows>>
  try {
    registered = await registerWorkflows(host, workflows)
  } catch (error) {
    // No disposer reaches the host on failure, so release everything built so far here.
    lifetime.end()
    return failAfterCleanup(
      error,
      [() => chat.dispose(), () => sessions.dispose()],
      PLUGIN_CLEANUP_LABEL,
    )
  }
  if (host.resumesSavedRuns !== false) {
    const { directory, currentSessionId, beforeAdoption, beforeResume } = host
    const lockWait = autoResumeLockWait
    holdAutoResume(
      { ...workflows, directory, currentSessionId, lockWait, beforeAdoption, beforeResume },
      log,
    )
    // After the pass started, so the resumed watch's first pass waits for the runs it adopts.
    if (directory !== undefined) {
      ignoreRejection(lifetime.hold(resumeWatchAtLoad(workflows, directory)))
    }
  }
  return async () => {
    lifetime.end()
    // Only this instance's runs; another location's instance keeps owning its own.
    abortBackgroundRuns(lifetime)
    // A run admitted during unload registers itself already aborted before this settles.
    await lifetime.settled()
    // Session hooks outlive the drain: an aborted run's roles keep the raw-shell
    // restriction and their environments until every one of them has stopped.
    // The tools go only after the drain, so no in-flight run loses its tool mid-settle.
    await disposeInOrder(
      [
        // Every held direct workflow settled above, so no start reaches an unloading instance.
        () => Promise.resolve(registered.unbindDirect()),
        () => chat.dispose(),
        () => drainBackgroundRuns(lifetime),
        () => registered.tools.dispose(),
        () => sessions.dispose(),
      ],
      PLUGIN_CLEANUP_LABEL,
    )
  }
}

/** Hold one startup auto-resume pass for the instance's lifetime; its failure is logged, never rejected. */
function holdAutoResume(scope: AutoResumeScope, log: Log): void {
  ignoreRejection(
    scope.lifetime.hold(
      trackAutoResumePass(
        autoResumeInterruptedRuns(scope).catch((error) =>
          log(`makina auto-resume failed: ${errorMessage(error)}`),
        ),
      ),
    ),
  )
}

/**
 * Register the server tools, then the commands, then bind the direct workflows of a host that
 * takes them, and return the tools' disposer and the unbind for unload. When a later step fails,
 * the already-installed tools are removed before the failure propagates, so a failed setup leaves
 * no Makina tool behind.
 * @throws {unknown} The registration failure, or it aggregated with a failed tool removal.
 */
async function registerWorkflows(
  host: MakinaHost,
  workflows: PluginWorkflows,
): Promise<{
  tools: Awaited<ReturnType<MakinaHost["registerTools"]>>
  unbindDirect: () => void
}> {
  const direct = directWorkflows(workflows, host.planningAsk)
  const tools = await host.registerTools(makinaTools(workflows, toolCallingOf(host), direct))
  try {
    await host.registerCommands(makinaCommands(workflows, host))
    const unbindDirect = host.bindDirectWorkflows?.(direct) ?? noop
    return { tools, unbindDirect }
  } catch (error) {
    return failAfterCleanup(error, [() => tools.dispose()], PLUGIN_CLEANUP_LABEL)
  }
}

export { startMakina }
