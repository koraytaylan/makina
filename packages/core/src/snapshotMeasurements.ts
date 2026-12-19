import type { Stats } from "node:fs"

/** Only share a descriptor read with an adjacent scan after checking the path again. */
function matchingFile(
  measured: RegularFileHash | undefined,
  checked: Stats,
): RegularFileHash | undefined {
  if (!measured) {
    return
  }
  const { info, bytes } = measured
  if (
    info.dev === checked.dev &&
    info.ino === checked.ino &&
    info.mode === checked.mode &&
    bytes === checked.size &&
    info.size === checked.size &&
    info.ctimeMs === checked.ctimeMs &&
    info.mtimeMs === checked.mtimeMs
  ) {
    return measured
  }
}

/** Measurements live only across adjacent reads in one checkout, never across a possible write. */
interface FileMeasurements {
  observed?: ReadonlyMap<string, RegularFileHash>
  onFile?: FileObserver
}

type FileObserver = (path: string, measured: RegularFileHash) => void

/** Status, length and SHA-256 digest of one regular file read through a single handle. */
interface RegularFileHash {
  info: Stats
  bytes: number
  digest: Buffer
}

export type { FileMeasurements, FileObserver, RegularFileHash }
export { matchingFile }
