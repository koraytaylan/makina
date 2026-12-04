/**
 * Durable diagnostics for plugin events the invoking conversation never sees:
 * resume scans that found nothing to do, abandoned waits, marker write failures
 * and location anchor holds and losses. The host offers plugins no log API, so without this
 * file those events leave no trace at all.
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "./fsPath.ts"
import { journalEvent } from "./journal.ts"
import { makinaStateHome } from "./stateHome.ts"

/** Bytes after which the diagnostics file rotates; one previous generation is kept. */
const DIAGNOSTICS_ROTATE_BYTES = 1_048_576

/** Per-user diagnostics file under the makina state home, outside every repository. */
function diagnosticsPath(): string {
  return join(makinaStateHome(), "diagnostics.log")
}

/** Move an oversized diagnostics file aside so the active file stays bounded. */
function rotateIfLarge(path: string): void {
  let size = 0
  try {
    ;({ size } = statSync(path))
  } catch {
    return // No file yet: nothing to rotate.
  }
  if (size > DIAGNOSTICS_ROTATE_BYTES) {
    renameSync(path, `${path}.1`)
  }
}

/**
 * Append one timestamped line describing a plugin event. Diagnostics are best
 * effort: a failure to record one never reaches the run it describes.
 */
function appendDiagnostic(message: string, now: () => Date = () => new Date()): void {
  journalEvent("diagnostic", { message })
  try {
    const path = diagnosticsPath()
    mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
    rotateIfLarge(path)
    const line = message.replace(/\s+/gu, " ").trim()
    appendFileSync(path, `${now().toISOString()} ${line}\n`, { mode: PRIVATE_FILE_MODE })
  } catch {
    // Diagnostics stay best effort by design.
  }
}

export { appendDiagnostic, DIAGNOSTICS_ROTATE_BYTES, diagnosticsPath }
