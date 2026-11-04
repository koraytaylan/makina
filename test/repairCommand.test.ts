import { afterEach, expect, test } from "bun:test"
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { attemptRecordDirectory } from "../src/attemptRecord.ts"
import { loadCheckpoint, planBranchName, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { REPAIR_COMMAND_NAME } from "../src/commandText.ts"
import { PARENT_ID_KEY, PROVIDER_ID_KEY, SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { repairPacket } from "../src/promptsRepair.ts"
import { namedRepairPlans, repairPermissions } from "../src/repairDriver.ts"
import { planStatusError } from "../src/status.ts"
import {
  readOnlyArchitectRules,
  roleVerification,
  verificationBound,
  verificationShellRestricted,
} from "../src/verification.ts"
import { completeReport, failedReport } from "./developerReport.ts"
import { initTestRepository } from "./execution.ts"
import { ACCEPT_REPAIR, repairHarness } from "./repairHarness.ts"

/** Side effects a repair review architect is denied up front rather than only detected afterwards. */
const REVIEW_DENIED = [
  "edit",
  "subagent",
  "makina_implement",
  "makina_repair",
  "makina_repair_feedback",
  "makina_task",
  "makina_plan",
  "makina_config",
]

/** Nested lifecycle runs a repair architect is denied; makina_repair stays for locked recovery. */
const ARCHITECT_DENIED = ["makina_implement", "makina_repair_feedback", "makina_plan"]

/** Saved tool outputs, the one tree OpenCode lets a checkout-only role read outside its checkout, and all below it. */
const TOOL_OUTPUT_GLOBS = [
  /\/opencode\/tool-output$/u,
  /\/opencode\/tool-output\/\*$/u,
  /\/opencode\/tool-output\/\*\*$/u,
]

/** The checkout-only rules every repair role ends with, as OpenCode receives them. */
const CHECKOUT_ONLY_RULES = [
  { action: "external_directory", resource: "*", effect: "deny" },
  ...TOOL_OUTPUT_GLOBS.map((glob) => ({
    action: "external_directory",
    resource: expect.stringMatching(glob),
    effect: "allow",
  })),
]

/** The exact rules a repair architect must be created with: allow-all, then each lifecycle denial. */
function architectRules() {
  return [
    { action: "*", resource: "*", effect: "allow" },
    ...ARCHITECT_DENIED.map((action) => ({ action, resource: "*", effect: "deny" })),
    ...CHECKOUT_ONLY_RULES,
  ]
}

/** The exact rules a repair review architect must be created with: allow-all, then each denial. */
function reviewRules() {
  return [
    { action: "*", resource: "*", effect: "allow" },
    ...REVIEW_DENIED.map((action) => ({ action, resource: "*", effect: "deny" })),
    ...CHECKOUT_ONLY_RULES,
  ]
}

const cleanups: Array<() => Promise<void>> = []
const EXPECTED_ROLE_TURNS = 3
const DEPENDENCY = "0017-air-view-currents-winds-and-thermals"
const DEPENDENT = "0018-sculpted-aeolia"
const PLAN_PATH = `docs/plans/${DEPENDENCY}`
const LEGACY_STATUS = "# Plan 0017\n\n- **Status:** 📋 Planned.\n"
const TASK = '---\nid: ground\nstatus: planned\nmerged_as: ""\ngated: false\n---\n# Ground\n'
const FAST_RETRIES =
  "[caps]\nagent_retries = 1\nagent_retry_backoff_ms = 1\ndeveloper_retries = 1\nintegration_review_iterations = 1\n"
const REJECT = JSON.stringify({
  verdict: "REJECT",
  findings: [
    {
      title: "Original refusal remains",
      fix: "Recover the stale baseline",
      note: "validation still refuses",
    },
  ],
})

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

async function fixture(options: Parameters<typeof repairHarness>[0] = {}) {
  const h = await repairHarness(options)
  cleanups.push(h.close)
  return h
}

/** The invoking chat's latest local notice, where a refused repair handoff is reported. */
function lastNotice(h: Awaited<ReturnType<typeof fixture>>): string | undefined {
  return h.synthetic.mock.calls.at(-1)?.[0].description
}

test.each(["", `/${REPAIR_COMMAND_NAME}`, REPAIR_COMMAND_NAME, " /MAKINA-REPAIR \n"])(
  "repair %j spawns only an orchestrator and announces the reviewed workflow without blocking",
  async (text) => {
    const h = await fixture({ nested: true })
    await h.invoke(text)
    expect(h.create).toHaveBeenCalledTimes(1)
    expect(h.create.mock.calls[0]?.[0]).toMatchObject({
      [PARENT_ID_KEY]: "invoking-session",
      title: "Repair orchestrator: Makina repair · test/main#high",
      agent: "build",
      model: { [PROVIDER_ID_KEY]: "test", id: "main", variant: "high" },
      location: { directory: h.root },
    })
    expect(h.prompt).toHaveBeenCalledTimes(1)
    expect(h.contextMessages).not.toHaveBeenCalled()
    const coordination = h.prompt.mock.calls[0]?.[0].text
    expect(coordination).toContain("orchestrator has been spawned")
    expect(coordination).not.toContain("developer")
    expect(coordination).toContain("another architect")
    expect(coordination).toContain("architect")
    expect(coordination).toContain("makina_repair_feedback exactly once")
    expect(h.synthetic.mock.calls[0]?.[0].description).toContain(
      "update you based on verified feedback",
    )
    expect(await gitOk(h.root, ["status", "--porcelain"])).toBe("")
  },
)

test("the orchestrator runs repair then independent review architects and relays verified evidence", async () => {
  const h = await fixture()
  await h.invoke("repair plan 4")
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(true)
  expect(result.feedback).toContain("independently verified")
  expect(result.feedback).toContain("git diff --check")
  const created = h.create.mock.calls.map(([input]) => input)
  expect(created.map((input) => input?.title)).toEqual([
    "Repair orchestrator: Makina repair · test/main#high",
    "Architect: Makina repair · test/main#high",
    "Architect review: Makina repair · test/main#high",
  ])
  expect(created.slice(1).every((input) => input?.parentID === "repair-child")).toBe(true)
  expect(created[0]?.permissions).toContainEqual({ action: "shell", resource: "*", effect: "deny" })
  expect(created[0]?.permissions).toContainEqual({
    action: "makina_task",
    resource: "*",
    effect: "allow",
  })
  expect(created[1]?.permissions).toEqual(architectRules())
  expect(created[2]?.permissions).toEqual(reviewRules())
  await Promise.all(
    h.shellEnvironments.map(async (input) => {
      const scratch = input.variables.TMPDIR
      if (!scratch) {
        throw new Error("scratch was not configured")
      }
      await expect(stat(scratch)).rejects.toThrow()
    }),
  )
  expect(JSON.parse((await h.feedback()).content).ok).toBe(false)
})

test("each nested role uses its own model override, without needing an inherited main-chat selection", async () => {
  const h = await fixture()
  h.setInfo({ location: { directory: h.root } })
  await h.configure(
    [
      "[models]",
      'orchestrator = "test/orchestrator"',
      'developer = "test/developer#careful"',
      'reviewer = "test/reviewer"',
      'architect = "test/architect"',
      "",
    ].join("\n"),
  )
  await h.invoke()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  expect(h.create.mock.calls.map(([input]) => input?.model)).toEqual([
    { [PROVIDER_ID_KEY]: "test", id: "orchestrator" },
    { [PROVIDER_ID_KEY]: "test", id: "architect" },
    { [PROVIDER_ID_KEY]: "test", id: "architect" },
  ])
  expect(h.create.mock.calls.map(([input]) => input?.title)).toEqual([
    "Repair orchestrator: Makina repair · test/orchestrator",
    "Architect: Makina repair · test/architect",
    "Architect review: Makina repair · test/architect",
  ])
})

test("repair and review architects execute shell and integration gates without shell restrictions", async () => {
  const h = await fixture()
  await h.configure('[[gates]]\nname = "check"\ncommand = "git diff --check"\n')
  const ids: string[] = []
  h.setProbe(async (id) => {
    ids.push(id)
    expect(verificationShellRestricted(id)).toBe(false)
    expect(roleVerification(id, "check").gates[0]?.command).toBe("git diff --check")
    expect((await h.shell(id, "git diff --check", h.root)).content).toBe("")
    expect((await h.shell(id, "git branch --show-current", h.root)).content.trim()).toBe("main")
  })
  await h.invoke()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  expect(ids).toHaveLength(2)
  expect(ids.every((id) => !verificationBound(id))).toBe(true)
  const [, architect, reviewer] = h.create.mock.calls.map(([input]) => input?.permissions)
  expect(architect).toEqual(architectRules())
  expect(reviewer).toEqual(reviewRules())
})

test("repair architects are denied nested lifecycle runs and review architects every side effect up front", () => {
  const decision = (rules: ReturnType<typeof repairPermissions>, action: string) =>
    rules.findLast(
      (rule) => new Bun.Glob(rule.action).match(action) && new Bun.Glob(rule.resource).match("x"),
    )?.effect
  const reviewer = repairPermissions("reviewer")
  const architect = repairPermissions("architect")
  for (const action of REVIEW_DENIED) {
    expect(decision(reviewer, action)).toBe("deny")
    expect(decision(architect, action)).toBe(
      (ARCHITECT_DENIED.includes(action) && "deny") || "allow",
    )
  }
  for (const action of ["edit", "makina_repair", "shell", "makina_verify"]) {
    expect(decision(architect, action)).toBe("allow")
  }
  for (const action of ["read", "grep", "shell", "makina_verify"]) {
    expect(decision(reviewer, action)).toBe("allow")
  }
})

test("repair review architects share the factory's single read-only architect rule set", () => {
  expect(repairPermissions("reviewer")).toEqual(readOnlyArchitectRules())
})

test.each(["architect", "reviewer"] as const)(
  "%s has no binding tool-permission rule",
  async (role) => {
    const h = await fixture()
    const rules = repairPermissions(role)
    const decision = (candidate: string) =>
      rules.findLast(
        (rule) =>
          new Bun.Glob(rule.action).match("shell") && new Bun.Glob(rule.resource).match(candidate),
      )?.effect
    const head = (await gitOk(h.root, ["rev-parse", "HEAD"])).trim()
    const command = `git merge-base --is-ancestor ${head} HEAD`
    expect(decision(command)).toBe("allow")
    expect(await gitOk(h.root, ["merge-base", "--is-ancestor", head, "HEAD"])).toBe("")
    for (const permitted of [
      "git branch --show-current",
      "git worktree list",
      "git merge",
      "git merge topic",
      "git merge-file a b c",
      "git merge-index helper",
      "git checkout-index -a",
      "git reset --hard",
      "git switch topic",
    ]) {
      expect(decision(permitted)).toBe("allow")
    }
  },
)

test("a refused repair scope is reported and durably recorded with its reason", async () => {
  const h = await fixture({ nested: true })
  await h.invoke("repair plans 50 and onwards")
  expect(lastNotice(h)).toContain("no published plan under docs/plans matches")
  expect(h.create).not.toHaveBeenCalled()
  const directory = attemptRecordDirectory(h.root, "repairs")
  const records = await readdir(directory)
  expect(records).toHaveLength(1)
  const record = JSON.parse(await readFile(join(directory, records[0] ?? ""), "utf8"))
  expect(record).toMatchObject({ phase: "refused" })
  expect(record.detail).toContain("no published plan under docs/plans matches")
})

test.each(["check plan 4 against 17", `/${REPAIR_COMMAND_NAME} check plan 4 against 17`])(
  "repair forwards %j and original attachment offsets to the orchestrator and its workers",
  async (text) => {
    const h = await fixture()
    const original = `${text} @evidence @investigation @reviewer`
    const mention = (name: string) => ({
      start: original.indexOf(name),
      end: original.indexOf(name) + name.length,
      text: name,
    })
    const attachments = {
      files: [{ uri: "file:///evidence.md", mention: mention("@evidence") }],
      skills: [{ id: "investigation", mention: mention("@investigation") }],
      agents: [{ name: "reviewer", mention: mention("@reviewer") }],
    }
    await h.invoke(original, "queue", attachments)
    expect(h.prompt.mock.calls[0]?.[0].delivery).toBe("queue")
    expect(h.prompt.mock.calls[0]?.[0].text).toStartWith(`${original}\n\n`)
    expect(h.prompt.mock.calls[0]?.[0]).toMatchObject(attachments)
    expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
    const delegated = h.prompt.mock.calls.filter(
      ([input]) => input.sessionID !== "invoking-session",
    )
    expect(delegated).toHaveLength(EXPECTED_ROLE_TURNS)
    for (const [input] of delegated) {
      expect(input.text).toStartWith(`${original}\n\n`)
      expect({ ...input }).toMatchObject(attachments)
      for (const attachment of [
        ...attachments.files,
        ...attachments.skills,
        ...attachments.agents,
      ]) {
        expect(input.text.slice(attachment.mention.start, attachment.mention.end)).toBe(
          attachment.mention.text,
        )
      }
    }
  },
)

test("the reviewer validates real repaired records, not just the developer's completion claim", async () => {
  const h = await fixture()
  const path = join(h.root, "docs/plans/0004-target/STATUS.md")
  await mkdir(join(h.root, "docs/plans/0004-target"), { recursive: true })
  await writeFile(path, "stale\n")
  h.setWorker(async (role) => {
    if (role !== "reviewer") {
      await writeFile(path, "repaired\n")
      await gitOk(h.root, ["add", "--", path])
      await gitOk(h.root, ["commit", "-qm", "fix(plan): repair status record"])
      return completeReport("Repaired plan 4 status")
    }
    expect(await readFile(path, "utf8")).toBe("repaired\n")
    await gitOk(h.root, ["diff", "--check"])
    return ACCEPT_REPAIR
  })
  await h.invoke("repair plan 4")
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
})

test("review findings return to a fresh architect with the accumulated evidence", async () => {
  const h = await fixture()
  let reviews = 0
  h.setWorker((role, text) => {
    if (role === "reviewer") {
      const first = reviews === 0
      reviews += 1
      let choice: string
      if (first) {
        choice = REJECT
      } else {
        choice = ACCEPT_REPAIR
      }
      return Promise.resolve(choice)
    }
    if (reviews > 0) {
      expect(text).toContain("Recover the stale baseline")
    }
    return Promise.resolve(completeReport("Repaired the original refusal"))
  })
  await h.invoke()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  expect(h.create.mock.calls.map(([input]) => input?.title)).toEqual([
    "Repair orchestrator: Makina repair · test/main#high",
    "Architect: Makina repair · test/main#high",
    "Architect review: Makina repair · test/main#high",
    "Architect: Makina repair · test/main#high",
    "Architect review: Makina repair · test/main#high",
  ])
})

test("a rejected architect review guides a fresh repair architect and independent review", async () => {
  const h = await fixture()
  let architect = false
  h.setWorker((role, text) => {
    if (role === "architect") {
      if (architect) {
        expect(text).toContain("Original refusal remains")
      }
      architect = true
      expect(text).toContain("perform the repair yourself")
    }
    let choice2: string
    if (role === "reviewer") {
      choice2 = (text.includes("Original refusal remains") && ACCEPT_REPAIR) || REJECT
    } else {
      choice2 = completeReport("Repaired baseline")
    }
    return Promise.resolve(choice2)
  })
  await h.invoke()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  const roles = h.create.mock.calls.map(([input]) => input?.title)
  expect(roles.slice(-2)).toEqual([
    "Architect: Makina repair · test/main#high",
    "Architect review: Makina repair · test/main#high",
  ])
  expect(roles.filter((role) => role === "Developer: Makina repair · test/main#high")).toHaveLength(
    0,
  )
})

test("an orchestrator can request immediate architect takeover for a deadlock, without bypassing review", async () => {
  const h = await fixture()
  await h.configure(["[models]", 'architect = "test/architect#careful"', ""].join("\n"))
  h.deadlock()
  await h.invoke()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  expect(h.create.mock.calls.map(([input]) => input?.title)).toEqual([
    "Repair orchestrator: Makina repair · test/main#high",
    "Architect: Makina repair · test/architect#careful",
    "Architect review: Makina repair · test/architect#careful",
  ])
  expect(h.create.mock.calls[1]?.[0]?.model).toEqual({
    [PROVIDER_ID_KEY]: "test",
    id: "architect",
    variant: "careful",
  })
})

test("failed architect repair exhausts its bounded budget without spawning developers", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  let failures = 0
  h.setWorker((role) => {
    if (role === "architect") {
      failures += 1
      return Promise.resolve(
        failedReport(
          `baseline conflict, attempt ${failures}`,
          ["inspect checkpoint"],
          ["original refusal remains"],
        ),
      )
    }
    let choice3: string
    if (role === "reviewer") {
      choice3 = ACCEPT_REPAIR
    } else {
      choice3 = completeReport("Architect fixed the conflict")
    }
    return Promise.resolve(choice3)
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("baseline conflict")
  expect(h.create.mock.calls.slice(-2).map(([input]) => input?.title)).toEqual([
    "Repair orchestrator: Makina repair · test/main#high",
    "Architect: Makina repair · test/main#high",
  ])
})

test.each(["bare", "fenced", "prose wrapped", "negative test"])(
  "%s proof-bearing independent review can close repair",
  async (kind) => {
    const h = await fixture()
    h.setWorker(async (role) => {
      await gitOk(h.root, ["diff", "--check"])
      if (role !== "reviewer") {
        return completeReport("Recovered baseline with implementation preserved")
      }
      if (kind === "fenced") {
        return `\`\`\`json\n${ACCEPT_REPAIR}\n\`\`\``
      }
      if (kind === "prose wrapped") {
        return `Independent proofs passed.\n\`\`\`json\n${ACCEPT_REPAIR}\n\`\`\`\nReview complete.`
      }
      if (kind === "negative test") {
        const verdict = JSON.parse(ACCEPT_REPAIR)
        verdict.checks.push({
          command: "assert refusal without an active task",
          exitCode: 1,
          expectedExitCode: 1,
          output: "Expected: no active task",
        })
        return JSON.stringify(verdict)
      }
      return ACCEPT_REPAIR
    })
    await h.invoke()
    expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  },
)

test("prose-wrapped architect completion reaches a real independent reviewer within one repair pass", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker((role, text) => {
    if (role === "reviewer") {
      expect(text).toEndWith("never edit, commit, recover lifecycle state, or spawn agents.")
      return Promise.resolve(`Review complete.\n\`\`\`json\n${ACCEPT_REPAIR}\n\`\`\``)
    }
    return Promise.resolve(
      `All verification passed.\n\`\`\`json\n${completeReport("Original refusal cleared")}\n\`\`\``,
    )
  })
  await h.invoke("repair plan 4 and onwards")
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  expect(h.create.mock.calls.map(([input]) => input?.title)).toEqual([
    "Repair orchestrator: Makina repair · test/main#high",
    "Architect: Makina repair · test/main#high",
    "Architect review: Makina repair · test/main#high",
  ])
})

test("malformed completion is corrected once in the same architect session without repeating repair", async () => {
  const h = await fixture()
  let attempts = 0
  h.setWorker((role, text) => {
    if (role === "reviewer") {
      return Promise.resolve(ACCEPT_REPAIR)
    }
    const first = attempts === 0
    attempts += 1
    if (first) {
      return Promise.resolve(
        JSON.stringify({
          status: "COMPLETE",
          summary: "Recovered baseline",
          attempted: ["Recovered baseline"],
        }),
      )
    }
    expect(text).toContain("Invalid repair report")
    expect(text).toContain("status, summary, attempted, reason, and failed")
    expect(text).toContain("Format correction only")
    expect(text).toContain("do not inspect files, call tools, run proofs")
    return Promise.resolve(completeReport("Recovered baseline"))
  })
  await h.invoke()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  expect(h.create.mock.calls.map(([input]) => input?.title)).toEqual([
    "Repair orchestrator: Makina repair · test/main#high",
    "Architect: Makina repair · test/main#high",
    "Architect review: Makina repair · test/main#high",
  ])
})

test("an annotated negative proof is corrected by its original reviewer, not another repair architect", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  let reviewTurns = 0
  const review = JSON.parse(ACCEPT_REPAIR)
  review.checks.push({
    command: "git merge-base --is-ancestor <unlanded> HEAD",
    exitCode: 1,
    output: "",
    note: "silent, exit 1 — intentional negative proof, expectedExitCode=1: implementation is unlanded",
  })
  h.setWorker((role, text) => {
    if (role === "architect") {
      return Promise.resolve(`All proofs are complete: ${completeReport("Run recovered")}`)
    }
    const first = reviewTurns === 0
    reviewTurns += 1
    if (first) {
      return Promise.resolve(JSON.stringify(review))
    }
    expect(text).toContain("Format correction only")
    expect(text).toContain("checks[1]")
    expect(text).toContain("expectedExitCode must be a JSON field")
    review.checks[1].expectedExitCode = 1
    return Promise.resolve(JSON.stringify(review))
  })
  await h.invoke("4 and onwards")
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  expect(h.create.mock.calls.map(([input]) => input?.title)).toEqual([
    "Repair orchestrator: Makina repair · test/main#high",
    "Architect: Makina repair · test/main#high",
    "Architect review: Makina repair · test/main#high",
  ])
  expect(h.prompt.mock.calls.filter(([input]) => input.sessionID === "repair-role-2")).toHaveLength(
    2,
  )
})

test.each(["exit code", "new expectation", "output", "targets", "mutation"])(
  "format correction cannot hide changed %s or restart an audit",
  async (kind) => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    let turns = 0
    const review = JSON.parse(ACCEPT_REPAIR)
    review.checks[0].exitCode = 1
    review.checks[0].output = "required proof failed"
    h.setWorker(async (role) => {
      if (role === "architect") {
        return completeReport("Claimed repair complete")
      }
      const first = turns === 0
      turns += 1
      if (first) {
        return JSON.stringify(review)
      }
      if (kind === "exit code") {
        review.checks[0].exitCode = 0
      }
      if (kind === "new expectation") {
        review.checks[0].expectedExitCode = 1
      }
      if (kind === "output") {
        review.checks[0].output = "expectedExitCode=1"
      }
      if (kind === "targets") {
        review.targets = ["0005-other"]
      }
      if (kind === "mutation") {
        await writeFile(join(h.root, "mutation.txt"), "unauthorized\n")
      }
      return JSON.stringify(review)
    })
    await h.invoke()
    expect(JSON.parse((await h.feedback()).content).ok).toBe(false)
    expect(h.create.mock.calls).toHaveLength(EXPECTED_ROLE_TURNS)
    expect(turns).toBe(2)
  },
)

