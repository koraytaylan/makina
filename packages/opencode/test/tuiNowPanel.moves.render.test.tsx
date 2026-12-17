import { expect, spyOn, test } from "bun:test"
import type { NowViewInputs } from "@makina/core/nowViewInputs.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { createSignal } from "solid-js"
import { actionPanelFixture, inputsOf, SETTLE, stops } from "./tuiNowPanelActionFixture.ts"
import { actionHost, locate } from "./tuiSidebarFixture.ts"

const STALE_PANEL_MESSAGE = "the run panel refreshes"
const { frame, press, renderPanel } = actionPanelFixture()

test("a same-session move clears its actions and discards a pending poll of the old checkout", async () => {
  const host = actionHost("repo")
  const [directory, move] = createSignal("repo")
  const { get } = host.context.data.session
  spyOn(host.context.data.session, "get").mockImplementation((id) => {
    const session = get(id)
    if (session !== undefined) {
      return { ...session, location: { ...session.location, directory: directory() } }
    }
  })
  const { poll, served } = await renderPanel(host, "an implementing run")
  await frame("▸ stop")
  const old = Promise.withResolvers<NowViewInputs>()
  const fresh = Promise.withResolvers<NowViewInputs>()
  served.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
  poll.run()
  expect(await pollUntil(() => served.mock.results.at(-1)?.value === old.promise, SETTLE)).toBe(
    true,
  )
  move("other-repo")
  expect(await frame("Loading Makina runs…")).not.toContain("▸ stop")
  expect(await pollUntil(() => served.mock.calls.at(-1)?.[0] === "other-repo", SETTLE)).toBe(true)
  old.resolve(inputsOf("an implementing run"))
  expect(await frame("Loading Makina runs…")).not.toContain("▸ stop")
  fresh.resolve(inputsOf("nothing running"))
  expect(await frame("Nothing is running.")).not.toContain("▸ stop")
})

test("a stop drawn before its session moved cannot stop the same slug in the new checkout", async () => {
  const host = actionHost("repo")
  const stop = spyOn(stops, "requestStop").mockResolvedValue(undefined)
  const { panel, served } = await renderPanel(host, "an implementing run")
  const spot = locate(await frame("▸ stop"), "▸ stop")
  host.answers.directory = "other-repo"
  await panel.mockMouse.click(spot.x, spot.y)
  expect(await pollUntil(() => host.toasts.length > 0, SETTLE)).toBe(true)
  expect(host.toasts[0]).toMatchObject({
    variant: "error",
    message: expect.stringContaining(STALE_PANEL_MESSAGE),
  })
  expect(host.confirms).toEqual([])
  expect(stop).not.toHaveBeenCalled()
  expect(
    await pollUntil(() => served.mock.calls.some(([root]) => root === "other-repo"), SETTLE),
  ).toBe(true)
  await press("▸ stop")
  expect(await pollUntil(() => stop.mock.calls.length > 0, SETTLE)).toBe(true)
  expect(stop).toHaveBeenCalledWith("other-repo", "0001-a", "dashboard")
})

test.each([
  ["stop", "an implementing run"],
  ["resume", "a failed run"],
])(
  "a confirmed %s cannot act after the session moved while the dialog was open",
  async (label, scenario) => {
    const confirmation = Promise.withResolvers<boolean>()
    const host = actionHost("repo", { confirm: confirmation.promise })
    const stop = spyOn(stops, "requestStop").mockResolvedValue(undefined)
    const { served } = await renderPanel(host, scenario)
    await press(`▸ ${label}`)
    expect(await pollUntil(() => host.confirms.length > 0, SETTLE)).toBe(true)
    host.answers.directory = "other-repo"
    confirmation.resolve(true)
    expect(await pollUntil(() => host.toasts.length > 0, SETTLE)).toBe(true)
    expect(host.toasts[0]).toMatchObject({
      variant: "error",
      message: expect.stringContaining(STALE_PANEL_MESSAGE),
    })
    expect(host.sent).toEqual([])
    expect(stop).not.toHaveBeenCalled()
    expect(
      await pollUntil(() => served.mock.calls.some(([root]) => root === "other-repo"), SETTLE),
    ).toBe(true)
  },
)
