import { afterEach, expect, test } from "bun:test"
import { readdir, readFile } from "node:fs/promises"
import { REVIEW_ID_KEY } from "../src/externalKeys.ts"
import { DIRECT_REVIEW_LABEL } from "../src/integrationLevel.ts"
import {
  integrationReceiptInstructions,
  MAX_INTEGRATION_PACKET_BYTES,
  partitionIntegrationMaterial,
  splitIntegrationMaterial,
} from "../src/integrationPacket.ts"
import { boundedIntegrationReview } from "../src/integrationReview.ts"
import type {
  IntegrationReviewProgress,
  IntegrationReviewRequest,
} from "../src/integrationReviewTypes.ts"
import { removeFixtures } from "./execution.ts"
import {
  accept,
  fixture,
  ID,
  MANIFEST_PATH,
  reviewDirectories,
} from "./integrationReviewFixtures.ts"
import { required } from "./required.ts"

afterEach(() => removeFixtures(reviewDirectories.splice(0)))

const LARGE_TEST_TIMEOUT_MS = 60_000
const MULTILEVEL_MATERIAL_BYTES = 26_000_000
const LONG_SUMMARY_CHARS = 1800
const SMALL_SCALAR_BYTES = 4

test("UTF-8 partitioning preserves every byte, including long lines and multi-byte scalar boundaries", () => {
  const text = "abc😀\n".repeat(MAX_INTEGRATION_PACKET_BYTES)
  const parts = splitIntegrationMaterial(text)
  expect(parts.join("")).toBe(text)
  expect(parts.every((part) => Buffer.byteLength(part) <= MAX_INTEGRATION_PACKET_BYTES)).toBe(true)
  expect(parts.some((part) => part.includes("�"))).toBe(false)
  expect(splitIntegrationMaterial("😀😀", SMALL_SCALAR_BYTES)).toEqual(["😀", "😀"])
  expect(() => splitIntegrationMaterial("😀", 1)).toThrow("UTF-8 scalar")
  expect(() => splitIntegrationMaterial("x", 0)).toThrow("positive integer")
  expect(splitIntegrationMaterial("")).toEqual([])
})

/** A review packet of `count` file diffs, each about `bytes` long, the `edited` one changed in place. */
function diffPacket(count: number, bytes: number, edited = -1): string {
  const sections = Array.from({ length: count }, (_, index) => {
    const line = `+line ${index}\n`
    const body = line.repeat(Math.ceil(bytes / line.length))
    if (index === edited) {
      return `diff --git a/f${index} b/f${index}\n@@ -1 +1 @@\n${body.replaceAll("+", "-")}`
    }
    return `diff --git a/f${index} b/f${index}\n@@ -1 +1 @@\n${body}`
  })
  return `# Range under review\n${sections.join("")}gate 'check' (true) -> exit 0\n`
}

test("content-defined partitioning is lossless, ends batches at section starts and re-batches only around an edit", () => {
  const sectionCount = 400
  const sectionBytes = 4096
  const editedSection = 200
  const before = partitionIntegrationMaterial(diffPacket(sectionCount, sectionBytes))
  const after = partitionIntegrationMaterial(diffPacket(sectionCount, sectionBytes, editedSection))
  expect(before.join("")).toBe(diffPacket(sectionCount, sectionBytes))
  expect(after.join("")).toBe(diffPacket(sectionCount, sectionBytes, editedSection))
  expect(before.length).toBeGreaterThan(1)
  for (const batch of before) {
    expect(Buffer.byteLength(batch)).toBeLessThanOrEqual(MAX_INTEGRATION_PACKET_BYTES)
    expect(["diff --git ", "gate '", "# "].some((start) => batch.startsWith(start))).toBe(true)
  }
  const unchanged = new Set(before)
  const rebatched = after.filter((batch) => !unchanged.has(batch))
  expect(rebatched.length).toBeGreaterThan(0)
  expect(rebatched.length).toBeLessThanOrEqual(2)
  // A section beyond the material bound is still split exactly.
  const huge = `diff --git a/big b/big\n${"x".repeat(MAX_INTEGRATION_PACKET_BYTES * 2)}`
  expect(partitionIntegrationMaterial(huge).join("")).toBe(huge)
})

test("small packets retain the ordinary fresh review without unnecessary batching or artifacts", async () => {
  const h = await fixture("small plan integration packet")
  const calls: IntegrationReviewRequest[] = []
  expect(
    await boundedIntegrationReview(h, (request) => {
      calls.push(request)
      return accept(request)
    }),
  ).toMatchObject({ verdict: "ACCEPT" })
  expect(calls).toEqual([{ packet: h.packet, label: "" }])
  expect(await readdir(h.worktree)).toEqual([])
})

test("a small packet's single review request carries the caller's abort signal", async () => {
  const h = await fixture("small plan integration packet")
  const { signal } = new AbortController()
  const calls: IntegrationReviewRequest[] = []
  await boundedIntegrationReview({ ...h, signal }, (request) => {
    calls.push(request)
    return accept(request)
  })
  expect(calls).toHaveLength(1)
  expect(calls[0]?.signal).toBe(signal)
})