test.each([undefined, "0"])(
  "a review check with exit code %j is named as schema-invalid, not as a mismatched expectation",
  async (exitCode) => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    const review = JSON.parse(ACCEPT_REPAIR)
    review.checks[0].exitCode = exitCode
    h.setWorker((role) => {
      let choice4: string
      if (role === "architect") {
        choice4 = completeReport("Claimed repair complete")
      } else {
        choice4 = JSON.stringify(review)
      }
      return Promise.resolve(choice4)
    })
    await h.invoke()
    const result = JSON.parse((await h.feedback()).content)
    expect(result.ok).toBe(false)
    expect(result.error).toContain("integer exitCode")
    expect(result.error).not.toContain("different from expectedExitCode")
  },
)

test("persistent invalid reports stop after one format correction instead of three new repair audits", async () => {
  const h = await fixture()
  h.setWorker(() => Promise.resolve('{"status":"COMPLETE"}'))
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Invalid repair report")
  expect(result.error).toContain("The single format correction did not produce a valid report.")
  expect(h.create.mock.calls).toHaveLength(2)
  expect(h.prompt.mock.calls.filter(([input]) => input.sessionID === "repair-role-1")).toHaveLength(
    2,
  )
})

test.each([true, false])(
  "structured attempted proof records require a lossless format correction: %s",
  async (lossless) => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    const report = JSON.parse(completeReport("Run recovered"))
    const proof = {
      verdict: "ACCEPT",
      findings: [],
      targets: ["0004-target"],
      checks: [{ command: "proof", exitCode: 0, output: "" }],
    }
    report.attempted.push(proof)
    let turns = 0
    h.setWorker((role, text) => {
      if (role === "reviewer") {
        return Promise.resolve(ACCEPT_REPAIR)
      }
      const first = turns === 0
      turns += 1
      if (first) {
        return Promise.resolve(JSON.stringify(report))
      }
      expect(text).toContain("serialize that object losslessly as a JSON string")
      let choice5: string
      if (lossless) {
        choice5 = JSON.stringify(proof)
      } else {
        choice5 = "review passed"
      }
      report.attempted[1] = choice5
      return Promise.resolve(JSON.stringify(report))
    })
    await h.invoke()
    expect(JSON.parse((await h.feedback()).content).ok).toBe(lossless)
    expect(h.create.mock.calls).toHaveLength((lossless && EXPECTED_ROLE_TURNS) || 2)
  },
)

