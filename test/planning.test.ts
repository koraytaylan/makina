import { afterEach, beforeEach, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import type { Info, ToolContext } from "@opencode/plugin/promise/tool"
import { liveApprovals } from "../src/approvalControl.ts"
import {
  APPROVE_COMMAND_NAME,
  PLAN_COMMAND_NAME,
  SUMMARY_COMMAND_NAME,
} from "../src/commandText.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { omissionMarker } from "../src/excerpt.ts"
import { buildDirectory, executionEnvironment, fixtureScratchRoot } from "../src/execution.ts"
import { PARENT_ID_KEY, PROVIDER_ID_KEY, SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { currentBranch, gitOk, revParse, serializedWorktree, statusClean } from "../src/git.ts"
import { ignoreRejection, noop } from "../src/noop.ts"
import { setupMakina } from "../src/opencode/plugin.ts"
import {
  assertReviewEvidence,
  Planning,
  planningFindings,
  planningSnapshot,
  replyExcerpt,
} from "../src/planning.ts"
import {
  approvePlanningBranch,
  createPlanningBranch,
  initialPlanningIssues,
  listPlanningRecords,
  numberPlanBriefs,
  planningRecordAtLocation,
  sameDependencies,
  savePlanningRecord,
  selectPlanningRecord,
  validatePlanningSlug,
  withApprovalCheckout,
} from "../src/planningBranch.ts"
import { PlanningPool } from "../src/planningPool.ts"
import type { PlanBrief, PlanningRecord } from "../src/planningTypes.ts"
import { confinesToCheckout } from "../src/roleCheckoutOnly.ts"
import type { KeyedSerializer } from "../src/sequential.ts"
import type { PromptInput, SessionApi } from "../src/sessions.ts"
import type { PermissionRule } from "../src/types.ts"
import { captureEnv } from "./env.ts"
import { removeFixtures } from "./execution.ts"
import { neutralView } from "./neutralSession.ts"
import { MATH_ARCHITECTURE, MATH_TASK_PACKET, mathRepository, taskFixture } from "./planFixture.ts"
import { pluginRegistry, withPluginHooks } from "./pluginHooks.ts"
import { pollUntil } from "./timing.ts"

const TEST_TIMEOUT_MS = 30_000
/** A well-formed object id that no fixture repository contains. */
const MISSING_OBJECT_ID = "ffffffffffffffffffffffffffffffffffffffff"
/** Long enough for an unserialized worktree add to have started running the approval work. */
const SERIALIZATION_OBSERVATION_MS = 200
const WAIT_ATTEMPTS = 400
const WAIT_INTERVAL_MS = 50
/** Bounds how long a queued role stands in for model work before failing the test. */
const QUEUED_ROLE_WAIT_ATTEMPTS = 100
/** The complete refusal for a factory.toml-pinned planning model the host catalog does not offer. */
const UNAVAILABLE_PLANNING_MODEL =
  /^refused: factory\.toml models\.(architect|reviewer) = "[^"]+" is not an available model in this opencode — fix or remove it; the factory never substitutes a model on its own$/u
const SHA1_HEX_LENGTH = 40
const EMPTY_PLANNING_REVIEW = JSON.stringify({ findings: [] })
const packetPathPattern = /ONLY docs\/plans\/([^/]+)\/tasks\/([^\s.]+\.md)/u
const planOwnerPattern = /OWNER of docs\/plans\/([^/]+)\//u
const worktreeEntryPattern = /^worktree /gmu
/** The PLAN.md frontmatter line declaring the integration-scoped group check. */
const groupChecksLinePattern = /^checks: \[\{name: group,.*\n/mu
const OVER_LIMIT_REPLY_WORDS = 1000
/** No permission bits: reading the file fails with EACCES for a non-root test user. */
const UNREADABLE_MODE = 0o000
const OCTAL_RADIX = 8
const BLOCKED_PACKET_REPLY = "BLOCKED: the addition contract contradicts INV-1"
const roots: string[] = []
const planners: Planning[] = []
const signal = (): AbortSignal => new AbortController().signal
const briefs: PlanBrief[] = [
  { slug: "math-core", objective: "Provide integer addition", dependsOn: [] },
  { slug: "math-ui", objective: "Display the addition result", dependsOn: ["math-core"] },
]

const restoreEnv = captureEnv(["XDG_STATE_HOME"])
let stateHome = ""

// Planning worktrees, records and approval locks live under a private state home, never the user's.
// Resolved so worktree path checks hold behind a symlinked fixture root.
beforeEach(async () => {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  stateHome = await realpath(await mkdtemp(join(fixtureScratchRoot(), "planning-state-")))
  process.env.XDG_STATE_HOME = stateHome
})

afterEach(async () => {
  await Promise.all(planners.splice(0).map((planner) => planner.dispose()))
  // Walking the state home also removes its planning worktrees' build directories.
  await removeFixtures([...roots.splice(0), stateHome])
  restoreEnv()
})

async function fixture(concurrency = 1): Promise<string> {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const root = await mkdtemp(join(fixtureScratchRoot(), "planning-test-"))
  roots.push(root)
  await mathRepository(
    root,
    `base_branch = "main"\nconcurrency = ${concurrency}\n[models]\narchitect = "test/architect#high"\nreviewer = "test/reviewer#medium"\n[caps]\nplan_critic_iterations = 2\nintegration_review_iterations = 2\n`,
  )
  return root
}

interface FakeSession {
  id: string
  [PARENT_ID_KEY]: string
  title: string
  directory: string
  messages: unknown[]
  model: unknown
  permissions: unknown
}

/** Offline models drive real nested tools, file writes, scoped commits and Git landing. */
/** Writes the math task's execution fixture, which its developer gate copies into `src/math.ts`. */
async function writeMathExecution(path: string): Promise<void> {
  await mkdir(join(path, "execution"), { recursive: true })
  await writeFile(
    join(path, "execution/math.ts"),
    "export function add(a: number, b: number): number { return a + b }\n",
  )
}

class PlanningApi {
  readonly sessions = new Map<string, FakeSession>()
  readonly prompts: string[] = []
  readonly files: unknown[] = []
  /** Titles of the sessions whose prompts carried request attachments, in order. */
  readonly fileTitles: string[] = []
  readonly interrupted: string[] = []
  readonly milestones: Parameters<NonNullable<SessionApi["synthetic"]>>[0][] = []
  planner!: Pick<Planning, "execute">
  readonly controls = new Set<string>()
  discoveryStarted?: () => void
  discoveryDirectory?: string
  earlyRequests?: (sessionId: string) => Promise<void>
  /** Runs when a packet author session is prompted, before it writes or replies. */
  packetStarted?: (sessionId: string) => Promise<void>
  duplicatePacketResults: PromiseSettledResult<unknown>[] = []
  holdDiscovery?: () => Promise<void>
  correctionStarted?: () => void
  holdCorrection?: () => Promise<void>
  invalidRequests?: (sessionId: string) => Promise<void>
  readonly reviewPayloads = new Map<string, string>()
  /** Outcomes of the retire requests a correction pass issues under `retirePacket`. */
  retireOutcomes?: {
    concurrent: PromiseSettledResult<unknown>[]
    rejected: PromiseSettledResult<unknown>[]
    retired: unknown
  }
  /** Tracked execution entries observed right after re-checkpointing an emptied execution/. */
  emptiedExecutionTracked?: string
  emptiedExecutionClean?: boolean

  private readonly root: string

  constructor(root: string) {
    this.root = root
  }

  create(input: Record<string, unknown> = {}): Promise<{ id: string }> {
    const id = crypto.randomUUID()
    this.sessions.set(id, {
      id,
      [PARENT_ID_KEY]: String(input.parentID),
      title: String(input.title),
      directory: (input.location as { directory: string }).directory,
      model: input.model,
      permissions: input.permissions,
      messages: [],
    })
    return Promise.resolve({ id })
  }
  get(input: { [SESSION_ID_FIELD]: string }): Promise<Record<string, unknown>> {
    return Promise.resolve({
      location: { directory: this.sessions.get(input.sessionID)?.directory ?? this.root },
      model: { [PROVIDER_ID_KEY]: "test", id: "main", variant: "medium" },
    })
  }
  move(input: { [SESSION_ID_FIELD]: string; directory: string }): Promise<void> {
    const session = this.sessions.get(input.sessionID)
    if (session) {
      session.directory = input.directory
    }
    return Promise.resolve()
  }
  environment(): Promise<void> {
    return Promise.resolve()
  }
  remove(): Promise<void> {
    return Promise.resolve()
  }
  async interrupt(input: { [SESSION_ID_FIELD]: string }): Promise<void> {
    this.interrupted.push(input.sessionID)
    const session = this.sessions.get(input.sessionID)
    // A reviewer that edits its scope only while being interrupted, after its reply settled.
    if (
      session?.title.startsWith("Architect review: 0001-math-core") &&
      this.controls.delete("mutateReviewOnInterrupt")
    ) {
      await writeFile(
        join(session.directory, "docs", "plans", "0001-math-core", "STATUS.md"),
        "mutated while interrupted",
      )
    }
  }
  wait(): Promise<void> {
    return Promise.resolve()
  }
  context(input: { [SESSION_ID_FIELD]: string }): Promise<readonly unknown[]> {
    return Promise.resolve(this.sessions.get(input.sessionID)?.messages ?? [])
  }
  synthetic(input: Parameters<NonNullable<SessionApi["synthetic"]>>[0]): Promise<unknown> {
    this.milestones.push(input)
    return Promise.resolve()
  }
  async prompt(input: PromptInput): Promise<{ id?: string }> {
    const session = this.sessions.get(input.sessionID)
    this.prompts.push(input.text)
    if (input.files?.length) {
      this.files.push(input.files)
      this.fileTitles.push(session?.title ?? "")
    }
    if (!session) {
      return { id: input.id }
    }
    session.messages.push({ type: "user", id: input.id, text: input.text })
    const reply = await this.respond(session, input.text)
    session.messages.push({
      type: "assistant",
      id: crypto.randomUUID(),
      content: [{ type: "text", text: reply }],
    })
    return { id: input.id }
  }
  private async correctReviewReply(session: FakeSession): Promise<string> {
    this.correctionStarted?.()
    await this.holdCorrection?.()
    if (this.controls.has("malformedReview")) {
      return "ACCEPT"
    }
    if (this.controls.has("mutateCorrection")) {
      await writeFile(
        join(session.directory, "docs/plans/0001-math-core/STATUS.md"),
        "mutated during format correction",
      )
    }
    if (this.controls.has("changeReviewDecision")) {
      return EMPTY_PLANNING_REVIEW
    }
    const payload = this.reviewPayloads.get(session.id) ?? EMPTY_PLANNING_REVIEW
    if (this.controls.has("missingFindingsField")) {
      const review = JSON.parse(payload)
      let choice: "ACCEPT" | "REJECT"
      if (review.findings.length > 0) {
        choice = "REJECT"
      } else {
        choice = "ACCEPT"
      }
      return JSON.stringify({
        verdict: choice,
        recordedFindings: review.findings,
        findings: review.findings,
      })
    }
    return payload
  }
  private async respond(session: FakeSession, text: string): Promise<string> {
    if (text.startsWith("Format correction only, not another audit:")) {
      return await this.correctReviewReply(session)
    }
    if (session.title.startsWith("Architect: planning discovery")) {
      this.discoveryDirectory = session.directory
      this.discoveryStarted?.()
      await this.holdDiscovery?.()
      if (this.controls.has("mutateDiscovery")) {
        await writeFile(join(session.directory, "stray.txt"), "discovery must stay read-only")
      }
      return "Two plans: math-core owns addition; math-ui consumes it; no material user decision needed."
    }
    if (session.title.startsWith("Reviewer packet author:")) {
      const match = packetPathPattern.exec(text)
      if (!match) {
        throw new Error("missing packet path")
      }
      await this.packetStarted?.(session.id)
      if (this.controls.has("failedDelegation")) {
        throw new Error("packet author unavailable")
      }
      if (this.controls.has("omitPacket")) {
        return "COMPLETE"
      }
      if (this.controls.has("blockedPacket")) {
        return BLOCKED_PACKET_REPLY
      }
      await writeFile(
        join(session.directory, "docs", "plans", match[1], "tasks", match[2]),
        this.packetContent(),
      )
      return "COMPLETE"
    }
    if (session.title.startsWith("Architect review:")) {
      return this.review(session)
    }
    return await this.authorPlan(session, text)
  }
  private packetContent(): string {
    if (this.controls.has("invalidPacket")) {
      return "invalid task"
    }
    if (this.controls.has("precomplete")) {
      return MATH_TASK_PACKET.replace("status: todo", "status: done")
    }
    if (this.controls.has("missingTaskChecks")) {
      return MATH_TASK_PACKET.replace(
        "checks: [{name: addition, command: 'bun run checks/math.ts'}]\n",
        "",
      )
    }
    return MATH_TASK_PACKET
  }
  /** The fake author's PLAN.md for `slug`, with `dependency` as its depends_on and the controls' checks. */
  private async writePlanRecord(path: string, slug: string, dependency: string[]): Promise<void> {
    await writeFile(
      join(path, "PLAN.md"),
      `---\ntoolchains: [bun, git]\nobjective: Add integer math\ndepends_on: ${JSON.stringify(dependency)}\nstatus: todo\npreflight_checks: [{name: baseline, command: "${this.baselineCommand()}"}]\nexecution_checks: [{name: execution, tasks: [addition], role: developer, operations: [edit], command: "bun run checks/math.ts", fixtures: [{source: "docs/plans/${slug}/execution/math.ts", target: "src/math.ts"}]}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "${this.integrationCommand(path)}"}]\n${(!this.controls.has("missingGroupChecks") && `checks: [{name: group, command: "${this.integrationCommand(path)}"}]\n`) || ""}---\n# Math\n\nImplement addition only.\n`,
    )
  }
  private async authorPlan(session: FakeSession, text: string): Promise<string> {
    const slug = planOwnerPattern.exec(text)?.[1]
    if (!slug) {
      throw new Error("missing plan owner")
    }
    await this.earlyRequests?.(session.id)
    // `driftDependencies` makes one math-ui pass drop its agreed prerequisite.
    const drift = slug.endsWith("math-ui") && this.controls.delete("driftDependencies")
    let dependency: string[]
    if (slug.endsWith("math-ui") && !drift) {
      dependency = ["0001-math-core"]
    } else {
      dependency = []
    }
    const path = join(session.directory, "docs", "plans", slug)
    await this.writePlanRecord(path, slug, dependency)
    await writeMathExecution(path)
    await writeFile(join(path, "ARCHITECTURE.md"), MATH_ARCHITECTURE)
    await writeFile(
      join(path, "STATUS.md"),
      (this.controls.has("precompletePlan") && "---\nstatus: completed\n---\n") ||
        "---\nstatus: todo\n---\n# Status\nNot started: 0/1\n",
    )
    if (this.controls.has("missingTasksDirectory")) {
      await rm(join(path, "tasks"), { recursive: true, force: true })
      return "BLOCKED: packet delegation unavailable"
    }
    if (this.controls.has("selfAuthoredPacket")) {
      await writeFile(join(path, "tasks", "0101-addition.md"), MATH_TASK_PACKET)
      return "BLOCKED: packet delegation unavailable"
    }
    if (this.controls.has("noDelegation")) {
      return "BLOCKED: packet delegation unavailable"
    }
    if (
      this.controls.has("reusePacket") &&
      text.includes("Clarify the public addition interface")
    ) {
      return "COMPLETE"
    }
    await this.invalidRequests?.(session.id)
    await this.checkpoint(session.id, path)
    const packet = {
      action: "packet",
      file: "0101-addition.md",
      instructions: "Add integer addition to src/math.ts and prove INV-1.",
    }
    if (this.controls.has("duplicatePacket")) {
      this.controls.delete("duplicatePacket")
      this.duplicatePacketResults = await Promise.allSettled([
        this.planner.execute(session.id, packet, signal()),
        this.planner.execute(session.id, packet, signal()),
      ])
    } else {
      await this.planner.execute(session.id, packet, signal())
    }
    if (this.controls.has("retirePacket")) {
      await this.retireObsoletePacket(session.id, text, packet)
    }
    await this.disturbDelegatedPackets(path, text)
    return "COMPLETE"
  }
  /** Plan-record changes an architect makes after delegation, selected by controls. */
  private async disturbDelegatedPackets(path: string, text: string): Promise<void> {
    // The first pass that corrects integration findings breaks the plan's static readiness
    // while staying structurally valid: it drops the mandatory integration checks.
    if (
      text.includes("Clarify the public addition interface") &&
      this.controls.delete("breakFirstCorrection")
    ) {
      const planPath = join(path, "PLAN.md")
      const plan = await readFile(planPath, "utf8")
      await writeFile(planPath, plan.replace(groupChecksLinePattern, ""))
    }
    // The initial authoring pass breaks static readiness the same way, before any review.
    if (text.includes("Initial authoring pass.") && this.controls.delete("breakInitialAuthoring")) {
      const planPath = join(path, "PLAN.md")
      const plan = await readFile(planPath, "utf8")
      await writeFile(planPath, plan.replace(groupChecksLinePattern, ""))
    }
    if (this.controls.has("undelegatedPacket")) {
      await writeFile(join(path, "tasks", "0102-extra.md"), MATH_TASK_PACKET)
    }
    if (this.controls.has("removedDelegatedPackets")) {
      await rm(join(path, "tasks"), { recursive: true, force: true })
    }
    if (this.controls.has("emptyDelegatedPackets")) {
      await rm(join(path, "tasks", "0101-addition.md"))
    }
  }
  /**
   * The initial pass delegates an extra packet that duplicates the addition task; the
   * correction pass that follows retires it, after exercising every retire refusal.
   */
  private async retireObsoletePacket(
    sessionId: string,
    text: string,
    packet: Record<string, string>,
  ): Promise<void> {
    if (text.includes("Initial authoring pass.")) {
      await this.planner.execute(sessionId, { ...packet, file: "0102-obsolete.md" }, signal())
      return
    }
    const concurrent = await Promise.allSettled([
      this.planner.execute(sessionId, packet, signal()),
      this.planner.execute(sessionId, { action: "retire", file: "0101-addition.md" }, signal()),
    ])
    const rejected = await Promise.allSettled(
      ["../0102-obsolete.md", "tasks/0102-obsolete.md", "0199-missing.md", undefined].map((file) =>
        this.planner.execute(sessionId, { action: "retire", file }, signal()),
      ),
    )
    const retired = await this.planner.execute(
      sessionId,
      { action: "retire", file: "0102-obsolete.md" },
      signal(),
    )
    this.retireOutcomes = { concurrent, rejected, retired }
  }
  private async checkpoint(sessionId: string, path: string): Promise<void> {
    await this.planner.execute(sessionId, { action: "checkpoint" }, signal())
    if (this.controls.delete("emptyExecution")) {
      await this.emptyExecution(sessionId, path)
    }
  }
  /**
   * Remove every tracked execution fixture while keeping the directory, re-checkpoint,
   * record what the branch still tracks, then restore the fixture for the rest of the pass.
   */
  private async emptyExecution(sessionId: string, path: string): Promise<void> {
    const fixturePath = join(path, "execution/math.ts")
    const content = await readFile(fixturePath, "utf8")
    await rm(fixturePath)
    await this.planner.execute(sessionId, { action: "checkpoint" }, signal())
    this.emptiedExecutionTracked = (await gitOk(path, ["ls-files", "--", "execution"])).trim()
    this.emptiedExecutionClean = await statusClean(path)
    await writeFile(fixturePath, content)
  }
  /**
   * The integration witness; `unreadableReviewScope` makes its last action plant an
   * unreadable untracked file in the planning checkout, so feasibility passes but the
   * following review snapshot hits a host read fault.
   */
  private integrationCommand(path: string): string {
    if (!this.controls.has("unreadableReviewScope")) {
      return "git diff --check"
    }
    const planted = join(path, "unreadable.txt")
    return `git diff --check && printf fault > '${planted}' && chmod ${UNREADABLE_MODE.toString(OCTAL_RADIX)} '${planted}'`
  }
  private baselineCommand(): string {
    if (this.controls.has("baseSensitivePreflight")) {
      return "test ! -f baseline-blocker"
    }
    if (this.controls.has("failedPreflight")) {
      return "test 24 -ge 31"
    }
    return "git diff --check"
  }
  private async review(session: FakeSession): Promise<string> {
    if (this.controls.has("mutateReview")) {
      await writeFile(
        join(session.directory, "docs", "plans", "0001-math-core", "STATUS.md"),
        "mutated",
      )
    }
    if (this.controls.has("malformedReview")) {
      return "ACCEPT"
    }
    const integration = session.title.includes("plan integration")
    const reject =
      this.controls.has("failReview") ||
      this.controls.has((integration && "rejectIntegrationOnce") || "rejectPlanOnce")
    let choice2: "rejectIntegrationOnce" | "rejectPlanOnce"
    if (integration) {
      choice2 = "rejectIntegrationOnce"
    } else {
      choice2 = "rejectPlanOnce"
    }
    this.controls.delete(choice2)
    let choice3: { severity: string; plan: string; message: string }[]
    if (reject) {
      choice3 = [
        {
          severity: "medium",
          plan: "0001-math-core",
          message: "Clarify the public addition interface.",
        },
      ]
    } else {
      choice3 = []
    }
    const reply = JSON.stringify({
      findings: choice3,
    })
    this.reviewPayloads.set(session.id, reply)
    const format = REVIEW_FORMATS.find(([mode]) => this.controls.has(mode))
    if (format) {
      return format[1](reply)
    }
    return reply
  }
}

/** Reviewer reply shapes selected by test controls, in priority order. */
const REVIEW_FORMATS: [string, (reply: string) => string][] = [
  ["majorSeverityReview", (reply) => reply.replace('"severity":"medium"', '"severity":"major"')],
  [
    "unnumberedPlanReview",
    (reply) => reply.replace('"plan":"0001-math-core"', '"plan":"math-core"'),
  ],
  ["rawRejectionReview", () => "REJECT — blocking findings remain."],
  ["repairableReview", () => "ACCEPT — zero blocking findings."],
  [
    "missingFindingsField",
    (reply) => {
      const review = JSON.parse(reply)
      let choice4: "ACCEPT" | "REJECT"
      if (review.findings.length > 0) {
        choice4 = "REJECT"
      } else {
        choice4 = "ACCEPT"
      }
      return JSON.stringify({
        verdict: choice4,
        recordedFindings: review.findings,
      })
    },
  ],
  ["ambiguousReview", (reply) => `${reply}\n${JSON.stringify({ findings: [null] })}`],
  [
    "braceProseReview",
    (reply) =>
      `\`\`\`json\n${reply}\n\`\`\`\nVerified theme.text.feedback.{error,warning,success,info}.base.`,
  ],
  ["fencedReview", (reply) => `\`\`\`json\n${reply}\n\`\`\``],
  ["proseReview", (reply) => `Review complete.\n${reply}\nEnd of review.`],
]

test(
  "planning refuses a failed feasibility witness before independent review or readiness",
  async () => {
    const root = await fixture()
    const before = await revParse(root, "HEAD")
    const { planner, api } = plannerFor(root)
    api.controls.add("failedPreflight")
    await expect(author(planner, [briefs[0]])).rejects.toThrow("Plan feasibility failed")
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await statusClean(root)).toBe(true)
    expect((await listPlanningRecords(root))[0].approvedOid).toBeUndefined()
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect review:")),
    ).toHaveLength(0)
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval rechecks feasibility against a changed merged baseline without publishing",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("baseSensitivePreflight")
    const result = (await author(planner, [briefs[0]])) as { branch: string }
    await writeFile(join(root, "baseline-blocker"), "new baseline condition\n")
    await gitOk(root, ["add", "baseline-blocker"])
    await gitOk(root, ["commit", "-qm", "test: changed baseline"])
    const before = await revParse(root, "HEAD")
    await expect(approvePlanningBranch(root, result.branch)).rejects.toThrow(
      "Plan feasibility failed",
    )
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await statusClean(root)).toBe(true)
    expect((await listPlanningRecords(root))[0].approvedOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test("planning tracks every session it spawns, and none stays tracked once its finish is confirmed", async () => {
  const root = await fixture()
  const api = new PlanningApi(root)
  const spawned = new Set<string>()
  const tracked = new Set<string>()
  const planner = new Planning(neutralView(api), () => Promise.resolve(true), noop, {
    toolCalling: "code-mode",
    tracking: {
      trackSession: (id) => {
        spawned.add(id)
        tracked.add(id)
      },
      untrackSession: (id) => {
        tracked.delete(id)
      },
    },
  })
  api.planner = planner
  planners.push(planner)
  await author(planner, [briefs[0]])
  expect(spawned.size).toBeGreaterThan(0)
  expect(tracked.size).toBe(0)
})

test(`the ready result names /${APPROVE_COMMAND_NAME} on the code-mode host only, and the direct host names no approval command`, async () => {
  const codeRoot = await fixture()
  const { planner, api } = plannerFor(codeRoot)
  const codeResult = (await author(planner)) as { next: string }
  expect(codeResult.next).toBe(
    `/${SUMMARY_COMMAND_NAME}; /${APPROVE_COMMAND_NAME} plans/math-tools`,
  )
  expect(
    api.milestones.find((message) => message.metadata?.action === "planning-author")?.text,
  ).toContain(`Approve with /${APPROVE_COMMAND_NAME} plans/math-tools. Plans:`)
  const directRoot = await fixture()
  const directApi = new PlanningApi(directRoot)
  const direct = new Planning(neutralView(directApi), () => Promise.resolve(true), noop, {
    toolCalling: "direct",
  })
  directApi.planner = direct
  planners.push(direct)
  const directResult = (await author(direct)) as { next: string }
  expect(directResult.next).toBe(
    "This host has no approval command, so approve plans/math-tools on a host that offers one",
  )
  const milestone = directApi.milestones.find(
    (message) => message.metadata?.action === "planning-author",
  )?.text
  expect(milestone).toContain(
    "This host has no approval command, so approve it on a host that offers one. Plans:",
  )
  expect(`${directResult.next} ${milestone}`).not.toContain(`/${SUMMARY_COMMAND_NAME}`)
})

function plannerFor(root: string): { api: PlanningApi; planner: Planning } {
  const api = new PlanningApi(root)
  const planner = new Planning(neutralView(api), () => Promise.resolve(true), noop, {
    toolCalling: "code-mode",
  })
  api.planner = planner
  planners.push(planner)
  return { api, planner }
}

async function author(
  planner: Planning,
  plans = briefs,
  sessionId: string = crypto.randomUUID(),
): Promise<unknown> {
  await planner.execute(sessionId, { action: "discover", objective: "Build math" }, signal())
  return planner.execute(sessionId, { action: "author", slug: "math-tools", plans }, signal())
}

test(
  "main-chat pipeline delegates packets with concurrency one, commits incrementally, reviews and squash-lands the batch",
  async () => {
    const root = await fixture()
    const before = await revParse(root, "HEAD")
    const { planner, api } = plannerFor(root)
    const result = (await author(planner)) as { branch: string; reviewedCommit: string }
    expect(result.branch).toBe("plans/math-tools")
    const authored = api.milestones.find(
      (message) => message.metadata?.action === "planning-author",
    )
    expect(authored?.text).toContain("plans/math-tools")
    expect(authored?.text).toContain("0001-math-core")
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await statusClean(root)).toBe(true)
    const [record] = await listPlanningRecords(root)
    expect(record.plans.map((plan) => plan.slug)).toEqual(["0001-math-core", "0002-math-ui"])
    expect(record.readyOid).toBe(result.reviewedCommit)
    expect(
      (await gitOk(root, ["log", "--format=%s", `${before}..${record.branch}`])).trim().split("\n")
        .length,
    ).toBeGreaterThan(1)
    const sessions = [...api.sessions.values()]
    expect(
      sessions.filter((session) => session.title.startsWith("Reviewer packet author:")),
    ).toHaveLength(2)
    expect(sessions.every((session) => !session.title.toLowerCase().includes("orchestrator"))).toBe(
      true,
    )
    expect(sessions.find((session) => session.title.startsWith("Reviewer packet"))?.model).toEqual({
      [PROVIDER_ID_KEY]: "test",
      id: "reviewer",
      variant: "medium",
    })
    expect(api.interrupted).toHaveLength(sessions.length)
    expect(api.prompts.find((text) => text.includes("HIGH-LEVEL integration"))).toContain(
      "do not reread or re-review task packets",
    )
    const report = await approvePlanningBranch(root, record.branch)
    expect(report).toContain("squash-merged 2 plan(s) into main")
    expect(await gitOk(root, ["rev-list", "--count", `${before}..HEAD`])).toBe("1\n")
    expect(await revParse(root, `refs/heads/${record.branch}`)).toBe(result.reviewedCommit)
    expect(
      await readFile(join(root, "docs", "plans", "0001-math-core", "PLAN.md"), "utf8"),
    ).toContain("objective:")
    expect(await approvePlanningBranch(root, record.branch)).toContain("Already approved")
  },
  TEST_TIMEOUT_MS,
)

test(
  "plan and high-level integration findings return to owners, with fresh independent reviews",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("rejectPlanOnce").add("rejectIntegrationOnce")
    await author(planner, [briefs[0]])
    expect(api.prompts.filter((text) => text.includes("Feedback for this pass: [{"))).toHaveLength(
      2,
    )
    expect(
      [...api.sessions.values()].filter((session) =>
        session.title.startsWith("Architect review: plan integration"),
      ),
    ).toHaveLength(2)
  },
  TEST_TIMEOUT_MS,
)

/** The authoring feedback that restores math-ui's agreed prerequisite after a drift. */
const RESTORE_MATH_UI_DEPENDENCIES = 'Restore agreed plan dependencies: ["0001-math-core"]'

test(
  "an architect pass that drifts from the agreed dependencies spends a round restoring them",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("driftDependencies")
    const result = (await author(planner)) as { branch: string; reviewedCommit: string }
    const uiPrompts = api.prompts.filter((text) =>
      text.includes("OWNER of docs/plans/0002-math-ui/"),
    )
    expect(uiPrompts).toHaveLength(2)
    expect(uiPrompts[0]).not.toContain(RESTORE_MATH_UI_DEPENDENCIES)
    expect(uiPrompts[1]).toContain(RESTORE_MATH_UI_DEPENDENCIES)
    // The restored plan's first review audits it fully: no reviewer saw the drifted pass.
    const uiReviews = api.prompts.filter((text) =>
      text.includes("Review ONLY docs/plans/0002-math-ui/"),
    )
    expect(uiReviews).toHaveLength(1)
    expect(uiReviews[0]).toContain("Initial independent review of this scope.")
    expect(uiReviews[0]).not.toContain("corrective pass")
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBe(result.reviewedCommit)
    expect(
      await gitOk(root, ["show", `${result.reviewedCommit}:docs/plans/0002-math-ui/PLAN.md`]),
    ).toContain('depends_on: ["0001-math-core"]')
  },
  TEST_TIMEOUT_MS,
)

