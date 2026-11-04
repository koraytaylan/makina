import { createHash } from "node:crypto"
import { mkdir, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { directApprovalSentence, hasApprovalCommand } from "./approvalWording.ts"
import { frameRecord, snapshotEntry } from "./checkoutSnapshot.ts"
import { APPROVE_COMMAND_NAME, SUMMARY_COMMAND_NAME } from "./commandText.ts"
import { loadFactoryConfig } from "./config.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import {
  EXECUTION_DIRECTORY,
  EXECUTION_FIXTURE_DIRECTORY,
  planRecordPrefix,
} from "./executionContract.ts"
import { PARENT_ID_KEY } from "./externalKeys.ts"
import {
  finishTrackedSession,
  spawnTrackedSession,
  type TrackedSessionDeps,
} from "./factoryContext.ts"
import { type ReadinessModelLookup, verifyPlanningExecution } from "./feasibility.ts"
import { lstatIfPresent, unlessMissing } from "./fsPath.ts"
import { gitCommonDir, gitOk, revParse, statusClean, WITHOUT_HOOKS } from "./git.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { jsonSpans } from "./jsonSpans.ts"
import { isolatedCheckout, logCheckoutCleanup } from "./lifecycle.ts"
import { packetFilenamePattern } from "./patterns.ts"
import { MAKINA_PERMISSIONS } from "./permissions.ts"
import { validatePlan } from "./plan.ts"
import {
  createPlanningBranch,
  initialPlanningIssues,
  listPlanningRecords,
  safePlanningParents,
  sameDependencies,
  savePlanningRecord,
  validatePlanningRecord,
} from "./planningBranch.ts"
import { PlanningPool } from "./planningPool.ts"
import {
  discoveryPrompt,
  packetPrompt,
  planAuthorPrompt,
  planningAttachments,
  planningReviewPrompt,
} from "./planningPrompts.ts"
import type { PlanBrief, PlanningRun } from "./planningTypes.ts"
import {
  PLAN_DOCUMENTS,
  PLAN_RECORDS_ROOT,
  planDirPath,
  planRecordDir,
  TASK_PACKETS_DIRECTORY,
} from "./planPaths.ts"
import { isPlainRecord } from "./record.ts"
import { CHECKOUT_ONLY_RULE } from "./roleCheckoutOnly.ts"
import { createKeyedSerializer, foldSequentially, forEachSequentially } from "./sequential.ts"
import {
  type PromptAttachments,
  promptAndExtract,
  resolveRoleModels,
  roleMilestone,
  type SessionApi,
  sessionCheckoutRoot,
  taskRoleApi,
} from "./sessions.ts"
import { structuredReply } from "./structuredReply.ts"
import type { PermissionRule, Plan, ToolCalling } from "./types.ts"

/** The `makina_plan` actions, in schema order; the single source for the tool schema and dispatch. */
const PLANNING_ACTIONS = ["discover", "author", "packet", "retire", "checkpoint"] as const

/** One `makina_plan` action the tool schema accepts. */
type PlanningAction = (typeof PLANNING_ACTIONS)[number]

