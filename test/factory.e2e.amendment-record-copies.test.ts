import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { pathPresent } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { planBlockerReport } from "./developerReport.ts"
import { INTEGRATION_WORKTREE_PATH } from "./factoryE2eConflictHelpers.ts"
import {
  AMENDMENT_CORRECTION_PREFIX,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  AMENDED_MANIFEST,
  amendRecordManifest,
  blockTask0101,
  criterionFileOf,
  MANIFEST_COPY,
  RECORD_MANIFEST,
  recordAmendmentAuthorization,
  seedOwnerAuthorization,
  seedRecordManifestCopy,
} from "./factoryE2eProtectedHelpers.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("a task plan amendment updates the tracked copy of an amended record file in the same commit", async () => {
  const h = await harness("record-copy-amendment", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The touches omit a required file", ["Read"], ["touches"]),
    ),
    takeover: ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        return planBlockerReport("The approved touches omit src/mathview.ts", ["Read"], ["touches"])
      }
      return devWork(prompt)
    },
    amendment: async ({ prompt }) => {
      expect(prompt).toContain("update that copy to match in the same amendment")
      await amendRecordManifest(prompt, true)
      await recordAmendmentAuthorization(prompt)
      return "Extended the touches in the manifest and its copy."
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  await seedOwnerAuthorization(h.root)
  await seedRecordManifestCopy(h.root)
  expect(await h.run()).toStartWith("completed:")
  expect(JSON.parse(await readFile(join(h.root, MANIFEST_COPY), "utf8"))).toEqual(AMENDED_MANIFEST)
  // The host commits the copy with the record change it follows, never as a separate edit.
  const amendment = (await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved
  if (!amendment) {
    throw new Error("the amendment was not recorded as the approved plan revision")
  }
  const changed = await gitOk(h.root, ["show", "--name-only", "--format=", amendment])
  expect(changed.split("\n").filter(Boolean).toSorted(compareCodeUnits)).toEqual(
    [`${PLAN_RECORD_PATH}/AUTHORIZATION.md`, RECORD_MANIFEST, MANIFEST_COPY].toSorted(
      compareCodeUnits,
    ),
  )
})

test("an amendment that leaves a tracked record copy stale gets one corrective turn", async () => {
  const corrections: string[] = []
  const h = await harness("stale-record-copy-amendment", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The touches omit a required file", ["Read"], ["touches"]),
    ),
    takeover: ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        return planBlockerReport("The approved touches omit src/mathview.ts", ["Read"], ["touches"])
      }
      return devWork(prompt)
    },
    amendment: async ({ prompt }) => {
      const correcting = prompt.startsWith(AMENDMENT_CORRECTION_PREFIX)
      if (correcting) {
        corrections.push(prompt)
      }
      await amendRecordManifest(prompt, correcting)
      await recordAmendmentAuthorization(prompt)
      return "Extended the touches."
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  await seedOwnerAuthorization(h.root)
  await seedRecordManifestCopy(h.root)
  expect(await h.run()).toStartWith("completed:")
  expect(corrections).toHaveLength(1)
  expect(corrections[0]).toContain(
    `the amendment left tracked copies of plan-record files out of step with their sources: ${MANIFEST_COPY} (a copy of ${RECORD_MANIFEST})`,
  )
  expect(JSON.parse(await readFile(join(h.root, MANIFEST_COPY), "utf8"))).toEqual(AMENDED_MANIFEST)
})

test("an amendment architect's staged move out of the implementation is judged by both paths", async () => {
  const h = await harness("amendment-staged-move", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [
        {
          title: "the approved criterion needs an amendment",
          severity: "major",
          file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
        },
      ]),
    amendment: async ({ prompt }) => {
      const checkout = join(criterionFileOf(prompt), "..", "..", "..", "..", "..")
      // Rename detection would list only the destination inside the plan record.
      await gitOk(checkout, ["mv", "src/mathmod.ts", `${PLAN_RECORD_PATH}/mathmod.ts`])
      return "Moved the module beside the criterion."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain(
    "the architect changed paths outside the plan record: src/mathmod.ts, so the amendment was discarded uncommitted",
  )
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "record architect-authorized amendment",
  )
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  expect(await gitOk(integration, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  expect(await pathPresent(join(integration, "src", "mathmod.ts"))).toBe(true)
})

test("a finding whose note cites the plan record, or whose file is a sibling plan, is fixed normally", async () => {
  let fixes = 0
  let amendments = 0
  const h = await harness("plan-record-citation", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [
          {
            title: "subtraction ignores the documented sign rule",
            severity: "major",
            file: "src/mathmod.ts:2",
            note: `see ${PLAN_RECORD_PATH}/PLAN.md "Done when"`,
          },
          {
            title: "a sibling plan's note is stale",
            severity: "major",
            file: `${PLAN_RECORD_PATH}-follow-up/NOTES.md:1`,
          },
        ])
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      fixes += 1
      expect(prompt).toContain("subtraction ignores the documented sign rule")
      await writeFile(join(checkoutOf(prompt), "docs", "sign-rule.md"), "sign rule fixed\n")
      return "Fixed the cited behavior."
    },
    amendment: () => {
      amendments += 1
      return "No amendment."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(report).not.toContain("protected plan-record change")
  expect(fixes).toBe(1)
  expect(amendments).toBe(0)
})
