import { mkdir, readFile } from "node:fs/promises"
import { dirname } from "node:path"
import { REVIEW_ID_KEY } from "./externalKeys.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  unlessMissing,
  writeFileAtomic,
} from "./fsPath.ts"
import { validReceipt } from "./integrationDecision.ts"
import type {
  IntegrationDecision,
  ReceiptLedger,
  ReviewContext,
  ReviewNode,
} from "./integrationReviewTypes.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { isPlainRecord } from "./record.ts"
import { sha256Hex } from "./sha256.ts"

/** Bound on remembered batch receipts per run; the oldest receipt is forgotten first. */
const MAX_LEDGER_RECEIPTS = 512

/**
 * The ledger key of one batch: the reviewer model and the exact bytes of its
 * material. Neither the pinned range nor the batch's offset in the packet is
 * part of it, so byte-identical material keeps its receipt across fix rounds,
 * resumes and repairs of the run, while synthesis and the final review, which
 * judge the whole range, are always fresh.
 */
function ledgerKey(ledger: ReceiptLedger, node: ReviewNode): string {
  return sha256Hex(JSON.stringify([ledger.reviewer, sha256Hex(node.material)]))
}

/** The run's remembered receipts; an unparsable or malformed ledger remembers nothing. */
async function readLedger(ledger: ReceiptLedger): Promise<Record<string, string>> {
  const text = await unlessMissing(readFile(ledger.path, "utf8"))
  if (text === undefined) {
    return {}
  }
  const parsed = parseJsonText(text)
  if (!isPlainRecord(parsed)) {
    return {}
  }
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  )
}

/**
 * The accepted receipt an earlier review of this run recorded for byte-identical
 * batch material and the same reviewer model, re-issued for this
 * scope; never a rejection, a synthesis or a final acceptance.
 */
async function rememberedDecision(
  context: ReviewContext,
  node: ReviewNode,
): Promise<IntegrationDecision | undefined> {
  const { ledger } = context
  if (!ledger) {
    return undefined
  }
  const summary = (await readLedger(ledger))[ledgerKey(ledger, node)]
  if (summary === undefined) {
    return undefined
  }
  const decision = { verdict: "ACCEPT" as const, findings: [], [REVIEW_ID_KEY]: node.id, summary }
  if (!validReceipt(decision, node.id)) {
    return undefined
  }
  return decision
}

/** Remember one accepted batch receipt, forgetting the oldest beyond {@link MAX_LEDGER_RECEIPTS}. */
function rememberDecision(
  context: ReviewContext,
  node: ReviewNode,
  decision: IntegrationDecision,
): Promise<void> {
  const { ledger } = context
  if (!(ledger && decision.verdict === "ACCEPT" && decision.summary !== undefined)) {
    return Promise.resolve()
  }
  const { summary } = decision
  return context.ledgerWrites(async () => {
    const receipts = { ...(await readLedger(ledger)), [ledgerKey(ledger, node)]: summary }
    const keys = Object.keys(receipts)
    for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_LEDGER_RECEIPTS))) {
      delete receipts[stale]
    }
    await mkdir(dirname(ledger.path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
    await writeFileAtomic(ledger.path, JSON.stringify(receipts), { mode: PRIVATE_FILE_MODE })
  })
}

export { rememberDecision, rememberedDecision }
