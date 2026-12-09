import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { factoryActivityPath, writeFactoryActivity } from "@makina/core/progress.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { PANE_REQUEST_ARGUMENT, parsePaneModel } from "../src/paneModel.ts"
import { command, repository, textOf } from "./claudeBridgeHarness.ts"
import { RUN_SPAN_MS, startIntegratingRun } from "./claudeLiveRunFixture.ts"

const scratch = scratchDirectories("claude-dashboard-pane-activity-")

test("a live run whose activity snapshot cannot be read shows the cause on its own phase row and leaves the other run's phase", () =>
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
    const model = parsePaneModel(
      textOf(await command(root, MOD_REQUEST_COMMAND_NAME, PANE_REQUEST_ARGUMENT)),
    )
    // The pane lists the newest plan first.
    expect(model?.phases.rows).toHaveLength(2)
    expect(model?.phases.rows[0]).toStartWith(`Activity snapshot unreadable · ${unreadable}: `)
    expect(model?.phases.rows[0]).toContain(root)
    expect(model?.phases.rows[1]).toStartWith(`Final plan gates 1/2 · ${healthy}: `)
  }))
