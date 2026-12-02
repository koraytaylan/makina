import type { BridgeRefusalReason } from "./bridgeProtocol.ts"

/**
 * A command that ran but must be reported as a refusal: its reason and the text the person sees,
 * returned verbatim (not prefixed as a thrown failure). Thrown only where nothing was achieved.
 */
export class CommandRefusal extends Error {
  readonly reason: BridgeRefusalReason

  constructor(reason: BridgeRefusalReason, message: string) {
    super(message)
    this.name = "CommandRefusal"
    this.reason = reason
  }
}
