/** Repair runs per conversation: feedback ownership, superseded commands, cancellation and unload. */
import { afterEach, expect, test } from "bun:test"
import { stat } from "node:fs/promises"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { within } from "@makina/core/test/timing.ts"
import { closeRepairFixtures, fixture, lastNotice } from "./repairCommandFixture.ts"
import { ACCEPT_REPAIR } from "./repairSessionHarness.ts"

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
    "Architect: Makina repair",
  ])
  expect(lastNotice(h)).toContain("a repair is already pending in this conversation")
  expect(h.interrupt).not.toHaveBeenCalledWith(
    expect.objectContaining({ [SESSION_ID_FIELD]: "repair-role-1" }),
  )
  proceed()
  expect(JSON.parse((await pending).content).ok).toBe(true)
})

test("an unclaimed repair is superseded when the command is reissued, never blocking the chat", async () => {
  const h = await fixture()
  await h.invoke()
  await h.invoke()
  expect(h.create).not.toHaveBeenCalled()
  expect(h.interrupt).not.toHaveBeenCalled()
  // Admission is shown to the main chat: every notice is a repair admission step.
  const admissionNotices = h.synthetic.mock.calls.map(([input]) => input.description)
  expect(admissionNotices.every((notice) => (notice ?? "").startsWith("Repair "))).toBe(true)
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  const titles = h.create.mock.calls.map(([input]) => String(input?.title).split(" · ")[0])
  expect(titles).toEqual(["Architect: Makina repair", "Architect review: Makina repair"])
})

test("an admission failure is reported, and a cancelled feedback fails", async () => {
  const h = await fixture()
  h.prompt.mockRejectedValueOnce(new Error("coordination admission failed"))
  await h.invoke()
  expect(lastNotice(h)).toContain("coordination admission failed")
  await h.invoke()
  const cancellation = new AbortController()
  cancellation.abort()
  expect(JSON.parse((await h.feedback("invoking-session", cancellation.signal)).content).ok).toBe(
    false,
  )
})

test("plugin unload discards an admitted repair before feedback begins", async () => {
  const h = await fixture()
  await h.invoke()
  await h.dispose()
  expect(h.create).not.toHaveBeenCalled()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(false)
})

test.each(["cancellation", "plugin unload"])(
  "%s stops nested workers and settles the repair's stage drive",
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
    expect(new Set(stopped)).toEqual(new Set(["repair-role-1"]))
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

test("a superseding repair cancels the previous admission's pending model catalog lookup", async () => {
  const h = await fixture()
  await h.configure(["[models]", 'architect = "test/architect#careful"', ""].join("\n"))
  const pending = new Set<AbortSignal>()
  const lookups = Promise.withResolvers<void>()
  const hang = ((_input: unknown, options: { signal: AbortSignal }) => {
    pending.add(options.signal)
    lookups.resolve()
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true })
    })
  }) as unknown as Parameters<typeof h.models.mockImplementationOnce>[0]
  // The one catalog lookup of the repair's architect model, left hanging.
  h.models.mockImplementationOnce(hang)
  const superseded = h.invoke()
  await within(lookups.promise, "the architect model's lookup")
  await h.invoke()
  await superseded
  expect([...pending].map((signal) => signal.aborted)).toEqual([true])
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
})
