/** A live mode's attempts for the dashboard in any process. Only the scheduler owns the set. */
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { type BackgroundControl, type ControlKind, controlDir } from "./backgroundControl.ts"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import { PRIVATE_FILE_MODE, writeFileAtomic } from "./fsPath.ts"
import { journalFailure } from "./journal.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { planDirectoryPattern } from "./patterns.ts"

/** Room for a feedback digest and a full directory name for every four-digit plan number. */
const MAX_MODE_RECORD_BYTES = 4_194_304

interface ModeControl extends BackgroundControl {
  /** Called between passes. A failed observation never changes which plans the mode runs. */
  publishAttempts: (attempted: ReadonlySet<string>) => Promise<void>
}

function attemptsPath(kind: ControlKind, repository: string, token: string): string {
  return join(controlDir(kind, repository), `${token}.attempts.json`)
}

function clearAttempts(kind: ControlKind, repository: string, token: string): Promise<void> {
  return rm(attemptsPath(kind, repository, token), { force: true })
}

/** Both modes only add attempts during a registration, so an unchanged count needs no write. */
function observeAttempts(
  control: BackgroundControl,
  kind: ControlKind,
  repository: string,
  token: string,
): ModeControl {
  let count = 0
  return {
    ...control,
    publishAttempts: async (attempted) => {
      if (count === attempted.size) {
        return
      }
      const path = attemptsPath(kind, repository, token)
      try {
        const text = `${JSON.stringify([...attempted])}\n`
        if (Buffer.byteLength(text) > MAX_MODE_RECORD_BYTES) {
          throw new Error(`the attempted plans at ${path} exceed their size limit`)
        }
        await writeFileAtomic(path, text, { mode: PRIVATE_FILE_MODE })
        count = attempted.size
      } catch (error) {
        journalFailure(`${kind.directory} attempted plans`, error)
      }
    },
  }
}

async function readAttempts(
  kind: ControlKind,
  repository: string,
  token: string,
): Promise<ReadonlySet<string> | undefined> {
  const path = attemptsPath(kind, repository, token)
  const text = await readBoundedStateFile(path, MAX_MODE_RECORD_BYTES)
  if (text === undefined) {
    return undefined
  }
  const plans = parseJsonText(text)
  if (
    !(
      Array.isArray(plans) &&
      plans.every((slug) => typeof slug === "string" && planDirectoryPattern.test(slug))
    )
  ) {
    throw new Error(`expected a list of plan slugs in ${path}`)
  }
  return new Set<string>(plans)
}

export type { ModeControl }
export { attemptsPath, clearAttempts, MAX_MODE_RECORD_BYTES, observeAttempts, readAttempts }
