import { TransientError } from "./transientError.ts"

/**
 * A bound session stayed alive but never delivered a terminal assistant reply
 * after the configured observation retries. The conversation may still be
 * mid-tool-call, so the owning stage retries in a fresh session instead of
 * failing the whole run.
 */
export class SessionNoReplyError extends TransientError {}
