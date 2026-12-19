/**
 * Focused lifecycle, reactivity, and keymap tests for OpenCode TUI components:
 * orderedReload invalidation, footer panel close tracking across sessions,
 * focus-gated RunSidebarView keybindings, idle polling for settled runs, and reactive dashboard themes.
 */

import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { noop } from "@makina/core/noop.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { RGBA } from "@opentui/core"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender, useRenderer } from "@opentui/solid"
import { createRoot, createSignal } from "solid-js"
import { FactoryProgress } from "../src/factoryProgressView.tsx"
import { useFooterPanel } from "../src/footerPanel.ts"
import {
  IDLE_REFRESH_INTERVAL_MS,
  REFRESH_INTERVAL_MS,
  startFooterPoll,
} from "../src/footerPoll.ts"
import { orderedReload } from "../src/orderedReload.ts"
import { RUN_PANEL_NAME } from "../src/runPanel.ts"
import { dashboardSyntax, dashboardTheme } from "../src/tuiDashboardTheme.tsx"
import { NOW_ACTION_HOLDS_REGISTRY } from "../src/tuiNowActions.ts"
import { registerRunSidebar } from "../src/tuiSidebarRun.tsx"
import { SCENARIOS, WIDE } from "./nowPanelScenarios.ts"
import { footerHarness, WORKING_VIEW } from "./tuiProgressFixture.ts"
import {
  actionHost,
  captureSidebarPoll,
  serveNowInputs,
  waitForFrame,
} from "./tuiSidebarFixture.ts"

const gitRepositoryModule = await import("@makina/core/gitRepository.ts")
const progressModule = await import("@makina/core/factoryProgress.ts")
const nowLoadModule = await import("@makina/core/nowViewLoad.ts")
const taskLogModule = await import("@makina/core/taskLogFile.ts")

const SETTLE = { attempts: 100, intervalMs: 5 }
const KEYMAP_TICK_MS = 5
const RENDER_SIZE = { width: WIDE, height: 40 }

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  reloadSafeRegistry(NOW_ACTION_HOLDS_REGISTRY, () => new Map()).clear()
  mock.restore()
})

interface RegisteredCommand {
  id: string
  bind?: string
  enabled?: () => boolean
  run: () => void
}

function captureKeymapHost() {
  const host = actionHost("repo")
  let layerEnabled: () => boolean = () => false
  const commands = new Map<string, RegisteredCommand>()
  const claims = new Map<string, (input: never) => unknown>()
  const context = {
    ...host.context,
    keymap: {
      dispatch: host.context.keymap.dispatch,
      layer: (factory: () => { enabled?: () => boolean; commands: RegisteredCommand[] }) => {
        const spec = factory()
        if (spec.enabled !== undefined) {
          layerEnabled = spec.enabled
        }
        for (const cmd of spec.commands) {
          commands.set(cmd.id, cmd)
        }
        return noop
      },
    },
    ui: {
      ...host.context.ui,
      slot: (entry: { append: string; render: (input: never) => unknown }) => {
        claims.set(entry.append, entry.render)
        return noop
      },
    },
  }
  registerRunSidebar(context as never)
  return {
    host,
    commands,
    layerEnabled: () => layerEnabled(),
    renderPanel: claims.get("session.panel") as (input: never) => unknown,
  }
}

function reactiveThemeContext() {
  const [accentHex, setAccentHex] = createSignal("#4488ff")
  const [bgHex, setBgHex] = createSignal("#111111")
  const [fgHex, setFgHex] = createSignal("#eeeeee")
  const context = {
    theme: {
      get text() {
        const fg = RGBA.fromHex(fgHex())
        return {
          base: fg,
          muted: fg,
          feedback: {
            success: { base: fg },
            error: { base: fg },
            warning: { base: fg },
            info: { base: fg },
          },
        }
      },
      get hue() {
        return { accent: { 400: RGBA.fromHex(accentHex()) } }
      },
      get background() {
        const base = RGBA.fromHex(bgHex())
        return { base, raised: { base, high: base } }
      },
      get markdown() {
        const fg = RGBA.fromHex(fgHex())
        return {
          heading: fg,
          strong: fg,
          emphasis: fg,
          code: fg,
          link: fg,
          listItem: fg,
          blockQuote: fg,
        }
      },
      syntax: {},
    },
  }
  return { context, setAccentHex, setBgHex, setFgHex }
}

test("orderedReload.invalidate discards in-flight loads and accepts the next reload", async () => {
  const first = Promise.withResolvers<string>()
  const second = Promise.withResolvers<string>()
  const loads = [first.promise, second.promise]
  const published: string[] = []
  let dispose!: () => void
  const reload = createRoot((end) => {
    dispose = end
    return orderedReload({
      load: () => loads.shift() ?? Promise.resolve("extra"),
      publish: (value) => published.push(value),
      fail: () => published.push("fail"),
    })
  })
  try {
    const firstRun = reload()
    reload.invalidate()
    const secondRun = reload()
    second.resolve("second")
    await secondRun
    first.resolve("first")
    await firstRun
    expect(published).toEqual(["second"])
  } finally {
    dispose()
  }
})

