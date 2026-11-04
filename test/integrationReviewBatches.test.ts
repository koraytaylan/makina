import { afterEach, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { REVIEW_ID_KEY } from "../src/externalKeys.ts"
import { parseIntegrationDecision } from "../src/integrationDecision.ts"
import { boundedIntegrationFix } from "../src/integrationFixes.ts"
import { MAX_INTEGRATION_PACKET_BYTES, splitIntegrationMaterial } from "../src/integrationPacket.ts"
import { boundedIntegrationReview } from "../src/integrationReview.ts"
import { removeFixtures } from "./execution.ts"
import {
  accept,
  BATCH_INDEX,
  FAST_REVIEW_MS,
  FIX_MANIFEST_PATH,
  fixture,
  PARALLEL_BATCHES,
  REPORT_PATH,
  RETAINED_FINDINGS_PATH,
  reviewDirectories,
  SLOW_REVIEW_MS,
  STALL_LIMIT_MS,
  SUMMARY,
} from "./integrationReviewFixtures.ts"
import { required } from "./required.ts"
import { within } from "./timing.ts"

afterEach(() => removeFixtures(reviewDirectories.splice(0)))

test("batch reviews run concurrently up to the configured limit and findings keep source order", async () => {
  const h = await fixture("source\n".repeat(MAX_INTEGRATION_PACKET_BYTES * PARALLEL_BATCHES))
  let active = 0
  let peak = 0
  let calls = 0
  let releaseWave: () => void = () => undefined
  const waveStarted = new Promise<void>((resolve) => {
    releaseWave = resolve
  })
  const total = splitIntegrationMaterial(h.packet).length
  const verdict = await boundedIntegrationReview(
    { ...h, concurrency: PARALLEL_BATCHES },
    async (request) => {
      calls += 1
      active += 1
      peak = Math.max(peak, active)
      if (active === PARALLEL_BATCHES) {
        releaseWave()
      }
      await within(waveStarted, "the concurrent batch wave", STALL_LIMIT_MS)
      const index = Number(BATCH_INDEX.exec(request.label)?.[1]) - 1
      await new Promise((resolve) => {
        let choice: 1 | 20
        if (index === 0 || index === total - 1) {
          choice = SLOW_REVIEW_MS
        } else {
          choice = FAST_REVIEW_MS
        }
        return setTimeout(resolve, choice)
      })
      active -= 1
      if (index === 0 || index === total - 1) {
        return { verdict: "REJECT", findings: [{ title: `defect-${index}` }] }
      }
      return accept(request)
    },
  )
  expect(peak).toBe(PARALLEL_BATCHES)
  expect(calls).toBe(total)
  expect(verdict?.findings.map((finding) => finding.title)).toEqual([
    "defect-0",
    `defect-${total - 1}`,
  ])
  expect(verdict?.findings.map((finding) => finding.note)).toEqual(
    expect.arrayContaining([expect.stringContaining("Host scope")]),
  )
})

test.each(["batch", "final"])(
  "a %s rejection stops acceptance without losing the finding",
  async (phase) => {
    const h = await fixture()
    const calls: string[] = []
    const finding = {
      title: "cross-scope consumer violates the invariant",
      severity: "major" as const,
    }
    const verdict = await boundedIntegrationReview(h, (request) => {
      calls.push(request.label)
      if (phase === "batch" || request.label.startsWith("final")) {
        return { verdict: "REJECT", findings: [finding] }
      }
      return accept(request)
    })
    expect(verdict?.verdict).toBe("REJECT")
    expect(verdict?.findings.every((item) => item.title === finding.title)).toBe(true)
    if (phase === "batch") {
      expect(calls.length).toBeGreaterThan(1)
      expect(verdict?.findings).toHaveLength(calls.length)
      expect(calls.some((label) => label.startsWith("final"))).toBe(false)
    }
  },
)

test("early and late rejections are both collected on the full snapshot with their original reports intact", async () => {
  const h = await fixture()
  const total = splitIntegrationMaterial(h.packet).length
  let calls = 0
  const result = await boundedIntegrationReview(h, (request) => {
    calls += 1
    if (calls !== 1 && calls !== total) {
      return accept(request)
    }
    return parseIntegrationDecision(
      JSON.stringify({
        verdict: "REJECT",
        findings: [
          { title: `defect-${calls}`, evidence: "Original detailed proof must not be discarded" },
        ],
        [REVIEW_ID_KEY]: request.id,
      }),
      request.id,
    )
  })
  expect(calls).toBe(total)
  expect(result?.findings.map((item) => item.title)).toEqual(["defect-1", `defect-${total}`])
  const reports = await Promise.all(
    required(result, "result").findings.map((finding) =>
      readFile(
        required(
          required(
            REPORT_PATH.exec(required(finding.note, "finding note")),
            "REPORT_PATH exec finding note",
          )[1],
          "REPORT_PATH exec finding note 1",
        ),
        "utf8",
      ),
    ),
  )
  expect(
    reports.every((report) =>
      JSON.parse(report).decision.report.includes("Original detailed proof"),
    ),
  ).toBe(true)
})

test("an invalid later verdict keeps only the real findings for a fix and marks the review incomplete", async () => {
  const h = await fixture()
  let calls = 0
  const logs: string[] = []
  const verdict = await boundedIntegrationReview({ ...h, log: (line) => logs.push(line) }, () => {
    calls += 1
    if (calls === 1) {
      return { verdict: "REJECT", findings: [{ title: "known real defect" }] }
    }
    return null
  })
  expect(calls).toBe(splitIntegrationMaterial(h.packet).length)
  expect(verdict?.verdict).toBe("REJECT")
  expect(verdict?.incomplete).toBe(true)
  expect(verdict?.findings.map((finding) => finding.title)).toEqual(["known real defect"])
  // The retained evidence still records every scope that produced no verdict.
  const retained = RETAINED_FINDINGS_PATH.exec(logs.join("\n"))?.[1]
  const evidence = JSON.parse(await readFile(String(retained), "utf8"))
  expect(evidence.complete).toBe(false)
  expect(JSON.stringify(evidence.findings)).toContain("coverage cannot be accepted")
})

test("invalid delivery without any real rejection is retried, never sent to a fix pass or final review", async () => {
  const h = await fixture()
  const total = splitIntegrationMaterial(h.packet).length
  const labels: string[] = []
  const logs: string[] = []
  const verdict = await boundedIntegrationReview(
    { ...h, log: (message) => logs.push(message) },
    (request) => {
      labels.push(request.label)
      if (labels.length === total) {
        return null
      }
      return accept(request)
    },
  )
  expect(verdict).toBeNull()
  expect(labels).toHaveLength(total)
  expect(labels.every((label) => label.startsWith("batch"))).toBe(true)
  expect(logs.some((line) => line.includes("review delivery will be retried"))).toBe(true)
  expect(logs.some((line) => line.includes("finding(s) retained"))).toBe(false)
})

test("aggregated fix requests stay bounded without dropping late findings or acceptance requirements", async () => {
  const h = await fixture()
  const packet = `${h.packet}\nLAST FINDING: repair the cross-scope consumer\nALL ORIGINAL GATES REMAIN REQUIRED😀`
  const request = await boundedIntegrationFix({ ...h, packet, round: 2 })
  expect(Buffer.byteLength(request.packet)).toBeLessThanOrEqual(MAX_INTEGRATION_PACKET_BYTES)
  const manifest = JSON.parse(
    await readFile(
      required(
        required(
          FIX_MANIFEST_PATH.exec(request.packet),
          "FIX_MANIFEST_PATH exec request packet",
        )[1],
        "FIX_MANIFEST_PATH exec request packet 1",
      ),
      "utf8",
    ),
  )
  const chunks = await Promise.all(
    manifest.chunks.map((chunk: { file: string }) => readFile(chunk.file, "utf8")),
  )
  expect(chunks.join("")).toBe(packet)
  await request.verify()
  await writeFile(manifest.chunks[0].file, "waived requirements")
  await expect(request.verify()).rejects.toThrow("evidence changed")
  const small = await boundedIntegrationFix({ ...h, packet: "small fix", round: 1 })
  expect(small.packet).toBe("small fix")
  await small.verify()
})

test.each(["missing", "wrong", "oversized", "blank"])(
  "%s coverage receipts cannot accept a batch or launch the final review",
  async (kind) => {
    const h = await fixture()
    let calls = 0
    await expect(
      boundedIntegrationReview(h, (request) => {
        calls += 1
        let reviewId: string | undefined = request.id
        if (kind === "missing") {
          reviewId = undefined
        } else if (kind === "wrong") {
          reviewId = "stale"
        }
        return {
          ...accept(request),
          [REVIEW_ID_KEY]: reviewId,
          summary:
            new Map([
              ["oversized", "x".repeat(MAX_INTEGRATION_PACKET_BYTES)],
              ["blank", " \n "],
            ]).get(kind) ?? SUMMARY,
        }
      }),
    ).rejects.toThrow("Integration review acceptance has no valid bounded scope receipt")
    expect(calls).toBe(1)
  },
)
