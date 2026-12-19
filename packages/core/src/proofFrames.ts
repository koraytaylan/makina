/** Reusable frames for a verification input closure, in path order. */
import { type hashedInputs, MAX_OBSERVED_INPUTS } from "./proofInputs.ts"
import { SNAPSHOT_FRAME_WINDOW } from "./snapshotEntries.ts"

type EncodedInputs = ReturnType<typeof encodedInputs>

function precedes(left: EncodedInputs, right: EncodedInputs): boolean {
  return left.last === undefined || right.first === undefined || left.last < right.first
}

function disjoint(left: EncodedInputs, right: EncodedInputs): boolean {
  return precedes(left, right) || precedes(right, left)
}

/** Append frames in [start, end) as views into the original buffers, even across chunk boundaries. */
function appendRange(out: Uint8Array[], source: EncodedInputs, start: number, end: number) {
  let at = start
  while (at < end) {
    const index = Math.floor(at / SNAPSHOT_FRAME_WINDOW)
    const boundary = (index + 1) * SNAPSHOT_FRAME_WINDOW
    const stop = Math.min(boundary, end)
    let limit: number | undefined
    if (stop < boundary) {
      limit = source.offsets[stop]
    }
    out.push(source.chunks[index].subarray(source.offsets[at], limit))
    at = stop
  }
}

/** Splice the smaller sorted closure into the larger, skipping paths both contain. */
function mergedChunks([common, extra]: EncodedInputs[]): Uint8Array[] {
  if (!extra) {
    return common.chunks
  }
  if (precedes(common, extra)) {
    return [...common.chunks, ...extra.chunks]
  }
  if (precedes(extra, common)) {
    return [...extra.chunks, ...common.chunks]
  }
  let base = common
  let insert = extra
  if (common.paths.length < extra.paths.length) {
    base = extra
    insert = common
  }
  const chunks: Uint8Array[] = []
  let start = 0
  for (const [index, path] of insert.paths.entries()) {
    let low = start
    let high = base.paths.length
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      if (base.paths[mid] < path) {
        low = mid + 1
      } else {
        high = mid
      }
    }
    appendRange(chunks, base, start, low)
    if (base.paths[low] !== path) {
      appendRange(chunks, insert, index, index + 1)
    }
    start = low
  }
  appendRange(chunks, base, start, base.paths.length)
  return chunks
}

/** Serialize a closure once, preserving the exact bytes of previously saved proof keys. */
function encodedInputs(entries: Awaited<ReturnType<typeof hashedInputs>>) {
  const chunks: Uint8Array[] = []
  const paths: string[] = []
  const offsets = new Uint32Array(Math.min(entries.length, MAX_OBSERVED_INPUTS))
  for (let start = 0; start < entries.length; start += SNAPSHOT_FRAME_WINDOW) {
    const sink = new Bun.ArrayBufferSink()
    let offset = 0
    for (const entry of entries.slice(start, start + SNAPSHOT_FRAME_WINDOW)) {
      if (paths.length < MAX_OBSERVED_INPUTS) {
        offsets[paths.length] = offset
        paths.push(entry.path)
      }
      offset += sink.write(JSON.stringify([entry.path, entry.mode]))
      if (entry.digest !== undefined) {
        offset += sink.write(entry.digest)
      }
    }
    chunks.push(new Uint8Array(sink.end()))
  }
  return {
    paths,
    chunks,
    offsets,
    indexed: paths.length === entries.length,
    first: entries[0]?.path,
    last: entries.at(-1)?.path,
  }
}

export type { EncodedInputs }
export { disjoint, encodedInputs, mergedChunks }
