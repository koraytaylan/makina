import { SessionTurnError } from "./sessionTurnError.ts"

/**
 * A turn that showed no transcript or host activity within its stall bound.
 * The host interrupts the stalled turn and restarts its stage in a fresh
 * session without charging the role's retry budget.
 */
export class SessionStallError extends SessionTurnError {}
