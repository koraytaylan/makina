import { realpath } from "node:fs/promises"
import { basename, isAbsolute, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { type ApprovalControl, startApprovalControl } from "./approvalControl.ts"
import { APPROVAL_LANDING, LEGACY_APPROVAL_PREFIX } from "./approvalWording.ts"
import { approvePlan, preselectLegacyDraft, startPlanAuthor } from "./author.ts"
import {
  abortBackgroundRun,
  abortBackgroundRuns,
  backgroundRunActive,
  backgroundRunKey,
  backgroundRunResumeAttempts,
  clearAutoResumeMarker,
  drainBackgroundRuns,
  readAutoResumeMarker,
  SELF_REPAIR_REASON,
  trackBackgroundRun,
  UNLOAD_REASON,
  writeAutoResumeMarker,
} from "./backgroundRun.ts"
import { factoryStateSlugs, INVALID_CHECKPOINT_REFUSAL, loadCheckpoint } from "./checkpoint.ts"
import {
  acquireSelfRepairLock,
  LockHeldError,
  runIsStoppable,
  runLockIsLive,
  selfRepairIsLive,
} from "./checkpointLock.ts"
import { requestStop, stopRequested } from "./checkpointStop.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import {
  APPROVE_COMMAND_NAME,
  BASE_BRANCH_CONFIG_KEY,
  CONCURRENCY_CONFIG_KEY,
  CONFIG_EDIT_KEYS,
  configKeyList,
  IMPLEMENT_COMMAND_NAME,
  INIT_COMMAND_TEXT,
  LAND_STRATEGY_CONFIG_KEY,
  PLAN_COMMAND_NAME,
  PRODUCT_NAME,
  REPAIR_COMMAND_NAME,
  STOP_COMMAND_NAME,
  STOP_PLAN_ARGUMENT_HINT,
  STOP_PLAN_COMMAND_TEXT,
  STOP_PLAN_EXAMPLE_ARGUMENT,
  SUMMARY_COMMAND_NAME,
} from "./commandText.ts"
import {
  factoryConfigPath,
  loadFactoryConfig,
  parseFactoryConfig,
  readFactoryConfig,
  writeFactoryConfigText,
} from "./config.ts"
import { setHostConcurrencyCeiling } from "./configBasic.ts"
import { editedConfig } from "./configEdit.ts"
import { appendDiagnostic } from "./diagnostics.ts"
import { disposeInOrder, failAfterCleanup } from "./dispose.ts"
import { asRefusal, errorMessage, isRefusal, refusalOf, refusalReason } from "./errorMessage.ts"
import { executionBaselineIssues } from "./executionBaseline.ts"
import { INVOKING_SESSION_ID_KEY, SESSION_ID_FIELD } from "./externalKeys.ts"
import {
  ACTIVITY_WARNINGS_PREFIX,
  type FactoryStart,
  LOCK_RELEASE_FAILED_PREFIX,
  startFactory,
} from "./factory.ts"
import { INTERRUPTED_BEFORE_START } from "./factoryAdmission.ts"
import { manualResumeAdvice, STOPPED_REPORT_SEPARATOR } from "./factoryReport.ts"
import { interruptedCause, STOP_CAUSE_SUFFIX_SEPARATOR } from "./factoryStop.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import { unlessAbsent } from "./fsPath.ts"
import { owningCheckoutRoot, repositoryRoot, tryRepositoryRoot } from "./gitRepository.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { initializeMakina } from "./init.ts"
import { ignoreRejection, noop } from "./noop.ts"
import {
  approveCommandPrefixPattern,
  commandArgument,
  implementCommandPrefixPattern,
  initCommandPrefixPattern,
  planCommandPrefixPattern,
  stopPlanCommandPrefixPattern,
} from "./patterns.ts"
import {
  implementInvocation,
  MAKINA_PERMISSIONS,
  type MakinaPermissionName,
  permissionCallName,
  toolResult,
} from "./permissions.ts"
import { loadPlan, validatePlan } from "./plan.ts"
import { PLANNING_ACTIONS, Planning, type PlanningAction } from "./planning.ts"
import { approvePlanningBranch } from "./planningApproval.ts"
import { planToolCallingNote } from "./planningPrompts.ts"
import { listPlanningRecords, selectPlanningRecord } from "./planningRecords.ts"
import { planRecordRelPath, relativeInside, requirePublishedPlan } from "./planPaths.ts"
import { isPlainRecord } from "./record.ts"
import { recoverFactoryRun } from "./recover.ts"
import { RepairAgents } from "./repairAgent.ts"
import { resolvePlanDir } from "./resolvePlanDir.ts"
import { interruptSession, parentAbortCause, startStopMonitor } from "./runControl.ts"
import {
  isFatalRunFault,
  repairUntilResumed,
  resumesDirectly,
  type SelfRepairAdmission,
} from "./selfRepair.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import {
  admitSessionPrompt,
  notifier,
  type ProgressUpdate,
  startActivityHeartbeat,
} from "./sessionActivity.ts"
import { isSessionLostError } from "./sessionFailure.ts"
import {
  type CommandRequest,
  HOST_REQUEST_TIMEOUT_MS,
  type SessionApi,
  sessionCheckoutRoot,
  sessionLocation,
} from "./sessions.ts"
import { executeTaskAction } from "./taskAction.ts"
import { TASK_ACTION, TASK_INSTRUCTIONS_LIMIT } from "./taskOrchestratorTypes.ts"
import { type FactoryConfig, LAND_STRATEGIES, type Plan, type ToolCalling } from "./types.ts"

type Log = (message: string) => void

/**
 * A tool's answer to the model. `failed` marks a start that was refused or failed, so a host can
 * flag the answer as an error; a report or a successful admission never sets it.
 */
interface MakinaToolResult {
  readonly content: string
  readonly failed?: true
}

/** One model-facing tool; the host adds its namespace and permission wiring. */
interface MakinaTool {
  readonly name: string
  readonly description: string
  /** JSON Schema of the tool's input. */
  readonly input: Readonly<Record<string, unknown>>
  /** Absent for a tool every role may call. */
  readonly permission?: MakinaPermissionName
  readonly execute: (input: unknown, execution: ToolExecution) => Promise<MakinaToolResult>
}

/** The calling session, its cancellation, and optional host progress for one tool call. */
type ToolExecution = Pick<CommandRequest, "sessionID"> & {
  readonly signal: AbortSignal
  readonly progress?: ProgressUpdate
}

/** One slash command. */
interface MakinaCommand {
  readonly name: string
  readonly description: string
  readonly execute: (request: CommandRequest) => Promise<void>
}

/** What one host instance gives the core. */
interface MakinaHost {
  /** How the model calls plugin tools, which shapes the tool and prompt wording; undefined means Code Mode. */
  readonly toolCalling?: ToolCalling
  /** Session adapter, disposed last on unload, after every background run drained. */
  readonly sessions: { readonly api: SessionApi; readonly dispose: () => Promise<void> }
  /** Directory this instance loaded for, read when needed; undefined skips auto-resume. */
  readonly directory: string | undefined
  /**
   * The conversation this instance is loaded into, when the host knows it. A saved run whose invoking
   * session can no longer be read reports to this conversation instead.
   */
  readonly currentSessionId?: string
  /** Bounded, fail-closed catalog check of one model reference. */
  readonly modelExists: ReadinessModelLookup
  /** The stop-plan command's description, which names the confirmation this host shows. */
  readonly stopPlanDescription: string
  /** Install the tools in order; the returned dispose removes them. */
  readonly registerTools: (
    tools: readonly MakinaTool[],
  ) => Promise<{ dispose: () => Promise<void> }>
  readonly registerCommands: (commands: readonly MakinaCommand[]) => Promise<unknown>
  /** Move the invoking session into an initialized checkout; absent, `/makina-init` refuses first. */
  readonly moveSession?: (sessionId: string, directory: string) => Promise<void>
  /**
   * Whether startup may adopt and resume saved runs. A host whose session API cannot create or
   * prompt role sessions sets this false, so it never takes over a run it cannot drive; undefined means true.
   */
  readonly resumesSavedRuns?: boolean
  /** The most concurrent subagents the host runs; `concurrency` above it is refused. Absent means no ceiling. */
  readonly concurrencyCeiling?: number
  /** Keep a background run's invoking location loaded until the returned release settles. */
  readonly keepRunLocationLoaded?: (
    run: Pick<RunDependencies, "invokingSessionID" | "log" | "plan" | "root">,
  ) => () => Promise<void>
}

/** Leading word of a failed run's report. */
const FAILED_REPORT_PREFIX = "failed: "

/** Host-reload auto-resume attempts per run; at this count the next instance reports manual resume instead. */
const MAX_AUTO_RESUME_ATTEMPTS = 3
/** Lock polls while an unloaded predecessor drains; about 100 s in total with the backoff below. */
const AUTO_RESUME_LOCK_RETRIES = 24
/** First lock retry delay; each later retry doubles it up to the cap. */
const AUTO_RESUME_LOCK_RETRY_MS = 250
/** Upper bound for one lock retry delay. */
const AUTO_RESUME_LOCK_RETRY_MAX_MS = 5000
/**
 * Exact checkpoint stop cause the factory records for a host unload (an abort
 * reason that is not a stop request is saved through {@link interruptedCause}).
 */
const UNLOAD_STOP_CAUSE = interruptedCause(UNLOAD_REASON)
/** Implementation tool answer when this plugin instance is unloading and admits no run. */
const UNLOADING_REFUSAL = "Makina factory refused to start: plugin is unloading"
/** `/makina-init` refuses with this before any scaffold when the host cannot move the session. */
const INIT_MOVE_UNAVAILABLE_REFUSAL =
  "refused: host cannot move this session to the initialized directory"
/** Owner named in the aggregated failure of plugin unload cleanup. */
const PLUGIN_CLEANUP_LABEL = "makina plugin"

/**
 * One plugin instance's lifetime. Ending it aborts every pending admission and
 * deferred auto-resume wait, refuses new starts, and lets unload wait until each
 * held admission has either refused or registered its run for abort and drain.
 */
class PluginLifetime {
  private readonly controller = new AbortController()
  private readonly pending = new Set<Promise<unknown>>()

  /** Aborted once the host unloads this plugin instance. */
  get signal(): AbortSignal {
    return this.controller.signal
  }

  /** Keep unload waiting for `work`, which must settle promptly after the signal aborts. */
  hold<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work)
    const release = (): void => {
      this.pending.delete(work)
    }
    work.then(release, release)
    return work
  }

  /** Abort pending admissions and waits; idempotent. */
  end(): void {
    this.controller.abort(new Error(UNLOAD_REASON))
  }

  /** Resolve once every held admission has settled, including ones held while waiting. */
  async settled(): Promise<void> {
    if (this.pending.size === 0) {
      return
    }
    await Promise.allSettled([...this.pending])
    await this.settled()
  }
}

/** One in-process guard shared by every reloaded plugin instance. */
function autoResumeGuard(): Set<string> {
  return reloadSafeRegistry("auto-resumes", () => new Set<string>())
}

/**
 * The repairs and planning a chat starts, and the session set they record into. Unload interrupts any
 * session in that set that its owner's finish did not release.
 */
