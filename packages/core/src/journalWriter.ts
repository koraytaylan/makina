/**
 * Writes a journal's entries: one JSON line each, secrets removed ({@link withoutSecrets}), appended
 * synchronously, so what happened just before a crash is on disk. Writing is best effort: an entry that cannot
 * be written never reaches the work it describes, and the next one written says how many were lost.
 */
import { appendFileSync, mkdirSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Checkpoint } from "./checkpointTypes.ts"
import { excerpt } from "./excerpt.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "./fsPath.ts"
import { hostEnvironment } from "./hostEnvironment.ts"
import { secretValues, withoutSecrets } from "./journalRedaction.ts"
import { registeredServiceSecrets } from "./serviceSecrets.ts"

/** Longest text one value of an entry keeps; a longer one keeps its head and tail. */
const MAX_JOURNAL_TEXT_CHARACTERS = 1_048_576
/** Bytes of one file of a stream, after which the next file starts. */
const MAX_JOURNAL_SEGMENT_BYTES = 33_554_432
/** Files a stream keeps: the first, which holds how the work began, and the newest of the rest. */
const MAX_JOURNAL_SEGMENTS = 8
/** Causes followed below a failure. */
const MAX_FAILURE_CAUSES = 8
/** Digits of a stream file's number, so the files list in order. */
const SEGMENT_NUMBER_DIGITS = 4
/** The stream of everything that is not a role session's own record. */
const EVENTS_STREAM = "events"

/** The file of a stream being written, and its size. */
interface Segment {
  number: number
  bytes: number
}

/** Task fingerprints belong only to the live checkpoint that produced this journal stream. */
interface CheckpointSnapshot {
  phase: Checkpoint["phase"]
  segment: number
  deltas: number
  tasks: Map<string, string>
}

interface Journal {
  checkpoints?: WeakMap<Checkpoint, CheckpointSnapshot>
  readonly directory: string
  /** What the journal's first entry states about the process and the checkout. */
  readonly facts: Readonly<Record<string, unknown>>
  readonly streams: Map<string, Segment>
  /** The digest of each session record written, by session and record id. */
  readonly seen: Map<string, string>
  started: boolean
  /** Entries that could not be written and that no written entry has reported yet. */
  lost: number
}

/** A thrown value in full: its message, stack, code and causes. */
function failureDetail(error: unknown, depth = 0): Record<string, unknown> {
  if (!(error instanceof Error)) {
    return { thrown: error }
  }
  const { name, message, stack, cause } = error
  const { code } = error as NodeJS.ErrnoException
  const deeper = depth < MAX_FAILURE_CAUSES
  return {
    name,
    message,
    stack,
    code,
    ...(deeper && cause !== undefined && { cause: failureDetail(cause, depth + 1) }),
    ...(deeper &&
      error instanceof AggregateError && {
        errors: error.errors.map((inner: unknown) => failureDetail(inner, depth + 1)),
      }),
  }
}

/** `text` without the secrets of this process. */
function cleanText(text: string, secrets = currentSecrets()): string {
  return withoutSecrets(text, secrets)
}

function currentSecrets(): string[] {
  return secretValues(hostEnvironment(), registeredServiceSecrets())
}

/** `value` as one line of JSON, every string in it without secrets and bounded. */
function serialized(value: unknown): string {
  const secrets = currentSecrets()
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "string") {
      return excerpt(cleanText(item, secrets), MAX_JOURNAL_TEXT_CHARACTERS)
    }
    if (item instanceof Error) {
      return failureDetail(item)
    }
    if (typeof item === "bigint") {
      return item.toString()
    }
    if (item instanceof Map || item instanceof Set) {
      return [...item]
    }
    return item
  })
}

function segmentPath(journal: Journal, stream: string, number: number): string {
  const digits = String(number).padStart(SEGMENT_NUMBER_DIGITS, "0")
  return join(journal.directory, `${stream}.${digits}.jsonl`)
}

/** The file the next `bytes` of `stream` go to, dropping the oldest file after the first once the stream is full. */
function segmentFor(journal: Journal, stream: string, bytes: number): Segment {
  const segment = journal.streams.get(stream) ?? { number: 1, bytes: 0 }
  journal.streams.set(stream, segment)
  if (segment.bytes > 0 && segment.bytes + bytes > MAX_JOURNAL_SEGMENT_BYTES) {
    segment.number += 1
    segment.bytes = 0
    const dropped = segment.number - MAX_JOURNAL_SEGMENTS + 1
    if (dropped > 1) {
      rmSync(segmentPath(journal, stream, dropped), { force: true })
    }
  }
  return segment
}

function appendEntry(journal: Journal, stream: string, entry: Record<string, unknown>): void {
  const { lost } = journal
  const stamped = { at: new Date().toISOString(), ...entry, ...(lost > 0 && { lostBefore: lost }) }
  const line = `${serialized(stamped)}\n`
  const bytes = Buffer.byteLength(line)
  const segment = segmentFor(journal, stream, bytes)
  const path = segmentPath(journal, stream, segment.number)
  mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  appendFileSync(path, line, { mode: PRIVATE_FILE_MODE })
  segment.bytes += bytes
  journal.lost -= lost
}

/** Writes one entry, behind the journal's opening one; a failed write is counted and goes no further. */
function writeEntry(journal: Journal, stream: string, entry: Record<string, unknown>): void {
  try {
    if (!journal.started) {
      appendEntry(journal, EVENTS_STREAM, { type: "journal", ...journal.facts })
      journal.started = true
    }
    appendEntry(journal, stream, entry)
  } catch {
    journal.lost += 1
  }
}

export type { Journal }
export {
  cleanText,
  EVENTS_STREAM,
  failureDetail,
  MAX_JOURNAL_SEGMENT_BYTES,
  MAX_JOURNAL_SEGMENTS,
  MAX_JOURNAL_TEXT_CHARACTERS,
  writeEntry,
}
