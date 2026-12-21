import { afterEach, mock, setSystemTime, spyOn } from "bun:test"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { inputs, NOW, planningOperation } from "@makina/core/test/nowViewFixture.ts"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { NOW_ACTION_HOLDS_REGISTRY } from "../src/tuiNowActions.ts"
import { forWatchInputs, SCENARIOS, WIDE } from "./nowPanelScenarios.ts"
import {
  type actionHost,
  captureSidebarPoll,
  locate,
  serveNowInputs,
  sidebarClaim,
  waitForFrame,
} from "./tuiSidebarFixture.ts"

const gitRepositoryModule = await import("@makina/core/gitRepository.ts")
const taskLogModule = await import("@makina/core/taskLogFile.ts")
const stops = await import("@makina/core/checkpointStop.ts")
const operationStops = await import("@makina/core/operationStop.ts")

const SETTLE = { attempts: 100, intervalMs: 5 }
const PANEL_SESSION = "sidebar"

function inputsOf(name: string) {
  if (name === "an interrupted item") {
    return forWatchInputs()
  }
  if (name === "a failed planning") {
    return inputs({ workCards: [planningOperation({ state: "failed", cause: "no model" })] })
  }
  const found = SCENARIOS.find((candidate) => candidate.name === name)
  if (found === undefined) {
    throw new Error(`No scenario is called ${name}`)
  }
  return found.make()
}

/** The action suite's renderer and its poll, input, clock, and action hold cleanup. */
function actionPanelFixture() {
  let setup: TestRendererSetup | undefined
  afterEach(async () => {
    await setup?.dispose().catch(() => undefined)
    setup = undefined
    setSystemTime()
    reloadSafeRegistry(NOW_ACTION_HOLDS_REGISTRY, () => new Map()).clear()
    mock.restore()
  })
  const renderPanel = async (host: ReturnType<typeof actionHost>, name: string) => {
    setSystemTime(new Date(NOW))
    const poll = captureSidebarPoll()
    spyOn(gitRepositoryModule, "tryRepositoryRoot").mockImplementation((directory) => {
      if (directory === "repo/packages/sub") {
        return Promise.resolve("repo")
      }
      return Promise.resolve(directory)
    })
    spyOn(taskLogModule, "readTaskLog").mockResolvedValue([])
    const served = serveNowInputs().mockResolvedValue(inputsOf(name))
    const claim = sidebarClaim(host.context)
    setup = await testRender(() => claim({ [SESSION_ID_FIELD]: PANEL_SESSION } as never) as never, {
      width: WIDE,
      height: 60,
    })
    return { panel: setup, poll, served }
  }
  const frame = (needle: string | string[]) => waitForFrame(setup, needle)
  const press = async (needle: string) => {
    const spot = locate(await frame(needle), needle)
    await setup?.mockMouse.click(spot.x, spot.y)
  }
  return { frame, press, renderPanel }
}

export { actionPanelFixture, inputsOf, operationStops, PANEL_SESSION, SETTLE, stops }