function chatWorkflows(host: MakinaHost, log: Log) {
  const chatSessions = new Set<string>()
  const tracking = trackingInto(chatSessions)
  const repairs = new RepairAgents(
    host.sessions.api,
    host.modelExists,
    tracking,
    toolCallingOf(host),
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

/** Tracking that records each spawned session in `sessions` until its finish removes it. */
function trackingInto(sessions: Set<string>): {
  trackSession: (id: string) => void
  untrackSession: (id: string) => void
} {
  return {
    trackSession: (id) => {
      sessions.add(id)
    },
    untrackSession: (id) => {
      sessions.delete(id)
    },
  }
}

/** Interrupts each session still recorded after its owner's teardown; a session its finish released is gone. */
function interruptLiveSessions(api: SessionApi, sessions: Set<string>, log: Log): Promise<void> {
  return Promise.all(
    [...sessions].map((id) => interruptSession(api, id, HOST_REQUEST_TIMEOUT_MS, log)),
  ).then(noop)
}

/**
 * Install Makina's tools and commands on `host`, then auto-resume its
 * interrupted runs; the returned unload aborts and drains this instance's work.
 */
async function startMakina(
  host: MakinaHost,
  options: MakinaSetupOptions = {},
): Promise<() => Promise<void>> {
  const { sessions, modelExists } = host
  const { api } = sessions
  setHostConcurrencyCeiling(host.concurrencyCeiling)
  const { autoResumeLockWait = DEFAULT_LOCK_WAIT } = options
  const log: Log = options.log ?? appendDiagnostic
  const chat = chatWorkflows(host, log)
  // Unload aborts pending admissions and deferred auto-resume waits, then waits for them.
  const lifetime = new PluginLifetime()
  const workflows: PluginWorkflows = {
    api,
    log,
    modelExists,
    repairs: chat.repairs,
    planning: chat.planning,
    lifetime,
    keepRunLocationLoaded: host.keepRunLocationLoaded,
    toolCalling: toolCallingOf(host),
  }
  let tools: Awaited<ReturnType<MakinaHost["registerTools"]>>
  try {
    tools = await registerWorkflows(host, workflows)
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
    const { directory, currentSessionId } = host
    holdAutoResume({ ...workflows, directory, currentSessionId, lockWait: autoResumeLockWait }, log)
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
        () => chat.dispose(),
        () => drainBackgroundRuns(lifetime),
        () => tools.dispose(),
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
      autoResumeInterruptedRuns(scope).catch((error) =>
        log(`makina auto-resume failed: ${errorMessage(error)}`),
      ),
    ),
  )
}

/**
 * Register the server tools, then the commands, and return the tools' disposer for unload. When the
 * commands fail, the already-installed tools are removed before the failure propagates, so a
 * failed setup leaves no Makina tool behind.
 * @throws {unknown} The registration failure, or it aggregated with a failed tool removal.
 */
async function registerWorkflows(
  host: MakinaHost,
  workflows: PluginWorkflows,
): Promise<Awaited<ReturnType<MakinaHost["registerTools"]>>> {
  const tools = await host.registerTools(makinaTools(workflows, toolCallingOf(host)))
  try {
    await host.registerCommands(makinaCommands(workflows, host))
  } catch (error) {
    return failAfterCleanup(error, [() => tools.dispose()], PLUGIN_CLEANUP_LABEL)
  }
  return tools
}

/** Host capabilities one plugin instance binds to its tools and commands. */
interface PluginWorkflows {
  api: SessionApi
  log: Log
  /** Shared host catalog lookup for the run's role models. */
  modelExists: ReadinessModelLookup
  repairs: RepairAgents
  planning: Planning
  /** Plugin lifetime; unloading aborts admissions, runs and approval proofs before anything lands. */
  lifetime: PluginLifetime
  /** The host's location keeper for background runs, required so no supervision path drops it. */
  keepRunLocationLoaded: MakinaHost["keepRunLocationLoaded"]
  /** How the host's model calls the core tools, which shapes the advice the run notices give. */
  toolCalling: ToolCalling
}

/** Bounded backoff an auto-resume spends waiting for an unloaded predecessor's run lock. */
interface LockWaitBudget {
  /** Lock polls after the first before the marker is kept and the conversation told. */
  retries: number
  /** First retry delay in milliseconds; each later retry doubles it up to `maxDelayMs`. */
  baseDelayMs: number
  /** Upper bound for one retry delay in milliseconds. */
  maxDelayMs: number
}

const DEFAULT_LOCK_WAIT: LockWaitBudget = {
  retries: AUTO_RESUME_LOCK_RETRIES,
  baseDelayMs: AUTO_RESUME_LOCK_RETRY_MS,
  maxDelayMs: AUTO_RESUME_LOCK_RETRY_MAX_MS,
}

/** Internal setup options; the host entrypoint passes none, so production uses the defaults. */
interface MakinaSetupOptions {
  /** Test seam replacing the auto-resume lock-wait budget. */
  autoResumeLockWait?: LockWaitBudget
  /** Test seam observing plugin log lines; the host offers plugins no log API, so it defaults to a no-op. */
  log?: Log
}

type AutoResumeScope = Pick<
  PluginWorkflows,
  "api" | "modelExists" | "log" | "lifetime" | "repairs" | "keepRunLocationLoaded" | "toolCalling"
> & {
  /** The directory this instance loaded for, naming the checkout scanned for interrupted runs. */
  directory: string | undefined
  /** This instance's own conversation, the fallback a saved run reports to once its invoking session is unreadable. */
  currentSessionId: string | undefined
  /** Backoff budget for a predecessor's still-held run lock. */
  lockWait: LockWaitBudget
}

/**
 * Resume runs that a previous plugin instance aborted for a host unload, and
 * adopt failed runs nothing repairs for automatic repair. The
 * checkpoint already owns the plan, base and accepted work; only admission and
 * the final report need to be re-established in this plugin instance. Runs,
 * markers and background keys live under the checkout root, so a host opened
 * in a subdirectory scans the same root that implementation commands use.
 */
async function autoResumeInterruptedRuns(scope: AutoResumeScope): Promise<void> {
  const { directory, log } = scope
  if (!directory) {
    return
  }
  // A folder outside Git cannot own a factory run.
  // A factory worktree location resolves to the checkout that owns its factory state.
  const root = await owningCheckoutRoot(directory).catch(async (error: unknown) => {
    // Git's own failure outside a work tree is the expected skip, so it logs only when Git sees a work tree.
    if (isRefusal(errorMessage(error))) {
      return
    }
    if ((await tryRepositoryRoot(directory)) !== undefined) {
      log(`auto-resume skipped for ${directory}: ${errorMessage(error)}`)
    }
  })
  if (!root) {
    return
  }
  const slugs = await factoryStateSlugs(root).catch((error: unknown) => {
    log(`auto-resume could not list saved runs under ${root}: ${errorMessage(error)}`)
    return []
  })
  await Promise.allSettled(
    slugs.map(async (slug) => {
      try {
        // A run an unload interrupted has a marker; an idle failed run is adopted
        // for automatic repair; every other saved run is not ours to judge.
        const marked = readAutoResumeMarker(root, slug) !== undefined
        if (!(marked || (await adoptFailedRun(root, slug, log)))) {
          return
        }
        const key = backgroundRunKey(root, slug)
        const guard = autoResumeGuard()
        if (guard.has(key)) {
          return
        }
        guard.add(key)
        try {
          await resumeInterruptedRun({ ...scope, directory, root, slug })
        } finally {
          guard.delete(key)
        }
      } catch (error) {
        // allSettled would otherwise drop this slug's failure without a trace.
        log(`makina auto-resume for ${slug} failed: ${errorMessage(error)}`)
      }
    }),
  )
}

/**
 * Mark a failed run that nothing repairs for automatic repair, as if an unload
 * had interrupted its repair: a run that failed while no makina instance
 * supervised it (a host that closed, or a makina without automatic repair)
 * must not stay failed. A stop requested during an earlier repair, a live run
 * or repair, or an unreadable or ownerless checkpoint leaves it alone.
 */
async function adoptFailedRun(root: string, slug: string, log: Log): Promise<boolean> {
  try {
    const checkpoint = await loadCheckpoint(root, slug)
    if (checkpoint?.phase !== "failed" || !checkpoint.invokingSessionID) {
      return false
    }
    if ((await stopRequested(root, slug)) || (await runIsStoppable(root, slug))) {
      return false
    }
    return writeAutoResumeMarker(root, slug, {
      at: Date.now(),
      attempts: 0,
      reason: SELF_REPAIR_REASON,
    })
  } catch (error) {
    log(`makina could not judge the saved run ${slug} for automatic repair: ${errorMessage(error)}`)
    return false
  }
}

/** One marked run, with the directory this instance loaded for. */
type ResumeInput = Omit<AutoResumeScope, "directory"> & {
  directory: string
  root: string
  slug: string
}

/**
 * Resume one marked run. The checkpoint is judged only after the predecessor's
 * run lock is released: an unloaded predecessor saves its stopped checkpoint
 * (with the unload reason) while unwinding under that lock, so reading it any
 * earlier would see a still-running checkpoint and wrongly drop the marker.
 */
async function resumeInterruptedRun(input: ResumeInput): Promise<void> {
  const { log, root, slug } = input
  const loaded: LoadedResume = {}
  if (!(await hostsResume(input))) {
    return
  }
  try {
    const result = await startWhenLockReleases(input, loaded)
    if (result.kind === "held") {
      await noticeResumeHeld(input, result.message)
      return
    }
    if (result.kind === "started") {
      log(`makina auto-resumed ${slug} after a host plugin reload`)
    } else {
      log(`makina auto-resume for ${slug} ended without starting: ${result.kind}`)
    }
  } catch (error) {
    // An unload mid-admission keeps the marker so the next plugin instance retries the run.
    if (input.lifetime.signal.aborted) {
      log(`makina auto-resume for ${slug} abandoned during unload: ${errorMessage(error)}`)
      return
    }
    // A refusal keeps the marker for a later load; every other failure is not retryable.
    if (isRetainableRefusal(errorMessage(error))) {
      retainRefusedMarker(root, slug)
    } else {
      clearAutoResumeMarker(root, slug)
    }
    const cause = resumeFailureCause(errorMessage(error))
    const { checkpoint } = loaded
    if (checkpoint) {
      await noticeResumeNotStarted({ ...input, checkpoint }, cause)
    } else {
      log(`makina auto-resume for ${slug} ${cause}`)
    }
  }
}

/**
 * Whether this plugin instance adopts a marked run. A host may unload an idle
 * instance location, so an instance for any other location (such as a task
 * worktree, removed once its task lands) would host the run only until its own
 * location is unloaded and unload it again. Only the invoking session's
 * location adopts the run; when that session was deleted, the checkout root's
 * work tree does, from its root or any subdirectory of it. A malformed checkpoint
 * is likewise judged there; any other failure to read the checkpoint or the
 * session's location rejects, so the marker is kept.
 */
async function hostsResume(input: ResumeInput): Promise<boolean> {
  const { api, log, root, slug } = input
  const directory = await canonicalDirectory(input.directory)
  const invoking = await loadCheckpoint(root, slug).then(
    (checkpoint) => checkpoint?.invokingSessionID,
    (error: unknown) => {
      // A malformed checkpoint is judged by the resume path, which clears its marker; any other
      // read failure is not a missing record, so it propagates and the marker is kept.
      if (!errorMessage(error).startsWith(INVALID_CHECKPOINT_REFUSAL)) {
        throw error
      }
    },
  )
  if (!invoking) {
    return isRootWorkTreeLocation(directory, root)
  }
  try {
    const location = await sessionLocation(api, invoking, input.lifetime.signal)
    return directory === (await canonicalDirectory(location))
  } catch (error) {
    if (!isSessionLostError(error)) {
      throw error
    }
    log(
      `makina auto-resume for ${slug} could not read its invoking session: ${errorMessage(error)}`,
    )
    return isRootWorkTreeLocation(directory, root)
  }
}

/**
 * Whether `directory` lies in the checkout root's own work tree, at its root or in a subdirectory.
 * A factory worktree is a separate work tree, so it never does, and a directory outside Git never does.
 */
async function isRootWorkTreeLocation(directory: string, root: string): Promise<boolean> {
  const toplevel = await tryRepositoryRoot(directory)
  return (
    toplevel !== undefined &&
    (await canonicalDirectory(toplevel)) === (await canonicalDirectory(root))
  )
}

/**
 * The checkpoint with its invoking session replaced by this instance's conversation when the saved
 * one was deleted. A saved session that ended, or that belongs to an earlier host session,
 * refuses every notice, so the run's report and notices would never reach the chat. Any other
 * lookup failure is not evidence of a deleted session: it refuses the resume, which keeps the
 * saved session and its marker.
 * @throws {Error} A `refused:` error when the saved session's lookup fails for another reason.
 */
async function reportingCheckpoint(
  input: ResumeInput,
  checkpoint: ResumableCheckpoint,
): Promise<ResumableCheckpoint> {
  const { api, currentSessionId, lifetime, log, slug } = input
  const saved = checkpoint.invokingSessionID
  if (currentSessionId === undefined || saved === currentSessionId) {
    return checkpoint
  }
  try {
    await sessionLocation(api, saved, lifetime.signal)
    return checkpoint
  } catch (error) {
    if (!isSessionLostError(error)) {
      const reason = `cannot read the invoking session ${saved}: ${errorMessage(error)}`
      throw new Error(refusalOf(reason), { cause: error })
    }
    log(
      `makina auto-resume for ${slug} reports to this conversation; its invoking session is unreadable: ${errorMessage(error)}`,
    )
    const reporting: ResumableCheckpoint = { ...checkpoint }
    reporting.invokingSessionID = currentSessionId
    return reporting
  }
}

/** A directory's real path, or its resolved form when it no longer exists. */
async function canonicalDirectory(directory: string): Promise<string> {
  return (await unlessAbsent(realpath(directory))) ?? resolve(directory)
}

/**
 * Label a thrown auto-resume error: a `refused:` error (an unpublished plan, an
 * unavailable inherited model) is a refusal before any work, labelled exactly
 * like a refusal the factory returns, and anything else is a failure.
 */
function resumeFailureCause(message: string): string {
  if (isRefusal(message)) {
    return asRefusal(message)
  }
  return `${FAILED_REPORT_PREFIX}${message}`
}

/** The resumable checkpoint most recently loaded for one resume, kept for its failure notice. */
interface LoadedResume {
  checkpoint?: ResumableCheckpoint
}

/**
 * Keep a marker whose run lock never released and tell the invoking
 * conversation, since the log is silent. The checkpoint may still be the
 * predecessor's running one, so it names the conversation only when it records
 * one; an ownerless checkpoint leaves no notice. An unreadable checkpoint is
 * logged with its cause, and the marker is kept either way.
 */
async function noticeResumeHeld(input: ResumeInput, message: string): Promise<void> {
  const { log, root, slug } = input
  const cause = `deferred because the run lock is still held (${message})`
  let saved: Checkpoint | undefined
  try {
    saved = await loadCheckpoint(root, slug)
  } catch (error) {
    log(
      `makina auto-resume for ${slug} ${cause}; its checkpoint could not be read: ${errorMessage(error)}; the next host reload retries it`,
    )
    return
  }
  if (!saved?.invokingSessionID) {
    log(`makina auto-resume for ${slug} ${cause}; the next host reload retries it`)
    return
  }
  const checkpoint = await reportingCheckpoint(input, saved as ResumableCheckpoint)
  await noticeResumeNotStarted(
    { ...input, checkpoint },
    cause,
    heldResumeAdvice(input.toolCalling, checkpoint.planDir),
  )
}

/**
 * Advice for a resume deferred by a held run lock: the marker survives, so the
 * next reload retries automatically, but a reload may never come and the lock
 * was only observed held during the bounded wait, so the manual route is
 * offered conditionally on the lock's release rather than as an instruction now.
 */
function heldResumeAdvice(toolCalling: ToolCalling, planDir: string): string {
  return `The saved run and its automatic resume are preserved; the next host reload retries it, or once the lock is released you can resume it manually with ${implementInvocation(toolCalling, planDir)}.`
}

/**
 * Keep a refused resume's marker for the next makina load, spending one reload
 * attempt, so a corrected plan or configuration resumes without manual action
 * while MAX_AUTO_RESUME_ATTEMPTS still bounds the retries.
 */
function isRetainableRefusal(message: string): boolean {
  return isRefusal(message) && !message.startsWith(INVALID_CHECKPOINT_REFUSAL)
}

function retainRefusedMarker(root: string, slug: string): void {
  const prior = readAutoResumeMarker(root, slug)?.attempts ?? 0
  writeAutoResumeMarker(root, slug, { at: Date.now(), attempts: prior + 1, reason: UNLOAD_REASON })
}

/** Advice for a refused resume whose marker is kept: the next load retries it, or the user can start it now. */
function retainedResumeAdvice(
  toolCalling: ToolCalling,
  planDir: string,
  attempts: number | undefined,
): string {
  let spent: string
  if (attempts === undefined) {
    spent = ""
  } else {
    spent = ` (${attempts} of ${MAX_AUTO_RESUME_ATTEMPTS} reload attempts used)`
  }
  return `The saved run and its automatic resume are kept${spent}: the next ${PRODUCT_NAME} load of this repository retries it once the cause above is fixed; to start it now, run ${implementInvocation(toolCalling, planDir)}.`
}

/** Advice for an auto-resume that cleared its marker: only a manual start resumes the run. */
function clearedResumeAdvice(toolCalling: ToolCalling, planDir: string): string {
  return `The saved run is preserved; resume it manually with ${implementInvocation(toolCalling, planDir)}.`
}

/** How one auto-resume attempt settled once no live run lock blocked it. */
type ResumeOutcome = "started" | "refused" | "abandoned" | "not-resumable" | "skipped"

type LockWaitResult = { kind: ResumeOutcome } | { kind: "held"; message: string }

/**
 * Start the resumed run once the unloaded predecessor releases its run lock.
 * The wait polls the run lock with runLockIsLive and bounded backoff before
 * calling admission, so a held lock does not repeat admission or plan and
 * config loading per attempt and the marker is kept. If the lock is contested
 * between that liveness probe and startFactory's acquireLock, the resulting
 * LockHeldError is thrown before any preflight runs and spends the same retry
 * budget. It abandons without starting when the plugin unloads or another run
 * claimed the marker; an unloaded predecessor still draining in this process is
 * awaited within that budget. Lock retries never spend the host-reload attempt budget.
 */
async function startWhenLockReleases(
  input: ResumeInput,
  loaded: LoadedResume,
  attempt = 0,
): Promise<LockWaitResult> {
  const { root, slug } = input
  const { signal } = input.lifetime
  if (attempt > 0) {
    await abortableDelay(lockRetryDelay(input.lockWait, attempt), signal)
  }
  if (signal.aborted || !readAutoResumeMarker(root, slug)) {
    return { kind: "abandoned" }
  }
  // The unloaded predecessor still drains in this process: wait for its outcome within the same
  // bounded budget as a held lock, then judge the marker; abandoning here would never resume.
  if (backgroundRunActive(backgroundRunKey(root, slug))) {
    if (attempt >= input.lockWait.retries) {
      return { kind: "held", message: `the unloaded run for plan '${slug}' is still draining` }
    }
    return startWhenLockReleases(input, loaded, attempt + 1)
  }
  let message = `a makina run appears active for plan '${slug}'`
  try {
    // An indeterminate lock owner is held, not a failure: retry and keep the marker.
    if (!(await runLockIsLive(root, slug))) {
      return { kind: await resumeReleasedRun(input, loaded) }
    }
  } catch (error) {
    if (!(error instanceof LockHeldError)) {
      throw error
    }
    message = errorMessage(error)
  }
  if (attempt >= input.lockWait.retries) {
    return { kind: "held", message }
  }
  return startWhenLockReleases(input, loaded, attempt + 1)
}

/**
 * Judge and start a marked run once no live lock guards its checkpoint: a
 * checkpoint that a host unload did not stop clears the marker, a kill-switch
 * marker left by a stop requested while the unloaded predecessor drained clears
 * it and tells the conversation, an exhausted reload budget does the same, and
 * otherwise the run is admitted with the attempts its freshly read marker records.
 */
async function resumeReleasedRun(input: ResumeInput, loaded: LoadedResume): Promise<ResumeOutcome> {
  const { root, slug } = input
  const saved = await resumableCheckpoint(root, slug)
  const checkpoint = saved && (await reportingCheckpoint(input, saved))
  loaded.checkpoint = checkpoint
  if (!checkpoint) {
    clearAutoResumeMarker(root, slug)
    return "not-resumable"
  }
  // The predecessor's acquireLock cleared older markers and its stop monitor was
  // already stopping for the unload, so a present marker is a user or dashboard
  // stop that its checkpoint could not record; the next acquireLock clears it.
  if (await stopRequested(root, slug)) {
    clearAutoResumeMarker(root, slug)
    await noticeResumeNotStarted(
      { ...input, checkpoint },
      "skipped because a stop was requested while the unloaded run was stopping",
    )
    return "skipped"
  }
  const marker = readAutoResumeMarker(root, slug)
  if (!marker) {
    return "abandoned"
  }
  if (marker.attempts >= MAX_AUTO_RESUME_ATTEMPTS) {
    clearAutoResumeMarker(root, slug)
    await noticeResumeNotStarted(
      { ...input, checkpoint },
      `skipped after ${marker.attempts} host reload attempts`,
    )
    return "skipped"
  }
  return startResumedRun(input, checkpoint, marker.attempts)
}

/** Exponential backoff for one lock retry, capped so the whole wait stays bounded. */
function lockRetryDelay(budget: LockWaitBudget, attempt: number): number {
  return Math.min(budget.baseDelayMs * 2 ** (attempt - 1), budget.maxDelayMs)
}

/**
 * Sleep that resolves early, without throwing, when the signal aborts or has
 * already aborted; node:timers/promises clears the timer and its abort listener.
 */
function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return delay(milliseconds, undefined, { signal }).catch(() => undefined)
}

