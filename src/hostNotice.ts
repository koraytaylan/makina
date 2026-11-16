/**
 * The notice the core shows a person when no conversation can carry it: the auto-resume scan that
 * runs as a plugin loads, before any session is known. The record is one small file per repository
 * in the state home, written atomically, so a host process other than this one (the OpenCode TUI)
 * can show each new notice once.
 */
import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { excerpt } from "./excerpt.ts"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "./fsPath.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { makinaStateHome, repoKey } from "./stateHome.ts"

/** The largest notice record a reader accepts, in bytes. */
const MAX_NOTICE_BYTES = 8192
/** The longest notice text the record keeps. */
const MAX_NOTICE_CHARACTERS = 1000

/** One notice: when it was published, and its text. */
interface HostNotice {
  readonly at: number
  readonly text: string
}

/** The file that holds a repository's latest notice. */
function noticePath(root: string): string {
  return join(makinaStateHome(), "notices", `${repoKey(root)}.json`)
}

/** Replace the repository's latest notice with `text`, stamped now. */
async function publishHostNotice(root: string, text: string): Promise<void> {
  const path = noticePath(root)
  await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const notice: HostNotice = { at: Date.now(), text: excerpt(text, MAX_NOTICE_CHARACTERS) }
  await writeFileAtomic(path, JSON.stringify(notice), { mode: PRIVATE_FILE_MODE })
}

/**
 * The repository's latest notice, or undefined when none was ever published.
 * @throws {Error} When the record exists but is not a notice: it is never shown as empty.
 */
async function readHostNotice(root: string): Promise<HostNotice | undefined> {
  const text = await readBoundedStateFile(noticePath(root), MAX_NOTICE_BYTES)
  if (text === undefined) {
    return undefined
  }
  const value = parseJsonText(text)
  if (
    typeof value !== "object" ||
    value === null ||
    typeof (value as HostNotice).at !== "number" ||
    typeof (value as HostNotice).text !== "string"
  ) {
    throw new Error(`the host notice record at ${noticePath(root)} is not a notice`)
  }
  return value as HostNotice
}

/** Whether `notice` was published at or after `since` and after the one already shown. */
function isFreshHostNotice(notice: HostNotice, since: number, shown: number): boolean {
  return notice.at >= since && notice.at > shown
}

export type { HostNotice }
export { isFreshHostNotice, publishHostNotice, readHostNotice }
