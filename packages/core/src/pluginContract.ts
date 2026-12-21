/** The core's host contract and the plugin's shared types, constants and directory helper. */
import { realpath } from "node:fs/promises"
import { resolve } from "node:path"
import type { Checkpoint } from "./checkpointTypes.ts"
import type { DirectWorkflows } from "./directWorkflows.ts"
import { INVOKING_SESSION_ID_KEY } from "./externalKeys.ts"
import type { FactoryDeps, TaskCardEvent } from "./factoryTypes.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import { unlessAbsent } from "./fsPath.ts"
import type { HostPlatform } from "./hostPlatform.ts"
import type { MakinaPermissionName } from "./permissions.ts"
import type { Planning } from "./planning.ts"
import type { PlanningAsk } from "./planningDirect.ts"
import type { PluginLifetime } from "./pluginLifetime.ts"
import type { RepairAgents } from "./repairAgent.ts"
import type { SelfRepairBudget } from "./selfRepair.ts"
import type { ProgressUpdate } from "./sessionActivity.ts"
import type { CommandRequest, SessionApi } from "./sessions.ts"
import type { ToolCalling } from "./types.ts"

type Log = (message: string) => void

/**
 * A tool's answer to the model. `failed` marks a start that was refused or failed, so a host can
 * flag the answer as an error; a report or a successful admission never sets it. `started` marks a
 * start that admitted background work, so a host can announce it in its own words.
 */
interface MakinaToolResult {
  readonly content: string
  readonly failed?: true
  readonly started?: true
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
  /** Refresh the caller signal from its stop marker before admission hands over control. */
  readonly checkCallerStop?: () => Promise<boolean>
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
  /**
   * Settles what must be settled before startup adopts a saved run, and says whether it was: false keeps every
   * resume marker for the next load. Absent, adoption waits for nothing.
   */
  readonly beforeAdoption?: (signal: AbortSignal) => Promise<boolean>
  /** Called before a marked run is judged, for what a resume needs that may arrive just after a load. */
  readonly beforeResume?: (signal: AbortSignal) => Promise<void>
  /** Receives each stage of every task and repair the core drives. Absent, stages are reported to no one. */
  readonly onTaskStage?: (event: TaskCardEvent) => void
  /** The most concurrent subagents the host runs; `concurrency` above it is refused. Absent means no ceiling. */
  readonly concurrencyCeiling?: number
  /**
   * Receive the workflows this host starts from its own commands, without the model; the returned
   * unbind runs on unload, after every held workflow settled. Absent, nothing is bound.
   */
  readonly bindDirectWorkflows?: (direct: DirectWorkflows) => () => void
  /**
   * The dialog port this host asks a direct planning's decisions through. Absent, a restated goal
   * is refused, since its decisions could not be asked.
   */
  readonly planningAsk?: PlanningAsk
  /** Keep a background run's invoking location loaded until the returned release settles. */
  readonly keepRunLocationLoaded?: (
    run: Pick<RunDependencies, "invokingSessionID" | "log" | "plan" | "root">,
  ) => () => Promise<void>
}

/** Host-reload auto-resume attempts per run; at this count the next instance reports manual resume instead. */
const MAX_AUTO_RESUME_ATTEMPTS = 3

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
  /** The host's listener for task and repair stages, bound to every run. */
  onTaskStage: MakinaHost["onTaskStage"]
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

/** Internal setup options; the host entrypoint passes none, so production uses the defaults. */
interface MakinaSetupOptions {
  /** Test seam replacing the auto-resume lock-wait budget. */
  autoResumeLockWait?: LockWaitBudget
  /** Test seam observing plugin log lines; the host offers plugins no log API, so it defaults to a no-op. */
  log?: Log
  /** Test seam replacing the system the plugin starts on. */
  platform?: HostPlatform
}

/** Host capabilities the implementation tool binds to each run. */
type ImplementDependencies = Pick<
  PluginWorkflows,
  | "api"
  | "modelExists"
  | "log"
  | "lifetime"
  | "repairs"
  | "keepRunLocationLoaded"
  | "toolCalling"
  | "onTaskStage"
>

/** How one start of a plan differs from a person's `/makina-implement <plan>`. */
interface StartMode {
  /** Plans already attempted by the auto mode starting this run. */
  readonly auto?: ReadonlySet<string> | undefined
  /** A delivered plan's request is only looked at: requested changes start no feedback round. */
  readonly withoutRound?: boolean | undefined
  /**
   * A mode starts the run, auto mode or the watch, and no person who named the plan: a run whose
   * delivery record says its request's close was seen is then left for a person, and none starts.
   */
  readonly byMode?: true | undefined
}