type ResumableCheckpoint = Checkpoint & { [INVOKING_SESSION_ID_KEY]: string }

/** A run's validated inputs; admission adds the run signal and the fail-closed model lookup. */
type RunDependencies = Omit<FactoryDeps, "signal" | "modelExists">

/**
 * Bind the validated plan and settings to the invoking repository and
 * conversation. Role turns carry no delivery mode: each prompts its own fresh
 * role session.
 * @throws {Error} A `refused:` error for every {@link loadRunTarget} failure.
 */
async function runDependencies(
  context: Pick<RunDependencies, "api" | "log" | "root" | "invokingSessionID" | "toolCalling">,
  planArg: string,
): Promise<RunDependencies> {
  const { api, log, root, [INVOKING_SESSION_ID_KEY]: invokingSessionId, toolCalling } = context
  const { plan, config } = await loadRunTarget(root, planArg)
  return { api, root, plan, config, [INVOKING_SESSION_ID_KEY]: invokingSessionId, log, toolCalling }
}

/**
 * Admit a resumed factory run and deliver its final report to the invoking
 * conversation. A refusal clears the marker and tells the conversation; an
 * unload during admission abandons the attempt and keeps the marker (a run
 * admitted mid-unload is aborted with a fresh marker instead).
 */
/** An unload interrupted this failed run's automatic repair: continue the repair, not the run. */
function resumeFailedRepair(
  input: ResumeInput,
  checkpoint: ResumableCheckpoint,
  dependencies: RunDependencies,
  priorAttempts: number,
): "started" {
  clearAutoResumeMarker(input.root, input.slug)
  deliverRunReport(dependencies, Promise.resolve(failedRunReport(checkpoint)), input, priorAttempts)
  return "started"
}

async function startResumedRun(
  input: ResumeInput,
  checkpoint: ResumableCheckpoint,
  priorAttempts: number,
): Promise<Extract<ResumeOutcome, "started" | "refused" | "abandoned">> {
  const { api, log, root, slug, toolCalling } = input
  const { [INVOKING_SESSION_ID_KEY]: invokingSessionId } = checkpoint
  const dependencies = await runDependencies(
    { api, log, root, [INVOKING_SESSION_ID_KEY]: invokingSessionId, toolCalling },
    checkpoint.planDir,
  )
  if (checkpoint.phase === "failed") {
    return resumeFailedRepair(input, checkpoint, dependencies, priorAttempts)
  }
  const admission = await admitBackgroundRun({
    lifetime: input.lifetime,
    modelExists: input.modelExists,
    priorAttempts,
    dependencies,
  })
  if (admission.kind === "failed") {
    throw admission.error
  }
  if (admission.kind === "cancelled") {
    // A run admitted as the unload landed is tracked and aborted with a fresh
    // marker; its interruption notice, or its final report when no resume is
    // pending, still reaches the conversation. Without an outcome nothing ran.
    if (admission.outcome) {
      deliverRunReport(dependencies, admission.outcome, input, priorAttempts)
    }
    return "abandoned"
  }
  if (admission.kind === "refused" && admission.repairable) {
    clearAutoResumeMarker(root, slug)
    repairRefusedAdmission(dependencies, admission.message, input, priorAttempts)
    return "started"
  }
  if (admission.kind === "refused") {
    // A kill-switch stop during preflight returns like a refusal but is labelled as the stop it is.
    const refused = isRetainableRefusal(admission.message)
    if (refused) {
      retainRefusedMarker(root, slug)
    } else {
      clearAutoResumeMarker(root, slug)
    }
    let cause: string
    if (refused) {
      cause = asRefusal(admission.message)
    } else {
      cause = admission.message
    }
    const attempts = readAutoResumeMarker(root, slug)?.attempts
    let choice: string
    if (refused) {
      choice = retainedResumeAdvice(toolCalling, checkpoint.planDir, attempts)
    } else {
      choice = clearedResumeAdvice(toolCalling, checkpoint.planDir)
    }
    await noticeResumeNotStarted({ api, log, checkpoint, slug, toolCalling }, cause, choice)
    return "refused"
  }
  // The factory cleared the marker on admission; the run carries the spent reload budget.
  deliverRunReport(dependencies, admission.outcome, input, priorAttempts)
  return "started"
}

