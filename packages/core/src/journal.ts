/**
 * The journal: a full local record of what a plugin instance does, kept in one folder under the state home so that
 * after a failure a person can zip that folder and hand it over. The events are in `events.NNNN.jsonl`, and each
 * role session's own records under `sessions/` ({@link writeEntry} says how they are written). An entry belongs to
 * the instance whose work it comes from. Nothing is sent anywhere.
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { Checkpoint } from "./checkpointTypes.ts"
import { shownCause } from "./errorMessage.ts"
import { readStateFileTail } from "./fsBoundedRead.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "./fsPath.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import {
  cleanText,
  EVENTS_STREAM,
  failureDetail,
  type Journal,
  writeEntry,
} from "./journalWriter.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { sha256Hex } from "./sha256.ts"

/** The registry key of the process-wide journals and the scope that says which one an entry belongs to. */
const JOURNAL_REGISTRY_NAME = "journal"
/** Bytes of a host's own role transcript copied into a journal, read from its end. */
const MAX_JOURNAL_TRANSCRIPT_BYTES = 67_108_864
/** Session records remembered as already written; past it they are forgotten and may be written again. */
const MAX_JOURNAL_SEEN_RECORDS = 100_000
/** The directory of a journal that holds each role session's records. */
const SESSIONS_DIRECTORY = "sessions"
/** A session id that names its own file; any other is named by its hash. */
const SESSION_FILE_NAME = /^\w[\w.-]{0,127}$/u

interface JournalRegistry {
  readonly scope: AsyncLocalStorage<Journal>
  /** The journals of the plugin instances now loaded. */
  readonly open: Set<Journal>
  /** Where an entry goes when several instances are loaded and nothing says which one it belongs to. */
  shared: Journal | undefined
}

function journalRegistry(): JournalRegistry {
  return reloadSafeRegistry<JournalRegistry>(JOURNAL_REGISTRY_NAME, () => ({
    scope: new AsyncLocalStorage<Journal>(),
    open: new Set<Journal>(),
    shared: undefined,
  }))
}

/** A journal over `directory`; nothing is written until its first entry. */
function createJournal(directory: string, facts: Readonly<Record<string, unknown>>): Journal {
  return { directory, facts, streams: new Map(), seen: new Map(), started: false, lost: 0 }
}

/** Counts `journal` as a loaded instance's, with `shared` for the entries no instance can claim. */
function registerJournal(journal: Journal, shared: Journal): void {
  const registry = journalRegistry()
  registry.shared ??= shared
  registry.open.add(journal)
}

/** Ends the claim of an unloaded instance's journal on entries outside any scope. */
function unregisterJournal(journal: Journal): void {
  journalRegistry().open.delete(journal)
}

/** Runs `work` so that everything it starts, however late, is recorded in `journal`. */
function withJournal<T>(journal: Journal, work: () => T): T {
  return journalRegistry().scope.run(journal, work)
}

/**
 * The journal an entry made now belongs to: the one in scope, else the only loaded instance's, else the shared one.
 * With no instance loaded there is none, and nothing is recorded.
 */
function currentJournal(): Journal | undefined {
  const registry = journalRegistry()
  const scoped = registry.scope.getStore()
  if (scoped !== undefined) {
    return scoped
  }
  const [only] = registry.open
  if (registry.open.size <= 1) {
    return only
  }
  return registry.shared
}

/** Records one event of `type`. */
function journalEvent(type: string, fields: Readonly<Record<string, unknown>> = {}): void {
  const journal = currentJournal()
  if (journal !== undefined) {
    writeEntry(journal, EVENTS_STREAM, { type, ...fields })
  }
}

/** Bound the number of changes to replay to reconstruct a diagnostic snapshot. */
const MAX_CHECKPOINT_DELTAS = 64

/** Keep the whole run record, replacing only changed tasks between full snapshots.
 * A lost write, a phase change, a new segment or task removal starts a new baseline.
 * Recovery always reads the separate, complete durable checkpoint.
 */
function journalCheckpoint(checkpoint: Checkpoint): void {
  const journal = currentJournal()
  if (!journal) {
    return
  }
  journal.checkpoints ??= new WeakMap()
  const previous = journal.checkpoints.get(checkpoint)
  const { tasks, ...run } = checkpoint
  const fingerprints = new Map(
    Object.entries(tasks).map(([id, task]) => [id, sha256Hex(JSON.stringify(task))]),
  )
  let deltas = 0
  if (
    previous &&
    previous.phase === run.phase &&
    previous.deltas < MAX_CHECKPOINT_DELTAS &&
    previous.segment === journal.streams.get(EVENTS_STREAM)?.number &&
    [...previous.tasks.keys()].every((id) => fingerprints.has(id))
  ) {
    const changed = Object.entries(tasks).filter(
      ([id]) => fingerprints.get(id) !== previous.tasks.get(id),
    )
    deltas = previous.deltas + 1
    journalEvent("checkpoint.delta", { plan: run.slug, run, tasks: Object.fromEntries(changed) })
  } else {
    journalEvent("checkpoint", { plan: run.slug, checkpoint })
  }
  const segment = journal.streams.get(EVENTS_STREAM)
  if (journal.lost || !segment) {
    journal.checkpoints.delete(checkpoint)
    return
  }
  journal.checkpoints.set(checkpoint, {
    phase: run.phase,
    segment: segment.number,
    deltas,
    tasks: fingerprints,
  })
}

