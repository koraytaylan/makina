import { describe, expect, test } from "bun:test"
import {
  architectTakeoverPacket,
  developBriefPacket,
  developerFailurePacket,
  gateCorrectionPacket,
} from "../src/prompts.ts"
import {
  integrationFixPacket,
  resolveConflictPacket,
  reviewBriefPacket,
} from "../src/promptsIntegration.ts"
import { repairPacket } from "../src/promptsRepair.ts"
import { finding, input, instructions, packets, plan, task } from "./promptsFixture.ts"

/** The generic frozen-record reference, rooted at the review root or the task worktree. */
const FROZEN_RECORDS_LINE =
  /- Frozen records: any other records under \/repo(?:\/task)?\/docs\/plans\/0001-add-proof that this task's packet cites \(read when present\)/u

test("task developers and reviewers receive the approved plan and frozen-record paths", () => {
  for (const packet of [developBriefPacket(input), packets.task]) {
    expect(packet).toContain("/docs/plans/0001-add-proof/PLAN.md")
    expect(packet).toContain("/docs/plans/0001-add-proof/ARCHITECTURE.md")
    expect(packet).toMatch(FROZEN_RECORDS_LINE)
    expect(packet).not.toContain("API-CONTRACTS.json")
    expect(packet).toContain("authoritative contract")
  }
})

test("developer plan records and instruction references resolve under the task worktree", () => {
  const developer = developBriefPacket({
    ...input,
    instructions: { agreements: [], readmes: ["/repo/task/src/README.md"] },
  })
  expect(developer).toContain("/repo/task/docs/plans/0001-add-proof/PLAN.md")
  expect(developer).toContain("/repo/task/docs/plans/0001-add-proof/AUTHORIZATION.md")
  expect(developer).not.toContain("- Plan: /repo/docs/plans/")
  expect(developer).toContain("do not read unless needed): src/README.md")
})

test("repair agents keep local usernames out of document paths", () => {
  const packet = repairPacket({ root: "/repo", instructions: "", toolCalling: "code-mode" })
  expect(packet).toContain("prefer repository-relative paths")
  expect(packet).toContain("abbreviate the home directory as ~")
  expect(packet).toContain("keep actual filesystem/tool paths unchanged")
})

test("repair agents may add only a non-gated implementation task, and only when the request authorizes it", () => {
  const packet = repairPacket({ root: "/repo", instructions: "", toolCalling: "code-mode" })
  expect(packet).toContain(
    "add gated or externally owned/verification-only tasks, remove dependencies",
  )
  expect(packet).toContain(
    "the one addition allowed is a non-gated implementation task, with a dependency of the blocked task on it, when the repair request authorizes it",
  )
})

test("developers report actionable failures and architects take over without redelegation", () => {
  const developer = developBriefPacket(input)
  expect(developer).toContain("reason, and failed")
  expect(developer).toContain("a nonempty list of approaches and commands tried")
  expect(developer).toContain("If blocked or unsuccessful, use FAILED")
  expect(developer).toContain("never end your turn with a promise to report later")
  expect(developer).toContain("finish related edits before requesting the focused task proof")
  expect(developer).toContain("You have NO raw shell access")
  expect(developer).toContain(
    "run makina_verify with all=true once and fix every failure your own files cause",
  )
  expect(developer).toContain("A check that fails for a cause outside your touches is not yours")
  expect(developer).toContain("do not deliberate")
  expect(developer).toContain("stop at once and report FAILED")
  expect(developer).toContain("returns any failure that is yours in this conversation")
  expect(developer).not.toContain("deferred")
  const architect = architectTakeoverPacket(input)
  expect(architect).toContain("Address this task yourself")
  expect(architect).toContain("do not merely advise, return it to a developer, or spawn agents")
  expect(architect).toContain(task.body)
  expect(architect).toContain("/repo/task")
  expect(architect).toContain("Do NOT run any git command that writes")
  expect(architect).toContain("Architect exemption")
  expect(architect).toContain("heavy/full suites")
  // Configured gates run through the host, which awaits and reuses them, never as shell copies.
  expect(architect).toContain("never by retyping its command in shell")
  expect(architect).toContain("never start a background process")
  expect(architect).toContain("never use sleep-based polling")
  expect(architect).not.toContain("Raw shell execution is denied")
  // Both ownership variants continue into one sentence naming the worktree.
  expect(architect).toContain("developer retries, running in the task worktree: /repo/task")
  const assigned = architectTakeoverPacket({ ...input, task: { ...task, role: "architect" } })
  expect(assigned).toContain(
    "not exhausted developer retries, running in the task worktree: /repo/task",
  )
  // Each role's authority line names the checks its makina_verify session exposes.
  expect(developer).toContain("Every check this task is accepted against:")
  expect(developer).not.toContain("Configured gates available through makina_verify")
  expect(architect).toContain("Configured gates available through makina_verify:")
  expect(architect).not.toContain("Every check this task is accepted against")
  const gate = { name: "full", command: "bun run test" }
  expect(architectTakeoverPacket({ ...input, checks: [gate] })).toContain(
    `Configured gates available through makina_verify: ${JSON.stringify([gate])}`,
  )
  const diagnosis = developerFailurePacket("proof -> exit 1, missing input")
  expect(diagnosis).toContain("proof -> exit 1, missing input")
  expect(diagnosis).toContain("without editing, running commands, or spawning agents")
  expect(diagnosis).toContain("report back to the task orchestrator")
})

