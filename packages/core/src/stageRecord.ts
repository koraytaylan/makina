/**
 * The stage record of a run: where each task, the integration and the repair of a plan stand,
 * with the note and model of the stage and the newest stage events, kept beside the run's
 * checkpoint. A host whose run view draws in another process than its runs (OpenCode's TUI)
 * reads it there; the events come from the host's stage drive, never from a role. A card also
 * keeps the agents at work in it (its role sessions and its gates), which only agent reports change.
 */
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { agentsAfterStage, type CardAgent, isCardAgents, withAgent } from "./cardAgents.ts"
import { slugDir } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { codePointPrefix } from "./excerpt.ts"
import type { TaskAgentEvent, TaskCardEvent, TaskStageEvent } from "./factoryTypes.ts"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "./fsPath.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { parseJsonText } from "./jsonSpans.ts"
import {
  isFiniteNumber,
  isNonNegativeSafeInteger,
  isPlainRecord,
  isPositiveSafeInteger,
} from "./record.ts"
import { createKeyedSerializer } from "./sequential.ts"
import { appendTaskLog, isTaskLogLine, type TaskLogLine, taskLogLineOf } from "./taskLog.ts"
import type { WorkCardWriter } from "./workCardShape.ts"
import { workCardWriter } from "./workCards.ts"

const STAGE_RECORD_FILE = "stages.json"

/** The newest stage events a record keeps for the run view's recent list. */
const MAX_RECENT_STAGES = 12

/** Cards one record holds; a plan with more tasks keeps the ones reported last. */
const MAX_STAGE_CARDS = 512

/** Characters of a note or model a record keeps. */
const MAX_STAGE_TEXT_CHARACTERS = 240

/** Bytes of a record a reader accepts; a larger file is not one this module wrote. Cards keep their logs too. */
const MAX_STAGE_RECORD_BYTES = 4_194_304

/** Where one task, the integration or the repair of a plan stands. */
interface StageCard {
  stage: string
  note?: string
  model?: string
  /** When the stage began. */
  at: number
  /** The task's newest log lines, oldest first; held on the card, never on the recent list. */
  log?: readonly TaskLogLine[]
  /** The agents at work in the card; absent when it has none. */
  agents?: readonly CardAgent[]
}

/** One stage a card reached, as the recent list shows it. */
interface StageMoment extends Omit<StageCard, "log" | "agents"> {
  task: string
}

/** A run's stage record: the card of every task that reported, and the newest events, oldest first. */
interface StageRecord {
  cards: Record<string, StageCard>
  recent: StageMoment[]
  writer?: WorkCardWriter
}

const STAGE_WRITER_KEYS: ReadonlySet<string> = new Set(["pid", "startedAt"])

function isStageWriter(value: unknown): value is WorkCardWriter {
  return (
    isPlainRecord(value) &&
    Object.keys(value).every((key) => STAGE_WRITER_KEYS.has(key)) &&
    isPositiveSafeInteger(value.pid) &&
    isNonNegativeSafeInteger(value.startedAt)
  )
}

/** The record file of the run of `slug` in the checkout `root`. */
function stageRecordPath(root: string, slug: string): string {
  return join(slugDir(root, slug), STAGE_RECORD_FILE)
}

/** A card's text field, bounded; absent stays absent. */
function boundedText(text: string | undefined): string | undefined {
  if (text === undefined) {
    return undefined
  }
  return codePointPrefix(text, MAX_STAGE_TEXT_CHARACTERS)
}

/** The card an event leaves for its task, without its log. */
function cardOf(event: TaskStageEvent): Omit<StageCard, "log" | "agents"> {
  const note = boundedText(event.note)
  const model = boundedText(event.model)
  return {
    stage: event.stage,
    at: event.at,
    ...(note !== undefined && { note }),
    ...(model !== undefined && { model }),
  }
}

/** `record` after an agent report: only its card's agents change, and a card with no stage yet drops the report. */
function recordedAgent(record: StageRecord, event: TaskAgentEvent): StageRecord {
  const card = record.cards[event.task]
  if (card === undefined) {
    return record
  }
  const agents = withAgent(card.agents ?? [], event.agent)
  return { ...record, cards: { ...record.cards, [event.task]: { ...card, agents } } }
}

/**
 * `record` after `event`. A stage report replaces the task's card with its log extended and its
 * agents kept as its stage allows, preserves the stage start clock across same-stage updates, and
 * appends non-output or stage-changing events to the recent list, all bounded; an agent report
 * changes only its card's agents.
 */
