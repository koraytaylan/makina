import { expect, spyOn, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { gitOk } from "../src/git.ts"
import { roleVerification } from "../src/verification.ts"
import {
  PACKET_PROOF_LINE,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  criterionFileOf,
  recordAmendmentAuthorization,
  seedOwnerAuthorization,
} from "./factoryE2eProtectedHelpers.ts"
import { ACCEPT, checkoutOf, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("a protected-record finding escalates to one plan amendment architect that records its authorization", async () => {
  let amendments = 0
  const h = await harness("authorized-plan-amendment", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [
          {
            title: "the approved criterion needs the owner's recorded amendment",
            severity: "major",
            file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
          },
        ])
      }
      return verdictReply("ACCEPT")
    },
    amendment: async ({ prompt }) => {
      amendments += 1
      expect(prompt).toContain("protected plan-record change")
      expect(prompt).toContain("AUTHORIZATION.md")
      const criterion = criterionFileOf(prompt)
      await writeFile(
        criterion,
        `${await readFile(criterion, "utf8")}\nAmended approved criterion.\n`,
      )
      // A non-ASCII record name must be judged literally, never as Git's quoted display form.
      await writeFile(join(criterion, "..", "..", "amendment-notes-ü.md"), "Amendment basis.\n")
      await recordAmendmentAuthorization(prompt)
      return "Applied the recorded amendment; no implementation files changed."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(amendments).toBe(1)
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: plan amendment")),
  ).toHaveLength(1)
  const criterion = join(h.root, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md")
  expect(await readFile(criterion, "utf8")).toContain("Amended approved criterion.")
  expect(await readFile(join(h.root, PLAN_RECORD_PATH, "amendment-notes-ü.md"), "utf8")).toBe(
    "Amendment basis.\n",
  )
  const authorization = await readFile(join(h.root, PLAN_RECORD_PATH, "AUTHORIZATION.md"), "utf8")
  // The architect appends its own entry and keeps every earlier one.
  expect(authorization).toContain("The owner authorizes amending the 0101 approved criterion.")
  expect(authorization).toContain("The approved criterion contradicts its source.")
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBeString()
})

test("an amendment architect whose finish is unconfirmed is never judged or committed", async () => {
  let escalated = false
  let approvedAtEscalation: string | undefined
  const h = await harness("unconfirmed-amendment-finish", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [
        {
          title: "the approved criterion needs the owner's recorded amendment",
          severity: "major",
          file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
        },
      ]),
    amendment: async ({ prompt }) => {
      escalated = true
      approvedAtEscalation = (await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved
      const criterion = criterionFileOf(prompt)
      await writeFile(
        criterion,
        `${await readFile(criterion, "utf8")}\nAmended approved criterion.\n`,
      )
      await recordAmendmentAuthorization(prompt)
      return "Applied the recorded amendment; no implementation files changed."
    },
  })
  await seedOwnerAuthorization(h.root)
  const amendmentArchitects = (): string[] =>
    h.api.created.flatMap((entry, index) => {
      if (String(entry.title).startsWith("Architect: plan amendment")) {
        return [`child-${index + 1}`]
      }
      return []
    })
  const interrupt = h.api.interrupt.bind(h.api)
  const stub = spyOn(h.api, "interrupt").mockImplementation((input) => {
    if (amendmentArchitects().includes(input.sessionID)) {
      return Promise.reject(new Error("amendment cancellation unavailable"))
    }
    return interrupt(input)
  })
  let report: string
  try {
    report = await h.run().catch((error: unknown) => String(error))
  } finally {
    stub.mockRestore()
  }
  expect(escalated).toBe(true)
  expect(report).not.toStartWith("completed:")
  expect(report).toContain("amendment cancellation unavailable")
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "record architect-authorized amendment",
  )
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBe(
    approvedAtEscalation,
  )
})

test("later rounds and the landing run the amended plan's checks and criteria", async () => {
  // Only executing the command prints the computed marker; its text alone never contains it.
  const amendedCommand = "git diff --check && echo amended-proof-$((40 + 2))"
  const amendedCriterion = "the owner-amended mathmod criterion holds"
  const seen: { gatesOutput?: string; fixPacket?: string; fixGates?: string[] } = {}
  const h = await harness("amended-plan-reload", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal, prompt }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [
          {
            title: "the approved check needs the owner's recorded amendment",
            severity: "major",
            file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
          },
        ])
      }
      if (ordinal === 2) {
        seen.gatesOutput = prompt
        return verdictReply("REJECT", [
          { title: "an implementation detail needs a fix", severity: "major", file: "README.md" },
        ])
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      seen.fixPacket = prompt
      const index = h.api.created.findLastIndex((entry) =>
        String(entry.title).startsWith("Architect: integration fixes"),
      )
      seen.fixGates = roleVerification(`child-${index + 1}`).gates.map((gate) => gate.command)
      await writeFile(join(checkoutOf(prompt), "docs", "amended-fix.md"), "fixed\n")
      return "Fixed the implementation detail; the host owns proof and acceptance."
    },
    amendment: async ({ prompt }) => {
      const criterion = criterionFileOf(prompt)
      const text = await readFile(criterion, "utf8")
      await writeFile(
        criterion,
        text
          .replace(
            PACKET_PROOF_LINE,
            `checks: [{name: whitespace, command: "${amendedCommand}"}]\n`,
          )
          .replace("- **Done when:**", `- **Done when:** ${amendedCriterion}, and`),
      )
      await recordAmendmentAuthorization(prompt)
      return "Applied the recorded amendment to the packet check and criterion."
    },
  })
  await seedOwnerAuthorization(h.root)
  expect(await h.run()).toStartWith("completed:")
  // The fresh complete review after the amendment saw the amended gate run.
  expect(seen.gatesOutput).toContain("amended-proof-42")
  expect(seen.fixPacket).toContain(amendedCriterion)
  expect(seen.fixGates).toContain(amendedCommand)
  expect(await gitOk(h.root, ["log", "-1", "--format=%B"])).toContain(
    `- add-math-functions/whitespace: ${amendedCommand}`,
  )
})
