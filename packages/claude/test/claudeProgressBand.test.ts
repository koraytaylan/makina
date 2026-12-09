import { beforeEach, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { RUN_STATE_LABELS, type RunState } from "@makina/core/dashboardTypes.ts"
import type { FactoryProgressSnapshot } from "@makina/core/factoryProgress.ts"
import { factoryActivityPath } from "@makina/core/progress.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import {
  BAND_REQUEST_ARGUMENT,
  BAND_TEXT_CHARACTERS,
  type BandReading,
  encodeBandModel,
  parseBandReading,
} from "../src/bandModel.ts"
import { MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { runHostCommand } from "../src/commands.ts"
import type { ModHookContext } from "../src/modTypes.js"
import { progressBandModel, progressBandReply } from "../src/progressBand.ts"
import { progressBandHolder, refreshProgressBand } from "../src/progressBandHook.ts"
import { progressBandTree } from "../src/progressBandView.tsx"
import { captureMod, command, reasonOf, repository, textOf } from "./claudeBridgeHarness.ts"
import { startIntegratingRun } from "./claudeLiveRunFixture.ts"
import { drawnText, RECORDING_ELEMENTS } from "./claudeModUiHarness.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-progress-band-")

// The holder is process-wide: a dashboard pane test earlier in this worker may leave the pane
// shown, which hides the band, so every test starts from a band that draws.
beforeEach(() => {
  const holder = progressBandHolder()
  holder.state = undefined
  holder.paneShown = undefined
})

/** The progress bar and count a run with two of five tasks done renders. */
const BAR = "████░░░░░░ 2/5"

/** The line an active run with the snapshot's plan slug and phase draws. */
const BAND_LINE = `0001-band-run · running · ${BAR}`

/** A run snapshot with two of five tasks done, and any extra fields. */
function snapshot(
  phase: RunState,
  extra: Partial<FactoryProgressSnapshot> = {},
): FactoryProgressSnapshot {
  return { slug: "0001-band-run", phase, completed: 2, total: 5, ...extra }
}

/** The length of the over-long slugs and reasons the bound tests build. */
const LONG_TEXT_LENGTH = 400

/** Phases in which a run may be live, as the dashboard pane counts them. */
const LIVE_PHASES: readonly RunState[] = [
  "running",
  "integrating",
  "repairing",
  "starting",
  "stopping",
  "unverified",
]

/** Phases in which no run is live, so the band shows nothing. */
const ENDED_PHASES: readonly RunState[] = ["stopped", "failed", "landed", "review", "interrupted"]

test("every run state is judged live or ended by the band", () => {
  expect(new Set<string>([...LIVE_PHASES, ...ENDED_PHASES])).toEqual(
    new Set(Object.keys(RUN_STATE_LABELS)),
  )
})

test("a run in a live phase gets a band line with its plan, phase label and task counts", () => {
  for (const phase of LIVE_PHASES) {
    expect(progressBandModel(snapshot(phase))).toEqual({
      text: `0001-band-run · ${RUN_STATE_LABELS[phase]} · ${BAR}`,
    })
  }
})

test("no run, or a run that has ended, gets no band", () => {
  expect(progressBandModel(undefined)).toBeUndefined()
  for (const phase of ENDED_PHASES) {
    expect(progressBandModel(snapshot(phase))).toBeUndefined()
  }
})

test("an unreadable plan record keeps the counts and names the unreadable state beside them", () => {
  const readError = "packet 0002 is not valid JSON"
  expect(progressBandModel(snapshot("running", { readError }))).toEqual({
    text: `0001-band-run · running · ${BAR}`,
    unreadable: `unreadable: ${readError}`,
  })
})

test("every band line is one bounded line, however long its plan or reason is", () => {
  const slug = `line\none ${"x".repeat(LONG_TEXT_LENGTH)}`
  const readError = `bad\nrecord ${"y".repeat(LONG_TEXT_LENGTH)}`
  const model = progressBandModel(snapshot("running", { slug, readError }))
  expect(model).toBeDefined()
  for (const line of [model?.text ?? "", model?.unreadable ?? ""]) {
    expect(line).not.toContain("\n")
    expect(line.length).toBeLessThanOrEqual(BAND_TEXT_CHARACTERS)
  }
})

