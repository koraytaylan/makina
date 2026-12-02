import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { gitOk } from "@makina/core/git.ts"
import { planBlockerReport } from "@makina/core/test/developerReport.ts"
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
  MANIFEST_COPY,
  RECORD_MANIFEST,
  recordAmendmentAuthorization,
  seedOwnerAuthorization,
  seedRecordManifestCopy,
} from "./factoryE2eProtectedHelpers.ts"
import { ACCEPT, devWork } from "./factoryE2eScripts.ts"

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
