import { afterEach, expect, test } from "bun:test"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { TaskProgressBar } from "../src/factoryProgressView.tsx"

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
})

test("renders the active task count as a progress bar", async () => {
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ slug: "0001-progress", phase: "running", completed: 3, total: 8 }}
        accent="#57a3ff"
      />
    ),
    { width: 60, height: 3 },
  )
  await setup.renderOnce()

  expect(setup.captureCharFrame()).toContain("Makina ███░░░░░░░ 3/8 tasks")
})
