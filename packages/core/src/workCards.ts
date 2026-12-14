/**
 * The cards of work that happens outside a run, one bounded JSON file each under the state home, in a
 * directory of its own for the repository (never inside the intake records' directory, whose listing
 * would read them). The process doing the work writes; a view, which may be another process, reads
 * through {@link readWorkCards} and may ask to be told when a card changes ({@link onWorkChange}).
 * A card is an observation: nothing here is ever the authority on what work was done.
 */
import { mkdir, readdir, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import process from "node:process"
import { pidIsLive } from "./checkpointLock.ts"
import { compareCodeUnits } from "./compare.ts"
import { errorMessage } from "./errorMessage.ts"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  unlessMissing,
  writeFileAtomic,
} from "./fsPath.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { intakeFileName } from "./intakeRecord.ts"
import { journalFailure } from "./journal.ts"
import { parseJsonTextOrError } from "./jsonSpans.ts"
import { createKeyedSerializer, type KeyedSerializer } from "./sequential.ts"
import { makinaStateHome, repoKey, repositoryIdentity } from "./stateHome.ts"
import { type WorkCard, type WorkCardWriter, workCardIssue } from "./workCardShape.ts"

/** The state directory under the state home that holds every repository's work cards. */
const WORK_CARD_DIRECTORY = "workcards"
/** The extension of a card file. */
const WORK_CARD_EXTENSION = ".json"
/** Bytes of a card a reader accepts; a larger file is not one this module wrote. */
const MAX_WORK_CARD_BYTES = 65_536
/** Most card files one read looks at; the rest are named in an issue and never read. */
const MAX_WORK_CARD_FILES = 64

/** A card as a view reads it: `stale` when the process that wrote it no longer runs. */
type StoredWorkCard = WorkCard & { stale: boolean }

/** A card file that could not be shown, and why; never thrown. */
interface WorkCardIssue {
  readonly file: string
  readonly cause: string
}

/** Every valid card of a repository, oldest first, and what could not be read. */
interface WorkCardsRead {
  readonly cards: StoredWorkCard[]
  readonly issues: WorkCardIssue[]
}

/** Told the checkout root a card was written or removed under. */
type WorkChangeListener = (root: string) => void

/** The writes of one card in this process, one queue per card id, so a card's writes keep the order they were asked in. */
function cardWrites(): KeyedSerializer {
  return reloadSafeRegistry("workCards.writes", () => createKeyedSerializer())
}

function changeListeners(): Set<WorkChangeListener> {
  return reloadSafeRegistry("workCards.listeners", () => new Set<WorkChangeListener>())
}

/** This process as a card's writer: its id, and when this module was first loaded in it. */
function workCardWriter(): WorkCardWriter {
  return reloadSafeRegistry("workCards.writer", () => ({ pid: process.pid, startedAt: Date.now() }))
}

/** The directory of the cards of the repository `root` belongs to. */
async function workCardDirectory(root: string, repository?: string): Promise<string> {
  const resolved = repository ?? (await repositoryIdentity(root))
  return join(makinaStateHome(), WORK_CARD_DIRECTORY, repoKey(resolved))
}

async function workCardPath(root: string, id: string): Promise<string> {
  return join(await workCardDirectory(root), intakeFileName(id))
}

/**
 * Ask to be told, with the checkout root, after every card written or removed in this process. A
 * listener that throws is journaled and swallowed. Answers the function that stops the telling.
 */
function onWorkChange(listener: WorkChangeListener): () => void {
  changeListeners().add(listener)
  return () => {
    changeListeners().delete(listener)
  }
}

function tellChange(root: string): void {
  for (const listener of [...changeListeners()]) {
    try {
      listener(root)
    } catch (error) {
      journalFailure("work card listener", error)
    }
  }
}

/**
 * Save `card` atomically and privately, replacing the card with its id, then tell the listeners.
 * @throws {Error} For a card that is not sound or too large, or the write's own failure.
 */
