import { SessionTurnError } from "./sessionTurnError.ts"

/**
 * A turn the provider's content filter blocked (`provider.content-filter`, or a reply that
 * ended with that finish). It is never resubmitted in that conversation, but a fresh session
 * is a different request that may pass, so an implementation worker's retry budget answers it
 * instead of an architect takeover.
 */
export class SessionContentFilterError extends SessionTurnError {}