test.each([
  "contradictory",
  "malformed",
  "missing proofs",
  "failed proofs",
  "mismatched negative proof",
  "reviewer edits",
  "checkpoint edits",
])("%s review cannot accept a repair, including after architect takeover", async (kind) => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  let reviewerWrites = 0
  if (kind === "checkpoint edits") {
    await mkdir(join(h.root, "docs/plans/0004-target"), { recursive: true })
    await writeFile(join(h.root, "docs/plans/0004-target/STATUS.md"), "target plan\n")
  }
  h.setWorker(async (role) => {
    if (role !== "reviewer") {
      return completeReport("Claimed repair complete")
    }
    if (kind === "contradictory") {
      return REJECT.replace('"REJECT"', '"ACCEPT"')
    }
    if (kind === "malformed") {
      return "All good"
    }
    if (kind === "missing proofs") {
      return '{"verdict":"ACCEPT","findings":[]}'
    }
    if (kind === "failed proofs") {
      return ACCEPT_REPAIR.replace('"exitCode":0', '"exitCode":1')
    }
    if (kind === "mismatched negative proof") {
      return ACCEPT_REPAIR.replace('"exitCode":0', '"exitCode":1,"expectedExitCode":2')
    }
    if (kind === "checkpoint edits") {
      await mkdir(join(h.root, ".makina/factory/0004-target"), { recursive: true })
      reviewerWrites += 1
      await writeFile(
        join(h.root, ".makina/factory/0004-target/state.json"),
        JSON.stringify({ unauthorized: reviewerWrites }),
      )
      return ACCEPT_REPAIR
    }
    reviewerWrites += 1
    await mkdir(join(h.root, "docs/plans"), { recursive: true })
    await writeFile(
      join(h.root, "docs/plans/reviewer-drift.md"),
      `unauthorized reviewer write ${reviewerWrites}\n`,
    )
    return ACCEPT_REPAIR
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("repair remains blocked, not accepted")
  expect(h.create.mock.calls.some(([input]) => String(input?.title).startsWith("Architect:"))).toBe(
    true,
  )
})

test.each([REJECT, '{"verdict":"ACCEPT","findings":[]}'])(
  "review cannot split authoritative decisions and proofs between payloads: %s",
  async (second) => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    h.setWorker((role) => {
      let choice6: string
      if (role === "reviewer") {
        choice6 = `\`\`\`json\n${ACCEPT_REPAIR}\n\`\`\`\n\`\`\`json\n${second}\n\`\`\``
      } else {
        choice6 = completeReport("Claimed repair complete")
      }
      return Promise.resolve(choice6)
    })
    await h.invoke()
    const result = JSON.parse((await h.feedback()).content)
    expect(result.ok).toBe(false)
    expect(result.error).toContain("Invalid independent review report")
  },
)

