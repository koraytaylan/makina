import { createHash } from "node:crypto"

/**
 * One-shot SHA-256 of `data` as lowercase hex. Strings are hashed as their UTF-8
 * bytes, exactly as `Hash.update` encodes them; incremental hashers that frame
 * many streams keep their own `Hash` instead.
 */
export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex")
}
