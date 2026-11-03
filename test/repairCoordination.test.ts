import { expect, test } from "bun:test"
import { repairOrchestration, repairSpawnNotice } from "../src/repairAgent.ts"
import type { TaskProgress } from "../src/taskOrchestrator.ts"

const INITIAL: TaskProgress = { stage: "develop", done: false, evidence: "ready" }

test("a direct host's repair orchestrator advances and redirects through the bare task tool", () => {
  const protocol = repairOrchestration({
    toolCalling: "direct",
    original: "repair plan 4",
    packet: "packet",
    targetsNotice: "targets",
    initial: INITIAL,
  })
  expect(protocol).toContain('Call task(action="advance", instructions="focused direction")')
  expect(protocol).toContain('call task(action="architect", instructions=')
  expect(protocol).not.toContain("makina_task")
})

test("a Code Mode repair orchestrator keeps naming the permission-named task tool", () => {
  const protocol = repairOrchestration({
    toolCalling: "code-mode",
    original: "repair plan 4",
    packet: "packet",
    targetsNotice: "targets",
    initial: INITIAL,
  })
  expect(protocol).toContain('Call makina_task(action="advance", instructions="focused direction")')
  expect(protocol).toContain('call makina_task(action="architect", instructions=')
})

test("the spawn notice names the repair feedback tool as the host calls it", () => {
  expect(repairSpawnNotice("child-1", "direct")).toContain(
    "then call repair_feedback exactly once.",
  )
  expect(repairSpawnNotice("child-1", "direct")).not.toContain("makina_repair_feedback")
  expect(repairSpawnNotice("child-1", "code-mode")).toContain(
    "then call makina_repair_feedback exactly once.",
  )
})