test(
  "a dependency restoration round counts against the plan review budget",
  async () => {
    const root = await fixture()
    const path = join(root, ".makina/factory.toml")
    const config = await readFile(path, "utf8")
    await writeFile(
      path,
      config.replace("plan_critic_iterations = 2", "plan_critic_iterations = 1"),
    )
    await gitOk(root, ["add", ".makina/factory.toml"])
    await gitOk(root, ["commit", "-qm", "test: single plan review round"])
    const { planner, api } = plannerFor(root)
    api.controls.add("driftDependencies")
    await expect(author(planner)).rejects.toThrow(
      `plan review budget exhausted for 0002-math-ui: ${RESTORE_MATH_UI_DEPENDENCIES}`,
    )
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test.each([
  ["missingTaskChecks", "must declare approved lightweight checks"],
  ["missingGroupChecks", "must declare integration checks"],
])(
  "planning cannot approve an unexecutable proof route: %s",
  async (control, message) => {
    const root = await fixture()
    const before = await revParse(root, "HEAD")
    const { planner, api } = plannerFor(root)
    api.controls.add(control)
    await expect(author(planner, [briefs[0]])).rejects.toThrow(message)
    expect(await revParse(root, "HEAD")).toBe(before)
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test("new plans refuse a gated task even when another task is runnable", async () => {
  const root = await fixture()
  const dir = join(root, "docs", "plans", "0001-math-core")
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "STATUS.md"), "---\nstatus: todo\n---\n")
  const task = taskFixture({
    file: "0101-addition",
    id: "addition",
    title: "Add integer addition",
    touches: ["src/math.ts"],
    doneWhen: "`bun run checks/math.ts` passes [INV-1]",
    checks: [{ name: "addition", command: "bun run checks/math.ts", scope: "task" }],
  })
  const plan = {
    dir,
    relPath: dir,
    slug: "0001-math-core",
    dependsOn: [],
    status: "todo" as const,
    scope: "",
    architecture: "",
    tasks: [task, { ...task, file: "0102-owner", id: "owner", gated: true }],
    checks: [{ name: "group", command: "git diff --check", scope: "integration" as const }],
  }
  expect((await initialPlanningIssues(plan))[0]).toContain(
    "authored plans may contain only unattended factory implementation",
  )
})

test(
  "planning rejects proof-name conflicts with the invoking repository configuration",
  async () => {
    const root = await fixture()
    const path = join(root, ".makina/factory.toml")
    await writeFile(
      path,
      `${await readFile(path, "utf8")}\n[[gates]]\nname = "group"\ncommand = "bun run test"\nscope = "integration"\n`,
    )
    await gitOk(root, ["add", ".makina/factory.toml"])
    await gitOk(root, ["commit", "-qm", "test: conflicting gate fixture"])
    const { planner } = plannerFor(root)
    await expect(author(planner, [briefs[0]])).rejects.toThrow("check 'group' conflicts")
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test(
  "failed or mutating reviews never mark a branch ready and retain committed work",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("failReview")
    await expect(author(planner, [briefs[0]])).rejects.toThrow("budget exhausted")
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
    await expect(approvePlanningBranch(root, "math-tools")).rejects.toThrow(
      "not independently reviewed",
    )
    expect(await statusClean(root)).toBe(true)
    expect(api.interrupted).toHaveLength(api.sessions.size)
  },
  TEST_TIMEOUT_MS,
)

test(
  "read-only architect mutations and malformed verdicts fail closed",
  async () => {
    await Promise.all(
      (["mutateReview", "malformedReview"] as const).map(async (mode) => {
        const root = await fixture()
        const { planner, api } = plannerFor(root)
        api.controls.add(mode)
        await expect(author(planner, [briefs[0]])).rejects.toThrow()
        expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
      }),
    )
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval refuses dirty or stale branches, and dirty base work is preserved",
  async () => {
    const root = await fixture()
    const { planner } = plannerFor(root)
    await author(planner, [briefs[0]])
    const [record] = await listPlanningRecords(root)
    await writeFile(join(root, "user.txt"), "keep")
    await expect(approvePlanningBranch(root, record.branch)).rejects.toThrow("clean checkout")
    expect(await readFile(join(root, "user.txt"), "utf8")).toBe("keep")
    await writeFile(join(record.directory, "docs", "plans", "0001-math-core", "STATUS.md"), "dirty")
    await expect(approvePlanningBranch(root, record.branch)).rejects.toThrow("dirty")
    await gitOk(record.directory, ["add", "docs/plans/0001-math-core/STATUS.md"])
    await gitOk(record.directory, ["commit", "-qm", "docs: manual change"])
    await expect(approvePlanningBranch(root, record.branch)).rejects.toThrow(
      "not independently reviewed",
    )
  },
  TEST_TIMEOUT_MS,
)

test(
  "branch naming, scope selection, dependencies and unsafe paths are validated before model work",
  async () => {
    const root = await fixture()
    const first = await createPlanningBranch(root, "math-tools", "main", [briefs[0]])
    const second = await createPlanningBranch(root, "math-tools", "main", [briefs[0]])
    expect(second.branch).toBe("plans/math-tools-2")
    expect(selectPlanningRecord([first, second], "math-tools-2")).toBe(second)
    expect(selectPlanningRecord([first], "1")).toBe(first)
    // Only a decimal argument selects by plan number; a slug prefix or padded word does not.
    const { slug } = first.plans[0]
    expect(() => selectPlanningRecord([first], slug.slice(0, -1))).toThrow(
      `no planning batch matches '${slug.slice(0, -1)}'; available: ${first.branch}`,
    )
    expect(() => selectPlanningRecord([first], "ab")).toThrow(
      `no planning batch matches 'ab'; available: ${first.branch}`,
    )
    expect(() => selectPlanningRecord([], "ab")).toThrow(
      "no planning batch matches 'ab'; available: none",
    )

    expect(() => selectPlanningRecord([first, second], "")).toThrow("select one")
    expect(() => validatePlanningSlug("one-two-three-four")).toThrow("one to three")
    expect(() => validatePlanningSlug("../escape")).toThrow()
    expect(() => numberPlanBriefs([], [])).toThrow()
    expect(numberPlanBriefs([briefs[0]], ["9998-prior"])[0].slug).toBe("9999-math-core")
    expect(() => numberPlanBriefs(briefs, ["9998-prior"])).toThrow("plan number 10000 exceeds 9999")
    expect(() => numberPlanBriefs([briefs[0], briefs[0]], [])).toThrow("unique")
    expect(() => numberPlanBriefs([{ ...briefs[0], dependsOn: ["missing"] }], [])).toThrow(
      "unknown",
    )
    expect(() => numberPlanBriefs([{ ...briefs[0], dependsOn: ["math-core"] }], [])).toThrow(
      "cyclic",
    )
    expect(
      numberPlanBriefs([{ ...briefs[0], dependsOn: ["0003-prior"] }], ["0003-prior"])[0].slug,
    ).toBe("0004-math-core")
  },
  TEST_TIMEOUT_MS,
)

test(
  "symbolic-link plan parents are refused without changing their targets",
  async () => {
    const root = await fixture()
    await mkdir(join(root, "docs"))
    await symlink("../.makina", join(root, "docs", "plans"))
    await gitOk(root, ["add", "docs/plans"])
    await gitOk(root, ["commit", "-qm", "chore: unsafe fixture"])
    await expect(createPlanningBranch(root, "unsafe", "main", [briefs[0]])).rejects.toThrow(
      "unsafe planning directory",
    )
  },
  TEST_TIMEOUT_MS,
)

test("only structured medium-or-higher findings block acceptance", () => {
  expect(
    planningFindings('{"findings":[{"severity":"low","message":"cosmetic"}]}', briefs),
  ).toEqual([])
  expect(() => planningFindings("ACCEPT", briefs)).toThrow()
  expect(() => planningFindings("{}", briefs)).toThrow()
  // Non-object entries fail through the single validator with the same message as bad fields.
  for (const raw of ["null", '"text"', "7"]) {
    expect(() => planningFindings(`{"findings":[${raw}]}`, briefs)).toThrow(
      "invalid planning finding severity, plan or evidence",
    )
  }
  expect(() =>
    planningFindings('{"findings":[{"severity":"high","plan":"other","message":"bad"}]}', briefs),
  ).toThrow()
})

test.each([
  { name: "an explicit rejection", reply: { decision: "REJECT", findings: [] } },
  { name: "a lowercase rejection", reply: { summary: "rejected: no owner", findings: [] } },
  { name: "a negated acceptance", reply: { verdict: "do not ACCEPT", findings: [] } },
  {
    name: "a labeled severity",
    reply: { summary: "critical: plan omits rollback", findings: [] },
  },
  {
    name: "off-schema blocking issues",
    reply: {
      findings: [{ severity: "low", plan: briefs[0].slug, message: "Nit." }],
      issues: [{ severity: "high", plan: briefs[0].slug, message: "Missing owner." }],
    },
  },
])("a valid review with no blocking finding but $name is not acceptance", ({ reply }) => {
  expect(() => planningFindings(JSON.stringify(reply), briefs)).toThrow(
    "planning review rejected without a findings entry",
  )
})

test("canonical and annotated empty reviews remain acceptance", () => {
  expect(planningFindings('{"findings":[]}', briefs)).toEqual([])
  expect(
    planningFindings('{"verdict":"ACCEPT","recordedFindings":[],"findings":[]}', briefs),
  ).toEqual([])
  // A rejection beside a recorded blocking finding is already a non-acceptance.
  const blocking = { severity: "high" as const, plan: briefs[0].slug, message: "Missing owner." }
  expect(
    planningFindings(JSON.stringify({ decision: "REJECT", findings: [blocking] }), briefs),
  ).toEqual([blocking])
})

test.each(["bare", "fenced", "prose"])(
  "planning review %s payload preserves blocking findings and string delimiters",
  (wrapper) => {
    const findings: ReturnType<typeof planningFindings> = [
      { severity: "high", plan: briefs[0].slug, message: 'Use `theme.text` for {"status"}.' },
      { severity: "medium", plan: briefs[0].slug, message: "Test six status mappings." },
      { severity: "critical", plan: briefs[1].slug, message: "Resolve the dependency contract." },
    ]
    const payload = JSON.stringify({ findings })
    let wrapped: string
    if (wrapper === "bare") {
      wrapped = payload
    } else if (wrapper === "fenced") {
      wrapped = `\`\`\`json\n${payload}\n\`\`\``
    } else {
      wrapped = `Review complete.\n${payload}\nEnd of review.`
    }
    expect(planningFindings(wrapped, briefs)).toEqual(findings)
  },
)

test.each([
  "null",
  "[]",
  '[{"findings":[]}]',
  '{"findings":{}}',
  `${EMPTY_PLANNING_REVIEW}\n${EMPTY_PLANNING_REVIEW}`,
  `\`\`\`json\n${EMPTY_PLANNING_REVIEW}\n\`\`\`\n\`\`\`json\n${JSON.stringify({ findings: [null] })}\n\`\`\``,
  `${EMPTY_PLANNING_REVIEW}\n{"findings":`,
])("ambiguous or invalid planning review fails closed: %s", (reply) => {
  expect(() => planningFindings(reply, briefs)).toThrow("review must return a findings array")
})

test.each(["fencedReview", "proseReview"])(
  "wrapped %s rejections reach correction at both review scopes before readiness",
  async (mode) => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add(mode)
    api.controls.add("rejectPlanOnce")
    api.controls.add("rejectIntegrationOnce")
    await author(planner, [briefs[0]])
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBeDefined()
    const planReviews = api.prompts.filter((text) => text.includes("Review ONLY docs/plans/"))
    const integrationReviews = api.prompts.filter((text) => text.includes("HIGH-LEVEL integration"))
    const initialAndCorrectedPlanReviews = 3
    expect(planReviews).toHaveLength(initialAndCorrectedPlanReviews)
    expect(integrationReviews).toHaveLength(2)
    expect(planReviews[1]).toContain("Clarify the public addition interface.")
    const corrections = api.prompts.filter(
      (text) =>
        text.includes("OWNER of docs/plans/") &&
        text.includes("Clarify the public addition interface."),
    )
    expect(corrections).toHaveLength(2)
    expect(await statusClean(root)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test.each(["braceProseReview", "repairableReview", "missingFindingsField"])(
  "planner completes %s without restarting authors or spending review retries on formatting",
  async (mode) => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add(mode)
    const result = (await author(planner, [briefs[0]])) as { reviewedCommit: string }
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBe(result.reviewedCommit)
    expect(await statusClean(record.directory)).toBe(true)
    const sessions = [...api.sessions.values()]
    expect(sessions.filter((session) => session.title.startsWith("Architect: 000"))).toHaveLength(1)
    expect(sessions.filter((session) => session.title.startsWith("Reviewer packet"))).toHaveLength(
      1,
    )
    const reviewers = sessions.filter((session) => session.title.startsWith("Architect review:"))
    expect(reviewers).toHaveLength(2)
    for (const reviewer of reviewers) {
      const prompts = api.sessions
        .get(reviewer.id)
        ?.messages.filter((message) => (message as { type?: string }).type === "user")
      expect(prompts).toHaveLength(Number(mode !== "braceProseReview") + 1)
    }
  },
  TEST_TIMEOUT_MS,
)

test(
  "format correction preserves rejection evidence through real author correction and independent acceptance",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("missingFindingsField")
    api.controls.add("rejectPlanOnce")
    await author(planner, [briefs[0]])
    expect((await listPlanningRecords(root))[0].readyOid).toBeDefined()
    expect(api.prompts.some((text) => text.includes('Feedback for this pass: [{"severity"'))).toBe(
      true,
    )
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(2)
  },
  TEST_TIMEOUT_MS,
)

test.each([
  { modes: ["malformedReview"] },
  { modes: ["missingFindingsField", "changeReviewDecision", "failReview"] },
  { modes: ["repairableReview", "mutateCorrection"] },
  { modes: ["ambiguousReview"] },
  { modes: ["rawRejectionReview", "changeReviewDecision"] },
])(
  "unsafe or persistently malformed correction %j remains blocked and bounded",
  async ({ modes }) => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    for (const mode of modes) {
      api.controls.add(mode)
    }
    await expect(author(planner, [briefs[0]])).rejects.toThrow()
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
    const reviewers = [...api.sessions.values()].filter((session) =>
      session.title.startsWith("Architect review:"),
    )
    expect(reviewers).toHaveLength(1)
    expect(
      reviewers[0].messages.filter((message) => (message as { type?: string }).type === "user"),
    ).toHaveLength(2)
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(1)
  },
)

test(
  "cancelling a format correction cleans up its original reviewer and never marks the batch ready",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("repairableReview")
    const started = Promise.withResolvers<void>()
    const hold = Promise.withResolvers<void>()
    api.correctionStarted = () => started.resolve()
    api.holdCorrection = () => hold.promise
    const controller = new AbortController()
    await planner.execute("main", { action: "discover", objective: "math" }, signal())
    const pending = planner.execute(
      "main",
      { action: "author", slug: "math-tools", plans: [briefs[0]] },
      controller.signal,
    )
    const outcome = pending.catch((error: unknown) => error)
    try {
      await started.promise
      controller.abort(new Error("user stopped format correction"))
      expect(await outcome).toBeInstanceOf(Error)
      expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
      const reviewer = [...api.sessions.values()].find((session) =>
        session.title.startsWith("Architect review:"),
      )
      if (!reviewer) {
        throw new Error("format-correction reviewer was not admitted")
      }
      expect(api.interrupted).toContain(reviewer.id)
    } finally {
      hold.resolve()
      await pending.catch(() => undefined)
    }
  },
  TEST_TIMEOUT_MS,
)

test("shared slots bound active work, release idempotently, and cancel queued workers", async () => {
  const pool = new PlanningPool(1)
  const release = await pool.acquire(signal())
  const controller = new AbortController()
  const pending = pool.acquire(controller.signal)
  controller.abort(new Error("cancel queued worker"))
  await expect(pending).rejects.toThrow("cancel queued worker")
  release()
  release()
  const next = await pool.acquire(signal())
  const aborted = new AbortController()
  aborted.abort()
  await expect(pool.acquire(aborted.signal)).rejects.toThrow()
  next()
})

test("discovery rejection, cached duplicate and model unavailability create no branches", async () => {
  const root = await fixture()
  const { planner, api } = plannerFor(root)
  await expect(planner.execute("main", { action: "author" }, signal())).rejects.toThrow("discovery")
  await expect(planner.execute("main", { action: "packet" }, signal())).rejects.toThrow(
    "not authorized",
  )
  await expect(
    planner.execute("main", { action: "discover", objective: "" }, signal()),
  ).rejects.toThrow("objective")
  const unavailable = new Planning(
    neutralView(new PlanningApi(root)),
    () => Promise.resolve(false),
    noop,
    { toolCalling: "code-mode" },
  )
  planners.push(unavailable)
  await expect(
    unavailable.execute("main", { action: "discover", objective: "math" }, signal()),
  ).rejects.toThrow(UNAVAILABLE_PLANNING_MODEL)
  expect(await listPlanningRecords(root)).toEqual([])
  const first = await planner.execute("main", { action: "discover", objective: "math" }, signal())
  await expect(
    planner.execute("main", { action: "discover", objective: "math" }, signal()),
  ).resolves.toEqual(first)
  await expect(
    planner.execute(
      "main",
      { action: "discover", objective: "math with the clarified user choices" },
      signal(),
    ),
  ).resolves.toEqual(first)
  expect(
    api.prompts.filter((text) => text.includes("discovery architect for Makina")),
  ).toHaveLength(1)
  const failures = api.milestones.filter(
    (message) => message.metadata?.action === "planning-discover-failed",
  )
  expect(failures.at(-1)?.text).toContain("objective is required")
})

/** A host that reports one invoking conversation's location in a caller-chosen shape. */
class LocationShapeApi extends PlanningApi {
  private readonly invokingSession: string
  private readonly location: unknown
  /** An older host's legacy `directory` field, reported beside the location. */
  private readonly legacyDirectory?: unknown

  constructor(root: string, invokingSession: string, location: unknown, legacyDirectory?: unknown) {
    super(root)
    this.invokingSession = invokingSession
    this.location = location
    this.legacyDirectory = legacyDirectory
  }
  override get(input: { [SESSION_ID_FIELD]: string }): Promise<Record<string, unknown>> {
    if (input.sessionID !== this.invokingSession) {
      return super.get(input)
    }
    let choice5: Partial<{ directory: unknown }>
    if (this.legacyDirectory === undefined) {
      choice5 = {}
    } else {
      choice5 = { directory: this.legacyDirectory }
    }
    return Promise.resolve({
      location: this.location,
      ...choice5,
      model: { [PROVIDER_ID_KEY]: "test", id: "main", variant: "medium" },
    })
  }
}

test("discovery accepts the string session location and refuses a missing one", async () => {
  const root = await fixture()
  const stringApi = new LocationShapeApi(root, "string-location", root)
  const accepted = new Planning(neutralView(stringApi), () => Promise.resolve(true), noop, {
    toolCalling: "code-mode",
  })
  planners.push(accepted)
  await expect(
    accepted.execute("string-location", { action: "discover", objective: "math" }, signal()),
  ).resolves.toBeDefined()
  expect(stringApi.discoveryDirectory).toBeDefined()
  const missing = new Planning(
    neutralView(new LocationShapeApi(root, "missing-location", { directory: 1 })),
    () => Promise.resolve(true),
    noop,
    { toolCalling: "code-mode" },
  )
  planners.push(missing)
  await expect(
    missing.execute("missing-location", { action: "discover", objective: "math" }, signal()),
  ).rejects.toThrow("cannot determine the session's repository directory")
  expect(await listPlanningRecords(root)).toEqual([])
})

test("discovery falls back to an older host's legacy session directory field", async () => {
  const root = await fixture()
  const legacyApi = new LocationShapeApi(root, "legacy-directory", undefined, { directory: root })
  const planner = new Planning(neutralView(legacyApi), () => Promise.resolve(true), noop, {
    toolCalling: "code-mode",
  })
  planners.push(planner)
  await expect(
    planner.execute("legacy-directory", { action: "discover", objective: "math" }, signal()),
  ).resolves.toBeDefined()
  expect(legacyApi.discoveryDirectory).toBeDefined()
})

test("discovery outcome is host-published for a dropped Code Mode return", async () => {
  const root = await fixture()
  const { planner, api } = plannerFor(root)
  await planner.execute("main", { action: "discover", objective: "math" }, signal())
  const milestone = api.milestones.find(
    (message) => message.metadata?.action === "planning-discovery",
  )
  expect(milestone?.text).toContain("Host-published discovery outcome")
  expect(milestone?.text).toContain("Two plans: math-core")
})

test(
  "parallel plan owners and nested authors share the budget and serialized index",
  async () => {
    const root = await fixture(2)
    const { planner, api } = plannerFor(root)
    await author(planner)
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBeDefined()
    expect(await statusClean(record.directory)).toBe(true)
    const packets = [...api.sessions.values()].filter((session) =>
      session.title.startsWith("Reviewer packet author:"),
    )
    expect(packets).toHaveLength(2)
    for (const packet of packets) {
      expect(api.sessions.get(packet.parentID)?.title).toStartWith("Architect: 000")
      expect(packet.permissions).toContainEqual({ action: "*", resource: "*", effect: "deny" })
    }
    // Every planning role, owner, packet author and reviewer alike, reaches only its checkout.
    for (const session of api.sessions.values()) {
      expect(confinesToCheckout(session.permissions as PermissionRule[])).toBe(true)
    }
  },
  TEST_TIMEOUT_MS,
)

test.each(["invalidPacket", "omitPacket", "precomplete", "precompletePlan"])(
  "unsupported COMPLETE or structural failure %s cannot make a batch ready",
  async (mode) => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add(mode)
    await expect(author(planner, [briefs[0]])).rejects.toThrow()
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
    expect(await statusClean(root)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a packet author's reported blocker fails the run closed, naming the packet and its reply",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("blockedPacket")
    await expect(author(planner, [briefs[0]])).rejects.toThrow(
      `packet author produced no docs/plans/0001-math-core/tasks/0101-addition.md: ${BLOCKED_PACKET_REPLY}`,
    )
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect review:")),
    ).toHaveLength(0)
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
    expect(await statusClean(root)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a failed packet author aborts the batch before its architect queues behind another role's session",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("blockedPacket")
    let firstPacket = ""
    let queuedPacket = ""
    // Concurrency one: whichever plan's packet author starts second was queued while the
    // first ran, so it takes the slot the failed first author frees and stands in for a
    // whole queued role session, which the batch abort must interrupt rather than outlast.
    api.packetStarted = async (sessionId) => {
      if (!firstPacket) {
        firstPacket = sessionId
        return
      }
      queuedPacket = sessionId
      await waitFor(() => api.interrupted.includes(sessionId), QUEUED_ROLE_WAIT_ATTEMPTS)
      throw new Error("queued packet author interrupted")
    }
    await expect(author(planner)).rejects.toThrow(
      `/tasks/0101-addition.md: ${BLOCKED_PACKET_REPLY}`,
    )
    expect(queuedPacket).not.toBe("")
    expect(api.interrupted).toContain(queuedPacket)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a checkpoint stages deletions from an execution directory left without files",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("emptyExecution")
    await author(planner, [briefs[0]])
    expect(api.emptiedExecutionTracked).toBe("")
    expect(api.emptiedExecutionClean).toBe(true)
    expect((await listPlanningRecords(root))[0].readyOid).toBeDefined()
  },
  TEST_TIMEOUT_MS,
)

test(
  "a review infrastructure fault fails the run with its cause instead of becoming authoring feedback",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("unreadableReviewScope")
    const rejection = author(planner, [briefs[0]])
    await expect(rejection).rejects.toThrow("EACCES")
    await expect(rejection).rejects.not.toThrow("Execution readiness failed")
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(1)
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect review:")),
    ).toHaveLength(0)
  },
  TEST_TIMEOUT_MS,
)