function recordedStage(record: StageRecord, event: TaskCardEvent): StageRecord {
  if ("agent" in event) {
    return recordedAgent(record, event)
  }
  const previous = record.cards[event.task]
  const sameStage = previous !== undefined && previous.stage === event.stage
  let card = cardOf(event)
  if (sameStage) {
    card = { ...card, at: previous.at }
  }
  const cards = { ...record.cards }
  const log = appendTaskLog(previous?.log, taskLogLineOf(event))
  delete cards[event.task]
  cards[event.task] = {
    ...card,
    log,
    ...agentsAfterStage(previous?.agents, previous !== undefined && !sameStage),
  }
  const names = Object.keys(cards)
  for (const name of names.slice(0, Math.max(0, names.length - MAX_STAGE_CARDS))) {
    delete cards[name]
  }
  let { recent } = record
  if (!(sameStage && event.logKind === "output")) {
    recent = [...record.recent, { task: event.task, ...card }].slice(-MAX_RECENT_STAGES)
  }
  return { cards, recent }
}

/** Whether `value` is a card this module wrote. */
function isStageCard(value: unknown): value is StageCard {
  return (
    isPlainRecord(value) &&
    typeof value.stage === "string" &&
    isFiniteNumber(value.at) &&
    (value.note === undefined || typeof value.note === "string") &&
    (value.model === undefined || typeof value.model === "string") &&
    (value.log === undefined || (Array.isArray(value.log) && value.log.every(isTaskLogLine))) &&
    (value.agents === undefined || isCardAgents(value.agents))
  )
}

/** The record `text` holds, or undefined when it is not one this module wrote. */
function parseStageRecord(text: string): StageRecord | undefined {
  const value = parseJsonText(text)
  if (!(isPlainRecord(value) && isPlainRecord(value.cards) && Array.isArray(value.recent))) {
    return undefined
  }
  const cards = Object.entries(value.cards)
  const moments: unknown[] = value.recent
  const { writer } = value
  if (writer !== undefined && !isStageWriter(writer)) {
    return undefined
  }
  const valid =
    cards.every(([, card]) => isStageCard(card)) &&
    moments.every(
      (moment) => isStageCard(moment) && typeof Reflect.get(moment, "task") === "string",
    )
  if (!valid) {
    return undefined
  }
  return {
    cards: Object.fromEntries(cards) as Record<string, StageCard>,
    recent: moments as StageMoment[],
    ...(writer !== undefined && { writer }),
  }
}

/**
 * The stage record of the run of `slug`, or undefined when the run has none or its file holds no
 * record. A file that cannot be read (a link, a non-regular or oversized file, or one refused
 * access) rejects the read, so a view reports it rather than showing the run without its notes.
 */
async function readStageRecord(root: string, slug: string): Promise<StageRecord | undefined> {
  const text = await readBoundedStateFile(stageRecordPath(root, slug), MAX_STAGE_RECORD_BYTES)
  if (text === undefined) {
    return undefined
  }
  return parseStageRecord(text)
}

/**
 * A stage listener that keeps every run's stage record on disk. Events of one run are written in
 * the order they arrive; a write that fails is logged and never reaches the run, whose stages do
 * not depend on being shown.
 */
function stageRecorder(log: (message: string) => void) {
  const writes = reloadSafeRegistry("stageRecord.writes", createKeyedSerializer)
  const pending = new Set<Promise<void>>()
  function recordEvent(event: TaskCardEvent): void {
    const { root, plan } = event
    const path = stageRecordPath(root, plan)
    const writing = writes
      .run(path, async () => {
        // Read back each time, so a reloaded host adds to the record its predecessor left.
        const record = (await readStageRecord(root, plan)) ?? { cards: {}, recent: [] }
        const recorded = recordedStage(record, event)
        // An agent report for a card with no stage yet is dropped, and leaves the file as it is.
        if (recorded === record) {
          return
        }
        await mkdir(slugDir(root, plan), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
        await writeFileAtomic(path, JSON.stringify({ ...recorded, writer: workCardWriter() }), {
          mode: PRIVATE_FILE_MODE,
        })
      })
      .catch((error: unknown) =>
        log(`makina could not record a stage of ${plan}: ${errorMessage(error)}`),
      )
    pending.add(writing)
    writing.then(() => pending.delete(writing))
  }
  // The host stops emitting before drain. Other instances can continue using the shared queue.
  return Object.assign(recordEvent, { drain: () => Promise.all(pending) })
}

export type { StageCard, StageMoment, StageRecord }
export {
  MAX_RECENT_STAGES,
  MAX_STAGE_CARDS,
  MAX_STAGE_RECORD_BYTES,
  MAX_STAGE_TEXT_CHARACTERS,
  readStageRecord,
  recordedStage,
  stageRecorder,
  stageRecordPath,
}
