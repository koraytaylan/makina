/** Harness of the mod's attach suites: a mod over a fake engine server whose stream the test writes to. */

import { registryKey } from "@makina/core/hostRegistry.ts"
import { noop } from "@makina/core/noop.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { BRIDGE_REPLY_CALL } from "../src/bridgeProtocol.ts"
import { DELIVERY_REGISTRY_NAME } from "../src/modAnswers.ts"
import { type Attachment, ensureAttached } from "../src/modAttach.ts"
import { FACTS_REGISTRY_NAME } from "../src/modFacts.ts"
import { ENGINE_ADDRESS_REGISTRY_NAME } from "../src/modSupport.ts"
import type { ModHookContext } from "../src/modTypes.js"
import type { EngineCall, FakeAttach, FakeEngineOptions } from "./claudeFakeEngine.ts"
import { POLL_ATTEMPTS, POLL_INTERVAL_MS } from "./claudeMcpHarness.ts"
import { deliveryHarness } from "./claudeModDeliveryHarness.ts"

/** How one attach suite's engine server and session answer. */
interface AttachHarnessOptions {
  /** Answers a host_reply; undefined acks it, and a throw is a request that never arrived. */
  readonly reply?: (call: EngineCall) => unknown
  /** How each attach process behaves; by default it comes up at once and waits for the test. */
  readonly attach?: FakeEngineOptions
  /** The session's merged settings; none by default, so no facts are posted. */
  readonly settings?: Readonly<Record<string, unknown>>
}

/** The session ends of the harnesses a test created, ended after it. */
const sessions: AbortController[] = []

/** Forgets what the mod keeps process-wide about its engine server, as a fresh process would, and ends every harness's session. */
function resetAttachState(): void {
  for (const ending of sessions.splice(0)) {
    ending.abort()
  }
  const host = globalThis as unknown as Record<symbol, unknown>
  for (const name of [DELIVERY_REGISTRY_NAME, ENGINE_ADDRESS_REGISTRY_NAME, FACTS_REGISTRY_NAME]) {
    delete host[registryKey(name)]
  }
}

/** Whether `condition` came true within the suites' bounded wait. */
function until(condition: () => boolean): Promise<boolean> {
  return pollUntil(condition, { attempts: POLL_ATTEMPTS, intervalMs: POLL_INTERVAL_MS })
}

/**
 * A mod over a fake engine server. Its clock fires each delay at once and keeps it in `delays`, so a
 * backoff is read and never waited out; `attach` attaches as the main chat does.
 */
function attachHarness(options: AttachHarnessOptions = {}) {
  const delays: number[] = []
  const h = deliveryHarness({
    settings: () => Promise.resolve(options.settings ?? {}),
    attach: options.attach ?? {},
    answer: (call) => {
      if (call.name !== BRIDGE_REPLY_CALL) {
        return
      }
      return options.reply?.(call) ?? { ok: true, id: String(call.body.id), status: "acked" }
    },
  })
  const $ = {
    ...h.$,
    clock: {
      ...h.$.clock,
      after: (ms: number, fn: () => void) => {
        delays.push(ms)
        queueMicrotask(fn)
        return { cancel: noop }
      },
    },
  } as unknown as ModHookContext
  const ending = new AbortController()
  sessions.push(ending)
  const attachment: Attachment = { running: false }
  return {
    h,
    delays,
    ending,
    attachment,
    attaches: h.engine.attaches,
    attach: () => ensureAttached($, attachment, ending.signal),
    /** The body of each host_reply the mod sent, in order. */
    replies: () =>
      h.calls.filter((call) => call.tool === BRIDGE_REPLY_CALL).map(({ args }) => args),
  }
}

/** Attaches and resolves with the first attach process once the mod has started it. */
async function attachedProcess(t: ReturnType<typeof attachHarness>): Promise<FakeAttach> {
  t.attach()
  await until(() => t.attaches.length > 0)
  const [first] = t.attaches
  if (first === undefined) {
    throw new Error("the mod started no attach process")
  }
  return first
}

export { attachedProcess, attachHarness, resetAttachState, until }
