import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  DEFAULT_INTEGRATION_REVIEW_ROUNDS,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  criterionFileOf,
  recordAmendmentAuthorization,
  seedOwnerAuthorization,
} from "./factoryE2eProtectedHelpers.ts"
import { ACCEPT, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("a repeated protected-record finding spends at most the campaign's amendment escalations", async () => {
  let amendments = 0
  const h = await harness("repeated-protected-amendment", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [
        {
          title: "the approved criterion still needs an amendment",
          severity: "major",
          file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
        },
      ]),
    amendment: async ({ prompt }) => {
      amendments += 1
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmendment ${amendments}.\n`)
      await recordAmendmentAuthorization(prompt)
      return "Applied the amendment."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain(
    `the integration campaign already spent its ${DEFAULT_INTEGRATION_REVIEW_ROUNDS} plan amendment escalation(s)`,
  )
  expect(amendments).toBe(DEFAULT_INTEGRATION_REVIEW_ROUNDS)
})

test("a flagged finding without a plan-record file escalates to the amendment architect, not a fix pass", async () => {
  const calls: string[] = []
  const flagged = verdictReply("REJECT", [
    { title: "the amendment left a false attribution", severity: "major", planRecord: true },
  ])
  const h = await harness("flagged-protected-amendment", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => [flagged][ordinal - 1] ?? verdictReply("ACCEPT"),
    integrationFix: () => {
      calls.push("fix")
      return "Fixed."
    },
    amendment: async ({ prompt }) => {
      calls.push("amendment")
      expect(prompt).toContain("the amendment left a false attribution")
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nCorrected attribution.\n`)
      await recordAmendmentAuthorization(prompt)
      return "Corrected the record."
    },
  })
  await seedOwnerAuthorization(h.root)
  expect(await h.run()).toStartWith("completed:")
  expect(calls).toEqual(["amendment"])
})

test("every protected-record finding of one review rides the single amendment escalation", async () => {
  const packets: string[] = []
  const h = await harness("aggregated-protected-amendment", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [
          {
            title: "the approved criterion needs the owner's recorded amendment",
            severity: "major",
            file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
            note: "criterion contradicts the frozen API",
            fix: "amend the 0101 criterion",
          },
          {
            title: "the architecture record repeats the superseded criterion",
            severity: "blocker",
            file: `${PLAN_RECORD_PATH}/ARCHITECTURE.md`,
            note: "architecture cites the old bound",
            fix: "align the architecture record",
          },
        ])
      }
      return verdictReply("ACCEPT")
    },
    amendment: async ({ prompt }) => {
      packets.push(prompt)
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmended criterion.\n`)
      const architecture = join(criterion, "..", "..", "ARCHITECTURE.md")
      await writeFile(architecture, `${await readFile(architecture, "utf8")}\nAmended bound.\n`)
      await recordAmendmentAuthorization(prompt)
      return "Applied both recorded amendments."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(report).not.toContain("plan amendment escalation(s)")
  expect(packets).toHaveLength(1)
  const [packet] = packets
  expect(packet).toContain("2 protected plan-record findings")
  expect(packet).toContain("Severity: blocker")
  for (const text of [
    "1. Title: the approved criterion needs the owner's recorded amendment",
    "criterion contradicts the frozen API",
    "amend the 0101 criterion",
    "2. Title: the architecture record repeats the superseded criterion",
    "architecture cites the old bound",
    "align the architecture record",
  ]) {
    expect(packet).toContain(text)
  }
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: plan amendment")),
  ).toHaveLength(1)
  expect(await readFile(join(h.root, PLAN_RECORD_PATH, "ARCHITECTURE.md"), "utf8")).toContain(
    "Amended bound.",
  )
})
