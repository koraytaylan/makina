import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { sh } from "./execution.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  registerFactoryE2eHooks,
  VERIFY_MATHMOD,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"
import { NEGATIVE_NUMBER_FINDING } from "./factoryE2eTaskHelpers.ts"

registerFactoryE2eHooks()

test(
  "review: malformed verdict retried once free, reject sends findings back, then accept",
  async () => {
    const h = await harness("review", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ({ task, ordinal }) => {
        if (task === "0101-add-math-functions" && ordinal === 1) {
          return "Looks good to me, ship it."
        }
        if (task === "0101-add-math-functions" && ordinal === 2) {
          return verdictReply("REJECT", [
            {
              title: "add() lacks a usage comment",
              severity: "major",
              file: "src/mathmod.ts:4",
              fix: "add a comment",
            },
          ])
        }
        return verdictReply("ACCEPT")
      },
      integration: ACCEPT,
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(h.api.prompts.some((text) => text.includes("was not a valid verdict"))).toBe(true)
    const checklist = h.api.prompts.find((text) => text.includes("Reviewer notes:"))
    expect(checklist).toBeDefined()
    expect(checklist).toContain("add() lacks a usage comment")
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "review: contradictory ACCEPT preserves minor findings through a fix and fresh review",
  async () => {
    let fixed = false
    let worktree = ""
    const finding = NEGATIVE_NUMBER_FINDING
    const h = await harness("review-accept-findings", "bun run checks/verify-mathmod.ts", {
      develop: async ({ prompt }) => {
        if (prompt.includes("Reviewer notes:")) {
          expect(prompt).toContain(finding.title)
          expect(prompt).toContain(finding.note)
          expect(prompt).toContain(finding.fix)
          await writeFile(
            join(worktree, "checks/verify-mathmod.ts"),
            `${VERIFY_MATHMOD}\nif (add(-2, 3) !== 1) throw new Error("negative add is wrong")\n`,
          )
          const proof = await sh(worktree, "bun run checks/verify-mathmod.ts")
          expect(proof.code).toBe(0)
          fixed = true
          return `Added negative-number proof; Done when exit ${proof.code}.`
        }
        worktree = checkoutOf(prompt)
        return devWork(prompt)
      },
      review: ({ task }) => {
        if (task === "0101-add-math-functions" && !fixed) {
          return verdictReply("ACCEPT", [finding])
        }
        return verdictReply("ACCEPT")
      },
      integration: ACCEPT,
    })

    const report = await h.run()
    expect(report, h.logs.join("\n")).toStartWith("completed:")
    expect(fixed).toBe(true)
    expect(h.api.prompts.some((prompt) => prompt.includes("was not a valid verdict"))).toBe(false)
    expect(
      h.api.created.filter(
        (entry) => String(entry.title).split(" · ")[0] === "Reviewer: 0101-add-math-functions",
      ),
    ).toHaveLength(2)
    expect(await Bun.file(join(h.root, "checks/verify-mathmod.ts")).text()).toContain("add(-2, 3)")
    expect((await sh(h.root, "bun run checks/verify-mathmod.ts")).code).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "review rounds converge: findings are defect classes, and a later round judges the ledger and the changes since",
  async () => {
    const finding = {
      title: "every exported function lacks a usage comment",
      severity: "major",
      file: "src/mathmod.ts:4",
      note: "add() and sub() have none",
      fix: "comment every exported function",
    }
    let worktree = ""
    let laterReview = ""
    const h = await harness("review-ledger", "bun run checks/verify-mathmod.ts", {
      develop: async ({ prompt }) => {
        if (prompt.includes("Reviewer notes:")) {
          await writeFile(join(worktree, "NOTES.md"), "every exported function is commented\n")
          return "Commented every exported function; Done when exit 0."
        }
        worktree = checkoutOf(prompt)
        return devWork(prompt)
      },
      review: ({ task, ordinal, prompt }) => {
        if (task !== "0101-add-math-functions") {
          return verdictReply("ACCEPT")
        }
        expect(prompt).toContain("one finding per defect class")
        if (ordinal === 1) {
          expect(prompt).not.toContain("# Review ledger")
          return verdictReply("REJECT", [finding])
        }
        laterReview = prompt
        return verdictReply("ACCEPT")
      },
      integration: ACCEPT,
    })

    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    const checklist = h.api.prompts.find((text) => text.includes("Reviewer notes:"))
    expect(checklist).toContain("fix every site of each defect class")
    expect(laterReview).toContain("# Review ledger")
    expect(laterReview).toContain(finding.title)
    expect(laterReview).toContain("# Changes since the rejected snapshot")
    expect(laterReview).toContain("+every exported function is commented")
    expect(laterReview).toContain("raise a new defect class only for lines these changes touch")
    const saved = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(saved?.tasks["add-math-functions"]?.reviewLedger).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "developer retry exhaustion after review rejection: architect takeover requires fresh acceptance",
  async () => {
    let fixed = false
    const h = await harness("editpass", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ({ task }) => {
        if (task === "0101-add-math-functions" && !fixed) {
          return verdictReply("REJECT", [
            {
              title: "style gripe",
              severity: "minor",
              file: "src/mathmod.ts:1",
            },
          ])
        }
        return verdictReply("ACCEPT")
      },
      takeover: async ({ prompt }) => {
        fixed = true
        await devWork(prompt)
        return `Applied the fixes in ${checkoutOf(prompt)}; Done when passes: exit 0.`
      },
      integration: ACCEPT,
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    const editPass = h.api.prompts.find((text) =>
      text.startsWith("You are the task architect taking over implementation"),
    )
    expect(editPass).toBeDefined()
    expect(editPass).toContain(".makina/factory/0001-add-math-module/wt/")
    expect(
      h.api.created.some(
        (entry) =>
          String(entry.title).split(" · ")[0] === "Architect: 0101-add-math-functions — takeover",
      ),
    ).toBe(true)
    expect(h.api.promptsOf("fake-parent")).toEqual([])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "integration review: reject round 1, fix pass commits, accept round 2",
  async () => {
    const h = await harness("integration", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ ordinal }) => {
        if (ordinal === 1) {
          return verdictReply("REJECT", [
            {
              title: "docs do not mention INV-1",
              severity: "major",
              file: "README.md",
            },
          ])
        }
        return verdictReply("ACCEPT")
      },
      integrationFix: async ({ prompt }) => {
        const worktree = checkoutOf(prompt)
        await writeFile(
          join(worktree, "docs", "inv1-note.md"),
          "INV-1 is proven by checks/verify-mathmod.ts.\n",
        )
        return "Fixed; the host commits. Gates re-run: exit 0."
      },
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(report).toContain("integration review closed after 2 round(s)")
    expect(
      h.api.created.some((entry) =>
        String(entry.title).startsWith("Architect: integration fixes — round 1"),
      ),
    ).toBe(true)
    const note = await Bun.file(join(h.root, "docs", "inv1-note.md")).text()
    expect(note).toContain("INV-1")
    const log = await sh(h.root, "git log --format='%s' --diff-filter=A -- docs/inv1-note.md")
    expect(log.output).toContain("chore: land plan 0001-add-math-module")
    expect(h.api.promptsOf("fake-parent")).toEqual([])
    expect(h.api.prompts.some((prompt) => prompt.includes("Incremental delta review"))).toBe(true)
    expect(
      h.api.prompts.some((prompt) => prompt.includes("You are the final integration reviewer")),
    ).toBe(true)
    expect(
      (await loadCheckpoint(h.root, "0001-add-math-module"))?.integration?.openFindings,
    ).toEqual([])
  },
  FACTORY_TEST_TIMEOUT_MS,
)
