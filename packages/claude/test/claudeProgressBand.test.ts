import { beforeEach, expect, spyOn, test } from "bun:test"
import { MAX_NOW_BLOCKS } from "@makina/core/nowViewBounds.ts"
import type { NowBand } from "@makina/core/nowViewTypes.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import {
  BAND_REQUEST_ARGUMENT,
  type BandEnvelope,
  type BandReading,
  encodeBandModel,
  parseBandReading,
} from "../src/bandModel.ts"
import { MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { runHostCommand } from "../src/commands.ts"
import type { ModHookContext } from "../src/modTypes.js"
import { PANE_NOW_TEXT_CHARACTERS } from "../src/paneNowShapes.ts"
import { nowBandEnvelope, progressBandReply } from "../src/progressBand.ts"
import { progressBandHolder, refreshProgressBand } from "../src/progressBandHook.ts"
import { progressBandTree } from "../src/progressBandView.tsx"
import { captureMod, repository, textOf } from "./claudeBridgeHarness.ts"
import { startIntegratingRun } from "./claudeLiveRunFixture.ts"
import { drawnText, RECORDING_ELEMENTS } from "./claudeModUiHarness.ts"
import { implementingView, readingView, watchingView } from "./claudePaneNowScenes.ts"

pinHermeticGitIdentity()

const dashboardWorkModule = await import("@makina/core/dashboardWork.ts")

const scratch = scratchDirectories("claude-progress-band-")

// The holder is process-wide: a dashboard pane test earlier in this worker may leave the pane
// shown, which hides the band, so every test starts from a band that draws.
beforeEach(() => {
  const holder = progressBandHolder()
  holder.state = undefined
  holder.paneShown = undefined
})

/** What an idle reading holds. */
const IDLE: BandReading = { kind: "idle", opens: [], pace: "quiet" }

/** The band of the implementing scene: a subject, a step, a tally bar and its counter. */
function implementingBand(): NowBand {
  const { band } = implementingView()
  if (band === undefined) {
    throw new Error("an implementing run must have a band")
  }
  return band
}

/** The envelope of `band` with the reasons and pace a test gives it. */
function envelopeOf(
  band: NowBand | null,
  opens: readonly string[] = [],
  pace: BandEnvelope["pace"] = "quiet",
): BandEnvelope {
  return { band, opens, pace }
}

test("a band envelope survives encoding and parsing, with its open reasons and pace, and nothing under way encodes its band as null", () => {
  for (const { band } of [readingView(), implementingView()]) {
    expect(band).toBeDefined()
    const opens = ["plan:0001-a|work"]
    expect(parseBandReading(encodeBandModel(envelopeOf(band as NowBand, opens, "live")))).toEqual({
      kind: "active",
      band: band as NowBand,
      opens,
      pace: "live",
    })
  }
  expect(watchingView().band).toBeUndefined()
  expect(parseBandReading(encodeBandModel(envelopeOf(null)))).toEqual({
    kind: "idle",
    opens: [],
    pace: "quiet",
  })
})

test("a reply that is not an envelope of a band is unavailable, never drawn or read as idle", () => {
  const band = implementingBand()
  const wrapped = (changes: Record<string, unknown>) =>
    JSON.stringify({ band, opens: [], pace: "quiet", ...changes })
  const refused = [
    "not json",
    "[]",
    "3",
    "null",
    JSON.stringify(band),
    JSON.stringify({ band: null }),
    JSON.stringify({ opens: [], pace: "quiet" }),
    wrapped({ band: { ...band, text: 3 } }),
    wrapped({ band: { ...band, tone: "loud" } }),
    wrapped({ band: { ...band, step: "mystery" } }),
    wrapped({ band: { ...band, text: "z".repeat(PANE_NOW_TEXT_CHARACTERS + 1) } }),
    wrapped({ band: { ...band, extra: 1 } }),
    wrapped({ band: { subject: band.subject } }),
    wrapped({ opens: "plan:0001-a|work" }),
    wrapped({ opens: [{}] }),
    wrapped({ opens: ["z".repeat(PANE_NOW_TEXT_CHARACTERS + 1)] }),
    wrapped({ opens: Array.from({ length: MAX_NOW_BLOCKS + 1 }, () => "a|work") }),
    wrapped({ pace: "fast" }),
    wrapped({ pace: 2000 }),
    wrapped({ extra: 1 }),
  ]
  for (const text of refused) {
    expect(parseBandReading(text)).toEqual({ kind: "unavailable" })
  }
})

test("the band's tree is undefined while idle and unread, and draws the line of an active run", () => {
  expect(progressBandTree(RECORDING_ELEMENTS, undefined)).toBeUndefined()
  expect(progressBandTree(RECORDING_ELEMENTS, IDLE)).toBeUndefined()
  const active: BandReading = { kind: "active", band: implementingBand(), opens: [], pace: "live" }
  const band = implementingBand()
  const drawn = drawnText(progressBandTree(RECORDING_ELEMENTS, active))
  expect(drawn[0]).toBe(band.subject)
  expect(drawn).toContain(band.step)
  expect(drawn).toContain(` ${band.progress?.counter}`)
  expect(drawn.at(-1)).toBe(` · ${band.text}`)
  expect(drawnText(progressBandTree(RECORDING_ELEMENTS, { kind: "unavailable" }))).toEqual([
    "makina: run progress could not be read",
  ])
})

test("a band with no tally draws its subject, step and sentence alone", () => {
  const { progress: _progress, ...band } = implementingBand()
  const line = drawnText(
    progressBandTree(RECORDING_ELEMENTS, { kind: "active", band, opens: [], pace: "quiet" }),
  )
  expect(line).toEqual([band.subject, " · ", band.step, ` · ${band.text}`])
})

test("nothing under way has no band, and the engine answers the band request with an envelope of none", () =>
  withStateHome("claude-progress-band-idle-", async () => {
    const root = await repository(scratch)
    expect(await nowBandEnvelope(root)).toEqual(envelopeOf(null))
    expect(await progressBandReply(root)).toBe(encodeBandModel(envelopeOf(null)))
    const answer = await runHostCommand(
      { projectDir: root, sessionId: "no-such-session" },
      MOD_REQUEST_COMMAND_NAME,
      BAND_REQUEST_ARGUMENT,
    )
    expect(textOf(answer)).toBe(encodeBandModel(envelopeOf(null)))
  }))

test("the band never asks the tracker for its open items", () =>
  withStateHome("claude-progress-band-tracker-", async () => {
    const root = await repository(scratch)
    const look = spyOn(dashboardWorkModule, "loadDashboardWork")
    try {
      await nowBandEnvelope(root)
      await progressBandReply(root)
      expect(look).not.toHaveBeenCalled()
    } finally {
      look.mockRestore()
    }
  }))

test("a live run gets the band of the first block of the view, and the engine's reply parses back to it", () =>
  withStateHome("claude-progress-band-live-", async () => {
    const root = await repository(scratch)
    const slug = "0001-live-band"
    await startIntegratingRun(root, slug)
    const { band, opens, pace } = await nowBandEnvelope(root)
    expect(band?.subject).toContain(slug)
    expect(band).toBeDefined()
    expect(opens).toEqual([`${slug}|work`])
    expect(pace).toBe("live")
    expect(parseBandReading(await progressBandReply(root))).toEqual({
      kind: "active",
      band: band as NowBand,
      opens,
      pace,
    })
  }))

test("the band hook draws an active band or the unavailable note, and passes an idle or unread state to the next renderer", async () => {
  const hooks = captureMod()
  const draw = hooks.get("ui.render:AbovePrompt") as (
    ctx: ModHookContext,
    e: { readonly surface: string; readonly component: string; readonly requestId: string },
    next: (event: unknown) => Promise<unknown>,
  ) => Promise<unknown>
  const ctx = { ui: { resolve: () => RECORDING_ELEMENTS } } as unknown as ModHookContext
  const event = { surface: "terminal", component: "AbovePrompt", requestId: "band" }
  const passed: unknown[] = []
  const passThrough = (value: unknown) => {
    passed.push(value)
    return Promise.resolve(value)
  }
  const holder = progressBandHolder()
  try {
    holder.state = undefined
    expect(await draw(ctx, event, passThrough)).toBe(event)
    holder.state = IDLE
    expect(await draw(ctx, event, passThrough)).toBe(event)
    expect(passed).toEqual([event, event])
    holder.state = { kind: "active", band: implementingBand(), opens: [], pace: "live" }
    expect(drawnText(await draw(ctx, event, passThrough))[0]).toBe(implementingBand().subject)
    holder.state = { kind: "unavailable" }
    expect(drawnText(await draw(ctx, event, passThrough))).toEqual([
      "makina: run progress could not be read",
    ])
    expect(passed).toHaveLength(2)
  } finally {
    holder.state = undefined
  }
})

test("a refused band answer shows the unavailable line, and a refresh replaces the band it had drawn", async () => {
  const hooks = captureMod()
  const draw = hooks.get("ui.render:AbovePrompt") as (
    ctx: ModHookContext,
    e: { readonly surface: string; readonly component: string; readonly requestId: string },
    next: (event: unknown) => Promise<unknown>,
  ) => Promise<unknown>
  const ctx = {
    ui: { resolve: () => RECORDING_ELEMENTS, invalidate: () => undefined },
  } as unknown as ModHookContext
  const event = { surface: "terminal", component: "AbovePrompt", requestId: "band" }
  const passThrough = (value: unknown) => Promise.resolve(value)
  const holder = progressBandHolder()
  try {
    holder.state = { kind: "active", band: implementingBand(), opens: [], pace: "live" }
    await refreshProgressBand(() => Promise.resolve({ ok: false, text: "refused" }))
    expect(progressBandHolder().state).toEqual({ kind: "unavailable" })
    expect(drawnText(await draw(ctx, event, passThrough))).toEqual([
      "makina: run progress could not be read",
    ])
    await refreshProgressBand(() =>
      Promise.resolve({ ok: true, text: encodeBandModel(envelopeOf(null)) }),
    )
    expect(progressBandHolder().state).toEqual(IDLE)
    expect(await draw(ctx, event, passThrough)).toBe(event)
  } finally {
    holder.state = undefined
  }
})

test("a band read that throws shows the unavailable line, never the band it had drawn", async () => {
  const hooks = captureMod()
  const draw = hooks.get("ui.render:AbovePrompt") as (
    ctx: ModHookContext,
    e: { readonly surface: string; readonly component: string; readonly requestId: string },
    next: (event: unknown) => Promise<unknown>,
  ) => Promise<unknown>
  const ctx = {
    ui: { resolve: () => RECORDING_ELEMENTS, invalidate: () => undefined },
  } as unknown as ModHookContext
  const event = { surface: "terminal", component: "AbovePrompt", requestId: "band" }
  const passThrough = (value: unknown) => Promise.resolve(value)
  const holder = progressBandHolder()
  try {
    holder.state = { kind: "active", band: implementingBand(), opens: [], pace: "live" }
    await refreshProgressBand(() => Promise.reject(new Error("engine down")))
    expect(progressBandHolder().state).toEqual({ kind: "unavailable" })
    expect(drawnText(await draw(ctx, event, passThrough))).toEqual([
      "makina: run progress could not be read",
    ])
  } finally {
    holder.state = undefined
  }
})

test("progressBandTree adds truncate-end wrapping and respects narrow column bounds", () => {
  const narrow = 40
  const maxNarrowSubject = 20
  const band: NowBand = {
    ...implementingBand(),
    subject: "very-long-漢字-subject-that-would-otherwise-overflow-narrow-pane",
    text: "working on a very long status line that needs truncation on narrow widths",
  }
  const tree = progressBandTree(
    RECORDING_ELEMENTS,
    { kind: "active", band, opens: [], pace: "live" },
    narrow,
  )
  const text = drawnText(tree)
  expect(text[0]?.length).toBeLessThanOrEqual(maxNarrowSubject)
  expect(text.at(-1)?.length).toBeLessThanOrEqual(narrow)
})
