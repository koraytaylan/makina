import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { sh } from "./execution.ts"
import {
  EXPECTED_SESSION_OPERATIONS,
  FACTORY_TEST_TIMEOUT_MS,
  INTEGRATION_REVIEW_SESSIONS_AFTER_REJECTION,
  registerFactoryE2eHooks,
  VERIFY_MATHMOD,
  WHITESPACE_CHECK,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"
import { NEGATIVE_NUMBER_FINDING } from "./factoryE2eTaskHelpers.ts"

registerFactoryE2eHooks()

test("large blocking finding sets are split into focused fixer batches", async () => {
  let batches = 0
  const findings = Array.from({ length: 10 }, (_, index) => ({
    title: `blocking-${index}`,
    severity: "blocker" as const,
    file: `src/file-${index}.ts`,
  }))
  const h = await harness("batched-integration-fix", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", findings)
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      batches += 1
      await writeFile(join(checkoutOf(prompt), "docs", `batch-${batches}.md`), "batch fixed\n")
      return "Fixed this finding batch."
    },
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(batches).toBe(2)
})

test(
  "integration review: contradictory ACCEPT routes every finding to fixes before clean acceptance",
  async () => {
    let fixed = false
    const findings = [
      {
        title: "docs do not mention INV-1",
        severity: "major",
        file: "README.md:1",
        note: "the integer contract is undocumented",
        fix: "document the INV-1 proof",
      },
      NEGATIVE_NUMBER_FINDING,
    ]
    const h = await harness("integration-accept-findings", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => {
        if (fixed) {
          return verdictReply("ACCEPT")
        }
        return verdictReply("ACCEPT", findings)
      },
      integrationFix: async ({ prompt }) => {
        for (const finding of findings) {
          expect(prompt).toContain(`[major] ${finding.title} (${finding.file})`)
          expect(prompt).toContain(finding.note)
          expect(prompt).toContain(finding.fix)
        }
        expect(prompt).not.toContain("integration reviewer produced no valid verdict")
        const worktree = checkoutOf(prompt)
        await writeFile(
          join(worktree, "README.md"),
          "# mathmod\n\nINV-1 is proven by checks/verify-mathmod.ts.\n",
        )
        await writeFile(
          join(worktree, "checks/verify-mathmod.ts"),
          `${VERIFY_MATHMOD}\nif (add(-2, 3) !== 1) throw new Error("negative add is wrong")\n`,
        )
        const proof = await sh(worktree, "bun run checks/verify-mathmod.ts")
        expect(proof.code).toBe(0)
        fixed = true
        return `Both findings fixed; Done when exit ${proof.code}.`
      },
    })

    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(report).toContain("integration review closed after 2 round(s)")
    expect(fixed).toBe(true)
    expect(h.api.prompts.some((prompt) => prompt.includes("was not a valid verdict"))).toBe(false)
    expect(
      h.api.created.filter((entry) =>
        String(entry.title).startsWith("Architect: integration review"),
      ),
    ).toHaveLength(INTEGRATION_REVIEW_SESSIONS_AFTER_REJECTION)
    expect(await Bun.file(join(h.root, "README.md")).text()).toContain("INV-1")
    expect(await Bun.file(join(h.root, "checks/verify-mathmod.ts")).text()).toContain("add(-2, 3)")
    expect((await sh(h.root, "bun run checks/verify-mathmod.ts")).code).toBe(0)
    expect((await sh(h.root, "git status --porcelain")).output.trim()).toBe("")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "default task children run independently without overlapping turns in one session",
  async () => {
    const h = await harness(
      "parallel",
      "true",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      {
        independent: true,
        configText: `base_branch = "main"\nconcurrency = 2\n`,
      },
    )
    h.config.gates.push(WHITESPACE_CHECK)
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(h.api.maxInFlight).toBe(1)
    expect(h.api.created).toHaveLength(EXPECTED_SESSION_OPERATIONS)
    expect(h.api.promptsOf("fake-parent")).toEqual([])
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
    const mathops = await sh(h.root, "bun run checks/verify-mathops.ts")
    expect(mathops.code).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