/**
 * Deliver a background run's settled outcome to its invoking conversation as
 * the framed final report. A run that settles failed is not final: it is
 * repaired automatically and admitted again (see `superviseRun`) until it
 * settles any other way, and only that last settlement is reported. A run a host unload stopped with a recorded resume
 * marker, a remaining reload budget and an auto-resumable checkpoint is not
 * final: the conversation gets one informational interruption notice keeping
 * the stop cause and progress, and the auto-resumed run delivers the final
 * report. A delivery failure goes to the plugin's no-op log sink, leaving no
 * trace because the host offers plugins no log API, and never escapes into the run.
 * While the run is unsettled the host may keep its invoking location loaded,
 * since a host may unload an idle instance location and this run with it; that
 * hold is released before the settlement is reported.
 */
function deliverRunReport(
  deps: RunDependencies,
  outcome: Promise<string>,
  supervision: RunSupervision,
  priorAttempts: number,
): void {
  const { api, log, root } = deps
  const { relPath: planPath, slug } = deps.plan
  const notify = notifier(api, deps.invokingSessionID)
  const releaseLocation = supervision.keepRunLocationLoaded?.(deps) ?? (() => Promise.resolve())
  const settled = async (settlement: RunSettlement): Promise<void> => {
    await releaseLocation()
    if (settlement.repair?.kind === "yielded") {
      return
    }
    if (settlement.repair?.kind === "unloaded") {
      await notify.notice(selfRepairUnloadedNotice(planPath))
      return
    }
    let stopped = ""
    if (settlement.repair?.kind === "stopped") {
      stopped = `\n\nAutomatic repair stopped: ${settlement.repair.reason}`
    }
    if ("error" in settlement) {
      await notify.report(
        `Makina factory failed for ${planPath}: ${errorMessage(settlement.error)}${stopped}`,
      )
      return
    }
    const { attempts } = settlement
    if (await awaitsAutoResume({ root, slug, attempts, log })) {
      await notify.notice(
        autoResumePendingNotice(deps.toolCalling, planPath, slug, settlement.text),
      )
      return
    }
    await notify.report(`Makina factory report for ${planPath}:\n\n${settlement.text}${stopped}`)
    // This final report already carries the manual-resume advice, so the next
    // instance's exhausted-budget notice would repeat it; a failed delivery
    // above keeps the marker so that notice remains the fallback.
    if (attempts !== undefined && attempts >= MAX_AUTO_RESUME_ATTEMPTS) {
      clearAutoResumeMarker(root, slug)
    }
  }
  ignoreRejection(
    superviseRun(deps, outcome, supervision, priorAttempts)
      .then(settled)
      .catch(async (error: unknown) => {
        await releaseLocation()
        log(`makina background report delivery failed: ${errorMessage(error)}`)
      }),
  )
}

/** Plugin capabilities that repair a failed run and admit it again. */
type RunSupervision = Pick<
  PluginWorkflows,
  "modelExists" | "lifetime" | "repairs" | "keepRunLocationLoaded"
>

/**
 * How the automatic repair of a failed run ended without resuming it; `yielded`
 * means another supervisor already holds the repair and delivers its report.
 */
type RepairEnd = { kind: "stopped"; reason: string } | { kind: "unloaded" } | { kind: "yielded" }

/**
 * A run's settled outcome, with the reload attempts its unload marker recorded,
 * read in the same tick as the settlement because the owning instance's drain
 * forgets the run once it settles; `repair` names an automatic repair that a
 * stop or unload ended before it could resume the run.
 */
type RunSettlement = ({ text: string } | { error: unknown }) & {
  attempts: number | undefined
  repair?: RepairEnd
}

/** Await one run's outcome, reading its reload attempts as it settles. */
function settleRun(deps: RunDependencies, outcome: Promise<string>): Promise<RunSettlement> {
  const key = backgroundRunKey(deps.root, deps.plan.slug)
  const attempts = (): number | undefined => backgroundRunResumeAttempts(key, outcome)
  return outcome.then(
    (text) => ({ text, attempts: attempts() }),
    (error: unknown) => ({ error, attempts: attempts() }),
  )
}

/**
 * Await the run and, whenever it settles failed, repair it automatically and
 * admit it again, until a run settles any other way or a stop, unload or fatal
 * host fault ends the repair; resolves with the settlement to report.
 */
function superviseRun(
  deps: RunDependencies,
  outcome: Promise<string>,
  supervision: RunSupervision,
  priorAttempts: number,
): Promise<RunSettlement> {
  let current = outcome
  // A run resumed directly after a role delivery failure is repaired if it fails that way again.
  let resumedDirectly = false
  return repeatSequentially(async (): Promise<RunSettlement | typeof REPEAT> => {
    const settlement = await settleRun(deps, current)
    const cause = await selfRepairCause(deps, settlement)
    if (cause === undefined) {
      return settlement
    }
    const resumeFirst = "error" in settlement && resumesDirectly(settlement.error, resumedDirectly)
    resumedDirectly = resumeFirst
    const repaired = await repairFailedRun(deps, cause, supervision, {
      prior: priorAttempts,
      resumeFirst,
    })
    if ("kind" in repaired) {
      return { ...settlement, repair: repaired }
    }
    current = repaired.outcome
    return REPEAT
  })
}

/**
 * The blocker of a run that settled failed, which an automatic repair must
 * remove; `undefined` for any other settlement, a fatal host fault, or a
 * checkpoint that cannot be read, whose report is final.
 */
async function selfRepairCause(
  deps: RunDependencies,
  settlement: RunSettlement,
): Promise<string | undefined> {
  if ("error" in settlement && isFatalRunFault(settlement.error)) {
    return undefined
  }
  try {
    const checkpoint = await loadCheckpoint(deps.root, deps.plan.slug)
    if (checkpoint?.phase !== "failed") {
      return undefined
    }
    if (checkpoint.failureReason !== undefined) {
      return checkpoint.failureReason
    }
    if ("error" in settlement) {
      return errorMessage(settlement.error)
    }
    return settlement.text
  } catch (error) {
    deps.log(`makina could not read the failed run of ${deps.plan.slug}: ${errorMessage(error)}`)
    return undefined
  }
}

/**
 * Repair a failed run until an admission resumes it, under the plan's
 * kill-switch marker and the plugin lifetime, holding the plan's self-repair
 * lock so stop routes reach the repair. An unload leaves a resume marker so the
 * next makina load continues the repair, unless `attempts.prior` is undefined:
 * a plan refused at a manual start has no saved run a reload could continue.
 * With `attempts.resumeFirst` the run is admitted again once before any repair.
 */
async function repairFailedRun(
  deps: RunDependencies,
  cause: string,
  supervision: RunSupervision,
  attempts: { prior: number | undefined; resumeFirst?: boolean },
): Promise<{ outcome: Promise<string> } | RepairEnd> {
  const { prior: priorAttempts, resumeFirst = false } = attempts
  const { api, log, root, [INVOKING_SESSION_ID_KEY]: invokingSessionId } = deps
  const { slug, relPath: planPath } = deps.plan
  const { lifetime, repairs } = supervision
  let release: () => Promise<void>
  try {
    release = await acquireSelfRepairLock(root, slug)
  } catch (error) {
    if (error instanceof LockHeldError) {
      log(`makina leaves the repair of ${slug} to its live supervisor: ${errorMessage(error)}`)
      return { kind: "yielded" }
    }
    return { kind: "stopped", reason: errorMessage(error) }
  }
  // The repair's own sessions: a stop interrupts exactly the ones this repair spawned.
  const repairSessions = new Set<string>()
  const monitor = startStopMonitor({
    root,
    slug,
    api,
    sessions: repairSessions,
    parentSignal: lifetime.signal,
    log,
  })
  try {
    const resumed = await repairUntilResumed({
      planPath,
      cause,
      repair: (instructions, signal) =>
        repairs.repairAutomatically(root, invokingSessionId, instructions, {
          signal,
          tracking: trackingInto(repairSessions),
        }),
      resume: () => resumeRepairedRun(deps, supervision),
      notice: (text) => notifier(api, invokingSessionId).notice(text),
      log,
      signal: monitor.controller.signal,
      delay: abortableDelay,
      resumeFirst,
    })
    if (resumed) {
      return resumed
    }
    if (lifetime.signal.aborted) {
      if (priorAttempts === undefined) {
        return { kind: "unloaded" }
      }
      const marker = { at: Date.now(), attempts: priorAttempts + 1, reason: SELF_REPAIR_REASON }
      if (!writeAutoResumeMarker(root, slug, marker)) {
        log(`makina could not record the self-repair automatic resume for ${slug}`)
      }
      return { kind: "unloaded" }
    }
    return { kind: "stopped", reason: parentAbortCause(monitor.controller.signal.reason) }
  } finally {
    monitor.dispose()
    await release().catch((error: unknown) =>
      log(`makina could not release the self-repair lock of ${slug}: ${errorMessage(error)}`),
    )
  }
}

/**
 * Repair a plan whose admission was refused for a defect of the plan itself,
 * then start it, in the background: the refusal is the blocker the automatic
 * repair removes, and the run it starts is supervised and reported like any
 * other. The invoking location stays loaded and unload waits until the repair
 * either hands its run over or ends; a repair a stop or unload ended is
 * reported with the refusal it was repairing. `priorAttempts` is `attempts.prior`
 * of {@link repairFailedRun}.
 */
function repairRefusedAdmission(
  deps: RunDependencies,
  refusal: string,
  supervision: RunSupervision,
  priorAttempts: number | undefined,
): void {
  const { api, log } = deps
  const { relPath: planPath } = deps.plan
  const releaseLocation = supervision.keepRunLocationLoaded?.(deps) ?? (() => Promise.resolve())
  const repair = async (): Promise<void> => {
    try {
      const repaired = await repairFailedRun(deps, refusal, supervision, { prior: priorAttempts })
      if ("outcome" in repaired) {
        deliverRunReport(deps, repaired.outcome, supervision, priorAttempts ?? 0)
        return
      }
      if (repaired.kind === "yielded") {
        return
      }
      const notify = notifier(api, deps.invokingSessionID)
      if (repaired.kind === "unloaded" && priorAttempts === undefined) {
        await notify.notice(admissionRepairUnloadedNotice(deps.toolCalling, planPath))
        return
      }
      if (repaired.kind === "unloaded") {
        await notify.notice(selfRepairUnloadedNotice(planPath))
        return
      }
      await notify.report(
        `Makina factory report for ${planPath}:\n\n${refusal}\n\nAutomatic repair stopped: ${repaired.reason}`,
      )
    } finally {
      await releaseLocation()
    }
  }
  ignoreRejection(
    supervision.lifetime.hold(
      repair().catch((error: unknown) =>
        log(`makina admission repair of ${planPath} failed: ${errorMessage(error)}`),
      ),
    ),
  )
}

/** The notice for a refused plan whose automatic repair a host unload interrupted before any run was saved. */
function admissionRepairUnloadedNotice(toolCalling: ToolCalling, planPath: string): string {
  return `The automatic repair of ${planPath} was interrupted by a host plugin reload before the run started; run ${implementInvocation(toolCalling, planPath)} to repair and start it again.`
}

