/** A person's stop of a repair they started: it reaches the repair through its plan's lock and marker, and leaves nothing behind. */
import { afterEach, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { slugDir, stopRequestPath } from "@makina/core/checkpoint.ts"
import { repairIsLive } from "@makina/core/checkpointLock.ts"
import { readStopMarker, requestStop } from "@makina/core/checkpointStop.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { TaskCardEvent } from "@makina/core/factoryTypes.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import {
  closeRepairFixtures,
  FAST_RETRIES,
  fixture,
  hostDrivenRepairs,
} from "./repairCommandFixture.ts"
import { ACCEPT_REPAIR } from "./repairSessionHarness.ts"

afterEach(closeRepairFixtures)

const CONVERSATION = "invoking-session"
const REQUEST = "repair plan 4"
const PLAN = "0004-target"
const STOP_REASON = "stop requested from the dashboard"
const FREED_POLLS = 200
const FREED_POLL_MS = 10
const LEFTOVER = `${JSON.stringify({ source: "chat", requestedAt: 1 })}\n`

/** The stages a repair reported on its card, in order, each with its note. */
function stages(events: TaskCardEvent[]): string[] {
  return events.flatMap((event) => {
    if ("stage" in event) {
      return [`${event.stage}: ${event.note ?? ""}`]
    }
    return []
  })
}

/** Make the repair's architect work until its turn is aborted, and say when it began. */
function holdArchitect(h: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  const working = Promise.withResolvers<void>()
  h.setWorker((_role, _text, signal) => {
    working.resolve()
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  })
  return working.promise
}

/** Let every repair worker finish and the reviewer accept, as a repair that closes does. */
function acceptRepairs(h: Awaited<ReturnType<typeof fixture>>): void {
  h.setWorker((role) => {
    if (role === "reviewer") {
      return Promise.resolve(ACCEPT_REPAIR)
    }
    return Promise.resolve(completeReport("Verified repair committed."))
  })
}

test("a stop of the plan interrupts a running repair, reports it stopped, frees the plan and consumes the marker", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  const working = holdArchitect(h)
  const events: TaskCardEvent[] = []
  const repairs = hostDrivenRepairs(h, undefined, { onTaskStage: (event) => events.push(event) })
  const running = repairs.repairAutomatically(h.root, CONVERSATION, REQUEST, {
    signal: new AbortController().signal,
  })
  const outcome = running.catch((error: unknown) => error)
  await within(working, "the repair's architect turn")
  expect(await repairIsLive(h.root, PLAN)).toBe(true)
  await requestStop(h.root, PLAN, "dashboard")
  expect(await within(outcome, "the stopped repair")).toMatchObject({ message: STOP_REASON })
  expect(h.interrupt).toHaveBeenCalled()
  expect(stages(events)).toContain(`stopped: repair stopped: ${STOP_REASON}`)
  expect(stages(events).some((stage) => stage.startsWith("failed"))).toBe(false)
  expect(repairs.isPending(CONVERSATION)).toBe(false)
  expect(await repairIsLive(h.root, PLAN)).toBe(false)
  expect(await readStopMarker(h.root, PLAN)).toBeUndefined()
  await expect(requestStop(h.root, PLAN, "dashboard")).rejects.toThrow(
    `no active Makina run for ${PLAN}`,
  )
})

test("a repair admitted for a conversation to await is stopped and freed by a stop, though none awaits it", async () => {
  const h = await fixture()
  const repairs = hostDrivenRepairs(h, undefined, { toolCalling: "code-mode" })
  await repairs.start(h.root, { [SESSION_ID_FIELD]: CONVERSATION, prompt: { text: REQUEST } })
  expect(repairs.isPending(CONVERSATION)).toBe(true)
  expect(await repairIsLive(h.root, PLAN)).toBe(true)
  await requestStop(h.root, PLAN, "chat")
  expect(
    await pollUntil(
      async () => !(repairs.isPending(CONVERSATION) || (await repairIsLive(h.root, PLAN))),
      {
        attempts: FREED_POLLS,
        intervalMs: FREED_POLL_MS,
      },
    ),
  ).toBe(true)
  expect(await readStopMarker(h.root, PLAN)).toBeUndefined()
  const notices = h.synthetic.mock.calls.map(([input]) => String(input.description))
  expect(notices).toContain("Repair stopped: stop requested from /makina-stop-plan.")
  await expect(repairs.feedback(CONVERSATION, new AbortController().signal)).rejects.toThrow(
    "refused: this conversation has no admitted repair",
  )
})

test("a second repair of a plan a repair holds is refused, and the first goes on", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  const working = holdArchitect(h)
  const repairs = hostDrivenRepairs(h)
  const first = repairs.repairAutomatically(h.root, CONVERSATION, REQUEST, {
    signal: new AbortController().signal,
  })
  const firstOutcome = first.catch((error: unknown) => error)
  await within(working, "the repair's architect turn")
  await expect(
    repairs.repairAutomatically(h.root, "other-conversation", REQUEST, {
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow(`${PLAN} has a live run or repair; stop it with /makina-stop-plan ${PLAN}`)
  expect(await repairIsLive(h.root, PLAN)).toBe(true)
  await requestStop(h.root, PLAN, "dashboard")
  expect(await within(firstOutcome, "the stopped repair")).toMatchObject({ message: STOP_REASON })
})

test("an unload frees the plan a repair holds without leaving a stop for the next one", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  const working = holdArchitect(h)
  const repairs = hostDrivenRepairs(h)
  const running = repairs.repairAutomatically(h.root, CONVERSATION, REQUEST, {
    signal: new AbortController().signal,
  })
  const outcome = running.catch((error: unknown) => error)
  await within(working, "the repair's architect turn")
  await repairs.dispose()
  expect(await outcome).toBeInstanceOf(Error)
  expect(await repairIsLive(h.root, PLAN)).toBe(false)
  expect(await readStopMarker(h.root, PLAN)).toBeUndefined()
})

test("a stop marker an earlier run left does not stop a later repair, and a repair that closes frees the plan", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  await mkdir(slugDir(h.root, PLAN), { recursive: true })
  await writeFile(stopRequestPath(h.root, PLAN), LEFTOVER)
  acceptRepairs(h)
  const repairs = hostDrivenRepairs(h)
  expect(
    await repairs.repairAutomatically(h.root, CONVERSATION, REQUEST, {
      signal: new AbortController().signal,
    }),
  ).toContain("Repair verified")
  expect(await repairIsLive(h.root, PLAN)).toBe(false)
  expect(await readStopMarker(h.root, PLAN)).toBe(LEFTOVER)
})
