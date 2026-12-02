/**
 * Whether the file system the test fixtures are made on folds case, as a macOS volume does by default: there
 * `Tasks` and `tasks` name one directory, so a test whose premise is two names that differ only in case cannot
 * be set up.
 */
import { existsSync, mkdirSync, mkdtempSync, rmdirSync } from "node:fs"
import { basename, join } from "node:path"
import { fixtureScratchRoot } from "../src/execution.ts"

/** The prefix of the probe directory. It is lower case, so the name in upper case is always another name. */
const PROBE_PREFIX = "case-probe-"

/** Makes a directory under the fixture root and asks for it by its name in upper case. */
function foldsCase(): boolean {
  const root = fixtureScratchRoot()
  mkdirSync(root, { recursive: true })
  const probe = mkdtempSync(join(root, PROBE_PREFIX))
  try {
    return existsSync(join(root, basename(probe).toUpperCase()))
  } finally {
    rmdirSync(probe)
  }
}

/** True where the fixture root's file system folds case. */
const FOLDS_CASE = foldsCase()

export { FOLDS_CASE }
