import { hostPlatform } from "../src/hostPlatform.ts"

/** Whether Seatbelt sandboxes role shells here (macOS), rather than bubblewrap. */
const SEATBELT = hostPlatform() === "macos"

/**
 * `bubblewrap` where bubblewrap sandboxes role shells and `seatbelt` where Seatbelt does, for the few facts the
 * two mechanisms state differently: a hidden root is an empty tmpfs under bubblewrap and a refusal under Seatbelt.
 */
function bySandbox<T>(bubblewrap: T, seatbelt: T): T {
  if (SEATBELT) {
    return seatbelt
  }
  return bubblewrap
}

export { bySandbox, SEATBELT }
