/**
 * Admission of tool calls by lane. A call over its lane's limit is refused at once rather than
 * queued, so the stdio reader is never held back by in-flight work and a bridge reply always
 * gets through while core calls run.
 */

import {
  CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS_KEY,
  MAKINA_ROLE_CREDENTIAL_KEY,
} from "@makina/core/externalKeys.ts"
import { type HostEnvironment, hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import { isBridgeToolName } from "./bridgeGuards.ts"
import { BRIDGE_POLL_TOOL } from "./bridgeProtocol.ts"
import { MAX_CONCURRENT_ROLE_PROCESSES } from "./roleProcessAdmission.ts"

/** Core tool calls one engine runs at once; the next core call is refused until one settles. */
const MAX_CORE_CALLS_IN_FLIGHT = 8

/** host_poll calls held at once; each waits out its bounded poll window. */
const MAX_POLL_CALLS_IN_FLIGHT = 4

/** Bridge calls other than host_poll at once; this bounds only a runaway caller. */
const MAX_BRIDGE_CALLS_IN_FLIGHT = 64

/** A decimal subagent ceiling, as the host's own variable spells it. */
const SUBAGENT_CEILING_PATTERN = /^[1-9][0-9]*$/u

type CallLane = "core" | "poll" | "bridge" | "role"

/**
 * The host's concurrent subagent ceiling: its own variable, which moves it either way, or its default. A value the
 * variable cannot mean counts as unset, since a role's calls must still get a lane.
 */
function subagentCeiling(environment: HostEnvironment = hostEnvironment()): number {
  const value = environment[CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS_KEY]
  if (value === undefined || !SUBAGENT_CEILING_PATTERN.test(value)) {
    return MAX_CONCURRENT_ROLE_PROCESSES
  }
  return Number(value)
}

/**
 * The lane a tool call is admitted through. A call the role hook stamped runs in the role lane, so a run's role
 * agents never crowd out each other or a command's core calls.
 */
function laneOf(name: string, args: unknown): CallLane {
  if (isPlainRecord(args) && Object.hasOwn(args, MAKINA_ROLE_CREDENTIAL_KEY)) {
    return "role"
  }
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
   * Reserves a slot for one call to `name` with `args`, or returns undefined when its lane is full.
   * The returned release frees the slot and must run once when the call settles.
   */
  readonly admit: (name: string, args?: unknown) => (() => void) | undefined
}

/**
 * Creates one admission state; each engine process creates its own. The role lane holds one call per subagent the
 * host may run at once, and the bridge lane keeps quick bridge calls from queueing behind core work.
 */
function createCallAdmission(roleCalls: number = subagentCeiling()): CallAdmission {
  const limits: Readonly<Record<CallLane, number>> = {
    core: MAX_CORE_CALLS_IN_FLIGHT,
    poll: MAX_POLL_CALLS_IN_FLIGHT,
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
export {
  createCallAdmission,
  MAX_BRIDGE_CALLS_IN_FLIGHT,
  MAX_CORE_CALLS_IN_FLIGHT,
  MAX_POLL_CALLS_IN_FLIGHT,
  subagentCeiling,
}
