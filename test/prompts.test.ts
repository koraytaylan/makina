import { describe, expect, test } from "bun:test"
import {
  architectTakeoverPacket,
  authorPacket,
  criticMandate,
  developBriefPacket,
  developerFailurePacket,
  integrationBriefPacket,
  repairPacket,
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
  task: reviewBriefPacket({ plan, task, diff: "", instructions, root: "/repo" }),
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

const authoring = authorPacket({
  root: "/repo",
  objective: "Add independently provable features",
  existingPlans: [],
  stagedDrafts: [],
  nextNumber: "0001",
  draftsDir: "/drafts",
})

test("task developers and reviewers receive the approved plan and frozen-record paths", () => {
  for (const packet of [developBriefPacket(input), packets.task]) {
    expect(packet).toContain("/repo/docs/plans/0001-add-proof/PLAN.md")
    expect(packet).toContain("/repo/docs/plans/0001-add-proof/ARCHITECTURE.md")
    expect(packet).toContain("API-CONTRACTS.json")
    expect(packet).toContain("authoritative contract")
  }
})

test("integration review treats a recorded owner authorization as approved plan context", () => {
  expect(packets.integration).toContain("AUTHORIZATION.md")
  expect(packets.integration).toContain("Owner-authorized")
  expect(packets.integration).toContain("supersedes the earlier criterion")
  expect(packets.integration).toContain("Do not report the amendment itself as a finding")
})

test("plan authors and repair agents keep local usernames out of document paths", () => {
  for (const packet of [authoring, repairPacket({ root: "/repo", instructions: "" })]) {
    expect(packet).toContain("prefer repository-relative paths")
    expect(packet).toContain("abbreviate the home directory as ~")
    expect(packet).toContain("keep actual filesystem/tool paths unchanged")
  }
})

describe("plan task breakdown contract", () => {
  test.each([
    ["author", authoring],
    ["outline critic", criticMandate("outline", "outline material")],
    ["packet critic", criticMandate("packets", "packet material")],
    ["closure critic", criticMandate("closure", "complete draft")],
  ])("%s requires single-outcome junior packets and uncapped safe parallelism", (_name, packet) => {
    expect(packet).toContain("Every task must achieve exactly one outcome")
    expect(packet).toContain("split independently achievable outcomes into separate tasks")
    expect(packet).toContain(
      "Keep implementation and the tests needed to prove that same outcome together",
    )
    expect(packet).toContain(
      "a junior engineer can finish it from the document alone in 15-30 minutes",
    )
    expect(packet).toContain("no unresolved design decisions")
    expect(packet).toContain("Maximize the number of independently runnable tasks")
    expect(packet).toContain("Use depends_on only for a genuine prerequisite")
    expect(packet).toContain("no convenience ordering, arbitrary waves")
    expect(packet).toContain("without weakening correctness, inventing busywork")
    expect(packet).toContain("Explain each dependency's necessity")
    expect(packet).toContain("Do not cap task count, fan-out, or wave width")
    expect(packet).toContain("do not shape the breakdown around configured concurrency")
    expect(packet).toContain("the user can limit execution concurrency separately")
    expect(packet.toLowerCase()).toContain("reject")
  })

  test("the author relays semantic requirements to independent reviewers before acceptance", () => {
    expect(authoring).toContain(
      "Give these requirements to every outline, packet, and final plan reviewer",
    )
    expect(authoring).toContain("Reviewers must reject bundled outcomes")
    expect(authoring).toContain("fix them before acceptance")
    expect(authoring).toContain(
      "Validator success alone does not establish these semantic properties",
    )
    expect(criticMandate("closure", "complete draft")).toContain(
      "Reject unless every task is junior-friendly and single-outcome",
    )
  })
})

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

  test("ordinary reviewers remain restricted while integration architects can broaden diagnostics", () => {
    expect(packets.task).toContain("Raw shell execution is denied")
    expect(packets.task).toContain("reviewers consume host evidence")
    expect(packets.integration).toContain("Architect exemption")
    expect(packets.integration).not.toContain("Raw shell execution is denied")
    expect(packets.integration).toContain("no plugin-imposed tool-permission restrictions apply")
  })
})

test("developers report actionable failures and architects take over without redelegation", () => {
  const developer = developBriefPacket(input)
  expect(developer).toContain("reason, and failed")
  expect(developer).toContain("a nonempty list of approaches and commands tried")
  expect(developer).toContain("If blocked or unsuccessful, use FAILED")
  expect(developer).toContain("never end your turn with a promise to report later")
  expect(developer).toContain("Finish related edits before requesting the focused task proof")
  expect(developer).toContain("You have NO raw shell access")
  expect(developer).toContain("Group/full checks are deferred to host integration")
  expect(developer).toContain("explicitly pending host execution")
  const architect = architectTakeoverPacket(input)
  expect(architect).toContain("Address this task yourself")
  expect(architect).toContain("do not merely advise, return it to a developer, or spawn agents")
  expect(architect).toContain(task.body)
  expect(architect).toContain("/repo/task")
  expect(architect).toContain("Do NOT run any git command that writes")
  expect(architect).toContain("Architect exemption")
  expect(architect).toContain("heavy/full suites")
  expect(architect).not.toContain("Raw shell execution is denied")
  const diagnosis = developerFailurePacket("proof -> exit 1, missing input")
  expect(diagnosis).toContain("proof -> exit 1, missing input")
  expect(diagnosis).toContain("without editing, running commands, or spawning agents")
})