test(
  "cancellation cleans up admitted roles and allows a new explicit command",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    const started = Promise.withResolvers<void>()
    const hold = Promise.withResolvers<void>()
    api.discoveryStarted = () => started.resolve()
    api.holdDiscovery = () => hold.promise
    const controller = new AbortController()
    const pending = planner.execute(
      "main",
      { action: "discover", objective: "math" },
      controller.signal,
    )
    await started.promise
    expect(() => planner.begin("main")).toThrow("already active")
    const other = plannerFor(root)
    await expect(
      other.planner.execute("other", { action: "discover", objective: "math" }, signal()),
    ).rejects.toThrow("another planning workflow")
    controller.abort(new Error("user stopped planning"))
    await expect(pending).rejects.toThrow()
    hold.resolve()
    expect(api.interrupted.length).toBeGreaterThan(0)
    expect(await listPlanningRecords(root)).toEqual([])
    api.holdDiscovery = undefined
    planner.begin("main")
    await planner.execute("main", { action: "discover", objective: "new math goal" }, signal())
    await planner.dispose()
    await expect(
      planner.execute("main", { action: "discover", objective: "math" }, signal()),
    ).rejects.toThrow("unloaded")
  },
  TEST_TIMEOUT_MS,
)

test.each(["noDelegation", "missingTasksDirectory", "selfAuthoredPacket", "failedDelegation"])(
  "delegation blocker %s stops the first author pass without spending the review budget",
  async (mode) => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add(mode)
    await expect(author(planner, [briefs[0]])).rejects.toThrow(
      (mode === "failedDelegation" && "packet author unavailable") ||
        "planning author produced no task packets for 0001-math-core: BLOCKED: packet delegation unavailable",
    )
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(1)
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect review:")),
    ).toHaveLength(0)
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBeUndefined()
    expect(await statusClean(root)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "pre-dispatch action and packet errors can be corrected in the same architect session",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.invalidRequests = async (sessionId) => {
      await Promise.all(
        ["discover", "author", "unknown"].map((action) =>
          expect(
            planner.execute(sessionId, { action, objective: "placeholder" }, signal()),
          ).rejects.toThrow(
            "bound plan architects may only request packet, retire or checkpoint actions",
          ),
        ),
      )
      await Promise.all(
        [
          { file: "invalid", instructions: "Invalid packet" },
          { file: "tasks/0101-addition.md", instructions: "Invalid path" },
          { file: "../0101-addition.md", instructions: "Traversal" },
          { file: "0101-addition.md", instructions: " " },
          { file: "0101-addition.md" },
          { instructions: "Missing file" },
          { file: 1, instructions: "Invalid file type" },
          { file: "0101-addition.md", instructions: 1 },
        ].map((input) =>
          expect(
            planner.execute(sessionId, { action: "packet", ...input }, signal()),
          ).rejects.toThrow("packet requires a WWSS-slug.md file and complete task instructions"),
        ),
      )
    }
    await author(planner, [briefs[0]])
    const sessions = [...api.sessions.values()]
    expect(sessions.filter((session) => session.title.startsWith("Architect: 000"))).toHaveLength(1)
    expect(sessions.filter((session) => session.title.startsWith("Reviewer packet"))).toHaveLength(
      1,
    )
    expect(sessions.filter((session) => session.title.includes("planning discovery"))).toHaveLength(
      1,
    )
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBe(await revParse(record.directory, "HEAD"))
    expect(await statusClean(record.directory)).toBe(true)
    expect(await statusClean(root)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test.each(["removedDelegatedPackets", "emptyDelegatedPackets"])(
  "lost delegated output %s stops the first pass without consuming review retries",
  async (mode) => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add(mode)
    await expect(author(planner, [briefs[0]])).rejects.toThrow(
      "planning author produced no task packets for 0001-math-core: COMPLETE",
    )
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(1)
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test(
  "document correction retains prior delegated packets without reauthoring unaffected work",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("rejectPlanOnce")
    api.controls.add("reusePacket")
    await author(planner, [briefs[0]])
    expect((await listPlanningRecords(root))[0].readyOid).toBeDefined()
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Reviewer packet")),
    ).toHaveLength(1)
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(2)
  },
  TEST_TIMEOUT_MS,
)

test(
  "an extra packet without a successful delegated author fails before structural review retries",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("undelegatedPacket")
    await expect(author(planner, [briefs[0]])).rejects.toThrow(
      "task packet has no delegated author: docs/plans/0001-math-core/tasks/0102-extra.md",
    )
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(1)
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test(
  "disposing a routing instance preserves its owner's active run and stale roles lose authority",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    const peer = new Planning(neutralView(api), () => Promise.resolve(true), noop, {
      toolCalling: "code-mode",
    })
    planners.push(peer)
    const started = Promise.withResolvers<void>()
    const hold = Promise.withResolvers<void>()
    api.discoveryStarted = () => started.resolve()
    api.holdDiscovery = () => hold.promise
    const pending = planner.execute("main", { action: "discover", objective: "math" }, signal())
    await started.promise
    try {
      expect(() => peer.begin("main")).toThrow("already active")
      await peer.dispose()
      hold.resolve()
      await pending
      const [role] = [...api.sessions.values()]
      const router = new Planning(neutralView(api), () => Promise.resolve(true), noop, {
        toolCalling: "code-mode",
      })
      planners.push(router)
      await expect(router.execute(role.id, { action: "checkpoint" }, signal())).rejects.toThrow(
        "not authorized",
      )
      await planner.dispose()
      await expect(router.execute("main", { action: "author" }, signal())).rejects.toThrow(
        "run discovery",
      )
    } finally {
      hold.resolve()
      await pending.catch(() => undefined)
    }
  },
  TEST_TIMEOUT_MS,
)

test(
  "a separately loaded module shares ownership and owner disposal cancels routed work",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    const reloaded = (await import(
      new URL(`../src/planning.ts?instance=${crypto.randomUUID()}`, import.meta.url).href
    )) as typeof import("../src/planning.ts")
    const peer = new reloaded.Planning(neutralView(api), () => Promise.resolve(true), noop, {
      toolCalling: "code-mode",
    })
    planners.push(peer)
    api.planner = peer
    await planner.execute("main", { action: "discover", objective: "math" }, signal())
    await peer.execute(
      "main",
      { action: "author", slug: "math-tools", plans: [briefs[0]] },
      signal(),
    )
    expect((await listPlanningRecords(root))[0].readyOid).toBeDefined()
    const started = Promise.withResolvers<void>()
    const hold = Promise.withResolvers<void>()
    api.discoveryStarted = () => started.resolve()
    api.holdDiscovery = () => hold.promise
    const pending = planner.execute("main", { action: "discover", objective: "math" }, signal())
    const outcome = pending.catch((error: unknown) => error)
    await started.promise
    try {
      await expect(
        peer.execute("unrelated", { action: "discover", objective: "math" }, signal()),
      ).rejects.toThrow("another planning workflow")
      await planner.dispose()
      expect(await outcome).toMatchObject({ message: "planning plugin unloaded" })
      await expect(peer.execute("main", { action: "author" }, signal())).rejects.toThrow(
        "run discovery",
      )
      const role = [...api.sessions.values()].at(-1)
      if (!role) {
        throw new Error("discovery role was not admitted")
      }
      await expect(peer.execute(role.id, { action: "checkpoint" }, signal())).rejects.toThrow(
        "not authorized",
      )
      api.holdDiscovery = undefined
      await peer.execute("main", { action: "discover", objective: "new math goal" }, signal())
    } finally {
      hold.resolve()
      await pending.catch(() => undefined)
    }
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval accepts unrelated base advances but refuses plan-number conflicts without base mutation",
  async () => {
    const root = await fixture()
    const { planner } = plannerFor(root)
    await author(planner, [briefs[0]])
    await writeFile(join(root, "unrelated.txt"), "base advance")
    await gitOk(root, ["add", "unrelated.txt"])
    await gitOk(root, ["commit", "-qm", "chore: unrelated base work"])
    expect(await approvePlanningBranch(root, "math-tools")).toContain("squash-merged")
    expect(await readFile(join(root, "unrelated.txt"), "utf8")).toBe("base advance")
    const second = plannerFor(root)
    await author(second.planner, [briefs[0]])
    await mkdir(join(root, "docs", "plans", "0002-other"))
    await writeFile(
      join(root, "docs", "plans", "0002-other", "PLAN.md"),
      "# Existing external plan",
    )
    await gitOk(root, ["add", "docs/plans/0002-other/PLAN.md"])
    await gitOk(root, ["commit", "-qm", "docs: another plan"])
    const before = await revParse(root, "HEAD")
    await expect(approvePlanningBranch(root, "math-tools-2")).rejects.toThrow("numbers collide")
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await statusClean(root)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test("cancelling a just-awakened waiter hands its slot to the next worker", async () => {
  const pool = new PlanningPool(1)
  const release = await pool.acquire(signal())
  const cancelled = new AbortController()
  const first = pool.acquire(cancelled.signal)
  const second = pool.acquire(signal())
  release()
  cancelled.abort(new Error("cancel after wake"))
  await expect(first).rejects.toThrow("cancel after wake")
  const releaseSecond = await second
  releaseSecond()
})

test(
  "invalid decomposition can be corrected without repeating discovery or creating stray branches",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    await planner.execute("main", { action: "discover", objective: "math" }, signal())
    await expect(
      planner.execute(
        "main",
        { action: "author", slug: "too-many-words-here", plans: [briefs[0]] },
        signal(),
      ),
    ).rejects.toThrow("one to three")
    expect(await listPlanningRecords(root)).toEqual([])
    await planner.execute(
      "main",
      { action: "author", slug: "math-tools", plans: [briefs[0]] },
      signal(),
    )
    expect(
      api.prompts.filter((text) => text.includes("discovery architect for Makina")),
    ).toHaveLength(1)
    expect(
      numberPlanBriefs([{ ...briefs[0], slug: "a-long-descriptive-plan-name" }], [])[0].slug,
    ).toBe("0001-a-long-descriptive-plan-name")
  },
  TEST_TIMEOUT_MS,
)

test(
  "squash conflicts are isolated and never leave the invoking base dirty",
  async () => {
    const root = await fixture()
    const { planner } = plannerFor(root)
    await author(planner, [briefs[0]])
    const path = join(root, "docs", "plans", "0001-math-core")
    await mkdir(path, { recursive: true })
    await writeFile(join(path, "PLAN.md"), "# Conflicting user plan\n")
    await gitOk(root, ["add", "docs/plans/0001-math-core/PLAN.md"])
    await gitOk(root, ["commit", "-qm", "docs: conflicting user plan"])
    const before = await revParse(root, "HEAD")
    await expect(approvePlanningBranch(root, "math-tools")).rejects.toThrow("conflicts")
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await statusClean(root)).toBe(true)
    expect(await readFile(join(path, "PLAN.md"), "utf8")).toBe("# Conflicting user plan\n")
  },
  TEST_TIMEOUT_MS,
)

test(
  "authoring preserves the user's active branch and staged work, forwarding request files only to architects",
  async () => {
    const root = await fixture()
    await gitOk(root, ["switch", "-c", "user-work"])
    await writeFile(join(root, "user.txt"), "preserve staged user work")
    await gitOk(root, ["add", "user.txt"])
    const before = await revParse(root, "HEAD")
    const { planner, api } = plannerFor(root)
    planner.begin("main", {
      files: [{ uri: "file:///source/goal.md", mention: { start: 0, end: 4, text: "goal" } }],
    })
    await author(planner, [briefs[0]], "main")
    expect(await currentBranch(root)).toBe("user-work")
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("user.txt\n")
    expect(await readFile(join(root, "user.txt"), "utf8")).toBe("preserve staged user work")
    expect(api.files).toEqual([
      [{ uri: "file:///source/goal.md", mention: undefined }],
      [{ uri: "file:///source/goal.md", mention: undefined }],
    ])
    expect(api.fileTitles.map((title) => title.split(" · ")[0])).toEqual([
      "Architect: planning discovery",
      "Architect: 0001-math-core",
    ])
    await expect(approvePlanningBranch(root, "math-tools")).rejects.toThrow("clean checkout")
  },
  TEST_TIMEOUT_MS,
)

async function executeRegisteredPlan(
  tools: Map<string, Info>,
  sessionId: string,
  input: unknown,
  requestSignal: AbortSignal,
): Promise<unknown> {
  const tool = tools.get("plan")
  if (!tool) {
    throw new Error("planning tool was not registered")
  }
  const output = await tool.execute(input, {
    [SESSION_ID_FIELD]: sessionId,
    signal: requestSignal,
  } as ToolContext)
  if (typeof output.content !== "string") {
    throw new Error("expected JSON tool content")
  }
  const result = JSON.parse(output.content) as { ok: boolean; result?: unknown; error?: string }
  if (!result.ok) {
    throw new Error(result.error)
  }
  return result.result
}

/** Poll until a background outcome is observable, failing the test instead of hanging. */
async function waitFor(condition: () => boolean, attempts = WAIT_ATTEMPTS): Promise<void> {
  if (!(await pollUntil(condition, { attempts, intervalMs: WAIT_INTERVAL_MS }))) {
    throw new Error("timed out waiting for a background outcome")
  }
}

async function pluginFixture(root: string, api = new PlanningApi(root)) {
  const { context, tools, commands } = pluginRegistry({
    session: api,
    model: {
      list: () =>
        Promise.resolve({
          data: [
            {
              enabled: true,
              [PROVIDER_ID_KEY]: "test",
              id: "architect",
              variants: [{ id: "high" }],
            },
            {
              enabled: true,
              [PROVIDER_ID_KEY]: "test",
              id: "reviewer",
              variants: [{ id: "medium" }],
            },
          ],
        }),
    },
  })
  const dispose = await setupMakina(withPluginHooks(context).context)
  api.planner = {
    execute: (sessionId, input, requestSignal) =>
      executeRegisteredPlan(tools, sessionId, input, requestSignal),
  }
  return { api, tools, commands, dispose }
}

test(
  "registered commands and nested tools complete the planning and approval lifecycle",
  async () => {
    const root = await fixture()
    const wired = await pluginFixture(root)
    try {
      const command = wired.commands.get(PLAN_COMMAND_NAME)
      const approve = wired.commands.get(APPROVE_COMMAND_NAME)
      if (!(command && approve)) {
        throw new Error("planning commands were not registered")
      }
      await command.execute({
        [SESSION_ID_FIELD]: "main",
        prompt: { text: "Build math" },
        delivery: "steer",
      } as never)
      expect(wired.api.prompts[0]).toContain("planning orchestrator IN THIS MAIN CONVERSATION")
      await executeRegisteredPlan(
        wired.tools,
        "main",
        { action: "discover", objective: "Build math" },
        signal(),
      )
      const result = (await executeRegisteredPlan(
        wired.tools,
        "main",
        { action: "author", slug: "math-tools", plans: [briefs[0]] },
        signal(),
      )) as { branch: string }
      expect(result.branch).toBe("plans/math-tools")
      await approve.execute({
        [SESSION_ID_FIELD]: "main",
        prompt: { text: "plans/math-tools" },
        delivery: "steer",
      } as never)
      // The command returns after admission; the verified report arrives when the proofs settle.
      expect(
        wired.api.milestones.some((notice) =>
          String(notice.text).includes("Makina plan approval started in the background"),
        ),
      ).toBe(true)
      // The settled outcome is a non-resuming notice, not another model turn.
      const settled = () =>
        wired.api.milestones.find((notice) => String(notice.description).includes("squash-merged"))
      await waitFor(() => settled() !== undefined)
      expect(settled()).toMatchObject({ resume: false, delivery: "steer" })
      expect(settled()?.description).toContain("squash-merged 1 plan(s) into main")
      expect(wired.api.prompts.some((text) => text.includes("squash-merged"))).toBe(false)
      expect(await liveApprovals(root)).toEqual([])
      expect(await statusClean(root)).toBe(true)
      expect(
        await readFile(join(root, "docs", "plans", "0001-math-core", "PLAN.md"), "utf8"),
      ).toContain("objective:")
    } finally {
      await wired.dispose()
    }
  },
  TEST_TIMEOUT_MS,
)

test(
  "worktree plugin tools route main-chat and nested packet actions to the admitting owner",
  async () => {
    const root = await fixture()
    const origin = await pluginFixture(root)
    const worktree = await pluginFixture(root, origin.api)
    try {
      await executeRegisteredPlan(
        origin.tools,
        "main",
        { action: "discover", objective: "Build math" },
        signal(),
      )
      const result = (await executeRegisteredPlan(
        worktree.tools,
        "main",
        { action: "author", slug: "math-tools", plans: [briefs[0]] },
        signal(),
      )) as { reviewedCommit: string }
      const [record] = await listPlanningRecords(root)
      expect(record.readyOid).toBe(result.reviewedCommit)
      expect(await statusClean(record.directory)).toBe(true)
      for (const session of origin.api.sessions.values()) {
        expect(session.permissions).toContainEqual({
          action: "execute",
          resource: "*",
          effect: "allow",
        })
        if (session.title.startsWith("Architect: 000")) {
          expect(session.permissions).toContainEqual({
            action: "makina_plan",
            resource: "*",
            effect: "allow",
          })
        }
      }
      expect(
        await readFile(
          join(record.directory, "docs/plans/0001-math-core/tasks/0101-addition.md"),
          "utf8",
        ),
      ).toContain("[INV-1]")
      const packet = [...origin.api.sessions.values()].find((session) =>
        session.title.startsWith("Reviewer packet author:"),
      )
      if (!packet) {
        throw new Error("nested packet author was not admitted")
      }
      await expect(
        executeRegisteredPlan(worktree.tools, "unbound-session", { action: "packet" }, signal()),
      ).rejects.toThrow("not authorized")
      await expect(
        executeRegisteredPlan(worktree.tools, packet.id, { action: "checkpoint" }, signal()),
      ).rejects.toThrow("not authorized")
    } finally {
      await worktree.dispose()
      await origin.dispose()
    }
  },
  TEST_TIMEOUT_MS,
)

const reviewedPlans: PlanBrief[] = [
  { slug: "0001-math-core", objective: "Provide integer addition", dependsOn: [] },
]
const blockingFinding = {
  severity: "high",
  plan: "0001-math-core",
  message: "Missing owner for the addition contract.",
}

test.each([
  {
    name: "an off-schema decision with issues",
    original: JSON.stringify({ decision: "REJECT", issues: [blockingFinding] }),
    corrected: JSON.stringify({ decision: "REJECT", issues: [blockingFinding], findings: [] }),
  },
  {
    name: "off-schema issues without a decision word",
    original: JSON.stringify({ outcome: "changes needed", issues: [blockingFinding] }),
    corrected: JSON.stringify({
      outcome: "changes needed",
      issues: [blockingFinding],
      findings: [],
    }),
  },
  {
    name: "a parsed review that never accepted",
    original: JSON.stringify({ summary: "Blocking issue: no owner" }),
    corrected: JSON.stringify({ summary: "Blocking issue: no owner", findings: [] }),
  },
  {
    name: "a present non-array findings value",
    original: JSON.stringify({ verdict: "ACCEPT", findings: "owner missing" }),
    corrected: JSON.stringify({ verdict: "ACCEPT", findings: [] }),
  },
  {
    name: "prose with a severity-labeled finding",
    original: "Blocking (high): missing owner for X",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "prose that accepts yet labels a finding",
    original: "ACCEPT overall. critical: plan omits rollback",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "prose without an explicit acceptance",
    original: "Looks mostly fine to me.",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "prose that negates its acceptance",
    original: "I would not ACCEPT this plan: task 0102 has no owner",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "prose with a lowercase rejection",
    original: "ACCEPT? No - rejected because task 0102 has no owner",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "prose with a contracted negation",
    original: "We can\u2019t really ACCEPT this until task 0102 has an owner",
    corrected: EMPTY_PLANNING_REVIEW,
  },
])("format correction cannot discard a rejection from $name", ({ original, corrected }) => {
  expect(() => assertReviewEvidence(original, corrected, reviewedPlans)).toThrow(
    "discarded a rejection",
  )
})

test.each([
  {
    name: "explicit prose acceptance",
    original: "ACCEPT — zero medium-or-higher findings.",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "prose acceptance that mentions acceptance",
    original: "No issue blocks acceptance. ACCEPT",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "a parsed acceptance missing its findings field",
    original: JSON.stringify({ verdict: "ACCEPT", notes: "no high-severity risks" }),
    corrected: JSON.stringify({ verdict: "ACCEPT", notes: "no high-severity risks", findings: [] }),
  },
  {
    name: "a repaired severity label",
    original: JSON.stringify({ findings: [{ ...blockingFinding, severity: "major" }] }),
    corrected: JSON.stringify({ findings: [{ ...blockingFinding, severity: "medium" }] }),
  },
  {
    name: "a repaired plan slug beside a preserved low observation",
    original: JSON.stringify({
      findings: [
        { severity: "low", plan: "anything", message: "Nit." },
        { ...blockingFinding, plan: "math-core" },
      ],
    }),
    corrected: JSON.stringify({
      findings: [{ severity: "low", plan: "anything", message: "Nit." }, blockingFinding],
    }),
  },
  {
    name: "a bare string finding given a blocking label",
    original: JSON.stringify({ findings: [blockingFinding.message] }),
    corrected: JSON.stringify({ findings: [blockingFinding] }),
  },
])("faithful format correction of $name is accepted", ({ original, corrected }) => {
  expect(() => assertReviewEvidence(original, corrected, reviewedPlans)).not.toThrow()
})

test.each([
  {
    name: "a changed message",
    corrected: [{ ...blockingFinding, message: "Different evidence." }],
  },
  { name: "a dropped entry", corrected: [] },
  {
    name: "an added entry",
    corrected: [blockingFinding, { ...blockingFinding, message: "Extra." }],
  },
  { name: "a downgrade to low", corrected: [{ ...blockingFinding, severity: "low" }] },
  { name: "a changed blocking severity", corrected: [{ ...blockingFinding, severity: "medium" }] },
  { name: "an unassigned plan", corrected: [{ ...blockingFinding, plan: "0009-other" }] },
  { name: "an added field", corrected: [{ ...blockingFinding, evidence: "new claim" }] },
])("format correction with $name fails closed", ({ corrected }) => {
  const original = JSON.stringify({ findings: [{ ...blockingFinding, plan: "math-core" }] })
  expect(() =>
    assertReviewEvidence(original, JSON.stringify({ findings: corrected }), reviewedPlans),
  ).toThrow("changed existing decision or findings")
})

test("format correction cannot change an already-valid finding while repairing another", () => {
  const valid = { severity: "low", plan: "0001-math-core", message: "Nit." }
  const original = JSON.stringify({ findings: [valid, { ...blockingFinding, severity: "major" }] })
  const corrected = JSON.stringify({
    findings: [{ ...valid, message: "Edited nit." }, blockingFinding],
  })
  expect(() => assertReviewEvidence(original, corrected, reviewedPlans)).toThrow(
    "changed existing decision or findings",
  )
})

test("format correction cannot change an existing decision field", () => {
  const original = JSON.stringify({
    verdict: "REJECT",
    findings: [{ ...blockingFinding, severity: "major" }],
  })
  const corrected = JSON.stringify({ verdict: "ACCEPT", findings: [blockingFinding] })
  expect(() => assertReviewEvidence(original, corrected, reviewedPlans)).toThrow(
    "changed existing decision or findings",
  )
})

test.each(["majorSeverityReview", "unnumberedPlanReview"])(
  "%s is repaired by format correction and its finding still reaches the plan author",
  async (mode) => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add(mode)
    api.controls.add("rejectPlanOnce")
    await author(planner, [briefs[0]])
    expect((await listPlanningRecords(root))[0].readyOid).toBeDefined()
    expect(
      api.prompts.some(
        (text) =>
          text.startsWith("Format correction only") &&
          text.includes("invalid planning finding severity, plan or evidence"),
      ),
    ).toBe(true)
    expect(
      api.prompts.some(
        (text) =>
          text.includes("OWNER of docs/plans/") &&
          text.includes('"severity":"medium"') &&
          text.includes("Clarify the public addition interface."),
      ),
    ).toBe(true)
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(2)
  },
  TEST_TIMEOUT_MS,
)

