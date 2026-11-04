import { REVIEW_ID_KEY } from "./externalKeys.ts"
import type { Finding, Verdict } from "./types.ts"

/**
 * Where a run remembers accepted batch receipts, and the pinned reviewer model
 * they were judged on, so an interrupted review resumes from them.
 */
interface ReceiptLedger {
  path: string
  reviewer: string
}

/** A batch acceptance must acknowledge its exact host scope and supply bounded cross-cutting evidence. */
interface IntegrationDecision extends Verdict {
  [REVIEW_ID_KEY]?: string
  summary?: string
  report?: string
}

/** Each invocation is a fresh, independently checked review session; no receipts survive a changed snapshot. */
interface IntegrationReviewRequest {
  packet: string
  label: string
  id?: string
  directory?: string
  /**
   * Aborts when this scope's result can no longer count: the run was cancelled or a
   * sibling scope of the same level failed. Judges should cancel the session's work.
   */
  signal?: AbortSignal
}

/**
 * A bounded review's verdict. `incomplete` marks a REJECT from a level where
 * some scopes also produced no valid verdict: its findings are the real
 * rejections only, and the material of the scopes without a verdict was not
 * reviewed, so the caller must review that range again.
 */
interface IntegrationReviewVerdict extends Verdict {
  incomplete?: true
}

/** Bounded progress for one review level or final synthesis. */
interface IntegrationReviewProgress {
  completed: number
  total: number
  label: string
}

type IsolateReview<T> = (work: (directory: string) => Promise<T>) => Promise<T>

interface Evidence {
  file: string
  sha256: string
  bytes: number
}

interface ReviewNode {
  id: string
  start: number
  end: number
  evidence: Evidence
  material: string
}

interface ReviewContext {
  directory: string
  manifest: string
  base: string
  head: string
  worktree: string
  authorizationPath?: string
  files: Evidence[]
  judge: (
    request: IntegrationReviewRequest,
  ) => IntegrationDecision | null | Promise<IntegrationDecision | null>
  signal?: AbortSignal
  log?: (message: string) => void
  isolate?: IsolateReview<IntegrationDecision | null>
  progress?: (progress: IntegrationReviewProgress) => void
  ledger?: ReceiptLedger
  /** Serializes this review's ledger writes across concurrently judged batches. */
  ledgerWrites: <T>(work: () => Promise<T>) => Promise<T>
}

type ScopeOutcome = { node: ReviewNode } | { findings: Finding[]; invalid?: boolean }

interface FinishReviewOptions {
  context: ReviewContext
  accepted: ReviewNode[]
  total: number
  concurrency: number
  tier?: number
}

export type {
  Evidence,
  FinishReviewOptions,
  IntegrationDecision,
  IntegrationReviewProgress,
  IntegrationReviewRequest,
  IntegrationReviewVerdict,
  IsolateReview,
  ReceiptLedger,
  ReviewContext,
  ReviewNode,
  ScopeOutcome,
}
