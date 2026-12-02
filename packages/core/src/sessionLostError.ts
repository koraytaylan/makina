import { TransientError } from "./transientError.ts"

/**
 * A bound role session no longer exists (the host deleted or replaced it).
 * Retrying the same conversation cannot recover it; the owning stage must
 * retry with a fresh role session instead.
 */
export class SessionLostError extends TransientError {}
