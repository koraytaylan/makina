/**
 * Admission of calls by lane. A call over its lane's limit is refused at once rather than queued,
 * so reading a connection is never held back by in-flight work and the mod's bridge calls always
 * get through while core calls run.
 */

import { MAKINA_ROLE_CREDENTIAL_KEY } from "@makina/core/externalKeys.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import { subagentCeiling } from "@makina/core/roleRuntimeSetting.ts"
import { isBridgeCallName } from "./bridgeGuards.ts"
import { BRIDGE_HELLO_TOOL } from "./bridgeProtocol.ts"

/** Core tool calls one engine runs at once; the next core call is refused until one settles. */
const MAX_CORE_CALLS_IN_FLIGHT = 8

/** The mod's bridge calls at once; this bounds only a runaway caller. */
const MAX_BRIDGE_CALLS_IN_FLIGHT = 64

type CallLane = "core" | "bridge" | "role"

/**
 * The lane a tool call is admitted through. A call the role hook stamped runs in the role lane, so a run's role
 * agents never crowd out each other or a command's core calls.
 */
function laneOf(name: string, args: unknown): CallLane {
  if (isPlainRecord(args) && Object.hasOwn(args, MAKINA_ROLE_CREDENTIAL_KEY)) {
    return "role"
  }
  if (name === BRIDGE_HELLO_TOOL || isBridgeCallName(name)) {
    return "bridge"
  }
  return "core"
}

interface CallAdmission {
  /**
   * Reserves a slot for one call to `name` with `args`, or returns undefined when its lane is full.
   * The returned release frees the slot and must run once when the call settles.
   */
  readonly admit: (name: string, args?: unknown) => (() => void) | undefined
}

/**
 * Creates one admission state; each engine creates its own, shared by every connection it serves. The role lane holds one call per subagent the
 * host may run at once, and the bridge lane keeps quick bridge calls from queueing behind core work.
 */
function createCallAdmission(roleCalls: number = subagentCeiling()): CallAdmission {
  const limits: Readonly<Record<CallLane, number>> = {
    core: MAX_CORE_CALLS_IN_FLIGHT,
    bridge: MAX_BRIDGE_CALLS_IN_FLIGHT,
    role: roleCalls,
  }
  const active = new Map<CallLane, number>()
  return {
    admit: (name, args) => {
      const lane = laneOf(name, args)
      const count = active.get(lane) ?? 0
      if (count >= limits[lane]) {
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
export { createCallAdmission, MAX_BRIDGE_CALLS_IN_FLIGHT, MAX_CORE_CALLS_IN_FLIGHT }
