/** Repair runs per conversation: feedback ownership, superseded commands, cancellation and unload. */
import { afterEach, expect, test } from "bun:test"
import { stat } from "node:fs/promises"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { completeReport } from "./developerReport.ts"
import { closeRepairFixtures, fixture, lastNotice } from "./repairCommandFixture.ts"
import { ACCEPT_REPAIR } from "./repairSessionHarness.ts"

/** One model catalog lookup per distinct repair role model at admission. */
const CATALOG_LOOKUPS = 2

afterEach(closeRepairFixtures)

test("only the invoking conversation can await feedback, and duplicate commands do not spawn competitors", async () => {
  const h = await fixture()
  const { promise: started, resolve: ready } = Promise.withResolvers<void>()
  const { promise: release, resolve: proceed } = Promise.withResolvers<void>()
  h.setWorker(async (role, text, signal) => {
    ready()
    await release
    signal.throwIfAborted()
    if (role === "reviewer") {
      return ACCEPT_REPAIR
    }
    return completeReport(`Verified repair: ${text.length}`)
  })
  await h.invoke()
  expect(JSON.parse((await h.feedback("other-session")).content).ok).toBe(false)
  const pending = h.feedback()
  await started
  await h.invoke()
  expect(h.create.mock.calls.map(([input]) => String(input?.title).split(" · ")[0])).toEqual([
    "Repair orchestrator: Makina repair",
    "Architect: Makina repair",
  ])
  expect(lastNotice(h)).toContain("already pending")
  expect(h.interrupt).not.toHaveBeenCalledWith(
    expect.objectContaining({ [SESSION_ID_FIELD]: "repair-child" }),
  )
  proceed()
  expect(JSON.parse((await pending).content).ok).toBe(true)
})

test("an unclaimed coordinator is finished when the command is reissued, never blocking the chat", async () => {
  const h = await fixture()
  await h.invoke()
  expect(h.interrupt).not.toHaveBeenCalled()
  await h.invoke()
  const titles = h.create.mock.calls.map(([input]) => String(input?.title).split(" · ")[0])
  expect(titles).toEqual([
    "Repair orchestrator: Makina repair",
    "Repair orchestrator: Makina repair",
  ])
  const stopped = h.interrupt.mock.calls.map(([input]) => input.sessionID)
  expect(stopped).toEqual(["repair-child"])
  expect(lastNotice(h)).not.toContain("Makina repair handoff failed")
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  const orchestratorTurns = h.prompt.mock.calls.filter(
    ([input]) => input.sessionID === "repair-child",
  )
  expect(orchestratorTurns).toHaveLength(0)
})

test("coordination admission failure and cancellation stop the spawned orchestrator", async () => {
  const h = await fixture()
  h.prompt.mockRejectedValueOnce(new Error("coordination admission failed"))
  await h.invoke()
  expect(lastNotice(h)).toContain("coordination admission failed")
  expect(h.interrupt).toHaveBeenCalled()
  await h.invoke()
  const cancellation = new AbortController()
  cancellation.abort()
  expect(JSON.parse((await h.feedback("invoking-session", cancellation.signal)).content).ok).toBe(
    false,
  )
})

test("plugin unload cleans the coordinator even before feedback begins", async () => {
  const h = await fixture()
  await h.invoke()
  await h.dispose()
  expect(h.interrupt).toHaveBeenCalled()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(false)
})

test.each(["cancellation", "plugin unload"])(
  "%s stops nested workers and settles the scoped orchestration loop",
  async (kind) => {
    const h = await fixture()
    const { promise: started, resolve: ready } = Promise.withResolvers<void>()
    h.setWorker(
      (_role, _text, signal) =>
        new Promise((_resolve, reject) => {
          ready()
          signal.addEventListener("abort", () => reject(new Error("worker cancelled")), {
            once: true,
          })
        }),
    )
    await h.invoke()
    const cancellation = new AbortController()
    const pending = h.feedback("invoking-session", cancellation.signal)
    await started
    expect(JSON.parse((await h.feedback()).content).ok).toBe(false)
    if (kind === "cancellation") {
      cancellation.abort()
    } else {
      await h.dispose()
    }
    expect(JSON.parse((await pending).content).ok).toBe(false)
    const stopped = h.interrupt.mock.calls.map(([input]) => input.sessionID)
    expect(stopped).toContain("repair-child")
    expect(stopped).toContain("repair-role-1")
    await Promise.all(
      h.shellEnvironments.map(async (input) => {
        const scratch = input.variables.TMPDIR
        if (!scratch) {
          throw new Error("scratch was not configured")
        }
        await expect(stat(scratch)).rejects.toThrow()
      }),
    )
  },
)

test("a superseding repair cancels the previous admission's pending model catalog lookups", async () => {
  const h = await fixture()
  // A pinned architect gives the two repair roles distinct models, so both are looked up.
  await h.configure(["[models]", 'architect = "test/architect#careful"', ""].join("\n"))
  const pending = new Set<AbortSignal>()
  const lookups = Promise.withResolvers<void>()
  const hang = ((_input: unknown, options: { signal: AbortSignal }) => {
    pending.add(options.signal)
    if (pending.size === CATALOG_LOOKUPS) {
      lookups.resolve()
    }
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true })
    })
  }) as unknown as Parameters<typeof h.models.mockImplementationOnce>[0]
  // One catalog lookup per distinct role model (orchestrator and architect), both left hanging.
  h.models.mockImplementationOnce(hang).mockImplementationOnce(hang)
  const superseded = h.invoke()
  await lookups.promise
  await h.invoke()
  await superseded
  expect([...pending].every((signal) => signal.aborted)).toBe(true)
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
})
