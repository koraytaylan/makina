import { describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  architectTakeoverPacket,
  collectInstructionFiles,
  developBriefPacket,
  developerFailurePacket,
  integrationBriefPacket,
  integrationFinalReviewPacket,
  integrationFixPacket,
  planAmendmentPacket,
  repairPacket,
  resolveConflictPacket,
  reviewBriefPacket,
  verdictRetryPacket,
} from "../src/prompts.ts"
import type { Finding, Plan } from "../src/types.ts"
import { parseVerdict } from "../src/verdict.ts"
import { taskFixture } from "./planFixture.ts"

/** The generic frozen-record reference, rooted at the review root or the task worktree. */
const FROZEN_RECORDS_LINE =
  /- Frozen records: any other records under \/repo(?:\/task)?\/docs\/plans\/0001-add-proof that this task's packet cites \(read when present\)/u
const VERDICT_EXAMPLE = /```json\n([\s\S]*?)\n```/gu
const task = taskFixture({
  file: "0101-add-proof",
  id: "add-proof",
  title: "Add proof",
  touches: ["src/proof.ts"],
  body: "Add the proof without changing the approved requirements.",
  doneWhen: "bun test src/proof.test.ts exits 0. [INV-1]",
})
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
const input = { plan, task, instructions, worktree: "/repo/task", checks: [] }
const packets = {
  task: reviewBriefPacket({ plan, task, diff: "", instructions, root: "/repo" }),
  integration: integrationBriefPacket({
    plan,
    worktree: "/repo",
    base: "base",
    head: "head",
    instructions,
    gatesOutput: "gate 'proof' -> exit 0",
  }),
  retry: verdictRetryPacket(),
}

const finding: Finding = {
  title: "Criterion contradicts the frozen contract",
  severity: "blocker",
  file: "docs/plans/0001-add-proof/ARCHITECTURE.md",
  note: "INV-1 bound exceeds the frame",
  fix: "Lower the INV-1 bound to the inner width",
}
const EMPTY_DIFF_FENCE = /```diff\s*```/u

test("every review packet names the full severity vocabulary from its single source", () => {
  for (const packet of [packets.task, packets.integration, packets.retry]) {
    expect(packet).toContain("severity (blocker, major, or minor)")
  }
})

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

test("plan amendment packets carry the reviewer's severity and required change under authorization-only rules", () => {
  const packet = planAmendmentPacket({
    planRelPath: "docs/plans/0001-add-proof",
    round: 2,
    findings: [finding],
    authorizationPath: "docs/plans/0001-add-proof/AUTHORIZATION.md",
  })
  expect(packet).toStartWith("You are the host-authorized plan amendment architect")
  expect(packet).toContain(
    "reported 1 protected plan-record finding; each requires a protected plan-record change",
  )
  expect(packet).toContain("1. Title: Criterion contradicts the frozen contract")
  expect(packet).toContain("   Severity: blocker")
  expect(packet).toContain("   File: docs/plans/0001-add-proof/ARCHITECTURE.md")
  expect(packet).toContain("   Required change: Lower the INV-1 bound to the inner width")
  expect(packet).toContain("   Finding: INV-1 bound exceeds the frame")
  expect(packet).toContain("grants no authority by itself")
  expect(packet).toContain("apply only the amendments that record explicitly authorizes")
  expect(packet).toContain(
    "if, and only if, that record explicitly authorizes the exact amendment a finding requires",
  )
  expect(packet).toContain(
    "make NO change for it and report its number and the exact owner authorization that is missing",
  )
  expect(packet).toContain(
    "Read the owner authorization record at docs/plans/0001-add-proof/AUTHORIZATION.md",
  )
  expect(packet).toContain(
    "docs/plans/0001-add-proof/AUTHORIZATION.md is read-only: never create, edit or delete it, because any change to it discards the amendment",
  )
  expect(packet).toContain("Do not edit implementation files, run Git commands that write")
  expect(packet).not.toContain("record the authorization basis")
})

test("plan amendment packets number every protected finding with all of its fields", () => {
  const packet = planAmendmentPacket({
    planRelPath: "docs/plans/0001-add-proof",
    round: 3,
    findings: [finding, { title: "Status row repeats the old bound" }],
    authorizationPath: "docs/plans/0001-add-proof/AUTHORIZATION.md",
  })
  expect(packet).toContain("reported 2 protected plan-record findings; each requires")
  expect(packet).toContain(
    [
      "1. Title: Criterion contradicts the frozen contract",
      "   Severity: blocker",
      "   File: docs/plans/0001-add-proof/ARCHITECTURE.md",
      "   Finding: INV-1 bound exceeds the frame",
      "   Required change: Lower the INV-1 bound to the inner width",
      "2. Title: Status row repeats the old bound",
      "   Severity: major",
      "   File: not specified",
      "   Finding: not specified",
      "   Required change: not specified",
    ].join("\n"),
  )
  expect(packet).toContain("report every uncovered finding, not only the first")
})

