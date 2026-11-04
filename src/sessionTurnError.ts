import { TransientError } from "./transientError.ts"

/** An explicit failed host/model turn: preserve its diagnostic without re-observing or resubmitting it. */
export class SessionTurnError extends TransientError {}
