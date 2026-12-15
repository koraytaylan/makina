import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { TaskCardEvent } from "../src/factoryTypes.ts"
import { RepairAgents } from "../src/repairAgent.ts"
import { repairStageReport, reportRepairTerminal } from "../src/repairCard.ts"
import { REPAIR_CARD } from "../src/taskStages.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-repair-card-")

test("repairStageReport resolves the target plan dynamically once targets settle", () => {
  const events: TaskCardEvent[] = []
  const run: {
    root: string
    targets?: string[]
    models?: { architect: string }
    cardSettled?: boolean
  } = { root: "/repo" }
  const report = repairStageReport({ onTaskStage: (event) => events.push(event) }, run)
  report?.("setup", "waiting")
  expect(events).toEqual([])
  run.targets = ["0001-a"]
  run.models = { architect: "provider/arch" }
  report?.("setup", "reading toolchains")
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({
    plan: "0001-a",
    task: REPAIR_CARD,
    stage: "setup",
    note: "reading toolchains",
    model: "provider/arch",
  })
  reportRepairTerminal({ onTaskStage: (event) => events.push(event) }, run, "failed", "refused")
  reportRepairTerminal({ onTaskStage: (event) => events.push(event) }, run, "stopped", "later")
  expect(events.map((event) => "stage" in event && event.stage)).toEqual(["setup", "failed"])
})

test("RepairAgents emits terminal failed when admission fails after scope is set", async () => {
  const root = await scratch()
  await writeFile(join(root, ".git"), "")
  const events: TaskCardEvent[] = []
  const agents = new RepairAgents(
    {
      api: {
        create: () => Promise.reject(new Error("unused")),
        prompt: () => Promise.reject(new Error("unused")),
        context: () => Promise.resolve([]),
        wait: () => Promise.resolve(),
        interrupt: () => Promise.resolve(),
        remove: () => Promise.resolve(),
        synthetic: () => Promise.resolve(),
      } as never,
      modelExists: () => Promise.resolve(false),
      toolCalling: "code-mode",
      onTaskStage: (event) => events.push(event),
    },
    {
      checkpoint: () => undefined,
      checkpointRoot: root,
    } as never,
  )
  await expect(
    agents.repairAutomatically(root, "parent-1", "repair 0001-a", {
      signal: new AbortController().signal,
      scope: ["0001-a"],
    }),
  ).rejects.toThrow()
  const stages = events
    .filter((event): event is Extract<TaskCardEvent, { stage: string }> => "stage" in event)
    .map((event) => event.stage)
  expect(stages).toContain("setup")
  expect(stages.at(-1)).toBe("failed")
  await agents.dispose()
})