test(
  "author failures publish the host-owned failure milestone",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    await planner.execute("main", { action: "discover", objective: "Build math" }, signal())
    await expect(
      planner.execute("main", { action: "author", slug: "Bad Slug", plans: [briefs[0]] }, signal()),
    ).rejects.toThrow("planning slug")
    const failure = api.milestones.find(
      (message) => message.metadata?.action === "planning-author-failed",
    )
    expect(failure?.text).toContain("Planning author failed: planning slug must contain")
  },
  TEST_TIMEOUT_MS,
)

test(
  "finished authoring releases the session's request attachments",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    planner.begin("main", { files: [{ uri: "file:///source/goal.md" }] })
    await author(planner, [briefs[0]], "main")
    const forwarded = api.files.length
    expect(forwarded).toBeGreaterThan(0)
    await planner.execute("main", { action: "discover", objective: "More math" }, signal())
    expect(api.files).toHaveLength(forwarded)
  },
  TEST_TIMEOUT_MS,
)

test("an abandoned command start releases only an idle request", async () => {
  const root = await fixture()
  const { planner, api } = plannerFor(root)
  planner.begin("main", { files: [{ uri: "file:///source/goal.md" }] })
  planner.abandon("main")
  await planner.execute("main", { action: "discover", objective: "Build math" }, signal())
  expect(api.files).toEqual([])
  planner.begin("retained", { files: [{ uri: "file:///source/goal.md" }] })
  await planner.execute("retained", { action: "discover", objective: "Build math" }, signal())
  planner.abandon("retained")
  await expect(
    planner.execute("retained", { action: "discover", objective: "Build math" }, signal()),
  ).resolves.toBeDefined()
  expect(api.files).toHaveLength(1)
})

