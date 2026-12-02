import { SessionTurnError } from "./sessionTurnError.ts"

/**
 * A turn the provider rejected permanently (an invalid request or any 4xx
 * status but a timeout or rate limit, such as an exhausted credit balance).
 * Waiting cannot fix it, so unlike every other failed turn it is never taken
 * for an outage an automatic repair waits out.
 */
export class SessionRejectedError extends SessionTurnError {}
