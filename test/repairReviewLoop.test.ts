/** The repair and independent review loop: findings return to fresh architects, within bounded passes. */
import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PROVIDER_ID_KEY } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { completeReport, failedReport } from "./developerReport.ts"
import { closeRepairFixtures, FAST_RETRIES, fixture, REJECT } from "./repairCommandFixture.ts"
import { ACCEPT_REPAIR } from "./repairSessionHarness.ts"

afterEach(closeRepairFixtures)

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
