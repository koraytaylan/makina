import { afterEach, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { REVIEW_ID_KEY } from "../src/externalKeys.ts"
import { parseIntegrationDecision } from "../src/integrationDecision.ts"
import {
  MAX_INTEGRATION_PACKET_BYTES,
  partitionIntegrationMaterial,
  RECEIPT_SUMMARY_BYTES,
  splitIntegrationMaterial,
} from "../src/integrationPacket.ts"
import { boundedIntegrationReview } from "../src/integrationReview.ts"
import type { IntegrationReviewRequest } from "../src/integrationReviewTypes.ts"
import { removeFixtures } from "./execution.ts"
import {
  accept,
  BATCH_INDEX,
  BATCH_TOTAL,
  FAST_REVIEW_MS,
  fixture,
  ID,
  MANIFEST_PATH,
  PARALLEL_BATCHES,
  reviewDirectories,
  STALL_LIMIT_MS,
  SUMMARY,
} from "./integrationReviewFixtures.ts"
import { required } from "./required.ts"

afterEach(() => removeFixtures(reviewDirectories.splice(0)))

test.each(["original", "chunk", "manifest"])(
  "reviewer mutation of %s evidence invalidates the whole review",
  async (kind) => {
    const h = await fixture()
    await expect(
      boundedIntegrationReview(h, async (request) => {
        const path = required(
          required(MANIFEST_PATH.exec(request.packet), "MANIFEST_PATH exec request packet")[1],
          "MANIFEST_PATH exec request packet 1",
        )
        const manifest = JSON.parse(await readFile(path, "utf8"))
        let target: string
        if (kind === "manifest") {
          target = path
        } else if (kind === "original") {
          target = manifest.original.file
        } else {
          target = manifest.chunks[0].evidence.file
        }
        await writeFile(target, "forged evidence")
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
      calls += 1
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
        fresh += 1
        return accept(request)
      })
    )?.verdict,
  ).toBe("ACCEPT")
  expect(fresh).toBeGreaterThan(1)
})

test("an interrupted or re-pinned review reuses accepted batches of identical material, but synthesis and changed scopes judge afresh", async () => {
  const h = await fixture()
  const ledger = { path: join(h.worktree, "receipts.json"), reviewer: "provider/reviewer" }
  const interrupted = new AbortController()
  let judged = 0
  // The first review accepts one batch, then is interrupted.
  await expect(
    boundedIntegrationReview({ ...h, ledger, signal: interrupted.signal }, (request) => {
      judged += 1
      if (judged > 1) {
        interrupted.abort(new Error("plugin reload"))
      }
      return accept(request)
    }),
  ).rejects.toThrow("plugin reload")
  const resumed: IntegrationReviewRequest[] = []
  const decision = await boundedIntegrationReview({ ...h, ledger }, (request) => {
    resumed.push(request)
    return accept(request)
  })
  expect(decision?.verdict).toBe("ACCEPT")
  const batches = resumed.filter((request) => request.label.startsWith("batch"))
  const total = Number(BATCH_TOTAL.exec(String(batches[0]?.label))?.[1])
  // Every batch the first review accepted is reused; the rest and the final review are judged.
  expect(batches.length).toBeLessThan(total)
  expect(resumed.at(-1)?.label).toBe("final cross-cutting review")
  const judgedBatches = async (input: typeof h & { ledger: typeof ledger }) => {
    const fresh: IntegrationReviewRequest[] = []
    await boundedIntegrationReview(input, (request) => {
      fresh.push(request)
      return accept(request)
    })
    return fresh.filter((request) => request.label.startsWith("batch")).length
  }
  // Byte-identical material keeps its receipts on a new pinned range (a fix round or a
  // repaired baseline), while another reviewer model judges each distinct material once.
  expect(await judgedBatches({ ...h, ledger, head: "another-oid" })).toBe(0)
  const distinct = new Set(partitionIntegrationMaterial(h.packet)).size
  expect(distinct).toBeLessThanOrEqual(total)
  expect(await judgedBatches({ ...h, ledger: { ...ledger, reviewer: "provider/other" } })).toBe(
    distinct,
  )
  // Trailing material that changed (such as fresh gate output) re-judges only its own batch.
  expect(await judgedBatches({ ...h, ledger, packet: `${h.packet}x` })).toBe(1)
})

