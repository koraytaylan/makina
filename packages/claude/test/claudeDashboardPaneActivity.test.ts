import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { factoryActivityPath, writeFactoryActivity } from "@makina/core/progress.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { repository } from "./claudeBridgeHarness.ts"
import { engineNow } from "./claudeDashboardPaneFixtures.ts"
import { RUN_SPAN_MS, startIntegratingRun } from "./claudeLiveRunFixture.ts"

const scratch = scratchDirectories("claude-dashboard-pane-activity-")

test("a live run whose activity snapshot cannot be read keeps its own block and leaves the other run's sentence", () =>
  withStateHome("claude-dashboard-pane-activity-", async () => {
    const root = await repository(scratch)
    const healthy = "0001-healthy"
    const unreadable = "0002-unreadable"
    await startIntegratingRun(root, healthy)
    await startIntegratingRun(root, unreadable)
    const now = Date.now()
    await writeFactoryActivity(root, healthy, {
      stage: "gates",
      label: "final plan gates",
      completed: 0,
      total: 2,
      startedAt: now - RUN_SPAN_MS,
      updatedAt: now,
      lastProgressAt: now,
    })
    await mkdir(factoryActivityPath(root, unreadable))
    const { view } = await engineNow(root)
    // The newest plan's block comes first.
    expect(view.blocks.map((block) => block.subject.title)).toEqual([unreadable, healthy])
    expect(view.blocks).toHaveLength(2)
    const [first, second] = view.blocks
    expect(second?.sentence).toBe("Final plan gates 1/2")
    expect(first?.sentence).not.toContain("Final plan gates")
    expect(view.state).toBe("working")
  }))
