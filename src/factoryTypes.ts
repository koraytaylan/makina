import type { Checkpoint, IntegrationProgress, TaskCheckpoint } from "./checkpointTypes.ts"
import { INVOKING_SESSION_ID_KEY } from "./externalKeys.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import type { HostLoad } from "./hostLoad.ts"
import type { ConcurrencyScaler } from "./loadScaling.ts"
import type { InstructionFiles } from "./promptsInstructions.ts"
import type { SessionApi } from "./sessions.ts"
import type { TaskOrchestrator } from "./taskOrchestratorTypes.ts"
import type { TokenStage, TokenTotals } from "./tokenUsage.ts"
import type { FactoryConfig, Finding, Plan, Task, TaskStatus, ToolCalling } from "./types.ts"

/** Host capabilities and validated inputs for a run rooted on the configured base branch. */
interface FactoryDeps {
  api: SessionApi
  root: string
  plan: Plan
  config: FactoryConfig
  [INVOKING_SESSION_ID_KEY]: string
  /** How the host's model calls the core tools, which shapes the resume advice a stopped run reports. */
  toolCalling: ToolCalling
  /** Present only in the host-owned execution context of one task. */
  taskOrchestrator?: TaskOrchestrator
  /** The host drives each task's stages itself: no coordinator session, and no orchestrator model. */
  drivesStages?: true
  /** The task id, in the task-scoped copy of a run whose host drives its stages. */
  drivenTask?: string
  /** Receives every task's stages on a host that drives them: queued, setup through teardown, then its outcome. */
  onTaskStage?: (event: TaskStageEvent) => void
  /** Why this task-scoped copy reports its stages: a conflict replay says `replay` on each. */
  stageNote?: string
  /** Cancellation of the running task stage: the task tool call, or the host's stage drive. */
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
 * One stage a host-driven task reached. `note` qualifies it, as a retry or round count does, and
 * names the step or cause of a setup, teardown or terminal report; `model` is the role's model on a
 * stage a model works.
 */
interface TaskStageEvent {
  plan: string
  task: string
  stage: string
  note?: string
  model?: string
  at: number
}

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
  statuses: Map<string, TaskStatus>
  runnable: Task[]
  skipped: string[]
  failed: string[]
  queue: Task[]
  active: number
  /** Workers still claiming tasks; one leaves in the same step that finds nothing left to claim. */
  workers: number
  wakeups: Array<() => void>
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
}

/** One settled integration round, which the checkpointed review loop turns into progress or an outcome. */
type IntegrationRound =
  | { kind: "accept"; detail?: string; followUps?: Finding[] }
  /**
   * A requested stop. `started` is false only when the round stopped before
   * running any gate or review, so it must not consume the round budget;
   * `concurrent` names a real review failure that coincided with the stop.
   */
  | { kind: "stop"; started: boolean; concurrent?: string }
  | { kind: "blocked"; detail: string }
  | { kind: "retry"; detail: string }
  /**
   * A committed authorized amendment. `plan` is the amended contract,
   * reloaded from the integration checkout, that every later round, the
   * completion records and the landing must judge against.
   */
  | { kind: "amend"; detail: string; plan: Plan }
  | {
      kind: "fix"
      changed: boolean
      detail: string
      /** Review finding count; absent for gate or record-repair rounds. */
      findings?: number
      /** False when the review produced no valid/complete verdict, never progress. */
      complete?: boolean
    }

/**
 * An accepted integration names its closing round, the minor findings it
 * accepted as follow-ups, which the host records durably at landing, the plan
 * contract it was accepted against (amended when an owner-authorized
 * amendment was committed during review) and the exact plan-branch commit the
 * accepting review pinned (`head`), which landing must build on unchanged; a
 * refusal names its cause.
 */
type IntegrationOutcome =
  | { ok: true; rounds: number; followUps: Finding[]; plan: Plan; head: string }
  /** `concurrent` names a real failure that coincided with a stop, for the persisted stop cause. */
  | { ok: false; detail: string; concurrent?: string }

/** The accepted branch of {@link IntegrationOutcome} that completion records and landing consume. */
type IntegrationAcceptance = Extract<IntegrationOutcome, { ok: true }>

/** One integration round's inputs, carrying the loop's initialized progress record. */
interface IntegrationRoundOptions {
  deps: FactoryDeps
  checkpoint: Checkpoint
  integrationWorktree: string
  round: number
  failures: { previous?: string }
  progress: IntegrationProgress
}

export type {
  FactoryDeps,
  FactoryExecutionState,
  IntegrationAcceptance,
  IntegrationOutcome,
  IntegrationRound,
  IntegrationRoundOptions,
  LandingSerializer,
  TaskLandingOptions,
  TaskOutcome,
  TaskPoolContext,
  TaskPoolState,
  TaskRunContext,
  TaskRunOptions,
  TaskStageEvent,
}