test("a plan blocker is bounded to what no in-touches design can meet, for developers and architects", () => {
  // What the contract leaves open (helpers, constructors, encodings) is the role's to decide.
  for (const packet of [developBriefPacket(input), architectTakeoverPacket(input)]) {
    expect(packet).toContain(
      "A plan blocker means no implementation inside your touches meets every frozen signature and the Done when",
    )
    expect(packet).toContain("what the contract leaves open is yours to decide, not a blocker")
    expect(packet).toContain(
      "A second API is a replacement or duplicate of a frozen signature, never what one needs beneath it",
    )
    expect(packet).toContain("Before claiming a plan blocker, try the closest in-touches design")
  }
})

test("a host that drives its own stages names no coordinator as the reader of a role's report", () => {
  const diagnosis = developerFailurePacket("proof -> exit 1", { drivesStages: true })
  expect(diagnosis).toContain("report back to the host without editing")
  expect(diagnosis).not.toContain("orchestrator")
  const repair = { root: "/repo", instructions: "", toolCalling: "direct" as const }
  expect(repairPacket(repair)).toContain("Return feedback to the invoking coordinator with")
  const driven = repairPacket({ ...repair, drivesStages: true })
  expect(driven).toContain("Return feedback to the host with")
  expect(driven).toContain("the host will update the user")
  expect(driven).not.toContain("coordinator")
})

describe("role execution authority", () => {
  test("only shell-capable architects are told to preserve variables in their own commands", () => {
    expect(packets.integration).toContain(
      "preserve these variables in every command and subprocess",
    )
    for (const packet of [packets.task, developBriefPacket(input)]) {
      expect(packet).not.toContain("preserve these variables in every command and subprocess")
      expect(packet).toContain("for its own check execution")
    }
  })

  test("read-only task reviewers receive no implementation or edit instructions", () => {
    expect(packets.task).not.toContain("edit tools for implementation")
    expect(packets.task).not.toContain("Finish related edits")
    expect(packets.task).toContain("never modify the working tree")
    expect(developBriefPacket(input)).toContain("edit tools for implementation")
  })
})

/** The phrase every reply-format instruction in a role packet begins with. */
const REPLY_INSTRUCTION = "Reply with"
/** Segments produced by splitting text that contains exactly one reply instruction. */
const SINGLE_INSTRUCTION_PARTS = 2

describe("conflict resolution packet", () => {
  test("defers its reply format to the appended developer report contract", () => {
    const conflict = resolveConflictPacket(["src/a.ts", "src/b.ts"], "/work/task")
    expect(conflict).toContain("- src/a.ts\n- src/b.ts")
    expect(conflict).not.toContain(REPLY_INSTRUCTION)
    expect(conflict).toContain("implementation report's summary")
    const combined = `${conflict}\n\n${developBriefPacket(input)}`
    expect(combined.split(REPLY_INSTRUCTION)).toHaveLength(SINGLE_INSTRUCTION_PARTS)
    expect(combined).toContain("Reply with ONLY one fenced JSON object")
  })
})

test("developer packets confine edits to exact touches and forbid background waiting", () => {
  const developer = developBriefPacket(input)
  expect(developer).toContain("Your edits are limited to the exact files in `touches`")
  expect(developer).toContain("never start a background process")
  expect(developer).toContain("never use sleep-based polling")
  expect(developer).toContain("never end your turn with a promise to report later")
  expect(developer).not.toContain("The `touches` list is a hint, not a limit")
})

test("every factory role packet asks for batched independent lookups, and repair keeps to the repository", () => {
  const roles = [
    developBriefPacket(input),
    architectTakeoverPacket(input),
    packets.task,
    packets.integration,
    repairPacket({ root: "/repo", instructions: "", toolCalling: "code-mode" }),
  ]
  for (const packet of roles) {
    expect(packet).toContain("parallel tool calls in one step")
  }
  expect(repairPacket({ root: "/repo", instructions: "", toolCalling: "code-mode" })).toContain(
    "do not read the Makina plugin's or the host application's own source",
  )
})

/** The Code Mode calling rule's opening, which every Code Mode role packet states once and no direct one states. */
const CODE_MODE_CALL_RULE = "Code Mode runs your `execute` code as a script"