test("a self-declared orchestrator success cannot replace a terminal host-reviewed result", async () => {
  const h = await fixture()
  h.endEarly("Everything is repaired, trust me")
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("verified terminal state")
  expect(h.create).toHaveBeenCalledTimes(1)
  // The drive confirmed the coordinator finished, so cleanup never finishes it again.
  expect(coordinatorFinishes(h)).toBe(1)
})

test("a driver failure with an unconfirmed coordinator finish retries the finish once", async () => {
  const h = await fixture()
  h.endEarly("Everything is repaired, trust me")
  failCoordinatorInterrupt(h, LOOP_FINISH)
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("verified terminal state")
  expect(result.error).toContain("Task orchestrator cleanup also failed")
  expect(coordinatorFinishes(h)).toBe(RETRIED_FINISH)
})

test("a host baseline recovery failure after a repair rejects it before any reviewer, leaving the saved run unchanged", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  const rewritten = (
    await gitOk(h.root, ["commit-tree", "HEAD^{tree}", "-m", "test: rewritten base"])
  ).trim()
  await saveCheckpoint(h.root, {
    slug: "0004-target",
    planDir: "docs/plans/0004-target",
    baseBranch: "main",
    base: rewritten,
    phase: "stopped",
    planBranch: planBranchName("0004-target"),
    integrationWorktree: join(h.root, ".makina/factory/0004-target/wt/plan"),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    tasks: {},
  })
  const state = await readFile(join(slugDir(h.root, "0004-target"), "state.json"), "utf8")
  await h.invoke("repair repeated checks")
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Host baseline recovery after the repair failed")
  expect(result.error).toContain(`saved base ${rewritten} is no longer an ancestor`)
  expect(
    h.create.mock.calls.some(([input]) => String(input?.title).startsWith("Architect review")),
  ).toBe(false)
  expect(await readFile(join(slugDir(h.root, "0004-target"), "state.json"), "utf8")).toBe(state)
})

