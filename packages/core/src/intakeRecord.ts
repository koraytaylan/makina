/**
 * The intake record of one tracker item: what makina has taken and where its reading stands. It is
 * the authority on what was taken, so an unreadable or invalid record is a failure naming its file,
 * never an empty state, and an item is never taken twice because its record was damaged.
 */

import { lstat, mkdir, readdir } from "node:fs/promises"
import { join } from "node:path"
import { compareCodeUnits } from "./compare.ts"
import { countOf } from "./countText.ts"
import { asRefusal, errorMessage, refusalReason } from "./errorMessage.ts"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  unlessMissing,
  writeFileAtomic,
} from "./fsPath.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import {
  type DashboardRecord,
  intakeHistory,
  intakeQueue,
  type ScanPurpose,
} from "./intakeHistory.ts"
import { type IntakeRecord, intakeRecordIssue, withPostedId } from "./intakeRecordShape.ts"
import { parseJsonTextOrError } from "./jsonSpans.ts"
import { createKeyedSerializer, type KeyedSerializer, mapBounded } from "./sequential.ts"
import { tellStateChange } from "./stateChange.ts"
import { makinaStateHome, repoKey, repositoryIdentity } from "./stateHome.ts"
import type { TrackerTarget } from "./workSource.ts"

/** The state directory under the state home that holds every repository's intake records. */
const INTAKE_DIRECTORY = "intake"
/** The extension of a record file. */
const INTAKE_RECORD_EXTENSION = ".json"
/**
 * Bytes of a record a reader accepts; a larger file is not one this module wrote. It holds the
 * fullest record the shape allows: every bounded list at its limit.
 */
const MAX_INTAKE_RECORD_BYTES = 262_144
/** Longest file name a record gets, extension included, well inside every filesystem's 255-byte name. */
const MAX_INTAKE_FILE_NAME_BYTES = 200
/** The characters a key keeps in its file name; every other byte is escaped. */
const FILE_NAME_SAFE = /^[a-z0-9-]$/u
/** The character that starts an escaped byte; it is never kept itself, so the mapping is one to one. */
const ESCAPE = "_"
/** The radix and width of an escaped byte. */
const HEX_RADIX = 16
const HEX_WIDTH = 2

/**
 * The file name of the record of the item with `key`: lower-case letters, digits and `-` are kept,
 * every other UTF-8 byte becomes `_` and its two upper-case hex digits. No name can hold a `/` or
 * a `.` before its extension, and two keys never share a name, even on a case-insensitive
 * filesystem, since kept letters are lower case and escapes upper case.
 * @throws {Error} A refusal for an empty key or one whose name would be too long.
 */
function intakeFileName(key: string): string {
  if (key === "") {
    throw new Error(asRefusal("an item key must not be empty"))
  }
  let name = ""
  for (const character of key) {
    if (FILE_NAME_SAFE.test(character)) {
      name += character
    } else {
      for (const byte of Buffer.from(character, "utf8")) {
        name += `${ESCAPE}${byte.toString(HEX_RADIX).toUpperCase().padStart(HEX_WIDTH, "0")}`
      }
    }
  }
  const file = `${name}${INTAKE_RECORD_EXTENSION}`
  if (Buffer.byteLength(file) > MAX_INTAKE_FILE_NAME_BYTES) {
    throw new Error(
      asRefusal(`the item key ${JSON.stringify(key)} is too long to name its intake record`),
    )
  }
  return file
}

/** The directory of the intake records of one source of the repository `root` belongs to. */
async function intakeDirectory(
  root: string,
  target: TrackerTarget,
  repository?: string,
): Promise<string> {
  const resolved = repository ?? (await repositoryIdentity(root))
  const parent = join(makinaStateHome(), INTAKE_DIRECTORY, repoKey(resolved), target.source)
  const legacy = (await unlessMissing(readdir(parent), [])).find((entry) =>
    entry.endsWith(INTAKE_RECORD_EXTENSION),
  )
  if (legacy !== undefined) {
    throw new Error(
      asRefusal(
        `intake record ${join(parent, legacy)} has no verified tracker. Check its original tracker and plan before moving it. Only for a confirmed match, set its "tracker" field to "${target.tracker}" and move it into the subdirectory of that name.`,
      ),
    )
  }
  return join(parent, target.tracker)
}

/** Save `record` atomically and privately, replacing the item's previous record. */
async function saveIntakeRecord(root: string, record: IntakeRecord): Promise<void> {
  const issue = intakeRecordIssue(record)
  if (issue !== undefined) {
    throw new Error(`refused to save the intake record of item ${record.key}: ${issue}`)
  }
  const directory = await intakeDirectory(root, record)
  const path = join(directory, intakeFileName(record.key))
  await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  await writeFileAtomic(path, JSON.stringify(record), { mode: PRIVATE_FILE_MODE })
  tellStateChange()
}

/**
 * The record in `file` of `directory`, which must be the one its key and source name.
 * @throws {Error} `invalid intake record <path>: <cause>` for an unreadable, malformed or misplaced record.
 */
async function readRecordFile(
  directory: string,
  file: string,
  target: TrackerTarget,
): Promise<IntakeRecord | undefined> {
  const path = join(directory, file)
  try {
    const text = await readBoundedStateFile(path, MAX_INTAKE_RECORD_BYTES)
    if (text === undefined) {
      return undefined
    }
    const parsed = parseJsonTextOrError(text)
    if ("error" in parsed) {
      throw new Error(`it is not JSON: ${errorMessage(parsed.error)}`)
    }
    const issue = intakeRecordIssue(parsed.value)
    if (issue !== undefined) {
      throw new Error(issue)
    }
    const record = parsed.value as IntakeRecord
    if (record.source !== target.source || intakeFileName(record.key) !== file) {
      throw new Error(`it names item ${record.key} of ${record.source}, which is not kept here`)
    }
    if (record.tracker !== target.tracker) {
      throw new Error(`item ${record.key} belongs to a different tracker`)
    }
    return record
  } catch (error) {
    throw new Error(`invalid intake record ${path}: ${errorMessage(error)}`, { cause: error })
  }
}

