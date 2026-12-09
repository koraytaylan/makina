/** The sentence about host configuration, and which role packets carry it exactly once. */

import { describe, expect, test } from "bun:test"
import { PLANNING_BRANCH_PREFIX } from "../src/checkpoint.ts"
import { HOST_CONFIGURATION_NAMES } from "../src/hostConfigurationPaths.ts"
import {
  discoveryPrompt,
  packetPrompt,
  planAuthorPrompt,
  planningReviewPrompt,
} from "../src/planningPrompts.ts"
import type { PlanningRecord } from "../src/planningTypes.ts"
import {
  architectTakeoverPacket,
  developBriefPacket,
  developerFailurePacket,
  gateCorrectionPacket,
} from "../src/prompts.ts"
import { taskPlanAmendmentPacket } from "../src/promptsAmendment.ts"
import { consultationPacket } from "../src/promptsConsult.ts"
import {
  planGateCorrectionPacket,
  planGateCorrectionReviewPacket,
} from "../src/promptsCorrection.ts"
import { feedbackReviewPacket, feedbackRoundPacket } from "../src/promptsFeedback.ts"
import {
  resolveConflictPacket,
  reviewBriefPacket,
  taskReviewPacket,
  taskScopePacket,
} from "../src/promptsIntegration.ts"
import { draftRepairPacket, repairPacket } from "../src/promptsRepair.ts"
import { hostConfigurationRule } from "../src/promptsRules.ts"
import { input, instructions, plan, task } from "./promptsFixture.ts"

/** The names of the list as the sentence quotes them. */
const NAMES = HOST_CONFIGURATION_NAMES.map((name) => `\`${name}\``).join(", ")

/** A planning record with the fields the prompts read; only prompt text is checked. */
const RECORD: PlanningRecord = {
  branch: `${PLANNING_BRANCH_PREFIX}fixture`,
  root: "/fixture",
  directory: "/fixture",
  baseBranch: "main",
  baseOid: "0",
  plans: [],
}

/** The review packet input of the fixture task. */
const review = {
  plan,
  task,
  diff: "",
  instructions,
  root: "/repo/task",
  toolCalling: "code-mode" as const,
}

/** The task review packet input, with its host evidence. */
const taskReview = { ...review, evidence: "gates passed" }

/** The correction packets' input. */
const correction = {
  plan,
  root: "/repo/plan",
  toolCalling: "code-mode" as const,
  failures: [{ name: "lint", command: "bun run lint", output: "failed" }],
}

/** The feedback packets' input. */
const feedback = {
  plan,
  root: "/repo/plan",
  toolCalling: "code-mode" as const,
  request: "pull request https://example.test/pull/1",
  notes: [],
}

/** The conflict packet as the host sends it: the conflict, then the task's brief for the task's current owner. */
function conflictTurn(brief: string): string {
  return `${resolveConflictPacket(["src/a.ts"], "/repo/task")}\n\n${brief}`
}

/** Every first packet that gives a role a checkout it may change, by role. */
const CHANGING: ReadonlyArray<readonly [string, string]> = [
  ["developer", developBriefPacket(input)],
  ["architect taking over a task", architectTakeoverPacket(input)],
  ["conflict worker (developer)", conflictTurn(developBriefPacket(input))],
  ["conflict worker (architect)", conflictTurn(architectTakeoverPacket(input))],
  ["plan gate correction architect", planGateCorrectionPacket(correction, undefined)],
  ["feedback round architect", feedbackRoundPacket(feedback, undefined)],
  [
    "plan amendment architect",
    taskPlanAmendmentPacket({
      planRelPath: plan.relPath,
      taskId: task.id,
      taskWorktree: "/repo/task",
      evidence: "the contract contradicts itself",
      authorizationPath: "/plan/AUTHORIZATION.md",
    }),
  ],
  [
    "repair architect and repair reviewer",
    repairPacket({ root: "/repo", instructions: "", toolCalling: "code-mode" }),
  ],
  [
    "repair of an unapproved batch",
    draftRepairPacket({ record: { ...RECORD, plans: [] }, toolCalling: "code-mode" }),
  ],
  [
    "planning author",
    planAuthorPrompt(RECORD, { slug: "one", objective: "x", dependsOn: [] }, "", {
      toolCalling: "code-mode",
      gates: [],
    }),
  ],
  ["task packet author", packetPrompt("one", "0101-x.md", "brief", "code-mode")],
]

/** Every first packet that gives a role a checkout it may only read, by role. */
const READING: ReadonlyArray<readonly [string, string]> = [
  ["task reviewer, whole change", taskReviewPacket(taskReview)],
  [
    "task reviewer, one scope",
    taskScopePacket(taskReview, { id: "s1", description: "a.ts lines 1-9", material: "" }),
  ],
  ["task reviewer, brief", reviewBriefPacket(review)],
  ["plan gate correction reviewer", planGateCorrectionReviewPacket(correction, "diff")],
  ["feedback round reviewer", feedbackReviewPacket(feedback, "diff")],
  [
    "failure consultation architect",
    consultationPacket({ taskId: "t", worktree: "/repo/task", brief: "b", history: "h" }),
  ],
  ["discovery architect", discoveryPrompt("ship it", [])],
  [
    "plan reviewer",
    planningReviewPrompt(RECORD, "code-mode", {
      plan: { slug: "one", objective: "x", dependsOn: [] },
    }),
  ],
  ["integration reviewer", planningReviewPrompt(RECORD, "code-mode")],
]

/** Packets of a later turn in a session that already holds the sentence from its first packet. */
const FOLLOW_UPS: ReadonlyArray<readonly [string, string]> = [
  ["developer failure report", developerFailurePacket("evidence")],
  ["gate correction", gateCorrectionPacket("evidence", "/repo/task", "code-mode", false)],
]

describe("the sentence about host configuration", () => {
  test("is one spelling in two forms, and both name every protected name from the list", () => {
    expect(hostConfigurationRule()).toBe(
      `- Host configuration in your checkout (${NAMES}, at any depth) is never yours to create, change, remove or rename: a person makes that change. Your shell may show empty, read-only entries of those names at the checkout's root; the host put them there, so leave them and do not report them.`,
    )
    expect(hostConfigurationRule(true)).toBe(
      `- Your shell may show empty, read-only entries named like host configuration (${NAMES}) at the checkout's root; the host put them there and they are no part of the work you read, so do not report them.`,
    )
  })

  test.each(CHANGING)(
    "a role that may change its checkout is told once, in %s",
    (_role, packet) => {
      expect(packet.split(hostConfigurationRule())).toHaveLength(2)
      expect(packet.split(hostConfigurationRule(true))).toHaveLength(1)
    },
  )

  test.each(READING)("a role that only reads its checkout is told once, in %s", (_role, packet) => {
    expect(packet.split(hostConfigurationRule(true))).toHaveLength(2)
    expect(packet.split(hostConfigurationRule())).toHaveLength(1)
  })

  test.each(FOLLOW_UPS)(
    "a later turn of the same session does not repeat it: %s",
    (_turn, packet) => {
      expect(packet).not.toContain("host configuration")
      expect(packet).not.toContain("Host configuration")
    },
  )
})
