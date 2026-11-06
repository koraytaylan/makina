/**
 * The engine's run board: the stage each task of a run is in, with when it entered it, its note and
 * its role's model, for the dashboard pane's cards. The core's task stages feed it; a task it has
 * heard nothing about (after a reload, or a run another engine hosts) is read from its checkpoint,
 * and its stage clock starts when it is first seen in that stage. It is process-wide state, so a
 * reloaded module keeps the stages its predecessor recorded.
 */

import { executionMayBeLive } from "../dashboardRun.ts"
import type { DashboardPlan, DashboardTask } from "../dashboardTypes.ts"
import { printableStart } from "../excerpt.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "../externalKeys.ts"
import type { TaskStageEvent } from "../factoryTypes.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"
import type { RoleTaskRef } from "../sessionShapes.ts"
import { PANE_TEXT_CHARACTERS, type PaneTaskStatus } from "./paneModel.ts"

/** How many tasks the board remembers; the task least recently heard of is dropped first. */
const MAX_BOARD_ENTRIES = 256

/** The registry name the board lives under. */
const RUN_BOARD_REGISTRY_NAME = "claude-run-board"
/** The registry name of each task's latest role agent. */
const RUN_BOARD_AGENTS_REGISTRY_NAME = "claude-run-board-agents"

/** The card stage of a stage the core calls by another name; the rest keep theirs. */
const CARD_STAGE_NAMES: Readonly<Record<string, string>> = { registered: "setup", gate: "gates" }

/** The status of a card stage that is not plain running work. */
const CARD_STATUSES: Readonly<Record<string, PaneTaskStatus>> = {
  queued: "todo",
  review: IN_REVIEW_KEY,
  land: IN_REVIEW_KEY,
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
  readonly observed?: true
}

/** One task's card as of a read: its status, stage, time in that stage, note and model. */
interface TaskCard {
  readonly status: PaneTaskStatus
  readonly stage: string
  readonly stageElapsedMs: number
  readonly note?: string
  readonly model?: string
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

/**
 * Records one stage report. A repeated stage keeps its clock. A note and model belong to the report
 * that carries them, except that a landed task keeps the note naming a failed teardown step.
 */
function recordTaskStage(event: TaskStageEvent): void {
  const entries = boardEntries()
  const key = boardKey(event.plan, event.task)
  const held = entries.get(key)
  const stage = cardStage(event.stage)
  let stageAt = event.at
  if (held?.stage === stage) {
    ;({ stageAt } = held)
  }
  let { note } = event
  if (stage === "done") {
    note ??= held?.note
  }
  holdEntry(entries, key, {
    stage,
    stageAt,
    ...(note !== undefined && { note: printableStart(note, PANE_TEXT_CHARACTERS) }),
    ...(event.model !== undefined && { model: event.model }),
  })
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

/** The cards of every task of the live runs the board can say anything about, as of `now`. */
function runBoardView(plans: readonly DashboardPlan[], now: number): RunBoardView {
  const entries = boardEntries()
  const agents = boardAgents()
  const cards = new Map<string, TaskCard>()
  for (const plan of plans.filter((candidate) => executionMayBeLive(candidate.execution))) {
    for (const task of plan.tasks) {
      const key = boardKey(plan.slug, task.id)
      const entry = currentEntry(entries, key, task, now)
      if (entry !== undefined) {
        const { stage, stageAt, note, model } = entry
        const status = CARD_STATUSES[stage] ?? IN_PROGRESS_KEY
        const agentId = agents.get(key)
        cards.set(key, { status, stage, stageElapsedMs: now - stageAt, note, model, agentId })
      }
    }
  }
  return cards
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
}