test("a receipt-bound small packet gets one direct review framed by its receipt instructions", async () => {
  const h = await fixture("small final delta-closure packet")
  const calls: IntegrationReviewRequest[] = []
  const progress: IntegrationReviewProgress[] = []
  const verdict = await boundedIntegrationReview(
    { ...h, receiptId: ID, label: "final review", progress: (event) => progress.push(event) },
    (request) => {
      calls.push(request)
      return accept(request)
    },
  )
  expect(verdict).toMatchObject({ verdict: "ACCEPT", [REVIEW_ID_KEY]: ID })
  expect(calls).toEqual([
    { packet: `${h.packet}\n${integrationReceiptInstructions(ID)}`, label: "final review", id: ID },
  ])
  expect(progress.map((event) => event.label)).toEqual([DIRECT_REVIEW_LABEL, DIRECT_REVIEW_LABEL])
  expect(await readdir(h.worktree)).toEqual([])
})

test("a receipt-bound direct review refuses an acceptance with a mismatched or missing receipt", async () => {
  const h = await fixture("small final delta-closure packet")
  const input = { ...h, receiptId: ID, label: "final review" }
  await expect(
    boundedIntegrationReview(input, (request) => ({
      ...accept(request),
      [REVIEW_ID_KEY]: "other",
    })),
  ).rejects.toThrow("no valid bounded scope receipt")
  await expect(
    boundedIntegrationReview(input, (request) => ({
      verdict: "ACCEPT",
      findings: [],
      [REVIEW_ID_KEY]: request.id,
    })),
  ).rejects.toThrow("no valid bounded scope receipt")
  // Without a receipt scope the direct path keeps returning the judge's verdict.
  expect(
    await boundedIntegrationReview(h, () => ({ verdict: "ACCEPT", findings: [] })),
  ).toMatchObject({ verdict: "ACCEPT" })
})

test("a raw packet within the envelope whose receipt framing exceeds it is partitioned, never refused", async () => {
  const h = await fixture("x".repeat(MAX_INTEGRATION_PACKET_BYTES))
  expect(Buffer.byteLength(`${h.packet}\n${integrationReceiptInstructions(ID)}`)).toBeGreaterThan(
    MAX_INTEGRATION_PACKET_BYTES,
  )
  const calls: IntegrationReviewRequest[] = []
  const verdict = await boundedIntegrationReview({ ...h, receiptId: ID }, (request) => {
    calls.push(request)
    expect(Buffer.byteLength(request.packet)).toBeLessThanOrEqual(MAX_INTEGRATION_PACKET_BYTES)
    return accept(request)
  })
  expect(verdict?.verdict).toBe("ACCEPT")
  // Every partitioned scope acknowledges its own host scope id, never the direct receipt.
  expect(calls.length).toBeGreaterThan(1)
  expect(calls.some((call) => call.id === ID)).toBe(false)
  expect(calls.at(-1)?.label).toBe("final cross-cutting review")
})

test("complete packet coverage is lossless and independently acknowledged before a fresh final review", async () => {
  const h = await fixture()
  const calls: IntegrationReviewRequest[] = []
  let manifestPath = ""
  const decision = await boundedIntegrationReview(h, (request) => {
    calls.push(request)
    manifestPath = required(
      required(MANIFEST_PATH.exec(request.packet), "MANIFEST_PATH exec request packet")[1],
      "MANIFEST_PATH exec request packet 1",
    )
    expect(Buffer.byteLength(request.packet)).toBeLessThanOrEqual(MAX_INTEGRATION_PACKET_BYTES)
    expect(request.packet).toContain(`${h.base}..${h.head}`)
    expect(request.packet).toContain("Owner-authorized")
    return accept(request)
  })
  expect(decision?.verdict).toBe("ACCEPT")
  expect(calls.at(-1)?.label).toBe("final cross-cutting review")
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
  let offset = 0
  let reconstructed = ""
  const contents = await Promise.all(
    manifest.chunks.map((node: { evidence: { file: string } }) =>
      readFile(node.evidence.file, "utf8"),
    ),
  )
  for (const [index, node] of manifest.chunks.entries()) {
    expect(node.start).toBe(offset)
    const chunk = required(contents[index], "contents index")
    reconstructed += chunk
    offset = node.end
    expect(Buffer.byteLength(reconstructed)).toBe(offset)
    expect(calls.filter((call) => call.id === node.id)).toHaveLength(1)
  }
  expect(reconstructed).toBe(h.packet)
  expect(await readFile(manifest.original.file, "utf8")).toBe(h.packet)
  expect(calls.filter((call) => call.label.startsWith("batch"))).toHaveLength(
    manifest.chunks.length,
  )
})

test(
  "synthesis itself remains bounded and reduces receipts hierarchically instead of imposing a plan-size ceiling",
  async () => {
    const h = await fixture("x".repeat(MULTILEVEL_MATERIAL_BYTES))
    const labels: string[] = []
    const progress: IntegrationReviewProgress[] = []
    expect(
      (
        await boundedIntegrationReview(
          { ...h, progress: (event) => progress.push(event) },
          (request) => {
            expect(Buffer.byteLength(request.packet)).toBeLessThanOrEqual(
              MAX_INTEGRATION_PACKET_BYTES,
            )
            labels.push(request.label)
            return accept(request, "S".repeat(LONG_SUMMARY_CHARS))
          },
        )
      )?.verdict,
    ).toBe("ACCEPT")
    expect(labels.some((label) => label.startsWith("synthesis tier"))).toBe(true)
    expect(labels.at(-1)).toBe("final cross-cutting review")
    // Every level announces 0/N before its first session completes, so the
    // dashboard never keeps showing a finished level.
    const levels = [...new Set(progress.map((event) => event.label))]
    expect(levels.some((label) => label.startsWith("synthesis tier"))).toBe(true)
    for (const label of levels) {
      expect(progress.find((event) => event.label === label)?.completed).toBe(0)
    }
  },
  LARGE_TEST_TIMEOUT_MS,
)
