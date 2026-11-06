import { constants } from "node:fs"
import { type FileHandle, open } from "node:fs/promises"
import { failAfterCleanup } from "./dispose.ts"
import { asRefusal } from "./errorMessage.ts"
import { unlessMissing } from "./fsPath.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"

/**
 * Open flags for reading an untrusted host file: a symbolic link is refused and a FIFO cannot block.
 */
const BOUNDED_READ_FLAGS = constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK

/**
 * Reads from the start of `handle` until the buffer is full or the file ends. A single read may return
 * fewer bytes than asked for without being the end, so one short read never truncates the file.
 */
function readToLimit(handle: Pick<FileHandle, "read">, buffer: Buffer): Promise<number> {
  let filled = 0
  return repeatSequentially(async () => {
    if (filled >= buffer.length) {
      return filled
    }
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled)
    if (bytesRead === 0) {
      return filled
    }
    filled += bytesRead
    return REPEAT
  })
}

/**
 * Reads a host state file of at most `maxBytes` bytes: undefined when the file is missing (ENOENT, per
 * {@link unlessMissing}), and a refusal when the path is not a regular file or holds more than the
 * bound. Any other open or read failure propagates, and a symbolic link is never followed.
 */
async function readBoundedStateBytes(path: string, maxBytes: number): Promise<Buffer | undefined> {
  const handle = await unlessMissing(open(path, BOUNDED_READ_FLAGS))
  if (handle === undefined) {
    return undefined
  }
  let bytes: Buffer
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error(asRefusal(`${path} is not a regular file`))
    }
    const buffer = Buffer.alloc(maxBytes + 1)
    const bytesRead = await readToLimit(handle, buffer)
    if (bytesRead > maxBytes) {
      throw new Error(asRefusal(`${path} exceeds ${maxBytes} bytes`))
    }
    bytes = buffer.subarray(0, bytesRead)
  } catch (error) {
    return failAfterCleanup(error, [() => handle.close()], `reading ${path}`)
  }
  await handle.close()
  return bytes
}

/**
 * {@link readBoundedStateBytes} decoded as UTF-8 text, with the same missing, refusal and bound behavior.
 */
async function readBoundedStateFile(path: string, maxBytes: number): Promise<string | undefined> {
  const bytes = await readBoundedStateBytes(path, maxBytes)
  return bytes?.toString("utf8")
}

/**
 * The last `maxBytes` bytes of a host state file as UTF-8 text, for a record too long to read whole: undefined when
 * the file is missing, a refusal when the path is not a regular file, and never a link followed. The text may begin
 * inside a line, and inside a character.
 */
async function readStateFileTail(path: string, maxBytes: number): Promise<string | undefined> {
  const handle = await unlessMissing(open(path, BOUNDED_READ_FLAGS))
  if (handle === undefined) {
    return undefined
  }
  let text: string
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) {
      throw new Error(asRefusal(`${path} is not a regular file`))
    }
    const start = Math.max(stat.size - maxBytes, 0)
    const buffer = Buffer.alloc(Math.min(stat.size, maxBytes))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start)
    text = buffer.subarray(0, bytesRead).toString("utf8")
  } catch (error) {
    return failAfterCleanup(error, [() => handle.close()], `reading ${path}`)
  }
  await handle.close()
  return text
}

export {
  BOUNDED_READ_FLAGS,
  readBoundedStateBytes,
  readBoundedStateFile,
  readStateFileTail,
  readToLimit,
}
