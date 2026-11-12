/** Task orchestrator bindings, host-verified progress, the task tool's actions and the coordinator bounds. */

import type { TaskCheckpoint } from "./checkpointTypes.ts"
import type { PromptOptions, SessionApi, SpawnOptions } from "./sessions.ts"
import type { Gate, ToolCalling } from "./types.ts"

/** Bound supplemental coordinator instructions independently of task duration. */
const TASK_INSTRUCTIONS_LIMIT = 4000

/** Bound on the evidence one task tool result carries, well inside a host's limit on a tool result. */
const MAX_TASK_EVIDENCE_CHARACTERS = 30_000

/**
 * How long the coordinator's model may keep its turn open after the task reached a verified
 * terminal outcome. The outcome is already authoritative, so the turn is only owed a final
 * report; past this bound the host interrupts it instead of waiting for a model that never ends.
 */
const TERMINAL_SUMMARY_GRACE_MS = 120_000

/**
 * How long a non-terminal coordinator may go without any `makina_task` action in flight
 * before its turn is interrupted and re-prompted. A model driving the task calls the tool
 * continuously; one that waits or polls on its own (for example a busy loop in a code tool
 * running inside the host) only burns host resources.
 */
const TASK_IDLE_LIMIT_MS = 600_000

/** An active task conversation that drives its own scoped tools and owns its role children. */
interface TaskOrchestrator {
  api: SessionApi
  id: string
  parentId: string
  slug: string
  /** Numbered task filename stem; absent only in live bindings created before a plugin reload. */
  file?: string
  brief: string
  worktree: string
  spawn: SpawnOptions
  architectModel: string
  /** Configured gates available without worker scope restrictions during architect diagnostics. */
  architectGates?: Gate[]
  turns: PromptOptions
  /** Overrides {@link TERMINAL_SUMMARY_GRACE_MS}. */
  summaryGraceMs?: number
  /** Overrides {@link TASK_IDLE_LIMIT_MS}. */
  idleLimitMs?: number
  /** Repair coordinators reuse the scoped driver with a workflow-specific contract. */
  protocol?: string
  /** How the coordinator's host calls core tools, which names the task tool in its prompts. */
  toolCalling: ToolCalling
  /**
   * Register a role session this coordinator spawns with the run's stop
   * monitor, so a stop interrupts it through the host at once; absent only in
   * live bindings created before a plugin reload.
   */
  trackSession?: (sessionId: string) => void
  /** Release a session registered through {@link TaskOrchestrator.trackSession} once it is finished. */
  untrackSession?: (sessionId: string) => void
}

/** Host-verified state returned after one task-orchestrator tool call. */
interface TaskProgress {
  stage: Exclude<TaskCheckpoint["stage"], "registered">
  done: boolean
  evidence: string
  /** `questions` is set when the outcome needs the user's answers before the work can continue. */
  outcome?: { ok: boolean; detail: string; questions?: readonly string[] }
}

/** The task's host-owned state machine; only its bound orchestrator or the host's stage drive may advance it. */
interface TaskDriver {
  initial: TaskProgress
  advance: (instructions: string, signal: AbortSignal) => Promise<TaskProgress>
  /** Optional repair takeover; ordinary implementation tasks retain their read-only consultation. */
  escalate?: (instructions: string, signal: AbortSignal) => Promise<TaskProgress>
}

interface ActiveTask {
  task: TaskOrchestrator
  driver: TaskDriver
  progress: TaskProgress
  busy: boolean
  consulted: boolean
  controller: AbortController
  /** Aborts the coordinator's model turn once its grace after a terminal outcome has expired. */
  turnExpiry: AbortController
  summaryTimer?: ReturnType<typeof setTimeout>
  /** Aborts the current coordinator turn when no action has been in flight for the idle limit. */
  idle?: {
    controller: AbortController
    /** The idle limit this turn was armed with, resolved once from the task's override or the default. */
    limitMs: number
    timer?: ReturnType<typeof setTimeout>
  }
  pending?: Promise<TaskProgress>
  /**
   * Set when a read-only consultation mutated the checkout beyond host
   * restoration; every later action is refused so the task fails closed.
   */
  poisoned?: string
}

/**
 * The `action` values of the `task` tool: the one spelling the schema enum, the validator, the
 * prompts and the repair prompt all share.
 */
const TASK_ACTION = { advance: "advance", architect: "architect" } as const

type TaskAction = (typeof TASK_ACTION)[keyof typeof TASK_ACTION]

export type { ActiveTask, TaskAction, TaskDriver, TaskOrchestrator, TaskProgress }
export {
  MAX_TASK_EVIDENCE_CHARACTERS,
  TASK_ACTION,
  TASK_IDLE_LIMIT_MS,
  TASK_INSTRUCTIONS_LIMIT,
  TERMINAL_SUMMARY_GRACE_MS,
}
