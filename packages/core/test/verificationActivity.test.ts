import { expect, setSystemTime, test } from "bun:test"
import { gateSlot, holdGateSlotLimit } from "../src/gateSlots.ts"
import { runGates } from "../src/gates.ts"
import { DEFAULT_GATE_TIMEOUT_MS } from "../src/runShell.ts"
import { bindVerification, clearVerification, roleVerification } from "../src/verification.ts"
import { observeVerification, verificationActivity } from "../src/verificationRegistry.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"
import { gitFixture, SHORT_PROOF_TIMEOUT_MS } from "./verificationFixtures.ts"

const scratch = scratchDirectories("makina-proof-activity-")
const THREE_QUARTERS = 0.75

async function heldGateQueue() {
  const start = Date.now()
  const handoff = DEFAULT_GATE_TIMEOUT_MS * THREE_QUARTERS
  const release = await gateSlot(undefined, undefined, handoff)
  const next = gateSlot(undefined, undefined, handoff)
  return {
    async advance(id: string) {
      setSystemTime(start + handoff)
      release()
      await within(next, "next gate to take its slot")
      setSystemTime(start + DEFAULT_GATE_TIMEOUT_MS + 1)
      const advancing = verificationActivity(id).phase
      setSystemTime(start + handoff + handoff + 1)
      return [advancing, verificationActivity(id).phase]
    },
    async release() {
      setSystemTime()
      release()
      const finish = await within(next, "queued slot cleanup")
      finish()
    },
  }
}

test("a proof waiting through gate handoffs remains active beyond its initial queue deadline", async () => {
  using _limit = holdGateSlotLimit(1)
  const root = await scratch()
  const gate = { name: "run", command: "true" }
  const id = "queued-handoffs"
  const controller = new AbortController()
  const queued = Promise.withResolvers<void>()
  bindVerification(id, root, [gate])
  const queue = await heldGateQueue()
  using observer = observeVerification(roleVerification(id), controller.signal)
  const work = runGates([gate], root, () => undefined, {
    signal: controller.signal,
    bypassCache: true,
    onProgress(event) {
      observer.onProgress(event)
      if (event.kind === "wait") {
        queued.resolve()
      }
    },
    onRunning: observer.onRunning,
    onResult: observer.onResult,
  })
  try {
    await within(queued.promise, "role to queue behind both gates")
    expect(await queue.advance(id)).toEqual(["queued", undefined])
  } finally {
    controller.abort(new Error("cancel queued role"))
    await queue.release()
    await expect(within(work, "queued role to abort")).rejects.toThrow("cancel queued role")
    clearVerification(id)
    setSystemTime()
  }
})

test.each([
  ["shared proof", false, "waiting for verification of this gate"],
  ["checkout preparation", true, "waiting for verification in this checkout"],
] as const)(
  "a role waiting for %s follows the owner's gate queue deadlines",
  async (_name, setup, reason) => {
    using _limit = holdGateSlotLimit(1)
    const { root, gate: tracked } = await gitFixture(scratch)
    const gate = { ...tracked, command: "true" }
    if (setup) {
      gate.setup = [{ name: "prepare", command: "true" }]
    }
    const queue = await heldGateQueue()
    const owner = new AbortController()
    const waiter = new AbortController()
    const ownerQueued = Promise.withResolvers<void>()
    const waiterQueued = Promise.withResolvers<string | undefined>()
    const active = runGates([gate], root, () => undefined, {
      signal: owner.signal,
      rejectCheckoutChanges: true,
      onProgress(event) {
        if (event.kind === "wait") {
          ownerQueued.resolve()
        }
      },
    })
    const id = "shared-queue"
    bindVerification(id, root, [gate])
    using observer = observeVerification(roleVerification(id), waiter.signal)
    let waiting: Promise<unknown> | undefined
    try {
      await within(ownerQueued.promise, "owner to queue")
      waiting = runGates([gate], root, () => undefined, {
        signal: waiter.signal,
        rejectCheckoutChanges: true,
        onProgress(event) {
          observer.onProgress(event)
          if (event.kind === "wait") {
            waiterQueued.resolve(event.output)
          }
        },
        onRunning: observer.onRunning,
        onResult: observer.onResult,
      })
      expect(await within(waiterQueued.promise, "waiter to queue")).toBe(reason)
      expect(await queue.advance(id)).toEqual(["queued", undefined])
      waiter.abort(new Error("cancel waiting role"))
      await expect(within(waiting, "waiting role to cancel")).rejects.toThrow("cancel waiting role")
      await queue.release()
      expect((await within(active, "owner to finish"))[0]?.passed).toBe(true)
    } finally {
      owner.abort()
      waiter.abort()
      await queue.release()
      await within(Promise.allSettled([active, waiting]), "both sweeps to settle")
      clearVerification(id)
      setSystemTime()
    }
  },
)

test("a queued proof and its setup expire independently of progress, and cancellation ends activity immediately", () => {
  const id = "bounded"
  const start = Date.now()
  const setup = { name: "prepare", command: "true", timeoutMs: SHORT_PROOF_TIMEOUT_MS }
  const gate = { name: "run", command: "true", setup: [setup] }
  const step = {
    index: 1,
    total: 1,
    phase: "setup" as const,
    gate,
    step: setup.name,
    command: setup.command,
  }
  const controller = new AbortController()
  bindVerification(id, "/repo", [gate])
  try {
    setSystemTime(start)
    const policy = roleVerification(id)
    Reflect.deleteProperty(policy, "activity")
    using observer = observeVerification(roleVerification(id, gate.name), controller.signal)
    observer.onProgress({ ...step, kind: "wait" })
    const admitted = start + DEFAULT_GATE_TIMEOUT_MS
    setSystemTime(admitted - 1)
    expect(verificationActivity(id).phase).toBe("queued")
    setSystemTime(admitted)
    expect(verificationActivity(id).phase).toBeUndefined()
    observer.onRunning({ ...step, kind: "start" })
    const running = verificationActivity(id)
    expect(running.phase).toBe("running")
    setSystemTime(admitted + SHORT_PROOF_TIMEOUT_MS - 1)
    observer.onProgress({ ...step, kind: "output", output: "new output" })
    const progressed = verificationActivity(id)
    expect(progressed.revision).toBeGreaterThan(running.revision)
    setSystemTime(admitted + SHORT_PROOF_TIMEOUT_MS)
    observer.onProgress({ ...step, kind: "output", output: "too late" })
    expect(verificationActivity(id)).toEqual({ revision: progressed.revision, phase: undefined })
    observer.onRunning({ ...step, kind: "start", phase: "gate", step: gate.name })
    expect(verificationActivity(id).phase).toBe("running")
    controller.abort()
    expect(verificationActivity(id).phase).toBeUndefined()
  } finally {
    clearVerification(id)
    setSystemTime()
  }
})
