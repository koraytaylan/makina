import { expect, test } from "bun:test"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { gitOk } from "../src/git.ts"
import { sh } from "./execution.ts"
import { registerFactoryE2eHooks, WHITESPACE_CHECK } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  ACCEPT,
  checkoutOf,
  DEVELOP,
  finalVerdictReply,
  verdictReply,
} from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("minor-only integration findings are recorded without forcing another round", async () => {
  const h = await harness("minor-only-integration", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [
        { title: "typo in a comment", severity: "minor", file: "src/mathmod.ts:1" },
      ]),
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(report).toContain("integration review closed after 1 round(s)")
  expect(
    h.api.created.some((entry) => String(entry.title).startsWith("Architect: integration fixes")),
  ).toBe(false)
  expect(
    h.api.activity.some((entry) => String(entry.description).includes("minor finding(s) recorded")),
  ).toBe(true)
  expect(
    (await loadCheckpoint(h.root, "0001-add-math-module"))?.integration?.openFindings,
  ).toMatchObject([{ title: "typo in a comment", severity: "minor" }])
  const followUp = "[minor] typo in a comment (src/mathmod.ts:1)"
  expect(report).toContain("1 minor follow-up(s) recorded in")
  expect(report).toContain(followUp)
  expect(
    await readFile(join(h.root, "docs", "plans", "0001-add-math-module", "STATUS.md"), "utf8"),
  ).toContain(`follow-ups (1 minor integration finding(s)): ${followUp}`)
  const landing = await gitOk(h.root, ["log", "-1", "--format=%B"])
  expect(landing).toContain(
    `Follow-ups (minor integration findings accepted at review):\n- ${followUp}`,
  )
})

test("only blocking findings are sent to fixers and minor findings converge to acceptance", async () => {
  const fixPrompts: string[] = []
  const finalPrompts: string[] = []
  const h = await harness("blocking-only-fix", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [
          { title: "real blocker", severity: "blocker", file: "src/mathmod.ts:2" },
          { title: "stylistic minor", severity: "minor", file: "src/mathmod.ts:3" },
        ])
      }
      return verdictReply("REJECT", [
        { title: "stylistic minor", severity: "minor", file: "src/mathmod.ts:3" },
      ])
    },
    integrationFix: async ({ prompt }) => {
      fixPrompts.push(prompt)
      expect(prompt).toContain("real blocker")
      expect(prompt).not.toContain("stylistic minor")
      await writeFile(
        join(checkoutOf(prompt), "docs", "blocking-fixed.md"),
        "blocking finding fixed\n",
      )
      return "Fixed the blocking finding."
    },
    // A minor-only delta covers only the fix pass, so it must reach a fresh delta-closure review.
    finalIntegration: ({ prompt }) => {
      finalPrompts.push(prompt)
      expect(prompt).toContain("stylistic minor")
      return finalVerdictReply(prompt, "REJECT", [
        { title: "stylistic minor", severity: "minor", file: "src/mathmod.ts:3" },
      ])
    },
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(report).toContain("integration review closed after 2 round(s)")
  expect(fixPrompts).toHaveLength(1)
  expect(finalPrompts).toHaveLength(1)
  expect(report).toContain("[minor] stylistic minor (src/mathmod.ts:3)")
})

test("a minor-only delta review cannot close the plan when the final delta-closure review blocks", async () => {
  let fixes = 0
  const h = await harness("minor-delta-final-blocks", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [{ title: "real blocker", severity: "blocker" }])
      }
      return verdictReply("REJECT", [{ title: "only a nit", severity: "minor" }])
    },
    integrationFix: async ({ prompt }) => {
      fixes += 1
      await writeFile(join(checkoutOf(prompt), "docs", `fix-${fixes}.md`), "fixed\n")
      return "Fixed."
    },
    finalIntegration: ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        return finalVerdictReply(prompt, "REJECT", [
          { title: "cross-cutting regression", severity: "blocker" },
        ])
      }
      return finalVerdictReply(prompt)
    },
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(fixes).toBe(2)
  expect(
    h.api.prompts.filter((prompt) => prompt.startsWith("You are the final integration reviewer")),
  ).toHaveLength(2)
})

