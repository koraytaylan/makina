/**
 * The engine's run board: the stage each task of a run is in, with when it entered it, its note and
 * its role's model, for the dashboard pane's cards. The core's task stages feed it; a task it has
 * heard nothing about (after a reload, or a run another engine hosts) is read from its checkpoint,
 * and its stage clock starts when it is first seen in that stage. It is process-wide state, so a
 * reloaded module keeps the stages its predecessor recorded.
 */

import { agentsAfterStage, type CardAgent, withAgent } from "@makina/core/cardAgents.ts"
import { executionMayBeLive } from "@makina/core/dashboardRun.ts"
import type { DashboardPlan, DashboardTask } from "@makina/core/dashboardTypes.ts"
import { printableStart } from "@makina/core/excerpt.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "@makina/core/externalKeys.ts"
import type { TaskAgentEvent, TaskCardEvent, TaskStageEvent } from "@makina/core/factoryTypes.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import type { RoleTaskRef } from "@makina/core/sessionShapes.ts"
import { appendTaskLog, type TaskLogLine, taskLogLineOf } from "@makina/core/taskLog.ts"
import { REPAIR_CARD, RUN_CARD_IDS } from "@makina/core/taskStages.ts"
import { PANE_TEXT_CHARACTERS } from "./paneFields.ts"
import type { PaneTaskStatus } from "./paneModel.ts"

/** How many tasks the board remembers; the task least recently heard of is dropped first. */
const MAX_BOARD_ENTRIES = 256

/** The registry name the board lives under. */
const RUN_BOARD_REGISTRY_NAME = "claude-run-board"
/** The registry name of each task's latest role agent. */
const RUN_BOARD_AGENTS_REGISTRY_NAME = "claude-run-board-agents"

/**
 * How long a scripted stage stays on its card after it ended, so a person sees it: a task's setup and
 * teardown take milliseconds. The task itself moves on at once; only the card waits.
 */
const SCRIPTED_STAGE_HOLD_MS = 3000

/** The scripted stages a card holds. */
const SCRIPTED_STAGES: ReadonlySet<string> = new Set(["setup", "teardown"])

/** What a teardown's card says it does: the steps cleanUpLandedTask runs, in order. */
const TEARDOWN_STEPS_NOTE = "checkout · branch · build output"

/** Separates the setup steps a card has run so far. */
const STEP_SEPARATOR = " · "

/** The stages a run at rest still shows, on a finished task's row. */
const FINISHED_STAGES: ReadonlySet<string> = new Set(["done", "failed", "stopped"])

/** The card stage of a stage the core calls by another name; the rest keep theirs. */
const CARD_STAGE_NAMES: Readonly<Record<string, string>> = { registered: "setup", gate: "gates" }

/** The status of a card stage that is not plain running work. */
const CARD_STATUSES: Readonly<Record<string, PaneTaskStatus>> = {
  queued: "todo",
  review: IN_REVIEW_KEY,
  land: IN_REVIEW_KEY,
  deliver: IN_REVIEW_KEY,
  done: "done",
  failed: "failed",
  stopped: "stopped",
}

/** What the board holds for one task; `observed` marks a stage read from the checkpoint, not reported. */
interface BoardEntry {
  readonly stage: string
  readonly stageAt: number
  readonly note?: string
  readonly model?: string
  readonly log?: readonly TaskLogLine[]
  /** The agents at work in the card, which only an agent report changes and a stage change prunes. */
  readonly agents?: readonly CardAgent[]
  readonly observed?: true
  /** The scripted stage its card still shows, and when that stage began. */
  readonly held?: { readonly stage: string; readonly at: number; readonly note?: string }
}

/** One task's card as of a read: its status, stage, time in that stage, note and model. */
interface TaskCard {
  readonly status: PaneTaskStatus
  readonly stage: string
  readonly stageElapsedMs: number
  readonly note?: string
  readonly model?: string
  /** The newest lines of the task's log, oldest first. */
  readonly log?: readonly TaskLogLine[]
  /** The agents at work in the card: its role sessions and its gates. */
  readonly agents?: readonly CardAgent[]
  /** The task's latest role agent, which a press on the card opens. */
  readonly agentId?: string
}

