/** The watch's saved position after a bounded listing found no work to take. */
import { mkdir, unlink } from "node:fs/promises"
import { join } from "node:path"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  unlessMissing,
  writeFileAtomic,
} from "./fsPath.ts"
import { MAX_SERVICE_PAGES } from "./httpClient.ts"
import { intakeDirectory } from "./intakeRecord.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { hasExactKeys, isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import { DIGEST_PATTERN } from "./sha256.ts"
import { isPageToken, type WorkItemScan, type WorkSource } from "./workSource.ts"

const INTAKE_CURSOR = "listing.cursor"
/** Includes room for a JSON escape for every code unit of a page token. */
const MAX_CURSOR_BYTES = 32_768

function validCursor(
  value: unknown,
  kind: WorkSource["scanCursor"],
): value is string | number | undefined {
  switch (kind) {
    case "token":
      return isPageToken(value)
    case "offset":
      return isPositiveSafeInteger(value)
    default:
      return value === undefined
  }
}

function restoredScan(saved: string, path: string, source: WorkSource): WorkItemScan {
  const value = parseJsonText(saved)
  const keys = ["key", "page"]
  if (source.scanCursor !== undefined) {
    keys.push("cursor")
  }
  if (
    !(isPlainRecord(value) && hasExactKeys(value, keys)) ||
    typeof value.key !== "string" ||
    !DIGEST_PATTERN.test(value.key) ||
    !isPositiveSafeInteger(value.page) ||
    !Number.isSafeInteger(value.page + MAX_SERVICE_PAGES) ||
    !validCursor(value.cursor, source.scanCursor)
  ) {
    throw new Error(
      `invalid intake cursor ${path}: expected a selection digest and a valid ${source.name} page position`,
    )
  }
  if (value.key !== source.scanKey) {
    return { firstPage: 1 }
  }
  return { firstPage: value.page, ...(value.cursor !== undefined && { cursor: value.cursor }) }
}

/** Keep a single position per tracker, separate from the item records. Changing filters starts over. */
async function intakeScan(root: string, source: WorkSource, only?: string) {
  const { target, scanKey: key } = source
  if (only !== undefined || key === undefined) {
    return
  }
  const directory = await intakeDirectory(root, target)
  const path = join(directory, INTAKE_CURSOR)
  const saved = await readBoundedStateFile(path, MAX_CURSOR_BYTES)
  let scan: WorkItemScan = { firstPage: 1 }
  if (saved !== undefined) {
    scan = restoredScan(saved, path, source)
  }
  return {
    scan,
    save: async () => {
      const page = scan.nextPage
      if (page !== undefined) {
        await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
        await writeFileAtomic(path, JSON.stringify({ key, page, cursor: scan.cursor }), {
          mode: PRIVATE_FILE_MODE,
        })
      } else if (saved !== undefined) {
        await unlessMissing(unlink(path))
      }
    },
  }
}

export { INTAKE_CURSOR, intakeScan }
