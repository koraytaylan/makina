import { expect, test } from "bun:test"
import { repairOrchestration, repairSpawnNotice } from "../src/repairOrchestration.ts"
import type { TaskProgress } from "../src/taskOrchestratorTypes.ts"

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
  expect(protocol).not.toContain("Code Mode runs your `execute` code")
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
  expect(protocol).toContain("Code Mode runs your `execute` code as a script")
})

test("the spawn notice names the Code Mode repair feedback tool, and the direct host is refused rather than given a tool it lacks", () => {
  expect(() => repairSpawnNotice("child-1", "direct")).toThrow(
    "refused: this host has no repair feedback channel, so no repair orchestrator can be spawned here",
  )
  expect(repairSpawnNotice("child-1", "code-mode")).toContain(
    "then call makina_repair_feedback exactly once.",
  )
})
