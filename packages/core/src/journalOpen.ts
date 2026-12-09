/** Opens the journal of one plugin instance, in a folder of its own under the repository it loaded for. */
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import process from "node:process"
import { readFactoryConfigText } from "./config.ts"
import { errorMessage } from "./errorMessage.ts"
import { git } from "./git.ts"
import { hostPlatform } from "./hostPlatform.ts"
import { createJournal, registerJournal } from "./journal.ts"
import type { Journal } from "./journalWriter.ts"
import { makinaStateHome, repoKey, repositoryIdentity } from "./stateHome.ts"

/** The directory of the state home that holds every journal. */
const JOURNAL_DIRECTORY = "journal"
/** The folder of the journals that belong to no one repository. */
const SHARED_JOURNALS = "shared"
/** Characters of a random id that keep two journals started in one second apart. */
const JOURNAL_ID_CHARACTERS = 8
/** The punctuation and fraction an ISO time carries, which a folder name leaves out. */
const TIME_PUNCTUATION = /[-:]|\.\d+/gu
/** Deadline of the Git version reading a journal opens with. */
const GIT_VERSION_TIMEOUT_MS = 10_000

function journalRoot(): string {
  return join(makinaStateHome(), JOURNAL_DIRECTORY)
}

/** A journal folder's name: when it was opened, by which process, and an id. */
function journalName(now: Date): string {
  const time = now.toISOString().replace(TIME_PUNCTUATION, "")
  return `${time}-${process.pid}-${randomUUID().slice(0, JOURNAL_ID_CHARACTERS)}`
}

/** What a reading says, or why it could not be made: a journal opens with whatever it can learn. */
async function reading(read: () => Promise<string>): Promise<string> {
  try {
    return await read()
  } catch (error) {
    return `unavailable: ${errorMessage(error)}`
  }
}

/** The facts about the checkout a journal opens with. */
async function checkoutFacts(directory: string): Promise<Record<string, unknown>> {
  const [version, settings] = await Promise.all([
    reading(async () =>
      (await git(directory, ["--version"], { timeoutMs: GIT_VERSION_TIMEOUT_MS })).stdout.trim(),
    ),
    reading(() => readFactoryConfigText(directory)),
  ])
  return { directory, git: version, settings }
}

/**
 * The journal of the instance loaded for `directory`, counted as loaded until it is unregistered. A host that loads
 * for no directory records among the shared journals, and a directory whose repository cannot be learned keeps its
 * journals under its own key.
 */
async function openJournal(directory: string | undefined): Promise<Journal> {
  const name = journalName(new Date())
  const process_ = {
    pid: process.pid,
    platform: hostPlatform(),
    arch: process.arch,
    bun: Bun.version,
    source: import.meta.dir,
  }
  const shared = createJournal(join(journalRoot(), SHARED_JOURNALS, name), process_)
  let journal = shared
  if (directory !== undefined) {
    const key = repoKey(await repositoryIdentity(directory).catch(() => directory))
    journal = createJournal(join(journalRoot(), key, name), {
      ...process_,
      ...(await checkoutFacts(directory)),
    })
  }
  registerJournal(journal, shared)
  return journal
}

export { journalRoot, openJournal }
