/**
 * Admission of tool calls by lane. A call over its lane's limit is refused at once rather than
 * queued, so the stdio reader is never held back by in-flight work and a bridge reply always
 * gets through while core calls run.
 */

import { isBridgeToolName } from "./bridgeGuards.ts"
import { BRIDGE_POLL_TOOL } from "./bridgeProtocol.ts"

/** Core tool calls one engine runs at once; the next core call is refused until one settles. */
const MAX_CORE_CALLS_IN_FLIGHT = 8

/** host_poll calls held at once; each waits out its bounded poll window. */
const MAX_POLL_CALLS_IN_FLIGHT = 4

/** host_reply and host_status calls at once; each settles at once, so this bounds only a runaway caller. */
const MAX_BRIDGE_CALLS_IN_FLIGHT = 64

type CallLane = "core" | "poll" | "bridge"

/** The limit of each lane; the bridge lane keeps quick replies and status reads from queueing behind core work. */
const LANE_LIMITS: Readonly<Record<CallLane, number>> = {
  core: MAX_CORE_CALLS_IN_FLIGHT,
  poll: MAX_POLL_CALLS_IN_FLIGHT,
  bridge: MAX_BRIDGE_CALLS_IN_FLIGHT,
}

/** The lane a tool name is admitted through. */
function laneOf(name: string): CallLane {
  if (name === BRIDGE_POLL_TOOL) {
    return "poll"
  }
  if (isBridgeToolName(name)) {
    return "bridge"
  }
  return "core"
}

interface CallAdmission {
  /**
   * Reserves a slot for one call to `name`, or returns undefined when its lane is full. The
   * returned release frees the slot and must run once when the call settles.
   */
  readonly admit: (name: string) => (() => void) | undefined
}

/** Creates one admission state; each engine process creates its own. */
function createCallAdmission(): CallAdmission {
  const active = new Map<CallLane, number>()
  return {
    admit: (name) => {
      const lane = laneOf(name)
      const count = active.get(lane) ?? 0
      if (count >= LANE_LIMITS[lane]) {
        return
      }
      active.set(lane, count + 1)
      let held = true
      return () => {
        if (held) {
          held = false
          active.set(lane, (active.get(lane) ?? 1) - 1)
        }
      }
    },
  }
}

export type { CallAdmission }
export {
  createCallAdmission,
  MAX_BRIDGE_CALLS_IN_FLIGHT,
  MAX_CORE_CALLS_IN_FLIGHT,
  MAX_POLL_CALLS_IN_FLIGHT,
}