test("a band model survives encoding and parsing, and no active run encodes as idle", () => {
  const model = progressBandModel(snapshot("integrating", { readError: "gone" }))
  if (model === undefined) {
    throw new Error("an integrating run must have a band")
  }
  expect(parseBandReading(encodeBandModel(model))).toEqual({ kind: "active", model })
  expect(parseBandReading(encodeBandModel(undefined))).toEqual({ kind: "idle" })
})

test("a reply that is not a band model is unavailable, never drawn or read as idle", () => {
  const overlong = "z".repeat(BAND_TEXT_CHARACTERS + 1)
  const refused = [
    "not json",
    "[]",
    JSON.stringify({ text: 3 }),
    JSON.stringify({ text: "ok", unreadable: 3 }),
    JSON.stringify({ text: overlong }),
    JSON.stringify({ text: "ok", extra: 1 }),
    JSON.stringify({ text: "ok", unreadable: "gone", extra: 1 }),
  ]
  for (const text of refused) {
    expect(parseBandReading(text)).toEqual({ kind: "unavailable" })
  }
})

test("the band's tree is undefined while idle and unread, and draws the line of an active run", () => {
  expect(progressBandTree(RECORDING_ELEMENTS, undefined)).toBeUndefined()
  expect(progressBandTree(RECORDING_ELEMENTS, { kind: "idle" })).toBeUndefined()
  const active: BandReading = {
    kind: "active",
    model: { text: BAND_LINE, unreadable: "unreadable: gone" },
  }
  expect(drawnText(progressBandTree(RECORDING_ELEMENTS, active))).toEqual([
    BAND_LINE,
    "unreadable: gone",
  ])
  expect(drawnText(progressBandTree(RECORDING_ELEMENTS, { kind: "unavailable" }))).toEqual([
    "makina: run progress could not be read",
  ])
})

test("a live run whose activity snapshot cannot be read keeps its band and names the cause beside it", () =>
  withStateHome("claude-progress-band-activity-", async () => {
    const root = await repository(scratch)
    const slug = "0001-unreadable"
    await startIntegratingRun(root, slug)
    await mkdir(factoryActivityPath(root, slug))
    expect(parseBandReading(await progressBandReply(root, "any-session"))).toEqual({
      kind: "active",
      model: {
        text: expect.stringContaining(slug),
        unreadable: expect.stringContaining(`unreadable: refused: ${root}`),
      },
    })
  }))

test("the engine answers the band request with null when the session has no active run", () =>
  withStateHome("claude-progress-band-idle-", async () => {
    const root = await repository(scratch)
    expect(await progressBandReply(root, "no-such-session")).toBe("null")
    const answer = await runHostCommand(
      { projectDir: root, sessionId: "no-such-session" },
      MOD_REQUEST_COMMAND_NAME,
      BAND_REQUEST_ARGUMENT,
    )
    expect(textOf(answer)).toBe("null")
    const result = await command(root, MOD_REQUEST_COMMAND_NAME, BAND_REQUEST_ARGUMENT)
    expect(result.ok).toBe(false)
    expect(reasonOf(result)).toBe("command-failed")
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
    holder.state = { kind: "idle" }
    expect(await draw(ctx, event, passThrough)).toBe(event)
    expect(passed).toEqual([event, event])
    holder.state = { kind: "active", model: { text: BAND_LINE } }
    expect(drawnText(await draw(ctx, event, passThrough))).toEqual([BAND_LINE])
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
    holder.state = { kind: "active", model: { text: BAND_LINE } }
    await refreshProgressBand(() => Promise.resolve({ ok: false, text: "refused" }))
    expect(progressBandHolder().state).toEqual({ kind: "unavailable" })
    expect(drawnText(await draw(ctx, event, passThrough))).toEqual([
      "makina: run progress could not be read",
    ])
    await refreshProgressBand(() => Promise.resolve({ ok: true, text: "null" }))
    expect(progressBandHolder().state).toEqual({ kind: "idle" })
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
    holder.state = { kind: "active", model: { text: BAND_LINE } }
    await refreshProgressBand(() => Promise.reject(new Error("engine down")))
    expect(progressBandHolder().state).toEqual({ kind: "unavailable" })
    expect(drawnText(await draw(ctx, event, passThrough))).toEqual([
      "makina: run progress could not be read",
    ])
  } finally {
    holder.state = undefined
  }
})
