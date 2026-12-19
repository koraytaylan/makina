import { createHash } from "node:crypto"
import type { Stats } from "node:fs"
import { READ_DESCRIPTOR, readSizedBytes } from "./fsBoundedRead.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"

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

const READ_CHUNK_BYTES = 65_536

/** Each active read borrows one chunk until hashing finishes. Only the digest escapes the scan. */
async function measureRegularFile(
  handle: number,
  info: Stats,
  signal?: AbortSignal,
  buffers?: Buffer[],
): Promise<RegularFileHash> {
  let scratch = buffers?.pop()
  const needed = Math.min(READ_CHUNK_BYTES, info.size + 1)
  if (buffers && (!scratch || scratch.length < needed)) {
    scratch = Buffer.alloc(needed)
  }
  try {
    // Most tracked files fit in one chunk. Hash those in one shot.
    if (info.size < READ_CHUNK_BYTES) {
      const chunk = await readSizedBytes(handle, info.size, READ_CHUNK_BYTES, scratch)
      signal?.throwIfAborted()
      if (chunk.length <= READ_CHUNK_BYTES) {
        return { info, bytes: chunk.length, digest: Bun.CryptoHasher.hash("sha256", chunk) }
      }
    }
    const hash = createHash("sha256")
    let bytes = 0
    let buffer = scratch
    if (!buffer || buffer.length < READ_CHUNK_BYTES) {
      buffer = Buffer.alloc(READ_CHUNK_BYTES)
    }
    return await repeatSequentially<RegularFileHash>(async () => {
      signal?.throwIfAborted()
      const { bytesRead } = await READ_DESCRIPTOR(handle, buffer, 0, buffer.length, bytes)
      if (bytesRead === 0) {
        signal?.throwIfAborted()
        return { info, bytes, digest: hash.digest() }
      }
      hash.update(buffer.subarray(0, bytesRead))
      bytes += bytesRead
      return REPEAT
    })
  } finally {
    if (scratch) {
      buffers?.push(scratch)
    }
  }
}

export type { FileMeasurements, FileObserver, RegularFileHash }
export { matchingFile, measureRegularFile, READ_CHUNK_BYTES }