async function saveWorkCard(root: string, card: WorkCard): Promise<void> {
  const issue = workCardIssue(card)
  if (issue !== undefined) {
    throw new Error(`refused to save the work card ${card.id}: ${issue}`)
  }
  const text = JSON.stringify(card)
  if (Buffer.byteLength(text) > MAX_WORK_CARD_BYTES) {
    throw new Error(
      `refused to save the work card ${card.id}: it exceeds ${MAX_WORK_CARD_BYTES} bytes`,
    )
  }
  await cardWrites().run(card.id, async () => {
    const path = await workCardPath(root, card.id)
    await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
    await writeFileAtomic(path, text, { mode: PRIVATE_FILE_MODE })
  })
  tellChange(root)
}

/**
 * Remove the card with `id`, then tell the listeners; a card already gone is no failure, and the
 * removal waits for the card's earlier writes.
 * @throws {Error} The removal's own failure.
 */
async function removeWorkCard(root: string, id: string): Promise<void> {
  await cardWrites().run(id, async () => {
    await rm(await workCardPath(root, id), { force: true })
  })
  tellChange(root)
}

/** Whether the writer of a card still runs, judged as a lock's owner is: by its process id alone. */
function writerRuns(writer: WorkCardWriter): boolean {
  return pidIsLive(writer.pid)
}

/**
 * The card in `file` of `directory`, or the reason it cannot be shown.
 * @throws {Error} When the file is unreadable, not JSON, oversized or not a sound card, or is not
 * the file its card's id names.
 */
async function readCardFile(directory: string, file: string): Promise<StoredWorkCard | undefined> {
  const text = await readBoundedStateFile(join(directory, file), MAX_WORK_CARD_BYTES)
  if (text === undefined) {
    return undefined
  }
  const parsed = parseJsonTextOrError(text)
  if ("error" in parsed) {
    throw new Error(`it is not JSON: ${errorMessage(parsed.error)}`)
  }
  const issue = workCardIssue(parsed.value)
  if (issue !== undefined) {
    throw new Error(issue)
  }
  const card = parsed.value as WorkCard
  if (intakeFileName(card.id) !== file) {
    throw new Error(`it holds the card ${card.id}, which is not kept here`)
  }
  return { ...card, stale: !writerRuns(card.writer) }
}

/** One file's card, or the issue that kept it from being shown. */
async function cardOrIssue(
  directory: string,
  file: string,
): Promise<StoredWorkCard | WorkCardIssue | undefined> {
  try {
    return await readCardFile(directory, file)
  } catch (error) {
    return { file, cause: errorMessage(error) }
  }
}

function isIssue(value: StoredWorkCard | WorkCardIssue): value is WorkCardIssue {
  return "cause" in value
}

function isStored(value: StoredWorkCard | WorkCardIssue): value is StoredWorkCard {
  return !isIssue(value)
}

/**
 * Every card of the repository `root` belongs to, oldest first. A malformed, oversized or misplaced
 * file is skipped and named in `issues`, and so is every file past the most one read looks at; a card
 * whose writer no longer runs is kept and marked `stale`. A directory that does not exist holds none.
 * A writer that cannot be probed keeps its card out and names it in `issues`; only a directory that
 * cannot be listed is rethrown by its own failure.
 */
async function readWorkCards(root: string, repository?: string): Promise<WorkCardsRead> {
  const directory = await workCardDirectory(root, repository)
  const entries = await unlessMissing(readdir(directory), [])
  const files = entries
    .filter((entry) => entry.endsWith(WORK_CARD_EXTENSION))
    .toSorted(compareCodeUnits)
  const read = (
    await Promise.all(
      files.slice(0, MAX_WORK_CARD_FILES).map((file) => cardOrIssue(directory, file)),
    )
  ).filter((found) => found !== undefined)
  const issues = read.filter(isIssue)
  for (const file of files.slice(MAX_WORK_CARD_FILES)) {
    issues.push({ file, cause: `more than ${MAX_WORK_CARD_FILES} cards are kept; it was not read` })
  }
  const cards = read
    .filter(isStored)
    .toSorted(
      (left, right) => left.startedAt - right.startedAt || compareCodeUnits(left.id, right.id),
    )
  return { cards, issues }
}

export type { StoredWorkCard, WorkCardIssue, WorkCardsRead, WorkChangeListener }
export {
  MAX_WORK_CARD_BYTES,
  MAX_WORK_CARD_FILES,
  onWorkChange,
  readWorkCards,
  removeWorkCard,
  saveWorkCard,
  workCardDirectory,
  workCardWriter,
}