test("useFooterPanel preserves a session's kept panel state across host session switches", async () => {
  const harness = footerHarness()
  const [sessionId, setSessionId] = createSignal<string | undefined>("first")
  const [, updateKept] = harness.context.storage.memory<{ ids: string[] }>(
    "makina.run.panel.kept-sessions",
    { initial: { ids: [] } },
  )
  let dispose!: () => void
  createRoot((end) => {
    dispose = end
    useFooterPanel(
      {
        context: harness.context,
        get sessionId() {
          return sessionId()
        },
      },
      () => undefined,
      () => WORKING_VIEW,
      () => "repo",
    )
  })
  try {
    // Seed "second" as previously kept open while switching away from "first".
    updateKept((draft) => {
      draft.ids.push("second")
    })
    harness.panel.closeAndNavigate("second")
    setSessionId("second")
    await Bun.sleep(KEYMAP_TICK_MS)
    const kept = harness.context.storage.memory<{ ids: string[] }>(
      "makina.run.panel.kept-sessions",
      { initial: { ids: [] } },
    )[0].ids
    expect(kept).toEqual(["first", "second"])
  } finally {
    dispose()
  }
})

test("RunSidebarView keymap activates only when focused and drives actions and detail tabs", async () => {
  const scenario = SCENARIOS.find((candidate) => candidate.name === "a failed run")
  if (scenario === undefined) {
    throw new Error("Missing scenario")
  }
  const { host, commands, layerEnabled, renderPanel } = captureKeymapHost()
  captureSidebarPoll()
  spyOn(gitRepositoryModule, "tryRepositoryRoot").mockResolvedValue("repo")
  spyOn(taskLogModule, "readTaskLog").mockResolvedValue([])
  serveNowInputs().mockResolvedValue(scenario.make())

  const [focused, setFocused] = createSignal(false)
  setup = await testRender(
    () =>
      renderPanel({
        name: RUN_PANEL_NAME,
        [SESSION_ID_FIELD]: "sidebar",
        get focused() {
          return focused()
        },
      } as never) as never,
    RENDER_SIZE,
  )
  await waitForFrame(setup, "▸ resume")
  expect(layerEnabled()).toBe(false)

  setFocused(true)
  await setup.renderOnce()
  expect(layerEnabled()).toBe(true)

  commands.get("makina.run-panel.action.activate")?.run()
  expect(await pollUntil(() => host.sent.length > 0, SETTLE)).toBe(true)
  expect(host.sent[0]).toMatchObject({ name: "makina-implement", text: "0001-a" })

  commands.get("makina.run-panel.action.next")?.run()
  commands.get("makina.run-panel.action.next")?.run()
  commands.get("makina.run-panel.action.activate")?.run()
  await waitForFrame(setup, "LOG")
  expect(commands.get("makina.run-panel.tab.close")?.enabled?.()).toBe(true)
  commands.get("makina.run-panel.tab.close")?.run()
  await waitForFrame(setup, "▸ resume")
})

test("dashboardTheme and dashboardSyntax reactively update and clean up superseded styles", async () => {
  const { context, setAccentHex, setBgHex, setFgHex } = reactiveThemeContext()
  let theme!: ReturnType<typeof dashboardTheme>
  let syntax!: ReturnType<typeof dashboardSyntax>
  let destroyed = 0
  setup = await testRender(() => {
    const renderer = useRenderer()
    theme = dashboardTheme(context as never)
    syntax = dashboardSyntax(context as never, renderer)
    return null
  }, RENDER_SIZE)
  expect(theme().background).toEqual(RGBA.fromHex("#111111"))
  const firstStyle = syntax()
  const origDestroy = firstStyle.destroy.bind(firstStyle)
  firstStyle.destroy = () => {
    destroyed += 1
    origDestroy()
  }
  setBgHex("#222222")
  setAccentHex("#ff4488")
  setFgHex("#ffffff")
  expect(theme().background).toEqual(RGBA.fromHex("#222222"))
  expect(theme().accent).toEqual(RGBA.fromHex("#ff4488"))
  expect(syntax()).not.toBe(firstStyle)
  expect(destroyed).toBe(1)
})

test("footer poll treats settled run phases like landed as idle cadence", async () => {
  const delays: number[] = []
  spyOn(globalThis, "setTimeout").mockImplementation(
    new Proxy(globalThis.setTimeout, {
      apply(_target, _receiver, args: unknown[]) {
        const [, delay] = args
        if (delay === REFRESH_INTERVAL_MS || delay === IDLE_REFRESH_INTERVAL_MS) {
          delays.push(delay)
          return { ref: () => undefined, unref: () => undefined }
        }
        return Reflect.apply(globalThis.setTimeout, globalThis, args)
      },
    }),
  )
  spyOn(gitRepositoryModule, "tryRepositoryRoot").mockResolvedValue("repo")
  spyOn(progressModule, "loadFactoryProgress").mockResolvedValue({
    slug: "0001-p",
    phase: "landed",
    completed: 2,
    total: 2,
  })
  spyOn(nowLoadModule, "loadNowView").mockResolvedValue(undefined as never)
  const settled = { count: 0 }
  const stop = startFooterPoll("repo", "session-1", {
    progress: () => {
      settled.count += 1
    },
    work: () => undefined,
  })
  try {
    await pollUntil(() => settled.count >= 1 && delays.length >= 2, SETTLE)
    expect(delays[1]).toBe(IDLE_REFRESH_INTERVAL_MS)
  } finally {
    stop()
  }
})

test("unrelated route location changes do not restart footer poll when session directory is known", async () => {
  const harness = footerHarness()
  const [routeDir, setRouteDir] = createSignal("route-one")
  const locationStore = harness.context.data.location as unknown as {
    default: () => { directory: string }
  }
  locationStore.default = () => ({ directory: routeDir() })
  setup = await testRender(() => <FactoryProgress context={harness.context} sessionId="first" />, {
    width: 80,
    height: 3,
  })
  await setup.renderOnce()
  expect(harness.load).toHaveBeenCalledTimes(1)
  setRouteDir("route-two")
  await setup.renderOnce()
  await setup.renderOnce()
  expect(harness.load).toHaveBeenCalledTimes(1)
  expect(harness.cleared).not.toHaveBeenCalled()
})