test("the host re-pins a repaired run's saved base itself, and ACCEPT still cannot hide an unresolved readiness failure", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  const base = (await gitOk(h.root, ["rev-parse", "HEAD"])).trim()
  await saveCheckpoint(h.root, {
    slug: "0004-target",
    planDir: "docs/plans/0004-target",
    baseBranch: "main",
    base,
    phase: "stopped",
    planBranch: planBranchName("0004-target"),
    integrationWorktree: join(h.root, ".makina/factory/0004-target/wt/plan"),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    tasks: {},
  })
  await writeFile(join(h.root, "cadence.md"), "Document repair only\n")
  await gitOk(h.root, ["add", "--", "cadence.md"])
  await gitOk(h.root, ["commit", "-qm", "fix(plan): update cadence"])
  await h.invoke("repair repeated checks")
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  // The base the repair's own commit advanced is recovered by the host, not left to a role.
  expect(result.error).not.toContain("Implementation cannot resume safely")
  expect((await loadCheckpoint(h.root, "0004-target"))?.base).toBe(
    (await gitOk(h.root, ["rev-parse", "HEAD"])).trim(),
  )
  // The reviewer finished; the host's own readiness proof is what failed.
  expect(result.error).toContain("Host continuation proof failed after independent ACCEPT")
  expect(result.error).toContain("preflight_checks")
  expect(result.error).not.toContain("Role execution failed")
  expect(
    h.create.mock.calls.some(([input]) => String(input?.title).startsWith("Architect review")),
  ).toBe(true)
})

test("repair rejects a review target outside the published plan namespace", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker((role) => {
    let choice7: string
    if (role === "reviewer") {
      choice7 = ACCEPT_REPAIR.replace("0004-target", "../outside")
    } else {
      choice7 = completeReport("Claimed repair complete")
    }
    return Promise.resolve(choice7)
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("no valid targeted-plan proof record")
})

test("repair rejects a nonexistent published target even when independent review claims acceptance", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker((role) => {
    let choice8: string
    if (role === "reviewer") {
      choice8 = ACCEPT_REPAIR.replace("0004-target", "0005-missing")
    } else {
      choice8 = completeReport("Claimed repair complete")
    }
    return Promise.resolve(choice8)
  })
  await h.invoke()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(false)
})