test("every Code Mode role packet tells the model to call tools at the top level, never in an uncalled main()", () => {
  const roles = [
    developBriefPacket(input),
    architectTakeoverPacket(input),
    packets.task,
    packets.integration,
    repairPacket({ root: "/repo", instructions: "", toolCalling: "code-mode" }),
  ]
  for (const packet of roles) {
    expect(packet.split(CODE_MODE_CALL_RULE)).toHaveLength(2)
    expect(packet).toContain(
      "an explicit `return await` of the call path the catalog gives (for makina_verify",
    )
    expect(packet).not.toContain("tools.makina.")
    expect(packet).toContain(
      "a declared `main()` that nothing calls runs no tool and returns `null`",
    )
    expect(packet).toContain(
      "never repeat it unchanged or poll files to see whether it took effect",
    )
  }
  const direct = { ...input, toolCalling: "direct" as const }
  for (const packet of [
    developBriefPacket(direct),
    architectTakeoverPacket(direct),
    repairPacket({ root: "/repo", instructions: "", toolCalling: "direct" }),
  ]) {
    expect(packet).not.toContain(CODE_MODE_CALL_RULE)
  }
})

test("every factory role packet states its checkout-only scope once", () => {
  const scope = "You reach only your own checkout"
  const roles = [
    developBriefPacket(input),
    architectTakeoverPacket(input),
    packets.task,
    packets.integration,
    repairPacket({ root: "/repo", instructions: "", toolCalling: "code-mode" }),
  ]
  for (const packet of roles) {
    expect(packet.split(scope)).toHaveLength(2)
  }
})

test("a developer packet names its live check catalog, so it never asks for a listing step", () => {
  const gate = { name: "proof", command: "true" }
  const developer = developBriefPacket({ ...input, checks: [gate] })
  expect(developer).toContain("This is the live catalog, so do not spend a step listing it again")
  expect(developer).not.toContain("List the live catalog")
  expect(packets.task).toContain("list them once with")
})

test("a developer's gate correction has no open-ended verify loop and stops at what it cannot fix", () => {
  const developer = gateCorrectionPacket("proof -> exit 1", "/repo/task", "code-mode", false)
  expect(developer).toContain("run makina_verify with all=true once your edits are done")
  expect(developer).toContain("such as a file outside your touches, stop and report FAILED")
  expect(developer).not.toContain("until every check passes")
})

test("code-mode packets name the core tools they call (verify, repair, implement, validate_plan) by permission", () => {
  expect(developBriefPacket(input)).toContain("run makina_verify with all=true")
  expect(gateCorrectionPacket("proof -> exit 1", "/repo/task", "code-mode", true)).toContain(
    "run makina_verify with all=true until every check passes",
  )
  const repair = repairPacket({ root: "/repo", instructions: "", toolCalling: "code-mode" })
  expect(repair).toContain("use makina_repair with the named plan to recover the saved baseline")
  expect(repair).toContain("use makina_validate_plan for an executable-format plan")
  expect(repair).toContain("do not call makina_implement,")
})

test("a task reviewer is told a repo-wide gate its packet names is met at integration, never a finding", () => {
  const review = reviewBriefPacket({
    plan,
    task,
    diff: "",
    instructions,
    root: "/repo",
    toolCalling: "code-mode",
  })
  expect(review).toContain("is met by that integration run")
  expect(review).toContain("its having no evidence for this checkout is never a finding")
})

test("direct-host packets name the core tools they call (verify, repair, implement, validate_plan) by bare MCP name and never by permission name", () => {
  const direct = { ...input, toolCalling: "direct" as const }
  const developer = developBriefPacket(direct)
  expect(developer).toContain("run verify with all=true once and fix every failure")
  expect(developer).toContain("use verify to request its focused check while iterating")
  const architect = architectTakeoverPacket(direct)
  expect(architect).toContain("request any configured gate with verify")
  expect(gateCorrectionPacket("proof -> exit 1", "/repo/task", "direct", true)).toContain(
    "run verify with all=true until every check passes",
  )
  const review = reviewBriefPacket({
    plan,
    task,
    diff: "",
    instructions,
    root: "/repo",
    toolCalling: "direct",
  })
  expect(review).toContain("request named verify checks only")
  expect(integrationFixPacket([finding], 1, "/repo", "direct")).toContain(
    "run the proof through verify",
  )
  const repair = repairPacket({ root: "/repo", instructions: "", toolCalling: "direct" })
  expect(repair).toContain("use repair with the named plan to recover the saved baseline")
  expect(repair).toContain("use validate_plan for an executable-format plan")
  expect(repair).toContain("do not call implement,")
  for (const packet of [developer, architect, review, repair]) {
    expect(packet).not.toContain("makina_")
  }
})