/** Admit a repaired run again with its plan and settings reloaded, since the repair may have amended them. */
async function resumeRepairedRun(
  deps: RunDependencies,
  supervision: RunSupervision,
): Promise<SelfRepairAdmission> {
  try {
    const dependencies = await runDependencies(deps, deps.plan.relPath)
    const admission = await admitBackgroundRun({ ...supervision, dependencies })
    switch (admission.kind) {
      case "started":
        return { outcome: admission.outcome }
      case "refused":
        return { refused: admission.message }
      case "failed":
        return { refused: errorMessage(admission.error) }
      default:
        if (admission.outcome) {
          return { outcome: admission.outcome }
        }
        return { refused: "the repaired run was cancelled before admission" }
    }
  } catch (error) {
    return { refused: errorMessage(error) }
  }
}

/** The report a failed run settled with, rebuilt from its checkpoint for a repair resumed after a reload. */
function failedRunReport(checkpoint: Checkpoint): string {
  const cause = checkpoint.failureReason ?? "the run failed"
  if (cause.startsWith(FAILED_REPORT_PREFIX)) {
    return cause
  }
  return `${FAILED_REPORT_PREFIX}${cause}`
}

/** The notice for a failed run whose automatic repair a host unload interrupted. */
function selfRepairUnloadedNotice(planPath: string): string {
  return `The automatic repair of ${planPath} was interrupted by a host plugin reload; the next ${PRODUCT_NAME} load of this repository continues repairing and resuming it.`
}

/**
 * Whether the next plugin instance will auto-resume a settled run: an unload
 * recorded its resume marker with `attempts` still under the reload budget and
 * the saved checkpoint is one only a host unload stopped. An unreadable
 * checkpoint is not resumable, so the final report is delivered rather than lost.
 */
async function awaitsAutoResume(input: {
  root: string
  slug: string
  attempts: number | undefined
  log: Log
}): Promise<boolean> {
  const { root, slug, attempts, log } = input
  if (attempts === undefined || attempts >= MAX_AUTO_RESUME_ATTEMPTS) {
    return false
  }
  try {
    return (await resumableCheckpoint(root, slug)) !== undefined
  } catch (error) {
    log(`makina auto-resume check for ${slug} failed: ${errorMessage(error)}`)
    return false
  }
}

/**
 * The interruption notice for a run awaiting auto-resume: the factory's stop
 * report with its cause, landed count and last integration action, whose
 * manual-resume advice is replaced because a manual start would race the
 * automatic one and reset its reload budget. Activity delivery warnings and a
 * run lock release failure note the factory appended after the advice are split
 * off first, at whichever of the two starts earliest, so the advice is still
 * found and removed, and are kept after the auto-resume sentence.
 */
function autoResumePendingNotice(
  toolCalling: ToolCalling,
  planPath: string,
  slug: string,
  text: string,
): string {
  const notesAt = Math.min(
    ...[ACTIVITY_WARNINGS_PREFIX, LOCK_RELEASE_FAILED_PREFIX]
      .map((prefix) => text.indexOf(prefix))
      .filter((index) => index !== -1),
    text.length,
  )
  const report = text.slice(0, notesAt)
  const warnings = text.slice(notesAt)
  const manualResume = `${STOPPED_REPORT_SEPARATOR}${manualResumeAdvice(toolCalling, slug)}`
  let body: string
  if (report.endsWith(manualResume)) {
    body = report.slice(0, -manualResume.length)
  } else {
    body = report
  }
  return `Makina factory run for ${planPath} was interrupted by a host plugin reload: ${body}; ${PRODUCT_NAME} keeps an automatic resume pending. If no ${PRODUCT_NAME} load of this repository follows, run ${implementInvocation(toolCalling, planPath)} to continue it; otherwise the next load resumes the run automatically and deliver its final report to this conversation.${warnings}`
}

/** Why a pending admission was cancelled before the run was admitted. */
type CancelCause = "unload" | "interrupted"

/** Result of {@link admitBackgroundRun}; a started or cancelled-but-admitted run is already tracked. */
type Admission =
  | FactoryStart
  | { kind: "failed"; error: unknown }
  | { kind: "cancelled"; cause: CancelCause; outcome?: Promise<string> }

/**
 * Admit one background factory run under the plugin lifetime. Until the factory
 * returns, a plugin unload or the optional caller signal aborts the run's own
 * controller, cancelling preflight witnesses, catalog lookups and an unadmitted
 * start; afterwards only the plan's kill-switch marker (dashboard, /makina-stop,
 * /makina-stop-plan) or a plugin unload through the run registry can abort it,
 * so a later caller interruption never touches an admitted run. A run
 * admitted while unloading is tracked and aborted at once with a resume marker,
 * so its lock releases through the factory's own settlement and drain awaits it.
 */
function admitBackgroundRun(options: {
  lifetime: PluginLifetime
  modelExists: ReadinessModelLookup
  dependencies: RunDependencies
  caller?: AbortSignal
  priorAttempts?: number
}): Promise<Admission> {
  const { lifetime, modelExists, dependencies, caller, priorAttempts } = options
  const key = backgroundRunKey(dependencies.root, dependencies.plan.slug)
  const controller = new AbortController()
  let cause: CancelCause | undefined
  const cancel = (next: CancelCause) => (): void => {
    cause ??= next
    let choice2:
      | "plugin unloaded"
      | "stopped safely before starting: implementation was interrupted"
    if (next === "unload") {
      choice2 = UNLOAD_REASON
    } else {
      choice2 = INTERRUPTED_BEFORE_START
    }
    controller.abort(new Error(choice2))
  }
  const onUnload = cancel("unload")
  const onInterrupt = cancel("interrupted")
  const admit = async (): Promise<Admission> => {
    let start: FactoryStart
    try {
      if (lifetime.signal.aborted) {
        onUnload()
      } else {
        lifetime.signal.addEventListener("abort", onUnload, { once: true })
      }
      if (caller?.aborted) {
        onInterrupt()
      } else {
        caller?.addEventListener("abort", onInterrupt, { once: true })
      }
      if (cause) {
        return { kind: "cancelled", cause }
      }
      start = await startFactory({ ...dependencies, signal: controller.signal, modelExists })
    } catch (error) {
      if (cause) {
        return { kind: "cancelled", cause }
      }
      return { kind: "failed", error }
    } finally {
      lifetime.signal.removeEventListener("abort", onUnload)
      caller?.removeEventListener("abort", onInterrupt)
    }
    if (start.kind === "refused") {
      if (cause) {
        return { kind: "cancelled", cause }
      }
      return start
    }
    trackBackgroundRun(
      { root: dependencies.root, slug: dependencies.plan.slug },
      controller,
      start.outcome,
      { owner: lifetime, priorAttempts },
    )
    if (lifetime.signal.aborted) {
      abortBackgroundRun(key)
    }
    if (cause) {
      return { kind: "cancelled", cause, outcome: start.outcome }
    }
    return start
  }
  return lifetime.hold(admit())
}

/**
 * Tell the interrupted run's invoking conversation that the host did not
 * resume it, naming the actual cause; delivery failure never escapes auto-resume.
 * The advice defaults to the manual route, which is the only one left once the
 * caller cleared the resume marker.
 */
async function noticeResumeNotStarted(
  target: {
    api: SessionApi
    log: Log
    checkpoint: ResumableCheckpoint
    slug: string
    toolCalling: ToolCalling
  },
  cause: string,
  advice = clearedResumeAdvice(target.toolCalling, target.checkpoint.planDir),
): Promise<void> {
  const { api, log, checkpoint, slug } = target
  log(`makina auto-resume for ${slug} ${cause}`)
  await notifier(api, checkpoint.invokingSessionID)
    .report(
      `Makina did not auto-resume ${checkpoint.planDir} after a host plugin reload; auto-resume ${cause}. ${advice}`,
    )
    .catch((error) => log(`makina auto-resume notice failed: ${errorMessage(error)}`))
}

/**
 * A saved run is resumable only when a host unload, not a user stop,
 * interrupted it: the run itself, or the automatic repair of its failure.
 */
async function resumableCheckpoint(
  root: string,
  slug: string,
): Promise<ResumableCheckpoint | undefined> {
  const checkpoint = await loadCheckpoint(root, slug)
  const interrupted =
    isUnloadStopCause(checkpoint?.stopReason) ||
    (checkpoint?.phase === "failed" &&
      readAutoResumeMarker(root, slug)?.reason === SELF_REPAIR_REASON)
  if (!checkpoint?.invokingSessionID || checkpoint.phase === "landed" || !interrupted) {
    return undefined
  }
  return checkpoint as ResumableCheckpoint
}

/**
 * A stop cause recorded for a host unload: exactly {@link UNLOAD_STOP_CAUSE},
 * optionally followed by a concurrent-failure suffix. A user or dashboard stop
 * whose suffix merely mentions an unload never qualifies.
 */
function isUnloadStopCause(stopReason: string | undefined): boolean {
  return (
    stopReason === UNLOAD_STOP_CAUSE ||
    stopReason?.startsWith(`${UNLOAD_STOP_CAUSE}${STOP_CAUSE_SUFFIX_SEPARATOR}`) === true
  )
}

/**
 * Load the approved plan and local factory settings for a fresh or resumed run;
 * the `/makina-implement` command runs the same read-only load as its pre-check.
 * The config is parsed before the plan so a run with both invalid reports the
 * config error first, publication is checked before the plan is parsed, and
 * the plan's path is checkout-relative rather than the raw argument, so a
 * resumed run matches its saved checkpoint exactly.
 * @throws {Error} A `refused:` error for every load failure (a missing or
 *   unpublished plan directory, invalid settings, an unloadable plan), before
 *   any lock, branch or model spend, so every caller labels it a refusal.
 */
async function loadRunTarget(
  root: string,
  planArg: string,
): Promise<{ plan: Plan; config: FactoryConfig }> {
  try {
    const directory = await resolvePlanDir(root, planArg)
    const config = await loadFactoryConfig(root)
    await requirePublishedPlan(root, directory, "implementation")
    const plan = await loadPlan(directory)
    plan.relPath = await planRecordRelPath(root, plan)
    return { plan, config }
  } catch (error) {
    throw new Error(asRefusal(errorMessage(error)), { cause: error })
  }
}

/** Every model-facing tool, in registration order. */
function makinaTools(workflows: PluginWorkflows, toolCalling: ToolCalling): MakinaTool[] {
  const { api, log, planning, repairs } = workflows
  const tools = [
    validatePlanToolDefinition(api),
    planningToolDefinition(api, planning, toolCalling),
    configToolDefinition(api, log),
    implementToolDefinition(workflows),
    taskToolDefinition(api),
    repairToolDefinition(api),
  ]
  // repair_feedback is admitted only by the /makina-repair spawn, a command the direct host does not register.
  if (toolCalling === "direct") {
    return tools
  }
  return [...tools, repairFeedbackToolDefinition(api, repairs)]
}

/** Keep a long tool call observable without changing its result or host authority. */
function withActivity<T>(options: {
  api: SessionApi
  execution: ToolExecution
  text: string
  notify: boolean
  work: () => Promise<T>
}): Promise<T> {
  const { api, execution, text, notify, work } = options
  const stop = startActivityHeartbeat(api, execution.sessionID, text, {
    progress: execution.progress,
    notify,
  })
  return work().finally(stop)
}

/** How the model calls plugin tools on this host; undefined means Code Mode. */
function toolCallingOf(host: MakinaHost): ToolCalling {
  return host.toolCalling ?? "code-mode"
}

function planningToolDefinition(
  api: SessionApi,
  planning: Planning,
  toolCalling: ToolCalling,
): MakinaTool {
  return {
    name: "plan",
    description: `Main-chat planning control: discover high-level decomposition, then author the agreed plans on one committed branch through nested, concurrency-limited packet authors and scoped independent architect reviews; bound plan architects alone may request packet authors, packet retirements or checkpoints; never approves or implements. ${planToolCallingNote(toolCalling)}`,
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...PLANNING_ACTIONS] },
        objective: { type: "string" },
        slug: { type: "string" },
        plans: {
          type: "array",
          items: {
            type: "object",
            properties: {
              slug: { type: "string" },
              objective: { type: "string" },
              dependsOn: { type: "array", items: { type: "string" }, uniqueItems: true },
            },
            required: ["slug", "objective", "dependsOn"],
            additionalProperties: false,
          },
        },
        file: { type: "string" },
        instructions: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    permission: MAKINA_PERMISSIONS.plan,
    execute: (input, execution) => {
      const { action } = input as { action?: unknown }
      const text = planningActivity(action)
      return guardedToolResult("result", () =>
        withActivity({
          api,
          execution,
          text,
          notify: action === "discover" || action === "author",
          work: () => planning.execute(execution.sessionID, input, execution.signal),
        }),
      )
    },
  }
}