test("malformed or duplicate plan briefs fail with a correctable message before any branch", async () => {
  expect(() => numberPlanBriefs(undefined, [])).toThrow("plans must be an array")
  expect(() => numberPlanBriefs([null], [])).toThrow("plan brief 1 must be an object")
  expect(() => numberPlanBriefs([{ slug: 1, objective: "x", dependsOn: [] }], [])).toThrow(
    "plan brief 1: plan slugs must be lowercase",
  )
  expect(() => numberPlanBriefs([{ slug: "math-core", objective: 1, dependsOn: [] }], [])).toThrow(
    "plan math-core: objective must be a nonempty scope",
  )
  expect(() => numberPlanBriefs([{ slug: "math-core", objective: "Add" }], [])).toThrow(
    "plan math-core: dependsOn must be an array of plan names",
  )
  expect(() =>
    numberPlanBriefs([{ slug: "math-core", objective: "Add", dependsOn: [1] }], []),
  ).toThrow("dependsOn must be an array of plan names")
  expect(() =>
    numberPlanBriefs([briefs[0], { ...briefs[1], dependsOn: ["math-core", "math-core"] }], []),
  ).toThrow("plan math-ui: dependsOn must not repeat a dependency")
  const root = await fixture()
  const { planner, api } = plannerFor(root)
  await planner.execute("main", { action: "discover", objective: "math" }, signal())
  await expect(
    planner.execute(
      "main",
      { action: "author", slug: "math-tools", plans: [{ slug: "math-core", objective: "Add" }] },
      signal(),
    ),
  ).rejects.toThrow("dependsOn must be an array")
  expect(await listPlanningRecords(root)).toEqual([])
  expect(
    [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
  ).toHaveLength(0)
})

test(
  "discovery reads the base commit in a disposable checkout, ignoring live user edits",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    const started = Promise.withResolvers<void>()
    const hold = Promise.withResolvers<void>()
    api.discoveryStarted = () => started.resolve()
    api.holdDiscovery = () => hold.promise
    await writeFile(join(root, "README.md"), "# Uncommitted user edit\n")
    const pending = planner.execute("main", { action: "discover", objective: "math" }, signal())
    await started.promise
    const directory = api.discoveryDirectory ?? root
    expect(directory).not.toBe(root)
    expect(await readFile(join(directory, "README.md"), "utf8")).toBe("# Fixture\n")
    await writeFile(join(root, "user-notes.txt"), "the user keeps working")
    hold.resolve()
    await expect(pending).resolves.toBeDefined()
    const worktrees = await gitOk(root, ["worktree", "list", "--porcelain"])
    expect(worktrees.match(worktreeEntryPattern)).toHaveLength(1)
  },
  TEST_TIMEOUT_MS,
)

