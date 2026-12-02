import { TransientError } from "./transientError.ts"

/**
 * A turn the host admitted but never delivered, because its role's process failed to start after the admission
 * returned. Nothing ran, so the turn retries by admitting it again (which starts the process again), exactly as a
 * start that fails during the admission does; its message is the start's own cause.
 */
export class SessionUndeliveredError extends TransientError {}
