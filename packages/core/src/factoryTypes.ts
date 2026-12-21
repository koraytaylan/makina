import type { AgentReport } from "./cardAgents.ts"
import type { Checkpoint, TaskCheckpoint } from "./checkpointTypes.ts"
import { INVOKING_SESSION_ID_KEY } from "./externalKeys.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import type { HostLoad } from "./hostLoad.ts"
import type { ConcurrencyScaler } from "./loadScaling.ts"
import type { RunLocks } from "./lockOwner.ts"
import type { RunTracker } from "./planFollowers.ts"
import type { InstructionFiles } from "./promptsInstructions.ts"
import type { SessionApi } from "./sessions.ts"
import type { TaskLogKind } from "./taskLog.ts"
import type { TokenStage, TokenTotals } from "./tokenUsage.ts"
import type { FactoryConfig, Gate, Plan, Task, TaskStatus, ToolCalling } from "./types.ts"

/** Host capabilities and validated inputs for a run rooted on the configured base branch. */
interface FactoryDeps {
  api: SessionApi
  root: string
  plan: Plan
  config: FactoryConfig
  [INVOKING_SESSION_ID_KEY]: string
  /** How the host's model calls the core tools, which shapes the resume advice a stopped run reports. */
  toolCalling: ToolCalling
  /** Queue a progress update in the order landings became durable. */
  onTaskLanded?: (task: Task) => void
  /** The task id, in the task-scoped copy of a run. */
  drivenTask?: string
  /** A mode or reload started this run without a person naming the plan. */
  unattended?: boolean | undefined
  /** Ownership retained across automatic repair for a stop from the watch that started this run. */
  runLocks?: RunLocks
  /** Receives every card's stage reports (a task's: queued, setup through teardown, then its outcome) and its agent reports. */
  onTaskStage?: (event: TaskCardEvent) => void
  /** Why this task-scoped copy reports its stages: a conflict replay says `replay` on each. */
  stageNote?: string
  /** Cancellation of the running task stage, from the host's stage drive. */
  taskSignal?: AbortSignal
  /** Run cancellation: dashboard stop, plugin unload, or caller interruption. */
  signal?: AbortSignal
  /** Track every spawned role session so a stop can interrupt it through the host. */
  trackSession?: (sessionId: string) => void
  untrackSession?: (sessionId: string) => void
  log: (message: string) => void
  /** Tally the tokens role turns spend: the run's integration roles, or the task a task-scoped copy belongs to. */
  recordTokens?: (tokens: TokenTotals, stage: TokenStage) => void
  /**
   * Reports whether a model reference is available to this host instance in
   * the given directory. When provided, every configured role model is checked
   * against it at run start so a wrong id refuses the run instead of letting
   * the host silently substitute an arbitrary model from the catalog.
   */
  modelExists?: ReadinessModelLookup
  /** How the machine's load is sampled for the task concurrency; absent samples the real machine. */
  loadSample?: () => HostLoad | undefined
}

/**
 * One stage a task reached. `note` qualifies it, as a retry or round count does, and
 * names the step or cause of a setup, teardown or terminal report; `model` is the role's model on a
 * stage a model works.
 */
interface TaskStageEvent {
  /** The checkout the run belongs to. */
  root: string
  plan: string
  task: string
  stage: string
  note?: string
  model?: string
  /** What the task's log shows for this event; a stage change when absent. */
  logKind?: TaskLogKind
  at: number
}

/**
 * One report about an agent at work in a card: a role session of the card's task, of the
 * integration or of a repair, or a gate that judges it. It changes only the card's agents, never its
 * stage, note, model, clock or log.
 */
interface TaskAgentEvent {
  /** The checkout the run belongs to. */
  root: string
  plan: string
  /** The card, as a stage report names it. */
  task: string
  agent: AgentReport
  at: number
}

/**
 * What the stage feed carries: a stage a card reached, or a report about one of its agents. A
 * listener tells them apart by `"agent" in event`, which the compiler requires before it reads a
 * stage.
 */
/**
 * What happened to a role's turn without changing its card's stage: a recovery step, a wait for the
 * provider, or how long the turn has run. It adds one line to the card's log.
 */
interface TaskNoticeEvent {
  /** The checkout the run belongs to. */
  root: string
  plan: string
  /** The card, as a stage report names it. */
  task: string
  notice: string
  at: number
}