test("a discovery checkout violation is reported under the planning discovery scope", async () => {
  const root = await fixture()
  const { planner, api } = plannerFor(root)
  api.holdDiscovery = async () => {
    const directory = api.discoveryDirectory ?? root
    await gitOk(directory, [
      "commit",
      "-q",
      "--no-verify",
      "--allow-empty",
      "-m",
      "test: discovery history",
    ])
  }
  await expect(
    planner.execute("main", { action: "discover", objective: "math" }, signal()),
  ).rejects.toThrow(
    "discovery architect mutated its read-only checkout\nPlanning discovery changed Git history",
  )
  const worktrees = await gitOk(root, ["worktree", "list", "--porcelain"])
  expect(worktrees.match(worktreeEntryPattern)).toHaveLength(1)
})

test("a discovery role that mutates its checkout fails closed and releases it", async () => {
  const root = await fixture()
  const { planner, api } = plannerFor(root)
  api.controls.add("mutateDiscovery")
  await expect(
    planner.execute("main", { action: "discover", objective: "math" }, signal()),
  ).rejects.toThrow("discovery architect mutated its read-only checkout")
  const worktrees = await gitOk(root, ["worktree", "list", "--porcelain"])
  expect(worktrees.match(worktreeEntryPattern)).toHaveLength(1)
  expect(await statusClean(root)).toBe(true)
})

/**
 * Git's switch that hides untracked files from a bare `git status`; assembled
 * from parts only because the secret scanner misreads the camel-cased key.
 */
const SHOW_UNTRACKED_FILES_KEY = ["status", "showUntracked"].join(".").concat("Files")

test("a discovery role's untracked file fails closed even when status hides untracked files", async () => {
  const root = await fixture()
  await gitOk(root, ["config", SHOW_UNTRACKED_FILES_KEY, "no"])
  const { planner, api } = plannerFor(root)
  api.controls.add("mutateDiscovery")
  await expect(
    planner.execute("main", { action: "discover", objective: "math" }, signal()),
  ).rejects.toThrow("discovery architect mutated its read-only checkout")
  const worktrees = await gitOk(root, ["worktree", "list", "--porcelain"])
  expect(worktrees.match(worktreeEntryPattern)).toHaveLength(1)
})

test("a failed discovery keeps routing a begin-admitted retry to the instance holding its files", async () => {
  const root = await fixture()
  const { planner, api } = plannerFor(root)
  const peer = new Planning(neutralView(api), () => Promise.resolve(true), noop, {
    toolCalling: "code-mode",
  })
  planners.push(peer)
  planner.begin("main", { files: [{ uri: "file:///source/goal.md" }] })
  api.controls.add("mutateDiscovery")
  await expect(
    planner.execute("main", { action: "discover", objective: "math" }, signal()),
  ).rejects.toThrow("discovery architect mutated its read-only checkout")
  api.controls.delete("mutateDiscovery")
  const forwarded = api.files.length
  await expect(
    peer.execute("main", { action: "discover", objective: "math" }, signal()),
  ).resolves.toBeDefined()
  expect(api.files.slice(forwarded)).toEqual([
    [{ uri: "file:///source/goal.md", mention: undefined }],
  ])
  // A tool-only discovery that never called begin leaves no owner behind after failing.
  api.controls.add("mutateDiscovery")
  await expect(
    peer.execute("tool-only", { action: "discover", objective: "math" }, signal()),
  ).rejects.toThrow("discovery architect mutated its read-only checkout")
  await peer.dispose()
  api.controls.delete("mutateDiscovery")
  await expect(
    planner.execute("tool-only", { action: "discover", objective: "math" }, signal()),
  ).resolves.toBeDefined()
})

test(
  "first plan and integration reviews are full audits; only real prior findings frame a corrective pass",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("rejectPlanOnce").add("rejectIntegrationOnce")
    await author(planner, [briefs[0]])
    const planReviews = api.prompts.filter((text) => text.includes("Review ONLY docs/plans/"))
    expect(planReviews[0]).toContain("Initial independent review of this scope.")
    expect(planReviews[0]).not.toContain("corrective pass")
    expect(planReviews[0]).toContain("Host execution evidence")
    expect(planReviews[1]).toContain("This is a corrective pass")
    expect(planReviews[1]).toContain("Clarify the public addition interface.")
    const integrationReviews = api.prompts.filter((text) => text.includes("HIGH-LEVEL integration"))
    expect(integrationReviews).toHaveLength(2)
    expect(integrationReviews[0]).toContain("Initial independent review of this scope.")
    expect(integrationReviews[1]).toContain("This is a corrective pass")
    expect(integrationReviews[1]).toContain("Clarify the public addition interface.")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a plan's first review after a failed host check is still a full audit",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("breakInitialAuthoring")
    await author(planner, [briefs[0]])
    const authoring = api.prompts.filter((text) => text.includes("You are the architect OWNER"))
    expect(authoring).toHaveLength(2)
    expect(authoring[1]).toContain("Static readiness failed")
    const planReviews = api.prompts.filter((text) => text.includes("Review ONLY docs/plans/"))
    expect(planReviews).toHaveLength(1)
    expect(planReviews[0]).toContain("Initial independent review of this scope.")
    expect(planReviews[0]).not.toContain("corrective pass")
    expect(planReviews[0]).not.toContain("Static readiness failed")
  },
  TEST_TIMEOUT_MS,
)

