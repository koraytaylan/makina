import { SessionTurnError } from "./sessionTurnError.ts"

/**
 * A turn the provider connection failed before the model answered (DNS,
 * connect or reset, after the host's own retries). It stays a failed turn of
 * that conversation, never resubmitted there, but the owning stage restarts in
 * a fresh role session within the bounded session-recovery budget instead of
 * charging the role's attempt.
 */
export class SessionTransportError extends SessionTurnError {}
