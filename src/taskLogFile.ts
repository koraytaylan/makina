/**
 * A task's full log, kept beside its run's stage record: every line its stage events report,
 * newest {@link MAX_TASK_LOG_FILE_LINES} of them, so a task's detail view reads what happened to
 * it where a card keeps only its newest few. One file per task, named by the hash of its id; a
 * file this module did not write is never overwritten.
 */
import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { slugDir } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import type { TaskStageEvent } from "./factoryTypes.ts"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "./fsPath.ts"
import { parseJsonText } from "./jsonSpans.ts"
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

/** The log file of `task` in the run of `plan` in the checkout `root`. */
function taskLogPath(root: string, plan: string, task: string): string {
  return join(slugDir(root, plan), TASK_LOG_DIRECTORY, `${sha256Hex(task)}.json`)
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
  const text = await readBoundedStateFile(taskLogPath(root, plan, task), MAX_TASK_LOG_FILE_BYTES)
  if (text === undefined) {
    return undefined
  }
  return parseTaskLog(text, task)
}

/** The lines of the log file at `path`: none when it is absent, undefined when it is not a task log. */
async function readExistingLog(
  path: string,
  task: string,
): Promise<readonly TaskLogLine[] | undefined> {
  const text = await readBoundedStateFile(path, MAX_TASK_LOG_FILE_BYTES)
  if (text === undefined) {
    return []
  }
  return parseTaskLog(text, task)
}

/**
 * A stage listener that appends each event's log line to its task's file. Writes of one task are
 * serialized and read back before each append, so a reloaded host adds to the log its predecessor
 * left. A file that is not a task log is refused rather than overwritten, and a failed write is
 * logged, never reaching the run.
 */
function taskLogRecorder(log: (message: string) => void): (event: TaskStageEvent) => void {
  const writes = createKeyedSerializer()
  return (event) => {
    const path = taskLogPath(event.root, event.plan, event.task)
    writes
      .run(path, async () => {
        const existing = await readExistingLog(path, event.task)
        if (existing === undefined) {
          throw new Error(`${path} is not a task log this module wrote`)
        }
        const line = taskLogLineOf(event, MAX_TASK_LOG_FILE_CHARACTERS)
        const lines = [...existing, line].slice(-MAX_TASK_LOG_FILE_LINES)
        await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
        await writeFileAtomic(path, JSON.stringify({ task: event.task, lines }), {
          mode: PRIVATE_FILE_MODE,
        })
      })
      .catch((error: unknown) =>
        log(
          `makina could not record the log of ${event.task} in ${event.plan}: ${errorMessage(error)}`,
        ),
      )
  }
}

export { MAX_TASK_LOG_FILE_LINES, readTaskLog, taskLogPath, taskLogRecorder }
