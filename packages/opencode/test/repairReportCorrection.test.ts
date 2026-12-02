/** Architect repair report format corrections: one lossless correction that never fabricates evidence. */
import { afterEach, expect, test } from "bun:test"
import { completeReport, failedReport } from "@makina/core/test/developerReport.ts"
import {
  closeRepairFixtures,
  EXPECTED_ROLE_TURNS,
  FAST_RETRIES,
  fixture,
} from "./repairCommandFixture.ts"
import { ACCEPT_REPAIR } from "./repairSessionHarness.ts"

afterEach(closeRepairFixtures)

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
    "Architect: Makina repair · test/main#high",
    "Architect review: Makina repair · test/main#high",
  ])
})

test("a completion claim its own report disproves is a failed pass, never a format correction", async () => {
  const h = await fixture()
  let attempts = 0
  h.setWorker((role, text) => {
    if (role === "reviewer") {
      return Promise.resolve(ACCEPT_REPAIR)
    }
    expect(text).not.toContain("Format correction only")
    attempts += 1
    if (attempts === 1) {
      return Promise.resolve(
        JSON.stringify({
          ...JSON.parse(completeReport("Published the record")),
          failed: ["my own recovery call was refused"],
        }),
      )
    }
    expect(text).toContain("Architect reports not complete: Published the record")
    expect(text).toContain("- my own recovery call was refused")
    return Promise.resolve(completeReport("Recovered baseline"))
  })
  await h.invoke()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  expect(attempts).toBe(2)
})

test("persistent invalid reports stop after one format correction instead of three new repair audits", async () => {
  const h = await fixture()
  h.setWorker(() => Promise.resolve('{"status":"COMPLETE"}'))
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Invalid repair report")
  expect(result.error).toContain("The single format correction did not produce a valid report.")
  expect(h.create.mock.calls).toHaveLength(1)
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
    expect(h.create.mock.calls).toHaveLength((lossless && EXPECTED_ROLE_TURNS) || 1)
  },
)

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
  expect(h.create).toHaveBeenCalledTimes(1)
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

test("an architect turn that ends mid-work with no report continues its repair in the same session", async () => {
  const h = await fixture()
  let turns = 0
  h.setWorker((role, text) => {
    if (role === "reviewer") {
      return Promise.resolve(ACCEPT_REPAIR)
    }
    turns += 1
    if (turns === 1) {
      return Promise.resolve("Let me experiment with the post-stall lift next.")
    }
    expect(text).toContain("Your turn ended without the required report")
    expect(text).not.toContain("Format correction only")
    return Promise.resolve(completeReport("Recovered baseline"))
  })
  await h.invoke()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  expect(turns).toBe(2)
  expect(h.prompt.mock.calls.filter(([input]) => input.sessionID === "repair-role-1")).toHaveLength(
    2,
  )
})

test("a blocked status is corrected to FAILED, so the repair takes another architect pass, not an invalid end", async () => {
  const h = await fixture()
  const blocked = {
    ...JSON.parse(failedReport("spin gate red", ["swept"], ["spin 0.39 turns"])),
    status: "blocked",
  }
  let turns = 0
  const correctionPrompts: string[] = []
  h.setWorker((role, text) => {
    if (role === "reviewer") {
      return Promise.resolve(ACCEPT_REPAIR)
    }
    turns += 1
    if (turns === 1) {
      return Promise.resolve(JSON.stringify(blocked))
    }
    if (turns === 2) {
      correctionPrompts.push(text)
      return Promise.resolve(JSON.stringify({ ...blocked, status: "FAILED" }))
    }
    return Promise.resolve(completeReport("Recovered baseline"))
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(true)
  expect(correctionPrompts).toEqual([
    expect.stringContaining("write any other status, such as blocked or partial, as FAILED"),
  ])
  // The blocked pass, its format correction, then the fresh architect's completion.
  const BlockedThenCorrectedThenFresh = 3
  expect(turns).toBe(BlockedThenCorrectedThenFresh)
})

test("a format correction can never turn a blocked status into a completion", async () => {
  const h = await fixture()
  const blocked = {
    ...JSON.parse(failedReport("spin gate red", ["swept"], ["spin 0.39 turns"])),
    status: "blocked",
  }
  let turns = 0
  h.setWorker((role) => {
    if (role === "reviewer") {
      return Promise.resolve(ACCEPT_REPAIR)
    }
    turns += 1
    if (turns === 1) {
      return Promise.resolve(JSON.stringify(blocked))
    }
    return Promise.resolve(
      JSON.stringify({ ...blocked, status: "COMPLETE", reason: "", failed: [] }),
    )
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Invalid repair report")
  expect(turns).toBe(2)
})
