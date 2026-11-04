import { sha256Hex } from "./sha256.ts"
import { isUtf8Continuation } from "./utf8.ts"

/** Transport envelope in UTF-8 bytes, not a claimed token count or a provider context override. */
const MAX_INTEGRATION_PACKET_BYTES = 262_144

/** Caps a receipt summary carried into synthesis material, measured in UTF-8 bytes as a JSON string. */
const RECEIPT_SUMMARY_BYTES = 2048

/**
 * UTF-8 bytes of each packet reserved for the review instructions, scope and
 * receipt rules, and authorization text wrapped around `<review-material>`.
 */
const PACKET_FRAMING_HEADROOM_BYTES = 65_536

/**
 * Per-node material bound in UTF-8 bytes for batch chunks, receipt JSON and
 * synthesis groups, coupled to the envelope so framed packets stay within it.
 */
const MATERIAL_BYTES = MAX_INTEGRATION_PACKET_BYTES - PACKET_FRAMING_HEADROOM_BYTES

/**
 * Where a packet section starts: a file's diff, a gate's output or a heading.
 * Batches end only at these boundaries (or inside one oversized section), so
 * material that did not change keeps its exact batch bytes from one review to the next.
 */
const SECTION_START = /^(?=diff --git |gate '|# )/mu

/**
 * Expected UTF-8 bytes per content-defined batch: a section ends its batch with
 * probability proportional to its size, so batches average this much below the
 * material bound and a change re-batches only up to the next such boundary.
 */
const CONTENT_BATCH_TARGET_BYTES = 131_072

/** Exclusive bound of a boundary draw: a section SHA-256's leading 32-bit word. */
const BOUNDARY_DRAW_RANGE = 4_294_967_296

/** Whether `section` ends its batch: a deterministic, size-weighted draw from its own bytes. */
function endsContentBatch(section: string, bytes: number): boolean {
  const draw = Buffer.from(sha256Hex(section), "hex").readUInt32BE(0)
  return draw / BOUNDARY_DRAW_RANGE < bytes / CONTENT_BATCH_TARGET_BYTES
}

/**
 * Exact, ordered, content-defined partition of a review packet within the
 * material bound. Boundaries depend only on each section's own bytes, so an
 * edit changes the batch holding it (and at most the batches up to the next
 * content boundary) while every other batch stays byte-identical, and its
 * remembered receipt can be re-issued. An oversized section is split exactly.
 */
function partitionIntegrationMaterial(text: string, limit = MATERIAL_BYTES): string[] {
  const batches: string[] = []
  let batch = ""
  let batchBytes = 0
  const flush = () => {
    if (batch) {
      batches.push(batch)
      batch = ""
      batchBytes = 0
    }
  }
  for (const section of text.split(SECTION_START)) {
    const bytes = Buffer.byteLength(section)
    if (bytes > limit) {
      flush()
      batches.push(...splitIntegrationMaterial(section, limit))
    } else {
      if (batchBytes + bytes > limit) {
        flush()
      }
      batch += section
      batchBytes += bytes
      if (endsContentBatch(section, bytes)) {
        flush()
      }
    }
  }
  flush()
  return batches
}

/** Exact, ordered UTF-8 partitioning also handles a single huge diff line, binary patch or Unicode scalar. */
function splitIntegrationMaterial(text: string, limit = MATERIAL_BYTES): string[] {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error("Integration material bound must be a positive integer")
  }
  const bytes = Buffer.from(text)
  const chunks: string[] = []
  let start = 0
  while (start < bytes.length) {
    let end = Math.min(start + limit, bytes.length)
    while (end < bytes.length && isUtf8Continuation(bytes[end])) {
      end -= 1
    }
    if (end === start) {
      throw new Error("Integration material bound cannot hold one UTF-8 scalar")
    }
    chunks.push(bytes.subarray(start, end).toString())
    start = end
  }
  return chunks
}

/** The transport bound is enforced on the complete rendered packet, not merely its diff. */
function assertIntegrationPacket(packet: string): void {
  if (Buffer.byteLength(packet) > MAX_INTEGRATION_PACKET_BYTES) {
    throw new Error(
      `Integration review packet exceeds the ${MAX_INTEGRATION_PACKET_BYTES}-byte transport envelope`,
    )
  }
}

/** Strict receipt instructions are also used for the single verdict-format retry. */
function integrationReceiptInstructions(id: string): string {
  return `Return exactly one JSON verdict with "review_id":${JSON.stringify(id)}, "verdict":"ACCEPT" or "REJECT", "findings":[], and "summary":"...". ACCEPT requires zero findings and a nonempty summary of cross-file interfaces, invariants, risks and checks of at most about ${RECEIPT_SUMMARY_BYTES} UTF-8 bytes (the host shortens a longer one itself, so never spend a step measuring it); identify actual components, not just "looks good". A receipt for any other scope cannot count as acceptance.`
}

/**
 * The complete request one direct review sends for `packet`: the packet itself,
 * or, with `receiptId`, the packet framed by that scope's strict receipt
 * instructions. Undefined when that complete request would exceed the transport
 * envelope, so the caller must partition instead of failing at delivery.
 */
function directReviewPacket(packet: string, receiptId?: string): string | undefined {
  let framed: string
  if (receiptId === undefined) {
    framed = packet
  } else {
    framed = `${packet}\n${integrationReceiptInstructions(receiptId)}`
  }
  if (Buffer.byteLength(framed) <= MAX_INTEGRATION_PACKET_BYTES) {
    return framed
  }
  return undefined
}

export {
  assertIntegrationPacket,
  directReviewPacket,
  integrationReceiptInstructions,
  MATERIAL_BYTES,
  MAX_INTEGRATION_PACKET_BYTES,
  partitionIntegrationMaterial,
  RECEIPT_SUMMARY_BYTES,
  splitIntegrationMaterial,
}
