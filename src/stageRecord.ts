/**
 * The stage record of a run: where each task, the integration and the repair of a plan stand,
 * with the note and model of the stage and the newest stage events, kept beside the run's
 * checkpoint. A host whose run view draws in another process than its runs (OpenCode's TUI)
 * reads it there; the events come from the host's stage drive, never from a role.
 */
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { slugDir } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { codePointPrefix } from "./excerpt.ts"
import type { TaskStageEvent } from "./factoryTypes.ts"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "./fsPath.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { isFiniteNumber, isPlainRecord } from "./record.ts"
import { createKeyedSerializer } from "./sequential.ts"
import {
  appendTaskLog,
  MAX_TASK_LOG_CHARACTERS,
  type TaskLogLine,
  taskLogLineOf,
} from "./taskLog.ts"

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
}

/** One stage a card reached, as the recent list shows it. */
interface StageMoment extends Omit<StageCard, "log"> {
  task: string
}

/** A run's stage record: the card of every task that reported, and the newest events, oldest first. */
interface StageRecord {
  cards: Record<string, StageCard>
  recent: StageMoment[]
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
function cardOf(event: TaskStageEvent): Omit<StageCard, "log"> {
  const note = boundedText(event.note)
  const model = boundedText(event.model)
  return {
    stage: event.stage,
    at: event.at,
    ...(note !== undefined && { note }),
    ...(model !== undefined && { model }),
  }
}

/** `record` after `event`: the task's card replaced with its log extended, and the event appended to the recent ones, all bounded. */
function recordedStage(record: StageRecord, event: TaskStageEvent): StageRecord {
  const card = cardOf(event)
  const cards = { ...record.cards }
  const log = appendTaskLog(record.cards[event.task]?.log, taskLogLineOf(event))
  delete cards[event.task]
  cards[event.task] = { ...card, log }
  const names = Object.keys(cards)
  for (const name of names.slice(0, Math.max(0, names.length - MAX_STAGE_CARDS))) {
    delete cards[name]
  }
  const recent = [...record.recent, { task: event.task, ...card }].slice(-MAX_RECENT_STAGES)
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
    (value.log === undefined || (Array.isArray(value.log) && value.log.every(isTaskLogLine)))
  )
}

/** Whether `value` is a log line this module wrote. */
function isTaskLogLine(value: unknown): value is TaskLogLine {
  return (
    isPlainRecord(value) &&
    (value.kind === "stage" || value.kind === "output" || value.kind === "queued") &&
    typeof value.text === "string" &&
    value.text.length <= MAX_TASK_LOG_CHARACTERS * 2 &&
    isFiniteNumber(value.at)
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
  }
}

/**
 * The stage record of the run of `slug`, or undefined when the run has none or its file is not a
 * record: a view shows a run without its notes rather than failing on what it cannot read.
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
function stageRecorder(log: (message: string) => void): (event: TaskStageEvent) => void {
  const writes = createKeyedSerializer()
  return (event) => {
    const { root, plan } = event
    const path = stageRecordPath(root, plan)
    writes
      .run(path, async () => {
        // Read back each time, so a reloaded host adds to the record its predecessor left.
        const record = (await readStageRecord(root, plan)) ?? { cards: {}, recent: [] }
        await mkdir(slugDir(root, plan), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
        await writeFileAtomic(path, JSON.stringify(recordedStage(record, event)), {
          mode: PRIVATE_FILE_MODE,
        })
      })
      .catch((error: unknown) =>
        log(`makina could not record a stage of ${plan}: ${errorMessage(error)}`),
      )
  }
}

export type { StageCard, StageMoment, StageRecord }
export {
  MAX_RECENT_STAGES,
  MAX_STAGE_CARDS,
  MAX_STAGE_TEXT_CHARACTERS,
  readStageRecord,
  recordedStage,
  stageRecorder,
  stageRecordPath,
}
