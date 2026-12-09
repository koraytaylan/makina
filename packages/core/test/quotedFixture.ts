import { sha256Hex } from "../src/sha256.ts"

/** A digest of `label`, made at run time, for the marker lines of a quotation a test builds. */
export function quotedDigest(label: string): string {
  return sha256Hex(label)
}