test("the final delta-closure review receives instructions for collateral paths fixed in earlier rounds", async () => {
  let fixes = 0
  const finalPrompts: string[] = []
  const h = await harness("final-review-instructions", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal <= 2) {
        return verdictReply("REJECT", [{ title: `blocker ${ordinal}`, severity: "blocker" }])
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      fixes += 1
      const checkout = checkoutOf(prompt)
      if (fixes === 1) {
        await mkdir(join(checkout, "collateral"), { recursive: true })
        await writeFile(join(checkout, "collateral", "AGENTS.md"), "# Collateral rules\n")
        await writeFile(join(checkout, "collateral", "note.md"), "collateral edit\n")
      } else {
        await writeFile(join(checkout, "docs", "second-fix.md"), "second fix\n")
      }
      return "Fixed."
    },
    finalIntegration: ({ prompt }) => {
      finalPrompts.push(prompt)
      return finalVerdictReply(prompt)
    },
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(fixes).toBe(2)
  expect(finalPrompts).toHaveLength(1)
  expect(finalPrompts[0]).toContain(join("collateral", "AGENTS.md"))
})

test("the final delta-closure review receives instructions governing the old location of a moved file", async () => {
  let fixes = 0
  const finalPrompts: string[] = []
  const h = await harness("final-review-renamed-instructions", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [{ title: "move the legacy note", severity: "blocker" }])
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      fixes += 1
      const checkout = checkoutOf(prompt)
      // A pure move: rename detection would list only docs/legacy-note.md.
      await rename(join(checkout, "legacy", "note.md"), join(checkout, "docs", "legacy-note.md"))
      return "Fixed."
    },
    finalIntegration: ({ prompt }) => {
      finalPrompts.push(prompt)
      return finalVerdictReply(prompt)
    },
  })
  // No task touches legacy/, so only the moved file's old path can name its instructions.
  await mkdir(join(h.root, "legacy"), { recursive: true })
  await writeFile(join(h.root, "legacy", "AGENTS.md"), "# Legacy rules\n")
  await writeFile(
    join(h.root, "legacy", "note.md"),
    "A legacy note that moves verbatim.\nIt keeps every line.\n",
  )
  await sh(h.root, "git add legacy && git commit -qm 'chore: add legacy notes'")
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(fixes).toBe(1)
  expect(finalPrompts).toHaveLength(1)
  expect(finalPrompts[0]).toContain(join("legacy", "AGENTS.md"))
})

test("integration gate byproducts are discarded, never reviewed or committed, and a repeat blocks", async () => {
  const fixPrompts: string[] = []
  const h = await harness("gate-byproducts", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
    integrationFix: ({ prompt }) => {
      fixPrompts.push(prompt)
      return "No product change is needed."
    },
  })
  h.config.gates = [
    WHITESPACE_CHECK,
    {
      name: "report",
      command: 'if [ "$(basename "$PWD")" = plan ]; then echo report > gate-report.txt; fi',
    },
  ]
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain("Repeated identical gate failure")
  expect(report).toContain("changed project files or Git state")
  expect(report).toContain("gate-report.txt")
  expect(fixPrompts).toHaveLength(1)
  expect(fixPrompts[0]).toContain("The host discarded these byproducts")
  // The failing gate carries the restoration notice; the cause is not reported a second time.
  expect(fixPrompts[0]?.split("changed project files or Git state")).toHaveLength(2)
  expect(fixPrompts[0]).not.toContain("Read-only integration reviewer changed the checkout")
  expect(
    h.api.created.some((entry) => String(entry.title).startsWith("Architect: integration review")),
  ).toBe(false)
  const history = await gitOk(h.root, ["log", "--all", "--name-only", "--format="])
  expect(history).not.toContain("gate-report.txt")
  const integration = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  expect(await gitOk(integration, ["status", "--porcelain"])).toBe("")
})
