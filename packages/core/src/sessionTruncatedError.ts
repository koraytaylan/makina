import { SessionTurnError } from "./sessionTurnError.ts"

/**
 * A reply the provider cut at its output token limit (finish `length`). It is a failed turn like
 * any other, but no wait ends it: the same request reaches the same limit, so unlike an outage it
 * is never waited out by an automatic repair.
 */
export class SessionTruncatedError extends SessionTurnError {}
