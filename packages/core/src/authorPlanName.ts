import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PLAN_NUMBER_WIDTH } from "./patterns.ts"

/** Characters before a plan's slug in its canonical `NNNN-slug` name. */
const PLAN_SLUG_OFFSET = PLAN_NUMBER_WIDTH + "-".length

// Characters that may continue a plan-name token; a match bordered by one is a different name.
const PLAN_NAME_BOUNDARY = "[A-Za-z0-9_-]"

/**
 * Replace whole-token occurrences of `from` in `text`, leaving longer names that merely
 * share it as a prefix or suffix (such as a published `0002-auth-core`) untouched.
 */
function replacePlanName(text: string, from: string, to: string): string {
  if (!text.includes(from)) {
    return text
  }
  const escaped = RegExp.escape(from)
  const token = new RegExp(`(?<!${PLAN_NAME_BOUNDARY})${escaped}(?!${PLAN_NAME_BOUNDARY})`, "gu")
  // A replacer function keeps `$` sequences in the new name literal.
  return text.replace(token, () => to)
}

/**
 * Replace whole-token occurrences of the old plan name in the plan's markdown files.
 * Directory entries carry their own (unfollowed) type, so a symbolic link or special
 * file copied in from staging is refused before anything is read or written through it.
 * @throws {Error} Naming the first entry that is neither a regular file nor a directory.
 */
async function rewritePlanName(dir: string, from: string, to: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true })
  const special = entries.find((entry) => !(entry.isFile() || entry.isDirectory()))
  if (special) {
    throw new Error(
      `refused: plan entry ${join(dir, special.name)} is a symbolic link or special file — nothing was committed`,
    )
  }
  await Promise.all(
    entries.map(async (entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        await rewritePlanName(path, from, to)
        return
      }
      if (!entry.name.endsWith(".md")) {
        return
      }
      const text = await readFile(path, "utf8")
      const rewritten = replacePlanName(text, from, to)
      if (rewritten !== text) {
        await writeFile(path, rewritten)
      }
    }),
  )
}

export { PLAN_SLUG_OFFSET, replacePlanName, rewritePlanName }