/** The cards of the live runs, by {@link boardKey}. */
type RunBoardView = ReadonlyMap<string, TaskCard>

function boardEntries(): Map<string, BoardEntry> {
  return reloadSafeRegistry(RUN_BOARD_REGISTRY_NAME, () => new Map<string, BoardEntry>())
}

function boardAgents(): Map<string, string> {
  return reloadSafeRegistry(RUN_BOARD_AGENTS_REGISTRY_NAME, () => new Map<string, string>())
}

/** The key of one task of one plan; a NUL appears in neither. */
function boardKey(plan: string, task: string): string {
  return `${plan}\0${task}`
}

function cardStage(stage: string): string {
  return CARD_STAGE_NAMES[stage] ?? stage
}

/** Holds `entry` as the most recently heard of, dropping the oldest entries past the bound. */
function holdEntry(entries: Map<string, BoardEntry>, key: string, entry: BoardEntry): void {
  entries.delete(key)
  entries.set(key, entry)
  for (const oldest of entries.keys()) {
    if (entries.size <= MAX_BOARD_ENTRIES) {
      break
    }
    entries.delete(oldest)
  }
}

/** The note of one report: a setup's steps add up, a teardown names its steps, and a landed task keeps a failed step's. */
function reportedNote(stage: string, note: string | undefined, entry?: BoardEntry) {
  if (stage === "setup" && entry?.stage === stage && note !== undefined) {
    return [entry.note, note].filter((part) => part !== undefined).join(STEP_SEPARATOR)
  }
  if (stage === "teardown") {
    return note ?? TEARDOWN_STEPS_NOTE
  }
  if (stage === "done" && entry?.note !== TEARDOWN_STEPS_NOTE) {
    return note ?? entry?.note
  }
  return note
}

/** The scripted stage a card keeps showing past a report of `stage`, if it has not been shown long enough. */
function heldStage(stage: string, at: number, entry?: BoardEntry): BoardEntry["held"] {
  if (entry === undefined || entry.stage === stage) {
    return entry?.held
  }
  if (SCRIPTED_STAGES.has(entry.stage) && at - entry.stageAt < SCRIPTED_STAGE_HOLD_MS) {
    return { stage: entry.stage, at: entry.stageAt, note: entry.note }
  }
  return entry.held
}

/** Records one agent report on its card's entry; a card the board has no stage of drops it, as the stage record does. */
function recordCardAgent({ plan, task, agent }: TaskAgentEvent): void {
  const key = boardKey(plan, task)
  const entry = boardEntries().get(key)
  if (entry !== undefined) {
    holdEntry(boardEntries(), key, { ...entry, agents: withAgent(entry.agents ?? [], agent) })
  }
}

/**
 * Records one report. A repeated stage keeps its clock, and a note and model belong to the report that
 * carries them; an agent report changes only its card's agents.
 */
function recordTaskStage(event: TaskCardEvent): void {
  if ("agent" in event) {
    recordCardAgent(event)
  } else {
    recordStageReport(event)
  }
}

/** Records one stage report of a card, whose agents stay as its stage allows. */
function recordStageReport(event: TaskStageEvent): void {
  const entries = boardEntries()
  const key = boardKey(event.plan, event.task)
  const entry = entries.get(key)
  const stage = cardStage(event.stage)
  let stageAt = event.at
  if (entry?.stage === stage) {
    ;({ stageAt } = entry)
  }
  const note = reportedNote(stage, event.note, entry)
  const held = heldStage(stage, event.at, entry)
  holdEntry(entries, key, {
    stage,
    stageAt,
    ...(note !== undefined && { note: printableStart(note, PANE_TEXT_CHARACTERS) }),
    ...(event.model !== undefined && { model: event.model }),
    ...(held !== undefined && { held }),
    ...agentsAfterStage(entry?.agents, entry !== undefined && entry.stage !== stage),
    log: appendTaskLog(entry?.log, taskLogLineOf(event)),
  })
}

/** What a card shows of `entry` as of `now`: a held scripted stage until its time is up, then the entry. */
function shownEntry(entry: BoardEntry, now: number): BoardEntry {
  const { held } = entry
  if (held === undefined || now - held.at >= SCRIPTED_STAGE_HOLD_MS) {
    return entry
  }
  return { stage: held.stage, stageAt: held.at, note: held.note }
}

