/**
 * Base class for session delivery failures: bounded host-request timeouts,
 * unconfirmed interruption, retries exhausted without a usable reply, and the
 * failed-turn, lost-session, no-reply and interrupted subclasses that
 * distinguish terminal from fresh-session-recoverable outcomes.
 */
export class TransientError extends Error {}