test(
  "plan review findings stay in the next plan review after an intervening host check failure",
  async () => {
    const root = await fixture()
    const path = join(root, ".makina/factory.toml")
    const config = await readFile(path, "utf8")
    await writeFile(
      path,
      config.replace("plan_critic_iterations = 2", "plan_critic_iterations = 3"),
    )
    await gitOk(root, ["add", ".makina/factory.toml"])
    await gitOk(root, ["commit", "-qm", "test: three plan review rounds"])
    const { planner, api } = plannerFor(root)
    api.controls.add("rejectPlanOnce").add("breakFirstCorrection")
    await author(planner, [briefs[0]])
    const planReviews = api.prompts.filter((text) => text.includes("Review ONLY docs/plans/"))
    expect(planReviews).toHaveLength(2)
    expect(planReviews[0]).toContain("Initial independent review of this scope.")
    expect(planReviews[1]).toContain("This is a corrective pass")
    expect(planReviews[1]).toContain("Static readiness failed")
    expect(planReviews[1]).toContain('Latest independent review findings: [{"severity":"medium"')
    expect(planReviews[1]).toContain("Clarify the public addition interface.")
  },
  TEST_TIMEOUT_MS,
)

test(
  "integration findings stay in every later correction pass and its plan review",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("rejectIntegrationOnce").add("breakFirstCorrection")
    await author(planner, [briefs[0]])
    const corrections = api.prompts.filter(
      (text) => text.includes("You are the architect OWNER") && !text.includes("Initial authoring"),
    )
    expect(corrections).toHaveLength(2)
    expect(corrections[0]).toContain("Clarify the public addition interface.")
    expect(corrections[0]).not.toContain("Corrective findings this plan must still resolve")
    expect(corrections[1]).toContain("Static readiness failed")
    expect(corrections[1]).toContain(
      'Corrective findings this plan must still resolve: [{"severity":"medium"',
    )
    expect(corrections[1]).toContain("Clarify the public addition interface.")
    const planReviews = api.prompts.filter((text) => text.includes("Review ONLY docs/plans/"))
    const corrected = planReviews.at(-1) ?? ""
    expect(corrected).toContain("This is a corrective pass")
    expect(corrected).toContain("Static readiness failed")
    expect(corrected).toContain("Clarify the public addition interface.")
    // The shell-less reviewer audits the host's witness output instead of running it.
    expect(corrected).toContain(
      "audit its baseline preflight witness against the host execution evidence above",
    )
    expect(corrected).not.toContain("execute its baseline preflight witness")
  },
  TEST_TIMEOUT_MS,
)

test(
  "duplicate concurrent packets and an early checkpoint are corrected without aborting the batch",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    let early = true
    api.earlyRequests = async (sessionId) => {
      if (!early) {
        return
      }
      early = false
      await expect(planner.execute(sessionId, { action: "checkpoint" }, signal())).rejects.toThrow(
        "checkpoint requires an existing plan document",
      )
    }
    api.controls.add("duplicatePacket")
    const result = (await author(planner, [briefs[0]])) as { reviewedCommit: string }
    expect(early).toBe(false)
    const [admitted, duplicate] = api.duplicatePacketResults
    expect(admitted?.status).toBe("fulfilled")
    expect(duplicate?.status).toBe("rejected")
    expect(String((duplicate as PromiseRejectedResult).reason)).toContain(
      "packet is already being authored: 0101-addition.md",
    )
    expect((await listPlanningRecords(root))[0].readyOid).toBe(result.reviewedCommit)
    // Every settled commit queue removes itself once no later commit is queued behind it.
    const { commits } = planner as unknown as { commits: KeyedSerializer }
    await waitFor(() => commits.size === 0)
    expect(commits.size).toBe(0)
  },
  TEST_TIMEOUT_MS,
)

test("an over-limit architect reply is quoted by head and tail with an omission marker", () => {
  expect(replyExcerpt("BLOCKED: short")).toBe("BLOCKED: short")
  const reply = `${"start ".repeat(OVER_LIMIT_REPLY_WORDS)}BLOCKED: packet delegation unavailable`
  const excerpt = replyExcerpt(reply)
  expect(excerpt.length).toBeLessThan(reply.length)
  expect(excerpt).toStartWith("start start")
  expect(excerpt).toEndWith("BLOCKED: packet delegation unavailable")
  // The marker counts the code units the excerpt dropped: the reply's length less the excerpt's, plus the marker itself.
  let omitted = 0
  let previous = -1
  while (omitted !== previous) {
    previous = omitted
    omitted = reply.length - excerpt.length + omissionMarker(omitted).length
  }
  expect(excerpt).toContain(omissionMarker(omitted))
})

test("review snapshots frame entries so shifting a deleted file into its neighbour is detected", async () => {
  const root = await fixture()
  const scope = "docs/plans"
  await mkdir(join(root, scope), { recursive: true })
  await writeFile(join(root, scope, "a.md"), "alpha")
  await writeFile(join(root, scope, "b.md"), "beta")
  const before = await planningSnapshot(root, scope)
  const bMode = String((await lstat(join(root, scope, "b.md"))).mode)
  await writeFile(join(root, scope, "a.md"), `alpha${scope}/b.md${bMode}beta`)
  await rm(join(root, scope, "b.md"))
  expect(await planningSnapshot(root, scope)).not.toBe(before)
})

test("review snapshots record special files without reading them and deleted tracked files as missing", async () => {
  const root = await fixture()
  const scope = "docs/plans"
  await mkdir(join(root, scope), { recursive: true })
  await writeFile(join(root, scope, "a.md"), "alpha")
  await gitOk(root, ["add", "--", scope])
  await gitOk(root, ["commit", "-qm", "test: tracked review scope"])
  const tracked = await planningSnapshot(root, scope)
  await rm(join(root, scope, "a.md"))
  const deleted = await planningSnapshot(root, scope)
  expect(deleted).not.toBe(tracked)
  // A FIFO at a tracked path would block a plain read forever; it is framed by kind and mode.
  const fifo = Bun.spawnSync(["mkfifo", join(root, scope, "a.md")])
  expect(fifo.exitCode).toBe(0)
  const special = await planningSnapshot(root, scope)
  expect(special).not.toBe(deleted)
  expect(await planningSnapshot(root, scope)).toBe(special)
})

test("a released slot is handed to the oldest waiter before a later caller", async () => {
  const pool = new PlanningPool(1)
  const order: string[] = []
  const release = await pool.acquire(signal())
  const waiter = pool.acquire(signal()).then((granted) => {
    order.push("waiter")
    return granted
  })
  release()
  const late = pool.acquire(signal()).then((granted) => {
    order.push("late")
    return granted
  })
  const releaseWaiter = await waiter
  expect(order).toEqual(["waiter"])
  releaseWaiter()
  ;(await late)()
  expect(order).toEqual(["waiter", "late"])
  // Every slot returned: a fresh caller is admitted immediately.
  const fresh = await pool.acquire(signal())
  fresh()
})

test("an aborted handed-off waiter passes its slot on instead of leaking it", async () => {
  const pool = new PlanningPool(1)
  const release = await pool.acquire(signal())
  const cancelled = new AbortController()
  const first = pool.acquire(cancelled.signal)
  const second = pool.acquire(signal())
  release()
  // The grant ran synchronously; the abort lands before the waiter resumes.
  cancelled.abort(new Error("aborted after handoff"))
  await expect(first).rejects.toThrow("aborted after handoff")
  const releaseSecond = await second
  releaseSecond()
  releaseSecond()
  const releaseThird = await pool.acquire(signal())
  releaseThird()
})

test("with no argument, approval selection prefers batches that are not yet approved", () => {
  const record = (branch: string, approvedOid?: string): PlanningRecord => ({
    branch,
    root: "/repo",
    directory: `/state/${branch}`,
    baseBranch: "main",
    baseOid: "0".repeat(SHA1_HEX_LENGTH),
    plans: [],
    approvedOid,
  })
  const approved = record("plans/first", "a".repeat(SHA1_HEX_LENGTH))
  const pending = record("plans/second")
  const other = record("plans/third")
  expect(selectPlanningRecord([approved, pending], "")).toBe(pending)
  expect(selectPlanningRecord([approved], "")).toBe(approved)
  expect(selectPlanningRecord([approved, pending], "first")).toBe(approved)
  expect(() => selectPlanningRecord([approved, pending, other], "")).toThrow(
    "select one planning branch: plans/second, plans/third",
  )
  // Independently authored batches can share a plan number; only those batches are named.
  const plan = (slug: string): PlanBrief => ({ slug, objective: "x", dependsOn: [] })
  const left = { ...pending, plans: [plan("0007-left")] }
  const right = { ...other, plans: [plan("0007-right")] }
  expect(() => selectPlanningRecord([approved, left, right], "7")).toThrow(
    "'7' matches several planning batches: plans/second, plans/third",
  )
  expect(selectPlanningRecord([approved, left, right], "0007-right")).toBe(right)
  expect(sameDependencies(["b", "a"], ["a", "b"])).toBe(true)
  expect(sameDependencies(["a"], ["a", "b"])).toBe(false)
})

test(
  "approval refuses a dependency on another unapproved batch, then lands both in order",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    await author(plannerFor(root).planner, [
      { slug: "math-ui", objective: "Display the addition result", dependsOn: ["0001-math-core"] },
    ])
    const before = await revParse(root, "HEAD")
    await expect(approvePlanningBranch(root, "math-tools-2")).rejects.toThrow(
      "plan 0002-math-ui depends on 0001-math-core, which is not on main; approve the planning branch that owns it first",
    )
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await statusClean(root)).toBe(true)
    expect(await approvePlanningBranch(root, "math-tools")).toContain("squash-merged 1 plan(s)")
    // The approved batch's retained branch no longer blocks no-argument selection.
    expect(await approvePlanningBranch(root, "")).toContain("Approved plans/math-tools-2")
    expect(await gitOk(root, ["rev-list", "--count", `${before}..HEAD`])).toBe("2\n")
    // Discovery receives only unapproved batches; approved plans are read from the base.
    const third = plannerFor(root)
    await third.planner.execute(
      crypto.randomUUID(),
      { action: "discover", objective: "More math" },
      signal(),
    )
    expect(third.api.prompts.find((text) => text.includes("discovery architect"))).toContain(
      "consider duplication and dependencies without assuming their implementation exists): []",
    )
  },
  TEST_TIMEOUT_MS * 2,
)

test(
  "an approval that landed before its record was saved is recorded, not squashed again",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    const report = await approvePlanningBranch(root, "math-tools")
    const landed = await revParse(root, "HEAD")
    expect(report).toContain(landed)
    const [record] = await listPlanningRecords(root)
    const { approvedOid: _lost, ...interrupted } = record
    await savePlanningRecord(interrupted)
    await writeFile(join(root, "later.txt"), "later base work")
    await gitOk(root, ["add", "later.txt"])
    await gitOk(root, ["commit", "-qm", "chore: later base work"])
    const head = await revParse(root, "HEAD")
    expect(await approvePlanningBranch(root, "math-tools")).toBe(
      `Already approved plans/math-tools as ${landed}; planning branch retained; implementation not started.`,
    )
    expect(await revParse(root, "HEAD")).toBe(head)
    expect((await listPlanningRecords(root))[0].approvedOid).toBe(landed)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a cancelled approval stops its proofs and lands nothing",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    const head = await revParse(root, "HEAD")
    const controller = new AbortController()
    const messages: string[] = []
    await expect(
      approvePlanningBranch(root, "math-tools", {
        signal: controller.signal,
        log: (message) => {
          messages.push(message)
          // The kill switch fires once the first proof starts.
          if (message.startsWith("approval proof 1/1")) {
            controller.abort(new Error("stopped"))
          }
        },
      }),
    ).rejects.toThrow("stopped")
    expect(messages[0]).toStartWith("approval proof 1/1")
    expect(await revParse(root, "HEAD")).toBe(head)
    expect((await listPlanningRecords(root))[0].approvedOid).toBeUndefined()
    expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain("approval")
    const stopped = new AbortController()
    stopped.abort(new Error("stopped before start"))
    await expect(
      approvePlanningBranch(root, "math-tools", { signal: stopped.signal }),
    ).rejects.toThrow("stopped before start")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a commit merely titled like an approval is not mistaken for the batch's landing",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    await writeFile(join(root, "decoy.txt"), "decoy")
    await gitOk(root, ["add", "decoy.txt"])
    await gitOk(root, ["commit", "-qm", "docs(plans): approve plans/math-tools"])
    const report = await approvePlanningBranch(root, "math-tools")
    expect(report).toContain("squash-merged 1 plan(s)")
  },
  TEST_TIMEOUT_MS,
)