/** Elapsed milliseconds since a monotonic start, separate from the event’s wall clock. */
function journalTiming(
  type: string,
  directory: string,
  started: number,
  counts: Readonly<Record<string, number | string>>,
): void {
  journalEvent(type, { directory, ...counts, ms: Math.round(performance.now() - started) })
}

/** Records a failure in full, which the message a person reads leaves out; `where` names the work that failed. */
function journalFailure(
  where: string,
  error: unknown,
  fields: Readonly<Record<string, unknown>> = {},
): void {
  journalEvent("failure", { where, ...fields, error: failureDetail(error) })
}

function sessionStream(sessionId: string): string {
  if (SESSION_FILE_NAME.test(sessionId)) {
    return join(SESSIONS_DIRECTORY, sessionId)
  }
  return join(SESSIONS_DIRECTORY, sha256Hex(sessionId))
}

/** Records one line of a role process's stream, `sent` to it or `received` from it. */
function journalSessionLine(sessionId: string, direction: "sent" | "received", line: string): void {
  const journal = currentJournal()
  if (journal !== undefined) {
    const record = parseJsonText(line) ?? line
    writeEntry(journal, sessionStream(sessionId), { direction, record })
  }
}

/** What tells one state of a record from another, or nothing for a record that cannot be spelled as JSON. */
function recordDigest(record: unknown): string | undefined {
  try {
    return sha256Hex(JSON.stringify(record))
  } catch {
    // It has no digest to be told apart by; writing it fails in turn and is counted as lost.
  }
}

/** Records a host's record of a role session, once for each state `id` is seen in. */
function journalSessionRecord(sessionId: string, id: string, record: unknown): void {
  const journal = currentJournal()
  if (journal === undefined) {
    return
  }
  const key = `${sessionId}\u0000${id}`
  const digest = recordDigest(record)
  if (digest !== undefined && journal.seen.get(key) === digest) {
    return
  }
  if (journal.seen.size >= MAX_JOURNAL_SEEN_RECORDS) {
    journal.seen.clear()
  }
  if (digest !== undefined) {
    journal.seen.set(key, digest)
  }
  writeEntry(journal, sessionStream(sessionId), { record })
}

/**
 * Copies the transcript a host keeps of a role session at `source` into the journal, replacing an earlier copy, so
 * the journal stays whole when the host's own file does not travel with it. A copy that cannot be made is recorded.
 */
async function journalTranscript(sessionId: string, source: string): Promise<void> {
  const journal = currentJournal()
  if (journal === undefined) {
    return
  }
  try {
    const text = await readStateFileTail(source, MAX_JOURNAL_TRANSCRIPT_BYTES)
    if (text === undefined) {
      writeEntry(journal, EVENTS_STREAM, { type: "transcript.missing", sessionId, source })
      return
    }
    const target = join(journal.directory, `${sessionStream(sessionId)}.transcript.jsonl`)
    await mkdir(dirname(target), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
    await writeFileAtomic(target, cleanText(text), {
      mode: PRIVATE_FILE_MODE,
    })
    writeEntry(journal, EVENTS_STREAM, { type: "transcript", sessionId, source })
  } catch (error) {
    writeEntry(journal, EVENTS_STREAM, {
      type: "transcript.unreadable",
      sessionId,
      source,
      error: failureDetail(error),
    })
  }
}

/** The sentence a failure report adds so a person can hand the record over, or empty when nothing is recorded. */
function journalPointer(): string {
  const journal = currentJournal()
  if (journal === undefined || !journal.started) {
    return ""
  }
  return `\n\nA full record of this is in ${journal.directory}. To have it analyzed, zip that folder and send it; look through it first, since it holds code, prompts and command output.`
}

/**
 * A failure's cause as {@link shownCause} words it, with this process's secrets removed too, for a reply that
 * must say what went wrong; the stack and the causes stay in the journal ({@link journalFailure}).
 */
function reportedFailure(error: unknown): string {
  return cleanText(shownCause(error))
}

export {
  createJournal,
  currentJournal,
  journalCheckpoint,
  journalEvent,
  journalFailure,
  journalPointer,
  journalSessionLine,
  journalSessionRecord,
  journalTiming,
  journalTranscript,
  MAX_CHECKPOINT_DELTAS,
  registerJournal,
  reportedFailure,
  unregisterJournal,
  withJournal,
}
