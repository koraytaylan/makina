import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  boundedIntegrationReview,
  type IntegrationReviewRequest,
  MAX_INTEGRATION_PACKET_BYTES,
  parseIntegrationDecision,
  splitIntegrationMaterial,
} from "../src/integrationReview.ts"

const roots: string[] = []
const LARGE_TEST_TIMEOUT_MS = 60_000
const MULTILEVEL_MATERIAL_BYTES = 26_000_000
const LONG_SUMMARY_CHARS = 1800
const SMALL_SCALAR_BYTES = 4
const ID = "bound-scope"
const SUMMARY =
  "Checked shared parser inputs, consumers and fail-closed ownership boundaries against source and gate evidence."
const MANIFEST_PATH = /Read the host manifest at (.+?);/u

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(packet = "source\n".repeat(MAX_INTEGRATION_PACKET_BYTES)) {
  const root = await mkdtemp(join(tmpdir(), "makina-bounded-review-"))
  roots.push(root)
  return {
    packet,
    base: "published-oid",
    head: "reviewed-oid",
    worktree: root,
    evidenceRoot: join(root, "reviews"),
  }
}

function accept(request: IntegrationReviewRequest, summary = SUMMARY) {
  return { verdict: "ACCEPT" as const, findings: [], review_id: request.id, summary }
}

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

test("complete packet coverage is lossless and independently acknowledged before a fresh final review", async () => {
  const h = await fixture()
  const calls: IntegrationReviewRequest[] = []
  let manifestPath = ""
  const decision = await boundedIntegrationReview(h, (request) => {
    calls.push(request)
    manifestPath = MANIFEST_PATH.exec(request.packet)![1]!
    expect(Buffer.byteLength(request.packet)).toBeLessThanOrEqual(MAX_INTEGRATION_PACKET_BYTES)
    expect(request.packet).toContain(`${h.base}..${h.head}`)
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
    const chunk = contents[index]!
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
    expect(
      (
        await boundedIntegrationReview(h, (request) => {
          expect(Buffer.byteLength(request.packet)).toBeLessThanOrEqual(
            MAX_INTEGRATION_PACKET_BYTES,
          )
          labels.push(request.label)
          return accept(request, "S".repeat(LONG_SUMMARY_CHARS))
        })
      )?.verdict,
    ).toBe("ACCEPT")
    expect(labels.some((label) => label.startsWith("synthesis tier"))).toBe(true)
    expect(labels.at(-1)).toBe("final cross-cutting review")
  },
  LARGE_TEST_TIMEOUT_MS,
)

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
      return phase === "batch" || request.label.startsWith("final")
        ? { verdict: "REJECT", findings: [finding] }
        : accept(request)
    })
    expect(verdict).toEqual({ verdict: "REJECT", findings: [finding] })
    if (phase === "batch") expect(calls).toHaveLength(1)
  },
)

test.each(["missing", "wrong", "oversized"])(
  "%s coverage receipts cannot accept a batch or launch the final review",
  async (kind) => {
    const h = await fixture()
    let calls = 0
    await expect(
      boundedIntegrationReview(h, (request) => {
        calls++
        return {
          ...accept(request),
          review_id: kind === "missing" ? undefined : kind === "wrong" ? "stale" : request.id,
          summary: kind === "oversized" ? "x".repeat(MAX_INTEGRATION_PACKET_BYTES) : SUMMARY,
        }
      }),
    ).rejects.toThrow("scope receipt")
    expect(calls).toBe(1)
  },
)

test.each(["original", "chunk", "manifest"])(
  "reviewer mutation of %s evidence invalidates the whole review",
  async (kind) => {
    const h = await fixture()
    await expect(
      boundedIntegrationReview(h, async (request) => {
        const path = MANIFEST_PATH.exec(request.packet)![1]!
        const manifest = JSON.parse(await readFile(path, "utf8"))
        await writeFile(
          kind === "manifest"
            ? path
            : kind === "original"
              ? manifest.original.file
              : manifest.chunks[0].evidence.file,
          "forged evidence",
        )
        return accept(request)
      }),
    ).rejects.toThrow("evidence changed")
  },
)

test("transport failure and cancellation never reuse accepted partial coverage", async () => {
  const h = await fixture()
  let calls = 0
  await expect(
    boundedIntegrationReview(h, () => {
      calls++
      throw new Error("provider.invalid-request HTTP 413")
    }),
  ).rejects.toThrow("HTTP 413")
  expect(calls).toBe(1)
  const cancellation = new AbortController()
  await expect(
    boundedIntegrationReview({ ...h, signal: cancellation.signal }, (request) => {
      cancellation.abort(new Error("cancelled review"))
      return accept(request)
    }),
  ).rejects.toThrow("cancelled review")
  let fresh = 0
  expect(
    (
      await boundedIntegrationReview(h, (request) => {
        fresh++
        return accept(request)
      })
    )?.verdict,
  ).toBe("ACCEPT")
  expect(fresh).toBeGreaterThan(1)
})

test("batch receipt parsing preserves real rejections and requires the exact scope and bounded nonempty synthesis", () => {
  expect(
    parseIntegrationDecision(JSON.stringify(accept({ packet: "", label: "", id: ID })), ID)
      ?.review_id,
  ).toBe(ID)
  expect(parseIntegrationDecision('{"verdict":"ACCEPT","findings":[]}', ID)).toBeNull()
  expect(
    parseIntegrationDecision(
      JSON.stringify({ ...accept({ packet: "", label: "", id: ID }), summary: " " }),
      ID,
    ),
  ).toBeNull()
  expect(
    parseIntegrationDecision(JSON.stringify(accept({ packet: "", label: "", id: "stale" })), ID),
  ).toBeNull()
  expect(
    parseIntegrationDecision(
      JSON.stringify(
        accept({ packet: "", label: "", id: ID }, "x".repeat(MAX_INTEGRATION_PACKET_BYTES)),
      ),
      ID,
    ),
  ).toBeNull()
  expect(
    parseIntegrationDecision('{"verdict":"ACCEPT","findings":[{"title":"real defect"}]}', ID)
      ?.verdict,
  ).toBe("REJECT")
  expect(parseIntegrationDecision('{"verdict":"ACCEPT","findings":[]}')?.verdict).toBe("ACCEPT")
  expect(parseIntegrationDecision("no verdict", ID)).toBeNull()
})