test("review cannot change ignored factory configuration to make admission pass", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker(async (role) => {
    if (role !== "reviewer") {
      return completeReport("Claimed repair complete")
    }
    await writeFile(join(h.root, ".makina/factory.toml"), 'base_branch="other"\n')
    return ACCEPT_REPAIR
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Reviewer changed the repository")
})

test.each(["developer", "reviewer"])(
  "repair cannot accept an unavailable implementation %s model",
  async (role) => {
    const h = await fixture()
    await h.configure(`${FAST_RETRIES}\n[models]\n${role}="test/unavailable"\n`)
    await h.invoke()
    const result = JSON.parse((await h.feedback()).content)
    expect(result.ok).toBe(false)
    expect(result.error).toContain(`factory.toml models.${role}`)
    expect(result.error).toContain("not an available model")
  },
)

test("an early coordinator continuation does not reuse attachment offsets against rewritten text", async () => {
  const h = await fixture()
  h.endEarlyOnce("I stopped before the host reviewed the repair")
  const text = "repair @evidence"
  const files = [
    {
      uri: "file:///evidence.md",
      mention: { start: text.indexOf("@evidence"), end: text.length, text: "@evidence" },
    },
  ]
  await h.invoke(text, "steer", { files })
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  const turns = h.prompt.mock.calls.filter(([input]) => input.sessionID === "repair-child")
  expect(turns).toHaveLength(2)
  expect(turns[0]?.[0].files).toEqual(files)
  expect(turns[1]?.[0].files).toBeUndefined()
  expect(coordinatorFinishes(h)).toBe(1)
})

async function legacyPlan(root: string): Promise<void> {
  await mkdir(join(root, PLAN_PATH, "tasks"), { recursive: true })
  await writeFile(join(root, PLAN_PATH, "SCOPE.md"), "# Approved legacy scope\n")
  await writeFile(join(root, PLAN_PATH, "STATUS.md"), LEGACY_STATUS)
  await writeFile(join(root, PLAN_PATH, "tasks/0101-ground.md"), TASK)
  await writeFile(
    join(root, "docs/plans/STATUS.md"),
    "| Plan | Title | Status | Tasks | Outcome | Status doc |\n| 0017 | Air view | 📋 Planned | 0/1 | — | status |\n",
  )
  await gitOk(root, ["add", "--", "docs/plans"])
  await gitOk(root, ["commit", "-qm", "chore: seed legacy plan"])
}

test("legacy refusal evidence and overlapping user edits are preserved at command admission", async () => {
  const h = await fixture()
  await legacyPlan(h.root)
  const refusal = await planStatusError(h.root, DEPENDENT, [DEPENDENCY])
  expect(refusal).toContain("is not a recognized plan status")
  await writeFile(join(h.root, PLAN_PATH, "STATUS.md"), "---\nstatus: [broken\n---\nuser edit\n")
  await writeFile(join(h.root, "staged.txt"), "user staged work\n")
  await gitOk(h.root, ["add", "--", "staged.txt"])
  const before = await gitOk(h.root, ["status", "--porcelain"])
  const head = await gitOk(h.root, ["rev-parse", "HEAD"])
  await h.invoke(`check why implementing 18 fails: ${refusal}`)
  expect(await gitOk(h.root, ["status", "--porcelain"])).toBe(before)
  expect(await gitOk(h.root, ["rev-parse", "HEAD"])).toBe(head)
  expect(await readFile(join(h.root, PLAN_PATH, "tasks/0101-ground.md"), "utf8")).toBe(TASK)
})

test.each(["non-repository", "missing location", "unavailable model", "missing selection"])(
  "%s refuses before spawning",
  async (kind) => {
    const h = await fixture({ git: kind !== "non-repository" })
    if (kind === "missing location") {
      h.setInfo({})
    }
    if (kind === "unavailable model") {
      h.models.mockResolvedValue({ data: [] })
    }
    if (kind === "missing selection") {
      h.setInfo({ location: { directory: h.root } })
    }
    await h.invoke("audit", "queue")
    expect(h.create).not.toHaveBeenCalled()
    expect(h.prompt).not.toHaveBeenCalled()
    expect(lastNotice(h)).toStartWith("Makina repair handoff failed:")
  },
)

test("only the invoking conversation can await feedback, and duplicate commands do not spawn competitors", async () => {
  const h = await fixture()
  const { promise: started, resolve: ready } = Promise.withResolvers<void>()
  const { promise: release, resolve: proceed } = Promise.withResolvers<void>()
  h.setWorker(async (role, text, signal) => {
    ready()
    await release
    signal.throwIfAborted()
    if (role === "reviewer") {
      return ACCEPT_REPAIR
    }
    return completeReport(`Verified repair: ${text.length}`)
  })
  await h.invoke()
  expect(JSON.parse((await h.feedback("other-session")).content).ok).toBe(false)
  const pending = h.feedback()
  await started
  await h.invoke()
  expect(h.create.mock.calls.map(([input]) => String(input?.title).split(" · ")[0])).toEqual([
    "Repair orchestrator: Makina repair",
    "Architect: Makina repair",
  ])
  expect(lastNotice(h)).toContain("already pending")
  expect(h.interrupt).not.toHaveBeenCalledWith(
    expect.objectContaining({ [SESSION_ID_FIELD]: "repair-child" }),
  )
  proceed()
  expect(JSON.parse((await pending).content).ok).toBe(true)
})

test("an unclaimed coordinator is finished when the command is reissued, never blocking the chat", async () => {
  const h = await fixture()
  await h.invoke()
  expect(h.interrupt).not.toHaveBeenCalled()
  await h.invoke()
  const titles = h.create.mock.calls.map(([input]) => String(input?.title).split(" · ")[0])
  expect(titles).toEqual([
    "Repair orchestrator: Makina repair",
    "Repair orchestrator: Makina repair",
  ])
  const stopped = h.interrupt.mock.calls.map(([input]) => input.sessionID)
  expect(stopped).toEqual(["repair-child"])
  expect(lastNotice(h)).not.toContain("Makina repair handoff failed")
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  const orchestratorTurns = h.prompt.mock.calls.filter(
    ([input]) => input.sessionID === "repair-child",
  )
  expect(orchestratorTurns).toHaveLength(0)
})

test("coordination admission failure and cancellation stop the spawned orchestrator", async () => {
  const h = await fixture()
  h.prompt.mockRejectedValueOnce(new Error("coordination admission failed"))
  await h.invoke()
  expect(lastNotice(h)).toContain("coordination admission failed")
  expect(h.interrupt).toHaveBeenCalled()
  await h.invoke()
  const cancellation = new AbortController()
  cancellation.abort()
  expect(JSON.parse((await h.feedback("invoking-session", cancellation.signal)).content).ok).toBe(
    false,
  )
})

test("plugin unload cleans the coordinator even before feedback begins", async () => {
  const h = await fixture()
  await h.invoke()
  await h.dispose()
  expect(h.interrupt).toHaveBeenCalled()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(false)
})

test.each(["cancellation", "plugin unload"])(
  "%s stops nested workers and settles the scoped orchestration loop",
  async (kind) => {
    const h = await fixture()
    const { promise: started, resolve: ready } = Promise.withResolvers<void>()
    h.setWorker(
      (_role, _text, signal) =>
        new Promise((_resolve, reject) => {
          ready()
          signal.addEventListener("abort", () => reject(new Error("worker cancelled")), {
            once: true,
          })
        }),
    )
    await h.invoke()
    const cancellation = new AbortController()
    const pending = h.feedback("invoking-session", cancellation.signal)
    await started
    expect(JSON.parse((await h.feedback()).content).ok).toBe(false)
    if (kind === "cancellation") {
      cancellation.abort()
    } else {
      await h.dispose()
    }
    expect(JSON.parse((await pending).content).ok).toBe(false)
    const stopped = h.interrupt.mock.calls.map(([input]) => input.sessionID)
    expect(stopped).toContain("repair-child")
    expect(stopped).toContain("repair-role-1")
    await Promise.all(
      h.shellEnvironments.map(async (input) => {
        const scratch = input.variables.TMPDIR
        if (!scratch) {
          throw new Error("scratch was not configured")
        }
        await expect(stat(scratch)).rejects.toThrow()
      }),
    )
  },
)

test("the repair contract retains evidence, completion, lifecycle, and user-work boundaries", () => {
  const packet = repairPacket({
    root: "/repo",
    instructions: "check 18 against 17",
    toolCalling: "code-mode",
  })
  for (const rule of [
    "PLAN.md (or legacy SCOPE.md)",
    "missing or malformed records as findings",
    "git merge-base --is-ancestor",
    "account for squash landing",
    "run the packet's relevant Done when proofs",
    "BOTH its own STATUS.md marker",
    "frontmatter takes precedence",
    "integration/acceptance evidence",
    "never change version numbers",
    "do not call makina_implement",
    "use makina_repair with the named plan",
    "leaving unfinished tasks pending",
    "manually write .makina/factory state or locks",
    "overlapping changes require user guidance",
    "never git add -A",
    "use makina_validate_plan",
    "Verify the original refusal condition without starting implementation",
    "explicitly report it as still blocked",
    "never claim success from inspection",
  ]) {
    expect(packet).toContain(rule)
  }
})

test("the orchestrator may only delegate through makina_task; every other side effect is denied", () => {
  const rules = repairPermissions("orchestrator")
  const decision = (action: string) =>
    rules.findLast((rule) => new Bun.Glob(rule.action).match(action))?.effect
  expect(decision("makina_task")).toBe("allow")
  for (const action of [
    "shell",
    "edit",
    "subagent",
    "makina_implement",
    "makina_repair",
    "makina_repair_feedback",
    "makina_config",
    "makina_plan",
    "makina_validate_plan",
    "makina_verify",
    "webfetch",
    "websearch",
    "an_unlisted_future_tool",
    // Nothing outside the coordinator's checkout is reached.
    "external_directory",
  ]) {
    expect(decision(action)).toBe("deny")
  }
  for (const action of ["read", "grep", "glob", "execute"]) {
    expect(decision(action)).toBe("allow")
  }
  expect(rules[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
  expect(rules.filter((rule) => rule.action === "makina_task")).toEqual([
    { action: "makina_task", resource: "*", effect: "allow" },
  ])
})

test.each([
  ["status", { summary: "Claimed", attempted: ["Claimed"], reason: "", failed: [] }, {}],
  [
    "blocker",
    {
      status: "FAILED",
      summary: "Blocked",
      attempted: [{ command: "probe" }],
      reason: "r",
      failed: ["f"],
    },
    { blocker: "plan" },
  ],
  [
    "failure evidence",
    { status: "FAILED", summary: "Blocked", attempted: ["probe"], reason: "r" },
    { failed: ["fabricated proof"] },
  ],
])("an architect format correction cannot add a missing %s", async (_kind, original, added) => {
  const h = await fixture()
  let turns = 0
  h.setWorker((role) => {
    if (role === "reviewer") {
      return Promise.resolve(ACCEPT_REPAIR)
    }
    const first = turns === 0
    turns += 1
    if (first) {
      return Promise.resolve(JSON.stringify(original))
    }
    const attempted = (original.attempted as unknown[]).map((entry) => {
      if (typeof entry === "string") {
        return entry
      }
      return JSON.stringify(entry)
    })
    return Promise.resolve(
      JSON.stringify({
        status: "COMPLETE",
        failed: [],
        ...original,
        attempted,
        ...added,
      }),
    )
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Invalid repair report")
  expect(turns).toBe(2)
  expect(h.create).toHaveBeenCalledTimes(2)
})

test("an architect format correction may serialize attempted records without fabricating evidence", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  let turns = 0
  const original = {
    status: "FAILED",
    summary: "Blocked",
    attempted: [{ command: "probe" }],
    reason: "proof still fails",
    failed: ["proof still fails"],
  }
  h.setWorker((role) => {
    if (role === "reviewer") {
      return Promise.resolve(ACCEPT_REPAIR)
    }
    const first = turns === 0
    turns += 1
    if (first) {
      return Promise.resolve(JSON.stringify(original))
    }
    return Promise.resolve(JSON.stringify({ ...original, attempted: ['{"command":"probe"}'] }))
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Repair attempt did not complete")
})

test("command output that merely prints an expectedExitCode cannot relabel a failed proof", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  let reviewTurns = 0
  const review = JSON.parse(ACCEPT_REPAIR)
  review.checks.push({
    command: "bun test test/plan.test.ts",
    exitCode: 1,
    output: "fixture: {expectedExitCode: 1}\n1 fail",
  })
  h.setWorker((role) => {
    if (role === "architect") {
      return Promise.resolve(completeReport("Run recovered"))
    }
    const first = reviewTurns === 0
    reviewTurns += 1
    if (first) {
      return Promise.resolve(JSON.stringify(review))
    }
    review.checks[1].expectedExitCode = 1
    return Promise.resolve(JSON.stringify(review))
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("no valid targeted-plan proof record")
  expect(reviewTurns).toBe(2)
})

async function seedHealthyPlan(root: string): Promise<void> {
  await Bun.$`cp -R ${join(root, "docs/plans/0004-target")} ${join(root, "docs/plans/0003-healthy")}`.quiet()
  await gitOk(root, ["add", "--", "docs/plans/0003-healthy"])
  await gitOk(root, ["commit", "-qm", "test: seed a healthy sibling plan"])
}

test.each(["interrupted run", "named plan"])(
  "an ACCEPT naming only a healthy plan cannot skip the %s the repair was admitted for",
  async (kind) => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    await seedHealthyPlan(h.root)
    if (kind === "interrupted run") {
      await saveCheckpoint(h.root, {
        slug: "0004-target",
        planDir: "docs/plans/0004-target",
        baseBranch: "main",
        base: (await gitOk(h.root, ["rev-parse", "HEAD"])).trim(),
        phase: "failed",
        planBranch: planBranchName("0004-target"),
        integrationWorktree: join(h.root, ".makina/factory/0004-target/wt/plan"),
        startedAt: Date.now(),
        updatedAt: Date.now(),
        tasks: {},
      })
    }
    h.setWorker((role) => {
      let choice10: string
      if (role === "reviewer") {
        choice10 = ACCEPT_REPAIR.replace("0004-target", "0003-healthy")
      } else {
        choice10 = completeReport("Claimed repair complete")
      }
      return Promise.resolve(choice10)
    })
    let choice9: "" | "repair docs/plans/0004-target/PLAN.md."
    if (kind === "named plan") {
      choice9 = "repair docs/plans/0004-target/PLAN.md."
    } else {
      choice9 = ""
    }
    await h.invoke(choice9)
    const result = JSON.parse((await h.feedback()).content)
    const reviewer = h.prompt.mock.calls.find(([input]) => input.sessionID === "repair-role-2")
    expect(reviewer?.[0].text).toContain("0004-target: the independent review")
    expect(result.ok).toBe(false)
    expect(result.error).toContain("omitted host-required targets 0004-target")
  },
)

test("a healthy sibling plan is accepted when the review covers every required target once", async () => {
  const h = await fixture()
  await seedHealthyPlan(h.root)
  const review = JSON.parse(ACCEPT_REPAIR)
  review.targets = ["0004-target", "0003-healthy", "0004-target"]
  h.setWorker((role) => {
    let choice11: string
    if (role === "reviewer") {
      choice11 = JSON.stringify(review)
    } else {
      choice11 = completeReport("Verified repair committed")
    }
    return Promise.resolve(choice11)
  })
  await h.invoke("repair 0004-target")
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(true)
  const evidence = String(result.feedback).split("\n")
  const verified = (slug: string) => evidence.filter((line) => line.includes(slug)).length
  expect(verified("0004-target")).toBeGreaterThan(0)
  expect(verified("0004-target")).toBe(verified("0003-healthy"))
})

test("repair admission refuses a named plan that is not published, before spawning workers", async () => {
  const h = await fixture()
  await h.invoke("repair 0009-missing please")
  expect(lastNotice(h)).toContain(
    "refused: repair names plan 0009-missing, which is not a published plan",
  )
  expect(h.create).not.toHaveBeenCalled()
})

test("the orchestrator protocol carries the host-required targets between its contract and the packet", async () => {
  const h = await fixture()
  await h.invoke("repair 0004-target")
  await h.feedback()
  const protocol = h.prompt.mock.calls.find(([input]) => input.sessionID === "repair-child")?.[0]
    .text
  if (!protocol) {
    throw new Error("the orchestrator was never prompted")
  }
  const contract = protocol.indexOf("You are the Makina repair orchestrator")
  const notice = protocol.indexOf(
    "# Host-required repair targets\n0004-target: the independent review must name every one",
  )
  const packet = protocol.indexOf("# Worker repair protocol")
  expect(protocol.startsWith("repair 0004-target")).toBe(true)
  expect(contract).toBeGreaterThan(0)
  expect(notice).toBeGreaterThan(contract)
  expect(packet).toBeGreaterThan(notice)
})

/** The unload failure counts the failed runs and repeats each run's own cleanup cause. */
const AGGREGATED_UNLOAD_CLEANUP =
  /repair subagent cleanup failed for 1 run\(s\): repair subagent cleanup failed: .*host interrupt rejected/u

test("plugin unload names every run's cleanup cause in its aggregated failure", async () => {
  const h = await fixture()
  failCoordinatorInterrupt(h, ADMISSION_CLEANUP_FINISH)
  await h.invoke()
  await expect(h.dispose()).rejects.toThrow(AGGREGATED_UNLOAD_CLEANUP)
})

test("named repair plans come from slugs and plan record paths, never from loose numbers", () => {
  expect(
    namedRepairPlans(
      "fix ./docs/plans/0004-target/PLAN.md, then (0005-other). 11 onwards 0005-other/ and src/0006-x",
    ),
  ).toEqual(["0004-target", "0005-other"])
  expect(namedRepairPlans("repair 11 and onwards")).toEqual([])
  expect(namedRepairPlans("the run failed on 2026-10-20, after 2026-10-19-3.")).toEqual([])
  expect(namedRepairPlans("repair docs/plans/0004-2026/PLAN.md from 2026-10-20")).toEqual([
    "0004-2026",
  ])
})

test.each(["unrelated", "factory-owned"])(
  "a stale %s worktree registration does not invalidate the host continuation proof",
  async (kind) => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    let stale: string
    if (kind === "unrelated") {
      stale = `${h.root}-stale-worktree`
    } else {
      stale = join(h.root, ".makina/factory/0099-abandoned/wt/plan")
    }
    await gitOk(h.root, ["worktree", "add", "-q", "--detach", stale])
    await rm(stale, { recursive: true, force: true })
    expect(await gitOk(h.root, ["worktree", "list", "--porcelain"])).toContain("prunable")
    await h.invoke()
    const result = JSON.parse((await h.feedback()).content)
    expect(result.error).toBeUndefined()
    expect(result.ok).toBe(true)
  },
)

test.each(["branch ref", "owned worktree commit", "owned worktree untracked bytes", "checkpoint"])(
  "a reviewer that changes an %s invalidates the review",
  async (kind) => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    const owned = join(h.root, ".makina/factory/0004-target/wt/plan")
    await gitOk(h.root, ["worktree", "add", "-q", "-b", planBranchName("0004-target"), owned])
    await writeFile(join(owned, "scratch.txt"), "before\n")
    h.setWorker(async (role) => {
      if (role !== "reviewer") {
        return completeReport("Claimed repair complete")
      }
      if (kind === "branch ref") {
        await gitOk(h.root, [
          "branch",
          "-f",
          "makina/0004-target/proof",
          planBranchName("0004-target"),
        ])
      }
      if (kind === "owned worktree commit") {
        await writeFile(join(owned, "fix.txt"), "self-repaired\n")
        await gitOk(owned, ["add", "fix.txt"])
        await gitOk(owned, ["commit", "-qm", "fix: reviewer self-repair"])
      }
      if (kind === "owned worktree untracked bytes") {
        await writeFile(join(owned, "scratch.txt"), "after\n")
      }
      if (kind === "checkpoint") {
        await mkdir(join(h.root, ".makina/factory/0099-orphan"), { recursive: true })
        await writeFile(join(h.root, ".makina/factory/0099-orphan/state.json"), "{}\n")
      }
      return ACCEPT_REPAIR
    })
    if (kind === "branch ref") {
      await gitOk(h.root, ["branch", "makina/0004-target/proof"])
      await gitOk(owned, ["commit", "--allow-empty", "-qm", "chore: run"])
    }
    await h.invoke()
    const result = JSON.parse((await h.feedback()).content)
    expect(result.ok).toBe(false)
    expect(result.error).toContain("Reviewer changed the repository")
  },
)

test("a host snapshot failure during review is reported as the host's, not a role execution failure", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker(async (role) => {
    if (role !== "reviewer") {
      return completeReport("Claimed repair complete")
    }
    // An unreadable untracked file makes the host's own snapshot fail, not the reviewer's turn.
    await writeFile(join(h.root, "unreadable.txt"), "secret\n", { mode: 0 })
    return ACCEPT_REPAIR
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Host repair snapshot failed")
  expect(result.error).not.toContain("Role execution failed")
})

test.each(["nested commit", "nested tracked edit"])(
  "a reviewer %s inside an untracked nested repository invalidates the review",
  async (kind) => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    const nested = join(h.root, "vendor/nested")
    await mkdir(nested, { recursive: true })
    await initTestRepository(nested)
    await writeFile(join(nested, "lib.txt"), "before\n")
    await gitOk(nested, ["add", "lib.txt"])
    await gitOk(nested, ["commit", "-qm", "chore: nested baseline"])
    expect(await gitOk(h.root, ["status", "--porcelain"])).toContain("vendor/")
    h.setWorker(async (role) => {
      if (role !== "reviewer") {
        return completeReport("Claimed repair complete")
      }
      if (kind === "nested commit") {
        await gitOk(nested, ["commit", "--allow-empty", "-qm", "fix: reviewer self-repair"])
      } else {
        await writeFile(join(nested, "lib.txt"), "after\n")
      }
      return ACCEPT_REPAIR
    })
    await h.invoke()
    const result = JSON.parse((await h.feedback()).content)
    expect(result.ok).toBe(false)
    expect(result.error).toContain("Reviewer changed the repository")
  },
)

test("a worker failure keeps its cause when the role cleanup also fails", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker(() => Promise.reject(new Error("provider rejected the repair turn")))
  h.interrupt.mockImplementation((input) => {
    if (input.sessionID === "repair-child") {
      return Promise.resolve()
    }
    return Promise.reject(new Error("worker interrupt rejected"))
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Role cleanup could not be confirmed")
  expect(result.error).toContain("provider rejected the repair turn")
  expect(result.error).toContain("Role cleanup also failed")
  expect(result.error).toContain("worker interrupt rejected")
})

/** The orchestrator loop's own coordinator finish; after it fails, run cleanup retries it once. */
const LOOP_FINISH = 1
const RETRIED_FINISH = 2
const ADMISSION_CLEANUP_FINISH = 1
/** One model catalog lookup per distinct repair role model at admission. */
const CATALOG_LOOKUPS = 2

/** Reject exactly the given (1-based) coordinator interrupts, as a transient host failure would. */
function failCoordinatorInterrupt(
  h: Awaited<ReturnType<typeof fixture>>,
  ...failing: number[]
): void {
  let calls = 0
  h.interrupt.mockImplementation((input) => {
    if (input.sessionID !== "repair-child") {
      return Promise.resolve()
    }
    calls += 1
    if (!failing.includes(calls)) {
      return Promise.resolve()
    }
    return Promise.reject(new Error("host interrupt rejected"))
  })
}

function coordinatorFinishes(h: Awaited<ReturnType<typeof fixture>>): number {
  return h.interrupt.mock.calls.filter(([input]) => input.sessionID === "repair-child").length
}

test("a verified repair finishes its coordinator exactly once", async () => {
  const h = await fixture()
  await h.invoke()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  expect(coordinatorFinishes(h)).toBe(1)
})

test("a coordinator finish failure after host-verified acceptance keeps the verified result", async () => {
  const h = await fixture()
  failCoordinatorInterrupt(h, LOOP_FINISH)
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(true)
  expect(result.feedback).toContain("independently verified")
  expect(result.feedback).toContain("Repair coordinator failed after the host's terminal outcome")
  expect(result.feedback).toContain("host interrupt rejected")
  // The orchestrator's own report survives a failure that only happened while closing it.
  expect(result.feedback).toContain("Verified task ")
  expect(result.feedback).not.toContain("Orchestrator summary unavailable")
  expect(result.feedback).not.toContain("cleanup could not be confirmed")
  expect(coordinatorFinishes(h)).toBe(RETRIED_FINISH)
})

test("a coordinator cleanup failure keeps a verified result and never blocks the next repair", async () => {
  const h = await fixture()
  failCoordinatorInterrupt(h, LOOP_FINISH, RETRIED_FINISH)
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(true)
  expect(result.feedback).toContain("independently verified")
  expect(result.feedback).toContain("cleanup could not be confirmed")
  expect(result.feedback).toContain("host interrupt rejected")
  await h.invoke()
  expect(lastNotice(h)).not.toContain("Makina repair handoff failed")
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
})

test("a failed repair finishes its coordinator once and keeps its outcome", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker(() => Promise.resolve(failedReport("proof fails", ["probe"], ["proof fails"])))
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Architect could not close the repair")
  expect(coordinatorFinishes(h)).toBe(1)
})

test("a cleanup failure is appended to a failed repair outcome rather than replacing it", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  failCoordinatorInterrupt(h, LOOP_FINISH, RETRIED_FINISH)
  h.setWorker(() => Promise.resolve(failedReport("proof fails", ["probe"], ["proof fails"])))
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Architect could not close the repair")
  expect(result.error).toContain("Repair coordinator failed after the host's terminal outcome")
  expect(result.error).toContain("cleanup also failed")
  expect(result.error).toContain("host interrupt rejected")
  await h.invoke()
  expect(lastNotice(h)).not.toContain("Makina repair handoff failed")
})

test("a superseding repair cancels the previous admission's pending model catalog lookups", async () => {
  const h = await fixture()
  // A pinned architect gives the two repair roles distinct models, so both are looked up.
  await h.configure(["[models]", 'architect = "test/architect#careful"', ""].join("\n"))
  const pending = new Set<AbortSignal>()
  const lookups = Promise.withResolvers<void>()
  const hang = ((_input: unknown, options: { signal: AbortSignal }) => {
    pending.add(options.signal)
    if (pending.size === CATALOG_LOOKUPS) {
      lookups.resolve()
    }
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true })
    })
  }) as unknown as Parameters<typeof h.models.mockImplementationOnce>[0]
  // One catalog lookup per distinct role model (orchestrator and architect), both left hanging.
  h.models.mockImplementationOnce(hang).mockImplementationOnce(hang)
  const superseded = h.invoke()
  await lookups.promise
  await h.invoke()
  await superseded
  expect([...pending].every((signal) => signal.aborted)).toBe(true)
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
})

test("an admission failure is reported with its cleanup failure and the chat stays usable", async () => {
  const h = await fixture()
  failCoordinatorInterrupt(h, ADMISSION_CLEANUP_FINISH)
  h.prompt.mockRejectedValueOnce(new Error("coordination admission failed"))
  await h.invoke()
  const relayed = lastNotice(h)
  expect(relayed).toContain("coordination admission failed")
  expect(relayed).toContain("cleanup also failed")
  await h.invoke()
  expect(lastNotice(h)).not.toContain("Makina repair handoff failed")
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
})
