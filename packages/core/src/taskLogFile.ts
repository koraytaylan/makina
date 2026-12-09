/**
 * A task's full log, kept beside its run's stage record: every line its stage events report,
 * newest {@link MAX_TASK_LOG_FILE_LINES} of them, so a task's detail view reads what happened to
 * it where a card keeps only its newest few. One file per task, named by its id so a person finds
 * it, or by the hash of an id that is no safe file name; a file this module did not write is never
 * overwritten.
 */
import { mkdir, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { slugDir } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import type { TaskCardEvent, TaskStageEvent } from "./factoryTypes.ts"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "./fsPath.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { slugPattern } from "./patterns.ts"
import { isPlainRecord } from "./record.ts"
import { createKeyedSerializer } from "./sequential.ts"
import { sha256Hex } from "./sha256.ts"
import {
  isTaskLogLine,
  MAX_TASK_LOG_FILE_CHARACTERS,
  type TaskLogLine,
  taskLogLineOf,
} from "./taskLog.ts"

/** The newest log lines a task keeps on disk. */
const MAX_TASK_LOG_FILE_LINES = 1000

/** Bytes of a task log a reader accepts; a larger file is not one this module wrote. */
const MAX_TASK_LOG_FILE_BYTES = 2_097_152

/** The directory, beside a run's stage record, holding one log file per task. */
const TASK_LOG_DIRECTORY = "task-logs"

/** Characters of a task id a log file is named by; a longer id is named by its hash. */
const MAX_TASK_LOG_NAME_CHARACTERS = 100

/** The log file an earlier version wrote for `task`, named by the hash of its id. */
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

/** The text of the task's log file, or of the hashed file an earlier version left, or undefined. */
async function readTaskLogText(
  root: string,
  plan: string,
  task: string,
): Promise<string | undefined> {
  return (
    (await readBoundedStateFile(taskLogPath(root, plan, task), MAX_TASK_LOG_FILE_BYTES)) ??
    (await readBoundedStateFile(hashedTaskLogPath(root, plan, task), MAX_TASK_LOG_FILE_BYTES))
  )
}

/** The log lines `text` holds for `task`, or undefined when it is not a task log this module wrote. */
function parseTaskLog(text: string, task: string): readonly TaskLogLine[] | undefined {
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
  return value.lines
}

/**
 * The full log of `task` in the run of `plan`, oldest first, or undefined when the task has no
 * log yet. A file this module did not write reads as undefined: a view shows the task without
 * its log rather than failing on what it cannot read.
 */
async function readTaskLog(
  root: string,
  plan: string,
  task: string,
): Promise<readonly TaskLogLine[] | undefined> {
  const text = await readTaskLogText(root, plan, task)
  if (text === undefined) {
    return undefined
  }
  return parseTaskLog(text, task)
}

/** The lines the task's log holds: none when it is absent, undefined when it is not a task log. */
async function readExistingLog(event: TaskStageEvent): Promise<readonly TaskLogLine[] | undefined> {
  const text = await readTaskLogText(event.root, event.plan, event.task)
  if (text === undefined) {
    return []
  }
  return parseTaskLog(text, event.task)
}

/**
 * A stage listener that appends each stage event's log line to its task's file; an agent report
 * writes none. Writes of one task are serialized and read back before each append, so a reloaded
 * host adds to the log its predecessor left, and a hashed file an earlier version left is carried
 * into the named one and removed. A file that is not a task log is refused rather than
 * overwritten, and a failed write is logged, never reaching the run.
 */
function taskLogRecorder(log: (message: string) => void): (event: TaskCardEvent) => void {
  const writes = createKeyedSerializer()
  return (event) => {
    if ("agent" in event) {
      return
    }
    const path = taskLogPath(event.root, event.plan, event.task)
    writes
      .run(path, async () => {
        const existing = await readExistingLog(event)
        if (existing === undefined) {
          throw new Error(`${path} is not a task log this module wrote`)
        }
        const line = taskLogLineOf(event, MAX_TASK_LOG_FILE_CHARACTERS)
        const lines = [...existing, line].slice(-MAX_TASK_LOG_FILE_LINES)
        await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
        await writeFileAtomic(path, JSON.stringify({ task: event.task, lines }), {
          mode: PRIVATE_FILE_MODE,
        })
        const hashed = hashedTaskLogPath(event.root, event.plan, event.task)
        if (hashed !== path) {
          await rm(hashed, { force: true })
        }
      })
      .catch((error: unknown) =>
        log(
          `makina could not record the log of ${event.task} in ${event.plan}: ${errorMessage(error)}`,
        ),
      )
  }
}

export { MAX_TASK_LOG_FILE_LINES, readTaskLog, taskLogPath, taskLogRecorder }