/** Records the agent a task's latest role runs as, which stays the card's agent through the host's own stages. */
function recordTaskAgent({ plan, task }: RoleTaskRef, agentId: string): void {
  const agents = boardAgents()
  const key = boardKey(plan, task)
  agents.delete(key)
  agents.set(key, agentId)
  for (const oldest of agents.keys()) {
    if (agents.size <= MAX_BOARD_ENTRIES) {
      break
    }
    agents.delete(oldest)
  }
}

/**
 * The entry a task shows: its reported one, else one read from the checkpoint while it runs, whose
 * clock starts now and restarts when the checkpoint moves on. A task at rest needs no entry.
 */
function currentEntry(
  entries: Map<string, BoardEntry>,
  key: string,
  task: DashboardTask,
  now: number,
): BoardEntry | undefined {
  const held = entries.get(key)
  if (held !== undefined && held.observed !== true) {
    return held
  }
  if (task.status !== IN_PROGRESS_KEY && task.status !== IN_REVIEW_KEY) {
    return undefined
  }
  const stage = cardStage(task.stage ?? "registered")
  if (held?.stage === stage) {
    return held
  }
  const observed: BoardEntry = { stage, stageAt: now, observed: true }
  holdEntry(entries, key, observed)
  return observed
}

/** The card of one entry as of `now`. */
function cardOf(entry: BoardEntry, now: number, agentId?: string): TaskCard {
  const { stage, stageAt, note, model } = shownEntry(entry, now)
  const status = CARD_STATUSES[stage] ?? IN_PROGRESS_KEY
  const { log, agents } = entry
  return { status, stage, stageElapsedMs: now - stageAt, note, model, log, agents, agentId }
}

/** A finished task's entry of a run at rest; a stage that stopped short died with its run. */
function finishedEntry(entries: Map<string, BoardEntry>, key: string): BoardEntry | undefined {
  const entry = entries.get(key)
  if (entry === undefined || !FINISHED_STAGES.has(entry.stage)) {
    return undefined
  }
  return entry
}

/**
 * The cards of every task the board can say anything about, as of `now`: a live run's tasks, each
 * finished task of a run at rest, and each run's integration and repair still at work.
 */
function runBoardView(plans: readonly DashboardPlan[], now: number): RunBoardView {
  const entries = boardEntries()
  const agents = boardAgents()
  const cards = new Map<string, TaskCard>()
  for (const plan of plans) {
    const live = executionMayBeLive(plan.execution)
    for (const task of plan.tasks) {
      const key = boardKey(plan.slug, task.id)
      const entry = shownTaskEntry(entries, key, task, { live, now })
      if (entry !== undefined) {
        cards.set(key, cardOf(entry, now, agents.get(key)))
      }
    }
    for (const id of workingRunCards(live)) {
      const key = boardKey(plan.slug, id)
      const entry = entries.get(key)
      if (entry !== undefined && !FINISHED_STAGES.has(entry.stage)) {
        cards.set(key, cardOf(entry, now))
      }
    }
  }
  return cards
}

/** The entry of a live run's task, or of a finished task of a run at rest. */
function shownTaskEntry(
  entries: Map<string, BoardEntry>,
  key: string,
  task: DashboardTask,
  { live, now }: { readonly live: boolean; readonly now: number },
): BoardEntry | undefined {
  if (live) {
    return currentEntry(entries, key, task, now)
  }
  return finishedEntry(entries, key)
}

/** The run cards a plan can show: a repair runs with no live run, and an integration only in one. */
function workingRunCards(live: boolean): readonly string[] {
  if (live) {
    return RUN_CARD_IDS
  }
  return [REPAIR_CARD]
}

export type { RunBoardView, TaskCard }
export {
  boardKey,
  MAX_BOARD_ENTRIES,
  RUN_BOARD_AGENTS_REGISTRY_NAME,
  RUN_BOARD_REGISTRY_NAME,
  recordTaskAgent,
  recordTaskStage,
  runBoardView,
  SCRIPTED_STAGE_HOLD_MS,
  TEARDOWN_STEPS_NOTE,
}
