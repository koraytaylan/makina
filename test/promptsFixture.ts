/** Shared role packet fixture: one plan, task, finding and the review packets built from them. */

import {
  integrationBriefPacket,
  reviewBriefPacket,
  verdictRetryPacket,
} from "../src/promptsIntegration.ts"
import type { Finding, Plan } from "../src/types.ts"
import { taskFixture } from "./planFixture.ts"

export const task = taskFixture({
  file: "0101-add-proof",
  id: "add-proof",
  title: "Add proof",
  touches: ["src/proof.ts"],
  body: "Add the proof without changing the approved requirements.",
  doneWhen: "bun test src/proof.test.ts exits 0. [INV-1]",
})
export const plan: Plan = {
  dir: "/repo/docs/plans/0001-add-proof",
  relPath: "docs/plans/0001-add-proof",
  slug: "0001-add-proof",
  dependsOn: [],
  status: "todo",
  scope: "Add proof",
  architecture: "INV-1: the proof passes.",
  tasks: [task],
}
export const instructions = { agreements: [], readmes: [] }
export const input = {
  plan,
  task,
  instructions,
  worktree: "/repo/task",
  checks: [],
  toolCalling: "code-mode" as const,
}
export const packets = {
  task: reviewBriefPacket({
    plan,
    task,
    diff: "",
    instructions,
    root: "/repo",
    toolCalling: "code-mode",
  }),
  integration: integrationBriefPacket({
    plan,
    worktree: "/repo",
    base: "base",
    head: "head",
    instructions,
    gatesOutput: "gate 'proof' -> exit 0",
    toolCalling: "code-mode",
  }),
  retry: verdictRetryPacket(),
}

export const finding: Finding = {
  title: "Criterion contradicts the frozen contract",
  severity: "blocker",
  file: "docs/plans/0001-add-proof/ARCHITECTURE.md",
  note: "INV-1 bound exceeds the frame",
  fix: "Lower the INV-1 bound to the inner width",
}
