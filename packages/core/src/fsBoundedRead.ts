import { constants, read, readSync, type Stats } from "node:fs"
import { type FileHandle, open } from "node:fs/promises"
import { promisify } from "node:util"
import { failAfterCleanup } from "./dispose.ts"
import { asRefusal } from "./errorMessage.ts"
import { unlessMissing } from "./fsPath.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"

/**
 * Open flags for reading an untrusted host file: a symbolic link is refused and a FIFO cannot block.
 */
const BOUNDED_READ_FLAGS = constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK

/** The `code` of a bounded read's refusal of a directory: the errno a read of one fails with. */
const DIRECTORY_CODE = "EISDIR"

/** The `code` of a bounded read's refusal of any other path that is not a regular file, such as a FIFO or a device. */
const NOT_REGULAR_FILE_CODE = "EFTYPE"

/** The `code` of a bounded read's refusal of a file that holds more than its bound. */
const OVER_BOUND_CODE = "EFBIG"

/** A bounded read's refusal, carrying `code` for a caller that reports a failed read by its code. */
function codedRefusal(reason: string, code: string): Error {
  return Object.assign(new Error(asRefusal(reason)), { code })
}

/** The refusal of a path whose opened `stat` is not a regular file's. */
function notRegularFile(path: string, stat: Stats): Error {
  let code = NOT_REGULAR_FILE_CODE
  if (stat.isDirectory()) {
    code = DIRECTORY_CODE
  }
  return codedRefusal(`${path} is not a regular file`, code)
}

type ReadHandle = Pick<FileHandle, "read"> | number

/** A small snapshot read can finish alongside fstat without another trip through the I/O queue. */
const INLINE_DESCRIPTOR_BYTES = 4096
const READ_DESCRIPTOR: (
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
) => Promise<{ bytesRead: number }> = promisify(read)

function readAt(handle: ReadHandle, buffer: Buffer, offset: number) {
  if (typeof handle === "number") {
    return READ_DESCRIPTOR(handle, buffer, offset, buffer.length - offset, offset)
  }
  return handle.read(buffer, offset, buffer.length - offset, offset)
}

/**
 * Reads from the start of `handle` until the buffer is full or the file ends. A single read may return
 * fewer bytes than asked for without being the end, so one short read never truncates the file.
 */
function readToLimit(handle: ReadHandle, buffer: Buffer, start = 0): Promise<number> {
  let filled = start
  return repeatSequentially(async () => {
    if (filled >= buffer.length) {
      return filled
    }
    const { bytesRead } = await readAt(handle, buffer, filled)
    if (bytesRead === 0) {
      return filled
    }
    filled += bytesRead
    return REPEAT
  })
}

function sizedBuffer(length: number, scratch?: Buffer): Buffer {
  if (scratch?.length === length) {
    return scratch
  }
  if (scratch && scratch.length > length) {
    return scratch.subarray(0, length)
  }
  return Buffer.alloc(length)
}

/**
 * Read at most one byte past the bound, even when the reported size is stale.
 * When a scratch buffer is supplied, the returned bytes can alias that buffer.
 */
async function readSizedBytes(
  handle: ReadHandle,
  size: number,
  maxBytes: number,
  scratch?: Buffer,
): Promise<Buffer> {
  const length = Math.min(size, maxBytes) + 1
  let buffer = sizedBuffer(length, scratch)
  // Most files need just their reported size and an EOF probe. Reserve
  // sequential retries for short reads and files that grew after stat.
  let bytesRead: number
  if (typeof handle === "number" && length <= INLINE_DESCRIPTOR_BYTES) {
    bytesRead = readSync(handle, buffer, 0, length, 0)
  } else {
    ;({ bytesRead } = await readAt(handle, buffer, 0))
  }
  if (bytesRead === buffer.length - 1 && bytesRead > 0) {
    if (typeof handle === "number") {
      // Probe just that position in case the read ended short of EOF.
      bytesRead += readSync(handle, buffer, bytesRead, 1, bytesRead)
    } else {
      bytesRead += (await readAt(handle, buffer, bytesRead)).bytesRead
    }
  } else if (bytesRead > 0 && bytesRead < buffer.length) {
    bytesRead = await readToLimit(handle, buffer, bytesRead)
  }
  // A file can grow after stat, and virtual files can report a size of zero.
  if (bytesRead === buffer.length && bytesRead <= maxBytes) {
    const grown = Buffer.alloc(maxBytes + 1)
    buffer.copy(grown)
    buffer = grown
    bytesRead = await readToLimit(handle, buffer, bytesRead)
  }
  return buffer.subarray(0, bytesRead)
}

/**
 * Reads a host state file of at most `maxBytes` bytes: undefined when the file is missing (ENOENT, per
 * {@link unlessMissing}), and a refusal when the path is not a regular file or holds more than the
 * bound. Any other open or read failure propagates, and a symbolic link is never followed. Each refusal
 * carries a `code`: {@link DIRECTORY_CODE}, {@link NOT_REGULAR_FILE_CODE} or {@link OVER_BOUND_CODE}.
 */
async function readBoundedStateBytes(path: string, maxBytes: number): Promise<Buffer | undefined> {
  const handle = await unlessMissing(open(path, BOUNDED_READ_FLAGS))
  if (handle === undefined) {
    return undefined
  }
  let bytes: Buffer
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) {
      throw notRegularFile(path, stat)
    }
    bytes = await readSizedBytes(handle, stat.size, maxBytes)
    if (bytes.length > maxBytes) {
      throw codedRefusal(`${path} exceeds ${maxBytes} bytes`, OVER_BOUND_CODE)
    }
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
      throw notRegularFile(path, stat)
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
  DIRECTORY_CODE,
  NOT_REGULAR_FILE_CODE,
  OVER_BOUND_CODE,
  READ_DESCRIPTOR,
  readBoundedStateBytes,
  readBoundedStateFile,
  readSizedBytes,
  readStateFileTail,
  readToLimit,
}
