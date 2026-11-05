/** Independent review format corrections: a correction cannot change observed proofs or targets. */
import { afterEach, expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { completeReport } from "./developerReport.ts"
import {
  closeRepairFixtures,
  EXPECTED_ROLE_TURNS,
  FAST_RETRIES,
  fixture,
} from "./repairCommandFixture.ts"
import { ACCEPT_REPAIR } from "./repairSessionHarness.ts"

afterEach(closeRepairFixtures)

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
