import { expect, test } from "bun:test"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { REVIEW_ID_KEY } from "../src/externalKeys.ts"
import { parseIntegrationDecision } from "../src/integrationDecision.ts"
import { boundedIntegrationFix } from "../src/integrationFixes.ts"
import { DIRECT_REVIEW_LABEL } from "../src/integrationLevel.ts"
import {
  integrationReceiptInstructions,
  MAX_INTEGRATION_PACKET_BYTES,
  partitionIntegrationMaterial,
  RECEIPT_SUMMARY_BYTES,
  splitIntegrationMaterial,
} from "../src/integrationPacket.ts"
import { boundedIntegrationReview } from "../src/integrationReview.ts"
import type {
  IntegrationReviewProgress,
  IntegrationReviewRequest,
} from "../src/integrationReviewTypes.ts"
import { scratchDirectories } from "./execution.ts"
import { required } from "./required.ts"
import { within } from "./timing.ts"

const LARGE_TEST_TIMEOUT_MS = 60_000
const MULTILEVEL_MATERIAL_BYTES = 26_000_000
const LONG_SUMMARY_CHARS = 1800
const SMALL_SCALAR_BYTES = 4
const PARALLEL_BATCHES = 3
const SLOW_REVIEW_MS = 20
const FAST_REVIEW_MS = 1
const STALL_LIMIT_MS = 10_000
const BATCH_INDEX = /batch (\d+)\//u
const BATCH_TOTAL = /batch \d+\/(\d+)/u
const ID = "bound-scope"
const SUMMARY =
  "Checked shared parser inputs, consumers and fail-closed ownership boundaries against source and gate evidence."
const MANIFEST_PATH = /Read the host manifest at (.+?);/u
const REPORT_PATH = /complete reviewer report and evidence: (.+)$/u
const RETAINED_FINDINGS_PATH = /finding\(s\) retained at (.+?);/u
const FIX_MANIFEST_PATH = /preserved losslessly in (.+?manifest\.json)/u

const scratch = scratchDirectories("makina-bounded-review-")

async function fixture(packet = "source\n".repeat(MAX_INTEGRATION_PACKET_BYTES)) {
  const root = await scratch()
  return {
    packet,
    base: "published-oid",
    head: "reviewed-oid",
    worktree: root,
    evidenceRoot: join(root, "reviews"),
  }
}

function accept(request: IntegrationReviewRequest, summary = SUMMARY) {
  return { verdict: "ACCEPT" as const, findings: [], [REVIEW_ID_KEY]: request.id, summary }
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