/** Heartbeat text for each `makina_plan` action shown while the host works on it. */
const PLANNING_ACTIVITY: Readonly<Record<PlanningAction, string>> = {
  discover: "Planning discovery is still active; the host is investigating the repository.",
  author: "Planning authoring is still active; the host is authoring and reviewing the plan batch.",
  packet: "A nested packet author is still writing its task packet.",
  retire: "The host is retiring an obsolete task packet.",
  checkpoint: "The host is committing the plan checkpoint.",
}

/**
 * Heartbeat text for a planning tool call; an unknown action (which the
 * planning host then rejects) falls back to the discovery text.
 */
function planningActivity(action: unknown): string {
  if (typeof action === "string" && Object.hasOwn(PLANNING_ACTIVITY, action)) {
    return PLANNING_ACTIVITY[action as PlanningAction]
  }
  return PLANNING_ACTIVITY.discover
}

function repairFeedbackToolDefinition(api: SessionApi, repairs: RepairAgents): MakinaTool {
  return {
    name: "repair_feedback",
    description:
      "Drive this conversation's repair orchestrator and its nested repair architect and independent review architect loop, returning success only after independent targeted-plan validation; cancels all roles on interruption and retains transcripts, without starting implementation.",
    input: { type: "object", properties: {}, additionalProperties: false },
    permission: MAKINA_PERMISSIONS.repairFeedback,
    execute: (_input, execution) =>
      guardedToolResult("feedback", () =>
        withActivity({
          api,
          execution,
          text: "Repair feedback is still active; the host is awaiting independent review.",
          notify: true,
          work: () => repairs.feedback(execution.sessionID, execution.signal),
        }),
      ),
  }
}

function repairToolDefinition(api: SessionApi): MakinaTool {
  return {
    name: "repair",
    description:
      "Recover a failed or stopped plan's stale factory baseline from the current published plan without starting implementation; locks the run, verifies reachable completion and clean owned checkouts, preserves history and a checkpoint backup, and refuses to discard unlanded implementation.",
    input: {
      type: "object",
      properties: { plan: { type: "string", minLength: 1 } },
      required: ["plan"],
      additionalProperties: false,
    },
    permission: MAKINA_PERMISSIONS.repair,
    execute: (rawInput, execution) =>
      // Validation and the session lookup run inside the guard, before the heartbeat starts.
      guardedToolResult("report", async () => {
        const input = (rawInput ?? {}) as { plan?: unknown }
        if (typeof input.plan !== "string" || !input.plan.trim()) {
          throw new Error("plan is required")
        }
        const plan = input.plan.trim()
        const root = await sessionCheckoutRoot(api, execution.sessionID, execution.signal)
        return withActivity({
          api,
          execution,
          text: "Plan recovery is still active; the host is checking the saved run.",
          notify: true,
          work: () => recoverFactoryRun(root, plan),
        })
      }),
  }
}