test("a rejected batch is never remembered, and a corrupt ledger reuses nothing", async () => {
  const h = await fixture()
  const ledger = { path: join(h.worktree, "receipts.json"), reviewer: "provider/reviewer" }
  const rejected = await boundedIntegrationReview({ ...h, ledger }, (request) => ({
    verdict: "REJECT" as const,
    findings: [{ title: `defect in ${request.id}`, severity: "major" as const }],
  }))
  expect(rejected?.verdict).toBe("REJECT")
  expect(await readFile(ledger.path, "utf8").catch(() => "absent")).toBe("absent")
  await writeFile(ledger.path, "{not json")
  let judged = 0
  await boundedIntegrationReview({ ...h, ledger }, (request) => {
    judged += 1
    return accept(request)
  })
  const remembered = JSON.parse(await readFile(ledger.path, "utf8")) as Record<string, string>
  // Every batch was judged afresh, and only accepted batches (never the final review) are remembered.
  expect(Object.keys(remembered).length).toBe(judged - 1)
})

test("batch receipt parsing preserves real rejections, requires the exact scope and a nonempty synthesis, and bounds a long one", () => {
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
  // An oversized summary is shortened by the host, within the bound and marked, never refused.
  const long = `${"head ".repeat(MAX_INTEGRATION_PACKET_BYTES)}😀 tail`
  const bounded = parseIntegrationDecision(
    JSON.stringify(accept({ packet: "", label: "", id: ID }, long)),
    ID,
  )?.summary
  expect(bounded).toBeDefined()
  expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(RECEIPT_SUMMARY_BYTES)
  expect(bounded).toStartWith("head head")
  expect(bounded).toContain("characters omitted")
  expect(bounded).not.toContain("\uFFFD")
  expect(
    parseIntegrationDecision('{"verdict":"ACCEPT","findings":[{"title":"real defect"}]}', ID)
      ?.verdict,
  ).toBe("REJECT")
  expect(parseIntegrationDecision('{"verdict":"ACCEPT","findings":[]}')?.verdict).toBe("ACCEPT")
  expect(parseIntegrationDecision("no verdict", ID)).toBeNull()
})

test("a slow batch never stalls queued batches that an idle reviewer could take", async () => {
  const h = await fixture("source\n".repeat(MAX_INTEGRATION_PACKET_BYTES * PARALLEL_BATCHES))
  const total = splitIntegrationMaterial(h.packet).length
  let othersDone = 0
  let releaseSlow: () => void = () => undefined
  const othersFinished = new Promise<void>((resolve) => {
    releaseSlow = resolve
  })
  const verdict = await boundedIntegrationReview({ ...h, concurrency: 2 }, async (request) => {
    const index = Number(BATCH_INDEX.exec(request.label)?.[1]) - 1
    if (index === 0) {
      // Static striping would queue later batches behind this one and never finish.
      await Promise.race([
        othersFinished,
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error("queued batches stalled")), STALL_LIMIT_MS),
        ),
      ])
    } else if (request.label.startsWith("batch")) {
      othersDone += 1
      if (othersDone === total - 1) {
        releaseSlow()
      }
    }
    return accept(request)
  })
  expect(verdict?.verdict).toBe("ACCEPT")
  expect(othersDone).toBe(total - 1)
})

test("a failed batch aborts in-flight siblings, starts no new scope and keeps its own error", async () => {
  const h = await fixture("source\n".repeat(MAX_INTEGRATION_PACKET_BYTES * PARALLEL_BATCHES))
  const labels: string[] = []
  let siblingSignal: AbortSignal | undefined
  await expect(
    boundedIntegrationReview({ ...h, concurrency: 2 }, async (request) => {
      labels.push(request.label)
      const index = Number(BATCH_INDEX.exec(request.label)?.[1]) - 1
      if (index === 1) {
        siblingSignal = request.signal
        await new Promise((resolve) => request.signal?.addEventListener("abort", resolve))
        throw new Error("sibling session cancelled")
      }
      await new Promise((resolve) => setTimeout(resolve, FAST_REVIEW_MS))
      throw new Error("provider.invalid-request HTTP 413")
    }),
  ).rejects.toThrow("HTTP 413")
  expect(siblingSignal?.aborted).toBe(true)
  expect(labels).toHaveLength(2)
})

test("receipt parsing uses the authoritative verdict object and rejects an unbounded summary", () => {
  const receipt = { verdict: "ACCEPT", findings: [], [REVIEW_ID_KEY]: ID, summary: SUMMARY }
  const quoted = `Example: {"verdict":"ACCEPT","findings":[]}\n${JSON.stringify(receipt)}`
  expect(parseIntegrationDecision(quoted, ID)).toEqual({
    verdict: "ACCEPT",
    findings: [],
    [REVIEW_ID_KEY]: ID,
    summary: SUMMARY,
  })
  expect(parseIntegrationDecision(JSON.stringify({ ...receipt, summary: "\t \n" }), ID)).toBeNull()
  expect(
    parseIntegrationDecision(JSON.stringify({ ...receipt, summary: ["not", "text"] }), ID),
  ).toBeNull()
})
