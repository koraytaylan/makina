/**
 * A task's full log, kept beside its run's stage record: every line its stage events report,
 * newest {@link MAX_TASK_LOG_FILE_LINES} of them, so a task's detail view reads what happened to
 * it where a card keeps only its newest few. The task's named file holds its active segment.
 * Completed segments are immutable and removed when the newest lines no longer need them.
 */
import { mkdir, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { slugDir } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import type { TaskCardEvent, TaskNoticeEvent, TaskStageEvent } from "./factoryTypes.ts"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "./fsPath.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { slugPattern } from "./patterns.ts"
import { isPlainRecord } from "./record.ts"
import { createKeyedSerializer, forEachSequentially, mapBounded } from "./sequential.ts"
import { sha256Hex } from "./sha256.ts"
import {
  isTaskLogLine,
  MAX_TASK_LOG_FILE_CHARACTERS,
  MAX_TASK_LOG_FILE_LINES,
  type TaskLogLine,
  taskLogLineOf,
  taskNoticeLine,
} from "./taskLog.ts"

const TASK_LOG_SEGMENT_LINES = 100
const ARCHIVED_LOG_SEGMENTS = Math.ceil(MAX_TASK_LOG_FILE_LINES / TASK_LOG_SEGMENT_LINES)
const TASK_LOG_READ_CONCURRENCY = 4
const TASK_LOG_WRITES = "taskLogWrites"

/** Also accepts a full log written by an earlier version. */
const MAX_TASK_LOG_FILE_BYTES = 2_097_152

const TASK_LOG_DIRECTORY = "task-logs"

const MAX_TASK_LOG_NAME_CHARACTERS = 100

function hashedTaskLogPath(root: string, plan: string, task: string): string {
  return join(slugDir(root, plan), TASK_LOG_DIRECTORY, `${sha256Hex(task)}.json`)
}

/** The log file of `task` in the run of `plan` in the checkout `root`. */
function taskLogPath(root: string, plan: string, task: string): string {
  if (task.length > MAX_TASK_LOG_NAME_CHARACTERS || !slugPattern.test(task)) {
    return hashedTaskLogPath(root, plan, task)
  }
  return join(slugDir(root, plan), TASK_LOG_DIRECTORY, `${task}.json`)
}

function taskLogSegmentPath(path: string, index: number): string {
  return `${path}.${index}.segment`
}

interface TaskLogSource {
  readonly text: string
  readonly fromHashed: boolean
}

/** The text of the task's log file, or of the hashed file an earlier version left, or undefined. */
async function readTaskLogSource(
  root: string,
  plan: string,
  task: string,
): Promise<TaskLogSource | undefined> {
  const path = taskLogPath(root, plan, task)
  const primary = await readBoundedStateFile(path, MAX_TASK_LOG_FILE_BYTES)
  if (primary !== undefined) {
    return { text: primary, fromHashed: false }
  }
  const hashed = hashedTaskLogPath(root, plan, task)
  if (hashed === path) {
    return undefined
  }
  const legacy = await readBoundedStateFile(hashed, MAX_TASK_LOG_FILE_BYTES)
  if (legacy === undefined) {
    return undefined
  }
  return { text: legacy, fromHashed: true }
}

interface TaskLogSegment {
  readonly lines: readonly TaskLogLine[]
  /** The index of the segment, absent from the earlier single-file format. */
  readonly index?: number
}

function parseTaskLog(text: string | undefined, task: string): TaskLogSegment | undefined {
  if (text === undefined) {
    return undefined
  }
  const value = parseJsonText(text)
  if (
    !(
      isPlainRecord(value) &&
      value.task === task &&
      Array.isArray(value.lines) &&
      value.lines.every(isTaskLogLine)
    )
  ) {
    return undefined
  }
  const { lines, index } = value
  if (index === undefined) {
    return { lines: lines.slice(-MAX_TASK_LOG_FILE_LINES) }
  }
  if (
    typeof index === "number" &&
    Number.isSafeInteger(index) &&
    index >= 0 &&
    lines.length > 0 &&
    lines.length <= TASK_LOG_SEGMENT_LINES
  ) {
    return { lines, index }
  }
}

function oldestSegment(index: number): number {
  return Math.max(0, index - ARCHIVED_LOG_SEGMENTS)
}

async function readArchivedSegment(
  path: string,
  task: string,
  index: number,
): Promise<readonly TaskLogLine[] | undefined> {
  const text = await readBoundedStateFile(taskLogSegmentPath(path, index), MAX_TASK_LOG_FILE_BYTES)
  const segment = parseTaskLog(text, task)
  if (segment?.index === index && segment.lines.length === TASK_LOG_SEGMENT_LINES) {
    return segment.lines
  }
}

async function readArchivedLog(
  path: string,
  task: string,
  tail: TaskLogSegment,
): Promise<readonly TaskLogLine[] | undefined> {
  const index = tail.index ?? 0
  const oldest = oldestSegment(index)
  const indexes = Array.from({ length: index - oldest }, (_, offset) => oldest + offset)
  const archives = await mapBounded(indexes, TASK_LOG_READ_CONCURRENCY, (segment) =>
    readArchivedSegment(path, task, segment),
  )
  if (archives.every((lines) => lines !== undefined)) {
    return [...archives.flat(), ...tail.lines].slice(-MAX_TASK_LOG_FILE_LINES)
  }
}

/** Read the newest lines oldest first, retrying once if rotation removed a segment mid-read. */
async function readTaskLog(
  root: string,
  plan: string,
  task: string,
): Promise<readonly TaskLogLine[] | undefined> {
  const source = await readTaskLogSource(root, plan, task)
  if (source === undefined) {
    return undefined
  }
  const tail = parseTaskLog(source.text, task)
  if (tail?.index === undefined) {
    return tail?.lines
  }
  if (source.fromHashed) {
    return undefined
  }
  const path = taskLogPath(root, plan, task)
  const lines = await readArchivedLog(path, task, tail)
  if (lines !== undefined) {
    return lines
  }
  const current = await readBoundedStateFile(path, MAX_TASK_LOG_FILE_BYTES)
  const newer = parseTaskLog(current, task)
  if (newer !== undefined && newer.index !== tail.index) {
    return readArchivedLog(path, task, newer)
  }
}

function logFileRefusal(path: string): Error {
  return new Error(`${path} is not a task log this module wrote`)
}

/** Do not replace a log whose content changed while a replacement was prepared. */
async function checkLogUnchanged(path: string, expected: string | undefined): Promise<void> {
  const current = await readBoundedStateFile(path, MAX_TASK_LOG_FILE_BYTES)
  if (current !== expected) {
    throw new Error(`${path} changed while recording the task log`)
  }
}

/** An interrupted rotation may have published the very segment this write needs. */
async function archiveSegment(
  path: string,
  task: string,
  index: number,
  lines: readonly TaskLogLine[],
): Promise<void> {
  const segment = taskLogSegmentPath(path, index)
  const text = JSON.stringify({ task, index, lines })
  const existing = await readBoundedStateFile(segment, MAX_TASK_LOG_FILE_BYTES)
  if (existing === undefined) {
    await writeFileAtomic(segment, text, {
      mode: PRIVATE_FILE_MODE,
      beforeRename: () => checkLogUnchanged(segment, undefined),
    })
  } else if (existing !== text) {
    throw logFileRefusal(segment)
  }
}

async function removeObsoleteSegment(path: string, task: string, index: number): Promise<void> {
  const obsolete = oldestSegment(index) - 1
  if (obsolete < 0) {
    return
  }
  const segment = taskLogSegmentPath(path, obsolete)
  const text = await readBoundedStateFile(segment, MAX_TASK_LOG_FILE_BYTES)
  if (text !== undefined) {
    const archived = parseTaskLog(text, task)
    if (archived?.index !== obsolete || archived.lines.length !== TASK_LOG_SEGMENT_LINES) {
      throw logFileRefusal(segment)
    }
    await rm(segment, { force: true })
  }
}

async function appendLogLine(event: TaskStageEvent | TaskNoticeEvent, path: string): Promise<void> {
  const { root, plan, task } = event
  const source = await readTaskLogSource(root, plan, task)
  const existing = parseTaskLog(source?.text, task)
  if (
    source !== undefined &&
    (existing === undefined || (source.fromHashed && existing.index !== undefined))
  ) {
    throw logFileRefusal(path)
  }
  let primary: string | undefined
  if (source === undefined) {
    await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  } else if (!source.fromHashed) {
    primary = source.text
  }
  const index = existing?.index ?? 0
  const previousLines = existing?.lines ?? []
  const archivedCount = Math.floor(previousLines.length / TASK_LOG_SEGMENT_LINES)
  const nextIndex = index + archivedCount
  if (!Number.isSafeInteger(nextIndex)) {
    throw logFileRefusal(path)
  }
  if (archivedCount > 0) {
    // Retry the previous rotation's cleanup before advancing past its obsolete segment.
    await removeObsoleteSegment(path, task, index)
    await forEachSequentially(Array.from({ length: archivedCount }), (_, offset) => {
      const start = offset * TASK_LOG_SEGMENT_LINES
      return archiveSegment(
        path,
        task,
        index + offset,
        previousLines.slice(start, start + TASK_LOG_SEGMENT_LINES),
      )
    })
  }
  const line = logLineOf(event)
  const lines = [...previousLines.slice(archivedCount * TASK_LOG_SEGMENT_LINES), line]
  await writeFileAtomic(path, JSON.stringify({ task, index: nextIndex, lines }), {
    mode: PRIVATE_FILE_MODE,
    beforeRename: () => checkLogUnchanged(path, primary),
  })
  if (archivedCount > 0) {
    await removeObsoleteSegment(path, task, nextIndex)
  }
  if (source?.fromHashed) {
    await rm(hashedTaskLogPath(root, plan, task), { force: true })
  }
}

/** The line the full log keeps of `event`. */
function logLineOf(event: TaskStageEvent | TaskNoticeEvent): TaskLogLine {
  if ("notice" in event) {
    return taskNoticeLine(event, MAX_TASK_LOG_FILE_CHARACTERS)
  }
  return taskLogLineOf(event, MAX_TASK_LOG_FILE_CHARACTERS)
}

/** The named file changes atomically after publishing completed segments and before pruning them. */
function taskLogRecorder(log: (message: string) => void): (event: TaskCardEvent) => void {
  const writes = reloadSafeRegistry(TASK_LOG_WRITES, createKeyedSerializer)
  return (event) => {
    if ("agent" in event) {
      return
    }
    const path = taskLogPath(event.root, event.plan, event.task)
    writes
      .run(path, () => appendLogLine(event, path))
      .catch((error: unknown) =>
        log(
          `makina could not record the log of ${event.task} in ${event.plan}: ${errorMessage(error)}`,
        ),
      )
  }
}

export { readTaskLog, TASK_LOG_SEGMENT_LINES, taskLogPath, taskLogRecorder, taskLogSegmentPath }