// Checkpointable plan record paths, as listed to an architect: "A, B, C or D".
const CHECKPOINT_PATHS = `${PLAN_DOCUMENTS.join(", ")} or ${EXECUTION_FIXTURE_DIRECTORY}`
/** Planning role models: packet authors run on the reviewer model, every other session on the architect model. */
const PLANNING_ROLES = ["architect", "reviewer"] as const
// Case-insensitive prefix: reject, rejects, rejected and rejection all record a rejection.
const REJECT_DECISION = /\breject/iu
const ACCEPT_DECISION = /\bACCEPT\b/u
// A negation within two words before an accept ("would not ACCEPT", "can't really accept")
// withholds acceptance; "acceptance" is excluded so "nothing blocks acceptance" stays neutral.
const NEGATED_ACCEPT =
  /\b(?:not|never|no|cannot|cant|wont|dont|\w+n['\u2019]t|unable\s+to)\s+(?:\w+\s+){0,2}accept(?!ance)/iu
/** Finding severities that block planning acceptance. */
const BLOCKING_SEVERITY_VALUES = ["medium", "high", "critical"] as const
type BlockingSeverity = (typeof BLOCKING_SEVERITY_VALUES)[number]
const isBlockingSeverity = (value: unknown): value is BlockingSeverity =>
  (BLOCKING_SEVERITY_VALUES as readonly unknown[]).includes(value)
const SEVERITY_ALTERNATION = `(?:${BLOCKING_SEVERITY_VALUES.join("|")})`
// A severity used as a finding label ("(high)", "critical:", "severity: medium") records a
// finding; bare mentions such as "no medium-or-higher findings" do not.
const LABELED_SEVERITY = new RegExp(
  `[([]\\s*${SEVERITY_ALTERNATION}\\s*[)\\]]|\\b${SEVERITY_ALTERNATION}\\s*:|\\bseverity\\W{0,3}${SEVERITY_ALTERNATION}\\b`,
  "iu",
)
// Fields a format correction may repair on an otherwise preserved invalid finding.
const CORRECTABLE_FINDING_KEYS = new Set(["severity", "plan"])
// Bound a role reply quoted in an error; head and tail keep its opening and final status line.
const MAX_REPLY_EXCERPT_CHARACTERS = 2000

/**
 * Quote a role reply in a host error without flooding the chat: replies within
 * {@link MAX_REPLY_EXCERPT_CHARACTERS} are unchanged, longer ones keep their head and
 * tail (where the BLOCKED/COMPLETE status line usually is) around an explicit marker.
 */
function replyExcerpt(reply: string): string {
  return excerpt(reply, MAX_REPLY_EXCERPT_CHARACTERS)
}

/**
 * A bound architect's request that is rejected before admission: the architect may
 * correct it in the same session, so it never cancels the role or its batch.
 */
class CorrectablePlanningRequest extends Error {}

interface PlanningRegistry {
  owners: Map<string, Planning>
  activeRepositories: Set<string>
}

// Location-scoped plugin instances must dispatch to the host that admitted the session.
// Keep ownership across module reloads, but never transfer a disposed owner's authority.
function planningRegistry(): PlanningRegistry {
  return reloadSafeRegistry<PlanningRegistry>("planning-owners", () => ({
    owners: new Map<string, Planning>(),
    activeRepositories: new Set<string>(),
  }))
}

interface PlanningBinding {
  run: PlanningRun
  plan?: PlanBrief
  release?: () => void
  nested: number
  packets: Set<string>
  /** Set once the owning role released its slot for good; a late re-acquire must not outlive it. */
  finished?: boolean
}

type BoundPlanningInput =
  | { action: Extract<PlanningAction, "checkpoint"> }
  | { action: Extract<PlanningAction, "packet">; file: string; instructions: string }
  | { action: Extract<PlanningAction, "retire">; file: string }

function boundPlanningInput(input: {
  action?: string
  file?: string
  instructions?: string
}): BoundPlanningInput {
  if (input.action === ("checkpoint" satisfies PlanningAction)) {
    return { action: "checkpoint" }
  }
  if (input.action === ("retire" satisfies PlanningAction)) {
    // The same filename contract as packet authoring, so only a task packet can be removed.
    if (typeof input.file !== "string" || !packetFilenamePattern.test(input.file)) {
      throw new CorrectablePlanningRequest("retire requires an existing WWSS-slug.md packet file")
    }
    return { action: "retire", file: input.file }
  }
  if (input.action !== ("packet" satisfies PlanningAction)) {
    throw new CorrectablePlanningRequest(
      "bound plan architects may only request packet, retire or checkpoint actions",
    )
  }
  if (
    typeof input.file !== "string" ||
    !packetFilenamePattern.test(input.file) ||
    typeof input.instructions !== "string" ||
    !input.instructions.trim()
  ) {
    throw new CorrectablePlanningRequest(
      "packet requires a WWSS-slug.md file and complete task instructions",
    )
  }
  return { action: "packet", file: input.file, instructions: input.instructions }
}

interface PlanningFinding {
  severity: BlockingSeverity
  plan: string
  message: string
}

interface PlanningRole {
  title: string
  prompt: string
  plan?: PlanBrief
  files?: string[]
  reviewerModel?: boolean
  /** Checkout the session works in; defaults to the run's planning checkout. */
  directory?: string
  /** Forward the invoking request's attachments (discovery and plan owners only). */
  forwardAttachments?: boolean
  review?: {
    plans: PlanBrief[]
    assertUnchanged: () => Promise<void>
  }
}

function reviewFormatIssue(reply: string, plans: PlanBrief[]): string | undefined {
  try {
    planningFindings(reply, plans)
    return undefined
  } catch (error) {
    return errorMessage(error)
  }
}

const DISCARDED_REJECTION = "planning review format correction discarded a rejection"
const CHANGED_REVIEW = "planning review format correction changed existing decision or findings"

/**
 * Whether unrecorded review text may be corrected to zero findings: it must state an
 * explicit ACCEPT that is not negated, and no rejection or severity-labeled finding.
 */
function explicitAcceptance(text: string): boolean {
  return ACCEPT_DECISION.test(text) && !nonAcceptanceSignal(text)
}

/** Whether review text states a rejection, a negated accept, or a severity-labeled finding. */
function nonAcceptanceSignal(text: string): boolean {
  return REJECT_DECISION.test(text) || NEGATED_ACCEPT.test(text) || LABELED_SEVERITY.test(text)
}

/**
 * Whether review fields outside `findings` signal non-acceptance: a rejection, a
 * negated accept, a severity-labeled finding, or any non-empty array (such as
 * off-schema `issues`). Absent fields, as in the canonical `{"findings":[]}`, do not.
 */
function rejectsOutsideFindings(rest: Record<string, unknown>): boolean {
  return nonAcceptanceSignal(JSON.stringify(rest)) || hasNonEmptyArray(rest)
}

/** Whether any review field outside findings is a non-empty array (such as off-schema issues). */
function hasNonEmptyArray(rest: Record<string, unknown>): boolean {
  return Object.values(rest).some((value) => Array.isArray(value) && value.length > 0)
}

/**
 * Whether a parsed review value is present and non-empty: a non-blank string, a
 * non-empty array or object, `true`, or any number.
 */
function hasContent(value: unknown): boolean {
  if (value === undefined || value === null || value === false) {
    return false
  }
  if (typeof value === "string") {
    return value.trim() !== ""
  }
  if (Array.isArray(value)) {
    return value.length > 0
  }
  if (typeof value === "object") {
    return Object.keys(value).length > 0
  }
  return true
}

/**
 * Whether a parsed original review, outside its findings array, explicitly accepts:
 * an ACCEPT decision with no REJECT or severity-labeled finding, no non-empty array
 * (such as off-schema `issues`), and no present non-array `findings` value.
 */
function parsedAcceptance(before: Record<string, unknown>): boolean {
  const { findings, ...rest } = before
  return (
    ACCEPT_DECISION.test(JSON.stringify(rest)) &&
    !rejectsOutsideFindings(rest) &&
    (Array.isArray(findings) || !hasContent(findings))
  )
}

/** Whether one raw finding already passes {@link planningFindings} validation. */
function validPlanningFinding(finding: unknown, plans: PlanBrief[]): boolean {
  if (!isPlainRecord(finding)) {
    return false
  }
  if (finding.severity === "low") {
    return true
  }
  return (
    isBlockingSeverity(finding.severity) &&
    plans.some((plan) => plan.slug === finding.plan) &&
    typeof finding.message === "string" &&
    finding.message.trim() !== ""
  )
}

/**
 * Whether a corrected finding faithfully repairs an invalid original: same message and
 * every other field, a blocking severity (unchanged when the original was already
 * blocking) and an assigned plan. A bare string finding becomes the message.
 */
function faithfulRepair(raw: unknown, corrected: unknown, plans: PlanBrief[]): boolean {
  if (!isPlainRecord(corrected)) {
    return false
  }
  const after = corrected
  let before: Record<string, unknown>
  if (typeof raw === "string") {
    before = { message: raw }
  } else if (isPlainRecord(raw)) {
    before = raw
  } else {
    return false
  }
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  const preserved = [...keys].every(
    (key) => CORRECTABLE_FINDING_KEYS.has(key) || isDeepStrictEqual(before[key], after[key]),
  )
  let keepsSeverity: boolean
  if (isBlockingSeverity(before.severity)) {
    keepsSeverity = after.severity === before.severity
  } else {
    keepsSeverity = isBlockingSeverity(after.severity)
  }
  return preserved && keepsSeverity && plans.some((plan) => plan.slug === after.plan)
}

/**
 * Require a corrected findings array to keep every original entry in order: valid
 * entries unchanged and invalid entries repaired only in severity and plan.
 */
function assertPreservedFindings(
  original: unknown[],
  corrected: unknown,
  plans: PlanBrief[],
): void {
  if (!Array.isArray(corrected) || corrected.length !== original.length) {
    throw new Error(CHANGED_REVIEW)
  }
  original.forEach((raw, index) => {
    let repaired: boolean
    if (validPlanningFinding(raw, plans)) {
      repaired = isDeepStrictEqual(raw, corrected[index])
    } else {
      repaired = faithfulRepair(raw, corrected[index], plans)
    }
    if (!repaired) {
      throw new Error(CHANGED_REVIEW)
    }
  })
}

/** Count corrected findings that block acceptance. */
function blockingCount(findings: unknown): number {
  if (!Array.isArray(findings)) {
    return 0
  }
  return findings.filter((raw) => isPlainRecord(raw) && isBlockingSeverity(raw.severity)).length
}

/**
 * Host-enforced evidence that a format correction only reformatted the original
 * review: no decision, field or finding may change except repairs of invalid finding
 * severity labels or plan slugs, and a correction to zero blocking findings requires
 * an original that explicitly accepted. Ambiguous originals fail closed.
 */
function assertReviewEvidence(original: string, corrected: string, plans: PlanBrief[]): void {
  const before = structuredReply(original)
  const after = structuredReply(corrected)
  if (!before) {
    const candidates = jsonSpans(original).some(([start, end]) =>
      structuredReply(original.slice(start, end)),
    )
    if (candidates) {
      throw new Error("ambiguous planning review cannot select a convenient payload")
    }
    if (blockingCount(after?.findings) === 0 && !explicitAcceptance(original)) {
      throw new Error(DISCARDED_REJECTION)
    }
    return
  }
  if (!after) {
    throw new Error(CHANGED_REVIEW)
  }
  const fieldsPreserved = Object.entries(before).every(
    ([key, value]) => key === "findings" || isDeepStrictEqual(value, after[key]),
  )
  if (!fieldsPreserved) {
    throw new Error(CHANGED_REVIEW)
  }
  if (Array.isArray(before.findings)) {
    assertPreservedFindings(before.findings, after.findings, plans)
  }
  // Preserved original findings already carry any blocking entries forward; only a
  // review without them must have explicitly accepted to end with none.
  if (blockingCount(after.findings) === 0 && !parsedAcceptance(before)) {
    throw new Error(DISCARDED_REJECTION)
  }
}

/**
 * One architect pass: `origin` is the corrective feedback that started this plan's
 * authoring (empty for initial authoring); `feedback` is what this pass's architect
 * receives: the originating corrective findings on round 0, then the previous round's
 * validation, readiness or review result; `reviewed` is the most recent independent
 * plan review's findings JSON, empty until a review of this plan has rejected it.
 */
interface PlanPass {
  origin: string
  feedback: string
  reviewed: string
  round: number
}

/**
 * Feedback for a pass's architect and per-plan reviewer: every fresh session still
 * receives the originating corrective findings losslessly beside the latest feedback.
 */
function passFeedback(pass: Pick<PlanPass, "origin" | "feedback">): string {
  if (!pass.origin || pass.origin === pass.feedback) {
    return pass.feedback
  }
  return `Corrective findings this plan must still resolve: ${pass.origin}\nThis pass: ${pass.feedback}`
}

/**
 * Prior findings for a pass's per-plan reviewer. A plan no reviewer has audited yet,
 * with no originating corrective findings, gets a full initial review even when host
 * validation or readiness rejected an earlier pass: unaudited work is never "prior work"
 * a corrective pass may trust. Otherwise the reviewer receives the architect's feedback
 * plus the latest review findings a later host check would otherwise have displaced.
 */
function reviewFeedback(pass: PlanPass): string {
  if (!(pass.origin || pass.reviewed)) {
    return ""
  }
  const feedback = passFeedback(pass)
  if (!pass.reviewed || pass.reviewed === pass.feedback) {
    return feedback
  }
  return `${feedback}\nLatest independent review findings: ${pass.reviewed}`
}

/**
 * Fail closed on malformed review output; low-severity observations never enter the fix
 * loop. A review with no blocking finding is acceptance only when its other fields carry
 * no non-acceptance signal, so a valid `{"decision":"REJECT","findings":[]}` goes to
 * format correction, whose evidence rules keep the rejection or fail closed.
 */
function planningFindings(text: string, plans: PlanBrief[]): PlanningFinding[] {
  const parsed = structuredReply(text)
  if (!(parsed && Array.isArray(parsed.findings))) {
    throw new Error("review must return a findings array")
  }
  const { findings, ...rest } = parsed
  const blocking = (findings as unknown[]).flatMap((raw: unknown) => {
    if (!validPlanningFinding(raw, plans)) {
      throw new Error("invalid planning finding severity, plan or evidence")
    }
    if ((raw as Record<string, unknown>).severity === "low") {
      return []
    }
    return [raw as PlanningFinding]
  })
  if (blocking.length === 0 && rejectsOutsideFindings(rest)) {
    throw new Error("planning review rejected without a findings entry")
  }
  return blocking
}

/**
 * The approval the ready result's next step names: the `/makina-approve` command where the host
 * registers it, and no approval command on the direct host.
 */
function approvalNext(toolCalling: ToolCalling, branch: string): string {
  if (!hasApprovalCommand(toolCalling)) {
    return directApprovalSentence(branch)
  }
  return `/${SUMMARY_COMMAND_NAME}; /${APPROVE_COMMAND_NAME} ${branch}`
}

/** The approval sentence of the ready milestone, with the same host split as `approvalNext`. */
function approvalSentence(toolCalling: ToolCalling, branch: string): string {
  if (!hasApprovalCommand(toolCalling)) {
    return directApprovalSentence("it")
  }
  return `Approve with /${APPROVE_COMMAND_NAME} ${branch}`
}

/** Host-managed planning lifecycle; the invoking chat remains the only orchestrator. */
/** How a host builds a Planning: how it names the core tools, and where its sessions are tracked. */
interface PlanningOptions {
  readonly toolCalling: ToolCalling
  readonly tracking?: Omit<TrackedSessionDeps, "api">
}

class Planning {
  private readonly runs = new Map<string, PlanningRun>()
  private readonly bindings = new Map<string, PlanningBinding>()
  /**
   * Per-repository commit chains (keyed by the shared Git common directory): commits
   * serialize per repository so concurrent workers never race on the planning
   * worktree's index or on shared refs.
   */
  private readonly commits = createKeyedSerializer()
  private readonly lifetime = new AbortController()
  private readonly requests = new Map<string, PromptAttachments>()

  private readonly toolCalling: ToolCalling
  /** Records every planning session this host spawns, so unload interrupts any that is still live. */
  private readonly tracking: Omit<TrackedSessionDeps, "api">

  private readonly api: SessionApi
  private readonly modelExists: ReadinessModelLookup
  /** Receives host diagnostics, such as a discovery checkout cleanup step that failed. */
  private readonly log: (message: string) => void

  constructor(
    api: SessionApi,
    modelExists: ReadinessModelLookup,
    log: (message: string) => void,
    options: PlanningOptions,
  ) {
    this.api = api
    this.modelExists = modelExists
    this.log = log
    this.toolCalling = options.toolCalling
    this.tracking = options.tracking ?? {}
  }

  /** A new explicit command replaces only an idle decomposition, never active work or its branch. */
  begin(sessionId: string, attachments?: PromptAttachments): void {
    this.lifetime.signal.throwIfAborted()
    const owner = planningRegistry().owners.get(sessionId)
    if (owner && owner !== this) {
      owner.begin(sessionId, attachments)
      return
    }
    if (this.runs.get(sessionId)?.operation) {
      throw new Error("planning is already active in this conversation")
    }
    this.runs.delete(sessionId)
    this.requests.set(sessionId, planningAttachments(attachments))
    planningRegistry().owners.set(sessionId, this)
  }

  /**
   * Release a command's request after it failed to start once begin replaced it (the
   * plan-author handoff or its session prompt admission rejected): only an idle
   * registration with no run is dropped, so retained discovery, active work and other
   * instances' sessions are never affected.
   */
  abandon(sessionId: string): void {
    const owner = planningRegistry().owners.get(sessionId)
    if (owner && owner !== this) {
      owner.abandon(sessionId)
      return
    }
    if (this.runs.has(sessionId)) {
      return
    }
    this.requests.delete(sessionId)
    if (owner === this) {
      planningRegistry().owners.delete(sessionId)
    }
  }

  /** Execute only main-chat discovery/authoring or the bound architect's packet/retire/checkpoint operation. */
  async execute(sessionId: string, raw: unknown, signal: AbortSignal): Promise<unknown> {
    this.lifetime.signal.throwIfAborted()
    const owner = planningRegistry().owners.get(sessionId)
    if (owner && owner !== this) {
      return await owner.execute(sessionId, raw, signal)
    }
    const input = raw as {
      action?: string
      objective?: string
      slug?: string
      plans?: unknown
      file?: string
      instructions?: string
    }
    const binding = this.bindings.get(sessionId)
    if (binding) {
      return await this.boundAction(sessionId, binding, input, signal)
    }
    try {
      if (input.action === ("discover" satisfies PlanningAction)) {
        return await this.discover(sessionId, input.objective ?? "", signal)
      }
      if (input.action === ("author" satisfies PlanningAction)) {
        const run = this.runs.get(sessionId)
        if (!run) {
          throw new Error("run discovery from the main chat before authoring")
        }
        if (run.operation) {
          throw new Error("planning operation already active in this conversation")
        }
        // Await inside the try so author rejections publish the host failure milestone.
        return await this.operation(run, signal, () =>
          this.author(sessionId, run, input.slug ?? "", input.plans ?? []),
        )
      }
      throw new Error("planning action is not authorized for this session")
    } catch (error) {
      if (
        !signal.aborted &&
        (input.action === ("discover" satisfies PlanningAction) ||
          input.action === ("author" satisfies PlanningAction))
      ) {
        await roleMilestone(
          this.api,
          sessionId,
          `Planning ${input.action} failed: ${errorMessage(error)}. This host-published cause is authoritative if the tool result was lost.`,
          { action: `planning-${input.action}-failed` },
        )
      }
      throw error
    }
  }

  private async discover(
    sessionId: string,
    objective: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (!objective.trim()) {
      throw new Error("objective is required")
    }
    const existing = this.runs.get(sessionId)
    if (existing?.operation) {
      throw new Error("planning operation already active in this conversation")
    }
    if (existing?.discovery) {
      return existing.discovery
    }
    if (existing) {
      throw new Error("discovery already completed or active; use its proposed decomposition")
    }
    const root = await sessionCheckoutRoot(this.api, sessionId, signal)
    const repositoryKey = await gitCommonDir(root)
    const { activeRepositories } = planningRegistry()
    if (activeRepositories.has(repositoryKey)) {
      throw new Error("another planning workflow is active in this repository")
    }
    activeRepositories.add(repositoryKey)
    try {
      const run = await this.prepareRun(sessionId, root, repositoryKey, signal)
      return await this.discoverRun(sessionId, run, objective, signal)
    } finally {
      activeRepositories.delete(repositoryKey)
    }
  }

  private async prepareRun(
    sessionId: string,
    root: string,
    repositoryKey: string,
    signal: AbortSignal,
  ): Promise<PlanningRun> {
    const config = await loadFactoryConfig(root)
    const models = await resolveRoleModels({
      api: this.api,
      sessionId,
      roles: PLANNING_ROLES,
      overrides: config.models,
      // The injected lookup owns its host-request bound and honours cancellation.
      available: (model) => this.modelExists(model, root, signal),
    })
    const run: PlanningRun = {
      attachments: this.requests.get(sessionId),
      repositoryKey,
      record: {
        root,
        directory: root,
        branch: "",
        baseBranch: config.baseBranch,
        baseOid: await revParse(root, `refs/heads/${config.baseBranch}`),
        plans: [],
      },
      config,
      models,
      pool: new PlanningPool(config.concurrency),
      packetFiles: new Set(),
      controller: new AbortController(),
    }
    this.lifetime.signal.throwIfAborted()
    this.runs.set(sessionId, run)
    planningRegistry().owners.set(sessionId, this)
    return run
  }

  private async discoverRun(
    sessionId: string,
    run: PlanningRun,
    objective: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    const { root } = run.record
    try {
      return await this.operation(run, signal, async () => {
        const pending = await listPlanningRecords(root)
        const prompt = discoveryPrompt(
          objective,
          // Approved batches are already published in the base this discovery reads.
          pending
            .filter((record) => !record.approvedOid)
            .map((record) => ({ branch: record.branch, plans: record.plans })),
        )
        // Discover against the base commit the plans target, in a disposable checkout:
        // the user's live edits are neither read nor mistaken for a discovery mutation.
        const discovery = await isolatedCheckout(
          root,
          run.record.baseOid,
          async (directory) => {
            const reply = await this.role(sessionId, run, {
              title: "Architect: planning discovery",
              prompt,
              directory,
              forwardAttachments: true,
            })
            await assertDiscoveryUnchanged(directory, run.record.baseOid)
            return reply
          },
          {
            scope: "planning discovery",
            onCleanupFailure: logCheckoutCleanup("planning discovery", this.log),
          },
        )
        const result = {
          discovery,
          next: "Ask only for material choices; otherwise call action=author with the proposed plans.",
        }
        run.discovery = result
        // An outer tool wrapper (Code Mode) cannot see a tool value the caller does not
        // return, so publish the
        // host-owned outcome independently of the outer tool result. A dropped return
        // must not turn a completed discovery into a reported factory failure.
        await roleMilestone(
          this.api,
          sessionId,
          `Planning discovery completed. Host-published discovery outcome (use this if the tool result was lost or null; do not report a factory failure):\n${discovery}`,
          { action: "planning-discovery" },
        )
        return result
      })
    } catch (error) {
      this.runs.delete(sessionId)
      // A begin-admitted request keeps routing here, where its attachments live, so a
      // retried discovery forwards them; a tool-only discovery leaves no stale owner.
      if (!this.requests.has(sessionId) && planningRegistry().owners.get(sessionId) === this) {
        planningRegistry().owners.delete(sessionId)
      }
      throw error
    }
  }

  private async operation(
    run: PlanningRun,
    signal: AbortSignal,
    work: () => Promise<unknown>,
  ): Promise<unknown> {
    signal.throwIfAborted()
    run.controller = new AbortController()
    const abort = (): void => run.controller.abort(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    const operation = work()
    run.operation = operation
    try {
      return await operation
    } catch (error) {
      run.controller.signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener("abort", abort)
      run.operation = undefined
    }
  }

  private async author(
    sessionId: string,
    run: PlanningRun,
    slug: string,
    plans: unknown,
  ): Promise<unknown> {
    const { root } = run.record
    const { activeRepositories } = planningRegistry()
    if (activeRepositories.has(run.repositoryKey)) {
      throw new Error("another planning workflow is active in this repository")
    }
    // Unreachable today (branch-bearing runs are released below); asserts no overwrite.
    if (run.record.branch) {
      throw new Error(
        `planning already attempted on ${run.record.branch}; retained work must not be overwritten`,
      )
    }
    activeRepositories.add(run.repositoryKey)
    try {
      run.record = await createPlanningBranch(root, slug, run.config.baseBranch, plans)
      await roleMilestone(
        this.api,
        sessionId,
        `Planning on ${run.record.branch}: ${run.record.plans.length} plans; total worker concurrency ${run.config.concurrency}.`,
      )
      await this.parallel(
        run,
        run.record.plans.map((plan) => () => this.authorPlan(sessionId, run, plan, "")),
      )
      const reviewedHead = await this.integration(sessionId, run)
      await validatePlanningRecord(run.record)
      if (!(await statusClean(run.record.directory))) {
        throw new Error("planning checkout contains uncommitted changes")
      }
      if ((await revParse(run.record.directory, "HEAD")) !== reviewedHead) {
        throw new Error("planning branch changed after integration review")
      }
      run.record.readyOid = reviewedHead
      await savePlanningRecord(run.record)
      const result = {
        branch: run.record.branch,
        directory: run.record.directory,
        plans: run.record.plans,
        reviewedCommit: run.record.readyOid,
        review: "ACCEPT; no medium-or-higher findings",
        next: approvalNext(this.toolCalling, run.record.branch),
        implemented: false,
      }
      // Keep the reviewed branch visible even when an outer tool wrapper drops
      // the returned value; the host, not the model's tool call, owns the outcome.
      await roleMilestone(
        this.api,
        sessionId,
        `Planning branch ${run.record.branch} is ready at ${reviewedHead} with ${run.record.plans.length} plan(s); reviewed with no medium-or-higher findings. ${approvalSentence(this.toolCalling, run.record.branch)}. Plans: ${run.record.plans.map((plan) => `${plan.slug} (depends on ${JSON.stringify(plan.dependsOn)})`).join("; ")}.`,
        { action: "planning-author" },
      )
      return result
    } finally {
      activeRepositories.delete(run.repositoryKey)
      if (run.record.branch) {
        this.runs.delete(sessionId)
        this.requests.delete(sessionId)
        planningRegistry().owners.delete(sessionId)
      }
    }
  }

  private async parallel(run: PlanningRun, work: Array<() => Promise<unknown>>): Promise<void> {
    const settled = await Promise.allSettled(
      work.map(async (item) => {
        try {
          return await item()
        } catch (error) {
          run.controller.abort(error)
          throw error
        }
      }),
    )
    const failed = settled.find((result) => result.status === "rejected")
    if (failed?.status === "rejected") {
      throw run.controller.signal.reason ?? failed.reason
    }
  }

  private async authorPlan(
    parent: string,
    run: PlanningRun,
    plan: PlanBrief,
    feedback: string,
  ): Promise<void> {
    const path = planDirPath(run.record.directory, plan.slug)
    await safePlanningParents(
      run.record.directory,
      `${planRecordDir(plan.slug)}/${TASK_PACKETS_DIRECTORY}`,
    )
    await mkdir(join(path, TASK_PACKETS_DIRECTORY), { recursive: true })
    await this.planPass(parent, run, plan, {
      origin: feedback,
      feedback,
      reviewed: "",
      round: 0,
    })
  }

  private async planPass(
    parent: string,
    run: PlanningRun,
    plan: PlanBrief,
    pass: PlanPass,
  ): Promise<void> {
    if (pass.round >= run.config.planCriticIterations) {
      throw new Error(`plan review budget exhausted for ${plan.slug}: ${pass.feedback}`)
    }
    const files = planDocumentPaths(plan.slug)
    // The same prefix fixture validation enforces, so the allowance cannot drift from it.
    const recordPrefix = await planRecordPrefix(run.record.directory, {
      dir: planDirPath(run.record.directory, plan.slug),
    })
    const reply = await this.role(parent, run, {
      title: `Architect: ${plan.slug}`,
      prompt: planAuthorPrompt(run.record, plan, passFeedback(pass), {
        toolCalling: this.toolCalling,
        gates: run.config.gates,
      }),
      plan,
      files: [...files, `${recordPrefix}${EXECUTION_FIXTURE_DIRECTORY}**`],
      forwardAttachments: true,
    })
    run.controller.signal.throwIfAborted()
    await this.commit(run, files, `docs(plans): architect ${plan.slug}`)
    await this.requireDelegatedPackets(run, plan, reply)
    const { plan: validated, issues } = await validatePlan(
      planDirPath(run.record.directory, plan.slug),
    )
    let feedback = ""
    let { reviewed } = pass
    if (!validated) {
      feedback = `Structural validation failed: ${issues.join("; ")}`
    } else if (sameDependencies(validated.dependsOn, plan.dependsOn)) {
      const initialIssues = await initialPlanningIssues(validated, run.config, run.record.directory)
      if (initialIssues.length > 0) {
        feedback = `Static readiness failed:\n${initialIssues.join("\n")}`
      } else {
        const outcome = await this.readinessFeedback(parent, run, { plan, validated, pass })
        ;({ feedback } = outcome)
        if (outcome.reviewed) {
          reviewed = feedback
        }
      }
      if (!feedback) {
        return
      }
    } else {
      feedback = `Restore agreed plan dependencies: ${JSON.stringify(plan.dependsOn)}`
    }
    await this.planPass(parent, run, plan, {
      origin: pass.origin,
      feedback,
      reviewed,
      round: pass.round + 1,
    })
  }

  /**
   * Prove execution readiness, then review the plan with that evidence; empty feedback
   * accepts the plan and `reviewed` says whether the feedback is review findings. Only a
   * readiness failure becomes authoring feedback: review infrastructure faults are host
   * failures that propagate with their real cause instead of spending an architect round.
   */
  private async readinessFeedback(
    parent: string,
    run: PlanningRun,
    context: { plan: PlanBrief; validated: Plan; pass: PlanPass },
  ): Promise<{ feedback: string; reviewed: boolean }> {
    const { plan, validated, pass } = context
    let proof: string[]
    try {
      proof = await verifyPlanningExecution(run.record.directory, validated, run.controller.signal)
    } catch (error) {
      run.controller.signal.throwIfAborted()
      return { feedback: `Execution readiness failed: ${errorMessage(error)}`, reviewed: false }
    }
    const findings = await this.review(parent, run, {
      plan,
      feedback: reviewFeedback(pass),
      evidence: proof.join("\n"),
    })
    let choice: string
    if (findings.length === 0) {
      choice = ""
    } else {
      choice = JSON.stringify(findings)
    }
    return { feedback: choice, reviewed: true }
  }

  private async requireDelegatedPackets(
    run: PlanningRun,
    plan: PlanBrief,
    reply: string,
  ): Promise<void> {
    const directory = `${planRecordDir(plan.slug)}/${TASK_PACKETS_DIRECTORY}`
    const delegated = [...run.packetFiles].some((path) => path.startsWith(`${directory}/`))
    let files: string[]
    if (delegated) {
      files = await unlessMissing(readdir(join(run.record.directory, directory)), [])
    } else {
      files = []
    }
    const packets = files.filter((file) => file.endsWith(".md"))
    if (packets.length === 0) {
      throw new Error(
        `planning author produced no task packets for ${plan.slug}: ${replyExcerpt(reply)}`,
      )
    }
    for (const file of packets) {
      const path = `${directory}/${file}`
      if (!run.packetFiles.has(path)) {
        throw new Error(`task packet has no delegated author: ${path}`)
      }
    }
  }

  /**
   * Bounded high-level review: every correction round re-authors only affected plans
   * (each with its own fresh planCriticIterations budget, so the worst case is
   * integrationReviewIterations x planCriticIterations architect passes per affected
   * plan) and re-reviews with the prior findings as corrective feedback.
   * integrationReviewIterations is a hard total of review rounds here: the factory's
   * convergence extension (strictly fewer findings per round) does not apply.
   */
  private async integration(
    parent: string,
    run: PlanningRun,
    round = 0,
    previous: PlanningFinding[] = [],
  ): Promise<string> {
    const head = await revParse(run.record.directory, "HEAD")
    let choice2: string
    if (previous.length > 0) {
      choice2 = JSON.stringify(previous)
    } else {
      choice2 = ""
    }
    const findings = await this.review(parent, run, {
      feedback: choice2,
    })
    if ((await revParse(run.record.directory, "HEAD")) !== head) {
      throw new Error("planning branch changed during integration review")
    }
    if (findings.length === 0) {
      return head
    }
    if (round + 1 >= run.config.integrationReviewIterations) {
      throw new Error(`integration review budget exhausted: ${JSON.stringify(findings)}`)
    }
    const affected = run.record.plans.filter((plan) =>
      findings.some((finding) => finding.plan === plan.slug),
    )
    await this.parallel(
      run,
      affected.map((plan) => () => this.authorPlan(parent, run, plan, JSON.stringify(findings))),
    )
    return await this.integration(parent, run, round + 1, findings)
  }

  private async review(
    parent: string,
    run: PlanningRun,
    context: { plan?: PlanBrief; feedback?: string; evidence?: string } = {},
  ): Promise<PlanningFinding[]> {
    const { plan, feedback = "", evidence = "" } = context
    // Validation and correction share one scope so they cannot drift apart.
    let choice3: PlanBrief[]
    if (plan) {
      choice3 = [plan]
    } else {
      choice3 = run.record.plans
    }
    const plans = choice3
    let scope: string
    if (plan) {
      scope = planRecordDir(plan.slug)
    } else {
      scope = PLAN_RECORDS_ROOT
    }
    const before = await planningSnapshot(run.record.directory, scope)
    const assertUnchanged = async (): Promise<void> => {
      if (before !== (await planningSnapshot(run.record.directory, scope))) {
        throw new Error("planning reviewer mutated its read-only review scope")
      }
    }
    let choice4: string
    if (plan) {
      choice4 = `Architect review: ${plan.slug}`
    } else {
      choice4 = "Architect review: plan integration"
    }
    const reply = await this.role(parent, run, {
      title: choice4,
      prompt: planningReviewPrompt(run.record, this.toolCalling, { plan, feedback, evidence }),
      review: { plans, assertUnchanged },
    })
    // Fail the whole run, not just this pass: a scope mutation observed after the role
    // settled (for example during its interruption) must never become authoring feedback.
    try {
      await assertUnchanged()
    } catch (error) {
      run.controller.abort(error)
      throw error
    }
    return planningFindings(reply, plans)
  }

  private async correctReview(
    api: SessionApi,
    id: string,
    run: PlanningRun,
    context: { review: NonNullable<PlanningRole["review"]>; reply: string },
  ): Promise<string> {
    const { review, reply } = context
    // A well-formed reply returns unchanged: review() asserts the scope snapshot after the
    // role settles, before planningFindings consumes it, so only a correction needs a check.
    const issue = reviewFormatIssue(reply, review.plans)
    if (!issue) {
      return reply
    }
    await review.assertUnchanged()
    const corrected = await promptAndExtract(
      api,
      id,
      `Format correction only, not another audit: ${issue}\nReturn exactly one JSON object with a findings array, bare or in one JSON code fence; each finding has severity medium/high/critical, an assigned plan slug, and a nonempty message. Assigned plans: ${JSON.stringify(review.plans.map((plan) => plan.slug))}. Preserve the decision and ALL existing findings and evidence from your preceding review; do not drop findings, change their severity, select a convenient competing payload, inspect files, call tools, edit, delegate, or repeat the audit. If you cannot faithfully express the same review, report that blocker rather than claiming acceptance. Empty findings means acceptance only when your original review found no blocking issue.`,
      {
        retries: run.config.agentRetries,
        backoffMs: run.config.agentRetryBackoffMs,
        signal: run.controller.signal,
      },
    )
    await review.assertUnchanged()
    const remaining = reviewFormatIssue(corrected, review.plans)
    if (remaining) {
      throw new Error(`planning review format correction failed in ${id}: ${remaining}`)
    }
    assertReviewEvidence(reply, corrected, review.plans)
    return corrected
  }

  private async role(parent: string, run: PlanningRun, options: PlanningRole): Promise<string> {
    const {
      title,
      prompt,
      plan,
      files = [],
      reviewerModel = false,
      directory = run.record.directory,
      forwardAttachments = false,
    } = options
    const release = await run.pool.acquire(run.controller.signal)
    const binding: PlanningBinding = { run, plan, release, nested: 0, packets: new Set() }
    const api = taskRoleApi(this.api, parent)
    let id: string | undefined
    try {
      let choice5: "architect" | "reviewer"
      if (reviewerModel) {
        choice5 = "reviewer"
      } else {
        choice5 = "architect"
      }
      id = await spawnTrackedSession(
        { api, ...this.tracking },
        {
          [PARENT_ID_KEY]: parent,
          title,
          directory,
          model: run.models[choice5],
          // Only plan owners carry `plan`; packet authors and reviewers never delegate.
          permissions: planningPermissions(directory, files, Boolean(plan)),
        },
      )
      this.bindings.set(id, binding)
      planningRegistry().owners.set(id, this)
      let choice6:
        | Partial<Readonly<Record<"files" | "skills" | "agents", readonly object[]>>>
        | undefined
      if (forwardAttachments) {
        choice6 = run.attachments
      } else {
        choice6 = undefined
      }
      const reply = await promptAndExtract(api, id, prompt, {
        attachments: choice6,
        retries: run.config.agentRetries,
        backoffMs: run.config.agentRetryBackoffMs,
        signal: run.controller.signal,
      })
      if (options.review) {
        return await this.correctReview(api, id, run, { review: options.review, reply })
      }
      return reply
    } catch (error) {
      run.controller.abort(error)
      throw error
    } finally {
      if (id) {
        await this.finish(api, parent, id, binding)
      } else {
        binding.finished = true
        binding.release?.()
      }
    }
  }

  private async finish(
    api: SessionApi,
    parent: string,
    id: string,
    binding: PlanningBinding,
  ): Promise<void> {
    try {
      await finishTrackedSession({ api, ...this.tracking }, parent, id)
    } catch (error) {
      binding.run.controller.abort(error)
      throw error
    } finally {
      this.bindings.delete(id)
      planningRegistry().owners.delete(id)
      binding.finished = true
      binding.release?.()
    }
  }

  private async nested(
    parent: string,
    binding: PlanningBinding,
    plan: PlanBrief,
    input: BoundPlanningInput,
  ): Promise<unknown> {
    const { run } = binding
    if (input.action === "checkpoint") {
      const paths = planDocumentPaths(plan.slug)
      const inspected = await Promise.all(
        paths.map((path) => inspectPlanningFile(run.record.directory, path)),
      )
      if (inspected.every((path) => path === undefined)) {
        throw new CorrectablePlanningRequest(
          `checkpoint requires an existing plan document; write ${CHECKPOINT_PATHS} first`,
        )
      }
      await this.commit(run, paths, `docs(plans): checkpoint ${plan.slug}`)
      return { committed: true }
    }
    const { file } = input
    // Checked and reserved with no intervening await, so admission stays race-free.
    if (binding.packets.has(file)) {
      throw new CorrectablePlanningRequest(`packet is already being authored: ${file}`)
    }
    binding.packets.add(file)
    if (input.action === "retire") {
      try {
        return await this.retire(run, plan, file)
      } finally {
        binding.packets.delete(file)
      }
    }
    binding.nested += 1
    binding.release?.()
    binding.release = undefined
    try {
      const path = `${planRecordDir(plan.slug)}/${TASK_PACKETS_DIRECTORY}/${file}`
      const result = await this.role(parent, run, {
        title: `Reviewer packet author: ${plan.slug}/${file}`,
        prompt: packetPrompt(plan.slug, file, input.instructions, this.toolCalling),
        files: [path],
        reviewerModel: true,
      })
      // A packet author that reports a blocker instead of writing its file fails the run
      // closed (admitted work is not re-delegated unboundedly), naming the packet and its reply.
      if (!(await inspectPlanningFile(run.record.directory, path))) {
        throw new Error(`packet author produced no ${path}: ${replyExcerpt(result)}`)
      }
      await this.commit(run, [path], `docs(plans): author ${plan.slug}/${file}`)
      run.packetFiles.add(path)
      return { file, result, committed: true }
    } catch (error) {
      // Abort before reacquiring, so a failed packet never queues behind other roles'
      // slots (and their model spend) before its error can cancel the batch.
      if (!(error instanceof CorrectablePlanningRequest)) {
        run.controller.abort(error)
      }
      throw error
    } finally {
      binding.packets.delete(file)
      binding.nested -= 1
      if (binding.nested === 0) {
        await this.reacquire(binding)
      }
    }
  }

  /**
   * Remove one obsolete committed task packet of the bound plan (a review asked to
   * drop, merge or rename its task) and commit the removal, so later passes and
   * validation no longer see it. The caller reserved the file against concurrent
   * authoring. Only a packet tracked on the planning branch can be retired.
   * @throws {CorrectablePlanningRequest} When no tracked packet has that name.
   */
  private async retire(run: PlanningRun, plan: PlanBrief, file: string): Promise<unknown> {
    const path = `${planRecordDir(plan.slug)}/${TASK_PACKETS_DIRECTORY}/${file}`
    const { directory } = run.record
    // Rejects symlinked parents or a symlinked packet before anything is removed.
    await inspectPlanningFile(directory, path)
    if (!(await gitOk(directory, ["ls-files", "--", path])).trim()) {
      throw new CorrectablePlanningRequest(
        `retire requires an existing committed task packet of this plan: ${path}`,
      )
    }
    await rm(join(directory, path), { force: true })
    await this.commit(run, [path], `docs(plans): retire ${plan.slug}/${file}`)
    run.packetFiles.delete(path)
    return { file, retired: true, committed: true }
  }

  /**
   * Return a parent's slot after its last nested packet author settles. While the
   * acquire was queued, another packet may have started (and owns the parent's
   * suspension), a racing re-acquire may already hold the slot, or the parent role
   * may have finished; in each case the granted slot is released at once instead of
   * overwriting or outliving the binding's release, so no pool slot can leak.
   */
  private async reacquire(binding: PlanningBinding): Promise<void> {
    const slot = await binding.run.pool.acquire(binding.run.controller.signal)
    if (binding.nested > 0 || binding.release || binding.finished) {
      slot()
    } else {
      binding.release = slot
    }
  }

  private async boundAction(
    parent: string,
    binding: PlanningBinding,
    input: { action?: string; file?: string; instructions?: string },
    signal: AbortSignal,
  ): Promise<unknown> {
    const { plan } = binding
    if (!plan) {
      throw new Error("read-only planning roles cannot delegate or checkpoint")
    }
    const abort = (): void => binding.run.controller.abort(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    try {
      signal.throwIfAborted()
      return await this.nested(parent, binding, plan, boundPlanningInput(input))
    } catch (error) {
      // Correctable request errors must not cancel an otherwise healthy role or its batch;
      // any admitted work failure (including commit's own fail-closed guard) still does.
      if (!(error instanceof CorrectablePlanningRequest)) {
        binding.run.controller.abort(error)
      }
      throw error
    } finally {
      signal.removeEventListener("abort", abort)
    }
  }

  private commit(run: PlanningRun, paths: string[], message: string): Promise<unknown> {
    return this.commits.run(run.repositoryKey, async () => {
      run.controller.signal.throwIfAborted()
      const inspected = await Promise.all(
        paths.map((path) => inspectPlanningFile(run.record.directory, path)),
      )
      const existing = inspected.filter((path) => path !== undefined)
      if (existing.length === 0) {
        throw new Error(`worker produced no owned planning files: ${paths.join(", ")}`)
      }
      await gitOk(run.record.directory, ["add", "--", ...existing])
      const diff = await gitOk(run.record.directory, [
        "diff",
        "--cached",
        "--name-only",
        "--",
        ...existing,
      ])
      if (diff.trim()) {
        // Hooks are disabled: a repository hook could fail in this dependency-free checkout
        // or rewrite the inspected model-authored files before they are committed.
        await gitOk(run.record.directory, [
          ...WITHOUT_HOOKS,
          "commit",
          "--only",
          "-m",
          message,
          "--",
          ...existing,
        ])
      }
    })
  }

  /** Cancel active roles, await cleanup, and retain branches, commits and transcripts. */
  async dispose(): Promise<void> {
    this.lifetime.abort(new Error("planning plugin unloaded"))
    const runs = [...this.runs.values()]
    for (const run of runs) {
      run.controller.abort(new Error("planning plugin unloaded"))
    }
    await Promise.allSettled(
      runs.flatMap((run) => {
        if (run.operation) {
          return [run.operation]
        }
        return []
      }),
    )
    this.runs.clear()
    this.requests.clear()
    for (const [sessionId, owner] of planningRegistry().owners) {
      if (owner === this) {
        planningRegistry().owners.delete(sessionId)
      }
    }
  }
}

/**
 * Fail closed unless the discovery checkout still sits at `baseOid` with no
 * staged, unstaged or untracked change. Untracked files are listed explicitly,
 * so a `status.showUntrackedFiles=no` setting cannot hide a file the discovery
 * architect created in its read-only checkout.
 * @throws {Error} When discovery moved HEAD or left any change behind.
 */
async function assertDiscoveryUnchanged(directory: string, baseOid: string): Promise<void> {
  if (
    (await revParse(directory, "HEAD")) !== baseOid ||
    (await gitOk(directory, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])) !== ""
  ) {
    throw new Error("discovery architect mutated its read-only checkout")
  }
}

function planningPermissions(root: string, paths: string[], delegate: boolean): PermissionRule[] {
  const delegateRules: PermissionRule[] = []
  if (delegate) {
    delegateRules.push({ action: MAKINA_PERMISSIONS.plan, resource: "*", effect: "allow" })
  }
  return [
    { action: "*", resource: "*", effect: "deny" },
    ...[
      "read",
      "grep",
      "glob",
      "webfetch",
      "websearch",
      MAKINA_PERMISSIONS.validatePlan,
      // The host tool wrapper carries plugin tools; nested calls still enforce their permissions.
      "execute",
    ].map((action): PermissionRule => ({ action, resource: "*", effect: "allow" })),
    ...paths.flatMap((path) =>
      [path, join(root, path)].map(
        (resource): PermissionRule => ({ action: "edit", resource, effect: "allow" }),
      ),
    ),
    ...delegateRules,
    // Planning roles, like every factory role, reach nothing outside their own checkout.
    CHECKOUT_ONLY_RULE,
  ]
}

/**
 * Digest a review scope's tracked and untracked files. Each entry is one
 * length-framed record of path, kind, mode, size and content digest, read
 * sequentially in sorted order with bounded memory, so no mutation can shift
 * bytes between entries; a tracked file deleted from the checkout is recorded
 * as missing.
 */
async function planningSnapshot(root: string, scope: string): Promise<string> {
  const hash = createHash("sha256")
  const listed = (
    await gitOk(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", scope])
  )
    .split("\0")
    .filter(Boolean)
  const files = [...new Set(listed)].sort()
  frameRecord(hash, String(files.length))
  await forEachSequentially(files, async (file) => {
    frameRecord(hash, JSON.stringify(await snapshotEntry(root, file)))
  })
  return hash.digest("hex")
}

async function inspectPlanningFile(root: string, path: string): Promise<string | undefined> {
  await safePlanningParents(root, path.split("/").slice(0, -1).join("/"))
  const info = await lstatIfPresent(join(root, path))
  if (info?.isSymbolicLink()) {
    throw new Error(`unsafe planning file: ${path}`)
  }
  if (info?.isFile()) {
    return path
  }
  // A directory without files falls through, so removed tracked contents still stage.
  if (info?.isDirectory() && (await inspectPlanningTree(root, path))) {
    return path
  }
  const tracked = await gitOk(root, ["ls-files", "--", path])
  if (tracked.trim()) {
    return path
  }
  return undefined
}

function planDocumentPaths(slug: string): string[] {
  return [
    ...PLAN_DOCUMENTS.map((file) => `${planRecordDir(slug)}/${file}`),
    `${planRecordDir(slug)}/${EXECUTION_DIRECTORY}`,
  ]
}

async function inspectPlanningTree(root: string, path: string): Promise<boolean> {
  // Inspect every entry, even after a match, so an unsafe later file still fails.
  return foldSequentially(
    await readdir(join(root, path)),
    false,
    async (found, name) => Boolean(await inspectPlanningFile(root, `${path}/${name}`)) || found,
  )
}

export type { PlanningAction, PlanningOptions }
export {
  assertReviewEvidence,
  PLANNING_ACTIONS,
  Planning,
  planningFindings,
  planningSnapshot,
  replyExcerpt,
}