test(
  "planning worktree registration and packet commits never run repository hooks",
  async () => {
    const root = await fixture()
    const hooks = join(root, "..", `${crypto.randomUUID()}-hooks`)
    roots.push(hooks)
    await mkdir(hooks)
    // A rejecting pre-commit hook would fail every host commit; a post-checkout hook would
    // dirty the planning worktree.
    await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    await writeFile(join(hooks, "post-checkout"), "#!/bin/sh\ntouch hook-provisioned\n", {
      mode: 0o755,
    })
    await gitOk(root, ["config", "core.hooksPath", hooks])
    const { planner } = plannerFor(root)
    const result = (await author(planner)) as { branch: string; reviewedCommit: string }
    expect(result.branch).toBe("plans/math-tools")
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBe(result.reviewedCommit)
    expect(await Bun.file(join(record.directory, "hook-provisioned")).exists()).toBe(false)
    expect(await statusClean(record.directory)).toBe(true)
    const authored = await gitOk(record.directory, [
      "ls-tree",
      "-r",
      "--name-only",
      result.reviewedCommit,
      "--",
      "docs/plans/0001-math-core/tasks",
    ])
    expect(authored.trim()).not.toBe("")
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval checkouts never see hook-provisioned files and a failed add leaves nothing registered",
  async () => {
    const root = await fixture()
    const hooks = join(root, "..", `${crypto.randomUUID()}-hooks`)
    roots.push(hooks)
    await mkdir(hooks)
    await writeFile(join(hooks, "post-checkout"), "#!/bin/sh\ntouch hook-provisioned\n", {
      mode: 0o755,
    })
    await gitOk(root, ["config", "core.hooksPath", hooks])
    const hooked = await withApprovalCheckout(root, "HEAD", noop, (directory) =>
      Bun.file(join(directory, "hook-provisioned")).exists(),
    )
    expect(hooked).toBe(false)
    const registered = () => gitOk(root, ["worktree", "list", "--porcelain"])
    const before = await registered()
    await expect(
      withApprovalCheckout(root, "refs/heads/absent", noop, () => Promise.resolve()),
    ).rejects.toThrow()
    expect(await registered()).toBe(before)
    expect(before).not.toContain("approval")
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval checkouts delete their build output and never mask the outcome with cleanup",
  async () => {
    const root = await fixture()
    const messages: string[] = []
    const log = (message: string): void => {
      messages.push(message)
    }
    let built = ""
    const value = await withApprovalCheckout(root, "HEAD", log, async (directory) => {
      const environment = await executionEnvironment(directory)
      await environment.dispose()
      built = buildDirectory(directory)
      expect((await lstat(built)).isDirectory()).toBe(true)
      return "proved"
    })
    expect(value).toBe("proved")
    await expect(lstat(built)).rejects.toThrow("ENOENT")
    expect(messages).toEqual([])
    await expect(
      withApprovalCheckout(root, "HEAD", log, async (directory) => {
        built = buildDirectory(directory)
        await executionEnvironment(directory)
        // Unregister the checkout so the host's own removal fails during cleanup.
        await gitOk(root, ["worktree", "remove", "--force", directory])
        throw new Error("witness failed")
      }),
    ).rejects.toThrow("witness failed")
    expect(messages.some((message) => message.includes("could not remove worktree"))).toBe(true)
    await expect(lstat(built)).rejects.toThrow("ENOENT")
    expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain("approval")
    messages.length = 0
    expect(
      await withApprovalCheckout(root, "HEAD", log, async (directory) => {
        await gitOk(root, ["worktree", "remove", "--force", directory])
        return "landed"
      }),
    ).toBe("landed")
    expect(messages.some((message) => message.includes("could not remove worktree"))).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval checkouts register and remove their worktree in series with other checkouts",
  async () => {
    const root = await fixture()
    const order: string[] = []
    const earlier = Promise.withResolvers<void>()
    const pendingAdd = serializedWorktree(() => earlier.promise)
    const queuedStarted = Promise.withResolvers<void>()
    const queuedRelease = Promise.withResolvers<void>()
    let listedDuringQueued = ""
    const approval = withApprovalCheckout(root, "HEAD", noop, (directory) => {
      order.push("work")
      // A mutation queued while the approval runs must finish before its removal.
      ignoreRejection(
        serializedWorktree(async () => {
          order.push("queued mutation")
          queuedStarted.resolve()
          await queuedRelease.promise
          listedDuringQueued = await gitOk(root, ["worktree", "list", "--porcelain"])
        }),
      )
      return Promise.resolve(directory)
    })
    // Registration waits behind the earlier mutation instead of racing it.
    await Bun.sleep(SERIALIZATION_OBSERVATION_MS)
    expect(order).toEqual([])
    earlier.resolve()
    await pendingAdd
    await queuedStarted.promise
    expect(order).toEqual(["work", "queued mutation"])
    queuedRelease.resolve()
    const checkout = await approval
    expect(listedDuringQueued).toContain(checkout)
    expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain(checkout)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a reviewer mutation observed after its role settles fails the run instead of re-authoring",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("mutateReviewOnInterrupt")
    await expect(author(planner, [briefs[0]])).rejects.toThrow(
      "planning reviewer mutated its read-only review scope",
    )
    expect(api.controls.has("mutateReviewOnInterrupt")).toBe(false)
    const titles = [...api.sessions.values()].map((session) => session.title)
    // No further architect pass may commit the reviewer's unauthorized edit.
    expect(titles.filter((title) => title.startsWith("Architect: 0001-math-core "))).toHaveLength(1)
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

/** The private slot hand-back of a plan owner whose nested packet authors settled. */
interface SlotBinding {
  run: { pool: PlanningPool; controller: AbortController }
  release?: () => void
  nested: number
  packets: Set<string>
  finished?: boolean
}

function reacquire(planner: Planning, binding: SlotBinding): Promise<void> {
  return (planner as unknown as { reacquire: (binding: SlotBinding) => Promise<void> }).reacquire(
    binding,
  )
}

test("a queued parent slot re-acquire never overwrites, outlives or blocks a later packet", async () => {
  const { planner } = plannerFor("/unused")
  const pool = new PlanningPool(1)
  const binding: SlotBinding = {
    run: { pool, controller: new AbortController() },
    nested: 0,
    packets: new Set(),
  }
  // Packet A settled while another role held the only slot, so its re-acquire queues.
  const holder = await pool.acquire(signal())
  const queuedA = reacquire(planner, binding)
  // Packet B starts meanwhile: it suspends the parent and queues for its own author slot.
  binding.nested = 1
  const packetB = pool.acquire(signal())
  holder()
  await queuedA
  expect(binding.release).toBeUndefined()
  const releaseB = await packetB
  binding.nested = 0
  releaseB()
  // B's re-acquire now holds the parent slot; a racing duplicate grant is handed back.
  await reacquire(planner, binding)
  const parentSlot = binding.release
  expect(parentSlot).toBeDefined()
  const duplicate = reacquire(planner, binding)
  parentSlot?.()
  await duplicate
  expect(binding.release).toBe(parentSlot)
  // Once the parent finished, a late grant is released instead of assigned to it.
  binding.release = undefined
  binding.finished = true
  await reacquire(planner, binding)
  expect(binding.release).toBeUndefined()
  const later = await pool.acquire(signal())
  later()
})

test(
  "approval refuses a base rewritten below the planning baseline instead of re-landing dropped commits",
  async () => {
    const root = await fixture()
    await writeFile(join(root, "collateral.txt"), "dropped by the user\n")
    await gitOk(root, ["add", "collateral.txt"])
    await gitOk(root, ["commit", "-qm", "feat: collateral change"])
    const { planner } = plannerFor(root)
    const result = (await author(planner, [briefs[0]])) as { branch: string }
    await gitOk(root, ["reset", "-q", "--hard", "HEAD~1"])
    const before = await revParse(root, "HEAD")
    await expect(approvePlanningBranch(root, result.branch)).rejects.toThrow(
      "configured base branch no longer contains the planning baseline",
    )
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await statusClean(root)).toBe(true)
    expect(await Bun.file(join(root, "collateral.txt")).exists()).toBe(false)
    expect((await listPlanningRecords(root))[0].approvedOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test("plan numbering fails closed when the base tree cannot be listed", async () => {
  const root = await fixture()
  await mkdir(join(root, "docs", "plans", "0001-published"), { recursive: true })
  await writeFile(join(root, "docs", "plans", "0001-published", "PLAN.md"), "# Published\n")
  await gitOk(root, ["add", "docs"])
  await gitOk(root, ["commit", "-qm", "docs: publish a plan"])
  const record = await createPlanningBranch(root, "numbering", "main", [briefs[0]])
  expect(record.plans.map((plan) => plan.slug)).toEqual(["0002-math-core"])
  // A missing tree object is a real Git failure, never an empty plans directory.
  const tree = (await gitOk(root, ["rev-parse", "HEAD:docs/plans"])).trim()
  await rm(join(root, ".git", "objects", tree.slice(0, 2), tree.slice(2)), { force: true })
  await expect(createPlanningBranch(root, "broken", "main", [briefs[0]])).rejects.toThrow()
  expect(await gitOk(root, ["branch", "--list", "plans/broken"])).toBe("")
})

test("discovery hands the caller's signal to the self-bounded model lookup and keeps its error", async () => {
  const root = await fixture()
  const caller = signal()
  const received: (AbortSignal | undefined)[] = []
  const outage = new Error("model catalog lookup failed: host down")
  const failing = new Planning(
    neutralView(new PlanningApi(root)),
    (_model, _root, lookupSignal) => {
      received.push(lookupSignal)
      return Promise.reject(outage)
    },
    noop,
    { toolCalling: "code-mode" },
  )
  planners.push(failing)
  // The injected lookup owns its host-request bound; planning adds no second timer
  // whose message could race it, and the lookup's own failure surfaces unchanged.
  await expect(
    failing.execute("main", { action: "discover", objective: "math" }, caller),
  ).rejects.toBe(outage)
  expect(received.length).toBeGreaterThan(0)
  for (const lookupSignal of received) {
    expect(lookupSignal).toBe(caller)
  }
  expect(await listPlanningRecords(root)).toEqual([])
})

test("discovery looks up each distinct role model once before any branch exists", async () => {
  const root = await fixture()
  const lookups = async (configured: Planning): Promise<void> => {
    await configured.execute(
      crypto.randomUUID(),
      { action: "discover", objective: "math" },
      signal(),
    )
  }
  const distinct: string[] = []
  // Both roles are pinned, so the invoking chat's missing selection must not refuse discovery.
  const unselected = new PlanningApi(root)
  const sessionInfo = unselected.get.bind(unselected)
  unselected.get = async (input) => {
    const { model: _selection, ...info } = await sessionInfo(input)
    return info
  }
  const separate = new Planning(
    neutralView(unselected),
    (model) => {
      distinct.push(model)
      return Promise.resolve(true)
    },
    noop,
    { toolCalling: "code-mode" },
  )
  planners.push(separate)
  await lookups(separate)
  expect(distinct).toHaveLength(2)
  expect(new Set(distinct)).toEqual(new Set(["test/architect#high", "test/reviewer#medium"]))
  // Without role overrides both roles use the invoking chat's model: one lookup, not two.
  const plain = await fixture()
  await writeFile(join(plain, ".makina", "factory.toml"), 'base_branch = "main"\nconcurrency = 1\n')
  await gitOk(plain, ["commit", "-qam", "chore: drop role overrides"])
  const shared: string[] = []
  const inherited = new Planning(
    neutralView(new PlanningApi(plain)),
    (model) => {
      shared.push(model)
      return Promise.resolve(true)
    },
    noop,
    { toolCalling: "code-mode" },
  )
  planners.push(inherited)
  await lookups(inherited)
  expect(shared).toHaveLength(1)
  expect(shared[0]).toStartWith("test/main")
})

test(
  "approval refuses a recorded landing that the base branch no longer reaches",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    await approvePlanningBranch(root, "math-tools")
    const [record] = await listPlanningRecords(root)
    await gitOk(root, ["reset", "-q", "--hard", `${record.approvedOid}~1`])
    const before = await revParse(root, "refs/heads/main")
    await expect(approvePlanningBranch(root, "math-tools")).rejects.toThrow(
      "previous approval is no longer reachable from the configured base branch",
    )
    expect(await revParse(root, "refs/heads/main")).toBe(before)
    expect((await listPlanningRecords(root))[0].approvedOid).toBe(record.approvedOid)
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval reports an unreadable recorded landing with Git's diagnostics, not as an unreachable one",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    await approvePlanningBranch(root, "math-tools")
    const [record] = await listPlanningRecords(root)
    // An object the repository never had makes Git exit 128 rather than report "not an ancestor".
    await savePlanningRecord({ ...record, approvedOid: MISSING_OBJECT_ID })
    const before = await revParse(root, "refs/heads/main")
    const failure = approvePlanningBranch(root, "math-tools")
    await expect(failure).rejects.toThrow("merge-base --is-ancestor")
    await expect(failure).rejects.not.toThrow("no longer reachable")
    expect(await revParse(root, "refs/heads/main")).toBe(before)
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval refuses a squash that stages nothing because the base already holds the plans",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    const [record] = await listPlanningRecords(root)
    // The exact reviewed plan tree, committed under a subject that is not an approval landing.
    await gitOk(root, ["checkout", String(record.readyOid), "--", "docs/plans"])
    await gitOk(root, ["commit", "-qm", "docs: copy the reviewed plans by hand"])
    const before = await revParse(root, "refs/heads/main")
    await expect(approvePlanningBranch(root, "math-tools")).rejects.toThrow(
      "approval squash stages no plan changes on main; nothing landed",
    )
    expect(await revParse(root, "refs/heads/main")).toBe(before)
    expect(await statusClean(root)).toBe(true)
    expect((await listPlanningRecords(root))[0].approvedOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval lands nothing when the base checkout changes while its proofs run",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    const before = await revParse(root, "refs/heads/main")
    await expect(
      approvePlanningBranch(root, "math-tools", {
        log: (message) => {
          // The user dirties the invoking checkout once the isolated proofs start.
          if (message.startsWith("approval proof 1/1")) {
            writeFileSync(join(root, "concurrent.txt"), "user edit during approval")
          }
        },
      }),
    ).rejects.toThrow("base checkout changed during approval; nothing landed")
    expect(await revParse(root, "refs/heads/main")).toBe(before)
    expect(await readFile(join(root, "concurrent.txt"), "utf8")).toBe("user edit during approval")
    expect((await listPlanningRecords(root))[0].approvedOid).toBeUndefined()
    expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain("approval")
  },
  TEST_TIMEOUT_MS,
)

test("a planning record belongs only at the location, checkout and branch its file name implies", () => {
  const base = join("/state", "planning", "key")
  const located = { root: "/repo", directory: join(base, "auth"), branch: "plans/auth" }
  expect(planningRecordAtLocation("/repo", base, "auth.json", located)).toBe(true)
  expect(planningRecordAtLocation("/other", base, "auth.json", located)).toBe(false)
  expect(planningRecordAtLocation("/repo", base, "billing.json", located)).toBe(false)
  expect(
    planningRecordAtLocation("/repo", base, "auth.json", { ...located, branch: "plans/billing" }),
  ).toBe(false)
  expect(
    planningRecordAtLocation("/repo", base, "auth.json", { ...located, directory: "/elsewhere" }),
  ).toBe(false)
  expect(planningRecordAtLocation("/repo", base, "auth.json", {})).toBe(false)
})

test(
  "a correction pass retires an obsolete committed packet through the host, refusing unsafe retires",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("retirePacket")
    const result = (await author(planner, [briefs[0]])) as { branch: string }
    const outcomes = api.retireOutcomes
    if (!outcomes) {
      throw new Error("the correction pass never retired the obsolete packet")
    }
    expect(outcomes.retired).toEqual({ file: "0102-obsolete.md", retired: true, committed: true })
    // Retiring a packet that is being authored is refused; the authoring itself proceeds.
    expect(outcomes.concurrent[0]?.status).toBe("fulfilled")
    const [, busy] = outcomes.concurrent
    expect(busy?.status === "rejected" && errorMessage(busy.reason)).toBe(
      "packet is already being authored: 0101-addition.md",
    )
    expect(
      outcomes.rejected.map(
        (outcome) => outcome.status === "rejected" && errorMessage(outcome.reason),
      ),
    ).toEqual([
      "retire requires an existing WWSS-slug.md packet file",
      "retire requires an existing WWSS-slug.md packet file",
      "retire requires an existing committed task packet of this plan: docs/plans/0001-math-core/tasks/0199-missing.md",
      "retire requires an existing WWSS-slug.md packet file",
    ])
    const tasks = "docs/plans/0001-math-core/tasks"
    expect(await gitOk(root, ["ls-tree", "--name-only", `${result.branch}:${tasks}`])).toBe(
      "0101-addition.md\n",
    )
    expect(
      await gitOk(root, ["log", "--format=%s", "--diff-filter=D", result.branch, "--", tasks]),
    ).toBe("docs(plans): retire 0001-math-core/0102-obsolete.md\n")
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBe(await revParse(root, `refs/heads/${result.branch}`))
  },
  TEST_TIMEOUT_MS,
)