function validatePlanToolDefinition(api: SessionApi): MakinaTool {
  return {
    name: "validate_plan",
    permission: MAKINA_PERMISSIONS.validatePlan,
    description:
      "Validate plan structure (layout, parsed frontmatter, DAGs, architecture, invariants and grain), including older records needing repair, and report static baseline-source gaps in execution witnesses. This does not execute proofs or certify execution readiness or publication: planning/approval and repair independently validate permissions, saved progress and executable feasibility evidence.",
    input: {
      type: "object",
      properties: {
        path: {
          type: "string",
          minLength: 1,
          description: "Plan directory, absolute or relative to root",
        },
        root: {
          type: "string",
          description:
            "Absolute directory inside this session's checkout used to resolve a relative path; defaults to the checkout root",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    execute: (input, execution) => validatePlanTool(api, input, execution),
  }
}

/** Resolve a draft path and encode validation issues, including filesystem errors, as tool content. */
async function validatePlanTool(
  api: SessionApi,
  rawInput: unknown,
  execution: Pick<ToolExecution, "sessionID" | "signal">,
): Promise<{ content: string }> {
  const input = (rawInput ?? {}) as { path?: unknown; root?: unknown }
  if (typeof input.path !== "string" || input.path.trim() === "") {
    return toolResult({ ok: false, issues: ["path is required"] })
  }
  if (input.root !== undefined && (typeof input.root !== "string" || !isAbsolute(input.root))) {
    return toolResult({ ok: false, issues: ["root must be an absolute repository path"] })
  }
  try {
    const path = await validationPath(api, { path: input.path, root: input.root }, execution)
    const { plan, issues } = await validatePlan(path)
    if (!plan) {
      return toolResult({ ok: false, issues })
    }
    return toolResult({
      ok: true,
      slug: plan.slug,
      tasks: plan.tasks.length,
      readiness: await staticExecutionReadiness(plan),
    })
  } catch (error) {
    return toolResult({ ok: false, issues: [errorMessage(error)] })
  }
}

/**
 * Resolve the plan directory to validate against the invoking session's checkout
 * root, never the server's working directory or a model-supplied root. Both the
 * plan path and an explicit `root` must canonicalize to the checkout or inside it;
 * anything else is refused before any plan file is read.
 * @throws {Error} When the session location is unknown or the path lies outside the checkout.
 */
async function validationPath(
  api: SessionApi,
  input: { path: string; root?: string },
  execution: Pick<ToolExecution, "sessionID" | "signal">,
): Promise<string> {
  const location = await sessionLocation(api, execution.sessionID, execution.signal)
  const checkout = (await tryRepositoryRoot(location)) ?? location
  let base: string
  if (input.root === undefined) {
    base = checkout
  } else {
    base = await insideCheckout(checkout, input.root)
  }
  let path: string
  if (isAbsolute(input.path)) {
    ;({ path } = input)
  } else {
    path = resolve(base, input.path)
  }
  return insideCheckout(checkout, path)
}

/**
 * The canonical form of `path` when it is the checkout or lies strictly inside it.
 * @throws {Error} When the path lies outside the checkout, with a refusal.
 */
async function insideCheckout(checkout: string, path: string): Promise<string> {
  const canonicalCheckout = await canonicalDirectory(checkout)
  const canonical = await canonicalDirectory(path)
  if (
    canonical === canonicalCheckout ||
    relativeInside(canonicalCheckout, canonical) !== undefined
  ) {
    return canonical
  }
  throw new Error(asRefusal("plan path must be inside this session's checkout"))
}

/** Cheap pre-pass check: every witness source and fixture must exist at its baseline revision. */
async function staticExecutionReadiness(
  plan: Plan,
): Promise<{ ok: boolean; issues: string[]; scope: "baseline_sources" }> {
  try {
    const checkout = await repositoryRoot(plan.dir)
    const issues = await executionBaselineIssues(checkout, plan, { allowPlanWorkingTree: true })
    return { ok: issues.length === 0, issues, scope: "baseline_sources" }
  } catch (error) {
    return {
      ok: false,
      issues: [`baseline source check unavailable: ${errorMessage(error)}`],
      scope: "baseline_sources",
    }
  }
}

/** The JSON Schema of each value the config tool accepts, keyed by the editable settings. */
const CONFIG_VALUE_SCHEMAS: Readonly<
  Record<(typeof CONFIG_EDIT_KEYS)[number], Readonly<Record<string, unknown>>>
> = {
  [BASE_BRANCH_CONFIG_KEY]: { type: "string" },
  [LAND_STRATEGY_CONFIG_KEY]: { type: "string", enum: [...LAND_STRATEGIES] },
  [CONCURRENCY_CONFIG_KEY]: { type: "integer", minimum: 1 },
}

function configToolDefinition(api: SessionApi, log: Log): MakinaTool {
  return {
    name: "config",
    description: `Read or change this session's repository makina factory settings (.makina/factory.toml at the checkout root). action=get returns the parsed config (or its validation error); action=set applies only the provided values — ${configKeyList(", and ")} — validates the result fail-closed, and writes the file only when it parses.`,
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "set"] },
        root: {
          type: "string",
          description:
            "Optional absolute checkout root; when given it must be this session's repository root",
        },
        values: {
          type: "object",
          properties: Object.fromEntries(
            CONFIG_EDIT_KEYS.map((key) => [key, CONFIG_VALUE_SCHEMAS[key]]),
          ),
          additionalProperties: false,
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    permission: MAKINA_PERMISSIONS.config,
    execute: (input, execution) => configTool({ api, log }, input, execution),
  }
}

/**
 * Read or edit the settings every factory reader uses: the file at the invoking
 * session's checkout root. A supplied root that names a subdirectory or another
 * repository is refused rather than silently retargeted, and an unreadable
 * config is reported as a refusal instead of becoming the defaults.
 */
async function configTool(
  dependencies: { api: SessionApi; log: Log },
  rawInput: unknown,
  execution: Pick<ToolExecution, "sessionID" | "signal">,
): Promise<{ content: string }> {
  const input = (rawInput ?? {}) as {
    action?: unknown
    root?: unknown
    values?: Record<string, unknown>
  }
  const invalid = validateConfigInput(input)
  if (invalid) {
    return toolResult({ ok: false, error: invalid })
  }
  let root: string
  try {
    root = await configRoot(dependencies.api, input.root as string | undefined, execution)
  } catch (error) {
    return toolResult({ ok: false, error: errorMessage(error) })
  }
  const path = factoryConfigPath(root)
  let settings: { text: string; exists: boolean }
  try {
    settings = await readFactoryConfig(root)
  } catch (error) {
    return toolResult({ ok: false, error: `refused: cannot read ${path}: ${errorMessage(error)}` })
  }
  if (input.action === "get") {
    return readConfigTool(settings.text, settings.exists)
  }
  return writeConfigTool({
    log: dependencies.log,
    root,
    path,
    text: settings.text,
    values: input.values ?? {},
  })
}

/**
 * The invoking session's checkout root, which an optional supplied root must
 * name exactly (compared after resolving symlinks).
 * @throws {Error} When the session is not in a Git checkout or the root differs.
 */
async function configRoot(
  api: SessionApi,
  supplied: string | undefined,
  execution: Pick<ToolExecution, "sessionID" | "signal">,
): Promise<string> {
  const root = await sessionCheckoutRoot(api, execution.sessionID, execution.signal)
  if (supplied === undefined) {
    return root
  }
  const [actual, expected] = await Promise.all([canonicalDirectory(supplied), realpath(root)])
  if (actual !== expected) {
    throw new Error(
      `refused: ${supplied} is not this session's repository root; use ${root} or omit root`,
    )
  }
  return root
}

function validateConfigInput(input: {
  action?: unknown
  root?: unknown
  values?: Record<string, unknown>
}): string | undefined {
  if (input.action !== "get" && input.action !== "set") {
    return "action must be 'get' or 'set'"
  }
  if (input.root !== undefined && (typeof input.root !== "string" || !isAbsolute(input.root))) {
    return "root must be an absolute repository path"
  }
  if (input.values !== undefined && !isPlainRecord(input.values)) {
    return "values must be an object"
  }
}

/** Parse the settings for `get`; `exists` reports the file itself, so an empty file is present. */
function readConfigTool(text: string, exists: boolean): { content: string } {
  try {
    return toolResult({ ok: true, exists, config: parseFactoryConfig(text) })
  } catch (error) {
    return toolResult({ ok: false, exists, error: errorMessage(error) })
  }
}

/** Reject unknown editor keys and untyped or invalid settings before writing TOML; never create a commit. */
async function writeConfigTool(options: {
  log: Log
  root: string
  path: string
  text: string
  values: unknown
}): Promise<{ content: string }> {
  const { log, root, path, text, values } = options
  try {
    const edited = editedConfig(text, values)
    // An edit that changes nothing never creates .makina/ or rewrites the file.
    if (edited.text === text) {
      return toolResult({ ok: true, unchanged: true, config: edited.config })
    }
    await writeFactoryConfigText(root, edited.text)
    log(`config updated in ${path}`)
    return toolResult({ ok: true, config: edited.config })
  } catch (error) {
    return toolResult({ ok: false, error: errorMessage(error) })
  }
}

/**
 * Run a tool's work and frame it as `{ ok: true, [key]: result }`, or as
 * `{ ok: false, error }` when the work throws, so a failure reaches the model
 * as a tool result rather than an exception.
 */
async function guardedToolResult(
  key: string,
  run: () => Promise<unknown>,
): Promise<{ content: string }> {
  try {
    return toolResult({ ok: true, [key]: await run() })
  } catch (error) {
    return toolResult({ ok: false, error: errorMessage(error) })
  }
}

function implementToolDefinition(dependencies: ImplementDependencies): MakinaTool {
  return {
    name: "implement",
    description:
      "Execute or resume the requested Makina plan through the host-owned factory: isolated task orchestrators, nested role agents, gates, reviews, and safe landing. Returns after the background run is admitted; the verified final report is delivered to this conversation when the run settles, so a tool or session interruption does not discard landed work or require restarting the run.",
    input: {
      type: "object",
      properties: {
        plan: {
          type: "string",
          minLength: 1,
          description: "Plan directory, slug, or number in this session's repository",
        },
      },
      required: ["plan"],
      additionalProperties: false,
    },
    permission: MAKINA_PERMISSIONS.implement,
    execute: (input, execution) => implementTool(dependencies, input, execution),
  }
}

function taskToolDefinition(api: SessionApi): MakinaTool {
  return {
    name: "task",
    description:
      "Task/repair-orchestrator control: advance this caller's bound workflow through its next host-authorized developer, architect, gate, reviewer, or landing stage, spawning and awaiting nested role children; failures guide retries and exhausted developer retries transfer actual work to the architect with full history; action=architect requests a task consultation or deadlocked repair takeover; done=true requires a verified terminal outcome; other sessions cannot use it.",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: [TASK_ACTION.advance, TASK_ACTION.architect] },
        instructions: {
          type: "string",
          maxLength: TASK_INSTRUCTIONS_LIMIT,
          description:
            "A short corrective direction for the worker, or a brief question for the architect; never paste reports, logs or code, since the host forwards the evidence itself",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    permission: MAKINA_PERMISSIONS.task,
    execute: async (input, execution) => {
      try {
        return toolResult(
          await withActivity({
            api,
            execution,
            text: "Task workflow is still active; the host is running a role stage.",
            notify: false,
            work: () => executeTaskAction(execution.sessionID, input, execution.signal),
          }),
        )
      } catch (error) {
        // Only a refusal is a tool result; a stop or abort must unwind the caller.
        const message = errorMessage(error)
        if (!isRefusal(message)) {
          throw error
        }
        return toolResult({ ok: false, error: message })
      }
    },
  }
}

/**
 * Report for an interruption before the plan path is resolved, so it cannot
 * name the plan.
 */
const UNFRAMED_INTERRUPTION = `Makina factory report:\n\n${INTERRUPTED_BEFORE_START}`

/** Host capabilities the implementation tool binds to each run. */
type ImplementDependencies = Pick<
  PluginWorkflows,
  "modelExists" | "log" | "api" | "lifetime" | "repairs" | "keepRunLocationLoaded" | "toolCalling"
>

/**
 * Execute inside the host's model/tool lifecycle, not inside the command's HTTP
 * request. A tool-call interruption before admission refuses and cancels the
 * pending preflight; after admission the run continues in the background and
 * reports to this conversation, and only the plan's kill-switch marker
 * (dashboard, /makina-stop, /makina-stop-plan) or a plugin unload aborts it.
 */
async function implementTool(
  dependencies: ImplementDependencies,
  rawInput: unknown,
  execution: ToolExecution,
): Promise<MakinaToolResult> {
  const { modelExists, log, api, lifetime } = dependencies
  const input = (rawInput ?? {}) as { plan?: unknown }
  if (typeof input.plan !== "string" || input.plan.trim() === "") {
    return { content: "Makina factory refused to start: plan is required", failed: true }
  }
  // The plan path is not resolved yet, so this early interruption cannot name it.
  if (execution.signal.aborted) {
    return { content: UNFRAMED_INTERRUPTION }
  }
  if (lifetime.signal.aborted) {
    return { content: UNLOADING_REFUSAL, failed: true }
  }
  try {
    // The tool signal abandons the bounded host session lookup at once.
    const root = await sessionCheckoutRoot(api, execution.sessionID, execution.signal)
    const deps = await runDependencies(
      {
        api,
        log,
        root,
        [INVOKING_SESSION_ID_KEY]: execution.sessionID,
        toolCalling: dependencies.toolCalling,
      },
      input.plan.trim(),
    )
    const planPath = deps.plan.relPath
    const framed = (text: string) => frameReport(planPath, text)
    if (execution.signal.aborted) {
      return framed(INTERRUPTED_BEFORE_START)
    }
    // An automatic repair resumes the run itself; a second start would race it.
    if (await selfRepairIsLive(root, deps.plan.slug).catch(() => true)) {
      return failedStart(
        new Error(
          `refused: ${PRODUCT_NAME} is repairing ${planPath} automatically and starts it itself; stop the repair with /${STOP_PLAN_COMMAND_TEXT.name} ${planPath} to take over`,
        ),
      )
    }
    await execution.progress?.({ status: "running", plan: planPath })
    const admission = await admitBackgroundRun({
      lifetime,
      modelExists,
      dependencies: deps,
      caller: execution.signal,
    })
    return await startAdmittedRun(admission, deps, dependencies, framed)
  } catch (error) {
    // A cancelled session lookup throws; it is an interruption, not a failed start.
    if (execution.signal.aborted) {
      return { content: UNFRAMED_INTERRUPTION }
    }
    return failedStart(error)
  }
}

/**
 * The implement tool's result for a settled admission: a refusal, cancellation or failure is
 * its own result, and an admitted run is delivered to this conversation in the background.
 */
function startAdmittedRun(
  admission: Awaited<ReturnType<typeof admitBackgroundRun>>,
  deps: RunDependencies,
  dependencies: ImplementDependencies,
  framed: (text: string) => MakinaToolResult,
): MakinaToolResult | Promise<MakinaToolResult> {
  const planPath = deps.plan.relPath
  switch (admission.kind) {
    case "failed":
      return failedStart(admission.error)
    case "refused":
      if (admission.repairable) {
        return repairingStart(deps, dependencies, planPath, admission.message)
      }
      return refusedStart(admission.message, framed)
    case "cancelled":
      return cancelledStart(admission, framed)
    default:
      break
  }
  deliverRunReport(deps, admission.outcome, dependencies, 0)
  return { content: startedRunText(planPath, dependencies.toolCalling) }
}

/** Frames a result under the plan's report heading. */
function frameReport(planPath: string, text: string): MakinaToolResult {
  return { content: `Makina factory report for ${planPath}:\n\n${text}` }
}

/** Hands a repairable admission refusal to the automatic repair and reports that to the conversation. */
function repairingStart(
  deps: RunDependencies,
  dependencies: ImplementDependencies,
  planPath: string,
  message: string,
): MakinaToolResult {
  repairRefusedAdmission(deps, message, dependencies, undefined)
  return {
    content: `Makina could not start ${planPath} yet: ${refusalReason(message)}. Makina is repairing the plan automatically and starts the run once an independent review accepts the repair; repair progress and the verified final report will arrive in this conversation, and /${STOP_PLAN_COMMAND_TEXT.name} ${planPath} stops the repair.`,
  }
}

/**
 * A pre-admission outcome the factory returned rather than threw. A structural
 * refusal reads exactly like a thrown one, so the same kind of refusal never
 * reaches the coordinator in two shapes; any other outcome (a safe stop before
 * admission) keeps the plan's report frame.
 */
function refusedStart(
  message: string,
  framed: (text: string) => MakinaToolResult,
): MakinaToolResult {
  if (isRefusal(message)) {
    return failedStart(new Error(message))
  }
  return framed(message)
}

/**
 * Report a cancelled admission. A cancellation before admission never started
 * the run: an unload refuses it and a caller interruption names the stop. A
 * run the factory admitted just as either cancellation landed already observes
 * its aborted signal and stops before any task work, so its own report (lock
 * released, actual stop cause named) is awaited and returned rather than
 * claiming it never started; after an unload the reloaded plugin resumes it
 * only when that stop left a resumable checkpoint.
 */
async function cancelledStart(
  admission: { cause: CancelCause; outcome?: Promise<string> },
  framed: (text: string) => MakinaToolResult,
): Promise<MakinaToolResult> {
  if (!admission.outcome) {
    if (admission.cause === "unload") {
      return { content: UNLOADING_REFUSAL, failed: true }
    }
    return framed(INTERRUPTED_BEFORE_START)
  }
  try {
    return framed(await admission.outcome)
  } catch (error) {
    return failedStart(error)
  }
}

/**
 * Label a start that threw: a held lock or a host `refused:` error (such as an
 * unavailable role model) never started, so it reads "refused to start" without
 * a duplicated prefix; anything else is a failure.
 */
function failedStart(error: unknown): MakinaToolResult {
  const message = errorMessage(error)
  if (error instanceof LockHeldError || isRefusal(message)) {
    return {
      content: `Makina factory refused to start: ${refusalReason(message)}`,
      failed: true,
    }
  }
  return { content: `Makina factory failed: ${message}`, failed: true }
}

/** Every slash command, in registration order. */
function makinaCommands(workflows: PluginWorkflows, host: MakinaHost): MakinaCommand[] {
  const { api, repairs } = workflows
  return [
    initCommandDefinition(api, host.moveSession, toolCallingOf(host)),
    implementCommandDefinition(api, toolCallingOf(host)),
    planCommandDefinition({ ...workflows, toolCalling: toolCallingOf(host) }),
    approvalCommandDefinition(workflows),
    repairCommandDefinition(api, repairs),
    stopPlanCommandDefinition(api, host.stopPlanDescription),
  ]
}

function initCommandDefinition(
  api: SessionApi,
  moveSession: MakinaHost["moveSession"],
  toolCalling: ToolCalling,
): MakinaCommand {
  return {
    ...INIT_COMMAND_TEXT,
    execute: async (input) => {
      const folder = commandArgument(input.prompt.text, initCommandPrefixPattern)
      const notify = notifier(api, input.sessionID)
      let initialized: Awaited<ReturnType<typeof initializeMakina>>
      try {
        if (!moveSession) {
          throw new Error(INIT_MOVE_UNAVAILABLE_REFUSAL)
        }
        initialized = await initializeMakina(
          await sessionLocation(api, input.sessionID),
          folder,
          toolCalling,
        )
      } catch (error) {
        await notify.notice(`Makina initialization failed: ${errorMessage(error)}`)
        return
      }
      // Notices spend no model turn: initialization is complete, or refused, on its own.
      try {
        await moveSession(input.sessionID, initialized.directory)
      } catch (error) {
        // The commit stands: report it with the move blocker, which already names the retained directory.
        await notify.notice(`${initialized.report} Blocker: ${errorMessage(error)}`)
        return
      }
      await notify.notice(
        `${initialized.report} Current session moved to ${initialized.directory}.`,
      )
    },
  }
}

function repairCommandDefinition(api: SessionApi, repairs: RepairAgents): MakinaCommand {
  return {
    name: REPAIR_COMMAND_NAME,
    description:
      "Spawn a repair orchestrator that delegates repairs to an architect and independent read-only validation to another architect, then reports the verified outcome here without starting implementation.",
    execute: (input) => repairCommand(api, repairs, input),
  }
}

/** Spawn repair work and hand the invoking conversation feedback coordination without waiting for completion. */
async function repairCommand(
  api: SessionApi,
  repairs: RepairAgents,
  input: CommandRequest,
): Promise<void> {
  try {
    const root = await sessionCheckoutRoot(api, input.sessionID)
    await repairs.start(root, input)
  } catch (error) {
    await notifier(api, input.sessionID).notice(
      `Makina repair handoff failed: ${errorMessage(error)}`,
    )
  }
}

/** The stop-plan command, described as the host supplies it; the description names that host's confirmation. */
function stopPlanCommandDefinition(api: SessionApi, description: string): MakinaCommand {
  return {
    name: STOP_PLAN_COMMAND_TEXT.name,
    description,
    execute: (input) => stopPlanCommand(api, input),
  }
}

/** Resolve the active plan and write the stop marker observed by the run's kill switch. */
async function stopPlanCommand(api: SessionApi, input: CommandRequest): Promise<void> {
  const notify = notifier(api, input.sessionID)
  const raw = commandArgument(input.prompt.text, stopPlanCommandPrefixPattern)
  if (raw === "") {
    // Usage needs no host lookup, so a bare command works outside Git as well.
    await notify.notice(
      `Usage: /${STOP_PLAN_COMMAND_TEXT.name} ${STOP_PLAN_ARGUMENT_HINT} — e.g. /${STOP_PLAN_COMMAND_TEXT.name} ${STOP_PLAN_EXAMPLE_ARGUMENT}`,
    )
    return
  }
  try {
    const root = await sessionCheckoutRoot(api, input.sessionID)
    const slug = basename(await resolvePlanDir(root, raw))
    await requestStop(root, slug, "chat")
    await notify.notice(
      `Stop requested for ${slug}: the host interrupts active work; landed work is preserved.`,
    )
  } catch (error) {
    await notify.notice(`Makina stop failed: ${errorMessage(error)}`)
  }
}

function implementCommandDefinition(api: SessionApi, toolCalling: ToolCalling): MakinaCommand {
  return {
    name: IMPLEMENT_COMMAND_NAME,
    description:
      "Coordinate a Makina plan in this chat: parallel task orchestrators delegate to nested developer, reviewer, and architect subagents, with role-and-task-ID titles, and report upwards.",
    execute: (input) => implementCommand(api, toolCalling, input),
  }
}

/** Record the command in the main conversation and return as soon as its prompt is admitted. */
async function implementCommand(
  api: SessionApi,
  toolCalling: ToolCalling,
  input: CommandRequest,
): Promise<void> {
  const mode = input.delivery ?? "steer"
  const raw = commandArgument(input.prompt.text, implementCommandPrefixPattern)
  const notify = notifier(api, input.sessionID)
  if (raw === "") {
    await notify.notice(
      `Usage: /${IMPLEMENT_COMMAND_NAME} <plan-dir> — e.g. /${IMPLEMENT_COMMAND_NAME} docs/plans/0001-add-math-module, or /${IMPLEMENT_COMMAND_NAME} 1`,
    )
    return
  }
  try {
    // The command and the tool share one read-only pre-check (path, config, plan
    // and publication), so a target the tool would refuse never costs a model turn.
    await loadRunTarget(await sessionCheckoutRoot(api, input.sessionID), raw)
  } catch (error) {
    await notify.notice(`Makina implementation refused: ${refusalReason(errorMessage(error))}`)
    return
  }
  const implementCallName = permissionCallName(toolCalling, MAKINA_PERMISSIONS.implement)
  try {
    await admitSessionPrompt(api, {
      ...input.prompt,
      [SESSION_ID_FIELD]: input.sessionID,
      delivery: mode,
      text: `/${IMPLEMENT_COMMAND_NAME} ${raw}\n\nYou are the main coordinator for this Makina implementation; briefly acknowledge the run, then call ${implementCallName} exactly once with ${JSON.stringify({ plan: raw })}. The host owns scheduling, task orchestrators, nested developer/reviewer/architect roles, gates, commits, and landing; do not perform their work yourself or spawn alternative workers. The tool starts the run in the background and returns after admission; do not wait on it, re-call it, or start alternative work, and keep this conversation available for steering. Progress milestones are informational: do not acknowledge them individually. When the framed final report arrives, relay it without starting further work; a refused or failed outcome is not success, and do not retry automatically.`,
    })
  } catch (error) {
    // Like plan and repair, a failed handoff is a notice, never a rejection to the host.
    await notify.notice(`Makina implementation handoff failed: ${errorMessage(error)}`)
  }
}

function planCommandDefinition(dependencies: PlanDependencies): MakinaCommand {
  return {
    name: PLAN_COMMAND_NAME,
    description:
      "Make this chat the planning orchestrator: preflight, discover plan boundaries, and delegate branch-based authoring with scoped independent reviews.",
    execute: (input) => planCommand(dependencies, input),
  }
}

/** Host capabilities the plan command binds to its authoring run. */
type PlanDependencies = Pick<PluginWorkflows, "api" | "log" | "planning"> & {
  readonly toolCalling: ToolCalling
}

/** Hand authoring to the invoking conversation without publishing or implementing its draft. */
async function planCommand(dependencies: PlanDependencies, input: CommandRequest): Promise<void> {
  const { api, log, planning, toolCalling } = dependencies
  const mode = input.delivery ?? "steer"
  const objective = commandArgument(input.prompt.text, planCommandPrefixPattern)
  if (objective === "") {
    await notifier(api, input.sessionID).notice(
      `Usage: /${PLAN_COMMAND_NAME} <objective> — e.g. /${PLAN_COMMAND_NAME} add a retry budget to the HTTP client`,
    )
    return
  }
  // Whether begin replaced this conversation's request; only then may a failure release it.
  let begun = false
  try {
    // Every refusable pre-admission step (host lookup, non-Git location) runs
    // before begin, which replaces this conversation's retained discovery run.
    const root = await sessionCheckoutRoot(api, input.sessionID)
    planning.begin(input.sessionID, input.prompt)
    begun = true
    await startPlanAuthor({
      api,
      root,
      [INVOKING_SESSION_ID_KEY]: input.sessionID,
      objective,
      delivery: mode,
      attachments: input.prompt,
      toolCalling,
    })
  } catch (error) {
    // A start refused before begin (a failed host lookup or a location outside
    // Git) leaves any retained discovery run, and an earlier admitted request's
    // attachments and owner registration, untouched. Once begin has replaced
    // the run, a failed admission only drops this request's attachments and
    // owner registration: the old run is not restored, because a partly
    // admitted prompt must not author from a decomposition for a different
    // objective.
    if (begun) {
      planning.abandon(input.sessionID)
    }
    log(`plan command failed: ${errorMessage(error)}`)
    await notifier(api, input.sessionID).notice(
      `Makina plan authoring failed: ${errorMessage(error)}`,
    )
  }
}

/** Host capabilities an approval binds to its background proof run. */
type ApprovalDependencies = Pick<PluginWorkflows, "api" | "log" | "lifetime">

function approvalCommandDefinition(dependencies: ApprovalDependencies): MakinaCommand {
  return {
    name: APPROVE_COMMAND_NAME,
    description: `Approve a reviewed planning branch by squash-merging ${APPROVAL_LANDING}, retaining the planning branch; never starts implementation. Proofs run in the background and the report arrives when they settle; /${STOP_COMMAND_NAME} cancels them before anything lands.`,
    execute: (input) => approvalCommand(dependencies, input),
  }
}

/**
 * Admit an explicitly selected approval as host-owned background work: the
 * command returns once the checkout is resolved, a planning branch or, behind
 * the explicit legacy prefix, a staged draft is selected read-only, and the
 * approval is registered with the kill switch; the proof run continues under
 * the plugin lifetime and that control, and the verified report is delivered
 * to the invoking conversation when it settles. Registration precedes the
 * "started" notice, so a `/makina-stop` prompted by that notice always finds
 * the approval. A selection or registration refusal is reported directly,
 * without a "started" notice, and the started notice always precedes the outcome.
 */
async function approvalCommand(
  dependencies: ApprovalDependencies,
  input: CommandRequest,
): Promise<void> {
  const { api, log, lifetime } = dependencies
  const arg = commandArgument(input.prompt.text, approveCommandPrefixPattern)
  const notify = notifier(api, input.sessionID)
  let approve: ApprovalRequest["approve"]
  let control: ApprovalControl
  try {
    lifetime.signal.throwIfAborted()
    const root = await sessionCheckoutRoot(api, input.sessionID)
    let label: string
    // Read-only pre-selection; the approval re-selects this parsed target under its control.
    if (arg.startsWith(LEGACY_APPROVAL_PREFIX)) {
      const draft = arg.slice(LEGACY_APPROVAL_PREFIX.length)
      await preselectLegacyDraft(root, draft)
      approve = (signal) => approvePlan({ root, arg: draft, log, signal })
      label = draft
    } else {
      const record = selectPlanningRecord(await listPlanningRecords(root), arg)
      approve = (signal) => approvePlanningBranch(root, arg, { log, signal })
      label = record.branch
    }
    control = await startApprovalControl(root, lifetime.signal, label, {
      onCleanupFailure: (step, error) =>
        log(`plan approval cleanup failed (${step}): ${errorMessage(error)}`),
    })
  } catch (error) {
    await reportApprovalFailure(dependencies, input.sessionID, error)
    return
  }
  let choice3: string
  if (arg) {
    choice3 = ` for ${arg}`
  } else {
    choice3 = ""
  }
  const started = notify
    .notice(
      `Makina plan approval started in the background${choice3}; /${STOP_COMMAND_NAME} cancels its proofs before anything lands, and the report will arrive in this conversation when it settles.`,
    )
    .catch((error: unknown) => log(`plan approval notice failed: ${errorMessage(error)}`))
  ignoreRejection(
    lifetime.hold(
      settleApproval(dependencies, {
        approve,
        [SESSION_ID_FIELD]: input.sessionID,
        started,
        control,
      }).catch((error: unknown) =>
        log(`plan approval report delivery failed: ${errorMessage(error)}`),
      ),
    ),
  )
  await started
}

/** One admitted approval: its selected target, report destination and kill-switch control. */
interface ApprovalRequest {
  /** Publishes the target {@link approvalCommand} pre-selected, under the control's signal. */
  approve: (signal: AbortSignal) => Promise<string>
  [SESSION_ID_FIELD]: string
  /** The "started" notice; the outcome is delivered only after it settles, so it never precedes it. */
  started: Promise<void>
  /** Registered before the started notice; {@link settleApproval} owns and disposes it. */
  control: ApprovalControl
}

/** Run one approval under its registered kill-switch control and display its outcome as a notice. */
async function settleApproval(
  dependencies: ApprovalDependencies,
  request: ApprovalRequest,
): Promise<void> {
  const { api, log } = dependencies
  const { approve, sessionID, started, control } = request
  let report: string
  try {
    try {
      report = await approve(control.signal)
    } finally {
      await control.dispose()
    }
  } catch (error) {
    await started
    await reportApprovalFailure(dependencies, sessionID, error)
    return
  }
  log(`plan approval finished: ${report.split("\n")[0]}`)
  await started
  await notifier(api, sessionID).notice(report)
}

async function reportApprovalFailure(
  dependencies: Pick<ApprovalDependencies, "api" | "log">,
  sessionId: string,
  error: unknown,
): Promise<void> {
  const { api, log } = dependencies
  log(`plan approval failed: ${errorMessage(error)}`)
  await notifier(api, sessionId).notice(`Makina plan approval failed: ${errorMessage(error)}`)
}

export type { MakinaCommand, MakinaHost, MakinaSetupOptions, MakinaTool }
export {
  admissionRepairUnloadedNotice,
  autoResumePendingNotice,
  clearedResumeAdvice,
  heldResumeAdvice,
  INIT_MOVE_UNAVAILABLE_REFUSAL,
  MAX_AUTO_RESUME_ATTEMPTS,
  retainedResumeAdvice,
  startMakina,
}

/**
 * The notice of a run admitted to the background. It names where progress shows and how the run
 * stops at once there: the dashboard pane, or on the direct host the pane of an interactive session
 * and the /makina text summary, with /makina-stop-plan.
 */
export function startedRunText(planPath: string, toolCalling: ToolCalling): string {
  let progress =
    "progress stays visible in the Makina dashboard, where the run can be stopped immediately"
  if (toolCalling === "direct") {
    progress = `progress stays visible in the Makina dashboard pane of an interactive session and in the /${SUMMARY_COMMAND_NAME} text summary, where /${STOP_PLAN_COMMAND_TEXT.name} ${planPath} stops the run immediately`
  }
  return `Makina implementation started in the background for ${planPath}; ${progress}. The verified final report will arrive in this conversation when the run settles.`
}
