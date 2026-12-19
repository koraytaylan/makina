/**
 * The run panel's registration: it names the empty state instead of drawing nothing, mounts only for its
 * own panel, and its palette command opens, closes and refuses as the host allows.
 */

import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { noop } from "@makina/core/noop.ts"
import { inputs } from "@makina/core/test/nowViewFixture.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { registerRunSidebar } from "../src/tuiSidebarRun.tsx"
import {
  captureSidebarPoll,
  serveNowInputs,
  sidebarClaim,
  sidebarContext,
  waitForFrame,
} from "./tuiSidebarFixture.ts"

const HEIGHT = 30

/** A width like a session panel at about half of a wide terminal. */
const PANEL_WIDTH = 110

const FOCUS_POLL = { attempts: 50, intervalMs: 5 }

const gitRepositoryModule = await import("@makina/core/gitRepository.ts")

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(noop)
  setup = undefined
  mock.restore()
})

test("the run panel names the empty state instead of drawing nothing, and ignores other panels", async () => {
  captureSidebarPoll()
  spyOn(gitRepositoryModule, "tryRepositoryRoot").mockResolvedValue("repo")
  serveNowInputs().mockResolvedValue(inputs())
  const claim = sidebarClaim(sidebarContext("repo"), "session.panel")
  setup = await testRender(
    () => claim({ name: "makina.run", sessionID: "sidebar" } as never) as never,
    { width: PANEL_WIDTH, height: HEIGHT },
  )
  const frame = await waitForFrame(setup, "Nothing is running.")
  expect(frame).toContain("The watch is off.")
  await setup.dispose()
  setup = await testRender(
    () => claim({ name: "someone.else", sessionID: "sidebar" } as never) as never,
    { width: PANEL_WIDTH, height: HEIGHT },
  )
  // Another panel mounts nothing at all, which no later read of the plans could change.
  expect(setup.renderer.root.getChildrenCount()).toBe(0)
})

/** The sidebar's commands registered against a recording panel and toast host. */
function panelHost(opens: boolean) {
  const events: string[] = []
  const commands = new Map<string, () => void>()
  let active: { name: string; [SESSION_ID_FIELD]: string } | undefined
  const remembered = new Map<string, object>()
  const context = {
    storage: {
      memory: (key: string, options: { initial: object }) => {
        const value = remembered.get(key) ?? options.initial
        remembered.set(key, value)
        return [value, (mutation: (draft: object) => void) => mutation(value)]
      },
    },
    keymap: {
      layer: (factory: () => { commands: Array<{ id: string; run: () => void }> }) => {
        for (const command of factory().commands) {
          commands.set(command.id, command.run)
        }
        return noop
      },
      dispatch: (id: string) => events.push(`dispatch ${id}`),
    },
    ui: {
      slot: () => noop,
      router: { current: () => ({ type: "session", [SESSION_ID_FIELD]: "first" }) },
      panel: {
        current: () => active,
        open: (name: string) => {
          events.push(`open ${name}`)
          if (opens) {
            active = { name, [SESSION_ID_FIELD]: "first" }
          }
          return opens
        },
        close: () => {
          events.push("close")
          active = undefined
        },
      },
      toast: { show: (toast: { title: string }) => events.push(`toast ${toast.title}`) },
    },
  } as unknown as TuiContext
  registerRunSidebar(context)
  return { events, run: () => commands.get("makina.run.panel")?.() }
}

test("the run panel command opens the panel, hands focus back to the prompt, and closes it when it is the open one", async () => {
  const host = panelHost(true)
  host.run()
  host.run()
  expect(await pollUntil(() => host.events.includes("dispatch pane.focus.left"), FOCUS_POLL)).toBe(
    true,
  )
  expect(host.events).toEqual(["open makina.run", "close", "dispatch pane.focus.left"])
})

test("the run panel command tells the person when the host cannot open a panel", () => {
  const host = panelHost(false)
  host.run()
  expect(host.events).toEqual(["open makina.run", "toast Could not open the Makina run panel"])
})
