import type {
  HostPollArguments,
  HostReplyArguments,
  HostRequest,
} from "../src/claude/bridgeProtocol.ts"
import {
  type DeliveryState,
  type ModLoopExit,
  type ModLoopPorts,
  newDeliveryState,
  runModLoop,
} from "../src/claude/modLoop.ts"
import { BRIDGE_TEST_TOKEN, CLOSED, EFFECT, type Json, toolResult } from "./claudeMcpHarness.ts"
import { within } from "./timing.ts"

/** Bound on one loop run; a loop that never ends fails the test instead of stalling it. */
export const LOOP_TIMEOUT_MS = 5000
/** Identity the scripted loops poll under. */
export const LOOP_ID = "loop-under-test"

/** A reply the scripted queue answers with: the acked result for an id. */
export const replyResult = (id: string): Json => toolResult({ ok: true, id, status: "acked" })

/** A value resolves a scripted step; an Error rejects it. */
export function settle(step: unknown): Promise<unknown> {
  if (step instanceof Error) {
    return Promise.reject(step)
  }
  return Promise.resolve(step)
}

export interface Script {
  readonly polls: readonly unknown[]
  readonly replies?: readonly unknown[]
  readonly applyFailures?: number
  readonly tokenFailures?: number
  /** Credentials the file holds on successive reads; past the list the bridge token is served. */
  readonly tokens?: readonly string[]
}

/** Scripted ports; past the poll script the queue reports closed, so every loop ends. */
export function scriptedPorts(script: Script) {
  const polls = [...script.polls]
  const replyScript = [...(script.replies ?? [])]
  let applyFailures = script.applyFailures ?? 0
  let tokenFailures = script.tokenFailures ?? 0
  const tokens = [...(script.tokens ?? [])]
  const log = {
    polls: [] as HostPollArguments[],
    replies: [] as HostReplyArguments[],
    applied: [] as HostRequest[],
    reports: [] as string[],
    sleeps: [] as number[],
    tokenReads: 0,
  }
  const ports: ModLoopPorts = {
    poll: (args) => {
      log.polls.push(args)
      return settle(polls.shift() ?? CLOSED)
    },
    reply: (args) => {
      log.replies.push(args)
      return settle(replyScript.shift() ?? replyResult(args.id))
    },
    apply: (request) => {
      if (applyFailures > 0) {
        applyFailures -= 1
        throw new Error("effect failed")
      }
      log.applied.push(request)
      return EFFECT
    },
    sleep: (ms) => {
      log.sleeps.push(ms)
      return Promise.resolve()
    },
    readToken: () => {
      log.tokenReads += 1
      if (tokenFailures > 0) {
        tokenFailures -= 1
        return Promise.reject(new Error("credential missing"))
      }
      return Promise.resolve(tokens.shift() ?? BRIDGE_TEST_TOKEN)
    },
    report: (message) => {
      log.reports.push(message)
    },
  }
  return { ports, log }
}

export function run(
  ports: ModLoopPorts,
  controller = new AbortController(),
  delivery = newDeliveryState(),
): Promise<ModLoopExit> {
  return within(
    runModLoop({ loopId: LOOP_ID, ports, signal: controller.signal, delivery }),
    "mod loop",
    LOOP_TIMEOUT_MS,
  )
}