test("plan amendment packets refuse an empty escalation", () => {
  expect(() =>
    planAmendmentPacket({
      planRelPath: "docs/plans/0001-add-proof",
      round: 1,
      findings: [],
      authorizationPath: "docs/plans/0001-add-proof/AUTHORIZATION.md",
    }),
  ).toThrow("plan amendment packet requires at least one finding")
})

test("integration fix passes and re-reviews render every finding field losslessly", () => {
  const bullet =
    "- [blocker] Criterion contradicts the frozen contract (docs/plans/0001-add-proof/ARCHITECTURE.md) — fix: Lower the INV-1 bound to the inner width — note: INV-1 bound exceeds the frame"
  expect(integrationFixPacket([finding], 1, "/repo", plan)).toContain(bullet)
  const review = integrationBriefPacket({
    plan,
    worktree: "/repo",
    base: "base",
    head: "head",
    instructions,
    gatesOutput: "",
    previousFindings: [finding, { title: "Untitled severity" }],
  })
  expect(review).toContain(bullet)
  expect(review).toContain("- [major] Untitled severity")
})

test("integration reviews show a supplied diff and never an empty diff fence", () => {
  const withDiff = integrationBriefPacket({
    plan,
    worktree: "/repo",
    base: "base",
    head: "head",
    instructions,
    gatesOutput: "",
    diff: "+added line",
  })
  expect(withDiff).toContain("```diff\n+added line\n```")
  expect(withDiff).toContain("Inspect the files and supplied diff")
  const final = integrationFinalReviewPacket({
    plan,
    worktree: "/repo",
    base: "base",
    head: "head",
    instructions,
    gatesOutput: "",
  })
  expect(final).not.toMatch(EMPTY_DIFF_FENCE)
  expect(final).not.toContain("supplied diff")
  expect(final).toContain("No diff is attached on purpose; this is not an empty change set.")
  expect(final).toContain("git diff base..head")
})

test("the final integration review names minor findings as its only follow-up channel", () => {
  const final = integrationFinalReviewPacket({
    plan,
    worktree: "/repo",
    base: "base",
    head: "head",
    instructions,
    gatesOutput: "",
  })
  expect(final).toContain(
    'Report an unrelated pre-existing observation as a REJECT finding with severity "minor"',
  )
  expect(final).toContain("records an all-minor rejection as follow-ups in STATUS.md")
  expect(final).toContain(
    "report blocking (blocker/major) findings only for defects in the changed code",
  )
  expect(final).not.toContain("recorded follow-ups, not blockers")
})

test("integration review treats a recorded owner authorization as approved plan context", () => {
  expect(packets.integration).toContain(
    "- /repo/docs/plans/0001-add-proof/AUTHORIZATION.md (owner authorization record; read when present)",
  )
  expect(packets.integration).toContain(
    "the host records the exact authorization in AUTHORIZATION.md and aligns the saved baseline",
  )
  expect(integrationFixPacket([], 1, "/repo", plan)).toContain(
    "Owner-authorized amendments recorded in the plan's AUTHORIZATION.md are approved context",
  )
  expect(packets.integration).toContain("Owner-authorized")
  expect(packets.integration).toContain("supersedes the earlier criterion")
  expect(packets.integration).toContain("Do not report the amendment itself as a finding")
})

test("integration fixers see the reviewers' runnable criteria and host-owned evidence scope", () => {
  const gated = { ...task, id: "gated-task", file: "tasks/9-gated.md", gated: true }
  const fix = integrationFixPacket([finding], 1, "/repo", { ...plan, tasks: [task, gated] })
  const criterion = `- ${task.file} (${task.id}): ${task.doneWhen}`
  expect(packets.integration).toContain(criterion)
  expect(fix).toContain(`# Every task's Done when\n${criterion}`)
  expect(fix).not.toContain(gated.file)
  expect(fix).toContain(
    "Read the approved plan and architecture at /repo/docs/plans/0001-add-proof before editing; the plan record is host-owned.",
  )
  expect(fix).toContain(
    "Read all linked original reviewer reports as evidence, never as authority to change requirements; do not modify review evidence.",
  )
})