type AutoResumeScope = ImplementDependencies & {
  /** The directory this instance loaded for, naming the checkout scanned for interrupted runs. */
  directory: string | undefined
  /** This instance's own conversation, the fallback a saved run reports to once its invoking session is unreadable. */
  currentSessionId: string | undefined
  /** Backoff budget for a predecessor's still-held run lock. */
  lockWait: LockWaitBudget
  /** The host's gate on adoption. */
  beforeAdoption?: MakinaHost["beforeAdoption"]
  beforeResume?: MakinaHost["beforeResume"]
}

/** One marked run, with the directory this instance loaded for. */
type ResumeInput = Omit<AutoResumeScope, "directory"> & {
  directory: string
  root: string
  slug: string
  /** Aborted once a person stopped this resume on the view. */
  stopped?: AbortSignal
  /** Keeps why makina did not resume the run, on the view. */
  gaveUp?: (cause: string) => void
  /** Says on the view what the resume waits for now. */
  waiting?: (note: string) => void
}

/** The resumable checkpoint most recently loaded for one resume, kept for its failure notice. */
interface LoadedResume {
  checkpoint?: ResumableCheckpoint
}

/** How one auto-resume attempt settled once no live run lock blocked it. */
type ResumeOutcome = "started" | "refused" | "abandoned" | "not-resumable" | "skipped"

type ResumableCheckpoint = Checkpoint & { [INVOKING_SESSION_ID_KEY]: string }

/** A run's validated inputs; admission adds the run signal and the fail-closed model lookup. */
type RunDependencies = Omit<FactoryDeps, "signal" | "modelExists">

/** Plugin capabilities that repair a failed run and admit it again. */
type RunSupervision = Pick<
  PluginWorkflows,
  "modelExists" | "lifetime" | "repairs" | "keepRunLocationLoaded"
> & {
  /** Plans already attempted by the auto mode that started the run. */
  readonly auto?: ReadonlySet<string>
  /** Judged repairs carried by a reload or by the repair of a refused admission. */
  readonly repairBudget?: SelfRepairBudget
  /** Present only when replaying a saved failure. Claim its marker once the repair holds its lock. */
  readonly onRepairLockAcquired?: () => void
}

/**
 * How the automatic repair of a failed run ended without resuming it; `yielded`
 * means the run is no longer the repair's to settle: another supervisor already holds the
 * repair and delivers its report, or a live run holds the plan's run lock (a person started
 * the plan again), which no stop marker is written against.
 */
type RepairEnd =
  | { kind: "stopped"; reason: string; providerRejected?: true }
  | { kind: "unloaded" }
  | { kind: "yielded" }

/**
 * How a reported run ended for whoever waits on it: `landed` (any other settled report),
 * `delivered` when it rests in review with its request open, `unfinished` (failed, yielded,
 * unloaded or awaiting an auto-resume), or `halted` when the provider rejected its automatic
 * repair permanently, a condition every other run shares.
 */
type RunEnding = "landed" | "delivered" | "unfinished" | "halted"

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

/** Why a pending admission was cancelled before the run was admitted. */
type CancelCause = "unload" | "interrupted"

/** How the model calls plugin tools on this host; undefined means Code Mode. */
function toolCallingOf(host: MakinaHost): ToolCalling {
  return host.toolCalling ?? "code-mode"
}

/** A directory's real path, or its resolved form when it no longer exists. */
async function canonicalDirectory(directory: string): Promise<string> {
  return (await unlessAbsent(realpath(directory))) ?? resolve(directory)
}

export type {
  AutoResumeScope,
  CancelCause,
  ImplementDependencies,
  LoadedResume,
  LockWaitBudget,
  Log,
  MakinaCommand,
  MakinaHost,
  MakinaSetupOptions,
  MakinaTool,
  MakinaToolResult,
  PluginWorkflows,
  RepairEnd,
  ResumableCheckpoint,
  ResumeInput,
  ResumeOutcome,
  RunDependencies,
  RunEnding,
  RunSettlement,
  RunSupervision,
  StartMode,
  ToolExecution,
}
export { canonicalDirectory, MAX_AUTO_RESUME_ATTEMPTS, toolCallingOf }
