/**
 * The engine's run board: the stage each task of a run is in, with when it entered it, its note and
 * its role's model, its log lines and its agents, for the dashboard pane's cards. The core's task
 * stages feed it, and the Now view reads it as the stage record of a plan (`boardStageRecord`); a
 * task it has heard nothing about (after a reload, or a run another engine hosts) is drawn from its
 * checkpoint alone. It is process-wide state, so a reloaded module keeps the stages its predecessor
 * recorded.
 */

import { agentsAfterStage, type CardAgent, withAgent } from "@makina/core/cardAgents.ts"
import { printableStart } from "@makina/core/excerpt.ts"
import type {
  TaskAgentEvent,
  TaskCardEvent,
  TaskNoticeEvent,
  TaskStageEvent,
} from "@makina/core/factoryTypes.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import type { RoleTaskRef } from "@makina/core/sessionShapes.ts"
import type { StageCard, StageRecord } from "@makina/core/stageRecord.ts"
import {
  appendTaskLog,
  type TaskLogLine,
  taskLogLineOf,
  taskNoticeLine,
} from "@makina/core/taskLog.ts"
import { PANE_TEXT_CHARACTERS } from "./paneFields.ts"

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

/** The card stage of a stage the core calls by another name; the rest keep theirs. */
const CARD_STAGE_NAMES: Readonly<Record<string, string>> = { registered: "setup", gate: "gates" }

/** What the board holds for one task. */
interface BoardEntry {
  readonly stage: string
  readonly stageAt: number
  readonly note?: string
  readonly model?: string
  readonly log?: readonly TaskLogLine[]
  /** The agents at work in the card, which only an agent report changes and a stage change prunes. */
  readonly agents?: readonly CardAgent[]
  /** The scripted stage its card still shows, and when that stage began. */
  readonly held?: { readonly stage: string; readonly at: number; readonly note?: string }
}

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
  } else if ("notice" in event) {
    recordCardNotice(event)
  } else {
    recordStageReport(event)
  }
}

/** Adds one notice to its card's log; a card the board has no stage of drops it. */
function recordCardNotice(event: TaskNoticeEvent): void {
  const key = boardKey(event.plan, event.task)
  const entry = boardEntries().get(key)
  if (entry !== undefined) {
    const log = appendTaskLog(entry.log, taskNoticeLine(event))
    holdEntry(boardEntries(), key, { ...entry, log })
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
 * The stage record of `slug`'s run as this engine's board holds it, as of `now`: the card of every
 * task, integration and repair it was told a stage of, with a held scripted stage shown until its
 * time is up, its newest log lines and its agents. A card read from the checkpoint says nothing the
 * Now view does not already read there, so it is left out, and a plan the board heard nothing of has
 * no record. It is the stage record the Now view reads in place of the disk's, which this host
 * does not write.
 */
function boardStageRecord(slug: string, now: number): StageRecord | undefined {
  const prefix = `${slug}\0`
  const cards: Record<string, StageCard> = {}
  for (const [key, entry] of boardEntries()) {
    if (key.startsWith(prefix)) {
      const { stage, stageAt, note, model } = shownEntry(entry, now)
      const { log, agents } = entry
      cards[key.slice(prefix.length)] = {
        stage,
        at: stageAt,
        ...(note !== undefined && { note }),
        ...(model !== undefined && { model }),
        ...(log !== undefined && { log }),
        ...(agents !== undefined && { agents }),
      }
    }
  }
  if (Object.keys(cards).length === 0) {
    return undefined
  }
  return { cards, recent: [] }
}

/** The role agent the task's latest role runs as, which a press on its card opens. */
function boardAgentOf(plan: string, task: string): string | undefined {
  return boardAgents().get(boardKey(plan, task))
}

export {
  boardAgentOf,
  boardKey,
  boardStageRecord,
  MAX_BOARD_ENTRIES,
  RUN_BOARD_AGENTS_REGISTRY_NAME,
  RUN_BOARD_REGISTRY_NAME,
  recordTaskAgent,
  recordTaskStage,
  SCRIPTED_STAGE_HOLD_MS,
  TEARDOWN_STEPS_NOTE,
}
