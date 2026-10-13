import { describe, expect, test } from "bun:test"
import {
  architectTakeoverPacket,
  developBriefPacket,
  developerFailurePacket,
  integrationBriefPacket,
  reviewBriefPacket,
  verdictRetryPacket,
} from "../src/prompts.ts"
import type { Plan, Task } from "../src/types.ts"
import { parseVerdict } from "../src/verdict.ts"

const VERDICT_EXAMPLE = /```json\n([\s\S]*?)\n```/gu
const task: Task = {
  file: "0101-add-proof",
  id: "add-proof",
  title: "Add proof",
  workstream: "0001",
  kind: "task",
  dependsOn: [],
  gated: false,
  touches: ["src/proof.ts"],
  status: "todo",
  mergedAs: "",
  body: "Add the proof without changing the approved requirements.",
  doneWhen: "bun test src/proof.test.ts exits 0. [INV-1]",
}
const plan: Plan = {
  dir: "/repo/docs/plans/0001-add-proof",
  relPath: "docs/plans/0001-add-proof",
  slug: "0001-add-proof",
  dependsOn: [],
  status: "todo",
  scope: "Add proof",
  architecture: "INV-1: the proof passes.",
  tasks: [task],
}
const instructions = { agreements: [], readmes: [] }
const input = { plan, task, instructions, root: "/repo", worktree: "/repo/task" }
const packets = {
  task: reviewBriefPacket({ task, diff: "", instructions, root: "/repo" }),
  integration: integrationBriefPacket({
    plan,
    root: "/repo",
    worktree: "/repo",
    base: "base",
    head: "head",
    instructions,
    gatesOutput: "gate 'proof' -> exit 0",
  }),
  retry: verdictRetryPacket(),
}

describe("review verdict contract", () => {
  test.each(Object.entries(packets))("%s requires zero-findings acceptance", (_name, packet) => {
    expect(packet).toContain(
      'Use ACCEPT only when there are no unresolved findings, with exactly "findings": [].',
    )
    expect(packet).toContain("Every unresolved finding, including minor findings, requires REJECT.")
    expect(packet).toContain(
      "Do not attach advisory findings to ACCEPT or drop findings to obtain acceptance.",
    )
    expect(packet).toContain("Reply with ONLY one fenced json block, no other text.")

    const examples = [...packet.matchAll(VERDICT_EXAMPLE)].map((match) => parseVerdict(match[1]))
    expect(examples.map((example) => example?.verdict)).toEqual(["ACCEPT", "REJECT"])
    expect(examples[0]?.findings).toEqual([])
    expect(examples[1]?.findings).toEqual([
      {
        title: "...",
        severity: "major",
        file: "path:line",
        note: "evidence",
        fix: "what would close it",
      },
    ])
  })

  test("format retry explicitly preserves unresolved findings", () => {
    expect(packets.retry).toContain("Correct the JSON shape without discarding unresolved findings")
    expect(packets.retry).toContain("if findings remain, the verdict must be REJECT.")
  })

  test.each([packets.task, packets.integration])(
    "reviews bound hours-long proofs and require checkout-specific test evidence",
    (packet) => {
      expect(packet).toContain("bounded, observable foreground command")
      expect(packet).toContain("including hours for approved soak tests")
      expect(packet).toContain("preserve these variables in every command and subprocess")
      expect(packet).toContain("never use sleep-based polling")
      expect(packet).toContain("rather than accepting a zero-test success")
    },
  )
})

test("developers report actionable failures and architects take over without redelegation", () => {
  const developer = developBriefPacket(input)
  expect(developer).toContain("reason, and failed")
  expect(developer).toContain("a nonempty list of approaches and commands tried")
  expect(developer).toContain("If blocked or unsuccessful, use FAILED")
  expect(developer).toContain("never end your turn with a promise to report later")
  expect(developer).toContain("run the task's required proof and instruction-mandated checks once")
  const architect = architectTakeoverPacket(input)
  expect(architect).toContain("Address this task yourself")
  expect(architect).toContain("do not merely advise, return it to a developer, or spawn agents")
  expect(architect).toContain(task.body)
  expect(architect).toContain("/repo/task")
  expect(architect).toContain("Do NOT run any git command that writes")
  const diagnosis = developerFailurePacket("proof -> exit 1, missing input")
  expect(diagnosis).toContain("proof -> exit 1, missing input")
  expect(diagnosis).toContain("without editing, running commands, or spawning agents")
})
