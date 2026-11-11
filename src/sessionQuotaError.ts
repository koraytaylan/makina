import { SessionRejectedError } from "./sessionRejectedError.ts"

/**
 * A turn the provider refused for want of credit (`provider.quota`, HTTP 402). A request that
 * would exceed the balance given the requests still in flight is refused alike, so the refusal
 * may pass once other sessions settle: like a lost provider connection it is never resubmitted
 * in that conversation, and its stage restarts in a fresh role session within the bounded
 * session-recovery budget. A balance that stays exhausted then ends as the permanent rejection
 * it is.
 */
export class SessionQuotaError extends SessionRejectedError {}
