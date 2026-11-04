import { TransientError } from "./transientError.ts"

/** A session turn the host cancellation interrupted: fallout of a stop, not a role failure. */
export class SessionInterruptedError extends TransientError {}