/** The item's record, or undefined only when it has none. */
async function readIntakeRecord(
  root: string,
  target: TrackerTarget,
  key: string,
): Promise<IntakeRecord | undefined> {
  return await readRecordFile(await intakeDirectory(root, target), intakeFileName(key), target)
}

const INTAKE_READ_WIDTH = 32

/** Recheck every name and file signature, including settled items edited in place. */
async function scanIntake(
  root: string,
  target: TrackerTarget,
  repository: string | undefined,
  {
    purpose,
    onFailure,
  }: { purpose: ScanPurpose; onFailure?: (file: string, error: unknown) => void },
) {
  const directory = await intakeDirectory(root, target, repository)
  const entries = await unlessMissing(readdir(directory), [])
  const files = entries
    .filter((entry) => entry.endsWith(INTAKE_RECORD_EXTENSION))
    .toSorted(compareCodeUnits)
  const history = intakeHistory(purpose)
  const records = await mapBounded(files, INTAKE_READ_WIDTH, async (file) => {
    const path = join(directory, file)
    try {
      const info = await unlessMissing(lstat(path, { bigint: true }))
      if (info === undefined) {
        return
      }
      const cached = history.get(path, info)
      if (cached !== undefined) {
        return cached
      }
      const record = await readRecordFile(directory, file, target)
      if (record !== undefined) {
        return history.remember(path, info, record)
      }
    } catch (error) {
      if (onFailure === undefined) {
        throw error
      }
      onFailure(file, error)
    }
  })
  history.publish()
  return records.filter((record) => record !== undefined)
}

/**
 * Every record of the source, in file-name order; a directory that does not exist holds none.
 * @throws {Error} Naming the first record that cannot be read or is invalid.
 */
async function listIntakeRecords(
  root: string,
  target: TrackerTarget,
  repository?: string,
): Promise<IntakeRecord[]> {
  return (await scanIntake(root, target, repository, { purpose: "records" })).map(
    ({ record }) => record,
  )
}

/** Named work always reads just its own record, even when it is settled. */
async function stepQueue(root: string, target: TrackerTarget, only: string | undefined) {
  if (only === undefined) {
    const snapshots = await scanIntake(root, target, undefined, { purpose: "step" })
    return intakeQueue(snapshots.map((snapshot) => snapshot.record))
  }
  const record = await readIntakeRecord(root, target, only)
  if (record === undefined) {
    return intakeQueue([])
  }
  return intakeQueue([record])
}

/** Display only. The save time never becomes a field of a record a step could write. */
async function listDashboardIntake(
  root: string,
  target: TrackerTarget,
  repository?: string,
): Promise<DashboardRecord[]> {
  return (await scanIntake(root, target, repository, { purpose: "display" })).map(
    ({ display }) => display,
  )
}

interface DashboardIntakeRead {
  readonly records: readonly DashboardRecord[]
  readonly error?: string
}

/** Display only. Keep independently validated records and name any failure of the queue scan. */
async function readDashboardIntake(
  root: string,
  target: TrackerTarget,
  repository?: string,
): Promise<DashboardIntakeRead> {
  let first: { file: string; error: unknown } | undefined
  let failed = 0
  try {
    const snapshots = await scanIntake(root, target, repository, {
      purpose: "display",
      onFailure(file, error) {
        failed += 1
        if (first === undefined || compareCodeUnits(file, first.file) < 0) {
          first = { file, error }
        }
      },
    })
    let failure: string | undefined
    if (first !== undefined) {
      failure = refusalReason(errorMessage(first.error))
      if (failed > 1) {
        failure += `; ${countOf(failed - 1, "other intake record")} could not be read`
      }
    }
    return {
      records: snapshots.map(({ display }) => display),
      ...(failure !== undefined && { error: failure }),
    }
  } catch (error) {
    return { records: [], error: refusalReason(errorMessage(error)) }
  }
}

/** The writes of {@link rememberPostedComment} in this process, one queue per record file. */
function recordWrites(): KeyedSerializer {
  return reloadSafeRegistry("intake.recordWrites", () => createKeyedSerializer())
}

/**
 * Keep the id of a comment makina posted on the item `key` or one of its sub-items in the item's
 * record, so no later reading of the item takes it for a person's. Concurrent posts share
 * one queue per record so their reads and saves never overlap in this process. An item
 * without a record changes nothing.
 * @throws {Error} The record's own failure: unreadable, invalid or not saved.
 */
async function rememberPostedComment(
  root: string,
  target: TrackerTarget,
  key: string,
  id: string,
): Promise<void> {
  const path = join(await intakeDirectory(root, target), intakeFileName(key))
  await recordWrites().run(path, async () => {
    const record = await readIntakeRecord(root, target, key)
    if (record !== undefined) {
      await saveIntakeRecord(root, withPostedId(record, id))
    }
  })
}

export type { DashboardIntakeRead }
export {
  intakeDirectory,
  intakeFileName,
  listDashboardIntake,
  listIntakeRecords,
  MAX_INTAKE_RECORD_BYTES,
  readDashboardIntake,
  readIntakeRecord,
  rememberPostedComment,
  saveIntakeRecord,
  stepQueue,
}
