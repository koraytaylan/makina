import { createHash } from "node:crypto"

/** A SHA-256 digest in lowercase hex. */
export const DIGEST_PATTERN = /^[0-9a-f]{64}$/u

/**
 * One-shot SHA-256 of `data` as lowercase hex. Strings are hashed as their UTF-8
 * bytes, exactly as `Hash.update` encodes them; incremental hashers that frame
 * many streams keep their own `Hash` instead.
 */
export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex")
}