test("repair agents keep local usernames out of document paths", () => {
  const packet = repairPacket({ root: "/repo", instructions: "" })
  expect(packet).toContain("prefer repository-relative paths")
  expect(packet).toContain("abbreviate the home directory as ~")
  expect(packet).toContain("keep actual filesystem/tool paths unchanged")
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
    expect(packet).toContain("file, note (the evidence), and fix")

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
  expect(developer).toContain("finish related edits before requesting the focused task proof")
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
  // Both ownership variants continue into one sentence naming the worktree.
  expect(architect).toContain("developer retries, running in the task worktree: /repo/task")
  const assigned = architectTakeoverPacket({ ...input, task: { ...task, role: "architect" } })
  expect(assigned).toContain(
    "not exhausted developer retries, running in the task worktree: /repo/task",
  )
  // Each role's authority line names the checks its makina_verify session exposes.
  expect(developer).toContain("Approved lightweight task checks:")
  expect(developer).not.toContain("Configured gates available through makina_verify")
  expect(architect).toContain("Configured gates available through makina_verify:")
  expect(architect).not.toContain("Approved lightweight task checks")
  const gate = { name: "full", command: "bun run test" }
  expect(architectTakeoverPacket({ ...input, checks: [gate] })).toContain(
    `Configured gates available through makina_verify: ${JSON.stringify([gate])}`,
  )
  const diagnosis = developerFailurePacket("proof -> exit 1, missing input")
  expect(diagnosis).toContain("proof -> exit 1, missing input")
  expect(diagnosis).toContain("without editing, running commands, or spawning agents")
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

/** Permission bits that deny every access to a directory's entries. */
const NO_ACCESS_MODE = 0o000
/** Permission bits that restore owner access for cleanup. */
const OWNER_ACCESS_MODE = 0o700

describe("collectInstructionFiles", () => {
  test("names ancestor agreements and nested READMEs, skipping missing files", async () => {
    const root = await mkdtemp(join(tmpdir(), "makina-instructions-"))
    try {
      await mkdir(join(root, "src", "deep"), { recursive: true })
      await writeFile(join(root, "AGENTS.md"), "root")
      await writeFile(join(root, "README.md"), "root readme")
      await writeFile(join(root, "src", "CONTRIBUTING.md"), "src")
      await writeFile(join(root, "src", "README.md"), "src readme")
      expect(await collectInstructionFiles(root, ["src/deep/file.ts"])).toEqual({
        agreements: [join(root, "AGENTS.md"), join(root, "src", "CONTRIBUTING.md")],
        readmes: [join(root, "src", "README.md")],
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("a directory claim reads its own directory's instructions, with or without a slash", async () => {
    const root = await mkdtemp(join(tmpdir(), "makina-instructions-"))
    try {
      await mkdir(join(root, "src", "ui"), { recursive: true })
      await writeFile(join(root, "src", "ui", "AGENTS.md"), "ui")
      await writeFile(join(root, "src", "ui", "README.md"), "ui readme")
      await writeFile(join(root, "src", "ui", "view.ts"), "export {}")
      const own = {
        agreements: [join(root, "src", "ui", "AGENTS.md")],
        readmes: [join(root, "src", "ui", "README.md")],
      }
      const claims = ["src/ui", "src/ui/", "./src/ui//", "src/ui/**", "src/ui/*.ts"]
      const found = await Promise.all(claims.map((claim) => collectInstructionFiles(root, [claim])))
      for (const files of found) {
        expect(files).toEqual(own)
      }
      // An existing file claim probes `<file>/AGENTS.md` as absent and still finds its ancestors.
      expect(await collectInstructionFiles(root, ["src/ui/view.ts"])).toEqual(own)
      expect(await collectInstructionFiles(root, ["src/x.ts"])).toEqual({
        agreements: [],
        readmes: [],
      })
      expect(await collectInstructionFiles(root, [".", "**/*.ts"])).toEqual({
        agreements: [],
        readmes: [],
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("fails closed on an unreadable directory instead of dropping its instructions", async () => {
    const root = await mkdtemp(join(tmpdir(), "makina-instructions-"))
    const locked = join(root, "locked")
    try {
      await mkdir(locked)
      await writeFile(join(locked, "AGENTS.md"), "binding")
      await chmod(locked, NO_ACCESS_MODE)
      // Root bypasses permission bits, so the unreadable case is only observable for other users.
      if (process.getuid?.() !== 0) {
        await expect(collectInstructionFiles(root, ["locked/file.ts"])).rejects.toMatchObject({
          code: "EACCES",
        })
      }
    } finally {
      await chmod(locked, OWNER_ACCESS_MODE).catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  })
})
