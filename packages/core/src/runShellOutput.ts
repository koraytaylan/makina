/**
 * Bounded capture of a gate's combined stdout and stderr: UTF-8 decoded per stream, with the newest
 * bytes retained and the whole run capped by byte count.
 */
import { StringDecoder } from "node:string_decoder"

const MAX_OUTPUT_BYTES = 67_108_864
/**
 * Output bytes kept in memory: a gate's evidence is its last lines, so older output is dropped
 * as it arrives (chunk-granular) while {@link MAX_OUTPUT_BYTES} still bounds the whole run.
 */
const RETAINED_OUTPUT_BYTES = 4_194_304
/**
 * Combined stdout/stderr text in arrival order. The whole run is bounded by raw byte count
 * ({@link MAX_OUTPUT_BYTES}), and only the newest {@link RETAINED_OUTPUT_BYTES} are kept, with a
 * leading note counting what was dropped. Each stream has its own decoder so a partial scalar on
 * one stream never merges with the other; once the bound is crossed, partial scalars are
 * dropped, not replaced.
 */
class BoundedOutput {
  readonly stdout = new StringDecoder("utf8")
  readonly stderr = new StringDecoder("utf8")
  private readonly parts: Array<{ text: string; bytes: number }> = []
  private retained = 0
  private dropped = 0
  private bytes = 0

  /** Append a chunk from `decoder`'s stream; true when the byte bound is exceeded. */
  add(decoder: StringDecoder, chunk: Buffer): boolean {
    const available = MAX_OUTPUT_BYTES - this.bytes
    if (available > 0) {
      const kept = chunk.subarray(0, available)
      this.keep(decoder.write(kept), kept.length)
    }
    this.bytes += chunk.length
    return this.bytes > MAX_OUTPUT_BYTES
  }

  private keep(text: string, bytes: number): void {
    this.parts.push({ text, bytes })
    this.retained += bytes
    while (this.retained > RETAINED_OUTPUT_BYTES && this.parts.length > 1) {
      const oldest = this.parts.shift()
      if (!oldest) {
        break
      }
      this.retained -= oldest.bytes
      this.dropped += oldest.bytes
    }
  }

  /** The decoded text; complete streams flush, truncated output drops trailing partial scalars. */
  text(): string {
    if (this.bytes <= MAX_OUTPUT_BYTES) {
      this.keep(this.stdout.end(), 0)
      this.keep(this.stderr.end(), 0)
    }
    const text = this.parts.map((part) => part.text).join("")
    if (this.dropped === 0) {
      return text
    }
    return `[${this.dropped} earlier output bytes omitted]\n${text}`
  }
}

export { BoundedOutput, MAX_OUTPUT_BYTES }