type TaskCardEvent = TaskStageEvent | TaskAgentEvent | TaskNoticeEvent

/** Task-level success or failure returned to the scheduler with a reportable explanation. */
interface TaskOutcome {
  task: Task
  ok: boolean
  detail: string
  /** A run stop interrupted the task; it is resumable at its persisted stage, not failed. */
  stopped?: boolean
}

/** Shared worker state; tasks are removed from the queue synchronously before execution begins. */
interface TaskPoolState {
  /** All workers share the lookup until an amendment replaces the contract's task list. */
  index?: { tasks: readonly Task[]; byId: ReadonlyMap<string, Task> }
  statuses: Map<string, TaskStatus>
  runnable: Task[]
  skipped: string[]
  failed: string[]
  queue: Task[]
  active: number
  /** Workers still claiming tasks; one leaves in the same step that finds nothing left to claim. */
  workers: number
  wakeups: Array<() => void>
  /** Told when the load bound holds queued tasks back or changes, so the run shows why nothing starts. */
  onHold?: (queued: number, active: number, note: string) => Promise<void> | void
  /** Last reported load limit while the queue is held. */
  holding?: string
}

/** Serialize host-owned plan-branch mutations behind one per-run landing chain. */
type LandingSerializer = <T>(fn: () => Promise<T>) => Promise<T>

/**
 * The run's current approved plan, shared by every task worker: a task's plan
 * amendment replaces it, so tasks claimed later and the integration judge the
 * amended contract.
 */
interface PlanContract {
  plan: Plan
}

/** Shared worker-pool state each task worker claims from. */
interface TaskPoolContext {
  pool: TaskPoolState
  /** The bound on parallel tasks, adapted to the machine's load. */
  scaler: ConcurrencyScaler
  checkpoint: Checkpoint
  serialized: LandingSerializer
  contract: PlanContract
  /** Told after each task lands on the plan branch. */
  onLanded?: () => void
}

/** The checkpoint, task and landing chain one task landing or conflict replay mutates. */
interface TaskLandingOptions {
  checkpoint: Checkpoint
  task: Task
  serialized: LandingSerializer
}

/**
 * Inputs of one scheduled task run before its worktree context is prepared,
 * and of its landing, whose conflict replay records outcomes in the same
 * pool-wide task statuses.
 */
interface TaskRunOptions extends TaskLandingOptions {
  statuses: Map<string, TaskStatus>
  contract: PlanContract
}

/** Completed worker-pool state and serialization hooks carried into integration and landing. */
interface FactoryExecutionState extends TaskPoolState {
  tracker: RunTracker
  checkpoint: Checkpoint
  serialized: LandingSerializer
  planBranch: string
  integrationWorktree: string
}

/** Mutable lifecycle context for one owned task worktree and its optional developer session. */
interface TaskRunContext {
  deps: FactoryDeps
  checkpoint: Checkpoint
  task: Task
  statuses: Map<string, TaskStatus>
  serialized: LandingSerializer
  contract: PlanContract
  tstate: TaskCheckpoint
  worktree: string
  taskBranch: string
  developerSessionId?: string
  developed: boolean
  instructions: InstructionFiles
  gatesOutput?: string
  /** The host's warning about contract changes on this branch that no approved revision carries. */
  contractDrift?: string
  /** The failure a granted retry of this task answers, read before its setup and recorded once the task is claimed. */
  retried?: string
}

/**
 * The final plan gates' outcome: the plan-branch head the gates judged, which
 * completion records and the landing merge, or the reason they did not pass
 * with the failing gates' bounded output.
 */
type IntegrationOutcome =
  | { ok: true; plan: Plan; head: string; gates: Gate[] }
  | { ok: false; detail: string; evidence: string; finalGateFingerprint?: string }

/** The accepted branch of {@link IntegrationOutcome} that completion records and landing consume. */
type IntegrationAcceptance = Extract<IntegrationOutcome, { ok: true }>

export type {
  FactoryDeps,
  FactoryExecutionState,
  IntegrationAcceptance,
  IntegrationOutcome,
  LandingSerializer,
  PlanContract,
  TaskAgentEvent,
  TaskCardEvent,
  TaskLandingOptions,
  TaskNoticeEvent,
  TaskOutcome,
  TaskPoolContext,
  TaskPoolState,
  TaskRunContext,
  TaskRunOptions,
  TaskStageEvent,
}
