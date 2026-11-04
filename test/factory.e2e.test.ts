/**
 * Mock-model end-to-end tests for the factory FSM. The SessionApi seam is
 * faked with scripted conversations: every role packet lands in an isolated
 * child on its override or the main chat's explicitly selected model. Replies are
 * dispatched by packet content. Every host-side behavior — git repo,
 * worktrees, gates, frontmatter, merges, landing, roll-up, purge — runs for
 * real. No model calls, no OpenCode server, no runtimes beyond bun itself:
 * the proof commands are `bun run checks/verify-*.ts` scripts shipped in the
 * fixture repo.
 */
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { AsyncLocalStorage } from "node:async_hooks"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  integrationWorktreePath,
  loadCheckpoint,
  planBranchName,
  saveCheckpoint,
  slugDir,
  stopRequestPath,
} from "../src/checkpoint.ts"
import { acquireLock, LockHeldError } from "../src/checkpointLock.ts"
import { requestStop } from "../src/checkpointStop.ts"
import { IMPLEMENT_COMMAND_NAME, STOP_PLAN_COMMAND_TEXT } from "../src/commandText.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { runTokens } from "../src/dashboardRun.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { buildDirectory, fixtureScratchRoot } from "../src/execution.ts"
import {
  EXECUTION_CHECKS_KEY,
  INVOKING_SESSION_ID_KEY,
  PARENT_ID_KEY,
  PROVIDER_ID_KEY,
  REVIEW_ID_KEY,
  SESSION_ID_FIELD,
} from "../src/externalKeys.ts"
import { LOCK_RELEASE_FAILED_PREFIX, runFactory } from "../src/factory.ts"
import { migrateLocalSettings } from "../src/factoryLocalSettings.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import type { ReadinessModelLookup } from "../src/feasibilityModels.ts"
import { pathPresent } from "../src/fsPath.ts"
import { runGates } from "../src/gates.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { MAX_INTEGRATION_PACKET_BYTES } from "../src/integrationPacket.ts"
import { noop } from "../src/noop.ts"
import { OPENCODE_MODEL_GRAMMAR, parseModelRef } from "../src/opencode/modelGrammar.ts"
import { loadPlan } from "../src/plan.ts"
import { acceptanceChecks, architectTaskChecks, taskChecks } from "../src/planChecks.ts"
import { INTEGRATION_CHECKOUT_NAME, withFrontmatter } from "../src/planFrontmatter.ts"
import { PLAN_ROLLUP_RECORD } from "../src/planPaths.ts"
import { GATE_CORRECTION_LEAD } from "../src/prompts.ts"
import { recoverFactoryRun } from "../src/recover.ts"
import { CHECKOUT_ONLY_RULE } from "../src/roleCheckoutOnly.ts"
import { SessionInterruptedError } from "../src/sessionInterruptedError.ts"
import type { SessionApi } from "../src/sessions.ts"
import { SessionTransportError } from "../src/sessionTransportError.ts"
import { executeTaskAction } from "../src/taskOrchestrator.ts"
import { MAX_TAKEOVER_CORRECTIONS } from "../src/taskRun.ts"
import { emptyTokens, type TokenTotals, totalTokens } from "../src/tokenUsage.ts"
import type { Checkpoint, FactoryConfig, Plan } from "../src/types.ts"
import { roleVerification } from "../src/verification.ts"
import { completeReport, failedReport, planBlockerReport } from "./developerReport.ts"
import { initTestRepository, removeFixtures, sh } from "./execution.ts"
import { neutralView } from "./neutralSession.ts"
import { required } from "./required.ts"
import { runTaskModel } from "./taskModel.ts"
import { pollUntil } from "./timing.ts"

const mergeModule = await import("../src/gitMerge.ts")
const repoModule = await import("../src/gitRepository.ts")
const statusModule = await import("../src/gitStatus.ts")

/**
 * Every scenario runs real Git worktrees, merges and gates, which take several
 * seconds and far longer under a loaded host; bun's 5 s default fails them on
 * wall-clock time, not on behavior. Each test stays bounded by this cap.
 */
const E2E_TEST_TIMEOUT_MS = 60_000
setDefaultTimeout(E2E_TEST_TIMEOUT_MS)

/** The checkpoint module itself, so a test can wrap the run lock it hands out. */
const checkpointModule = await import("../src/checkpoint.ts")
const checkpointLockModule = await import("../src/checkpointLock.ts")

const TASK_HEADING_PATTERN = /# Task (010\d-\S+)/u
const CHECKOUT_PATTERN = /checkout: (\S+)/u
const TASK_WORKTREE_PATTERN = /task worktree: (\S+)/u
const CHECKOUT_PUNCTUATION = /\.$/u
const REVIEW_CHECKOUT = /review checkout pinned to the reviewed plan branch: (\S+)/u
const ORCHESTRATOR_WORKTREE = /^Task worktree: (.+)$/mu
/** Any chat milestone that announces how many approved gates are about to run. */
const GATE_COUNT_ANNOUNCEMENT = /running \d+ approved/u

const FACTORY_TEST_TIMEOUT_MS = 180_000
/** Deadline a plan-wide gate outlasts on the task base in the inconclusive-base test. */
const BASE_GATE_TIMEOUT_MS = 500
/** How long a sibling review may stay in flight after a batch failure before the test gives up. */
const SIBLING_ABORT_DEADLINE_MS = 10_000
const EXPECTED_SESSION_OPERATIONS = 7
const REQUIRED_DELEGATE = /# Required delegate\n(developer|reviewer)/u
const CANCELLATION_POLL_INTERVAL_MS = 150
const PLAN_RECORD_PATH = "docs/plans/0001-add-math-module"
const DEFAULT_DEVELOPER_ATTEMPTS = 4
const DEFAULT_INTEGRATION_REVIEW_ROUNDS = 3
const REPEATED_GATE_ATTEMPTS_WITH_ARCHITECT = 3
const REVIEWS_WITH_ONE_LOST_SESSION = 3
/** One amendment call plus its in-call replacements, all lost, before the round restarts. */
const AMENDMENT_SESSIONS_BEFORE_ROUND_RESTART = 4
/** Task-level lost-session restarts shared by stages and coordinators. */
const ROLE_SESSION_RECOVERY_BUDGET = 3
/** In-call replacements of one integration-scope session (`MAX_SCOPE_SESSION_RESTARTS`). */
const SCOPE_SESSION_RESTARTS = 3
const LONG_FAILURE_DETAILS = 4500
const HOURS_LONG_PROOF_MS = 28_800_000
/** Directory modes that make a checkpoint save fail, then restore it. */
const READ_ONLY_DIRECTORY_MODE = 0o555
const WRITABLE_DIRECTORY_MODE = 0o755
/** The witness preflight's opening milestone; its absence proves no witness ran. */
const PREFLIGHT_MILESTONE = "validating the plan, saved baseline"
const WHITESPACE_CHECK = { name: "whitespace", command: "git diff --check", scope: "task" as const }
const INTEGRATION_SCOPE_ID = /Scope: ([a-f0-9]{64});/u
const REVIEW_ID_PATTERN = /"review_id":"([a-f0-9]{64})"/u
const INTEGRATION_REVIEW_SESSIONS_AFTER_REJECTION = 3
const BOUNDED_REVIEW_PREFIX = "You are the integration reviewer for a host-partitioned"
const BOUNDED_BATCH_NUMBER = /; batch (\d+)\/(\d+);/u
const EXHAUSTIVE_BATCHES = /; (\d+) exhaustive batches;/u
const FIX_EVIDENCE_MANIFEST = /preserved losslessly in (.+?manifest\.json)/u
const AUTHORIZATION_PATH = /append one entry to the authorization record at (\S+)/u
/** A host "Task <id> failed" milestone, after any activity banner line. */
const TASK_FAILED_MILESTONE = /(?:^|\n)Task \S+ failed: /u
/** The host's task failure log line, after the admitted run's plan prefix. */
const TASK_FAILED_LOG = /^Factory \S+: task \S+: failed — /u
/** The prefix the admitted fixture run's log puts on every line it writes. */
const RUN_LOG = "Factory 0001-add-math-module: "

const roots: string[] = []

afterEach(async () => {
  await removeFixtures(roots.splice(0))
})

const MATHMOD_TS = `export function add(a: number, b: number): number {
  return a + b
}

export function multiply(a: number, b: number): number {
  return a * b
}
`
const MATHOPS_TS = `export function negate(a: number): number {
  return -a
}
`
const VERIFY_MATHMOD = `import { add, multiply } from "../src/mathmod.ts"

if (add(2, 3) !== 5) {
  console.error("add is wrong")
  process.exit(1)
}
if (multiply(2, 3) !== 6) {
  console.error("multiply is wrong")
  process.exit(1)
}
console.log("mathmod verified")
`
const VERIFY_MATHOPS = `import { negate } from "../src/mathops.ts"

if (negate(5) !== -5) {
  console.error("negate is wrong")
  process.exit(1)
}
console.log("mathops verified")
`

/** Each packet's approved proof, which its legacy execution witness must execute. */
/** Opening of the host's one corrective turn for a refused plan amendment. */
const AMENDMENT_CORRECTION_PREFIX = "The host refused your plan amendment"
const PACKET_PROOF_LINE = 'checks: [{name: whitespace, command: "git diff --check"}]\n'
const TASK_0101 = `---
id: add-math-functions
title: "Add math functions to mathmod"
workstream: "0001"
kind: task
depends_on: []
gated: false
touches:
  - src/mathmod.ts
  - .gate-magic
status: todo
merged_as: ""
${PACKET_PROOF_LINE}---
# Add math functions to mathmod

**Steps:**
1. Create \`src/mathmod.ts\` exporting \`add(a, b)\` and \`multiply(a, b)\`.

- **Done when:** \`bun run checks/verify-mathmod.ts\` exits 0 proving \`add(2, 3) === 5\` and \`multiply(2, 3) === 6\`. [INV-1]
`
const TASK_0102 = `---
id: add-negate-function
title: "Add negate() to mathops"
workstream: "0001"
kind: task
depends_on: [add-math-functions]
gated: false
touches:
  - src/mathops.ts
status: todo
merged_as: ""
${PACKET_PROOF_LINE}---
# Add negate() to mathops

**Steps:**
1. Create \`src/mathops.ts\` exporting \`negate(a)\`.

- **Done when:** \`bun run checks/verify-mathops.ts\` exits 0 proving \`negate(5) === -5\`. [INV-2]
`
/** Two independent tasks — a plan shape that lets workers run in parallel. */
const TASK_0102_INDEPENDENT = TASK_0102.replace(
  "depends_on: [add-math-functions]",
  "depends_on: []",
)

const PLAN_ARCHITECTURE =
  "# Architecture\n\n## Invariants\n\n| id | invariant | guards | enforced at |\n|---|---|---|---|\n| INV-1 | mathmod functions return correct integers | `export function add(`, `export function multiply(` | checks/verify-mathmod.ts |\n| INV-2 | mathops negate returns the negation | `export function negate(` | checks/verify-mathops.ts |\n\n## State\n\nNone — nothing.\n\n## Untrusted inputs\n\nNone — nothing.\n"

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** All roles configured: every work turn delegates to its configured subagent model. */
/** Read-only architects verify like architects but every side effect is denied after the allow. */
const READ_ONLY_ARCHITECT_RULES = [
  { action: "*", resource: "*", effect: "allow" },
  ...[
    "edit",
    "subagent",
    "makina_implement",
    "makina_repair",
    "makina_repair_feedback",
    "makina_task",
    "makina_plan",
    "makina_config",
  ].map((action) => ({ action, resource: "*", effect: "deny" as const })),
]

/** Saved tool outputs, the one tree OpenCode lets a checkout-only role read outside its checkout, and all below it. */
const TOOL_OUTPUT_GLOBS = [
  /\/opencode\/tool-output$/u,
  /\/opencode\/tool-output\/\*$/u,
  /\/opencode\/tool-output\/\*\*$/u,
]

/** The checkout-only rules a confined role ends with, as OpenCode receives them. */
const HOST_CHECKOUT_ONLY_RULES = [
  CHECKOUT_ONLY_RULE,
  ...TOOL_OUTPUT_GLOBS.map((glob) => ({
    action: "external_directory",
    resource: expect.stringMatching(glob),
    effect: "allow",
  })),
]

/** Integration reviewers: read-only architects that reach nothing outside their checkout but saved tool outputs. */
const INTEGRATION_REVIEWER_RULES = [...READ_ONLY_ARCHITECT_RULES, ...HOST_CHECKOUT_ONLY_RULES]

/** Implementing architects keep edit and verification authority but never start nested lifecycle runs. */
const IMPLEMENTING_ARCHITECT_RULES = [
  { action: "*", resource: "*", effect: "allow" },
  ...["makina_implement", "makina_repair", "makina_repair_feedback", "makina_plan"].map(
    (action) => ({ action, resource: "*", effect: "deny" as const }),
  ),
  ...HOST_CHECKOUT_ONLY_RULES,
]
const MODELS_ALL = `base_branch = "main"\nconcurrency = 1\n\n[models]\nspawn = true\norchestrator = "test/orchestrator-model"\ndeveloper = "test/dev-model"\nreviewer = "test/rev-model"\narchitect = "test/arch-model"\n\n[[gates]]\nname = "unit"\nscope = "task"\ncommand = "bun run checks/verify-mathmod.ts"\n`

/** One role override: other workers and task coordinators inherit the selected main-chat model. */
const MODELS_REVIEWER_ONLY = `base_branch = "main"\nconcurrency = 1\n\n[models]\nspawn = true\nreviewer = "test/rev-model"\n\n[[gates]]\nname = "unit"\nscope = "task"\ncommand = "bun run checks/verify-mathmod.ts"\n`

type Kind =
  | "develop"
  | "review"
  | "takeover"
  | "diagnose"
  | "resolve"
  | "integration"
  | "finalIntegration"
  | "integrationFix"
  | "amendment"
  | "orchestrate"
  | "architect"

/** Everything a scripted handler learns about the packet it answers. */
interface Scripted {
  kind: Kind
  prompt: string
  /** The task file the packet belongs to (verdict retries inherit the last one). */
  task: string
  /** 1-based ordinal of packets of this kind for this task (verdict retries count). */
  ordinal: number
}

type ScriptHandler = (input: Scripted) => Promise<string> | string
type SessionMoveInput = Parameters<NonNullable<SessionApi["move"]>>[0]

interface Script {
  orchestrate?: ScriptHandler
  architect?: ScriptHandler
  develop?: ScriptHandler
  review?: ScriptHandler
  takeover?: ScriptHandler
  diagnose?: ScriptHandler
  resolve?: ScriptHandler
  integration?: ScriptHandler
  finalIntegration?: ScriptHandler
  integrationFix?: ScriptHandler
  amendment?: ScriptHandler
}

/** Usage the fake host reports on every assistant turn. */
const E2E_TURN_USAGE = { input: 10, output: 2, reasoning: 0, cache: { read: 100, write: 0 } }
const E2E_TURN_TOTAL = 112

/** One scripted conversation: the invoking session or a spawned role subagent. */
interface FakeSession {
  id: string
  title: string
  directory: string
  turns: Array<{ role: "user" | "assistant"; text: string }>
  prompts: string[]
  counts: Map<string, number>
  lastKind: Kind
  lastTask: string
  inFlight: number
  actorTurn?: Promise<void>
  actorSignal?: AbortController
}

function orchestratorDispatch(
  script: Script,
  prompt: string,
): { kind: Kind; handler: ScriptHandler | undefined } | undefined {
  if (
    !(
      prompt.startsWith("You are the task orchestrator") ||
      prompt.startsWith("Invalid task delegation") ||
      prompt.startsWith("Task orchestration finished")
    )
  ) {
    return undefined
  }
  return {
    kind: "orchestrate",
    handler:
      script.orchestrate ??
      (({ prompt: text }) =>
        JSON.stringify({
          role: REQUIRED_DELEGATE.exec(text)?.[1] ?? "developer",
          instructions: "Follow the approved packet and report actual proof output.",
        })),
  }
}

function integrationDispatch(
  script: Script,
  prompt: string,
  lastKind: Kind,
): { kind: Kind; handler: ScriptHandler | undefined } | undefined {
  // The verdict retry answers whichever review asked for it in this session.
  if (prompt.startsWith("Your reply was not a valid verdict")) {
    return { kind: lastKind, handler: script[lastKind] }
  }
  if (
    prompt.startsWith("You are the host-authorized plan amendment architect") ||
    prompt.startsWith(AMENDMENT_CORRECTION_PREFIX)
  ) {
    return { kind: "amendment", handler: script.amendment }
  }
  if (prompt.includes("Integration review round")) {
    return { kind: "integrationFix", handler: script.integrationFix }
  }
  if (prompt.startsWith("You are the final integration reviewer")) {
    return { kind: "finalIntegration", handler: script.finalIntegration ?? defaultFinalReview }
  }
  if (
    prompt.includes("You are the factory integration review") ||
    prompt.includes("You are the integration reviewer")
  ) {
    return { kind: "integration", handler: script.integration }
  }
  return undefined
}

class FakeApi {
  readonly modelGrammar = OPENCODE_MODEL_GRAMMAR
  /** Every packet submitted, in order, across every session. */
  readonly prompts: string[] = []
  /** Session creations: title, model, directory, permissions. */
  readonly created: Record<string, unknown>[] = []
  readonly creators: Array<string | undefined> = []
  /** Session IDs the factory removed. */
  readonly removed: string[] = []
  readonly interrupted: string[] = []
  readonly activity: Record<string, unknown>[] = []
  readonly titles: Array<{ [SESSION_ID_FIELD]: string; title: string }> = []
  readonly moves: SessionMoveInput[] = []
  parentModel: unknown = { [PROVIDER_ID_KEY]: "test", id: "parent-model", variant: "high" }
  private readonly counts = new Map<string, number>()
  /** Overlap detector: no conversation may answer two prompts at once. */
  maxInFlight = 0
  /** Role subagents run their own conversations — they may overlap. */
  maxConcurrentSessions = 0
  maxConcurrentTaskActors = 0
  readonly taskToolCalls: Array<{ owner: string; stage: string; active: boolean }> = []
  private readonly taskToolOwner = new AsyncLocalStorage<string>()

  private readonly sessions = new Map<string, FakeSession>()

  private readonly script: Script

  constructor(script: Script) {
    this.script = script
    this.session("fake-parent", "invoking session", "")
  }

  private session(id: string, title: string, directory: string): FakeSession {
    const record: FakeSession = {
      id,
      title,
      directory,
      turns: [],
      prompts: [],
      counts: new Map(),
      lastKind: "develop",
      lastTask: "",
      inFlight: 0,
    }
    this.sessions.set(id, record)
    return record
  }

  /** The packets one session received — e.g. what the invoking chat saw. */
  promptsOf(sessionId: string): string[] {
    return this.sessions.get(sessionId)?.prompts ?? []
  }

  /** Simulate the host deleting one session (and, for a parent, its future spawns); its turn ends. */
  loseSession(sessionId: string): void {
    this.sessions.get(sessionId)?.actorSignal?.abort()
    this.sessions.delete(sessionId)
  }

  create(input?: Record<string, unknown>): Promise<{ id: string }> {
    const record = input ?? {}
    const id = `child-${this.created.length + 1}`
    this.created.push(record)
    this.creators.push(this.taskToolOwner.getStore())
    // V2 links children at their parent's location, ignoring create.location.
    const parent = this.sessions.get(String(record.parentID))
    this.session(id, String(record.title ?? ""), parent?.directory ?? "")
    return Promise.resolve({ id })
  }

  remove(input: { [SESSION_ID_FIELD]: string }): Promise<void> {
    this.removed.push(input.sessionID)
    this.sessions.delete(input.sessionID)
    return Promise.resolve()
  }

  get(input: { [SESSION_ID_FIELD]: string }): Promise<Record<string, unknown>> {
    const session = this.sessions.get(input.sessionID)
    if (!session) {
      return Promise.reject(new Error(`Session.NotFoundError: ${input.sessionID} was deleted`))
    }
    return Promise.resolve({
      id: input.sessionID,
      model: this.parentModel,
      location: { directory: session.directory },
    })
  }

  move(input: SessionMoveInput): Promise<unknown> {
    const session = this.sessions.get(input.sessionID)
    if (!session) {
      return Promise.reject(new Error("unknown child"))
    }
    session.directory = input.directory
    this.moves.push(input)
    return Promise.resolve(undefined)
  }

  environment(): Promise<void> {
    return Promise.resolve()
  }

  update(input: { [SESSION_ID_FIELD]: string; title: string }): Promise<unknown> {
    this.titles.push(input)
    return Promise.resolve(undefined)
  }

  synthetic(input: Record<string, unknown>): Promise<unknown> {
    this.activity.push(input)
    return Promise.resolve({})
  }

  interrupt(input: { [SESSION_ID_FIELD]: string }): Promise<unknown> {
    this.interrupted.push(input.sessionID)
    this.sessions.get(input.sessionID)?.actorSignal?.abort()
    return Promise.resolve(undefined)
  }

  private failureDelegate(
    prompt: string,
  ): { kind: Kind; handler: ScriptHandler | undefined } | undefined {
    if (prompt.startsWith("Host verification of your implementation failed")) {
      return {
        kind: "diagnose",
        handler:
          this.script.diagnose ??
          (() =>
            failedReport(
              "Host verification exposed an unresolved defect",
              ["Implemented the approved packet and ran its proof"],
              ["The host check failed; see the supplied host output"],
            )),
      }
    }
    if (
      prompt.startsWith("You are the task architect taking over implementation") ||
      prompt.startsWith("You are the assigned implementation architect")
    ) {
      return { kind: "takeover", handler: this.script.takeover }
    }
    return undefined
  }

  private dispatch(
    session: FakeSession,
    prompt: string,
  ): { kind: Kind; handler: ScriptHandler | undefined } {
    const failureDelegate = this.failureDelegate(prompt)
    if (failureDelegate) {
      return failureDelegate
    }
    // A gate correction continues the implementer's own conversation, whichever role owns it.
    if (prompt.startsWith(GATE_CORRECTION_LEAD)) {
      if (session.lastKind === "takeover") {
        return { kind: "takeover", handler: this.script.takeover }
      }
      return { kind: "develop", handler: this.script.develop }
    }
    const taskDispatch = orchestratorDispatch(this.script, prompt)
    if (taskDispatch) {
      return taskDispatch
    }
    if (prompt.startsWith("You are a read-only task architect")) {
      return { kind: "architect", handler: this.script.architect }
    }
    const reviewDispatch = integrationDispatch(this.script, prompt, session.lastKind)
    if (reviewDispatch) {
      return reviewDispatch
    }
    if (prompt.includes("Resolve the conflict markers")) {
      return { kind: "resolve", handler: this.script.resolve }
    }
    if (
      prompt.includes("factory review stage") ||
      prompt.includes("You are the factory reviewer")
    ) {
      return { kind: "review", handler: this.script.review }
    }
    if (
      prompt.includes("You are the factory developer") ||
      prompt.includes("The prior attempt did not pass") ||
      prompt.startsWith("Files to commit (fix these findings):")
    ) {
      return { kind: "develop", handler: this.script.develop }
    }
    return { kind: "develop", handler: undefined }
  }

  async prompt(input: Record<string, unknown>): Promise<unknown> {
    const session = this.sessions.get(String(input.sessionID))
    if (!session) {
      throw new Error(`prompt to unknown session: ${String(input.sessionID)}`)
    }
    const text = String(input.text ?? "")
    if (text.startsWith("You are the task orchestrator") || text.startsWith("Your task is still")) {
      return this.admitTaskActor(session, text)
    }
    session.inFlight += 1
    this.maxInFlight = Math.max(this.maxInFlight, session.inFlight)
    this.maxConcurrentSessions = Math.max(
      this.maxConcurrentSessions,
      [...this.sessions.values()].filter((s) => s.inFlight > 0).length,
    )
    try {
      if (
        text.startsWith("Task orchestration finished") &&
        !(await pathPresent(session.directory))
      ) {
        throw new Error("cannot report from a deleted checkout")
      }
      this.prompts.push(text)
      session.prompts.push(text)
      session.turns.push({ role: "user", text })
      const { kind, handler } = this.dispatch(session, text)
      const task = TASK_HEADING_PATTERN.exec(text)?.[1] ?? session.lastTask
      if (!text.startsWith("Your reply was not a valid verdict")) {
        session.lastKind = kind
        session.lastTask = task
      }
      const key = `${kind}:${task}`
      const ordinal = (this.counts.get(key) ?? 0) + 1
      this.counts.set(key, ordinal)
      const answer = (await handler?.({ kind, prompt: text, task, ordinal })) ?? "OK"
      let reply: string
      if (
        (kind === "develop" || kind === "takeover" || kind === "resolve") &&
        !answer.trim().startsWith("{") &&
        !answer.trim().startsWith("```")
      ) {
        reply = completeReport(answer)
      } else {
        reply = answer
      }
      session.turns.push({ role: "assistant", text: reply })
      return {}
    } finally {
      session.inFlight -= 1
    }
  }

  private admitTaskActor(session: FakeSession, text: string): Promise<unknown> {
    this.prompts.push(text)
    session.prompts.push(text)
    session.turns.push({ role: "user", text })
    session.inFlight += 1
    session.actorSignal = new AbortController()
    this.maxInFlight = Math.max(this.maxInFlight, session.inFlight)
    this.maxConcurrentTaskActors = Math.max(
      this.maxConcurrentTaskActors,
      [...this.sessions.values()].filter((record) => record.actorSignal && record.inFlight > 0)
        .length,
    )
    session.actorTurn = this.answerTaskActor(session, text).finally(() => {
      session.inFlight -= 1
    })
    return Promise.resolve({})
  }

  private async answerTaskActor(session: FakeSession, text: string): Promise<void> {
    const reply = await runTaskModel({
      sessionId: session.id,
      prompt: text,
      signal: session.actorSignal?.signal ?? new AbortController().signal,
      decide: (packet) => this.actorDecision(session, packet),
      invoke: (id, input, signal) =>
        this.taskToolOwner.run(id, () => executeTaskAction(id, input, signal)),
      observe: (_action, stage) =>
        this.taskToolCalls.push({ owner: session.id, stage, active: session.inFlight > 0 }),
    })
    session.turns.push({ role: "assistant", text: reply })
  }

  private actorDecision(session: FakeSession, packet: string): Promise<string> | string {
    const task = TASK_HEADING_PATTERN.exec(packet)?.[1] ?? session.lastTask
    const key = `orchestrate:${task}`
    const ordinal = (this.counts.get(key) ?? 0) + 1
    this.counts.set(key, ordinal)
    if (packet.includes("Architect guidance:")) {
      this.prompts.push(packet)
    }
    return (
      this.script.orchestrate?.({ kind: "orchestrate", prompt: packet, task, ordinal }) ??
      JSON.stringify({
        role: REQUIRED_DELEGATE.exec(packet)?.[1] ?? "developer",
        instructions: "Follow the approved packet and report actual proof output.",
      })
    )
  }

  wait(input: { [SESSION_ID_FIELD]: string }): Promise<unknown> {
    if (this.taskToolOwner.getStore() === input.sessionID) {
      return Promise.reject(
        new Error("task tool attempted to wait on its own running orchestrator"),
      )
    }
    return this.sessions.get(input.sessionID)?.actorTurn ?? Promise.resolve(undefined)
  }

  context(input: { [SESSION_ID_FIELD]: string }): Promise<readonly unknown[]> {
    const session = this.sessions.get(input.sessionID)
    if (!session) {
      // A deleted session reports the host's not-found diagnostic, like get().
      return Promise.reject(new Error(`Session.NotFoundError: ${input.sessionID} was deleted`))
    }
    return Promise.resolve(
      session.turns.map((turn, index) => {
        let choice: Partial<{
          tokens: {
            input: number
            output: number
            reasoning: number
            cache: { read: number; write: number }
          }
        }>
        if (turn.role === "assistant") {
          choice = { tokens: E2E_TURN_USAGE }
        } else {
          choice = {}
        }
        return {
          type: turn.role,
          id: `msg-${index}`,
          content: [{ type: "text", text: turn.text }],
          ...choice,
        }
      }),
    )
  }
}

/** The third task of a fan-out repository, a copy of the second with its own verifier. */
async function writeFanoutTask(root: string, planDir: string): Promise<void> {
  await writeFile(
    join(planDir, "tasks", "0103-other.md"),
    TASK_0102.replaceAll("add-negate-function", "other").replaceAll("mathops", "other"),
  )
  await writeFile(
    join(root, "checks/verify-other.ts"),
    VERIFY_MATHOPS.replaceAll("mathops", "other"),
  )
}

async function buildRepo(
  name: string,
  gateCommand: string,
  options: { independent?: boolean; fanout?: boolean; packetProofs?: boolean } = {},
): Promise<string> {
  const root = join(fixtureScratchRoot(), `makina-e2e-${name}-${crypto.randomUUID()}`)
  roots.push(root)
  const planDir = join(root, "docs", "plans", "0001-add-math-module")
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await mkdir(join(root, ".makina"), { recursive: true })
  await mkdir(join(root, "checks"), { recursive: true })
  await writeFile(
    join(root, "README.md"),
    "# mathmod\n\n## Quality gates\n\n- `bun run checks/verify-mathmod.ts` must pass (exit 0).\n",
  )
  // The shared lockfile is the one file parallel tasks may both change, so conflicts stay reachable.
  await writeFile(join(root, "bun.lock"), "lock base\n")
  await writeFile(
    join(root, ".makina", "factory.toml"),
    `base_branch = "main"\nconcurrency = 1\n\n[[gates]]\nname = "unit"\nscope = "task"\ncommand = "${(gateCommand === "true" && "git diff --check") || gateCommand}"\n`,
  )
  await writeFile(join(root, "checks", "verify-mathmod.ts"), VERIFY_MATHMOD)
  await writeFile(join(root, "checks", "verify-mathops.ts"), VERIFY_MATHOPS)
  await writeFile(
    join(root, "docs", "plans", "STATUS.md"),
    "# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math-module/STATUS.md) |\n",
  )
  let choice2: string[]
  if (options.fanout) {
    choice2 = ["other"]
  } else {
    choice2 = []
  }
  const ids = ["add-math-functions", "add-negate-function", ...choice2]
  await writeFile(
    join(planDir, "PLAN.md"),
    `---\nchecks: [{name: integration-whitespace, command: "git diff --check"}]\nexecution_checks: [{name: execution, tasks: ${JSON.stringify(ids)}, role: developer, operations: [edit], command: "git diff --check"}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\n---\n# Add a math module\n`,
  )
  await writeFile(join(planDir, "ARCHITECTURE.md"), PLAN_ARCHITECTURE)
  await writeFile(join(planDir, "STATUS.md"), "---\nstatus: todo\n---\n# Plan 0001 — status\n")
  const proofs = (packet: string) => {
    if (options.packetProofs === false) {
      return packet.replace(PACKET_PROOF_LINE, "")
    }
    return packet
  }
  await writeFile(join(planDir, "tasks", "0101-add-math-functions.md"), proofs(TASK_0101))
  await writeFile(
    join(planDir, "tasks", "0102-add-negate-function.md"),
    proofs((options.independent && TASK_0102_INDEPENDENT) || TASK_0102),
  )
  if (options.fanout) {
    await writeFanoutTask(root, planDir)
  }
  await initTestRepository(root)
  await commitAll(root, "chore: test repo with mathmod plan")
  return root
}

interface Harness {
  root: string
  api: FakeApi
  config: FactoryConfig
  /** The loaded plan the run executes; tests derive host catalogs from it. */
  plan: Plan
  logs: string[]
  run: () => Promise<string>
}

async function harness(
  name: string,
  gateCommand: string,
  script: Script,
  options: {
    configText?: string
    independent?: boolean
    fanout?: boolean
    packetProofs?: boolean
    modelExists?: FactoryDeps["modelExists"]
    signal?: AbortSignal
    /** Adjust the loaded plan in memory before the run sees it. */
    editPlan?: (plan: Plan) => void
  } = {},
): Promise<Harness> {
  const root = await buildRepo(name, gateCommand, {
    independent: options.independent,
    fanout: options.fanout,
    packetProofs: options.packetProofs,
  })
  if (options.configText !== undefined) {
    await writeFile(join(root, ".makina", "factory.toml"), options.configText)
    await sh(root, "git add .makina/factory.toml && git commit -qm 'chore: configure test factory'")
  }
  const api = new FakeApi(script)
  const logs: string[] = []
  const config: FactoryConfig = parseFactoryConfig(
    await Bun.file(join(root, ".makina", "factory.toml")).text(),
  )
  const plan = await loadPlan(join(root, "docs", "plans", "0001-add-math-module"))
  plan.relPath = join("docs", "plans", "0001-add-math-module")
  options.editPlan?.(plan)
  return {
    root,
    api,
    config,
    plan,
    logs,
    run: () =>
      runFactory({
        api: neutralView(api),
        root,
        plan,
        config,
        [INVOKING_SESSION_ID_KEY]: "fake-parent",
        toolCalling: "code-mode",
        log: (text) => logs.push(text),
        modelExists: options.modelExists,
        signal: options.signal,
      }),
  }
}

/**
 * The catalog line the architect packet `prompt` must carry for the task it
 * names: exactly the gates its makina_verify session is bound to, never the
 * narrower developer task checks.
 * @throws {Error} When the packet names no fixture task, or the fixture cannot tell the two catalogs apart.
 */
function architectCatalogLine(prompt: string, plan: Plan, config: FactoryConfig): string {
  const task = plan.tasks.find((candidate) => prompt.includes(`# Task ${candidate.file} `))
  if (!task) {
    throw new Error("architect packet names no fixture task")
  }
  const catalog = JSON.stringify(architectTaskChecks(plan, task, config))
  if (catalog === JSON.stringify(taskChecks(task, config))) {
    throw new Error(
      `fixture task ${task.file} does not distinguish architect gates from task checks`,
    )
  }
  return `Configured gates available through makina_verify: ${catalog}.`
}

/** The checkout a packet names — the conversation's worker needs it in text. */
function checkoutOf(prompt: string): string {
  const checkout = (
    REVIEW_CHECKOUT.exec(prompt)?.[1] ??
    TASK_WORKTREE_PATTERN.exec(prompt)?.[1] ??
    CHECKOUT_PATTERN.exec(prompt)?.[1] ??
    ""
  ).replace(CHECKOUT_PUNCTUATION, "")
  if (!checkout) {
    throw new Error("Test packet did not name a checkout; refusing relative fixture writes")
  }
  return checkout
}

/** The scripted "developer": writes the task's real implementation files. */
async function devWork(prompt: string): Promise<string> {
  const worktree = checkoutOf(prompt)
  await mkdir(join(worktree, "src"), { recursive: true })
  if (prompt.includes("# Task 0101-add-math-functions")) {
    await writeFile(join(worktree, "src", "mathmod.ts"), MATHMOD_TS)
    const check = await sh(worktree, "bun run checks/verify-mathmod.ts")
    return `Implemented. Ran the Done when: exit ${check.code}. Files changed: src/mathmod.ts.`
  }
  if (prompt.includes("# Task 0102-add-negate-function")) {
    await writeFile(join(worktree, "src", "mathops.ts"), MATHOPS_TS)
    const check = await sh(worktree, "bun run checks/verify-mathops.ts")
    return `Implemented. Ran the Done when: exit ${check.code}. Files changed: src/mathops.ts.`
  }
  if (prompt.includes("# Task 0103-other")) {
    await writeFile(join(worktree, "src/other.ts"), MATHOPS_TS)
    const check = await sh(worktree, "bun run checks/verify-other.ts")
    return `Implemented other. Done when: exit ${check.code}.`
  }
  return "Implemented."
}

function verdictReply(
  verdict: string,
  findings: Array<{
    title: string
    severity?: string
    file?: string
    note?: string
    fix?: string
    planRecord?: boolean
  }> = [],
): string {
  return `\`\`\`json\n${JSON.stringify({ verdict, findings })}\n\`\`\``
}

/** Final reviews must echo the host scope receipt embedded in their packet. */
function finalVerdictReply(prompt: string, verdict = "ACCEPT", findings: unknown[] = []): string {
  const id = REVIEW_ID_PATTERN.exec(prompt)?.[1]
  let choice3: Partial<{ [REVIEW_ID_KEY]: string }>
  if (id) {
    choice3 = { [REVIEW_ID_KEY]: id }
  } else {
    choice3 = {}
  }
  return `\`\`\`json\n${JSON.stringify({
    ...choice3,
    verdict,
    findings,
    summary: "Independent final whole-plan review with cross-cutting checks.",
  })}\n\`\`\``
}

/** A correct default final reviewer rejects still-open prior findings. */
function defaultFinalReview({ prompt }: Scripted): string {
  if (prompt.includes("# Open findings from the prior review")) {
    return finalVerdictReply(prompt, "REJECT", [
      { title: "prior finding remains unresolved", severity: "major" },
    ])
  }
  return finalVerdictReply(prompt)
}

/**
 * Spies the checkpoint save so the first save that marks task `id` done throws, as a crash
 * between the landing record commit and its checkpoint save would; that save and every later one
 * never reach the disk.
 */
function crashOnLandingSave(id: string) {
  const realSave = checkpointModule.saveCheckpoint
  let crashed = false
  const save = spyOn(checkpointModule, "saveCheckpoint").mockImplementation(
    async (root, checkpoint) => {
      if (crashed) {
        return
      }
      if (checkpoint.tasks[id]?.stage === "done") {
        crashed = true
        throw new Error("simulated crash before the landing checkpoint save")
      }
      await realSave(root, checkpoint)
    },
  )
  return { save, crashed: () => crashed }
}

const DEVELOP: ScriptHandler = async ({ prompt }) => devWork(prompt)
/** The retired `caps.reviewer_iterations` default; review retries now share `developer_retries`. */
const LEGACY_REVIEWER_ITERATIONS = 3
const ACCEPT: ScriptHandler = () => verdictReply("ACCEPT")

test("architect-owned tasks start on the architect model and retain ownership through correction", async () => {
  const h = await harness(
    "assigned-architect",
    "true",
    {
      develop: DEVELOP,
      takeover: ({ prompt, ordinal }) => {
        expect(prompt).toContain("assigned implementation architect")
        expect(prompt).not.toContain("after developer retries were exhausted")
        if (ordinal === 1) {
          return failedReport(
            "Architect needs one correction",
            ["Inspected the scaffold"],
            ["Implementation incomplete"],
          )
        }
        return devWork(prompt)
      },
      review: ACCEPT,
      integration: ACCEPT,
    },
    { configText: MODELS_ALL },
  )
  await assignArchitect(h.root)
  expect(await h.run()).toStartWith("completed:")
  const firstTask = h.api.created.filter((entry) =>
    String(entry.title).includes("0101-add-math-functions"),
  )
  expect(firstTask.filter((entry) => String(entry.title).startsWith("Developer:"))).toHaveLength(0)
  expect(firstTask.filter((entry) => String(entry.title).startsWith("Architect:"))).toHaveLength(2)
  for (const entry of firstTask.filter((child) => String(child.title).startsWith("Architect:"))) {
    expect(entry.model).toEqual({ [PROVIDER_ID_KEY]: "test", id: "arch-model" })
    expect(entry.permissions).toContainEqual({ action: "*", resource: "*", effect: "allow" })
  }
  expect(firstTask.filter((entry) => String(entry.title).startsWith("Reviewer:"))).toHaveLength(1)
})

test("an assigned architect that keeps failing exhausts its retry budget and fails closed", async () => {
  const h = await harness(
    "assigned-architect-exhausted",
    "true",
    {
      develop: DEVELOP,
      takeover: () =>
        failedReport("Architect cannot finish", ["Inspected the scaffold"], ["Still incomplete"]),
      review: ACCEPT,
      integration: ACCEPT,
    },
    { configText: `base_branch = "main"\n\n[caps]\ndeveloper_retries = 1\n` },
  )
  await assignArchitect(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed:")
  const firstTask = h.api.created.filter((entry) =>
    String(entry.title).includes("0101-add-math-functions"),
  )
  // Failure 1 is a correction within the budget of 1; failure 2 exhausts it.
  expect(firstTask.filter((entry) => String(entry.title).startsWith("Architect:"))).toHaveLength(2)
  expect(firstTask.filter((entry) => String(entry.title).startsWith("Developer:"))).toHaveLength(0)
  const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
  expect(task?.stage).toBe("failed")
  expect(task?.developerFailureCount).toBe(2)
  expect(task?.failureReason).toContain("Assigned architect retry budget exhausted")
  expect(report).toContain("Assigned architect retry budget exhausted")
})

async function assignArchitect(root: string): Promise<void> {
  const packet = join(root, PLAN_RECORD_PATH, "tasks/0101-add-math-functions.md")
  await writeFile(packet, withFrontmatter(await readFile(packet, "utf8"), { role: "architect" }))
  const planFile = join(root, PLAN_RECORD_PATH, "PLAN.md")
  await writeFile(
    planFile,
    withFrontmatter(await readFile(planFile, "utf8"), {
      [EXECUTION_CHECKS_KEY]: JSON.stringify([
        {
          name: "architect-execution",
          operations: ["edit"],
          tasks: ["add-math-functions"],
          role: "architect",
          command: "git diff --check",
        },
        {
          name: "developer-execution",
          operations: ["edit"],
          tasks: ["add-negate-function"],
          role: "developer",
          command: "git diff --check",
        },
        {
          name: "integration-execution",
          tasks: ["$integration"],
          role: "architect",
          command: "git diff --check",
        },
      ]),
    }),
  )
  await gitOk(root, ["add", "--", packet, planFile])
  await gitOk(root, ["commit", "-qm", "test: assign first task to architect"])
}

test(
  "literal and binary plan fixtures survive startup, task reviews, integration and landing",
  async () => {
    const h = await harness("literal-records", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const name = `${PLAN_RECORD_PATH}/NULL-CONFIG-ORIGIN\tWITH\nCONTROLS.gitconfig`
    const binary = `${PLAN_RECORD_PATH}/binary fixture `
    const bytes = Buffer.from("00ff80fe0a", "hex")
    await writeFile(join(h.root, name), "literal fixture\n")
    await writeFile(join(h.root, binary), bytes)
    await gitOk(h.root, ["add", "--", PLAN_RECORD_PATH])
    await gitOk(h.root, ["commit", "-qm", "test: adversarial plan fixture names"])
    expect(await h.run()).toStartWith("completed:")
    expect(await readFile(join(h.root, name), "utf8")).toBe("literal fixture\n")
    expect(await readFile(join(h.root, binary))).toEqual(bytes)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("landed")
    expect(await gitOk(h.root, ["status", "--porcelain"])).toBe("")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "landing removes every landed task and integration checkout's build output",
  async () => {
    const h = await harness("landed-build-output", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const slug = "0001-add-math-module"
    const checkouts = ["add-math-functions", "add-negate-function", INTEGRATION_CHECKOUT_NAME].map(
      (name) => join(slugDir(h.root, slug), "wt", name),
    )
    // Seed output the gates would leave, so the cleanup is observed rather than assumed.
    await Promise.all(
      checkouts.map(async (checkout) => {
        await mkdir(join(buildDirectory(checkout), "target"), { recursive: true })
        await writeFile(join(buildDirectory(checkout), "target", "artifact"), "build output\n")
      }),
    )
    try {
      expect(await h.run()).toStartWith("completed:")
      const checkpoint = await loadCheckpoint(h.root, slug)
      if (!checkpoint) {
        throw new Error("the landed run left no checkpoint")
      }
      expect(checkpoint.phase).toBe("landed")
      expect(
        [
          ...Object.values(checkpoint.tasks).map((task) => task.worktree),
          checkpoint.integrationWorktree,
        ].toSorted(compareCodeUnits),
      ).toEqual(checkouts.toSorted(compareCodeUnits))
      const present = await Promise.all(
        checkouts.map((checkout) => pathPresent(buildDirectory(checkout))),
      )
      expect(present).toEqual(checkouts.map(() => false))
    } finally {
      await Promise.all(
        checkouts.map((checkout) => rm(buildDirectory(checkout), { recursive: true, force: true })),
      )
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a task reviewer cannot change source and accept its own unverified edit", async () => {
  const h = await harness("mutating-task-review", "true", {
    develop: DEVELOP,
    review: async ({ prompt }) => {
      await writeFile(join(checkoutOf(prompt), "src/mathmod.ts"), "unverified reviewer edit\n")
      return verdictReply("ACCEPT")
    },
    integration: ACCEPT,
  })
  const result = await h.run()
  expect(result).toStartWith("failed:")
  expect(result).toContain("Read-only task reviewer changed the checkout")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.tasks["add-math-functions"].stage).toBe("failed")
  expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
})

test("a task reviewer that switches branches at the reviewed commit is refused", async () => {
  const h = await harness("branch-switching-task-review", "true", {
    develop: DEVELOP,
    review: async ({ prompt }) => {
      // Same commit, clean tree: only the checked-out branch differs.
      await sh(checkoutOf(prompt), "git switch -q -c reviewer-side-branch")
      return verdictReply("ACCEPT")
    },
    integration: ACCEPT,
  })
  const result = await h.run()
  expect(result).toStartWith("failed:")
  expect(result).toContain("Read-only task reviewer changed the checkout")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.tasks["add-math-functions"].stage).toBe("failed")
  expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
})

test("a failure record that cannot be committed is logged while the task still fails", async () => {
  const h = await harness("unrecorded-task-failure", "true", {
    develop: DEVELOP,
    review: async ({ prompt }) => {
      await writeFile(join(checkoutOf(prompt), "src/mathmod.ts"), "unverified reviewer edit\n")
      return verdictReply("ACCEPT")
    },
    integration: ACCEPT,
  })
  const gitModule = await import("../src/git.ts")
  const original = gitModule.gitOk
  let refused = 0
  const stub = spyOn(gitModule, "gitOk").mockImplementation((cwd, args, options) => {
    if (options?.input?.startsWith("chore: mark task add-math-functions failed")) {
      refused += 1
      return Promise.reject(new Error("simulated failure-record commit refusal"))
    }
    return original(cwd, args, options)
  })
  let result: string
  try {
    result = await h.run()
  } finally {
    stub.mockRestore()
  }
  expect(refused).toBe(1)
  expect(result).toStartWith("failed:")
  expect(h.logs).toContain(
    `${RUN_LOG}task add-math-functions: failure record not committed: simulated failure-record commit refusal`,
  )
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.tasks["add-math-functions"].stage).toBe("failed")
})

test("an unconfirmed coordinator finish keeps the verified task failure's recorded cause", async () => {
  const h = await harness("unconfirmed-coordinator-failure", "true", {
    develop: DEVELOP,
    review: async ({ prompt }) => {
      await writeFile(join(checkoutOf(prompt), "src/mathmod.ts"), "unverified reviewer edit\n")
      return verdictReply("ACCEPT")
    },
    integration: ACCEPT,
  })
  const coordinators = (): string[] =>
    h.api.created.flatMap((entry, index) => {
      if (String(entry.title).startsWith("Task orchestrator: 0101-add-math-functions")) {
        return [`child-${index + 1}`]
      }
      return []
    })
  const interrupt = h.api.interrupt.bind(h.api)
  const stub = spyOn(h.api, "interrupt").mockImplementation((input) => {
    if (coordinators().includes(input.sessionID)) {
      return Promise.reject(new Error("coordinator cancellation unavailable"))
    }
    return interrupt(input)
  })
  let result: string
  try {
    result = await h.run()
  } finally {
    stub.mockRestore()
  }
  const reason = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
  expect(reason?.stage).toBe("failed")
  expect(reason?.failureReason).toBeString()
  expect(reason?.failureReason).not.toContain("cannot confirm interruption")
  expect(result).toStartWith("failed:")
  expect(result).toContain(String(reason?.failureReason))
  expect(result).not.toContain("cannot confirm interruption")
  expect(
    h.api.activity.filter((entry) => String(entry.text).includes("Task add-math-functions failed")),
  ).toHaveLength(1)
  expect(
    h.logs.some((line) =>
      line.startsWith(
        `${RUN_LOG}task add-math-functions: coordinator finish unconfirmed: cannot confirm interruption`,
      ),
    ),
  ).toBe(true)
})

test(
  "an unconfirmed coordinator finish stays tracked so a later stop interrupts it again",
  async () => {
    const h = await harness(
      "unconfirmed-coordinator-tracked",
      "true",
      {
        develop: ({ prompt }) => {
          if (!prompt.includes("# Task 0102-")) {
            return devWork(prompt)
          }
          // The independent task runs after 0101 failed with an unconfirmed coordinator finish.
          // The stopped run stops waiting for it, so the test awaits its late write instead.
          const attempts = coordinatorInterrupts
          lateDevelopment = requestStop(h.root, "0001-add-math-module", "dashboard")
            .then(() => pollUntil(() => coordinatorInterrupts > attempts, INTERRUPT_WAIT))
            .then(() => devWork(prompt))
          return lateDevelopment
        },
        review: async ({ prompt }) => {
          if (prompt.includes("0101-add-math-functions")) {
            await writeFile(
              join(checkoutOf(prompt), "src/mathmod.ts"),
              "unverified reviewer edit\n",
            )
          }
          return verdictReply("ACCEPT")
        },
        integration: ACCEPT,
      },
      { independent: true },
    )
    let coordinatorInterrupts = 0
    let lateDevelopment = Promise.resolve("")
    const coordinators = (): string[] =>
      h.api.created.flatMap((entry, index) => {
        if (String(entry.title).startsWith("Task orchestrator: 0101-add-math-functions")) {
          return [`child-${index + 1}`]
        }
        return []
      })
    const interrupt = h.api.interrupt.bind(h.api)
    const stub = spyOn(h.api, "interrupt").mockImplementation((input) => {
      if (!coordinators().includes(input.sessionID)) {
        return interrupt(input)
      }
      coordinatorInterrupts += 1
      return Promise.reject(new Error("coordinator cancellation unavailable"))
    })
    let result: string
    try {
      result = await h.run()
    } finally {
      stub.mockRestore()
      await lateDevelopment.catch(noop)
    }
    expect(result).toStartWith("stopped safely:")
    expect(
      (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]?.stage,
    ).toBe("failed")
    // The drive's own finish was unconfirmed, so the kill switch still targets the coordinator.
    expect(coordinatorInterrupts).toBeGreaterThanOrEqual(2)
    expect(h.logs).toContainEqual(expect.stringContaining("stop interrupt for "))
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("an unconfirmed coordinator finish after a landed task reaches the run instead of acceptance", async () => {
  const h = await harness("unconfirmed-coordinator-landed", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const coordinators = (): string[] =>
    h.api.created.flatMap((entry, index) => {
      if (String(entry.title).startsWith("Task orchestrator: 0101-add-math-functions")) {
        return [`child-${index + 1}`]
      }
      return []
    })
  const interrupt = h.api.interrupt.bind(h.api)
  const stub = spyOn(h.api, "interrupt").mockImplementation((input) => {
    if (coordinators().includes(input.sessionID)) {
      return Promise.reject(new Error("coordinator cancellation unavailable"))
    }
    return interrupt(input)
  })
  let failure: unknown
  try {
    failure = await h.run().then(
      () => undefined,
      (error: unknown) => error,
    )
  } finally {
    stub.mockRestore()
  }
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toContain(
    "factory workers failed: cannot confirm interruption of a role session",
  )
  expect((failure as Error).message).toContain("coordinator cancellation unavailable")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  // The landing stays recorded, but the run is neither completed nor landed on the base.
  expect(checkpoint?.tasks["add-math-functions"]?.stage).toBe("done")
  expect(checkpoint?.phase).toBe("failed")
  expect(await lastBaseSubject(h.root)).not.toStartWith("chore: land plan")
})

test("reviewer mutation cannot be concealed behind transport failure and architect escalation", async () => {
  const h = await harness("mutating-review-failure", "true", {
    develop: DEVELOP,
    review: async ({ prompt }) => {
      await writeFile(join(checkoutOf(prompt), "src/mathmod.ts"), "unverified reviewer edit\n")
      throw new Error("review delivery failed")
    },
    takeover: DEVELOP,
    integration: ACCEPT,
  })
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  expect(await h.run()).toContain("Read-only task reviewer changed the checkout")
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
  ).toHaveLength(0)
  expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
})

test("failed reviewer cleanup is terminal rather than admitting overlapping architect work", async () => {
  const h = await harness("review-cleanup-failure", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const interrupt = h.api.interrupt.bind(h.api)
  const stub = spyOn(h.api, "interrupt").mockImplementation((input) => {
    if (
      h.api
        .promptsOf(input.sessionID)
        .some((prompt) => prompt.includes("You are the factory reviewer"))
    ) {
      return Promise.reject(new Error("review cleanup unavailable"))
    }
    return interrupt(input)
  })
  try {
    expect(await h.run()).toContain("review cleanup unavailable")
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
    ).toHaveLength(0)
  } finally {
    stub.mockRestore()
  }
})

test("integration reviewer edits invalidate acceptance and require fresh gates and review", async () => {
  const h = await harness("mutating-integration-review", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: async ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        const worktree = checkoutOf(prompt)
        await writeFile(join(worktree, "src/mathmod.ts"), `${MATHMOD_TS}\n// Reviewer edit.\n`)
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: ({ prompt }) => {
      expect(prompt).toContain("Read-only integration reviewer changed the checkout")
      return "Preserved the harmless edit for fresh verification."
    },
  })
  expect(await h.run()).toContain("integration review closed after 2 round(s)")
  const gates = h.logs.filter(
    (line) => line.includes("gate 'unit': started") && line.endsWith("/wt/plan"),
  )
  expect(gates).toHaveLength(2)
  expect(await readFile(join(h.root, "src/mathmod.ts"), "utf8")).toContain("Reviewer edit")
})

test("a vanished integration review session restarts the same round in a fresh session", async () => {
  let reviews = 0
  const h = await harness("lost-integration-review", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () => {
      reviews += 1
      if (reviews === 1) {
        throw new Error("Session.NotFoundError: review session deleted")
      }
      return verdictReply("ACCEPT")
    },
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(reviews).toBe(2)
  const recovery = h.logs.filter((line) => line.includes("restarting the round in fresh sessions"))
  expect(recovery).toHaveLength(1)
  // The persisted detail already carries the round prefix; the log must not repeat it.
  expect(recovery[0]).toStartWith(
    `${RUN_LOG}integration round 1: a role session disappeared; restarting the round in fresh sessions (1/`,
  )
  expect(recovery[0]).not.toContain("round 1: round 1:")
  expect(await loadCheckpoint(h.root, "0001-add-math-module")).toMatchObject({
    phase: "landed",
    integration: { rounds: 1, sessionRecoveries: 0 },
  })
})

test("an integration session lost to a requested stop reports the stop instead of a recovery", async () => {
  let fixers = 0
  const h = await harness("stopped-integration-session-loss", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [{ title: "correct the contract", severity: "major" }]),
    integrationFix: async () => {
      fixers += 1
      // The last in-call replacement is lost to a kill switch whose marker is not yet an abort.
      if (fixers > SCOPE_SESSION_RESTARTS) {
        await writeFile(stopRequestPath(h.root, "0001-add-math-module"), '{"source":"dashboard"}')
      }
      throw new Error("Session.NotFoundError: fixer deleted")
    },
  })
  const report = await h.run()
  expect(fixers).toBe(SCOPE_SESSION_RESTARTS + 1)
  expect(report).toStartWith("stopped safely")
  expect(report).toContain("reason: stop requested from the dashboard")
  expect(report).not.toContain("a role session disappeared")
  expect(h.logs.some((line) => line.includes("restarting the round in fresh sessions"))).toBe(false)
  const integration = (await loadCheckpoint(h.root, "0001-add-math-module"))?.integration
  expect(integration?.sessionRecoveries ?? 0).toBe(0)
  expect(integration?.lastDetail ?? "").not.toContain("a role session disappeared")
})

test("a vanished reviewer session restarts review without spending a review or developer retry", async () => {
  let reviews = 0
  const h = await harness("lost-reviewer-session", "true", {
    develop: DEVELOP,
    review: () => {
      reviews += 1
      if (reviews === 1) {
        throw new Error("Session.NotFoundError: reviewer deleted")
      }
      return verdictReply("ACCEPT")
    },
    integration: ACCEPT,
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  // The first task review is lost and retried once; the second task reviews once.
  expect(reviews).toBe(REVIEWS_WITH_ONE_LOST_SESSION)
  const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
  expect(task?.reviewAttempts).toBe(0)
  expect(task?.developerFailureCount ?? 0).toBe(0)
  expect(task?.transientRetries).toBe(1)
})

test("a vanished developer session restarts the stage without spending a developer retry", async () => {
  let developers = 0
  const h = await harness("lost-developer-session", "true", {
    develop: ({ prompt }) => {
      developers += 1
      if (developers === 1) {
        throw new Error("Session.NotFoundError: developer deleted")
      }
      return devWork(prompt)
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(developers).toBeGreaterThanOrEqual(2)
  const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
  expect(task?.developerFailureCount ?? 0).toBe(0)
  expect(task?.developerFailures ?? []).toHaveLength(0)
  expect(task?.transientRetries).toBe(1)
  expect(h.logs.some((line) => line.includes("restarting the stage in a fresh session"))).toBe(true)
})

test("a developer turn that lost its provider connection restarts the stage without spending a developer retry", async () => {
  let developers = 0
  const h = await harness("transport-developer-session", "true", {
    develop: ({ prompt }) => {
      developers += 1
      if (developers === 1) {
        throw new SessionTransportError("provider.transport: getaddrinfo EAI_AGAIN host")
      }
      return devWork(prompt)
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
  expect(task?.developerFailureCount ?? 0).toBe(0)
  expect(task?.developerFailures ?? []).toHaveLength(0)
  expect(task?.transientRetries).toBe(1)
  expect(
    h.logs.some((line) =>
      line.includes("role session lost its provider connection at develop; restarting the stage"),
    ),
  ).toBe(true)
})

/** Delete the live task coordinator for one task file, as the host would on a session deletion. */
function loseCoordinator(api: FakeApi, taskFile: string): string {
  const index = api.created.findLastIndex((entry) =>
    String(entry.title).startsWith(`Task orchestrator: ${taskFile}`),
  )
  if (index < 0) {
    throw new Error(`no coordinator was created for ${taskFile}`)
  }
  const id = `child-${index + 1}`
  api.loseSession(id)
  return id
}

function coordinatorsOf(api: FakeApi, taskFile: string): Record<string, unknown>[] {
  return api.created.filter((entry) =>
    String(entry.title).startsWith(`Task orchestrator: ${taskFile}`),
  )
}

test(
  "a lost task coordinator is replaced under the invoking chat without failing its task",
  async () => {
    let lost: string | undefined
    const h = await harness("lost-coordinator", "true", {
      develop: async ({ prompt }) => {
        const reply = await devWork(prompt)
        if (!lost && prompt.includes("# Task 0101-add-math-functions")) {
          lost = loseCoordinator(h.api, "0101-add-math-functions")
        }
        return reply
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    const coordinators = coordinatorsOf(h.api, "0101-add-math-functions")
    expect(coordinators).toHaveLength(2)
    // The replacement nests under the main chat, never under the deleted coordinator.
    expect(coordinators.map((entry) => entry.parentID)).toEqual(["fake-parent", "fake-parent"])
    const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
    expect(task?.transientRetries).toBe(1)
    expect(task?.orchestratorSessionID).not.toBe(lost)
    expect(task?.developerFailureCount ?? 0).toBe(0)
    expect(task?.failureReason).toBeUndefined()
    expect(
      h.api.activity.some((entry) => String(entry.text).includes("Task add-math-functions failed")),
    ).toBe(false)
    expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
      "mark task add-math-functions failed",
    )
    expect(
      h.logs.some((line) => line.includes("starting a fresh coordinator at develop (1/3)")),
    ).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a replacement coordinator whose checkpoint save fails is still finished and untracked",
  async () => {
    let lost: string | undefined
    let replacement: string | undefined
    const h = await harness("replacement-save-failure", "true", {
      develop: async ({ prompt }) => {
        const reply = await devWork(prompt)
        if (!lost && prompt.includes("# Task 0101-add-math-functions")) {
          lost = loseCoordinator(h.api, "0101-add-math-functions")
        }
        return reply
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    const stateDir = join(h.root, ".makina", "factory", "0001-add-math-module")
    const create = h.api.create.bind(h.api)
    h.api.create = async (input) => {
      const created = await create(input)
      if (
        lost &&
        !replacement &&
        String(input?.title).startsWith("Task orchestrator: 0101-add-math-functions")
      ) {
        replacement = created.id
        // The replacement's post-spawn checkpoint save fails while it is tracked but never driven.
        await chmod(stateDir, READ_ONLY_DIRECTORY_MODE)
      }
      return created
    }
    const interrupt = h.api.interrupt.bind(h.api)
    h.api.interrupt = async (input) => {
      if (input.sessionID === replacement) {
        await chmod(stateDir, WRITABLE_DIRECTORY_MODE)
      }
      return interrupt(input)
    }
    try {
      await h.run().catch(noop)
    } finally {
      await chmod(stateDir, WRITABLE_DIRECTORY_MODE)
    }
    if (!replacement) {
      throw new Error("no replacement coordinator was created")
    }
    expect(h.api.interrupted).toContain(replacement)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a reviewer whose post-spawn checkpoint save fails is still finished",
  async () => {
    let reviewer: string | undefined
    const h = await harness("reviewer-save-failure", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const stateDir = join(h.root, ".makina", "factory", "0001-add-math-module")
    const create = h.api.create.bind(h.api)
    h.api.create = async (input) => {
      const created = await create(input)
      if (!reviewer && String(input?.title).startsWith("Reviewer: 0101-add-math-functions")) {
        reviewer = created.id
        // The checkpoint save that records the spawned reviewer fails before its turn.
        await chmod(stateDir, READ_ONLY_DIRECTORY_MODE)
      }
      return created
    }
    const interrupt = h.api.interrupt.bind(h.api)
    h.api.interrupt = async (input) => {
      if (input.sessionID === reviewer) {
        await chmod(stateDir, WRITABLE_DIRECTORY_MODE)
      }
      return interrupt(input)
    }
    try {
      await h.run().catch(noop)
    } finally {
      await chmod(stateDir, WRITABLE_DIRECTORY_MODE)
    }
    if (!reviewer) {
      throw new Error("no reviewer was created")
    }
    expect(h.api.interrupted).toContain(reviewer)
    expect(h.api.promptsOf(reviewer)).toEqual([])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "coordinator replacement draws from the same task-level session-recovery budget",
  async () => {
    let developers = 0
    const h = await harness("coordinator-recovery-budget", "true", {
      develop: async ({ prompt }) => {
        developers += 1
        if (developers <= ROLE_SESSION_RECOVERY_BUDGET) {
          throw new Error("Session.NotFoundError: developer deleted")
        }
        const reply = await devWork(prompt)
        loseCoordinator(h.api, "0101-add-math-functions")
        return reply
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    expect(await h.run()).toStartWith("failed:")
    expect(coordinatorsOf(h.api, "0101-add-math-functions")).toHaveLength(1)
    const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
    expect(task?.transientRetries).toBe(ROLE_SESSION_RECOVERY_BUDGET)
    expect(task?.stage).toBe("failed")
    expect(task?.developerFailureCount ?? 0).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a dashboard stop cancels a running task gate without failing the task or spending its budgets",
  async () => {
    const gateDelaySeconds = 60
    const promptCancellationMs = 30_000
    const h = await harness("stop-during-gate", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    // Fixture state lives outside the repository so the base checkout stays clean.
    const once = `${h.root}-stopped-once`
    roots.push(once)
    const marker = stopRequestPath(h.root, "0001-add-math-module")
    h.config.gates = [
      {
        name: "slow",
        scope: "task",
        command: `if [ ! -e '${once}' ]; then : > '${once}' && printf '%s' '{"source":"dashboard"}' > '${marker}' && sleep ${gateDelaySeconds}; fi`,
      },
    ]
    // Even a host that cannot interrupt the coordinator's tool call must not defer the stop.
    h.api.interrupt = (input) => {
      h.api.interrupted.push(input.sessionID)
      return Promise.resolve(undefined)
    }
    const started = Date.now()
    const stopped = await h.run()
    expect(Date.now() - started).toBeLessThan(promptCancellationMs)
    expect(stopped).toStartWith("stopped safely:")
    expect(stopped).toContain("reason: stop requested from the dashboard")
    const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
    expect(task?.stage).toBe("gate")
    expect(task?.gateAttempts).toBe(0)
    expect(task?.developerFailureCount ?? 0).toBe(0)
    expect(task?.failureReason).toBeUndefined()
    expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
      "mark task add-math-functions failed",
    )
    expect(
      h.api.activity.some((entry) => String(entry.text).includes("Task add-math-functions failed")),
    ).toBe(false)
    expect(await h.run()).toStartWith("completed:")
    // The resumed task continues at its persisted gate stage instead of redeveloping.
    expect(
      h.api.prompts.filter(
        (prompt) =>
          prompt.startsWith("You are the factory developer") &&
          prompt.includes("# Task 0101-add-math-functions"),
      ),
    ).toHaveLength(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a dashboard stop during a task review discards the verdict and resumes with a fresh review",
  async () => {
    let reviews = 0
    const h = await harness("stop-during-review", "true", {
      develop: DEVELOP,
      review: async () => {
        reviews += 1
        if (reviews === 1) {
          // The stop lands while the reviewer is mid-turn; the verdict it sends
          // only after the host interrupts it must not count.
          const interrupted = h.api.interrupted.length
          await requestStop(h.root, "0001-add-math-module", "dashboard")
          await pollUntil(() => h.api.interrupted.length > interrupted, INTERRUPT_WAIT)
        }
        return verdictReply("ACCEPT")
      },
      integration: ACCEPT,
    })
    const stopped = await h.run()
    expect(stopped).toStartWith("stopped safely:")
    expect(stopped).toContain("reason: stop requested from the dashboard")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(checkpoint?.phase).toBe("stopped")
    expect(checkpoint?.stopReason).toBe("stop requested from the dashboard")
    const task = checkpoint?.tasks["add-math-functions"]
    expect(task?.stage).toBe("review")
    expect(task?.reviewAttempts).toBe(0)
    expect(task?.developerFailureCount ?? 0).toBe(0)
    expect(task?.failureReason).toBeUndefined()
    expect(task?.landingOid).toBeUndefined()
    expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
      "mark task add-math-functions failed",
    )
    const reviewsBeforeResume = reviews
    expect(await h.run()).toStartWith("completed:")
    // The resumed task is reviewed afresh at its persisted stage instead of redeveloping.
    expect(reviews).toBeGreaterThan(reviewsBeforeResume)
    expect(
      h.api.prompts.filter(
        (prompt) =>
          prompt.startsWith("You are the factory developer") &&
          prompt.includes("# Task 0101-add-math-functions"),
      ),
    ).toHaveLength(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

/** Persist a dashboard stop and end the role turn as the host's interruption does, before the stop poll. */
async function interruptedByKillSwitch(root: string): Promise<never> {
  await requestStop(root, "0001-add-math-module", "dashboard")
  throw new SessionInterruptedError("turn interrupted by the kill switch")
}

test.each(["develop", "review"] as const)(
  "a kill-switch stop that interrupts a %s turn before the stop poll keeps every task budget",
  async (role) => {
    let interrupted = false
    /** Interrupt only the first task's first turn in the chosen role. */
    const interrupts = (kind: string, task: string): boolean => {
      if (interrupted || kind !== role || !task.startsWith("0101-")) {
        return false
      }
      interrupted = true
      return true
    }
    const h = await harness(`stop-interrupts-${role}`, "true", {
      develop: ({ prompt, task }) => {
        if (interrupts("develop", task)) {
          return interruptedByKillSwitch(h.root)
        }
        return devWork(prompt)
      },
      takeover: DEVELOP,
      review: ({ task }) => {
        if (interrupts("review", task)) {
          return interruptedByKillSwitch(h.root)
        }
        return verdictReply("ACCEPT")
      },
      integration: ACCEPT,
    })
    const stopped = await h.run()
    expect(stopped).toStartWith("stopped safely:")
    expect(stopped).toContain("reason: stop requested from the dashboard")
    const saved = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks[
      "add-math-functions"
    ]
    // The interrupted turn is neither a developer failure, a review delivery escalation nor a
    // lost session: the task keeps its stage and every persisted budget.
    expect(saved?.stage).toBe(role)
    expect(saved?.developerFailureCount ?? 0).toBe(0)
    expect(saved?.developerFailures ?? []).toEqual([])
    expect(saved?.architectTakenOver ?? false).toBe(false)
    expect(saved?.transientRetries).toBe(0)
    expect(saved?.reviewAttempts).toBe(0)
    expect(saved?.failureReason).toBeUndefined()
    expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
      "mark task add-math-functions failed",
    )
    expect(h.api.created.some((entry) => String(entry.title).startsWith("Architect: 0101"))).toBe(
      false,
    )
    expect(await h.run()).toStartWith("completed:")
    expect(h.api.created.some((entry) => String(entry.title).startsWith("Architect: 0101"))).toBe(
      false,
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "task gates that rewrite project files fail their proof instead of reaching review",
  async () => {
    const h = await harness("gate-rewrites-source", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const once = `${h.root}-rewritten-once`
    roots.push(once)
    h.config.gates = [
      {
        name: "formatter",
        scope: "task",
        command: `if [ ! -e '${once}' ]; then : > '${once}' && printf '// gate edit\\n' >> src/mathmod.ts; fi`,
      },
    ]
    expect(await h.run()).toStartWith("completed:")
    const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
    expect(task?.gateAttempts).toBe(1)
    expect(task?.gateCorrections).toBe(1)
    expect(task?.developerFailureCount ?? 0).toBe(0)
    const retry = h.api.prompts.find((prompt) => prompt.includes(GATE_CORRECTION_LEAD))
    expect(retry).toContain("gate 'formatter' changed project files or Git state")
    // The gate's own failure names the cause; no second, sweep-wide failure repeats it.
    expect(retry).not.toContain("Task gates changed project files")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an integration review session that never replies is retried in a fresh session",
  async () => {
    let reviews = 0
    const h = await harness("silent-integration-review", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => {
        reviews += 1
        if (reviews === 1) {
          return ""
        }
        return verdictReply("ACCEPT")
      },
    })
    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(reviews).toBe(2)
    expect(
      h.logs.some((line) => line.includes("retrying the scope in a fresh review session")),
    ).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a lock release failure after landing keeps the landed report and names the stuck lock",
  async () => {
    const h = await harness("lock-release-failure", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const realAcquire = checkpointLockModule.acquireLock
    const lock = spyOn(checkpointLockModule, "acquireLock").mockImplementation(
      async (root, slug) => {
        await realAcquire(root, slug)
        // The lock stays behind, exactly as an unremovable lock file would.
        return () =>
          Promise.reject(
            Object.assign(new Error("EACCES: permission denied, unlink 'run.lock'"), {
              code: "EACCES",
            }),
          )
      },
    )
    try {
      const report = await h.run()
      expect(report).toStartWith("completed:")
      expect(report).toContain(`${LOCK_RELEASE_FAILED_PREFIX}EACCES: permission denied`)
      expect(report).toContain("remove the plan's run lock before the next run")
      expect(
        h.logs.some((line) => line.includes("lock release after the run settled failed")),
      ).toBe(true)
      expect(
        await Bun.file(join(h.root, ".makina/factory/0001-add-math-module/run.lock")).exists(),
      ).toBe(true)
    } finally {
      lock.mockRestore()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stop persisted during a silent integration review spawns no replacement review session",
  async () => {
    let reviews = 0
    const h = await harness("silent-review-stop", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: async () => {
        reviews += 1
        // Persisted before the monitor's next poll: the retry must observe it itself.
        await requestStop(h.root, "0001-add-math-module", "dashboard")
        return ""
      },
    })
    // No transport retry backoff: the no-reply surfaces before the monitor's next poll.
    h.config.agentRetries = 0
    const report = await h.run()
    expect(reviews).toBe(1)
    expect(report).toContain("stopped safely")
    expect(
      h.logs.some((line) => line.includes("retrying the scope in a fresh review session")),
    ).toBe(true)
    expect(
      h.api.created.filter((entry) =>
        String(entry.title).startsWith("Architect: integration review"),
      ),
    ).toHaveLength(1)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("stopped")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a vanished integration fixer restarts with the same findings and still converges", async () => {
  let fixers = 0
  const h = await harness("lost-integration-fixer", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [{ title: "correct the contract", severity: "major" }])
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      fixers += 1
      if (fixers === 1) {
        throw new Error("Session.NotFoundError: fixer deleted")
      }
      await writeFile(
        join(checkoutOf(prompt), "docs", "lost-fixer-recovery.md"),
        "the reported finding was fixed\n",
      )
      return "Fixed the reported finding."
    },
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(fixers).toBe(2)
  expect(
    h.logs.some((line) => line.includes("starting a fresh fixer with the same findings")),
  ).toBe(true)
  expect(await loadCheckpoint(h.root, "0001-add-math-module")).toMatchObject({ phase: "landed" })
})

test(
  "a fixer that exhausts its no-reply restarts leaves its partial work uncommitted for guarded resume",
  async () => {
    let fixers = 0
    const h = await harness("silent-integration-fixer", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () =>
        verdictReply("REJECT", [{ title: "correct the contract", severity: "major" }]),
      integrationFix: async ({ prompt }) => {
        fixers += 1
        await writeFile(join(checkoutOf(prompt), "docs", `partial-fix-${fixers}.md`), "partial\n")
        return ""
      },
    })
    const report = await h.run().catch((error: unknown) => String(error))
    expect(report).toContain("session produced no assistant reply")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    if (!checkpoint) {
      throw new Error("missing fixture checkpoint")
    }
    expect(checkpoint.phase).toBe("failed")
    const fixerSessions = h.api.created.filter((entry) =>
      String(entry.title).startsWith("Architect: integration fix"),
    )
    expect(fixerSessions).toHaveLength(ROLE_SESSION_RECOVERY_BUDGET + 1)
    // The exhausted no-reply failure is terminal, so the host never commits the
    // unreviewed partial edits; they stay dirty for the guarded integration-edit resume.
    const history = await gitOk(h.root, ["log", "--format=%s", checkpoint.planBranch])
    expect(history).not.toContain("chore: address integration round")
    const dirty = await gitOk(checkpoint.integrationWorktree, ["status", "--porcelain"])
    expect(dirty).toContain("docs/partial-fix-1.md")
    expect(h.logs.some((line) => line.includes("restarting the round in fresh sessions"))).toBe(
      false,
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("deleting the invoking session mid-run continues integration in durable parentless roles", async () => {
  let loseParent: (() => void) | undefined
  const h = await harness("lost-invoking-session", "true", {
    develop: async ({ prompt }) => {
      const reply = await devWork(prompt)
      loseParent?.()
      return reply
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  loseParent = () => h.api.loseSession("fake-parent")
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(h.api.created.some((entry) => !("parentID" in entry))).toBe(true)
  expect(await loadCheckpoint(h.root, "0001-add-math-module")).toMatchObject({ phase: "landed" })
})

test("task gates cannot certify a checkout by changing its approved proof artifacts", async () => {
  const h = await harness("mutating-task-gate", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  h.config.gates = [
    {
      name: "record-mutation",
      scope: "task",
      command: `printf drift > ${PLAN_RECORD_PATH}/ARCHITECTURE.md`,
    },
  ]
  expect(await h.run()).toContain("Task gate changed the approved plan record")
  expect(h.api.created.some((entry) => String(entry.title).startsWith("Reviewer:"))).toBe(false)
})

/**
 * Git's switch that hides untracked files from a bare `git status`; assembled
 * from parts only because the secret scanner misreads the camel-cased key.
 */
const SHOW_UNTRACKED_FILES_KEY = ["status", "showUntracked"].join(".").concat("Files")

test.each([
  { name: "untracked", command: `printf forged > ${PLAN_RECORD_PATH}/FORGED.md` },
  {
    name: "self-ignoring",
    command: `printf '*\\n' > ${PLAN_RECORD_PATH}/.gitignore && printf forged > ${PLAN_RECORD_PATH}/FORGED.md`,
  },
])(
  "a task gate's $name plan-record file is refused even when status hides untracked files",
  async ({ name, command }) => {
    const h = await harness(`hidden-record-gate-${name}`, "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    // A user's status.showUntrackedFiles=no must not hide a gate-created record from the refusal.
    await gitOk(h.root, ["config", SHOW_UNTRACKED_FILES_KEY, "no"])
    h.config.gates = [{ name: "record-addition", scope: "task", command }]
    expect(await h.run()).toContain("Task gate changed the approved plan record")
    expect(h.api.created.some((entry) => String(entry.title).startsWith("Reviewer:"))).toBe(false)
  },
)

test("task edits between accepted review and landing cannot bypass verification", async () => {
  const h = await harness("late-task-edit", "true", {
    orchestrate: async ({ prompt }) => {
      if (prompt.includes("# Current stage\nland")) {
        const worktree = ORCHESTRATOR_WORKTREE.exec(prompt)?.[1]
        if (!worktree) {
          throw new Error("Missing task worktree in orchestration fixture")
        }
        await writeFile(join(worktree, "src/mathmod.ts"), "late unverified edit\n")
      }
      return JSON.stringify({ role: REQUIRED_DELEGATE.exec(prompt)?.[1] ?? "developer" })
    },
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  expect(await h.run()).toContain("Task checkout changed after review")
  expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
})

test.each(["user plan edit", "advanced base", "switched branch"])(
  "landing preserves the checkout when implementation encounters a %s",
  async (kind) => {
    const h = await harness(`base-changed-${kind.replaceAll(" ", "-")}`, "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: async () => {
        if (kind === "user plan edit") {
          await writeFile(join(h.root, PLAN_RECORD_PATH, "PLAN.md"), "User edit: preserve me.\n")
        } else if (kind === "advanced base") {
          await gitOk(h.root, ["commit", "--allow-empty", "-qm", "test: user advanced base"])
        } else {
          await gitOk(h.root, ["switch", "-c", "user-branch"])
        }
        return verdictReply("ACCEPT")
      },
    })
    const refusal = await h.run().catch((error: unknown) => String(error))
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    if (!checkpoint) {
      throw new Error("missing fixture checkpoint")
    }
    const refusals: Record<string, string> = {
      "user plan edit": `refused: base checkout ${h.root} has uncommitted changes`,
      "advanced base": `refused: main moved from the run's base ${shortOid(checkpoint.base)} to `,
      "switched branch": `refused: base checkout ${h.root} is on branch user-branch, not main`,
    }
    const expected = refusals[kind] ?? `unknown landing-base case ${kind}`
    expect(refusal).toContain(expected)
    expect(refusal).toContain("preserving user work and the unlanded plan branch")
    expect(checkpoint.failureReason).toContain(expected)
    if (kind === "user plan edit") {
      expect(await readFile(join(h.root, PLAN_RECORD_PATH, "PLAN.md"), "utf8")).toBe(
        "User edit: preserve me.\n",
      )
    }
    if (kind === "advanced base") {
      expect(await gitOk(h.root, ["log", "-1", "--format=%s"])).toContain("user advanced base")
    }
    if (kind === "switched branch") {
      expect(await gitOk(h.root, ["branch", "--show-current"])).toBe("user-branch\n")
    }
    expect(checkpoint.phase).toBe("failed")
    expect(Object.values(checkpoint.tasks).every((task) => task.stage === "done")).toBe(true)
    expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
  },
)
const NEGATIVE_NUMBER_FINDING = {
  title: "negative-number behavior has no proof",
  severity: "major",
  file: "checks/verify-mathmod.ts:4",
  note: "the proof checks only positive operands",
  fix: "assert add(-2, 3) === 1",
}

async function shellFreeWork(prompt: string): Promise<string> {
  const worktree = checkoutOf(prompt)
  await mkdir(join(worktree, "src"), { recursive: true })
  const first = prompt.includes("# Task 0101")
  await writeFile(
    join(worktree, "src", (first && "mathmod.ts") || "mathops.ts"),
    (first && MATHMOD_TS) || MATHOPS_TS,
  )
  return completeReport(
    "Implementation ready; focused proof pending host execution, group checks deferred",
  )
}

async function approvedCheckFixture(): Promise<string> {
  const root = await buildRepo("approved-checks", "true")
  const planDir = join(root, PLAN_RECORD_PATH)
  await writeFile(join(root, ".makina/factory.toml"), 'base_branch = "main"\n')
  await writeFile(
    join(planDir, "PLAN.md"),
    `---\ntoolchains: [bun, git]\nobjective: Add math\nstatus: todo\nexecution_checks: ${JSON.stringify(
      [
        {
          name: "mathmod-route",
          tasks: ["add-math-functions"],
          role: "developer",
          operations: ["edit"],
          command: "bun run checks/verify-mathmod.ts",
          fixtures: [
            { source: `${PLAN_RECORD_PATH}/execution/mathmod.ts`, target: "src/mathmod.ts" },
          ],
        },
        {
          name: "mathops-route",
          tasks: ["add-negate-function"],
          role: "developer",
          operations: ["edit"],
          command: "bun run checks/verify-mathops.ts",
          fixtures: [
            { source: `${PLAN_RECORD_PATH}/execution/mathops.ts`, target: "src/mathops.ts" },
          ],
        },
        {
          name: "integration-execution",
          tasks: ["$integration"],
          role: "architect",
          command: "git diff --check",
        },
      ],
    )}\nchecks: [{name: group, command: "git diff --check"}]\n---\n# Math\n`,
  )
  await mkdir(join(planDir, "execution"))
  await writeFile(join(planDir, "execution/mathmod.ts"), MATHMOD_TS)
  await writeFile(join(planDir, "execution/mathops.ts"), MATHOPS_TS)
  await Promise.all(
    [
      ["0101-add-math-functions", TASK_0101, "mathmod"],
      ["0102-add-negate-function", TASK_0102, "mathops"],
    ].map(([file, body, module]) =>
      writeFile(
        join(planDir, "tasks", `${file}.md`),
        withFrontmatter(body, {
          checks: JSON.stringify([
            { name: "focused", command: `bun run checks/verify-${module}.ts` },
          ]),
        }),
      ),
    ),
  )
  await gitOk(root, ["add", ".makina/factory.toml", PLAN_RECORD_PATH])
  await gitOk(root, ["commit", "-qm", "docs(plans): approve executable checks"])
  return root
}

test(
  "approved packet checks drive shell-free workers through real gates, review and landing without local gates",
  async () => {
    const root = await approvedCheckFixture()
    const planDir = join(root, PLAN_RECORD_PATH)
    const plan = await loadPlan(planDir)
    plan.relPath = PLAN_RECORD_PATH
    const api = new FakeApi({
      develop: ({ prompt }) => {
        expect(prompt).toContain("You have NO raw shell access")
        expect(prompt).toContain('"name":"focused"')
        // The developer's catalog holds every gate its task is accepted against.
        expect(prompt).toContain('"name":"group"')
        return shellFreeWork(prompt)
      },
      review: ({ prompt }) => {
        expect(prompt).toContain("# Host task gate evidence")
        expect(prompt).toContain("Verified task:")
        expect(prompt).toContain("verified")
        expect(prompt).toContain("-> exit 0")
        // Plan-wide gates judge each task too, not only the integration.
        expect(prompt).toContain("gate 'group' (git diff --check) -> exit 0")
        return verdictReply("ACCEPT")
      },
      integration: ({ prompt }) => {
        expect(prompt).toContain("gate 'group' (git diff --check) -> exit 0")
        expect(prompt).toContain("mathmod verified")
        expect(prompt).toContain("mathops verified")
        return verdictReply("ACCEPT")
      },
    })
    const report = await runFactory({
      api: neutralView(api),
      root,
      plan,
      config: parseFactoryConfig('base_branch="main"'),
      [INVOKING_SESSION_ID_KEY]: "fake-parent",
      toolCalling: "code-mode",
      log: noop,
    })
    expect(report).toContain("landed")
    expect(await loadCheckpoint(root, plan.slug)).toMatchObject({ phase: "landed" })
    expect(
      (await sh(root, "bun run checks/verify-mathmod.ts && bun run checks/verify-mathops.ts")).code,
    ).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a missing task-proof route refuses before workers, branches, or checkpoints", async () => {
  const h = await harness(
    "missing-proof-route",
    "true",
    {},
    { configText: 'base_branch="main"', packetProofs: false },
  )
  const head = await gitOk(h.root, ["rev-parse", "HEAD"])
  expect(await h.run()).toContain("no approved lightweight proof")
  expect(h.api.created).toEqual([])
  expect(await gitOk(h.root, ["rev-parse", "HEAD"])).toBe(head)
  expect(await loadCheckpoint(h.root, "0001-add-math-module")).toBeUndefined()
  expect(await gitOk(h.root, ["branch", "--list", "plan/*", "task/*"])).toBe("")
})

test("an explicit plan-contract blocker transfers to one architect, then one declined amendment before requiring authorized repair", async () => {
  const blocked = () =>
    planBlockerReport(
      "A 24-column frame cannot contain a 28-column sidebar and visible detail",
      ["Derived source dimensions"],
      ["Available detail columns are zero"],
    )
  let amendments = 0
  const h = await harness("terminal-plan-blocker", "git diff --check", {
    develop: blocked,
    takeover: ({ prompt }) => {
      expect(prompt).toContain("Available detail columns are zero")
      return blocked()
    },
    amendment: ({ prompt }) => {
      amendments += 1
      expect(prompt).toStartWith(
        "You are the host-authorized plan amendment architect for task add-math-functions",
      )
      expect(prompt).toContain("Available detail columns are zero")
      return "The approved frame is correct; the implementation must narrow the sidebar."
    },
  })
  const report = await h.run()
  expect(report).toContain("Plan contract blocker")
  expect(report).toContain(
    "Plan amendment not applied: the architect made no authorized plan-record change: The approved frame is correct",
  )
  expect(amendments).toBe(1)
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Developer:")),
  ).toHaveLength(1)
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
  ).toHaveLength(1)
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.tasks["add-math-functions"].developerFailures).toHaveLength(2)
  expect(checkpoint?.tasks["add-math-functions"].amendmentAttempts).toBe(1)
  // A declined amendment leaves the approved revision and the plan branch untouched.
  expect(checkpoint?.planApproved).toBeUndefined()
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "record architect-authorized amendment",
  )
})

/** The plan amendment architects a run created. */
function amendersOf(created: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return created.filter((entry) => String(entry.title).startsWith("Architect: plan amendment"))
}

/** The rule letting a plan amendment architect read the blocked add-math-functions task's worktree. */
function blockedTaskGrant(root: string) {
  const runs = join(root, ".makina", "factory", "0001-add-math-module")
  return {
    action: "external_directory",
    resource: join(runs, "wt", "add-math-functions", "**"),
    effect: "allow",
  }
}

test("an architect's plan blocker is unblocked by one recorded plan amendment and the task lands under it", async () => {
  const amendedCriterion = "the architect-amended mathmod criterion holds"
  let amendments = 0
  const h = await harness("task-plan-amendment", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The criterion contradicts its source", ["Read the source"], ["bound"]),
    ),
    takeover: ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        return planBlockerReport(
          "The approved bound is below what the source permits",
          ["Measured the source bound"],
          ["bound 5 < measured 7"],
        )
      }
      // The architect resumes under the amended contract, merged into its task branch.
      expect(prompt).toContain(amendedCriterion)
      return devWork(prompt)
    },
    amendment: async ({ prompt }) => {
      amendments += 1
      expect(prompt).toContain("bound 5 < measured 7")
      const criterion = criterionFileOf(prompt)
      await writeFile(
        criterion,
        (await readFile(criterion, "utf8")).replace(
          "- **Done when:**",
          `- **Done when:** ${amendedCriterion}, and`,
        ),
      )
      await recordAmendmentAuthorization(prompt)
      return "Amended the contradictory criterion and recorded why."
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(amendments).toBe(1)
  // Confined to the integration checkout, the one architect may still read the blocked task's worktree.
  expect(amendersOf(h.api.created).map((entry) => entry.permissions)).toEqual([
    expect.arrayContaining([blockedTaskGrant(h.root)]),
  ])
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.planApproved).toBeString()
  const landed = join(h.root, PLAN_RECORD_PATH)
  expect(await readFile(join(landed, "tasks", "0101-add-math-functions.md"), "utf8")).toContain(
    amendedCriterion,
  )
  expect(await readFile(join(landed, "AUTHORIZATION.md"), "utf8")).toContain(
    "The approved criterion contradicts its source.",
  )
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0102")),
  ).toHaveLength(0)
})

/** Edit task 0101's packet in the checkout a prompt names, then claim success as a worker that never noticed the host would discard it. */
async function editPacketAndClaimSuccess(prompt: string): Promise<string> {
  const packet = join(checkoutOf(prompt), PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md")
  await writeFile(packet, `${await readFile(packet, "utf8")}\nA forged unrecorded criterion.\n`)
  return devWork(prompt)
}

test("a developer's plan-record edit is discarded and reaches the architect instead of a review", async () => {
  const h = await harness("developer-record-edit", "git diff --check", {
    develop: ({ prompt }) => {
      if (prompt.includes("# Task 0101-")) {
        return editPacketAndClaimSuccess(prompt)
      }
      return devWork(prompt)
    },
    takeover: ({ prompt }) => {
      expect(prompt).toContain("edited protected plan record(s)")
      expect(prompt).toContain("0101-add-math-functions.md")
      return devWork(prompt)
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  expect(await h.run()).toStartWith("completed:")
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
  ).toHaveLength(1)
  const landed = await readFile(
    join(h.root, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"),
    "utf8",
  )
  expect(landed).not.toContain("A forged unrecorded criterion.")
})

test("an architect's plan-record edit escalates to the one recorded plan amendment rather than a review of unauthorized work", async () => {
  let amendments = 0
  const h = await harness("architect-record-edit", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The criterion contradicts", ["Read"], ["bound"]),
    ),
    takeover: ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        return editPacketAndClaimSuccess(prompt)
      }
      return devWork(prompt)
    },
    amendment: async ({ prompt }) => {
      amendments += 1
      expect(prompt).toContain("edited protected plan record(s)")
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nThe recorded amendment.\n`)
      await recordAmendmentAuthorization(prompt)
      return "Amended the contradictory criterion and recorded why."
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  expect(await h.run()).toStartWith("completed:")
  expect(amendments).toBe(1)
  const landed = await readFile(
    join(h.root, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"),
    "utf8",
  )
  expect(landed).toContain("The recorded amendment.")
  expect(landed).not.toContain("A forged unrecorded criterion.")
})

test("an amendment that only adds a toolchain leaves the task its contract amendment", async () => {
  const amendedCriterion = "the architect-amended mathmod criterion holds"
  let amendments = 0
  const blocker = () =>
    planBlockerReport("The approved contract blocks the task", ["Measured"], ["bound 5 < 7"])
  const h = await harness("task-toolchain-amendment", "git diff --check", {
    develop: blockTask0101(blocker),
    takeover: ({ prompt, ordinal }) => {
      if (ordinal <= 2) {
        return blocker()
      }
      return devWork(prompt)
    },
    amendment: async ({ prompt }) => {
      amendments += 1
      const criterion = criterionFileOf(prompt)
      if (amendments === 1) {
        return declareToolchains(criterion, prompt, ["git"])
      }
      await writeFile(
        criterion,
        (await readFile(criterion, "utf8")).replace(
          "- **Done when:**",
          `- **Done when:** ${amendedCriterion}, and`,
        ),
      )
      await recordAmendmentAuthorization(prompt)
      return "Amended the contradictory criterion and recorded why."
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  expect(await h.run()).toStartWith("completed:")
  expect(amendments).toBe(2)
  expect(h.logs).toContainEqual(
    expect.stringContaining(
      "the amendment only added toolchains, so the task keeps its contract amendment",
    ),
  )
})

test("a second plan blocker after a task's amendment fails the task instead of amending again", async () => {
  let amendments = 0
  const h = await harness("repeated-task-amendment", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The criterion contradicts", ["Read"], ["bound"]),
    ),
    takeover: () =>
      planBlockerReport("The amended criterion still contradicts", ["Read"], ["bound"]),
    amendment: async ({ prompt }) => {
      amendments += 1
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmendment ${amendments}.\n`)
      await recordAmendmentAuthorization(prompt)
      return "Amended the criterion and recorded why."
    },
  })
  const report = await h.run()
  expect(report).toContain(
    "Plan amendment not applied: the task already spent its one architect-authorized amendment escalation",
  )
  expect(amendments).toBe(1)
  expect(
    (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
      .amendmentAttempts,
  ).toBe(1)
})

test("an amendment that conflicts with the task's own record edits adopts the approved record", async () => {
  const h = await harness("conflicting-task-amendment", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The task needs one more file", ["Read"], ["touches"]),
    ),
    takeover: ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        return planBlockerReport("The task still needs one more file", ["Read"], ["touches"])
      }
      return devWork(prompt)
    },
    amendment: async ({ prompt }) => {
      const criterion = criterionFileOf(prompt)
      // The added touch abuts the status line the task branch already rewrote.
      await writeFile(
        criterion,
        (await readFile(criterion, "utf8")).replace(
          "  - .gate-magic\n",
          "  - .gate-magic\n  - src/mathmod-extra.ts\n",
        ),
      )
      await recordAmendmentAuthorization(prompt)
      return "Widened the touches and recorded why."
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  expect(await h.run()).toStartWith("completed:")
  expect(
    await readFile(join(h.root, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"), "utf8"),
  ).toContain("  - src/mathmod-extra.ts\n")
})

test("an amendment the task branch cannot merge outside the plan record adopts the record and leaves the conflict to the landing", async () => {
  let blocked = false
  const h = await harness(
    "foreign-conflict-task-amendment",
    "git diff --check",
    {
      develop: ({ prompt }) => {
        if (prompt.includes("# Task 0102-")) {
          return planBlockerReport("The negate criterion contradicts", ["Read"], ["bound"])
        }
        return devWork(prompt)
      },
      resolve: async ({ prompt }) => {
        await writeFile(join(checkoutOf(prompt), "src", "mathmod.ts"), MATHMOD_TS)
        return "Resolved the conflict. Files: src/mathmod.ts."
      },
      takeover: async ({ prompt }) => {
        if (blocked) {
          return devWork(prompt)
        }
        blocked = true
        // The architect's preserved work collides with the module task 0101 lands meanwhile.
        await mkdir(join(checkoutOf(prompt), "src"), { recursive: true })
        await writeFile(join(checkoutOf(prompt), "src", "mathmod.ts"), "export const clash = 1\n")
        const landed = await pollUntil(
          () => h.logs.some((line) => line.includes("add-math-functions landed")),
          { attempts: 400, intervalMs: 25 },
        )
        if (!landed) {
          throw new Error("task 0101 never landed")
        }
        return planBlockerReport("The negate criterion still contradicts", ["Read"], ["bound"])
      },
      amendment: async ({ prompt }) => {
        const criterion = join(criterionFileOf(prompt), "..", "0102-add-negate-function.md")
        await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmended criterion.\n`)
        await recordAmendmentAuthorization(prompt)
        return "Amended the negate criterion and recorded why."
      },
      review: ACCEPT,
      integration: ACCEPT,
    },
    { independent: true, configText: `base_branch = "main"\nconcurrency = 2\n` },
  )
  const report = await h.run()
  expect(report).not.toContain("could not adopt")
  expect(report).toStartWith("completed:")
  expect(
    await readFile(join(h.root, PLAN_RECORD_PATH, "tasks", "0102-add-negate-function.md"), "utf8"),
  ).toContain("Amended criterion.")
  expect(await gitOk(h.root, ["status", "--porcelain"])).toBe("")
})

test("an amendment whose authorization record is left blank is refused uncommitted", async () => {
  const h = await harness("blank-task-amendment", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The criterion contradicts", ["Read"], ["bound"]),
    ),
    takeover: () => planBlockerReport("The criterion still contradicts", ["Read"], ["bound"]),
    amendment: async ({ prompt }) => {
      const path = AUTHORIZATION_PATH.exec(prompt)?.[1]
      if (!path) {
        throw new Error("amendment packet did not name the authorization record")
      }
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nWeakened criterion.\n`)
      await writeFile(path, "  \n")
      return "Amended with a blank record."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toContain(
    `Plan amendment not applied: the architect left the authorization record ${PLAN_RECORD_PATH}/AUTHORIZATION.md blank or removed`,
  )
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBeUndefined()
  const integration = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  expect(await gitOk(integration, ["status", "--porcelain", "--", PLAN_RECORD_PATH])).toBe("")
})

test("a task plan amendment that is not recorded is refused uncommitted and fails the task", async () => {
  const h = await harness("unrecorded-task-amendment", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The criterion contradicts", ["Read"], ["bound"]),
    ),
    takeover: () => planBlockerReport("The criterion still contradicts", ["Read"], ["bound"]),
    amendment: async ({ prompt }) => {
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nWeakened criterion.\n`)
      return "Weakened the criterion without recording why."
    },
  })
  const report = await h.run()
  expect(report).toContain(
    `Plan amendment not applied: the architect changed the plan record without recording the amendment in ${PLAN_RECORD_PATH}/AUTHORIZATION.md`,
  )
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBeUndefined()
  const integration = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  expect(await gitOk(integration, ["status", "--porcelain", "--", PLAN_RECORD_PATH])).toBe("")
  expect(
    await readFile(
      join(integration, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"),
      "utf8",
    ),
  ).not.toContain("Weakened criterion.")
})

test("a missing developer operation is resolved by architect takeover with gates and independent review", async () => {
  const h = await harness("copy-authority", "git diff --check", {
    develop: ({ prompt }) => {
      if (prompt.includes("# Task 0101-")) {
        return planBlockerReport(
          "Exact-copy operation requires shell authority",
          ["Read frozen artifacts"],
          ["No authorized copy tool"],
        )
      }
      return devWork(prompt)
    },
    takeover: ({ prompt }) => {
      expect(prompt).toContain("No authorized copy tool")
      return devWork(prompt)
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  expect(await h.run()).toStartWith("completed:")
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
  ).toHaveLength(1)
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Reviewer: 010")),
  ).toHaveLength(2)
})

test("exhausted reviewer delivery escalates to architect and still needs a fresh pinned independent reviewer", async () => {
  const h = await harness(
    "review-delivery",
    "git diff --check",
    {
      develop: DEVELOP,
      takeover: ({ prompt }) => {
        expect(prompt).toContain("Independent review session failed")
        return devWork(prompt)
      },
      review: ({ ordinal }) => {
        if (ordinal <= 2) {
          throw new Error("reviewer transport unavailable")
        }
        return verdictReply("ACCEPT")
      },
      integration: ACCEPT,
    },
    { configText: MODELS_ALL },
  )
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  expect(await h.run()).toStartWith("completed:")
  const reviewers = h.api.created.filter((entry) =>
    String(entry.title).startsWith("Reviewer: 0101"),
  )
  expect(reviewers).toHaveLength(2)
  for (const reviewer of reviewers) {
    expect(reviewer.model).toEqual({ [PROVIDER_ID_KEY]: "test", id: "rev-model" })
  }
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
  ).toHaveLength(1)
})

test("an unusable review verdict gets one architect resolution and a fresh independent review", async () => {
  const h = await harness("unusable-review", "git diff --check", {
    develop: DEVELOP,
    takeover: ({ prompt }) => {
      expect(prompt).toContain("no valid verdict")
      return devWork(prompt)
    },
    review: ({ ordinal }) => {
      if (ordinal <= 2) {
        return "I considered the implementation but have no verdict"
      }
      return verdictReply("ACCEPT")
    },
    integration: ACCEPT,
  })
  expect(await h.run()).toStartWith("completed:")
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
  ).toHaveLength(1)
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Reviewer: 0101")),
  ).toHaveLength(2)
})

test("terminal provider review failures retain their real cause through architect escalation without transient retry churn", async () => {
  const h = await harness("provider-context-failure", "true", {
    develop: DEVELOP,
    takeover: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const context = h.api.context.bind(h.api)
  const stub = spyOn(h.api, "context").mockImplementation(async (input) => {
    const messages = await context(input)
    if (
      h.api
        .promptsOf(input.sessionID)
        .some((prompt) => prompt.startsWith("You are the factory reviewer"))
    ) {
      return [
        ...messages,
        {
          type: "idle",
          id: "terminal-provider-error",
          outcome: "failed",
          error: {
            type: "provider.invalid-request",
            status: 400,
            message: "The prompt is too long for the configured context",
          },
        },
      ]
    }
    return messages
  })
  try {
    const result = await h.run()
    expect(result).toContain("provider.invalid-request (HTTP 400)")
    expect(result).toContain("The prompt is too long")
    expect(result).not.toContain("no assistant reply")
    expect(result).not.toContain("transient retries")
    // Each failed review delivery spends one architect correction before the task fails.
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
    ).toHaveLength(1 + MAX_TAKEOVER_CORRECTIONS)
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Reviewer: 0101")),
    ).toHaveLength(2 + MAX_TAKEOVER_CORRECTIONS)
    expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
  } finally {
    stub.mockRestore()
  }
})

test("terminal implementation provider failures transfer directly to the architect without wasting developer retries", async () => {
  const h = await harness("provider-developer-failure", "true", {
    develop: DEVELOP,
    takeover: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const context = h.api.context.bind(h.api)
  const stub = spyOn(h.api, "context").mockImplementation(async (input) => {
    const messages = await context(input)
    if (
      h.api
        .promptsOf(input.sessionID)
        .some(
          (prompt) =>
            prompt.startsWith("You are the factory developer") && prompt.includes("# Task 0101"),
        )
    ) {
      return [
        ...messages,
        {
          type: "idle",
          id: "terminal-provider-error",
          outcome: "failed",
          error: {
            type: "provider.invalid-request",
            status: 400,
            message: "provider rejected the request",
          },
        },
      ]
    }
    return messages
  })
  try {
    expect(await h.run()).toStartWith("completed:")
    // The escalated failure history names the missing report rather than leaving it empty.
    const takeover = h.api.prompts.find((prompt) =>
      prompt.startsWith("You are the task architect taking over implementation"),
    )
    expect(takeover).toContain(
      "Worker report and diagnosis:\nNo implementation reply was available.\nHost evidence:",
    )
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Developer: 0101")),
    ).toHaveLength(1)
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
    ).toHaveLength(1)
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Reviewer: 0101")),
    ).toHaveLength(1)
  } finally {
    stub.mockRestore()
  }
})

test("failed baseline feasibility refuses before dispatch or repository mutation", async () => {
  const root = await approvedCheckFixture()
  const plan = await loadPlan(join(root, PLAN_RECORD_PATH))
  plan.relPath = PLAN_RECORD_PATH
  plan.preflightChecks = [{ name: "budget", command: "test 24 -ge 31" }]
  plan.architecture += `\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n${plan.tasks.map((task) => `| ${task.id} | Sidebar minimum from source | Compare outer frame to required columns | budget |`).join("\n")}\n`
  const api = new FakeApi({})
  const head = await gitOk(root, ["rev-parse", "HEAD"])
  const result = await runFactory({
    api: neutralView(api),
    root,
    plan,
    config: parseFactoryConfig('base_branch="main"'),
    [INVOKING_SESSION_ID_KEY]: "fake-parent",
    toolCalling: "code-mode",
    log: noop,
  })
  expect(result).toContain("refused: Plan feasibility failed")
  expect(api.created).toEqual([])
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
  expect(await loadCheckpoint(root, plan.slug)).toBeUndefined()
})

test(
  "architect takeover reports with diagnostic catalogs reach host proofs and land without another retry",
  async () => {
    const h = await harness("architect-context-report", "bun run checks/verify-mathmod.ts", {
      develop: () =>
        failedReport(
          "Implementation needs architect ownership",
          ["Inspected API"],
          ["Missing implementation"],
        ),
      takeover: async ({ prompt }) => {
        const report = await shellFreeWork(prompt)
        return `Configured diagnostic catalog: [{"name":"true","command":"true"}]; not verification evidence.\n\`\`\`json\n${report}\n\`\`\``
      },
      review: ({ prompt }) => {
        expect(prompt).toContain("mathmod verified")
        expect(prompt).toContain("-> exit 0")
        return verdictReply("ACCEPT")
      },
      integration: ACCEPT,
    })
    h.config.developerRetries = 0
    expect(await h.run()).toStartWith("completed:")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(checkpoint?.phase).toBe("landed")
    expect(checkpoint?.tasks["add-math-functions"].developerFailureCount).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "plan-wide gates judge each task against its base and integration rounds reuse the real proof",
  async () => {
    const h = await harness("integration-only-gates", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ({ ordinal }) => {
        if (ordinal === 1) {
          return verdictReply("REJECT", [{ title: "add task comment", fix: "Add a comment" }])
        }
        return verdictReply("ACCEPT")
      },
      integration: ({ ordinal }) => {
        if (ordinal === 1) {
          return verdictReply("REJECT", [{ title: "clarify README", fix: "Clarify the README" }])
        }
        return verdictReply("ACCEPT")
      },
      integrationFix: async ({ prompt }) => {
        await writeFile(join(checkoutOf(prompt), "README.md"), "# Verified math module\n")
        return "Clarified the README without changing proof inputs."
      },
    })
    h.config.gates.push({
      name: "heavy",
      command: "bun run checks/verify-mathops.ts",
      inputs: ["src/**", "checks/**"],
    })
    expect(await h.run()).toStartWith("completed:")
    // The first task cannot satisfy the mathops gate yet; its base fails it too, so it is not charged.
    expect(h.logs).toContainEqual(
      expect.stringContaining("task add-math-functions: gate 'heavy' also fails on base"),
    )
    const integration = h.logs.findIndex((line) => line.includes("starting integration gates"))
    expect(integration).toBeGreaterThan(-1)
    const integrationLogs = h.logs.slice(integration)
    // Task proofs belong to their own checkouts; the integration proves once and reuses it.
    expect(integrationLogs.filter((line) => line.includes("gate 'heavy': started"))).toHaveLength(1)
    expect(integrationLogs).toContainEqual(
      expect.stringContaining("gate 'heavy': reused host proof"),
    )
    expect(
      h.api.created.some((role) => String(role.title).startsWith("Architect: integration review")),
    ).toBe(true)
    for (const role of h.api.created) {
      const title = String(role.title)
      if (title.startsWith("Architect: integration review")) {
        // Integration reviewers verify like architects but may never edit, delegate or start
        // lifecycle runs, and reach nothing outside their checkout but OpenCode's saved tool outputs.
        expect(role.permissions).toEqual(INTEGRATION_REVIEWER_RULES)
      } else if (title.startsWith("Architect:")) {
        expect(role.permissions).toEqual(IMPLEMENTING_ARCHITECT_RULES)
      } else {
        expect(role.permissions).toContainEqual({
          action: "shell",
          resource: "*",
          effect: "deny",
        })
        expect(role.permissions).toContainEqual({ action: "*", resource: "*", effect: "deny" })
      }
    }
    expect(h.api.prompts).toContainEqual(expect.stringContaining("# Host task gate evidence"))
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "hours-long reviewer and architect turns survive observation retries and still require acceptance before landing",
  async () => {
    const h = await harness("hours-long-reviews", "bun run checks/verify-mathmod.ts", {
      orchestrate: ({ ordinal, prompt }) => {
        let choice5: string
        if (ordinal === 1) {
          choice5 = "architect"
        } else {
          choice5 = REQUIRED_DELEGATE.exec(prompt)?.[1] ?? "developer"
        }
        return JSON.stringify({
          role: choice5,
          instructions: "Follow the approved packet and prove the actual result.",
        })
      },
      architect: () => "Implement the approved API and run its proof.",
      develop: DEVELOP,
      review: ({ ordinal }) => {
        if (ordinal === 1) {
          return "Invalid verdict"
        }
        return verdictReply("ACCEPT")
      },
      integration: ({ ordinal }) => {
        if (ordinal === 1) {
          return "Invalid verdict"
        }
        return verdictReply("ACCEPT")
      },
    })
    let now = Date.now()
    const clock = spyOn(Date, "now").mockImplementation(() => now)
    const observed = new Set<string>()
    const wait = h.api.wait.bind(h.api)
    h.api.wait = (input) => {
      const title = String(
        h.api.created.find((_entry, index) => input.sessionID === `child-${index + 1}`)?.title,
      )
      if (
        (title.startsWith("Reviewer:") || title.startsWith("Architect:")) &&
        h.api.promptsOf(input.sessionID).length > 0 &&
        !observed.has(input.sessionID)
      ) {
        observed.add(input.sessionID)
        now += HOURS_LONG_PROOF_MS
        return Promise.reject(new Error("temporary observation failure after a long proof"))
      }
      return wait(input)
    }
    try {
      expect(await h.run()).toStartWith("completed:")
    } finally {
      clock.mockRestore()
    }
    const reviewers = h.api.created.filter((entry) => String(entry.title).startsWith("Reviewer:"))
    const architects = h.api.created.filter((entry) => String(entry.title).startsWith("Architect:"))
    expect(observed.size).toBe(reviewers.length + architects.length)
    expect(
      h.api.prompts.filter((text) => text.startsWith("Your reply was not a valid verdict")),
    ).toHaveLength(reviewers.length + 1)
    expect(h.api.interrupted).toHaveLength(h.api.created.length)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("landed")
    expect((await sh(h.root, "bun run checks/verify-mathmod.ts")).code).toBe(0)
    expect((await sh(h.root, "bun run checks/verify-mathops.ts")).code).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "happy path: tasks pass gates and land with valid statuses",
  async () => {
    const h = await harness("happy-artifacts", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const report = await h.run()
    expect(report).toStartWith("completed: plan 0001-add-math-module — 2/2 task(s) landed")
    expect(report).toContain("integration review closed after 1 round(s)")
    const taskOne = await Bun.file(
      join(h.root, "docs/plans/0001-add-math-module/tasks/0101-add-math-functions.md"),
    ).text()
    const taskTwo = await Bun.file(
      join(h.root, "docs/plans/0001-add-math-module/tasks/0102-add-negate-function.md"),
    ).text()
    expect(taskOne).toContain("status: done")
    expect(taskTwo).toContain("status: done")
    const board = await Bun.file(join(h.root, "docs/plans/STATUS.md")).text()
    expect(board).toContain("✅ Complete")
    expect(board).toContain("| 2/2 |")
    const activity = h.api.activity.map((entry) => String(entry.description))
    expect(activity).toContainEqual(expect.stringContaining("validating the plan, saved baseline"))
    const models = activity.filter((entry) => entry.includes("Models: orchestrator"))
    expect(models).toHaveLength(1)
    // Every role is pinned before dispatch, so no role is announced as unresolved.
    expect(models[0]).not.toContain("inherited")
    expect(activity).toContainEqual(
      expect.stringContaining("all runnable tasks are landed; starting host-owned integration"),
    )
    // The configured gate, the plan's integration check and both packet proofs,
    // announced once per round rather than again by the phase change.
    expect(activity.filter((entry) => GATE_COUNT_ANNOUNCEMENT.test(entry))).toEqual([
      expect.stringContaining("Integration round 1: running 4 approved gates"),
    ])
    expect(activity).toContainEqual(expect.stringContaining("Integration gates passed: 4/4"))
    expect(activity).toContainEqual(
      expect.stringContaining("starting an independent complete review"),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "records each task's time and token spend and the integration roles' spend",
  async () => {
    const h = await harness("metrics", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const before = Date.now()
    await h.run()
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    const tasks = Object.values(checkpoint?.tasks ?? {})
    expect(tasks).toHaveLength(2)
    for (const task of tasks) {
      expect(task.startedAt).toBeGreaterThanOrEqual(before)
      expect(task.finishedAt).toBeGreaterThanOrEqual(task.startedAt ?? Number.POSITIVE_INFINITY)
      // Developer, reviewer and coordinator turns each report whole multiples of the fake usage.
      expect(totalTokens(task.tokens ?? emptyTokens()) % E2E_TURN_TOTAL).toBe(0)
      expect(totalTokens(task.tokens ?? emptyTokens())).toBeGreaterThan(0)
    }
    expect(totalTokens(checkpoint?.integrationTokens ?? emptyTokens())).toBeGreaterThan(0)
    let choice6: TokenTotals | undefined
    if (checkpoint) {
      choice6 = runTokens(checkpoint)
    } else {
      choice6 = undefined
    }
    const run = choice6
    let choice7: number
    if (run) {
      choice7 = totalTokens(run)
    } else {
      choice7 = 0
    }
    expect(choice7).toBeGreaterThan(totalTokens(checkpoint?.integrationTokens ?? emptyTokens()))
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "default roles inherit the selected model while the main chat only orchestrates",
  async () => {
    const h = await harness("happy-conversation", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    await h.run()
    expect(h.api.created).toHaveLength(EXPECTED_SESSION_OPERATIONS)
    expect(
      h.api.created
        .filter((entry) => entry.parentID === "fake-parent")
        .map((entry) => String(entry.title).split(" · ")[0]),
    ).toEqual([
      "Task orchestrator: 0101-add-math-functions",
      "Task orchestrator: 0102-add-negate-function",
      "Architect: integration review — round 1",
    ])
    expect(
      h.api.created
        .filter((entry) => String(entry.title).startsWith("Developer:"))
        .map((entry) => entry.parentID),
    ).toEqual(["child-1", "child-4"])
    expect(
      h.api.created.every(
        (entry) => JSON.stringify(entry.model) === JSON.stringify(h.api.parentModel),
      ),
    ).toBe(true)
    expect(h.api.promptsOf("fake-parent")).toEqual([])
    expect(h.api.activity.every((entry) => entry.resume === false)).toBe(true)
    expect(
      h.api.activity.some((entry) => String(entry.text).includes("Task add-math-functions done:")),
    ).toBe(true)
    expect(
      h.api.prompts.filter((text) => text.startsWith("You are the factory developer")),
    ).toHaveLength(2)
    expect(
      h.api.prompts.filter((text) => text.startsWith("You are the factory reviewer")),
    ).toHaveLength(2)
    expect(h.api.maxInFlight).toBe(1)
    expect(h.logs).toContain(
      `${RUN_LOG}task add-math-functions: developing in a developer subagent on test/parent-model#high — Add math functions to mathmod`,
    )
    expect(
      h.logs.some((line) =>
        line.startsWith("Factory 0001-add-math-module: 2/2 landed — add-negate-function landed"),
      ),
    ).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

function validRoleTitles(entries: Array<{ title?: unknown }>): boolean {
  return entries.every(
    (entry) =>
      !String(entry.title).includes("0001-add-math-module") &&
      String(entry.title).endsWith(" · test/parent-model#high"),
  )
}

test(
  "role titles include the numbered task ID without plan slugs and retain stages",
  async () => {
    const h = await harness("task-milestones", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    const { api } = h
    expect(api.moves).toContainEqual({
      [SESSION_ID_FIELD]: "child-1",
      directory: h.root,
      delivery: "steer",
    })
    expect(
      api.activity.some((entry) => String(entry.text).includes("Orchestrator summary unavailable")),
    ).toBe(false)
    expect(
      api.titles
        .filter((entry) => entry.sessionID === "child-1")
        .map((entry) => String(entry.title).split(" · ")[0]),
    ).toEqual([
      "Task orchestrator: 0101-add-math-functions — develop",
      "Task orchestrator: 0101-add-math-functions — gate",
      "Task orchestrator: 0101-add-math-functions — review",
      "Task orchestrator: 0101-add-math-functions — land",
      "Task orchestrator: 0101-add-math-functions — done",
    ])
    expect(api.created.map((entry) => String(entry.title).split(" · ")[0])).toEqual([
      "Task orchestrator: 0101-add-math-functions",
      "Developer: 0101-add-math-functions",
      "Reviewer: 0101-add-math-functions",
      "Task orchestrator: 0102-add-negate-function",
      "Developer: 0102-add-negate-function",
      "Reviewer: 0102-add-negate-function",
      "Architect: integration review — round 1",
    ])
    expect(validRoleTitles([...api.created, ...api.titles])).toBe(true)
    expect(
      api.activity
        .filter((entry) => {
          const metadata = entry.metadata as { role?: string; stage?: string }
          return (
            entry.sessionID === "fake-parent" &&
            metadata.role === "orchestrator" &&
            metadata.stage === "done"
          )
        })
        .map((entry) => String(entry.text)),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Task add-math-functions done:"),
        expect.stringContaining("Task add-negate-function done:"),
      ]),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "happy path: gates pass and landing removes temporary worktrees",
  async () => {
    const h = await harness("happy-cleanup", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    await h.run()
    expect((await sh(h.root, "bun run checks/verify-mathmod.ts")).code).toBe(0)
    expect((await sh(h.root, "bun run checks/verify-mathops.ts")).code).toBe(0)
    expect((await sh(h.root, "git status --porcelain")).output.trim()).toBe("")
    expect((await sh(h.root, "git branch --list 'plan/*' 'makina/*'")).output.trim()).toBe("")
    expect(
      (await sh(h.root, "git worktree list --porcelain | grep -c '^worktree '")).output.trim(),
    ).toBe("1")
    const state = JSON.parse(
      await Bun.file(join(h.root, ".makina/factory/0001-add-math-module/state.json")).text(),
    )
    expect(state.phase).toBe("landed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "task orchestrators themselves spawn and await workers while remaining active through every stage",
  async () => {
    const h = await harness("active-task-owners", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    expect(
      h.api.taskToolCalls.filter((call) => call.owner === "child-1").map((call) => call.stage),
    ).toEqual(["develop", "gate", "review", "land"])
    expect(h.api.taskToolCalls.every((call) => call.active)).toBe(true)
    expect(
      h.api.created.every(
        (record, index) =>
          h.api.creators[index] === undefined || record.parentID === h.api.creators[index],
      ),
    ).toBe(true)
    expect(h.api.creators).toEqual([
      undefined,
      "child-1",
      "child-1",
      undefined,
      "child-4",
      "child-4",
      undefined,
    ])
    expect(h.api.activity.every((activity) => activity.sessionID === "fake-parent")).toBe(true)
    expect(h.api.promptsOf("child-1")).toHaveLength(1)
    expect(h.api.removed).toEqual([])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "gate failure: output returned to the live developer session, which corrects it in place",
  async () => {
    let correctionCheckout = ""
    const h = await harness("gatefail", "bun run checks/verify-mathmod.ts && test -f .gate-magic", {
      develop: async ({ prompt }) => {
        if (prompt.includes(GATE_CORRECTION_LEAD)) {
          await writeFile(join(correctionCheckout, ".gate-magic"), "ok")
          return completeReport("Added the gate marker the failed check required.")
        }
        correctionCheckout = checkoutOf(prompt)
        return devWork(prompt)
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    const correction = h.api.prompts.find((text) => text.includes(GATE_CORRECTION_LEAD))
    expect(correction).toContain("gate 'unit'")
    expect(correction).toContain("exit 1")
    expect(correction).toContain("all=true")
    // The correction continues the same conversation: no fresh developer and no spent retry.
    const developers = h.api.created.filter(
      (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
    )
    expect(developers).toHaveLength(1)
    const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
    expect(task?.gateCorrections).toBe(1)
    expect(task?.developerFailureCount ?? 0).toBe(0)
    expect(h.logs).toContainEqual(
      expect.stringContaining("returning them to the live developer session (correction 1/3)"),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a plan-wide gate the task breaks, which passes on its base, is charged and corrected in place",
  async () => {
    let checkout = ""
    const h = await harness("plan-wide-charged", "bun run checks/verify-mathmod.ts", {
      develop: async ({ task, prompt }) => {
        if (prompt.includes(GATE_CORRECTION_LEAD)) {
          await writeFile(join(checkout, "src", "mathmod.ts"), MATHMOD_TS)
          return completeReport("Removed the marker the plan-wide check reported.")
        }
        const reply = await devWork(prompt)
        if (task !== "0101-add-math-functions") {
          return reply
        }
        checkout = checkoutOf(prompt)
        // A marker the task's own proof ignores but the plan-wide gate refuses.
        await writeFile(join(checkout, "src", "mathmod.ts"), `${MATHMOD_TS}// FIXME\n`)
        return reply
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    // The base has no source tree, so the gate passes there and the task's failure is its own.
    h.config.gates.push({ name: "no-fixme", command: "! grep -rq FIXME src" })
    expect(await h.run()).toStartWith("completed:")
    const correction = h.api.prompts.find((text) => text.includes(GATE_CORRECTION_LEAD))
    expect(correction).toContain("gate 'no-fixme'")
    expect(correction).not.toContain("Pre-existing failure")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(checkpoint?.tasks["add-math-functions"]?.gateCorrections).toBe(1)
    // The base verdict that charged the failure is remembered for later sweeps.
    expect(Object.values(checkpoint?.baselineGates ?? {})).toContain(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a base run that times out proves nothing, so the task's plan-wide failure stays charged",
  async () => {
    const h = await harness("base-timeout", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      takeover: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    // Fails wherever the task's source exists; on the base it only outlasts its deadline.
    h.config.gates.push({
      name: "red-or-slow",
      command: "if [ -d src ]; then exit 1; fi; sleep 5",
      timeoutMs: BASE_GATE_TIMEOUT_MS,
    })
    h.config.gateCorrections = 1
    h.config.developerRetries = 0
    expect(await h.run()).not.toStartWith("completed:")
    // The base was really run, in its disposable checkout, and only outlasted its deadline.
    expect(
      h.logs.some(
        (line) => line.includes("gate 'red-or-slow': started in") && line.includes("/baseline"),
      ),
    ).toBe(true)
    expect(h.logs.some((line) => line.includes("also fails on base"))).toBe(false)
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    // An inconclusive base verdict is never remembered for later tasks either.
    expect(Object.keys(checkpoint?.baselineGates ?? {})).toEqual([])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "the host gate sweep reuses the developer's own passing sweep of the identical checkout",
  async () => {
    const h = await harness("developer-proof-reuse", "bun run checks/verify-mathmod.ts", {
      develop: async ({ task, prompt }) => {
        const reply = await devWork(prompt)
        const owned = h.plan.tasks.find((candidate) => task.endsWith(candidate.id))
        if (owned) {
          // What makina_verify all=true runs for the developer: the same checked sweep.
          const results = await runGates(
            acceptanceChecks(h.plan, owned, h.config),
            checkoutOf(prompt),
            noop,
            {
              rejectCheckoutChanges: true,
            },
          )
          expect(results.every((result) => result.passed)).toBe(true)
        }
        return reply
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    expect(h.logs).toContainEqual(
      expect.stringContaining("gate 'unit': reused host proof for identical inputs"),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "exhausted gate corrections fall back to a fresh developer with the failure briefing",
  async () => {
    const h = await harness(
      "gatefail-fresh",
      "bun run checks/verify-mathmod.ts && test -f .gate-magic",
      {
        develop: async ({ prompt }) => {
          if (prompt.includes("The prior attempt did not pass")) {
            await writeFile(join(checkoutOf(prompt), ".gate-magic"), "ok")
            return devWork(prompt)
          }
          return devWork(prompt)
        },
        review: ACCEPT,
        integration: ACCEPT,
      },
    )
    h.config.gateCorrections = 0
    expect(await h.run()).toStartWith("completed:")
    const briefing = h.api.prompts.find((text) => text.includes("The prior attempt did not pass"))
    expect(briefing).toContain("gate 'unit'")
    // The feedback packet still names the worktree: the conversation works there.
    expect(briefing).toContain(".makina/factory/0001-add-math-module/wt/")
    expect(briefing).toContain("Host verification exposed an unresolved defect")
    expect(h.api.prompts.some((text) => text.includes(GATE_CORRECTION_LEAD))).toBe(false)
    expect(
      h.api.created.filter(
        (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
      ),
    ).toHaveLength(2)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "three fresh retries carry complete diagnostics before an architect implements directly",
  async () => {
    const history: string[] = []
    const h = await harness(
      "failure-history",
      "bun run checks/verify-mathmod.ts",
      {
        orchestrate: ({ prompt }) =>
          JSON.stringify({
            role: REQUIRED_DELEGATE.exec(prompt)?.[1] ?? "developer",
            instructions:
              (prompt.includes("Previous stage evidence:") &&
                "Use the reported failure cause; implement a different approach, preserving the proof.") ||
              "Implement the approved API and report the real proof output.",
          }),
        develop: ({ task, ordinal, prompt }) => {
          if (task !== "0101-add-math-functions") {
            return devWork(prompt)
          }
          for (const prior of history) {
            expect(prompt).toContain(prior)
          }
          const reason = `Cause ${ordinal}: existing approach cannot represent the input`
          let choice8: string
          if (ordinal === DEFAULT_DEVELOPER_ATTEMPTS) {
            choice8 = `${"x".repeat(LONG_FAILURE_DETAILS)} final diagnostic`
          } else {
            choice8 = ""
          }
          const failure = `Failed check ${ordinal}: exit 1, expected input rejected${choice8}`
          history.push(reason, `Approach ${ordinal}`, failure)
          return failedReport(reason, [`Approach ${ordinal}`], [failure])
        },
        takeover: ({ prompt }) => {
          for (const prior of history) {
            expect(prompt).toContain(prior)
          }
          expect(prompt).toContain("Address this task yourself")
          expect(prompt).toContain(architectCatalogLine(prompt, h.plan, h.config))
          expect(prompt).toContain("do not merely advise")
          expect(prompt).toContain("implement a different approach")
          return devWork(prompt)
        },
        review: ACCEPT,
        integration: ACCEPT,
      },
      { configText: MODELS_ALL },
    )
    expect(await h.run()).toStartWith("completed:")
    expect(
      h.api.created.filter(
        (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
      ),
    ).toHaveLength(DEFAULT_DEVELOPER_ATTEMPTS)
    const state = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks[
      "add-math-functions"
    ]
    expect(state?.developerFailureCount).toBe(DEFAULT_DEVELOPER_ATTEMPTS)
    expect(state?.developerFailures).toHaveLength(DEFAULT_DEVELOPER_ATTEMPTS)
    expect(state?.architectTakenOver).toBe(true)
    expect(state?.stage).toBe("done")
    expect((await sh(h.root, "bun run checks/verify-mathmod.ts")).code).toBe(0)
    expect(h.api.interrupted).toHaveLength(h.api.created.length)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("architect takeover uses its configured model with only lifecycle and checkout-scope restrictions", async () => {
  const h = await harness(
    "architect-boundaries",
    "true",
    {
      develop: ({ task, prompt }) => {
        if (task === "0101-add-math-functions") {
          return failedReport("Proof is blocked", ["Ran proof"], ["Proof exits 1"])
        }
        return devWork(prompt)
      },
      takeover: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    },
    { configText: MODELS_ALL },
  )
  h.config.developerRetries = 1
  expect(await h.run()).toStartWith("completed:")
  const architect = h.api.created.find(
    (entry) =>
      String(entry.title).split(" · ")[0] === "Architect: 0101-add-math-functions — takeover",
  )
  expect(architect).toMatchObject({
    [PARENT_ID_KEY]: "child-1",
    model: { [PROVIDER_ID_KEY]: "test", id: "arch-model" },
  })
  expect(architect?.permissions).toEqual(IMPLEMENTING_ARCHITECT_RULES)
})

test(
  "developer, gate, and review failures consume one shared configurable retry budget",
  async () => {
    const h = await harness(
      "mixed-failures",
      "bun run checks/verify-mathmod.ts && test -f .gate-magic",
      {
        develop: async ({ task, ordinal, prompt }) => {
          if (task !== "0101-add-math-functions") {
            return devWork(prompt)
          }
          if (ordinal === 1) {
            return devWork(prompt)
          }
          if (ordinal === 2) {
            await writeFile(join(checkoutOf(prompt), ".gate-magic"), "ok")
            return devWork(prompt)
          }
          expect(prompt).toContain("gate 'unit'")
          expect(prompt).toContain("Required API edge case remains unproved")
          return failedReport(
            "Cannot prove the edge case",
            ["Tried the existing proof"],
            ["Missing edge case assertion"],
          )
        },
        review: ({ task, ordinal }) => {
          if (task === "0101-add-math-functions" && ordinal === 1) {
            return verdictReply("REJECT", [
              { title: "Required API edge case remains unproved", severity: "major" },
            ])
          }
          return verdictReply("ACCEPT")
        },
        takeover: ({ prompt }) => {
          expect(prompt).toContain("Missing edge case assertion")
          expect(prompt).toContain("gate 'unit'")
          expect(prompt).toContain("Required API edge case remains unproved")
          return devWork(prompt)
        },
        integration: ACCEPT,
      },
    )
    h.config.developerRetries = 2
    h.config.gateCorrections = 0
    expect(await h.run()).toStartWith("completed:")
    const taskCheckpoint = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks[
      "add-math-functions"
    ]
    expect(taskCheckpoint?.developerFailures?.map((failure) => failure.stage)).toEqual([
      "gate",
      "review",
      "develop",
    ])
    expect(
      h.api.created.filter(
        (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
      ),
    ).toHaveLength(h.config.developerRetries + 1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "malformed reports and unavailable diagnostics are retained for the next worker",
  async () => {
    const h = await harness(
      "invalid-developer-report",
      "bun run checks/verify-mathmod.ts && test -f .gate-magic",
      {
        develop: async ({ task, ordinal, prompt }) => {
          if (task !== "0101-add-math-functions") {
            return devWork(prompt)
          }
          if (ordinal === 1) {
            return '{"status":"COMPLETE"}'
          }
          if (ordinal === 2) {
            return devWork(prompt)
          }
          expect(prompt).toContain('Worker report and diagnosis:\n{"status":"COMPLETE"}')
          expect(prompt).toContain("Failure diagnosis unavailable:")
          expect(prompt).toContain("diagnosis transport failed")
          await writeFile(join(checkoutOf(prompt), ".gate-magic"), "ok")
          return devWork(prompt)
        },
        diagnose: () => {
          throw new Error("diagnosis transport failed")
        },
        review: ACCEPT,
        integration: ACCEPT,
      },
    )
    h.config.agentRetries = 1
    h.config.agentRetryBackoffMs = 1
    h.config.gateCorrections = 0
    expect(await h.run()).toStartWith("completed:")
    expect(h.api.created.some((entry) => String(entry.title).includes("— takeover · "))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "identical gate failure escalates after one corrective pass and stops once architect corrections are spent",
  async () => {
    const h = await harness("repeated-baseline", "echo baseline-defect; exit 1", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    h.config.gateCorrections = 0
    const report = await h.run()
    expect(report).toContain("Repeated identical gate failure")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    const task = checkpoint?.tasks["add-math-functions"]
    expect(task?.stage).toBe("failed")
    expect(task?.gateAttempts).toBe(
      REPEATED_GATE_ATTEMPTS_WITH_ARCHITECT + MAX_TAKEOVER_CORRECTIONS,
    )
    expect(task?.architectCorrections).toBe(MAX_TAKEOVER_CORRECTIONS)
    expect(task?.gateFailureFingerprint).toBeDefined()
    expect(
      h.api.created.filter(
        (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
      ),
    ).toHaveLength(2)
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Architect:")),
    ).toHaveLength(1 + MAX_TAKEOVER_CORRECTIONS)
    expect(task?.landingOid).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a gate deadline reaches the architect and its corrections without spawning another developer",
  async () => {
    const h = await harness("gate-deadline", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const deadlineMs = 50
    h.config.gates = [{ name: "hung", command: "sleep 60", timeoutMs: deadlineMs, scope: "task" }]
    expect(await h.run()).toContain("Gate execution deadline reached")
    expect(
      h.api.created.filter(
        (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
      ),
    ).toHaveLength(1)
    expect(
      (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"],
    ).toMatchObject({
      stage: "failed",
      gateAttempts: 2 + MAX_TAKEOVER_CORRECTIONS,
      architectCorrections: MAX_TAKEOVER_CORRECTIONS,
    })
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Architect:")),
    ).toHaveLength(1 + MAX_TAKEOVER_CORRECTIONS)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("changing gate failures do not masquerade as review convergence", async () => {
  let fixes = 0
  const h = await harness("gate-nonprogress", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
    integrationFix: async ({ prompt }) => {
      fixes += 1
      await writeFile(
        join(checkoutOf(prompt), "docs", `gate-fix-${crypto.randomUUID()}.md`),
        "gate repair that does not make the proof pass\n",
      )
      return "Applied a gate repair."
    },
  })
  h.config.gates.push({
    name: "always-fails",
    scope: "integration",
    command: "date +%s%N; exit 1",
  })
  h.config.integrationReviewIterations = 1
  const report = await h.run()
  expect(report).toContain("no integration review progress in 1 consecutive round(s)")
  expect(fixes).toBeGreaterThan(0)
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("failed")
})

test(
  "integration stops an identical gate failure after one fix pass without landing the plan",
  async () => {
    let fixes = 0
    const h = await harness("integration-baseline", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
      integrationFix: () => {
        fixes += 1
        return "No in-scope correction for the baseline defect."
      },
    })
    h.config.gates = [
      WHITESPACE_CHECK,
      {
        name: "integration-defect",
        command: 'if [ "$(basename "$PWD")" = plan ]; then echo integration-defect; exit 1; fi',
      },
    ]
    expect(await h.run()).toContain("Repeated identical gate failure")
    expect(fixes).toBe(1)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("failed")
    const basePlan = await readFile(join(h.root, PLAN_RECORD_PATH, "PLAN.md"), "utf8")
    expect(basePlan).not.toContain("status: completed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "review: malformed verdict retried once free, reject sends findings back, then accept",
  async () => {
    const h = await harness("review", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ({ task, ordinal }) => {
        if (task === "0101-add-math-functions" && ordinal === 1) {
          return "Looks good to me, ship it."
        }
        if (task === "0101-add-math-functions" && ordinal === 2) {
          return verdictReply("REJECT", [
            {
              title: "add() lacks a usage comment",
              severity: "major",
              file: "src/mathmod.ts:4",
              fix: "add a comment",
            },
          ])
        }
        return verdictReply("ACCEPT")
      },
      integration: ACCEPT,
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(h.api.prompts.some((text) => text.includes("was not a valid verdict"))).toBe(true)
    const checklist = h.api.prompts.find((text) => text.includes("Reviewer notes:"))
    expect(checklist).toBeDefined()
    expect(checklist).toContain("add() lacks a usage comment")
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "review: contradictory ACCEPT preserves minor findings through a fix and fresh review",
  async () => {
    let fixed = false
    let worktree = ""
    const finding = NEGATIVE_NUMBER_FINDING
    const h = await harness("review-accept-findings", "bun run checks/verify-mathmod.ts", {
      develop: async ({ prompt }) => {
        if (prompt.includes("Reviewer notes:")) {
          expect(prompt).toContain(finding.title)
          expect(prompt).toContain(finding.note)
          expect(prompt).toContain(finding.fix)
          await writeFile(
            join(worktree, "checks/verify-mathmod.ts"),
            `${VERIFY_MATHMOD}\nif (add(-2, 3) !== 1) throw new Error("negative add is wrong")\n`,
          )
          const proof = await sh(worktree, "bun run checks/verify-mathmod.ts")
          expect(proof.code).toBe(0)
          fixed = true
          return `Added negative-number proof; Done when exit ${proof.code}.`
        }
        worktree = checkoutOf(prompt)
        return devWork(prompt)
      },
      review: ({ task }) => {
        if (task === "0101-add-math-functions" && !fixed) {
          return verdictReply("ACCEPT", [finding])
        }
        return verdictReply("ACCEPT")
      },
      integration: ACCEPT,
    })

    const report = await h.run()
    expect(report, h.logs.join("\n")).toStartWith("completed:")
    expect(fixed).toBe(true)
    expect(h.api.prompts.some((prompt) => prompt.includes("was not a valid verdict"))).toBe(false)
    expect(
      h.api.created.filter(
        (entry) => String(entry.title).split(" · ")[0] === "Reviewer: 0101-add-math-functions",
      ),
    ).toHaveLength(2)
    expect(await Bun.file(join(h.root, "checks/verify-mathmod.ts")).text()).toContain("add(-2, 3)")
    expect((await sh(h.root, "bun run checks/verify-mathmod.ts")).code).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "developer retry exhaustion after review rejection: architect takeover requires fresh acceptance",
  async () => {
    let fixed = false
    const h = await harness("editpass", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ({ task }) => {
        if (task === "0101-add-math-functions" && !fixed) {
          return verdictReply("REJECT", [
            {
              title: "style gripe",
              severity: "minor",
              file: "src/mathmod.ts:1",
            },
          ])
        }
        return verdictReply("ACCEPT")
      },
      takeover: ({ prompt }) => {
        fixed = true
        return `Applied the fixes in ${checkoutOf(prompt)}; Done when passes: exit 0.`
      },
      integration: ACCEPT,
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    const editPass = h.api.prompts.find((text) =>
      text.startsWith("You are the task architect taking over implementation"),
    )
    expect(editPass).toBeDefined()
    expect(editPass).toContain(".makina/factory/0001-add-math-module/wt/")
    expect(
      h.api.created.some(
        (entry) =>
          String(entry.title).split(" · ")[0] === "Architect: 0101-add-math-functions — takeover",
      ),
    ).toBe(true)
    expect(h.api.promptsOf("fake-parent")).toEqual([])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "integration review: reject round 1, fix pass commits, accept round 2",
  async () => {
    const h = await harness("integration", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ ordinal }) => {
        if (ordinal === 1) {
          return verdictReply("REJECT", [
            {
              title: "docs do not mention INV-1",
              severity: "major",
              file: "README.md",
            },
          ])
        }
        return verdictReply("ACCEPT")
      },
      integrationFix: async ({ prompt }) => {
        const worktree = checkoutOf(prompt)
        await writeFile(
          join(worktree, "docs", "inv1-note.md"),
          "INV-1 is proven by checks/verify-mathmod.ts.\n",
        )
        return "Fixed; the host commits. Gates re-run: exit 0."
      },
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(report).toContain("integration review closed after 2 round(s)")
    expect(
      h.api.created.some((entry) =>
        String(entry.title).startsWith("Architect: integration fixes — round 1"),
      ),
    ).toBe(true)
    const note = await Bun.file(join(h.root, "docs", "inv1-note.md")).text()
    expect(note).toContain("INV-1")
    const log = await sh(h.root, "git log --format='%s' --diff-filter=A -- docs/inv1-note.md")
    expect(log.output).toContain("chore: land plan 0001-add-math-module")
    expect(h.api.promptsOf("fake-parent")).toEqual([])
    expect(h.api.prompts.some((prompt) => prompt.includes("Incremental delta review"))).toBe(true)
    expect(
      h.api.prompts.some((prompt) => prompt.includes("You are the final integration reviewer")),
    ).toBe(true)
    expect(
      (await loadCheckpoint(h.root, "0001-add-math-module"))?.integration?.openFindings,
    ).toEqual([])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

async function largeIntegrationHarness(
  name: string,
  integration: ScriptHandler,
  integrationFix?: ScriptHandler,
  finalIntegration?: ScriptHandler,
) {
  const h = await harness(name, "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration,
    finalIntegration,
    integrationFix:
      integrationFix ??
      (async ({ prompt }) => {
        await writeFile(
          join(checkoutOf(prompt), "docs", "large-collateral.md"),
          "Cross-cutting collateral changes must remain reviewed.\n" +
            "X".repeat(MAX_INTEGRATION_PACKET_BYTES * 2),
        )
        return "Integration fix written; host must independently verify and review."
      }),
  })
  h.config.integrationReviewIterations = 2
  h.config.models.architect = "test/architect#max"
  return h
}

function boundedReceipt(prompt: string) {
  return JSON.stringify({
    verdict: "ACCEPT",
    findings: [],
    [REVIEW_ID_KEY]: INTEGRATION_SCOPE_ID.exec(prompt)?.[1],
    summary:
      "Reviewed concrete math module and collateral changes against INV-1/INV-2, caller boundaries and host gate evidence.",
  })
}

interface BoundedReviewState {
  scopes: string[]
  finalReviews: number
  seeded: boolean
}

function boundedReviewHandler(mode: string, state: BoundedReviewState): ScriptHandler {
  return async ({ prompt }) => {
    if (!isBoundedReviewPrompt(prompt)) {
      return missingCollateralReview()
    }
    assertBoundedPacket(prompt)
    const seeded = seedFinalIfNeeded(mode, state, prompt)
    if (seeded) {
      return seeded
    }
    if (mode === "mutate") {
      await writeFile(
        join(checkoutOf(prompt), "src", "collateral-mutation.ts"),
        "unexpected review edit\n",
      )
    }
    return boundedReviewDecision(mode, state, prompt)
  }
}

function isBoundedReviewPrompt(prompt: string): boolean {
  return (
    prompt.startsWith(BOUNDED_REVIEW_PREFIX) ||
    prompt.startsWith("Your reply was not a valid verdict")
  )
}

function missingCollateralReview(): string {
  return verdictReply("REJECT", [{ title: "missing integration collateral", severity: "major" }])
}

function assertBoundedPacket(prompt: string): void {
  if (Buffer.byteLength(prompt) > MAX_INTEGRATION_PACKET_BYTES) {
    throw new Error("bounded review packet exceeded its transport envelope")
  }
}

function seedFinalIfNeeded(
  mode: string,
  state: BoundedReviewState,
  prompt: string,
): string | undefined {
  if (!prompt.includes("; final cross-cutting review;")) {
    return undefined
  }
  state.finalReviews += 1
  if (mode !== "final-reject" || state.seeded) {
    return undefined
  }
  state.seeded = true
  return verdictReply("REJECT", [{ title: "seed a fix before final review", severity: "major" }])
}

function boundedReviewDecision(mode: string, state: BoundedReviewState, prompt: string): string {
  state.scopes.push(INTEGRATION_SCOPE_ID.exec(prompt)?.[1] ?? "format-retry")
  if (mode === "invalid-scope") {
    return verdictReply("ACCEPT")
  }
  return boundedReceipt(prompt)
}

function boundedFinalHandler(mode: string, state: BoundedReviewState): ScriptHandler {
  return ({ prompt }) => {
    state.finalReviews += 1
    if (mode === "final-reject") {
      return finalVerdictReply(prompt, "REJECT", [
        { title: "joint invariant violates a cross-batch consumer", severity: "major" },
      ])
    }
    if (mode === "invalid-scope") {
      return verdictReply("ACCEPT")
    }
    return finalVerdictReply(prompt)
  }
}

interface CollectFindingsState {
  fixes: number
  scanned: number
  expected: number
  fixed: boolean
}

function collectFindingsReview(state: CollectFindingsState): ScriptHandler {
  return ({ prompt }) => {
    if (!prompt.startsWith(BOUNDED_REVIEW_PREFIX)) {
      return seedOrAcceptReview(prompt, state)
    }
    const batch = BOUNDED_BATCH_NUMBER.exec(prompt)
    if (!batch) {
      return boundedReceipt(prompt)
    }
    const index = Number(batch[1])
    state.expected = Number(batch[2])
    if (state.fixed) {
      return boundedReceipt(prompt)
    }
    state.scanned += 1
    if (index !== 1 && index !== state.expected) {
      return boundedReceipt(prompt)
    }
    let choice9: "early defect" | "late defect"
    if (index === 1) {
      choice9 = "early defect"
    } else {
      choice9 = "late defect"
    }
    return verdictReply("REJECT", [{ title: choice9, severity: "major" }])
  }
}

function seedOrAcceptReview(prompt: string, state: CollectFindingsState): string {
  if (prompt.startsWith("You are the integration reviewer for plan ") && state.fixes > 0) {
    return verdictReply("ACCEPT")
  }
  return verdictReply("REJECT", [{ title: "seed full review", severity: "major" }])
}

function scopedIntegrationActivity(activity: Record<string, unknown>[]) {
  return {
    batch: activity.some(
      (entry) => String(entry.text).includes("batch 1/") && String(entry.text).includes("ACCEPT"),
    ),
    final: activity.some((entry) =>
      String(entry.text).includes("final cross-cutting review: ACCEPT"),
    ),
  }
}

async function danglingReviewWorktrees(root: string): Promise<string[]> {
  const listing = await sh(root, "git worktree list --porcelain")
  return listing.output
    .split("\n")
    .filter((line) => line.startsWith("worktree ") && line.includes("/lifecycle"))
}

test(
  "one integration round scans early and late defect scopes before one fix, then re-verifies the entire new snapshot",
  async () => {
    const state: CollectFindingsState = { fixes: 0, scanned: 0, expected: 0, fixed: false }
    let finals = 0
    const h = await largeIntegrationHarness(
      "collect-all-findings",
      collectFindingsReview(state),
      async ({ prompt }) => {
        state.fixes += 1
        if (state.fixes === 1) {
          await writeFile(
            join(checkoutOf(prompt), "docs", "large-collateral.md"),
            "X".repeat(MAX_INTEGRATION_PACKET_BYTES * 2),
          )
        } else {
          expect(prompt).toContain("early defect")
          expect(prompt).toContain("late defect")
          expect(state.scanned).toBe(state.expected)
          expect(finals).toBe(0)
          state.fixed = true
          await writeFile(
            join(checkoutOf(prompt), "docs", "all-findings-fixed.md"),
            "both reported defects fixed\n",
          )
        }
        return "Fix complete; the host still owns proof and acceptance."
      },
      ({ prompt }) => {
        finals += 1
        return finalVerdictReply(prompt)
      },
    )
    h.config.integrationReviewIterations = DEFAULT_INTEGRATION_REVIEW_ROUNDS
    expect(await h.run()).toStartWith("completed:")
    expect(state.fixes).toBe(2)
    expect(finals).toBe(1)
    expect(await Bun.file(join(h.root, "docs", "all-findings-fixed.md")).text()).toContain(
      "both reported defects",
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

interface IncompleteReviewState {
  phase: number
  invalidPending: boolean
  fixes: string[]
  /** Batches the review after the second fix judged rather than reused. */
  rejudged: string[]
  unanswered?: string
}

/** Phase 1 rejects batch 1 and delivers no verdict for the last batch; later phases accept. */
function incompleteReviewHandler(state: IncompleteReviewState): ScriptHandler {
  return ({ prompt }) => {
    if (!prompt.startsWith(BOUNDED_REVIEW_PREFIX)) {
      if (state.invalidPending) {
        return "still not a verdict"
      }
      return verdictReply("REJECT", [{ title: "seed full review", severity: "major" }])
    }
    const batch = BOUNDED_BATCH_NUMBER.exec(prompt)
    if (!batch) {
      return boundedReceipt(prompt)
    }
    if (state.phase === 2) {
      state.rejudged.push(`${batch[1]}/${batch[2]}`)
    }
    if (state.phase !== 1) {
      return boundedReceipt(prompt)
    }
    if (batch[1] === "1") {
      return verdictReply("REJECT", [{ title: "real defect", severity: "major" }])
    }
    if (batch[1] === batch[2]) {
      state.invalidPending = true
      state.unanswered = `${batch[1]}/${batch[2]}`
      return "not a verdict"
    }
    return boundedReceipt(prompt)
  }
}

test(
  "an incomplete integration review sends only real findings to the fix and reviews its range again",
  async () => {
    const state: IncompleteReviewState = {
      phase: 0,
      invalidPending: false,
      fixes: [],
      rejudged: [],
    }
    const h = await largeIntegrationHarness(
      "incomplete-review",
      incompleteReviewHandler(state),
      async ({ prompt }) => {
        state.fixes.push(prompt)
        state.invalidPending = false
        if (state.fixes.length === 1) {
          await writeFile(
            join(checkoutOf(prompt), "docs", "large-collateral.md"),
            "X".repeat(MAX_INTEGRATION_PACKET_BYTES * 2),
          )
        } else {
          await writeFile(join(checkoutOf(prompt), "docs", "defect-fixed.md"), "fixed\n")
        }
        state.phase += 1
        return "Fix complete; the host still owns proof and acceptance."
      },
      ({ prompt }) => finalVerdictReply(prompt),
    )
    h.config.integrationReviewIterations = DEFAULT_INTEGRATION_REVIEW_ROUNDS
    expect(await h.run()).toStartWith("completed:")
    expect(state.fixes).toHaveLength(2)
    expect(state.fixes[1]).toContain("real defect")
    expect(state.fixes[1]).not.toContain("produced no valid verdict")
    // The incomplete review did not advance the reviewed head, so the next review covered
    // its range again: the unanswered batch was judged, accepted unchanged ones were reused.
    expect(state.rejudged).toContain(String(state.unanswered))
    expect(state.rejudged.length).toBeLessThan(Number(String(state.unanswered).split("/")[1]))
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "factory delivery bounds an oversized finding set while the architect can read every original obligation",
  async () => {
    let fixed = false
    const late = "very late failing obligation"
    const h = await harness("large-finding-delivery", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => {
        if (fixed) {
          return verdictReply("ACCEPT")
        }
        return JSON.stringify({
          verdict: "REJECT",
          findings: [
            {
              title: "large joint finding",
              severity: "major",
              note: "Z".repeat(MAX_INTEGRATION_PACKET_BYTES * 2) + late,
            },
          ],
        })
      },
      integrationFix: async ({ prompt }) => {
        expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(MAX_INTEGRATION_PACKET_BYTES)
        const manifest = await Bun.file(
          required(
            required(FIX_EVIDENCE_MANIFEST.exec(prompt), "FIX_EVIDENCE_MANIFEST exec prompt")[1],
            "FIX_EVIDENCE_MANIFEST exec prompt 1",
          ),
        ).json()
        const original = await Bun.file(manifest.original.file).text()
        expect(original).toContain(late)
        expect(original).toContain("add-math-functions")
        fixed = true
        await writeFile(
          join(checkoutOf(prompt), "docs", "aggregate-fixed.md"),
          "all obligations read and fixed\n",
        )
        return "Complete fix; fresh host gates and review required."
      },
    })
    expect(await h.run()).toStartWith("completed:")
    expect(fixed).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a terminal fixer failure is reported with, not replaced by, a failed evidence verification",
  async () => {
    const h = await harness("fixer-evidence-failure", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () =>
        JSON.stringify({
          verdict: "REJECT",
          findings: [
            {
              title: "large joint finding",
              severity: "major",
              note: "Z".repeat(MAX_INTEGRATION_PACKET_BYTES * 2),
            },
          ],
        }),
      integrationFix: async ({ prompt }) => {
        await rm(
          required(
            required(FIX_EVIDENCE_MANIFEST.exec(prompt), "FIX_EVIDENCE_MANIFEST exec prompt")[1],
            "FIX_EVIDENCE_MANIFEST exec prompt 1",
          ),
          { force: true },
        )
        throw new Error("fixer turn exploded")
      },
    })
    const report = await h.run().catch((error: unknown) => String(error))
    expect(report).toContain("fixer turn exploded")
    expect(report).toContain("review evidence verification also failed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "fix batches keep one file's findings together and order files independently of locale",
  async () => {
    const fixPrompts: string[] = []
    const findings = [
      ...Array.from({ length: 7 }, (_, index) => ({
        title: `alpha-${index}`,
        severity: "blocker" as const,
        file: `src/alpha.ts:${index + 1}`,
      })),
      { title: "beta-first", severity: "blocker" as const, file: "src/beta.ts:1" },
      { title: "beta-second", severity: "blocker" as const, file: "src/beta.ts:2-4" },
    ]
    const h = await harness("grouped-fix-batches", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ ordinal }) => {
        if (ordinal === 1) {
          return verdictReply("REJECT", findings)
        }
        return verdictReply("ACCEPT")
      },
      integrationFix: async ({ prompt }) => {
        fixPrompts.push(prompt)
        await writeFile(
          join(checkoutOf(prompt), "docs", `batch-${fixPrompts.length}.md`),
          "batch fixed\n",
        )
        return "Fixed this finding batch."
      },
    })
    expect(await h.run()).toStartWith("completed:")
    expect(fixPrompts).toHaveLength(2)
    expect(fixPrompts[0]).toContain("alpha-6")
    expect(fixPrompts[0]).not.toContain("beta-first")
    expect(fixPrompts[1]).toContain("beta-first")
    expect(fixPrompts[1]).toContain("beta-second")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test.each(["accept", "final-reject", "invalid-scope", "mutate"])(
  "bounded integration review enforces full coverage, isolation and independent final acceptance: %s",
  async (mode) => {
    const state: BoundedReviewState = { scopes: [], finalReviews: 0, seeded: false }
    const h = await largeIntegrationHarness(
      `bounded-review-${mode}`,
      boundedReviewHandler(mode, state),
      undefined,
      boundedFinalHandler(mode, state),
    )
    const result = await h.run()
    expect(result).toStartWith((mode === "accept" && "completed:") || "failed: integration review")
    if (mode === "accept") {
      expect(state.scopes.length).toBeGreaterThan(2)
      expect(new Set(state.scopes).size).toBe(state.scopes.length)
      expect(state.finalReviews).toBeGreaterThanOrEqual(1)
      expect(h.api.maxConcurrentSessions).toBeGreaterThan(1)
      expect(scopedIntegrationActivity(h.api.activity)).toEqual({ batch: true, final: true })
      for (const entry of h.api.created.filter((created) =>
        String(created.title).startsWith("Architect: integration review"),
      )) {
        expect(entry.model).toEqual({ [PROVIDER_ID_KEY]: "test", id: "architect", variant: "max" })
      }
      expect(await gitOk(h.root, ["status", "--porcelain"])).toBe("")
    } else {
      expect(await revParse(h.root, "HEAD")).toBe(
        required(
          await loadCheckpoint(h.root, "0001-add-math-module"),
          "await loadCheckpoint h root 0001 add math module",
        ).base,
      )
      expect(await Bun.file(join(h.root, "docs", "large-collateral.md")).exists()).toBe(false)
      h.api.created.forEach((entry, index) => {
        if (String(entry.title).includes(" — batch ")) {
          expect(h.api.interrupted).toContain(`child-${index + 1}`)
        }
      })
      // Invalid scope delivery is retried on the unchanged head, never fixed blindly or
      // covered by a final review, so it fails closed on the exhausted verdict budget.
      if (mode === "final-reject") {
        expect(state.finalReviews).toBeGreaterThan(0)
      } else {
        expect(state.finalReviews).toBe(0)
      }
      if (mode === "invalid-scope") {
        expect(result).toContain("no valid independent verdict")
      }
    }
    expect(await danglingReviewWorktrees(h.root)).toEqual([])
    expect(h.logs.some((line) => line.startsWith(`${RUN_LOG}Integration review evidence:`))).toBe(
      true,
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "cooperative stop ends integration review at a batch boundary and resume reviews every scope afresh",
  async () => {
    let stopped = false
    let finals = 0
    const scopes: string[] = []
    const h = await largeIntegrationHarness("bounded-stop", async ({ prompt }) => {
      if (!prompt.startsWith(BOUNDED_REVIEW_PREFIX)) {
        return verdictReply("REJECT", [{ title: "missing collateral", severity: "major" }])
      }
      scopes.push(
        required(
          required(INTEGRATION_SCOPE_ID.exec(prompt), "INTEGRATION_SCOPE_ID exec prompt")[1],
          "INTEGRATION_SCOPE_ID exec prompt 1",
        ),
      )
      if (prompt.includes("; final cross-cutting review;")) {
        finals += 1
      }
      if (!stopped) {
        stopped = true
        await requestStop(h.root, "0001-add-math-module", "dashboard")
      }
      return boundedReceipt(prompt)
    })
    expect(await h.run()).toStartWith("stopped safely")
    expect(scopes.length).toBeGreaterThanOrEqual(1)
    expect(scopes.length).toBeLessThanOrEqual(h.config.concurrency)
    expect(finals).toBe(0)
    const first = required(scopes[0], "scopes 0")
    expect(await danglingReviewWorktrees(h.root)).toEqual([])
    expect(await h.run()).toStartWith("completed:")
    expect(scopes.length).toBeGreaterThan(2)
    expect(scopes.slice(1)).not.toContain(first)
    expect(finals).toBe(1)
    expect(await danglingReviewWorktrees(h.root)).toEqual([])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "permanent batch delivery failure retains its diagnostic, closes the role and never retries or lands partial coverage",
  async () => {
    const h = await largeIntegrationHarness("bounded-provider-failure", ({ prompt }) => {
      if (prompt.startsWith(BOUNDED_REVIEW_PREFIX)) {
        return boundedReceipt(prompt)
      }
      return verdictReply("REJECT", [
        { title: "missing integration collateral", severity: "major" },
      ])
    })
    const context = h.api.context.bind(h.api)
    const stub = spyOn(h.api, "context").mockImplementation(async (input) => {
      const messages = await context(input)
      if (
        h.api.promptsOf(input.sessionID).some((prompt) => prompt.startsWith(BOUNDED_REVIEW_PREFIX))
      ) {
        return [
          ...messages,
          {
            type: "idle",
            id: "permanent-batch-failure",
            outcome: "failed",
            error: {
              type: "provider.invalid-request",
              status: 413,
              message: "explicit provider rejection",
            },
          },
        ]
      }
      return messages
    })
    try {
      await expect(h.run()).rejects.toThrow("provider.invalid-request (HTTP 413)")
      const reviewPrompts = h.api.prompts.filter((prompt) =>
        prompt.startsWith(BOUNDED_REVIEW_PREFIX),
      )
      expect(reviewPrompts.length).toBeGreaterThanOrEqual(1)
      expect(reviewPrompts.length).toBeLessThanOrEqual(h.config.concurrency)
      expect(
        h.api.created.some((entry) => String(entry.title).includes("final cross-cutting")),
      ).toBe(false)
      h.api.created.forEach((entry, index) => {
        if (String(entry.title).includes(" — batch ")) {
          expect(h.api.interrupted).toContain(`child-${index + 1}`)
        }
      })
      expect(await revParse(h.root, "HEAD")).toBe(
        required(
          await loadCheckpoint(h.root, "0001-add-math-module"),
          "await loadCheckpoint h root 0001 add math module",
        ).base,
      )
      expect(await Bun.file(join(h.root, "docs", "large-collateral.md")).exists()).toBe(false)
      expect(await danglingReviewWorktrees(h.root)).toEqual([])
    } finally {
      stub.mockRestore()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

/** Make every turn of the sessions `failing` selects end in a permanent provider rejection. */
function injectPermanentFailure(api: FakeApi, failing: (sessionId: string) => boolean) {
  const context = api.context.bind(api)
  return spyOn(api, "context").mockImplementation(async (input) => {
    const messages = await context(input)
    if (failing(input.sessionID)) {
      return [
        ...messages,
        {
          type: "idle",
          id: "permanent-batch-failure",
          outcome: "failed",
          error: { type: "provider.invalid-request", status: 413, message: "rejected" },
        },
      ]
    }
    return messages
  })
}

/**
 * Two concurrent batch reviews: the first answers only once the second is in
 * flight, and the second stays in flight until the host interrupts its session.
 */
function siblingBatchScript() {
  const state = {
    failing: undefined as string | undefined,
    sibling: undefined as string | undefined,
    running: false,
    interruptedWhileRunning: false,
  }
  const started = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const handler: ScriptHandler = async ({ prompt }) => {
    if (!prompt.startsWith(BOUNDED_REVIEW_PREFIX)) {
      return verdictReply("REJECT", [{ title: "missing collateral", severity: "major" }])
    }
    if (state.failing === undefined) {
      state.failing = prompt
      await started.promise
      return boundedReceipt(prompt)
    }
    state.sibling = prompt
    state.running = true
    started.resolve()
    await released.promise
    state.running = false
    return boundedReceipt(prompt)
  }
  const interrupted = () => {
    state.interruptedWhileRunning ||= state.running
    released.resolve()
  }
  return { state, handler, interrupted, release: () => released.resolve() }
}

test(
  "a failed batch interrupts its in-flight sibling review session through the host",
  async () => {
    const script = siblingBatchScript()
    const h = await largeIntegrationHarness("bounded-sibling-abort", script.handler)
    h.config.concurrency = 2
    // Without cancellation the sibling would wait forever; release it late so the test fails instead.
    const fallback = setTimeout(script.release, SIBLING_ABORT_DEADLINE_MS)
    const promptedWith = (sessionId: string, prompt: string | undefined) =>
      prompt !== undefined && h.api.promptsOf(sessionId).includes(prompt)
    const contextStub = injectPermanentFailure(h.api, (sessionId) =>
      promptedWith(sessionId, script.state.failing),
    )
    const interrupt = h.api.interrupt.bind(h.api)
    const interruptStub = spyOn(h.api, "interrupt").mockImplementation((input) => {
      if (promptedWith(input.sessionID, script.state.sibling)) {
        script.interrupted()
      }
      return interrupt(input)
    })
    try {
      await expect(h.run()).rejects.toThrow("provider.invalid-request (HTTP 413)")
      expect(script.state.sibling).toBeDefined()
      expect(script.state.interruptedWhileRunning).toBe(true)
      expect(
        h.api.created.some((entry) => String(entry.title).includes("final cross-cutting")),
      ).toBe(false)
      expect(await danglingReviewWorktrees(h.root)).toEqual([])
    } finally {
      clearTimeout(fallback)
      script.release()
      contextStub.mockRestore()
      interruptStub.mockRestore()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "compacted integration fixes are host-committed and independently reviewed before landing",
  async () => {
    const h = await harness("compacted-integration", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ ordinal }) => {
        if (ordinal === 1) {
          return verdictReply("REJECT", [
            { title: "missing integration note", severity: "major", file: "README.md" },
          ])
        }
        return verdictReply("ACCEPT")
      },
      integrationFix: async ({ prompt }) => {
        await writeFile(
          join(checkoutOf(prompt), "docs", "compacted-note.md"),
          "Host must verify and review this repair.\n",
        )
        return "Fixed; host commits and verifies."
      },
    })
    const originalPrompt = h.api.prompt.bind(h.api)
    const originalContext = h.api.context.bind(h.api)
    const repairSessions = new Set<string>()
    const promptStub = spyOn(h.api, "prompt").mockImplementation(async (input) => {
      const result = await originalPrompt(input)
      if (!String(input.text).startsWith("Integration review round")) {
        return result
      }
      repairSessions.add(String(input.sessionID))
      return { id: "msg-0" }
    })
    const context = spyOn(h.api, "context").mockImplementation(async (input) => {
      const messages = await originalContext(input)
      if (repairSessions.has(input.sessionID)) {
        return [{ type: "compaction", id: "compacted", status: "completed" }, ...messages.slice(1)]
      }
      return messages
    })
    const api: SessionApi = neutralView(h.api)
    api.ownsCompactedTurn = (input) =>
      repairSessions.has(input.sessionID) && input.promptID === "msg-0"
    try {
      expect(await h.run()).toStartWith("completed:")
      expect(repairSessions.size).toBe(1)
      expect(await Bun.file(join(h.root, "docs", "compacted-note.md")).text()).toContain(
        "verify and review",
      )
      expect(
        h.api.prompts.filter((text) => text.startsWith("Integration review round")),
      ).toHaveLength(1)
    } finally {
      promptStub.mockRestore()
      context.mockRestore()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a protected review finding the amendment architect declines blocks for authorized repair instead of looping", async () => {
  let fixes = 0
  const h = await harness("protected-review-finding", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [
        {
          title: "frozen policy conflicts with the implementation",
          severity: "major",
          file: "docs/plans/0001-add-math-module/ARCHITECTURE.md",
        },
      ]),
    integrationFix: () => {
      fixes += 1
      return "Cannot change the protected plan record."
    },
    amendment: () => "The frozen policy is correct; the implementation must change instead.",
  })
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain("protected plan-record change")
  expect(report).toContain(
    `rerunning /${IMPLEMENT_COMMAND_NAME} 0001-add-math-module to retry only this stage`,
  )
  expect(report).toContain(
    "the architect made no authorized plan-record change: The frozen policy is correct",
  )
  expect(fixes).toBe(0)
  expect(
    h.api.created.some((entry) => String(entry.title).startsWith("Architect: integration fixes")),
  ).toBe(false)
  // The one escalation is spent; the declined amendment leaves the approved revision in place.
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: plan amendment")),
  ).toHaveLength(1)
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBeUndefined()
})

/** Commit the plan owner's authorization record into the approved plan revision. */
async function seedOwnerAuthorization(root: string): Promise<void> {
  await writeFile(
    join(root, PLAN_RECORD_PATH, "AUTHORIZATION.md"),
    "# Owner authorization\n\nThe owner authorizes amending the 0101 approved criterion.\n",
  )
  await sh(root, `git add ${PLAN_RECORD_PATH}/AUTHORIZATION.md && git commit -qm 'docs: authorize'`)
}

/** A develop handler that reports `blocker` for task 0101 and implements every other task. */
function blockTask0101(blocker: () => string): ScriptHandler {
  return ({ prompt }) => {
    if (prompt.includes("# Task 0101-")) {
      return blocker()
    }
    return devWork(prompt)
  }
}

/** Append the amendment architect's own entry to the authorization record a packet names. */
async function recordAmendmentAuthorization(prompt: string): Promise<void> {
  const path = AUTHORIZATION_PATH.exec(prompt)?.[1]
  if (!path) {
    throw new Error("amendment packet did not name the authorization record")
  }
  const earlier = await readFile(path, "utf8").catch(() => "")
  await writeFile(
    path,
    `${earlier}\n## Amendment\n\nThe approved criterion contradicts its source.\n`,
  )
}

/** The task criterion file beside the authorization record a packet names. */
function criterionFileOf(prompt: string): string {
  const path = AUTHORIZATION_PATH.exec(prompt)?.[1]
  if (!path) {
    throw new Error("amendment packet did not name the authorization record")
  }
  return join(path, "..", "tasks", "0101-add-math-functions.md")
}

test("a protected-record finding escalates to one plan amendment architect that records its authorization", async () => {
  let amendments = 0
  const h = await harness("authorized-plan-amendment", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [
          {
            title: "the approved criterion needs the owner's recorded amendment",
            severity: "major",
            file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
          },
        ])
      }
      return verdictReply("ACCEPT")
    },
    amendment: async ({ prompt }) => {
      amendments += 1
      expect(prompt).toContain("protected plan-record change")
      expect(prompt).toContain("AUTHORIZATION.md")
      const criterion = criterionFileOf(prompt)
      await writeFile(
        criterion,
        `${await readFile(criterion, "utf8")}\nAmended approved criterion.\n`,
      )
      // A non-ASCII record name must be judged literally, never as Git's quoted display form.
      await writeFile(join(criterion, "..", "..", "amendment-notes-ü.md"), "Amendment basis.\n")
      await recordAmendmentAuthorization(prompt)
      return "Applied the recorded amendment; no implementation files changed."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(amendments).toBe(1)
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: plan amendment")),
  ).toHaveLength(1)
  const criterion = join(h.root, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md")
  expect(await readFile(criterion, "utf8")).toContain("Amended approved criterion.")
  expect(await readFile(join(h.root, PLAN_RECORD_PATH, "amendment-notes-ü.md"), "utf8")).toBe(
    "Amendment basis.\n",
  )
  const authorization = await readFile(join(h.root, PLAN_RECORD_PATH, "AUTHORIZATION.md"), "utf8")
  // The architect appends its own entry and keeps every earlier one.
  expect(authorization).toContain("The owner authorizes amending the 0101 approved criterion.")
  expect(authorization).toContain("The approved criterion contradicts its source.")
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBeString()
})

test("an amendment architect whose finish is unconfirmed is never judged or committed", async () => {
  let escalated = false
  let approvedAtEscalation: string | undefined
  const h = await harness("unconfirmed-amendment-finish", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [
        {
          title: "the approved criterion needs the owner's recorded amendment",
          severity: "major",
          file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
        },
      ]),
    amendment: async ({ prompt }) => {
      escalated = true
      approvedAtEscalation = (await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved
      const criterion = criterionFileOf(prompt)
      await writeFile(
        criterion,
        `${await readFile(criterion, "utf8")}\nAmended approved criterion.\n`,
      )
      await recordAmendmentAuthorization(prompt)
      return "Applied the recorded amendment; no implementation files changed."
    },
  })
  await seedOwnerAuthorization(h.root)
  const amendmentArchitects = (): string[] =>
    h.api.created.flatMap((entry, index) => {
      if (String(entry.title).startsWith("Architect: plan amendment")) {
        return [`child-${index + 1}`]
      }
      return []
    })
  const interrupt = h.api.interrupt.bind(h.api)
  const stub = spyOn(h.api, "interrupt").mockImplementation((input) => {
    if (amendmentArchitects().includes(input.sessionID)) {
      return Promise.reject(new Error("amendment cancellation unavailable"))
    }
    return interrupt(input)
  })
  let report: string
  try {
    report = await h.run().catch((error: unknown) => String(error))
  } finally {
    stub.mockRestore()
  }
  expect(escalated).toBe(true)
  expect(report).not.toStartWith("completed:")
  expect(report).toContain("amendment cancellation unavailable")
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "record architect-authorized amendment",
  )
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBe(
    approvedAtEscalation,
  )
})

test("later rounds and the landing run the amended plan's checks and criteria", async () => {
  // Only executing the command prints the computed marker; its text alone never contains it.
  const amendedCommand = "git diff --check && echo amended-proof-$((40 + 2))"
  const amendedCriterion = "the owner-amended mathmod criterion holds"
  const seen: { gatesOutput?: string; fixPacket?: string; fixGates?: string[] } = {}
  const h = await harness("amended-plan-reload", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal, prompt }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [
          {
            title: "the approved check needs the owner's recorded amendment",
            severity: "major",
            file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
          },
        ])
      }
      if (ordinal === 2) {
        seen.gatesOutput = prompt
        return verdictReply("REJECT", [
          { title: "an implementation detail needs a fix", severity: "major", file: "README.md" },
        ])
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      seen.fixPacket = prompt
      const index = h.api.created.findLastIndex((entry) =>
        String(entry.title).startsWith("Architect: integration fixes"),
      )
      seen.fixGates = roleVerification(`child-${index + 1}`).gates.map((gate) => gate.command)
      await writeFile(join(checkoutOf(prompt), "docs", "amended-fix.md"), "fixed\n")
      return "Fixed the implementation detail; the host owns proof and acceptance."
    },
    amendment: async ({ prompt }) => {
      const criterion = criterionFileOf(prompt)
      const text = await readFile(criterion, "utf8")
      await writeFile(
        criterion,
        text
          .replace(
            PACKET_PROOF_LINE,
            `checks: [{name: whitespace, command: "${amendedCommand}"}]\n`,
          )
          .replace("- **Done when:**", `- **Done when:** ${amendedCriterion}, and`),
      )
      await recordAmendmentAuthorization(prompt)
      return "Applied the recorded amendment to the packet check and criterion."
    },
  })
  await seedOwnerAuthorization(h.root)
  expect(await h.run()).toStartWith("completed:")
  // The fresh complete review after the amendment saw the amended gate run.
  expect(seen.gatesOutput).toContain("amended-proof-42")
  expect(seen.fixPacket).toContain(amendedCriterion)
  expect(seen.fixGates).toContain(amendedCommand)
  expect(await gitOk(h.root, ["log", "-1", "--format=%B"])).toContain(
    `- add-math-functions/whitespace: ${amendedCommand}`,
  )
})

/** An integration review that asks for one protected-record amendment of the task packet. */
const PROTECTED_RECORD_REJECTION = () =>
  verdictReply("REJECT", [
    {
      title: "the approved criterion needs an amendment",
      severity: "major",
      file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
    },
  ])

/** Gate the task packet instead of amending its criterion: a task-set change the host refuses. */
async function gateTheTask(criterion: string, prompt: string): Promise<string> {
  const text = await readFile(criterion, "utf8")
  await writeFile(criterion, text.replace("gated: false", "gated: true"))
  await recordAmendmentAuthorization(prompt)
  return "Gated the task instead of amending its criterion."
}

/** Declare `names` as the plan's toolchains in the PLAN.md beside the task packet `criterion`. */
async function declareToolchains(
  criterion: string,
  prompt: string,
  names: string[],
): Promise<string> {
  const planPath = join(dirname(dirname(criterion)), "PLAN.md")
  const text = await readFile(planPath, "utf8")
  await writeFile(planPath, text.replace("---\n", `---\ntoolchains: [${names.join(", ")}]\n`))
  await recordAmendmentAuthorization(prompt)
  return `Declared the toolchains ${names.join(", ")}.`
}

test("an amendment declaring a toolchain that resolves to no program is refused uncommitted after one correction", async () => {
  const seen: { correction?: string } = {}
  const h = await harness("amendment-toolchain", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: PROTECTED_RECORD_REJECTION,
    amendment: ({ prompt }) => {
      if (prompt.startsWith(AMENDMENT_CORRECTION_PREFIX)) {
        seen.correction = prompt
        return "Kept the toolchain declaration."
      }
      return declareToolchains(criterionFileOf(prompt), prompt, ["no-such-makina-tool"])
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(seen.correction).toContain(
    "PLAN.md toolchains names 'no-such-makina-tool', which resolves to no program on the login PATH",
  )
  expect(report).toStartWith("failed: integration review did not close")
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "record architect-authorized amendment",
  )
})

test("an amendment may add a toolchain that resolves, and the amended plan carries it", async () => {
  const h = await harness("amendment-toolchain-added", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: PROTECTED_RECORD_REJECTION,
    amendment: ({ prompt }) => declareToolchains(criterionFileOf(prompt), prompt, ["git"]),
  })
  await seedOwnerAuthorization(h.root)
  await h.run()
  const amended = await gitOk(h.root, [
    "log",
    "--all",
    "-p",
    "--format=%s",
    "--grep=record architect-authorized amendment",
  ])
  expect(amended).toContain("+toolchains: [git]")
})

test("an amendment that changes the plan's runnable task set is refused uncommitted after one correction", async () => {
  const seen: { correction?: string } = {}
  const h = await harness("amendment-task-set", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: PROTECTED_RECORD_REJECTION,
    amendment: ({ prompt }) => {
      if (prompt.startsWith(AMENDMENT_CORRECTION_PREFIX)) {
        seen.correction = prompt
      }
      expect(prompt).toContain("adds, removes or renames a task, or changes which tasks are gated")
      return gateTheTask(criterionFileOf(prompt), prompt)
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(seen.correction).toContain(
    "changed the plan's task set (newly gated task(s) add-math-functions), which only",
  )
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain("changed the plan's task set (newly gated task(s) add-math-functions")
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBeUndefined()
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "record architect-authorized amendment",
  )
  const integration = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  expect(await gitOk(integration, ["status", "--porcelain", "--", PLAN_RECORD_PATH])).toBe("")
})

test("a refused task-set amendment corrected in the same session is committed and the run lands", async () => {
  const h = await harness("amendment-task-set-corrected", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return PROTECTED_RECORD_REJECTION()
      }
      return verdictReply("ACCEPT")
    },
    amendment: async ({ prompt }) => {
      if (!prompt.startsWith(AMENDMENT_CORRECTION_PREFIX)) {
        return gateTheTask(criterionFileOf(prompt), prompt)
      }
      const criterion = criterionFileOf(prompt)
      const text = await readFile(criterion, "utf8")
      expect(text).toContain("gated: false")
      await writeFile(criterion, text.replace("- **Done when:**", "- **Done when:** amended, and"))
      await recordAmendmentAuthorization(prompt)
      return "Amended the criterion and kept the task set."
    },
  })
  await seedOwnerAuthorization(h.root)
  expect(await h.run()).toStartWith("completed:")
  expect(
    await readFile(join(h.root, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"), "utf8"),
  ).toContain("- **Done when:** amended, and")
})

test("an amendment that is not recorded in the authorization record is refused uncommitted", async () => {
  const h = await harness("unrecorded-plan-amendment", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [
        {
          title: "the approved criterion needs an amendment",
          severity: "major",
          file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
        },
      ]),
    amendment: async ({ prompt }) => {
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nWeakened criterion.\n`)
      return "Amended the criterion without recording why."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain(
    `changed the plan record without recording the amendment in ${PLAN_RECORD_PATH}/AUTHORIZATION.md`,
  )
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBeUndefined()
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "record architect-authorized amendment",
  )
  const integration = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  expect(await gitOk(integration, ["status", "--porcelain", "--", PLAN_RECORD_PATH])).toBe("")
  expect(
    await readFile(
      join(integration, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"),
      "utf8",
    ),
  ).not.toContain("Weakened criterion.")
})

/** A protected-record finding that requires a plan amendment. */
const PROTECTED_CRITERION_REJECT = () =>
  verdictReply("REJECT", [
    {
      title: "the approved criterion needs an amendment",
      severity: "major",
      file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
    },
  ])

/** Whether a host amendment was approved or committed, and the integration checkout's plan-record status. */
async function amendmentState(root: string) {
  const integration = join(root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  return {
    planApproved: (await loadCheckpoint(root, "0001-add-math-module"))?.planApproved,
    committed: (await gitOk(root, ["log", "--all", "--format=%s"])).includes(
      "record architect-authorized amendment",
    ),
    recordStatus: await gitOk(integration, ["status", "--porcelain", "--", PLAN_RECORD_PATH]),
  }
}

/** No host amendment was approved or committed, and the plan record is untouched. */
const NO_AMENDMENT = { planApproved: undefined, committed: false, recordStatus: "" }

test("an amendment architect that commits itself is discarded and refused before any host amendment", async () => {
  let pinned = ""
  const h = await harness("amendment-moved-head", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: PROTECTED_CRITERION_REJECT,
    amendment: async ({ prompt }) => {
      const checkout = join(criterionFileOf(prompt), "..", "..", "..", "..", "..")
      pinned = await revParse(checkout, "HEAD")
      await sh(checkout, "git commit -q --allow-empty -m 'chore: architect commit'")
      return "Committed the amendment myself."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain(`the architect moved HEAD from ${shortOid(pinned)} to `)
  expect(report).toContain(
    `only the host commits amendments, so the amendment was discarded uncommitted and the checkout restored to ${shortOid(pinned)}`,
  )
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("failed")
  expect(await amendmentState(h.root)).toEqual(NO_AMENDMENT)
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  // The architect's commit is gone from the plan branch, which is back at the reviewed head.
  expect(await revParse(integration, "HEAD")).toBe(pinned)
  expect(await gitOk(integration, ["log", "--format=%s"])).not.toContain("chore: architect commit")
})

test("an amendment architect that switches the integration checkout's branch is discarded and refused", async () => {
  const h = await harness("amendment-switched-branch", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: PROTECTED_CRITERION_REJECT,
    amendment: async ({ prompt }) => {
      const criterion = criterionFileOf(prompt)
      const checkout = join(criterion, "..", "..", "..", "..", "..")
      await sh(checkout, "git switch -q -c amendment-scratch")
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmended criterion.\n`)
      return "Amended the criterion on my own branch."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain(
    "the architect switched the integration checkout from branch plan/0001-add-math-module to branch amendment-scratch; only the host moves the plan branch, so the amendment was discarded uncommitted",
  )
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  expect((await gitOk(integration, ["branch", "--show-current"])).trim()).toBe(
    "plan/0001-add-math-module",
  )
  expect(await gitOk(integration, ["status", "--porcelain"])).toBe("")
  expect(await amendmentState(h.root)).toEqual(NO_AMENDMENT)
})

test("an amended plan record that does not load is discarded uncommitted", async () => {
  const h = await harness("amendment-unloadable", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: PROTECTED_CRITERION_REJECT,
    amendment: async ({ prompt }) => {
      await writeFile(criterionFileOf(prompt), "no frontmatter and no task contract\n")
      await recordAmendmentAuthorization(prompt)
      return "Rewrote the criterion."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain("the amended plan record does not load (")
  expect(report).toContain("so the amendment was discarded uncommitted")
  expect(await amendmentState(h.root)).toEqual(NO_AMENDMENT)
})

test("an amendment architect that changes nothing blocks for authorized repair", async () => {
  const h = await harness("amendment-no-change", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: PROTECTED_CRITERION_REJECT,
    amendment: () => "The authorization does not cover this criterion; no change made.",
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain(
    "the architect made no authorized plan-record change: The authorization does not cover this criterion; no change made.",
  )
  expect(report).toContain("authorized stopped-run repair is required")
  expect(await amendmentState(h.root)).toEqual(NO_AMENDMENT)
})

test("a vanished amendment architect is replaced with the same finding and the amendment lands", async () => {
  let amendments = 0
  const h = await harness("amendment-lost-session", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return PROTECTED_CRITERION_REJECT()
      }
      return verdictReply("ACCEPT")
    },
    amendment: async ({ prompt }) => {
      amendments += 1
      if (amendments === 1) {
        throw new Error("Session.NotFoundError: amendment architect deleted")
      }
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmended criterion.\n`)
      await recordAmendmentAuthorization(prompt)
      return "Applied the recorded amendment."
    },
  })
  await seedOwnerAuthorization(h.root)
  expect(await h.run()).toStartWith("completed:")
  expect(amendments).toBe(2)
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: plan amendment")),
  ).toHaveLength(2)
  expect(
    h.logs.filter((line) => line.includes("starting a fresh architect with the same finding")),
  ).toHaveLength(1)
  // The restart stays inside the one amendment escalation and never spends the round budget.
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.integration).toMatchObject({
    amendmentAttempts: 1,
    sessionRecoveries: 0,
  })
  expect(
    await readFile(join(h.root, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"), "utf8"),
  ).toContain("Amended criterion.")
})

test("an amendment architect that edits outside the plan record fails closed uncommitted", async () => {
  const h = await harness("amendment-outside-record", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    // A rerun re-reviews the unchanged head through the final delta closure.
    finalIntegration: PROTECTED_CRITERION_REJECT,
    integration: () =>
      verdictReply("REJECT", [
        {
          title: "the approved criterion needs an amendment",
          severity: "major",
          file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
        },
      ]),
    amendment: async ({ prompt }) => {
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmended criterion.\n`)
      // An implementation edit smuggled in beside the authorized plan-record change.
      const checkout = join(criterion, "..", "..", "..", "..", "..")
      await writeFile(join(checkout, "src", "mathmod.ts"), "export const smuggled = true\n")
      await writeFile(join(checkout, "smuggled-evidence.txt"), "fabricated proof\n")
      return "Amended the criterion and adjusted the implementation to match."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain(
    "review requires a protected plan-record change (the approved criterion needs an amendment); the architect changed paths outside the plan record: src/mathmod.ts, smuggled-evidence.txt, so the amendment was discarded uncommitted",
  )
  expect(report).toContain("authorized stopped-run repair is required")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("failed")
  expect(checkpoint?.planApproved).toBeUndefined()
  expect(checkpoint?.integration?.amendmentAttempts).toBe(1)
  // The refused edits are discarded, so the integration checkout is clean again.
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  expect(await gitOk(integration, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  // The failed run's rerun is a fresh campaign whose one escalation is refused the same way.
  const rerun = await h.run()
  expect(rerun).toContain("the architect changed paths outside the plan record")
  expect(
    (await loadCheckpoint(h.root, "0001-add-math-module"))?.integration?.amendmentAttempts,
  ).toBe(1)
  const subjects = await gitOk(h.root, ["log", "--all", "--format=%s"])
  expect(subjects).not.toContain("record architect-authorized amendment")
  expect(subjects).not.toContain("chore: preserve unaccepted interrupted integration edits")
  expect(await gitOk(h.root, ["log", "--all", "--format=%H", "--", "smuggled-evidence.txt"])).toBe(
    "",
  )
  expect(await gitOk(h.root, ["log", "--all", "-G", "smuggled", "--format=%H"])).toBe("")
  expect(await readFile(join(h.root, "src", "mathmod.ts"), "utf8").catch(() => "")).not.toContain(
    "smuggled",
  )
  expect(await gitOk(h.root, ["log", "-1", "--format=%s"])).not.toStartWith("chore: land plan")
})

/** A plan-record JSON manifest whose tracked copy outside the record the project's gates read. */
const RECORD_MANIFEST = `${PLAN_RECORD_PATH}/MANIFEST.json`
/** The tracked copy of {@link RECORD_MANIFEST}, the same JSON value in another layout. */
const MANIFEST_COPY = "verification/task-checks.json"
/** The approved manifest value, and the value an amendment extends its touches to. */
const APPROVED_MANIFEST = { tasks: [{ id: "add-math-functions", touches: ["src/mathmod.ts"] }] }
const AMENDED_MANIFEST = {
  tasks: [{ id: "add-math-functions", touches: ["src/mathmod.ts", "src/mathview.ts"] }],
}

/** Commit the record manifest and its compact tracked copy into the approved plan revision. */
async function seedRecordManifestCopy(root: string): Promise<void> {
  await writeFile(join(root, RECORD_MANIFEST), `${JSON.stringify(APPROVED_MANIFEST, null, 2)}\n`)
  await mkdir(join(root, "verification"), { recursive: true })
  await writeFile(join(root, MANIFEST_COPY), `${JSON.stringify(APPROVED_MANIFEST)}\n`)
  await sh(root, `git add ${RECORD_MANIFEST} ${MANIFEST_COPY} && git commit -qm 'docs: manifest'`)
}

/** Amend the record manifest in the checkout an amendment packet names, and its copy when `copy`. */
async function amendRecordManifest(prompt: string, copy: boolean): Promise<void> {
  const checkout = join(criterionFileOf(prompt), "..", "..", "..", "..", "..")
  await writeFile(join(checkout, RECORD_MANIFEST), `${JSON.stringify(AMENDED_MANIFEST, null, 2)}\n`)
  if (copy) {
    await writeFile(join(checkout, MANIFEST_COPY), `${JSON.stringify(AMENDED_MANIFEST)}\n`)
  }
}

test("a task plan amendment updates the tracked copy of an amended record file in the same commit", async () => {
  const h = await harness("record-copy-amendment", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The touches omit a required file", ["Read"], ["touches"]),
    ),
    takeover: ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        return planBlockerReport("The approved touches omit src/mathview.ts", ["Read"], ["touches"])
      }
      return devWork(prompt)
    },
    amendment: async ({ prompt }) => {
      expect(prompt).toContain("update that copy to match in the same amendment")
      await amendRecordManifest(prompt, true)
      await recordAmendmentAuthorization(prompt)
      return "Extended the touches in the manifest and its copy."
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  await seedOwnerAuthorization(h.root)
  await seedRecordManifestCopy(h.root)
  expect(await h.run()).toStartWith("completed:")
  expect(JSON.parse(await readFile(join(h.root, MANIFEST_COPY), "utf8"))).toEqual(AMENDED_MANIFEST)
  // The host commits the copy with the record change it follows, never as a separate edit.
  const amendment = (await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved
  if (!amendment) {
    throw new Error("the amendment was not recorded as the approved plan revision")
  }
  const changed = await gitOk(h.root, ["show", "--name-only", "--format=", amendment])
  expect(changed.split("\n").filter(Boolean).toSorted(compareCodeUnits)).toEqual(
    [`${PLAN_RECORD_PATH}/AUTHORIZATION.md`, RECORD_MANIFEST, MANIFEST_COPY].toSorted(
      compareCodeUnits,
    ),
  )
})

test("an amendment that leaves a tracked record copy stale gets one corrective turn", async () => {
  const corrections: string[] = []
  const h = await harness("stale-record-copy-amendment", "git diff --check", {
    develop: blockTask0101(() =>
      planBlockerReport("The touches omit a required file", ["Read"], ["touches"]),
    ),
    takeover: ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        return planBlockerReport("The approved touches omit src/mathview.ts", ["Read"], ["touches"])
      }
      return devWork(prompt)
    },
    amendment: async ({ prompt }) => {
      const correcting = prompt.startsWith(AMENDMENT_CORRECTION_PREFIX)
      if (correcting) {
        corrections.push(prompt)
      }
      await amendRecordManifest(prompt, correcting)
      await recordAmendmentAuthorization(prompt)
      return "Extended the touches."
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  await seedOwnerAuthorization(h.root)
  await seedRecordManifestCopy(h.root)
  expect(await h.run()).toStartWith("completed:")
  expect(corrections).toHaveLength(1)
  expect(corrections[0]).toContain(
    `the amendment left tracked copies of plan-record files out of step with their sources: ${MANIFEST_COPY} (a copy of ${RECORD_MANIFEST})`,
  )
  expect(JSON.parse(await readFile(join(h.root, MANIFEST_COPY), "utf8"))).toEqual(AMENDED_MANIFEST)
})

test("an amendment architect's staged move out of the implementation is judged by both paths", async () => {
  const h = await harness("amendment-staged-move", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [
        {
          title: "the approved criterion needs an amendment",
          severity: "major",
          file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
        },
      ]),
    amendment: async ({ prompt }) => {
      const checkout = join(criterionFileOf(prompt), "..", "..", "..", "..", "..")
      // Rename detection would list only the destination inside the plan record.
      await gitOk(checkout, ["mv", "src/mathmod.ts", `${PLAN_RECORD_PATH}/mathmod.ts`])
      return "Moved the module beside the criterion."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain(
    "the architect changed paths outside the plan record: src/mathmod.ts, so the amendment was discarded uncommitted",
  )
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "record architect-authorized amendment",
  )
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  expect(await gitOk(integration, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  expect(await pathPresent(join(integration, "src", "mathmod.ts"))).toBe(true)
})

test("a finding whose note cites the plan record, or whose file is a sibling plan, is fixed normally", async () => {
  let fixes = 0
  let amendments = 0
  const h = await harness("plan-record-citation", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [
          {
            title: "subtraction ignores the documented sign rule",
            severity: "major",
            file: "src/mathmod.ts:2",
            note: `see ${PLAN_RECORD_PATH}/PLAN.md "Done when"`,
          },
          {
            title: "a sibling plan's note is stale",
            severity: "major",
            file: `${PLAN_RECORD_PATH}-follow-up/NOTES.md:1`,
          },
        ])
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      fixes += 1
      expect(prompt).toContain("subtraction ignores the documented sign rule")
      await writeFile(join(checkoutOf(prompt), "docs", "sign-rule.md"), "sign rule fixed\n")
      return "Fixed the cited behavior."
    },
    amendment: () => {
      amendments += 1
      return "No amendment."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(report).not.toContain("protected plan-record change")
  expect(fixes).toBe(1)
  expect(amendments).toBe(0)
})

test("a repeated protected-record finding spends at most the campaign's amendment escalations", async () => {
  let amendments = 0
  const h = await harness("repeated-protected-amendment", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [
        {
          title: "the approved criterion still needs an amendment",
          severity: "major",
          file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
        },
      ]),
    amendment: async ({ prompt }) => {
      amendments += 1
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmendment ${amendments}.\n`)
      await recordAmendmentAuthorization(prompt)
      return "Applied the amendment."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain(
    `the integration campaign already spent its ${DEFAULT_INTEGRATION_REVIEW_ROUNDS} plan amendment escalation(s)`,
  )
  expect(amendments).toBe(DEFAULT_INTEGRATION_REVIEW_ROUNDS)
})

test("a flagged finding without a plan-record file escalates to the amendment architect, not a fix pass", async () => {
  const calls: string[] = []
  const flagged = verdictReply("REJECT", [
    { title: "the amendment left a false attribution", severity: "major", planRecord: true },
  ])
  const h = await harness("flagged-protected-amendment", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => [flagged][ordinal - 1] ?? verdictReply("ACCEPT"),
    integrationFix: () => {
      calls.push("fix")
      return "Fixed."
    },
    amendment: async ({ prompt }) => {
      calls.push("amendment")
      expect(prompt).toContain("the amendment left a false attribution")
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nCorrected attribution.\n`)
      await recordAmendmentAuthorization(prompt)
      return "Corrected the record."
    },
  })
  await seedOwnerAuthorization(h.root)
  expect(await h.run()).toStartWith("completed:")
  expect(calls).toEqual(["amendment"])
})

test("every protected-record finding of one review rides the single amendment escalation", async () => {
  const packets: string[] = []
  const h = await harness("aggregated-protected-amendment", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [
          {
            title: "the approved criterion needs the owner's recorded amendment",
            severity: "major",
            file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
            note: "criterion contradicts the frozen API",
            fix: "amend the 0101 criterion",
          },
          {
            title: "the architecture record repeats the superseded criterion",
            severity: "blocker",
            file: `${PLAN_RECORD_PATH}/ARCHITECTURE.md`,
            note: "architecture cites the old bound",
            fix: "align the architecture record",
          },
        ])
      }
      return verdictReply("ACCEPT")
    },
    amendment: async ({ prompt }) => {
      packets.push(prompt)
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmended criterion.\n`)
      const architecture = join(criterion, "..", "..", "ARCHITECTURE.md")
      await writeFile(architecture, `${await readFile(architecture, "utf8")}\nAmended bound.\n`)
      await recordAmendmentAuthorization(prompt)
      return "Applied both recorded amendments."
    },
  })
  await seedOwnerAuthorization(h.root)
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(report).not.toContain("plan amendment escalation(s)")
  expect(packets).toHaveLength(1)
  const [packet] = packets
  expect(packet).toContain("2 protected plan-record findings")
  expect(packet).toContain("Severity: blocker")
  for (const text of [
    "1. Title: the approved criterion needs the owner's recorded amendment",
    "criterion contradicts the frozen API",
    "amend the 0101 criterion",
    "2. Title: the architecture record repeats the superseded criterion",
    "architecture cites the old bound",
    "align the architecture record",
  ]) {
    expect(packet).toContain(text)
  }
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: plan amendment")),
  ).toHaveLength(1)
  expect(await readFile(join(h.root, PLAN_RECORD_PATH, "ARCHITECTURE.md"), "utf8")).toContain(
    "Amended bound.",
  )
})

test("minor-only integration findings are recorded without forcing another round", async () => {
  const h = await harness("minor-only-integration", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [
        { title: "typo in a comment", severity: "minor", file: "src/mathmod.ts:1" },
      ]),
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(report).toContain("integration review closed after 1 round(s)")
  expect(
    h.api.created.some((entry) => String(entry.title).startsWith("Architect: integration fixes")),
  ).toBe(false)
  expect(
    h.api.activity.some((entry) => String(entry.description).includes("minor finding(s) recorded")),
  ).toBe(true)
  expect(
    (await loadCheckpoint(h.root, "0001-add-math-module"))?.integration?.openFindings,
  ).toMatchObject([{ title: "typo in a comment", severity: "minor" }])
  const followUp = "[minor] typo in a comment (src/mathmod.ts:1)"
  expect(report).toContain("1 minor follow-up(s) recorded in")
  expect(report).toContain(followUp)
  expect(
    await readFile(join(h.root, "docs", "plans", "0001-add-math-module", "STATUS.md"), "utf8"),
  ).toContain(`follow-ups (1 minor integration finding(s)): ${followUp}`)
  const landing = await gitOk(h.root, ["log", "-1", "--format=%B"])
  expect(landing).toContain(
    `Follow-ups (minor integration findings accepted at review):\n- ${followUp}`,
  )
})

test("only blocking findings are sent to fixers and minor findings converge to acceptance", async () => {
  const fixPrompts: string[] = []
  const finalPrompts: string[] = []
  const h = await harness("blocking-only-fix", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [
          { title: "real blocker", severity: "blocker", file: "src/mathmod.ts:2" },
          { title: "stylistic minor", severity: "minor", file: "src/mathmod.ts:3" },
        ])
      }
      return verdictReply("REJECT", [
        { title: "stylistic minor", severity: "minor", file: "src/mathmod.ts:3" },
      ])
    },
    integrationFix: async ({ prompt }) => {
      fixPrompts.push(prompt)
      expect(prompt).toContain("real blocker")
      expect(prompt).not.toContain("stylistic minor")
      await writeFile(
        join(checkoutOf(prompt), "docs", "blocking-fixed.md"),
        "blocking finding fixed\n",
      )
      return "Fixed the blocking finding."
    },
    // A minor-only delta covers only the fix pass, so it must reach a fresh delta-closure review.
    finalIntegration: ({ prompt }) => {
      finalPrompts.push(prompt)
      expect(prompt).toContain("stylistic minor")
      return finalVerdictReply(prompt, "REJECT", [
        { title: "stylistic minor", severity: "minor", file: "src/mathmod.ts:3" },
      ])
    },
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(report).toContain("integration review closed after 2 round(s)")
  expect(fixPrompts).toHaveLength(1)
  expect(finalPrompts).toHaveLength(1)
  expect(report).toContain("[minor] stylistic minor (src/mathmod.ts:3)")
})

test("a minor-only delta review cannot close the plan when the final delta-closure review blocks", async () => {
  let fixes = 0
  const h = await harness("minor-delta-final-blocks", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [{ title: "real blocker", severity: "blocker" }])
      }
      return verdictReply("REJECT", [{ title: "only a nit", severity: "minor" }])
    },
    integrationFix: async ({ prompt }) => {
      fixes += 1
      await writeFile(join(checkoutOf(prompt), "docs", `fix-${fixes}.md`), "fixed\n")
      return "Fixed."
    },
    finalIntegration: ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        return finalVerdictReply(prompt, "REJECT", [
          { title: "cross-cutting regression", severity: "blocker" },
        ])
      }
      return finalVerdictReply(prompt)
    },
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(fixes).toBe(2)
  expect(
    h.api.prompts.filter((prompt) => prompt.startsWith("You are the final integration reviewer")),
  ).toHaveLength(2)
})

test("the final delta-closure review receives instructions for collateral paths fixed in earlier rounds", async () => {
  let fixes = 0
  const finalPrompts: string[] = []
  const h = await harness("final-review-instructions", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal <= 2) {
        return verdictReply("REJECT", [{ title: `blocker ${ordinal}`, severity: "blocker" }])
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      fixes += 1
      const checkout = checkoutOf(prompt)
      if (fixes === 1) {
        await mkdir(join(checkout, "collateral"), { recursive: true })
        await writeFile(join(checkout, "collateral", "AGENTS.md"), "# Collateral rules\n")
        await writeFile(join(checkout, "collateral", "note.md"), "collateral edit\n")
      } else {
        await writeFile(join(checkout, "docs", "second-fix.md"), "second fix\n")
      }
      return "Fixed."
    },
    finalIntegration: ({ prompt }) => {
      finalPrompts.push(prompt)
      return finalVerdictReply(prompt)
    },
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(fixes).toBe(2)
  expect(finalPrompts).toHaveLength(1)
  expect(finalPrompts[0]).toContain(join("collateral", "AGENTS.md"))
})

test("the final delta-closure review receives instructions governing the old location of a moved file", async () => {
  let fixes = 0
  const finalPrompts: string[] = []
  const h = await harness("final-review-renamed-instructions", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [{ title: "move the legacy note", severity: "blocker" }])
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      fixes += 1
      const checkout = checkoutOf(prompt)
      // A pure move: rename detection would list only docs/legacy-note.md.
      await rename(join(checkout, "legacy", "note.md"), join(checkout, "docs", "legacy-note.md"))
      return "Fixed."
    },
    finalIntegration: ({ prompt }) => {
      finalPrompts.push(prompt)
      return finalVerdictReply(prompt)
    },
  })
  // No task touches legacy/, so only the moved file's old path can name its instructions.
  await mkdir(join(h.root, "legacy"), { recursive: true })
  await writeFile(join(h.root, "legacy", "AGENTS.md"), "# Legacy rules\n")
  await writeFile(
    join(h.root, "legacy", "note.md"),
    "A legacy note that moves verbatim.\nIt keeps every line.\n",
  )
  await sh(h.root, "git add legacy && git commit -qm 'chore: add legacy notes'")
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(fixes).toBe(1)
  expect(finalPrompts).toHaveLength(1)
  expect(finalPrompts[0]).toContain(join("legacy", "AGENTS.md"))
})

test("integration gate byproducts are discarded, never reviewed or committed, and a repeat blocks", async () => {
  const fixPrompts: string[] = []
  const h = await harness("gate-byproducts", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
    integrationFix: ({ prompt }) => {
      fixPrompts.push(prompt)
      return "No product change is needed."
    },
  })
  h.config.gates = [
    WHITESPACE_CHECK,
    {
      name: "report",
      command: 'if [ "$(basename "$PWD")" = plan ]; then echo report > gate-report.txt; fi',
    },
  ]
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain("Repeated identical gate failure")
  expect(report).toContain("changed project files or Git state")
  expect(report).toContain("gate-report.txt")
  expect(fixPrompts).toHaveLength(1)
  expect(fixPrompts[0]).toContain("The host discarded these byproducts")
  // The failing gate carries the restoration notice; the cause is not reported a second time.
  expect(fixPrompts[0]?.split("changed project files or Git state")).toHaveLength(2)
  expect(fixPrompts[0]).not.toContain("Read-only integration reviewer changed the checkout")
  expect(
    h.api.created.some((entry) => String(entry.title).startsWith("Architect: integration review")),
  ).toBe(false)
  const history = await gitOk(h.root, ["log", "--all", "--name-only", "--format="])
  expect(history).not.toContain("gate-report.txt")
  const integration = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  expect(await gitOk(integration, ["status", "--porcelain"])).toBe("")
})

test("large blocking finding sets are split into focused fixer batches", async () => {
  let batches = 0
  const findings = Array.from({ length: 10 }, (_, index) => ({
    title: `blocking-${index}`,
    severity: "blocker" as const,
    file: `src/file-${index}.ts`,
  }))
  const h = await harness("batched-integration-fix", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", findings)
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      batches += 1
      await writeFile(join(checkoutOf(prompt), "docs", `batch-${batches}.md`), "batch fixed\n")
      return "Fixed this finding batch."
    },
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(batches).toBe(2)
})

test(
  "integration review: contradictory ACCEPT routes every finding to fixes before clean acceptance",
  async () => {
    let fixed = false
    const findings = [
      {
        title: "docs do not mention INV-1",
        severity: "major",
        file: "README.md:1",
        note: "the integer contract is undocumented",
        fix: "document the INV-1 proof",
      },
      NEGATIVE_NUMBER_FINDING,
    ]
    const h = await harness("integration-accept-findings", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => {
        if (fixed) {
          return verdictReply("ACCEPT")
        }
        return verdictReply("ACCEPT", findings)
      },
      integrationFix: async ({ prompt }) => {
        for (const finding of findings) {
          expect(prompt).toContain(`[major] ${finding.title} (${finding.file})`)
          expect(prompt).toContain(finding.note)
          expect(prompt).toContain(finding.fix)
        }
        expect(prompt).not.toContain("integration reviewer produced no valid verdict")
        const worktree = checkoutOf(prompt)
        await writeFile(
          join(worktree, "README.md"),
          "# mathmod\n\nINV-1 is proven by checks/verify-mathmod.ts.\n",
        )
        await writeFile(
          join(worktree, "checks/verify-mathmod.ts"),
          `${VERIFY_MATHMOD}\nif (add(-2, 3) !== 1) throw new Error("negative add is wrong")\n`,
        )
        const proof = await sh(worktree, "bun run checks/verify-mathmod.ts")
        expect(proof.code).toBe(0)
        fixed = true
        return `Both findings fixed; Done when exit ${proof.code}.`
      },
    })

    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(report).toContain("integration review closed after 2 round(s)")
    expect(fixed).toBe(true)
    expect(h.api.prompts.some((prompt) => prompt.includes("was not a valid verdict"))).toBe(false)
    expect(
      h.api.created.filter((entry) =>
        String(entry.title).startsWith("Architect: integration review"),
      ),
    ).toHaveLength(INTEGRATION_REVIEW_SESSIONS_AFTER_REJECTION)
    expect(await Bun.file(join(h.root, "README.md")).text()).toContain("INV-1")
    expect(await Bun.file(join(h.root, "checks/verify-mathmod.ts")).text()).toContain("add(-2, 3)")
    expect((await sh(h.root, "bun run checks/verify-mathmod.ts")).code).toBe(0)
    expect((await sh(h.root, "git status --porcelain")).output.trim()).toBe("")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "default task children run independently without overlapping turns in one session",
  async () => {
    const h = await harness(
      "parallel",
      "true",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      {
        independent: true,
        configText: `base_branch = "main"\nconcurrency = 2\n`,
      },
    )
    h.config.gates.push(WHITESPACE_CHECK)
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(h.api.maxInFlight).toBe(1)
    expect(h.api.created).toHaveLength(EXPECTED_SESSION_OPERATIONS)
    expect(h.api.promptsOf("fake-parent")).toEqual([])
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
    const mathops = await sh(h.root, "bun run checks/verify-mathops.ts")
    expect(mathops.code).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "per-role models: work turns run in role subagents on the configured models",
  async () => {
    const h = await harness(
      "models",
      "bun run checks/verify-mathmod.ts",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      { configText: MODELS_ALL },
    )
    const report = await h.run()

    expect(report).toStartWith("completed: plan 0001-add-math-module — 2/2 task(s) landed")
    expect(h.api.created).toHaveLength(EXPECTED_SESSION_OPERATIONS)
    const modelsFor = (title: string) =>
      h.api.created
        .filter((entry) => String(entry.title).includes(title))
        .map((entry) => entry.model)
    expect(modelsFor("Task orchestrator:")).toEqual([
      { [PROVIDER_ID_KEY]: "test", id: "orchestrator-model" },
      { [PROVIDER_ID_KEY]: "test", id: "orchestrator-model" },
    ])
    expect(modelsFor("Developer:")).toEqual([
      { [PROVIDER_ID_KEY]: "test", id: "dev-model" },
      { [PROVIDER_ID_KEY]: "test", id: "dev-model" },
    ])
    expect(modelsFor("Reviewer:")).toEqual([
      { [PROVIDER_ID_KEY]: "test", id: "rev-model" },
      { [PROVIDER_ID_KEY]: "test", id: "rev-model" },
    ])
    expect(modelsFor("Architect: integration review")).toEqual([
      { [PROVIDER_ID_KEY]: "test", id: "arch-model" },
    ])
    const dev = h.api.created.find(
      (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
    )
    expect(dev).toMatchObject({ [PARENT_ID_KEY]: "child-1", agent: "build" })
    expect(String((dev?.location as { directory?: string } | undefined)?.directory)).toContain(
      join(".makina", "factory", "0001-add-math-module", "wt", "add-math-functions"),
    )
    expect(dev?.permissions).toContainEqual({
      action: "edit",
      resource: "docs/plans/0001-add-math-module/**",
      effect: "deny",
    })
    expect(h.api.prompts.some((text) => text.includes("running as an isolated subagent"))).toBe(
      true,
    )
    expect(
      h.api.prompts.some((text) => text.includes("spawn a fresh read-only `explore` subagent")),
    ).toBe(false)
    expect(h.api.promptsOf("fake-parent")).toEqual([])
    // Every child is stopped and its transcript retained for inspection.
    expect(h.api.interrupted).toHaveLength(EXPECTED_SESSION_OPERATIONS)
    expect(h.api.removed).toEqual([])
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
    const state = JSON.parse(
      await Bun.file(
        join(h.root, ".makina", "factory", "0001-add-math-module", "state.json"),
      ).text(),
    )
    expect(state.phase).toBe("landed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "one role override: other roles still delegate on the selected parent model",
  async () => {
    const h = await harness(
      "partial-models",
      "bun run checks/verify-mathmod.ts",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      { configText: MODELS_REVIEWER_ONLY },
    )
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(h.api.created).toHaveLength(EXPECTED_SESSION_OPERATIONS)
    expect(
      h.api.created
        .filter((entry) => String(entry.title).startsWith("Reviewer:"))
        .map((entry) => entry.model),
    ).toEqual([
      { [PROVIDER_ID_KEY]: "test", id: "rev-model" },
      { [PROVIDER_ID_KEY]: "test", id: "rev-model" },
    ])
    expect(
      h.api.created
        .filter((entry) => !String(entry.title).startsWith("Reviewer:"))
        .every((entry) => JSON.stringify(entry.model) === JSON.stringify(h.api.parentModel)),
    ).toBe(true)
    expect(h.api.interrupted).toHaveLength(EXPECTED_SESSION_OPERATIONS)
    expect(h.api.promptsOf("fake-parent")).toEqual([])
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a configured role model missing from the catalog refuses the run — never substitutes",
  async () => {
    const h = await harness(
      "missing-model",
      "bun run checks/verify-mathmod.ts",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      {
        configText: MODELS_REVIEWER_ONLY,
        modelExists: (model) => {
          const ref = parseModelRef(model)
          return Promise.resolve(ref.providerID !== "test" || ref.id !== "rev-model")
        },
      },
    )
    const report = await h.run()

    expect(report).toStartWith("refused:")
    expect(report).toContain('models.reviewer = "test/rev-model" is not an available model')
    expect(preflightStarted(h.api)).toBe(false)
    // Nothing was ever spawned: no session, no prompt, no substitution.
    expect(h.api.created).toHaveLength(0)
    expect(h.api.promptsOf("fake-parent")).toHaveLength(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("an unset role without a selected parent model refuses before Git writes or spawning", async () => {
  const h = await harness("no-selection", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  h.api.parentModel = undefined
  const before = (await sh(h.root, "git rev-parse HEAD")).output
  await expect(h.run()).rejects.toThrow("select a model")
  expect(h.api.created).toEqual([])
  expect((await sh(h.root, "git rev-parse HEAD")).output).toBe(before)
  expect((await sh(h.root, "git status --porcelain")).output.trim()).toBe("")
})

test("a task id naming the integration checkout is refused before any Git write or spawn", async () => {
  const h = await harness(
    "reserved-task-id",
    "true",
    { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
    {
      editPlan: (plan) => {
        const [first] = plan.tasks
        if (first) {
          first.id = "plan"
        }
      },
    },
  )
  const before = (await sh(h.root, "git rev-parse HEAD")).output
  const report = await h.run()
  expect(report).toBe(
    'refused: task 0101-add-math-functions uses the reserved id "plan", which names the run\'s integration checkout; rename the task id before implementation',
  )
  expect(preflightStarted(h.api)).toBe(false)
  expect(h.api.created).toEqual([])
  expect((await sh(h.root, "git rev-parse HEAD")).output).toBe(before)
  expect((await sh(h.root, "git branch --list 'plan/*' 'makina/*'")).output.trim()).toBe("")
})

test(
  "a task checkout path on another branch fails the task instead of committing there",
  async () => {
    const h = await harness("stray-task-checkout", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    await writeFile(join(h.root, ".gitignore"), ".makina/factory/\n")
    await sh(h.root, "git add .gitignore && git commit -qm 'chore: ignore factory state'")
    const stray = join(
      h.root,
      ".makina",
      "factory",
      "0001-add-math-module",
      "wt",
      "add-math-functions",
    )
    await sh(h.root, `git worktree add -q -b stray '${stray}'`)
    const strayHead = (await sh(h.root, "git rev-parse stray")).output.trim()
    const report = await h.run().catch((error: unknown) => String(error))
    expect(report).toContain(
      `refused: task add-math-functions checkout ${stray} is on branch stray, not its owned branch makina/0001-add-math-module/add-math-functions; refusing to resume the task; stopped-run recovery is required before the run can continue`,
    )
    // Nothing was claimed or committed on the foreign branch.
    expect((await sh(h.root, "git rev-parse stray")).output.trim()).toBe(strayHead)
    expect(h.api.created.some((entry) => String(entry.title).startsWith("Developer:"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("an integration checkout path on another branch refuses the run before any task work", async () => {
  const h = await harness("stray-integration-checkout", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  await writeFile(join(h.root, ".gitignore"), ".makina/factory/\n")
  await sh(h.root, "git add .gitignore && git commit -qm 'chore: ignore factory state'")
  const stray = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  await sh(h.root, `git worktree add -q -b stray-plan '${stray}'`)
  const strayHead = (await sh(h.root, "git rev-parse stray-plan")).output.trim()
  await expect(h.run()).rejects.toThrow(
    `refused: integration checkout ${stray} is on branch stray-plan, not its owned branch plan/0001-add-math-module; refusing to resume the run`,
  )
  expect((await sh(h.root, "git rev-parse stray-plan")).output.trim()).toBe(strayHead)
  expect(h.api.created.some((entry) => String(entry.title).startsWith("Developer:"))).toBe(false)
})

for (const [field, value, refusal] of [
  [
    "planDir",
    "docs/plans/0002-other-plan",
    "refused: saved integration checkout is outside factory ownership",
  ],
  [
    "baseBranch",
    "release",
    "refused: Implementation cannot resume safely for 0001-add-math-module; repair its saved run first",
  ],
  [
    "planBranch",
    "plan/0002-other-plan",
    "refused: saved integration checkout is outside factory ownership",
  ],
  [
    "integrationWorktree",
    "/nonexistent/other-plan/wt/plan",
    "refused: saved integration checkout is outside factory ownership",
  ],
] as const) {
  test(`a saved checkpoint whose ${field} differs refuses the resume before any task work`, async () => {
    const h = await harness(`checkpoint-${field}`, "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const slug = "0001-add-math-module"
    // Every ownership field matches this run except the one under test.
    const saved: Checkpoint = {
      slug,
      planDir: "docs/plans/0001-add-math-module",
      baseBranch: "main",
      base: await revParse(h.root, "HEAD"),
      phase: "registered",
      planBranch: planBranchName(slug),
      integrationWorktree: integrationWorktreePath(h.root, slug),
      startedAt: 0,
      updatedAt: 0,
      tasks: {},
      [field]: value,
    }
    await saveCheckpoint(h.root, saved)
    // One refusal, worded once, before any role session or checkpoint write.
    expect(await h.run()).toBe(refusal)
    expect(h.api.created).toEqual([])
    expect(await loadCheckpoint(h.root, slug)).toEqual(saved)
  })
}

/** Whether the witness preflight announced its start in the invoking chat. */
function preflightStarted(api: FakeApi): boolean {
  return api.activity.some((entry) => String(entry.description).includes(PREFLIGHT_MILESTONE))
}

test("a chat without a selected model is refused before any preflight witness or milestone", async () => {
  const h = await harness("no-selection-preflight", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  h.api.parentModel = undefined
  await expect(h.run()).rejects.toThrow("select a model in the main chat")
  expect(preflightStarted(h.api)).toBe(false)
  expect(
    h.logs.filter((line) => line.startsWith("Preflight '") || line.startsWith("Execution '")),
  ).toEqual([])
  expect(h.api.created).toEqual([])
})

test(
  "a fully pinned role configuration runs without a main-chat model selection",
  async () => {
    const h = await harness(
      "pinned-without-selection",
      "true",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      { configText: MODELS_ALL },
    )
    h.api.parentModel = undefined
    expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
    const modelsFor = (prefix: string) =>
      new Set(
        h.api.created
          .filter((entry) => String(entry.title).startsWith(prefix))
          .map((entry) => JSON.stringify(entry.model)),
      )
    expect(modelsFor("Task orchestrator:")).toEqual(
      new Set([JSON.stringify({ [PROVIDER_ID_KEY]: "test", id: "orchestrator-model" })]),
    )
    expect(modelsFor("Developer:")).toEqual(
      new Set([JSON.stringify({ [PROVIDER_ID_KEY]: "test", id: "dev-model" })]),
    )
    expect(modelsFor("Reviewer:")).toEqual(
      new Set([JSON.stringify({ [PROVIDER_ID_KEY]: "test", id: "rev-model" })]),
    )
    expect(modelsFor("Architect:")).toEqual(
      new Set([JSON.stringify({ [PROVIDER_ID_KEY]: "test", id: "arch-model" })]),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a dashboard stop written after admission but before the run begins names its source", async () => {
  const h = await harness("stop-before-start", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  // The fresh run's local settings migration commits on the base after
  // admission; a post-commit hook writes the dashboard's marker right then.
  const marker = stopRequestPath(h.root, "0001-add-math-module")
  const hooks = join(h.root, ".git", "makina-test-hooks")
  await mkdir(hooks, { recursive: true })
  await writeFile(
    join(hooks, "post-commit"),
    `#!/bin/sh\nif [ "$(git log -1 --format=%s)" = "chore: ignore makina factory settings" ]; then\n  printf '{"source":"dashboard","requestedAt":1}\\n' > '${marker}'\nfi\n`,
    { mode: 0o755 },
  )
  await gitOk(h.root, ["config", "core.hooksPath", hooks])
  const report = await h.run()
  expect(await gitOk(h.root, ["log", "-1", "--format=%s"])).toBe(
    "chore: ignore makina factory settings\n",
  )
  expect(report).toStartWith("stopped safely before starting: ")
  expect(report).toContain("dashboard")
  expect(report).not.toContain("implementation was interrupted")
  expect(h.api.created.some((entry) => String(entry.title).startsWith("Developer:"))).toBe(false)
})

test("a fresh run whose base checkout turns dirty after admission logs the deferred migration", async () => {
  const h = await harness("migration-deferred", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  // The admitted run announces its role models before the migration; a user
  // edit landing then must defer the migration, never be swept into it.
  h.api.synthetic = (input) => {
    if (String(input.text).includes("Models: orchestrator ")) {
      writeFileSync(join(h.root, "untracked.txt"), "user data\n")
    }
    h.api.activity.push(input)
    return Promise.resolve({})
  }
  // Landing later refuses the same dirty base instead of sweeping the edit in.
  await expect(h.run()).rejects.toThrow("has uncommitted changes; preserving user work")
  expect(h.logs).toContain(
    "local settings migration deferred until after landing: the base checkout has uncommitted changes",
  )
  expect(await gitOk(h.root, ["log", "--format=%s"])).not.toContain(
    "chore: ignore makina factory settings",
  )
})

test("an unavailable inherited model refuses before preflight, naming the inheriting role", async () => {
  const h = await harness(
    "inherited-unavailable",
    "true",
    { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
    {
      configText: MODELS_REVIEWER_ONLY,
      modelExists: async (model) => parseModelRef(model).id !== "parent-model",
    },
  )
  await expect(h.run()).rejects.toThrow(
    "refused: orchestrator/developer/architect model test/parent-model#high is unavailable; select an available main-chat model or orchestrator/developer/architect override",
  )
  expect(preflightStarted(h.api)).toBe(false)
  expect(h.api.created).toEqual([])
})

/** Harness options recording each catalog lookup's model reference and signal. */
function recordedLookups(configText: string) {
  const lookups: string[] = []
  const signals: (AbortSignal | undefined)[] = []
  return {
    lookups,
    signals,
    options: {
      configText,
      modelExists: ((model, _root, signal) => {
        lookups.push(model)
        signals.push(signal)
        return Promise.resolve(true)
      }) satisfies ReadinessModelLookup,
    },
  }
}

test("admission looks up each distinct role model once under the run signal, before the preflight refusal", async () => {
  // A witness without a Feasibility row passes the cheap structural checks but refuses in preflight.
  const { lookups, signals, options } = recordedLookups(MODELS_REVIEWER_ONLY)
  const run = new AbortController()
  const h = await harness(
    "model-lookups-once",
    "true",
    { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
    {
      ...options,
      signal: run.signal,
      editPlan: (plan) => {
        plan.preflightChecks = [{ name: "budget", command: "test 24 -ge 31" }]
      },
    },
  )
  const report = await h.run()
  expect(report).toStartWith("refused: ARCHITECTURE.md ## Feasibility must cover task")
  expect(preflightStarted(h.api)).toBe(true)
  // Admission resolved the models first; the readiness preflight did not look them up again.
  expect(lookups.toSorted((left, right) => left.localeCompare(right))).toEqual([
    "test/parent-model#high",
    "test/rev-model",
  ])
  expect(signals).toEqual(lookups.map(() => run.signal))
  expect(h.api.created).toEqual([])
})

test("a structural refusal precedes every model lookup and the preflight", async () => {
  const { lookups, options } = recordedLookups(MODELS_REVIEWER_ONLY)
  const h = await harness(
    "structural-before-models",
    "true",
    { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
    options,
  )
  await writeFile(join(h.root, "untracked.txt"), "dirty\n")
  const report = await h.run()
  expect(report).toStartWith("refused: the working tree is not clean")
  expect(lookups).toEqual([])
  expect(preflightStarted(h.api)).toBe(false)
  expect(h.api.created).toEqual([])
})

test("task orchestrators use their configured model alongside other role overrides", async () => {
  const h = await harness(
    "task-architect",
    "true",
    {
      orchestrate: ({ prompt, ordinal }) => {
        let choice10: string
        if (ordinal === 1) {
          choice10 = "architect"
        } else {
          choice10 = REQUIRED_DELEGATE.exec(prompt)?.[1] ?? "developer"
        }
        return JSON.stringify({
          role: choice10,
          instructions: "Keep the math functions stateless and prove the result.",
        })
      },
      architect: () => "No shared state is needed.",
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    },
    { configText: MODELS_ALL },
  )
  expect(await h.run()).toStartWith("completed:")
  const orchestrators = h.api.created.filter((entry) =>
    String(entry.title).startsWith("Task orchestrator:"),
  )
  expect(orchestrators).toHaveLength(2)
  const modelIs = (entry: { model?: unknown }, id: string): boolean =>
    JSON.stringify(entry.model) === JSON.stringify({ [PROVIDER_ID_KEY]: "test", id })
  expect(orchestrators.every((entry) => modelIs(entry, "orchestrator-model"))).toBe(true)
  const consultants = h.api.created.filter((entry) =>
    String(entry.title).startsWith("Architect: 01"),
  )
  expect(consultants).toHaveLength(2)
  expect(consultants.every((entry) => entry.parentID !== "fake-parent")).toBe(true)
  expect(consultants.every((entry) => modelIs(entry, "arch-model"))).toBe(true)
  expect(
    h.api.prompts.filter(
      (text) =>
        text.startsWith("You are the task orchestrator") && text.includes("Architect guidance:"),
    ).length,
  ).toBeGreaterThan(0)
  const state = await Bun.file(
    join(h.root, ".makina/factory/0001-add-math-module/state.json"),
  ).json()
  expect(state.tasks["add-math-functions"].orchestratorSessionID).toBe("child-1")
  expect(h.api.interrupted).toHaveLength(h.api.created.length)
})

test("an invalid task delegation fails its task and blocks dependents without spawning workers", async () => {
  const h = await harness("invalid-delegation", "true", {
    orchestrate: () => '{"role":"reviewer","instructions":"Skip development."}',
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  expect(await h.run()).toContain("task(s) add-negate-function were blocked")
  expect(h.api.created.map((entry) => String(entry.title).split(" · ")[0])).toEqual([
    "Task orchestrator: 0101-add-math-functions",
  ])
  expect(h.api.titles.at(-1)?.title).toBe(
    "Task orchestrator: 0101-add-math-functions — failed · test/parent-model#high",
  )
  expect(h.api.interrupted).toEqual(["child-1"])
  expect(
    h.api.activity.some(
      (entry) =>
        entry.sessionID === "fake-parent" &&
        String(entry.text).includes(
          "orchestrator ended before its task reached a verified terminal state",
        ),
    ),
  ).toBe(true)
})

test("an architect takeover cannot approve itself even when gates pass", async () => {
  const h = await harness("edit-without-acceptance", "true", {
    develop: DEVELOP,
    review: () => verdictReply("REJECT", [{ title: "proof incomplete", severity: "major" }]),
    takeover: () => "Fixed; gates pass.",
    integration: ACCEPT,
  })
  const report = await h.run()
  expect(report).toStartWith("failed:")
  expect(h.logs.some((entry) => entry.includes("Architect takeover failed at review"))).toBe(true)
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Reviewer:")).length,
  ).toBeGreaterThan(LEGACY_REVIEWER_ITERATIONS)
  expect(h.api.promptsOf("fake-parent")).toEqual([])
  expect((await sh(h.root, "git branch --list 'plan/*'")).output).toContain(
    "plan/0001-add-math-module",
  )
})

test(
  "an architect takeover rejected with major findings is corrected and re-reviewed",
  async () => {
    const h = await harness("takeover-minor-correction", "true", {
      develop: DEVELOP,
      review: ({ ordinal }) => {
        if (ordinal > 2) {
          return verdictReply("ACCEPT")
        }
        return verdictReply("REJECT", [
          { title: "module contract misstates the error", severity: "major" },
        ])
      },
      takeover: ({ prompt }) => devWork(prompt),
      integration: ACCEPT,
    })
    h.config.developerRetries = 0
    expect(await h.run()).toStartWith("completed:")
    const tasks = Object.values((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks ?? {})
    expect(tasks.every((task) => task.stage === "done")).toBe(true)
    const corrections = tasks.map((task) => task.architectCorrections ?? 0)
    expect(corrections.reduce((sum, count) => sum + count, 0)).toBeGreaterThan(0)
    expect(Math.max(...corrections)).toBeLessThanOrEqual(MAX_TAKEOVER_CORRECTIONS)
    expect(h.logs.some((entry) => entry.includes("Architect takeover failed"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an architect takeover whose review corrections are exhausted fails the task",
  async () => {
    const h = await harness("takeover-minor-exhausted", "true", {
      develop: DEVELOP,
      review: () =>
        verdictReply("REJECT", [
          { title: "module contract misstates the error", severity: "major" },
        ]),
      takeover: ({ prompt }) => devWork(prompt),
      integration: ACCEPT,
    })
    h.config.developerRetries = 0
    expect(await h.run()).toStartWith("failed:")
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(task?.stage).toBe("failed")
    expect(task?.architectCorrections).toBe(MAX_TAKEOVER_CORRECTIONS)
    expect(h.logs.some((entry) => entry.includes("Architect takeover failed at review"))).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an architect takeover whose report is invalid is corrected instead of failing the task",
  async () => {
    const h = await harness("takeover-invalid-report", "true", {
      develop: () =>
        failedReport("Existing API cannot represent the input", ["Tried it"], ["Input fails"]),
      takeover: async ({ prompt, ordinal }) => {
        const summary = await devWork(prompt)
        if (ordinal > 1) {
          return summary
        }
        // A recovered flake listed under failed makes a COMPLETE report invalid.
        return JSON.stringify({
          status: "COMPLETE",
          summary,
          attempted: ["Ran every gate; the first run crashed, the rerun passed"],
          reason: "",
          failed: ["first gate run: SIGSEGV, passed on rerun"],
        })
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    h.config.developerRetries = 0
    expect(await h.run()).toStartWith("completed:")
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(task?.stage).toBe("done")
    expect(task?.architectCorrections).toBe(1)
    expect(task?.developerFailures?.at(-1)?.evidence).toContain(
      "Implementation did not return a valid report",
    )
    expect(h.logs.some((entry) => entry.includes("Architect takeover failed"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an architect takeover corrects a gate deadline instead of failing the task",
  async () => {
    const h = await harness("takeover-gate-deadline", "true", {
      develop: async ({ task, prompt }) => {
        if (task === "0101-add-math-functions") {
          return failedReport("Existing API cannot represent the input", ["Tried it"], ["Fails"])
        }
        await writeFile(join(checkoutOf(prompt), ".gate-magic"), "ok")
        return devWork(prompt)
      },
      takeover: async ({ prompt, ordinal }) => {
        if (ordinal > 1) {
          await writeFile(join(checkoutOf(prompt), ".gate-magic"), "ok")
        }
        return devWork(prompt)
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    h.config.developerRetries = 0
    const deadlineMs = 500
    h.config.gates = [
      {
        name: "hung-until-ready",
        command: "test -f .gate-magic || sleep 60",
        timeoutMs: deadlineMs,
        scope: "task",
      },
    ]
    expect(await h.run()).toStartWith("completed:")
    const record = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(record?.stage).toBe("done")
    expect(record?.architectCorrections).toBe(1)
    expect(record?.developerFailures?.at(-1)?.evidence).toContain("Gate execution deadline reached")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an architect takeover corrects a permanent provider rejection instead of failing the task",
  async () => {
    const h = await harness("takeover-provider-rejection", "true", {
      develop: ({ task, prompt }) => {
        if (task === "0101-add-math-functions") {
          return failedReport("Existing API cannot represent the input", ["Tried it"], ["Fails"])
        }
        return devWork(prompt)
      },
      takeover: ({ prompt }) => devWork(prompt),
      review: ACCEPT,
      integration: ACCEPT,
    })
    h.config.developerRetries = 0
    // Fake session ids number the created sessions from child-1; the rejection
    // must follow the prompt, or the pre-prompt baseline already holds it.
    const firstTakeover = (sessionId: string): boolean =>
      h.api.promptsOf(sessionId).length > 0 &&
      sessionId ===
        `child-${h.api.created.findIndex((entry) => String(entry.title).includes("— takeover · ")) + 1}`
    const stub = injectPermanentFailure(h.api, firstTakeover)
    try {
      expect(await h.run()).toStartWith("completed:")
    } finally {
      stub.mockRestore()
    }
    const record = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(record?.stage).toBe("done")
    expect(record?.architectCorrections).toBe(1)
    expect(record?.developerFailures?.at(-1)?.evidence).toContain("provider.invalid-request")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test.each([
  {
    failureKind: "report",
    corrections: MAX_TAKEOVER_CORRECTIONS,
    cause: "Architect takeover failed",
  },
  {
    failureKind: "gate",
    corrections: MAX_TAKEOVER_CORRECTIONS,
    cause: "Repeated identical gate failure",
  },
  {
    failureKind: "session",
    corrections: MAX_TAKEOVER_CORRECTIONS,
    cause: "Architect takeover failed",
  },
])(
  "an unsuccessful architect $failureKind is corrected, then stops without another developer loop",
  async ({ failureKind, corrections, cause }) => {
    const h = await harness(
      `architect-${failureKind}-failure`,
      "bun run checks/verify-mathmod.ts && test -f .architect-ready",
      {
        develop: () =>
          failedReport(
            "Existing API cannot represent the input",
            ["Tried the existing API"],
            ["Missing input fails"],
          ),
        takeover: ({ prompt }) => {
          expect(prompt).toContain("Existing API cannot represent the input")
          if (failureKind === "session") {
            throw new Error("architect session unavailable")
          }
          if (failureKind === "report") {
            return failedReport(
              "Repair is blocked",
              ["Inspected both failed approaches"],
              ["Required API is unavailable"],
            )
          }
          return devWork(prompt)
        },
        review: ACCEPT,
        integration: ACCEPT,
      },
    )
    h.config.developerRetries = 1
    h.config.agentRetries = 1
    h.config.agentRetryBackoffMs = 1
    expect(await h.run()).toStartWith("failed:")
    expect(
      h.api.created.filter(
        (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
      ),
    ).toHaveLength(2)
    expect(
      h.api.created.filter((entry) => String(entry.title).includes("— takeover · ")),
    ).toHaveLength(1 + corrections)
    const taskCheckpoint = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks[
      "add-math-functions"
    ]
    expect(taskCheckpoint?.stage).toBe("failed")
    expect(taskCheckpoint?.architectCorrections).toBe(corrections)
    expect(taskCheckpoint?.developerFailures).toHaveLength(
      h.config.developerRetries + 2 + corrections,
    )
    expect(taskCheckpoint?.failureReason).toContain(cause)
    expect(h.api.interrupted).toHaveLength(h.api.created.length)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a rejected landing milestone cannot invalidate an already-landed task", async () => {
  const h = await harness("landing-notification-error", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  h.api.synthetic = (input) => {
    if ((input.metadata as { stage?: string }).stage === "done") {
      return Promise.reject(new Error("activity transport unavailable"))
    }
    h.api.activity.push(input)
    return Promise.resolve({})
  }
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(report).toContain("Activity delivery warning(s): activity transport unavailable")
  expect((await sh(h.root, "git status --porcelain")).output.trim()).toBe("")
  expect(h.api.promptsOf("fake-parent")).toEqual([])
})

test(
  "a configured role model missing from the catalog refuses the run — never substitutes, positive control",
  async () => {
    const h = await harness(
      "present-model",
      "bun run checks/verify-mathmod.ts",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      { configText: MODELS_REVIEWER_ONLY, modelExists: async () => true },
    )
    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(h.api.created.length).toBeGreaterThan(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "role subagents work in parallel; no conversation overlaps",
  async () => {
    const h = await harness(
      "parallel-models",
      "true",
      {
        orchestrate: async ({ prompt }) => {
          await sleep(CANCELLATION_POLL_INTERVAL_MS)
          return JSON.stringify({
            role: REQUIRED_DELEGATE.exec(prompt)?.[1] ?? "developer",
            instructions: "Follow the packet.",
          })
        },
        develop: async ({ prompt }) => {
          await sleep(CANCELLATION_POLL_INTERVAL_MS)
          return devWork(prompt)
        },
        review: ACCEPT,
        integration: ACCEPT,
      },
      {
        independent: true,
        configText: `base_branch = "main"\nconcurrency = 2\n\n[models]\nspawn = true\ndeveloper = "test/dev-model"\nreviewer = "test/rev-model"\narchitect = "test/arch-model"\n`,
      },
    )
    h.config.gates.push(WHITESPACE_CHECK)
    const report = await h.run()

    expect(report).toStartWith("completed:")
    // Two subagents were in flight at the same time...
    expect(h.api.maxConcurrentTaskActors).toBeGreaterThanOrEqual(2)
    // ...but no single conversation ever answered two prompts at once.
    expect(h.api.maxInFlight).toBe(1)
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

/**
 * A plan whose PLAN.md declares a sibling dependency: the factory may not
 * start until that dependency is completed in both its own STATUS.md and the
 * roll-up board.
 */
async function dependencyHarness(name: string, dependency: string | undefined): Promise<Harness> {
  const root = join(fixtureScratchRoot(), `makina-dep-${name}-${crypto.randomUUID()}`)
  roots.push(root)
  const planDir = join(root, "docs", "plans", "0001-add-math-module")
  await writeDependencyFixture(root, planDir, dependency)
  const api = new FakeApi({ develop: DEVELOP, review: ACCEPT, integration: ACCEPT })
  const config: FactoryConfig = parseFactoryConfig(
    await Bun.file(join(root, ".makina", "factory.toml")).text(),
  )
  const plan = await loadPlan(planDir)
  plan.relPath = join("docs", "plans", "0001-add-math-module")
  return {
    root,
    api,
    config,
    plan,
    logs: [],
    run: () =>
      runFactory({
        api: neutralView(api),
        root,
        plan,
        config,
        [INVOKING_SESSION_ID_KEY]: "fake-parent",
        toolCalling: "code-mode",
        log: noop,
      }),
  }
}

async function writeDependencyFixture(
  root: string,
  planDir: string,
  dependency: string | undefined,
): Promise<void> {
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await mkdir(join(root, ".makina"), { recursive: true })
  await mkdir(join(root, "checks"), { recursive: true })
  await writeFile(
    join(root, "README.md"),
    "# mathmod\n\n## Quality gates\n\n- `bun run checks/verify-mathmod.ts` must pass (exit 0).\n",
  )
  // The shared lockfile is the one file parallel tasks may both change, so conflicts stay reachable.
  await writeFile(join(root, "bun.lock"), "lock base\n")
  await writeFile(
    join(root, ".makina", "factory.toml"),
    `base_branch = "main"\nconcurrency = 1\n\n[[gates]]\nname = "unit"\nscope = "task"\ncommand = "bun run checks/verify-mathmod.ts"\n`,
  )
  await writeFile(join(root, "checks", "verify-mathmod.ts"), VERIFY_MATHMOD)
  await writeFile(join(root, "checks", "verify-mathops.ts"), VERIFY_MATHOPS)
  let baseRow: "" | "| 0002 | Base | ✅ Complete | 1/1 | ok | [status](0002-base/STATUS.md) |\n"
  if (dependency === "0002-base") {
    baseRow = "| 0002 | Base | ✅ Complete | 1/1 | ok | [status](0002-base/STATUS.md) |\n"
  } else {
    baseRow = ""
  }
  await writeFile(
    join(root, "docs", "plans", "STATUS.md"),
    `# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math-module/STATUS.md) |\n${baseRow}`,
  )
  let choice11: string
  if (dependency === undefined) {
    choice11 = "[]"
  } else {
    choice11 = `[${dependency}]`
  }
  const frontmatter = `---\ntoolchains: [bun, git]\nobjective: add a math module\ndepends_on: ${choice11}\nstatus: todo\nchecks: [{name: integration-whitespace, command: "git diff --check"}]\nexecution_checks: [{name: execution, tasks: [add-math-functions, add-negate-function], role: developer, operations: [edit], command: "git diff --check"}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\n---\n`
  await writeFile(join(planDir, "PLAN.md"), `${frontmatter}# Add a math module\n`)
  await writeFile(join(planDir, "ARCHITECTURE.md"), PLAN_ARCHITECTURE)
  await writeFile(join(planDir, "STATUS.md"), "---\nstatus: todo\n---\n# Plan 0001 — status\n")
  await writeFile(join(planDir, "tasks", "0101-add-math-functions.md"), TASK_0101)
  await writeFile(join(planDir, "tasks", "0102-add-negate-function.md"), TASK_0102_INDEPENDENT)
  if (dependency === "0002-base") {
    const base = join(root, "docs", "plans", "0002-base")
    await mkdir(join(base, "tasks"), { recursive: true })
    await writeFile(join(base, "STATUS.md"), "---\nstatus: completed\n---\n# Plan 0002 — base\n")
  }
  await initTestRepository(root)
  await commitAll(root, "chore: test repo with a dependent plan")
}

test(
  "refuses to start when a declared dependency has no plan directory",
  async () => {
    const h = await dependencyHarness("missing", "0099-nope")
    const report = await h.run()
    expect(report).toStartWith("refused:")
    expect(report).toContain("depends on 0099-nope")
    expect(report).toContain("no plan directory at docs/plans/0099-nope")
    // Nothing ran and no worktree was created.
    expect(h.api.prompts).toHaveLength(0)
    expect(
      await pathPresent(join(h.root, ".makina", "factory", "0001-add-math-module", "wt")),
    ).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "starts when the dependency is completed in both STATUS.md and the roll-up row",
  async () => {
    const h = await dependencyHarness("satisfied", "0002-base")
    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(
      h.api.prompts.filter((text) => text.startsWith("You are the factory developer")),
    ).toHaveLength(2)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "refuses when the two completion records disagree",
  async () => {
    const h = await dependencyHarness("unaligned", "0002-base")
    // Overwrite the roll-up row so the board says planned while STATUS.md says completed.
    await writeFile(
      join(h.root, "docs", "plans", "STATUS.md"),
      "# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math-module/STATUS.md) |\n| 0002 | Base | 📋 Planned | 0/1 | pending | [status](0002-base/STATUS.md) |\n",
    )
    await sh(
      h.root,
      "git add docs/plans/STATUS.md && git commit -qm 'chore: mark dependency incomplete'",
    )
    const report = await h.run()
    expect(report).toStartWith("refused:")
    expect(report).toContain("0002-base is unaligned")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("preflight refuses dirty work without changing files, index, or history", async () => {
  const h = await harness("dirty", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const before = (await sh(h.root, "git rev-parse HEAD")).output.trim()
  await writeFile(join(h.root, "README.md"), "user's unfinished changes\n")
  await writeFile(join(h.root, "untracked.txt"), "user data\n")
  await sh(h.root, "git add README.md")
  const status = (await sh(h.root, "git status --porcelain")).output
  expect(await h.run()).toContain("working tree is not clean")
  expect((await sh(h.root, "git rev-parse HEAD")).output.trim()).toBe(before)
  expect((await sh(h.root, "git status --porcelain")).output).toBe(status)
  expect(await pathPresent(join(h.root, ".gitignore"))).toBe(false)
  expect(h.api.prompts).toEqual([])
})

test("a squash index that drifts from the plan branch refuses to land and keeps the plan branch", async () => {
  const h = await harness("squash-index-drift", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const gitModule = await import("../src/git.ts")
  const original = gitModule.gitOk
  let squashes = 0
  // Simulate a concurrent `git add` in the base checkout between the squash and its commit.
  const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
    const result = await original(cwd, args, options)
    // The host's hook-free landing prefixes its own config, so match the subcommand anywhere.
    if (args.includes("merge") && args.includes("--squash")) {
      squashes += 1
      await writeFile(join(cwd, "stray-staged.txt"), "not part of the plan\n")
      await original(cwd, ["add", "--", "stray-staged.txt"])
    }
    return result
  })
  let report: string
  try {
    report = await h.run().catch((error: unknown) => String(error))
  } finally {
    stub.mockRestore()
  }
  expect(squashes).toBe(1)
  expect(report).toContain(
    "the squash index does not match the plan branch; unexpected staged path(s): stray-staged.txt — the base checkout keeps the uncommitted squash for inspection and the plan branch is preserved",
  )
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  expect(checkpoint.phase).toBe("failed")
  // Nothing was committed on the base, and the unlanded plan branch survives.
  expect(await revParse(h.root, "HEAD")).toBe(checkpoint.base)
  expect(await gitOk(h.root, ["branch", "--list", checkpoint.planBranch])).toContain(
    checkpoint.planBranch,
  )
  expect(await gitOk(h.root, ["diff", "--cached", "--name-only"])).toContain("stray-staged.txt")
})

test("a run attaches its integration checkout to an existing plan branch built on its base", async () => {
  const h = await harness("existing-plan-branch", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  // Settle the local-settings migration first, so the pinned base is the branch's own fork point.
  await migrateLocalSettings(h.root)
  await gitOk(h.root, ["branch", "plan/0001-add-math-module", "main"])
  expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
  expect(h.logs).toContain(
    `${RUN_LOG}resumed: attached integration worktree to existing plan/0001-add-math-module`,
  )
  expect(h.logs.some((line) => line.startsWith(`${RUN_LOG}registered: `))).toBe(false)
})

test("an existing plan branch that is not built on the pinned base is refused before any spend", async () => {
  const h = await harness("stale-plan-branch", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  // The base moves on after this leftover branch forked.
  await migrateLocalSettings(h.root)
  await gitOk(h.root, ["branch", "plan/0001-add-math-module", "main"])
  const stale = await revParse(h.root, "plan/0001-add-math-module")
  await gitOk(h.root, ["commit", "-q", "--allow-empty", "-m", "chore: the base moves on"])
  const report = await h.run().catch((error: unknown) => String(error))
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  expect(checkpoint.base).not.toBe(stale)
  expect(report).toContain(
    `refused: existing plan branch plan/0001-add-math-module does not descend from the run's pinned base ${shortOid(checkpoint.base)}`,
  )
  expect(h.api.created).toEqual([])
  expect(await revParse(h.root, "plan/0001-add-math-module")).toBe(stale)
  expect(checkpoint.phase).toBe("failed")
  expect(await pathPresent(checkpoint.integrationWorktree)).toBe(false)
  // A resume meets the same ancestry refusal rather than a missing checkout.
  const resumed = await h.run().catch((error: unknown) => String(error))
  expect(resumed).toContain(
    `refused: existing plan branch plan/0001-add-math-module does not descend from the run's pinned base ${shortOid(checkpoint.base)}`,
  )
  expect(resumed).not.toContain("checkout is missing")
  expect(h.api.created).toEqual([])
  // Stopped-run recovery advances the preserved plan branch onto the pinned base,
  // after which the run completes normally.
  await recoverFactoryRun(h.root, "0001-add-math-module")
  await gitOk(h.root, ["merge-base", "--is-ancestor", checkpoint.base, "plan/0001-add-math-module"])
  expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
})

test(
  "a resume adopts a landing recorded on the plan branch before its checkpoint save crashed",
  async () => {
    const slug = "0001-add-math-module"
    const id = "add-math-functions"
    const h = await harness("landing-checkpoint-crash", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const crash = crashOnLandingSave(id)
    try {
      await h.run().catch((error: unknown) => String(error))
    } finally {
      crash.save.mockRestore()
    }
    expect(crash.crashed()).toBe(true)
    const interrupted = await loadCheckpoint(h.root, slug)
    if (!interrupted) {
      throw new Error("missing fixture checkpoint")
    }
    expect(interrupted.tasks[id].stage).not.toBe("done")
    const { branch } = interrupted.tasks[id]
    if (!branch) {
      throw new Error("missing saved task branch")
    }
    const landed = await revParse(h.root, branch)
    const packet = await gitOk(h.root, [
      "show",
      `${interrupted.planBranch}:${interrupted.planDir}/tasks/0101-${id}.md`,
    ])
    expect(packet).toContain(landed)
    const sessionsBefore = h.api.created.length
    expect(await h.run()).toStartWith(`completed: plan ${slug}`)
    const resumed = await loadCheckpoint(h.root, slug)
    expect(resumed?.tasks[id]).toMatchObject({ stage: "done", landingOid: landed })
    expect(h.logs).toContain(
      `${RUN_LOG}task ${id}: adopted landing ${shortOid(landed)} recorded on ${interrupted.planBranch} before its checkpoint save`,
    )
    // The adopted task is neither redeveloped nor relanded.
    expect(
      h.api.created
        .slice(sessionsBefore)
        .some((entry) => String(entry.title).includes("0101-add-math-functions")),
    ).toBe(false)
    // The adopted landing's checkout and branch are cleaned up as a normal landing's are.
    expect(await pathPresent(interrupted.tasks[id].worktree)).toBe(false)
    expect((await gitOk(h.root, ["branch", "--list", branch])).trim()).toBe("")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("an attached plan checkout that is not built on the pinned base is refused before any spend", async () => {
  const h = await harness("stale-attached-plan-checkout", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  await migrateLocalSettings(h.root)
  await writeFile(join(h.root, ".gitignore"), ".makina/factory/\n")
  await sh(h.root, "git add .gitignore && git commit -qm 'chore: ignore factory state'")
  await gitOk(h.root, ["branch", "plan/0001-add-math-module", "main"])
  const stale = await revParse(h.root, "plan/0001-add-math-module")
  // The base moves on after the attached plan checkout forked.
  await gitOk(h.root, ["commit", "-q", "--allow-empty", "-m", "chore: the base moves on"])
  const attached = join(h.root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  await gitOk(h.root, ["worktree", "add", "-q", attached, "plan/0001-add-math-module"])
  const report = await h.run().catch((error: unknown) => String(error))
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  expect(checkpoint.base).not.toBe(stale)
  expect(report).toContain(
    `refused: integration checkout ${attached} on plan/0001-add-math-module does not descend from the run's pinned base ${shortOid(checkpoint.base)}`,
  )
  expect(h.api.created).toEqual([])
  expect(await revParse(h.root, "plan/0001-add-math-module")).toBe(stale)
})

test("a leftover plan branch without a checkpoint defers the settings migration instead of moving the base", async () => {
  const h = await harness("settings-leftover-branch", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const base = await revParse(h.root, "main")
  // No checkpoint exists, but a run branch does, so the base must not move before the run.
  await gitOk(h.root, ["branch", "plan/0001-add-math-module", "main"])
  expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
  expect(h.logs).toContain(
    `${RUN_LOG}resumed: attached integration worktree to existing plan/0001-add-math-module`,
  )
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.base).toBe(base)
  const subjects = (await gitOk(h.root, ["log", "--format=%s", `${base}..main`]))
    .split("\n")
    .filter(Boolean)
  // The landing builds on the untouched base; the migration follows it, after landing.
  expect(subjects).toEqual([
    "chore: ignore makina factory settings",
    "chore: land plan 0001-add-math-module",
  ])
})

test("the local settings migration never commits or rewrites a dirty base checkout", async () => {
  const h = await harness("settings-dirty-base", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const base = await revParse(h.root, "main")
  const ignore = await readFile(join(h.root, ".gitignore"), "utf8").catch(() => undefined)
  await writeFile(join(h.root, "user-staged.txt"), "user work\n")
  await gitOk(h.root, ["add", "--", "user-staged.txt"])
  expect(await migrateLocalSettings(h.root)).toBe(false)
  expect(await revParse(h.root, "main")).toBe(base)
  expect(await readFile(join(h.root, ".gitignore"), "utf8").catch(() => undefined)).toBe(ignore)
  expect((await gitOk(h.root, ["diff", "--cached", "--name-only"])).trim()).toBe("user-staged.txt")
  // A path staged after the clean-tree check is never swept into the migration commit.
  const clean = spyOn(statusModule, "statusClean").mockResolvedValueOnce(true)
  try {
    await expect(migrateLocalSettings(h.root)).rejects.toThrow(
      "refusing to commit the local settings migration: unexpected staged path(s): user-staged.txt",
    )
  } finally {
    clean.mockRestore()
  }
  expect(await revParse(h.root, "main")).toBe(base)
})

test("a failure after a plain integration ACCEPT names the accepted round as the last action", async () => {
  const h = await harness("accepted-then-dirty-base", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: async () => {
      // The base checkout gains user work while the integration review runs.
      await writeFile(join(h.root, "user-work.txt"), "user work\n")
      return verdictReply("ACCEPT")
    },
  })
  const report = await h.run().catch((error: unknown) => String(error))
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  const head = checkpoint?.integration?.reviewedHead
  if (!head) {
    throw new Error("missing reviewed integration head")
  }
  const accepted = `round 1: independent review accepted ${shortOid(head)}`
  expect(checkpoint?.integration?.lastDetail).toBe(accepted)
  expect(report).toContain("has uncommitted changes")
  expect(report).toContain(`; last action: ${accepted}`)
})

test("a resumed run never moves its base to migrate local settings", async () => {
  const h = await harness("settings-resume", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () => verdictReply("REJECT", [{ title: "still open", severity: "major" }]),
    integrationFix: () => "No edits.",
  })
  h.config.integrationReviewIterations = 1
  expect(await h.run()).toStartWith("failed: integration review")
  const base = await revParse(h.root, "main")
  await writeFile(
    join(h.root, ".makina", "factory.toml"),
    'base_branch = "main"\nconcurrency = 2\n[[gates]]\nname = "unit"\nscope = "task"\ncommand = "git diff --check"\n',
  )
  await gitOk(h.root, ["add", "-f", "--", ".makina/factory.toml"])
  const report = await h.run()
  expect(report).toStartWith("failed: integration review")
  expect(report).not.toContain("cannot resume safely")
  expect(await revParse(h.root, "main")).toBe(base)
})

test("a base that moves after the run pins it refuses plan-branch creation before any spend", async () => {
  const h = await harness("moved-base-race", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const original = repoModule.branchHead
  const checkpointFile = join(h.root, ".makina", "factory", "0001-add-math-module", "state.json")
  let advanced = false
  // Once the fresh checkpoint has pinned the base, a concurrent commit moves the branch.
  const stub = spyOn(repoModule, "branchHead").mockImplementation(async (cwd, ref) => {
    if (!advanced && cwd === h.root && ref === "main" && (await pathPresent(checkpointFile))) {
      advanced = true
      await writeFile(join(h.root, "docs", "base-advance.md"), "unrelated base work\n")
      await gitOk(h.root, ["add", "docs/base-advance.md"])
      await gitOk(h.root, ["commit", "-qm", "docs: advance the base"])
    }
    return original(cwd, ref)
  })
  try {
    const rejection = await h.run().then(
      () => undefined,
      (thrown: unknown) => thrown,
    )
    expect(advanced).toBe(true)
    expect(rejection).toBeInstanceOf(Error)
    expect((rejection as Error).message).toContain(
      "the saved base moved, so stopped-run recovery is required",
    )
  } finally {
    stub.mockRestore()
  }
  expect(h.api.prompts).toEqual([])
  expect(await gitOk(h.root, ["branch", "--list", "plan/0001-add-math-module"])).toBe("")
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("failed")
})

test(
  "a same-named annotated tag never stands in for the base branch the run pins and rechecks",
  async () => {
    const h = await harness("tag-shadowed-base", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    // Settle the local-settings migration first so the run adds no base commit.
    await migrateLocalSettings(h.root)
    await writeFile(join(h.root, "docs", "base-advance.md"), "base work after the tag\n")
    await gitOk(h.root, ["add", "docs/base-advance.md"])
    await gitOk(h.root, ["commit", "-qm", "docs: advance the base past the tag"])
    await gitOk(h.root, ["tag", "-a", "main", "-m", "shadowing tag", "HEAD~1"])
    const branchCommit = await revParse(h.root, "refs/heads/main")
    const tagObject = await revParse(h.root, "refs/tags/main")
    const taggedCommit = await revParse(h.root, "refs/tags/main^{commit}")
    expect(taggedCommit).not.toBe(branchCommit)
    expect(tagObject).not.toBe(taggedCommit)
    // The fresh run pins the branch and its pre-fork recheck compares against
    // the branch too, so neither resolves to the tag or its commit.
    expect(await h.run()).toStartWith("completed:")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(checkpoint?.base).toBe(branchCommit)
    expect(checkpoint?.phase).toBe("landed")
    expect(await revParse(h.root, "refs/tags/main")).toBe(tagObject)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a plan branch forks from the pinned base even if the base branch moves as it is created", async () => {
  const h = await harness("pinned-plan-fork", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const gitModule = await import("../src/git.ts")
  const original = gitModule.gitOk
  let advance = ""
  const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
    if (
      !advance &&
      cwd === h.root &&
      args.includes("plan/0001-add-math-module") &&
      args[0] === "worktree"
    ) {
      await writeFile(join(h.root, "docs", "base-advance.md"), "unrelated base work\n")
      await original(h.root, ["add", "docs/base-advance.md"])
      await original(h.root, ["commit", "-qm", "docs: advance the base"])
      advance = await revParse(h.root, "main")
    }
    return original(cwd, args, options)
  })
  try {
    // Landing still refuses the moved base; the plan branch must not have absorbed it.
    await h.run().catch(() => undefined)
  } finally {
    stub.mockRestore()
  }
  const saved = (await loadCheckpoint(h.root, "0001-add-math-module"))?.base
  expect(advance).not.toBe("")
  expect(advance).not.toBe(saved)
  expect(
    (await sh(h.root, `git merge-base --is-ancestor ${advance} plan/0001-add-math-module`)).code,
  ).not.toBe(0)
  expect(
    (await sh(h.root, `git merge-base --is-ancestor ${saved} plan/0001-add-math-module`)).code,
  ).toBe(0)
})

test("local factory settings are untracked and ignored instead of failing the run", async () => {
  const h = await harness("local-settings", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  await writeFile(
    join(h.root, ".makina", "factory.toml"),
    'base_branch = "main"\nconcurrency = 2\n[[gates]]\nname = "unit"\nscope = "task"\ncommand = "git diff --check"\n',
  )
  expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
  expect(await gitOk(h.root, ["ls-files", "--", ".makina/factory.toml"])).toBe("")
  expect((await gitOk(h.root, ["check-ignore", ".makina/factory.toml"])).trim()).toContain(
    ".makina/factory.toml",
  )
  expect(await Bun.file(join(h.root, ".makina/factory.toml")).text()).toContain("concurrency = 2")
})

test("integration-only retries resume landed tasks and completed runs stay closed", async () => {
  const h = await harness("integration-resume", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      let choice12: "ACCEPT" | "REJECT"
      if (ordinal === 1) {
        choice12 = "REJECT"
      } else {
        choice12 = "ACCEPT"
      }
      return verdictReply(choice12)
    },
    integrationFix: () => "fixed",
  })
  h.config.integrationReviewIterations = 1
  expect(await h.run()).toStartWith("failed: integration review")
  expect(await h.run()).toStartWith("completed:")
  const developed = h.api.prompts.filter((prompt) =>
    prompt.startsWith("You are the factory developer"),
  )
  expect(developed).toHaveLength(2)
  const completedPlan = await Bun.file(
    join(h.root, "docs/plans/0001-add-math-module/PLAN.md"),
  ).text()
  expect(completedPlan).toContain("status: completed")
  expect(await h.run()).toContain("already landed")
  expect(
    (await sh(h.root, "git worktree list --porcelain | grep -c '^worktree '")).output.trim(),
  ).toBe("1")
})

test("repairs committed plan drift after acceptance and verifies again without replaying tasks", async () => {
  const h = await harness("record-repair", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: async ({ prompt, ordinal }) => {
      const worktree = checkoutOf(prompt)
      if (ordinal === 1) {
        await writeFile(join(worktree, PLAN_RECORD_PATH, "PLAN.md"), "# Changed scope\n")
        await writeFile(
          join(worktree, PLAN_RECORD_PATH, "ARCHITECTURE.md"),
          "# Changed architecture\n",
        )
        await writeFile(
          join(worktree, PLAN_RECORD_PATH, "tasks/0101-add-math-functions.md"),
          TASK_0101.replace("verify-mathmod.ts", "weakened.ts"),
        )
        await gitOk(worktree, ["add", "--", PLAN_RECORD_PATH])
        await gitOk(worktree, ["commit", "-qm", "chore: simulate committed plan drift"])
      } else {
        const repaired = await loadPlan(join(worktree, PLAN_RECORD_PATH))
        expect(repaired.tasks.every((task) => task.status === "done" && task.mergedAs !== "")).toBe(
          true,
        )
        expect(repaired.tasks[0].doneWhen).toContain("verify-mathmod.ts")
      }
      return verdictReply("ACCEPT")
    },
  })
  expect(await h.run()).toContain("integration review closed after 2 round(s)")
  expect(h.logs.some((line) => line.includes("repaired plan record"))).toBe(true)
  expect(
    h.api.prompts.filter((prompt) => prompt.startsWith("You are the factory developer")),
  ).toHaveLength(2)
  expect(
    (await sh(h.root, "bun run checks/verify-mathmod.ts && bun run checks/verify-mathops.ts")).code,
  ).toBe(0)
  expect(await gitOk(h.root, ["log", "--format=%s"])).toContain(
    "chore: land plan 0001-add-math-module",
  )
  expect(await gitOk(h.root, ["status", "--porcelain"])).toBe("")
})

test("repairs a drifted preserved branch before task loading and resumes only integration", async () => {
  const h = await harness("record-repair-resume", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      let choice13: "ACCEPT" | "REJECT"
      if (ordinal === 1) {
        choice13 = "REJECT"
      } else {
        choice13 = "ACCEPT"
      }
      return verdictReply(choice13)
    },
    integrationFix: () => "No implementation edits needed.",
  })
  h.config.integrationReviewIterations = 1
  expect(await h.run()).toStartWith("failed: integration review")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  await rm(
    join(checkpoint.integrationWorktree, PLAN_RECORD_PATH, "tasks/0101-add-math-functions.md"),
  )
  await writeFile(
    join(checkpoint.integrationWorktree, PLAN_RECORD_PATH, "ARCHITECTURE.md"),
    "drift\n",
  )
  await gitOk(checkpoint.integrationWorktree, ["add", "-A", "--", PLAN_RECORD_PATH])
  await gitOk(checkpoint.integrationWorktree, [
    "commit",
    "-qm",
    "chore: simulate preserved branch drift",
  ])
  expect(await h.run()).toStartWith("completed:")
  const repaired = await loadPlan(join(h.root, PLAN_RECORD_PATH))
  expect(repaired.tasks.every((task) => task.status === "done" && task.mergedAs !== "")).toBe(true)
  expect(
    h.api.prompts.filter((prompt) => prompt.startsWith("You are the factory developer")),
  ).toHaveLength(2)
  expect(h.logs.some((line) => line.includes("repaired plan record"))).toBe(true)
})

test.each(["accept", "gate-failure"])(
  "interrupted integration edits survive resume and require fresh proof: %s",
  async (outcome) => {
    const h = await harness(`dirty-integration-${outcome}`, "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: async ({ ordinal, prompt }) => {
        if (ordinal === 1) {
          return verdictReply("REJECT", [
            { title: "missing integration fix", severity: "major", file: "docs/unaccepted.md" },
          ])
        }
        expect(prompt).toContain("unaccepted integration fix")
        expect(await gitOk(checkoutOf(prompt), ["status", "--porcelain"])).toBe("")
        return verdictReply("ACCEPT")
      },
      integrationFix: async ({ prompt }) => {
        await writeFile(
          join(checkoutOf(prompt), "docs", "unaccepted.md"),
          "unaccepted integration fix\n",
        )
        throw new Error("simulated interrupted integration report delivery")
      },
    })
    await expect(h.run()).rejects.toThrow("simulated interrupted integration")
    const checkpoint = required(await loadCheckpoint(h.root, "0001-add-math-module"), "checkpoint")
    expect(checkpoint.phase).toBe("failed")
    expect(Object.values(checkpoint.tasks).every((task) => task.stage === "done")).toBe(true)
    const base = await revParse(h.root, "HEAD")
    if (outcome === "gate-failure") {
      h.config.gates = [{ name: "fresh-proof", command: "false" }]
    }
    if (outcome === "accept") {
      const head = await revParse(checkpoint.integrationWorktree, "HEAD")
      const release = await acquireLock(h.root, "0001-add-math-module")
      try {
        await expect(h.run()).rejects.toThrow("appears active")
        expect(await revParse(checkpoint.integrationWorktree, "HEAD")).toBe(head)
        expect(await gitOk(checkpoint.integrationWorktree, ["status", "--porcelain"])).not.toBe("")
      } finally {
        await release()
      }
      expect(await h.run()).toStartWith("completed:")
      expect(await Bun.file(join(h.root, "docs", "unaccepted.md")).text()).toContain(
        "unaccepted integration fix",
      )
    } else {
      await expect(h.run()).rejects.toThrow("simulated interrupted integration")
      expect(await revParse(h.root, "HEAD")).toBe(base)
      expect(
        h.api.created.filter((entry) =>
          String(entry.title).startsWith("Architect: integration review"),
        ),
      ).toHaveLength(1)
    }
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks).toEqual(checkpoint.tasks)
    expect(
      h.logs.some((line) => line.includes("Preserved unaccepted interrupted integration edits")),
    ).toBe(true)
    expect(
      h.api.prompts.filter((prompt) => prompt.startsWith("You are the factory developer")),
    ).toHaveLength(2)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a run whose host process ended mid-integration is recorded as stopped and resumes its edits",
  async () => {
    const h = await harness("abandoned-integration", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ ordinal }) => {
        if (ordinal > 1) {
          return verdictReply("ACCEPT")
        }
        return verdictReply("REJECT", [
          { title: "missing integration fix", severity: "major", file: "docs/unaccepted.md" },
        ])
      },
      integrationFix: async ({ prompt }) => {
        await writeFile(
          join(checkoutOf(prompt), "docs", "unaccepted.md"),
          "unaccepted integration fix\n",
        )
        throw new Error("simulated host process exit during the fix pass")
      },
    })
    await expect(h.run()).rejects.toThrow("simulated host process exit")
    // A killed host never records its stop: the checkpoint keeps its active phase.
    const killed = await loadCheckpoint(h.root, "0001-add-math-module")
    if (!killed) {
      throw new Error("the failed run saved no checkpoint")
    }
    killed.phase = "integrating"
    killed.failureReason = undefined
    await saveCheckpoint(h.root, killed)
    expect(await gitOk(killed.integrationWorktree, ["status", "--porcelain"])).not.toBe("")
    expect(await h.run()).toStartWith("completed:")
    expect(h.logs).toContainEqual(
      expect.stringContaining("was still integrating when its host process ended"),
    )
    expect(
      h.logs.some((line) => line.includes("Preserved unaccepted interrupted integration edits")),
    ).toBe(true)
    expect(await Bun.file(join(h.root, "docs", "unaccepted.md")).text()).toContain(
      "unaccepted integration fix",
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a live run's active phase is never rewritten by a refused start", async () => {
  const h = await harness("live-integration", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  expect(await h.run()).toStartWith("completed:")
  const landed = await loadCheckpoint(h.root, "0001-add-math-module")
  if (!landed) {
    throw new Error("the landed run saved no checkpoint")
  }
  landed.phase = "integrating"
  await saveCheckpoint(h.root, landed)
  const release = await acquireLock(h.root, "0001-add-math-module")
  try {
    await expect(h.run()).rejects.toThrow("appears active")
  } finally {
    await release()
  }
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("integrating")
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.stopReason).toBeUndefined()
})

test("plan edits made by an integration gate trigger repair and fresh gates before review", async () => {
  const marker = "integration-gate-count"
  const h = await harness("record-repair-gate", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: async ({ prompt }) => {
      expect(await Bun.file(join(checkoutOf(prompt), `.makina/factory/${marker}`)).text()).toBe("2")
      return verdictReply("ACCEPT")
    },
  })
  await writeFile(
    join(h.root, "checks/record-gate.ts"),
    `import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
if (process.cwd().endsWith("/wt/plan")) {
  mkdirSync(".makina/factory", { recursive: true })
  const counter = ".makina/factory/${marker}"
  let count = 0
  try { count = Number(readFileSync(counter, "utf8")) } catch {}
  writeFileSync(counter, String(count + 1))
  if (count === 0) writeFileSync("${PLAN_RECORD_PATH}/ARCHITECTURE.md", "gate drift\\n")
}
`,
  )
  await gitOk(h.root, ["add", "checks/record-gate.ts"])
  await gitOk(h.root, ["commit", "-qm", "test: integration gate fixture"])
  h.config.gates = [WHITESPACE_CHECK, { name: "record", command: "bun run checks/record-gate.ts" }]
  expect(await h.run()).toContain("integration review closed after 2 round(s)")
  expect(h.logs.some((line) => line.includes("uncommitted plan-record edits"))).toBe(true)
  expect(
    h.api.created.filter((entry) =>
      String(entry.title).startsWith("Architect: integration review"),
    ),
  ).toHaveLength(1)
  expect(await Bun.file(join(h.root, PLAN_RECORD_PATH, "ARCHITECTURE.md")).text()).toBe(
    PLAN_ARCHITECTURE,
  )
})

test("a gate that edits the plan record and other files gets both repaired and restored", async () => {
  const marker = "integration-gate-byproduct-count"
  const h = await harness("record-repair-gate-byproducts", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: async ({ prompt }) => {
      const checkout = checkoutOf(prompt)
      // The review sees the restored checkout, never the first sweep's byproducts.
      expect(await Bun.file(join(checkout, "README.md")).text()).not.toContain("gate byproduct")
      expect(await pathPresent(join(checkout, "gate-byproduct.txt"))).toBe(false)
      return verdictReply("ACCEPT")
    },
  })
  await writeFile(
    join(h.root, "checks/record-byproduct-gate.ts"),
    `import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
if (process.cwd().endsWith("/wt/plan")) {
  mkdirSync(".makina/factory", { recursive: true })
  const counter = ".makina/factory/${marker}"
  let count = 0
  try { count = Number(readFileSync(counter, "utf8")) } catch {}
  writeFileSync(counter, String(count + 1))
  if (count === 0) {
    writeFileSync("${PLAN_RECORD_PATH}/ARCHITECTURE.md", "gate drift\\n")
    appendFileSync("README.md", "gate byproduct\\n")
    writeFileSync("gate-byproduct.txt", "gate byproduct\\n")
  }
}
`,
  )
  await gitOk(h.root, ["add", "checks/record-byproduct-gate.ts"])
  await gitOk(h.root, ["commit", "-qm", "test: integration gate byproduct fixture"])
  h.config.gates = [
    WHITESPACE_CHECK,
    { name: "record", command: "bun run checks/record-byproduct-gate.ts" },
  ]
  expect(await h.run()).toContain("integration review closed after 2 round(s)")
  expect(h.logs.some((line) => line.includes("uncommitted plan-record edits"))).toBe(true)
  expect(await Bun.file(join(h.root, PLAN_RECORD_PATH, "ARCHITECTURE.md")).text()).toBe(
    PLAN_ARCHITECTURE,
  )
  expect(await Bun.file(join(h.root, "README.md")).text()).not.toContain("gate byproduct")
  expect(await pathPresent(join(h.root, "gate-byproduct.txt"))).toBe(false)
})

test("recurring plan drift exhausts existing integration rounds and preserves all landed tasks", async () => {
  const h = await harness("record-repair-cap", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: async ({ prompt, ordinal }) => {
      const worktree = checkoutOf(prompt)
      await writeFile(join(worktree, PLAN_RECORD_PATH, "ARCHITECTURE.md"), `drift ${ordinal}\n`)
      await gitOk(worktree, ["add", "--", PLAN_RECORD_PATH])
      await gitOk(worktree, ["commit", "-qm", "chore: simulate recurring drift"])
      return verdictReply("ACCEPT")
    },
  })
  h.config.integrationReviewIterations = 2
  const report = await h.run()
  expect(report).toStartWith(
    "failed: integration review did not close (no integration review progress in 2 consecutive round(s)",
  )
  expect(report).toContain("last action:")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  expect(checkpoint.phase).toBe("failed")
  expect(Object.values(checkpoint.tasks).every((task) => task.stage === "done")).toBe(true)
  expect(h.logs.filter((line) => line.includes("repaired plan record"))).toHaveLength(2)
  expect(await gitOk(h.root, ["rev-parse", "--verify", checkpoint.planBranch])).not.toBe("")
  expect(
    await Bun.file(join(h.root, ".makina/factory/0001-add-math-module/run.lock")).exists(),
  ).toBe(false)
  expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
})

test(
  "a stop report names the cause and the last integration action",
  async () => {
    let fixes = 0
    const h = await harness("stop-reason", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => verdictReply("REJECT", [{ title: "keep finding", severity: "major" }]),
      integrationFix: async ({ prompt }) => {
        fixes += 1
        // A legacy timestamp-only marker still stops the run, but is not credited to the dashboard.
        await writeFile(stopRequestPath(h.root, "0001-add-math-module"), "now\n")
        await writeFile(join(checkoutOf(prompt), "docs", `stop-fix-${fixes}.md`), "fixed\n")
        return "Fix committed; the host must review again."
      },
    })
    h.config.integrationReviewIterations = 2
    const report = await h.run()
    expect(report).toContain("stopped safely after integration review")
    expect(report).toContain("reason: stop requested from an unidentified source")
    expect(report).toContain("last action: round 1: review rejected 1 blocking finding(s)")
    expect(report).toContain("the plan is not landed")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(checkpoint?.phase).toBe("stopped")
    expect(checkpoint?.stopReason).toBe("stop requested from an unidentified source")
    expect(checkpoint?.integration?.lastDetail).toContain("review rejected 1 blocking finding(s)")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a task-boundary stop names the cause and the unlanded plan state",
  async () => {
    const h = await harness("stop-reason-task", "true", {
      develop: async ({ prompt }) => {
        // A chat stop is recorded as such, never credited to the dashboard.
        await requestStop(h.root, "0001-add-math-module", "chat")
        return devWork(prompt)
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    const report = await h.run()
    expect(report).toContain("stopped safely:")
    expect(report).toContain(`reason: stop requested from /${STOP_PLAN_COMMAND_TEXT.name}`)
    expect(report).not.toContain("dashboard")
    expect(report).toContain("in-flight role work was interrupted")
    expect(report).not.toContain("finished before stopping")
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.stopReason).toBe(
      `stop requested from /${STOP_PLAN_COMMAND_TEXT.name}`,
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stop at an integration round boundary does not consume a round",
  async () => {
    let fixes = 0
    const h = await harness("stop-round-boundary", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ ordinal }) => {
        if (ordinal === 1) {
          return verdictReply("REJECT", [{ title: "real blocker", severity: "blocker" }])
        }
        return verdictReply("ACCEPT")
      },
      integrationFix: async ({ prompt }) => {
        fixes += 1
        await writeFile(join(checkoutOf(prompt), "docs", "boundary-fix.md"), "fixed\n")
        // The fix pass completes; the next round observes the stop before any gate runs.
        await requestStop(h.root, "0001-add-math-module", "dashboard")
        return "Fixed."
      },
    })
    const stopped = await h.run()
    expect(stopped).toStartWith("stopped safely after integration review (1 round(s) attempted;")
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.integration?.rounds).toBe(1)
    const resumed = await h.run()
    expect(resumed).toStartWith("completed:")
    expect(resumed).toContain("integration review closed after 2 round(s)")
    expect(fixes).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a fixer session lost at a kill-switch stop is not replaced after the stop",
  async () => {
    const h = await harness("stop-lost-fixer", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => verdictReply("REJECT", [{ title: "real blocker", severity: "blocker" }]),
      integrationFix: async () => {
        await requestStop(h.root, "0001-add-math-module", "dashboard")
        throw new Error("Session.NotFoundError: integration fixer deleted")
      },
    })
    expect(await h.run()).toStartWith("stopped safely")
    expect(
      h.api.created.filter((entry) =>
        String(entry.title).startsWith("Architect: integration fixes"),
      ),
    ).toHaveLength(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "productive integration rounds continue past the configured cap and land in one run",
  async () => {
    let fixes = 0
    let reviews = 0
    const productiveFixRounds = 3
    const productiveReviewRounds = 4
    const lastConvergedFindings = 1
    const h = await harness("integration-productive", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => {
        reviews += 1
        const remaining = productiveFixRounds - fixes
        if (remaining <= 0) {
          return verdictReply("ACCEPT")
        }
        return verdictReply(
          "REJECT",
          Array.from({ length: remaining }, (_, index) => ({
            title: `finding ${reviews}-${index}`,
            severity: "major" as const,
          })),
        )
      },
      integrationFix: async ({ prompt }) => {
        fixes += 1
        await writeFile(join(checkoutOf(prompt), "docs", `integration-fix-${fixes}.md`), "fixed\n")
        return "Fix complete; the host still owns proof and acceptance."
      },
    })
    h.config.integrationReviewIterations = 2
    expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
    expect(fixes).toBe(productiveFixRounds)
    expect(reviews).toBe(productiveReviewRounds)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.integration?.rounds).toBe(
      productiveReviewRounds,
    )
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.integration?.lastFindings).toBe(
      lastConvergedFindings,
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "constant review findings stop at the configured cap instead of the hard ceiling",
  async () => {
    let reviews = 0
    let fixes = 0
    const h = await harness("integration-treadmill", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => {
        reviews += 1
        return verdictReply("REJECT", [{ title: "same finding", severity: "major" }])
      },
      integrationFix: async ({ prompt }) => {
        fixes += 1
        await writeFile(join(checkoutOf(prompt), "docs", `treadmill-${fixes}.md`), "fixed\n")
        return "Fix complete; the host still owns proof and acceptance."
      },
    })
    h.config.integrationReviewIterations = 2
    const report = await h.run()
    expect(report).toStartWith(
      "failed: integration review did not close (no integration review progress in 2 consecutive round(s)",
    )
    const expectedRounds = 3
    const expectedStalled = 2
    const bestFindings = 1
    expect(reviews).toBe(expectedRounds)
    expect(fixes).toBe(expectedRounds)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.integration).toMatchObject({
      rounds: expectedRounds,
      stalled: expectedStalled,
      lastFindings: bestFindings,
    })
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a regression after a no-change fix round is not progress against the best finding count",
  async () => {
    // Complete reviews report 3, then 1 (fix makes no change), then 2, 2 and 2
    // (fixes commit): neither 2 is fewer than the best count 1. Each committed
    // fix is judged by the next complete review, so the fourth round's fix
    // stalls only once the fifth review reports no improvement.
    const firstFindings = 3
    const bestFindings = 1
    const regressedFindings = 2
    const counts = [firstFindings, bestFindings, regressedFindings, regressedFindings]
    let reviews = 0
    let fixes = 0
    const findings = () => {
      const length = counts[Math.min(reviews, counts.length - 1)] ?? 0
      reviews += 1
      return Array.from({ length }, (_, index) => ({
        title: `regression finding ${reviews}-${index}`,
        severity: "major" as const,
      }))
    }
    const h = await harness("integration-regression-after-no-change", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => verdictReply("REJECT", findings()),
      finalIntegration: ({ prompt }) => finalVerdictReply(prompt, "REJECT", findings()),
      integrationFix: async ({ prompt }) => {
        fixes += 1
        // The second review's fix pass makes no product change.
        if (fixes !== 2) {
          await writeFile(join(checkoutOf(prompt), "docs", `regression-${fixes}.md`), "fixed\n")
        }
        return "Fix pass finished; the host owns proof and acceptance."
      },
    })
    const noProgressCap = 3
    h.config.integrationReviewIterations = noProgressCap
    const report = await h.run()
    const judgedRounds = counts.length + 1
    expect(report).toStartWith(
      `failed: integration review did not close (no integration review progress in ${noProgressCap} consecutive round(s) after ${judgedRounds} total round(s); best review finding count was ${bestFindings}`,
    )
    expect(reviews).toBe(judgedRounds)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.integration).toMatchObject({
      rounds: judgedRounds,
      stalled: noProgressCap,
      lastFindings: bestFindings,
    })
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a failed or stopped integration resumes at the persisted next round instead of restarting",
  async () => {
    const behavior: { accept: boolean } = { accept: false }
    const h = await harness("integration-resume-round", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => {
        if (behavior.accept) {
          return verdictReply("ACCEPT")
        }
        return verdictReply("REJECT", [{ title: "persist this round", severity: "major" }])
      },
      integrationFix: () => "No edits.",
    })
    h.config.integrationReviewIterations = 1
    expect(await h.run()).toStartWith("failed: integration review")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    if (!checkpoint) {
      throw new Error("missing fixture checkpoint")
    }
    checkpoint.phase = "stopped"
    checkpoint.integration = { rounds: 2, stalled: 0 }
    await saveCheckpoint(h.root, checkpoint)
    h.logs.length = 0
    behavior.accept = true
    expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
    expect(h.logs.some((line) => line.includes("integration round 3"))).toBe(true)
    expect(h.logs.some((line) => line.includes("integration round 1"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "strictly converging rounds stop at the hard integration ceiling, which a stopped run's resume keeps and a failed run's resets",
  async () => {
    // Every complete review reports one finding fewer and every fix commits, so
    // each round is productive and only the hard ceiling can end the loop.
    // At most one fix batch per round, so fixer sessions count rounds exactly.
    const firstFindings = 8
    let reviews = 0
    let fixes = 0
    const findings = () => {
      const length = firstFindings - reviews
      reviews += 1
      return Array.from({ length }, (_, index) => ({
        title: `converging finding ${reviews}-${index}`,
        severity: "major" as const,
      }))
    }
    const h = await harness("integration-ceiling", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => verdictReply("REJECT", findings()),
      integrationFix: async ({ prompt }) => {
        fixes += 1
        await writeFile(join(checkoutOf(prompt), "docs", `converging-${fixes}.md`), "fixed\n")
        return "Fix complete; the host still owns proof and acceptance."
      },
    })
    h.config.integrationReviewIterations = 1
    const ceiling = 4
    const detail = `reached the ${ceiling}-round integration ceiling at ${ceiling} round(s) without ACCEPT; resuming a stopped run keeps this bound, and only a failed run's resume starts a fresh campaign`
    const report = await h.run()
    expect(report).toStartWith("failed: integration review did not close")
    expect(report).toContain(detail)
    expect(reviews).toBe(ceiling)
    expect(fixes).toBe(ceiling)
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    if (!checkpoint) {
      throw new Error("missing fixture checkpoint")
    }
    expect(checkpoint.integration).toMatchObject({ rounds: ceiling, stalled: 0 })
    expect(checkpoint.failureReason).toContain(detail)
    // A fresh invocation of the stopped run resumes the spent budget instead of resetting it.
    checkpoint.phase = "stopped"
    await saveCheckpoint(h.root, checkpoint)
    h.logs.length = 0
    const resumed = await h.run()
    expect(resumed).toContain(detail)
    expect(reviews).toBe(ceiling)
    expect(fixes).toBe(ceiling)
    expect(h.logs.some((line) => line.includes(`integration round ${ceiling + 1}`))).toBe(false)
    // The rerun failed again; resuming that failed run starts a fresh campaign of the same ceiling.
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("failed")
    expect(await h.run()).toContain(detail)
    expect(reviews).toBe(2 * ceiling)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.integration).toMatchObject({
      rounds: ceiling,
      amendmentAttempts: 0,
    })
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "integration review sessions that keep vanishing exhaust the checkpointed recovery budget",
  async () => {
    let reviews = 0
    const h = await harness("lost-integration-sessions", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => {
        reviews += 1
        throw new Error("Session.NotFoundError: review session deleted")
      },
    })
    const report = await h.run().catch((error: unknown) => String(error))
    const attempts = ROLE_SESSION_RECOVERY_BUDGET + 1
    expect(report).toContain(
      `role sessions disappeared ${attempts} consecutive times at round 1 after all tasks were accepted`,
    )
    expect(reviews).toBe(attempts)
    const lastAction = `round 1: a role session disappeared again; session recovery exhausted after ${attempts} attempts`
    // The failed run names the exhausted recovery once, never a restart that did not happen.
    expect(report).toContain(`; last action: ${lastAction}`)
    expect(report).not.toContain("restarting the round in fresh sessions")
    expect(await loadCheckpoint(h.root, "0001-add-math-module")).toMatchObject({
      phase: "failed",
      integration: { rounds: 0, sessionRecoveries: attempts, lastDetail: lastAction },
    })
    // Restarts log their in-budget counter; the exhausted attempt logs no over-budget count.
    const recoveryLogs = h.logs.filter((line) => line.includes("a role session disappeared"))
    expect(recoveryLogs).toHaveLength(attempts)
    for (let attempt = 1; attempt <= ROLE_SESSION_RECOVERY_BUDGET; attempt += 1) {
      expect(recoveryLogs[attempt - 1]).toContain(`(${attempt}/${ROLE_SESSION_RECOVERY_BUDGET}): `)
    }
    expect(recoveryLogs.at(-1)).toStartWith(`${RUN_LOG}integration ${lastAction}: `)
    expect(
      h.logs.some((line) => line.includes(`(${attempts}/${ROLE_SESSION_RECOVERY_BUDGET})`)),
    ).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a final delta-closure reviewer that edits the checkout forces a fix and a fresh gate and review cycle",
  async () => {
    let finals = 0
    const fixPrompts: string[] = []
    const h = await harness("mutating-final-review", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ ordinal }) => {
        if (ordinal === 1) {
          return verdictReply("REJECT", [{ title: "document the contract", severity: "major" }])
        }
        return verdictReply("ACCEPT")
      },
      integrationFix: async ({ prompt }) => {
        fixPrompts.push(prompt)
        if (fixPrompts.length === 1) {
          await writeFile(join(checkoutOf(prompt), "docs", "contract.md"), "documented\n")
        }
        return "Fix pass finished; the host owns proof and acceptance."
      },
      finalIntegration: async ({ prompt }) => {
        finals += 1
        if (finals === 1) {
          await writeFile(join(checkoutOf(prompt), "docs", "final-reviewer-edit.md"), "edit\n")
        }
        return finalVerdictReply(prompt)
      },
    })
    const report = await h.run()
    expect(report).toStartWith("completed:")
    // The mutated ACCEPT never closed the plan: a blocker fix ran, then fresh
    // gates, a delta review and a second final review accepted the new head.
    expect(fixPrompts).toHaveLength(2)
    expect(fixPrompts[1]).toContain(
      "Read-only final integration reviewer changed the checkout; rerun gates and independent review",
    )
    expect(finals).toBe(2)
    const planGates = h.logs.filter(
      (line) => line.includes("gate 'unit': started") && line.endsWith("/wt/plan"),
    )
    const roundsWithGates = 3
    expect(planGates).toHaveLength(roundsWithGates)
    // The host committed the reviewer's edit only as fix-pass output, which the
    // fresh gates and reviews then verified before it landed.
    expect(await readFile(join(h.root, "docs", "final-reviewer-edit.md"), "utf8")).toBe("edit\n")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an oversized final delta-closure packet is reviewed through the bounded partition with every receipt",
  async () => {
    // Minor-only delta findings let the round reach the final review while their
    // carried notes push its packet past the transport envelope.
    const noteBytes = 1000
    const minorFindings = Math.ceil(MAX_INTEGRATION_PACKET_BYTES / noteBytes) + 1
    const scopes: string[] = []
    let reviews = 0
    const h = await harness("bounded-final-review", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ prompt }) => {
        if (isBoundedReviewPrompt(prompt)) {
          assertBoundedPacket(prompt)
          scopes.push(INTEGRATION_SCOPE_ID.exec(prompt)?.[1] ?? "missing-scope")
          return boundedReceipt(prompt)
        }
        reviews += 1
        if (reviews === 1) {
          return verdictReply("REJECT", [{ title: "seed a delta round", severity: "major" }])
        }
        return verdictReply(
          "REJECT",
          Array.from({ length: minorFindings }, (_, index) => ({
            title: `minor observation ${index}`,
            severity: "minor",
            note: "N".repeat(noteBytes),
          })),
        )
      },
      integrationFix: async ({ prompt }) => {
        await writeFile(join(checkoutOf(prompt), "docs", "delta.md"), "delta round\n")
        return "Fix pass finished; the host owns proof and acceptance."
      },
      finalIntegration: () => {
        throw new Error("an oversized final packet must never reach one direct reviewer")
      },
    })
    expect(await h.run()).toStartWith("completed:")
    expect(reviews).toBe(2)
    const evidence = h.logs.filter((line) =>
      line.startsWith(`${RUN_LOG}Integration review evidence:`),
    )
    expect(evidence).toHaveLength(1)
    const batches = Number(EXHAUSTIVE_BATCHES.exec(evidence[0] ?? "")?.[1])
    expect(batches).toBeGreaterThan(1)
    // Every batch and the fresh cross-cutting review returned its own exact receipt.
    expect(scopes.length).toBeGreaterThan(batches)
    expect(new Set(scopes).size).toBe(scopes.length)
    expect(scopes).not.toContain("missing-scope")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a final batch reviewer that dirties only its isolated checkout retries the review without a fix pass",
  async () => {
    const noteBytes = 1000
    const minorFindings = Math.ceil(MAX_INTEGRATION_PACKET_BYTES / noteBytes) + 1
    let reviews = 0
    let dirtied = false
    const fixPrompts: string[] = []
    const h = await harness("dirty-isolated-final-batch", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: async ({ prompt }) => {
        if (isBoundedReviewPrompt(prompt)) {
          if (!dirtied) {
            dirtied = true
            await writeFile(join(checkoutOf(prompt), "batch-reviewer-edit.md"), "edit\n")
          }
          return boundedReceipt(prompt)
        }
        reviews += 1
        if (reviews === 1) {
          return verdictReply("REJECT", [{ title: "seed a delta round", severity: "major" }])
        }
        return verdictReply(
          "REJECT",
          Array.from({ length: minorFindings }, (_, index) => ({
            title: `minor observation ${index}`,
            severity: "minor",
            note: "N".repeat(noteBytes),
          })),
        )
      },
      integrationFix: async ({ prompt }) => {
        fixPrompts.push(prompt)
        await writeFile(join(checkoutOf(prompt), "docs", "delta.md"), "delta round\n")
        return "Fix pass finished; the host owns proof and acceptance."
      },
    })
    expect(await h.run()).toStartWith("completed:")
    expect(dirtied).toBe(true)
    // Only the seeded delta finding paid for a fix pass; the dirty batch checkout did not.
    expect(fixPrompts).toHaveLength(1)
    expect(fixPrompts.join("\n")).not.toContain("Read-only final integration reviewer")
    expect(
      h.logs.filter((line) =>
        line.endsWith("review produced no valid verdict; retrying without a code change"),
      ),
    ).toHaveLength(1)
    expect(await Bun.file(join(h.root, "batch-reviewer-edit.md")).exists()).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("unrecoverable landing evidence is refused before admitting a resumed run", async () => {
  const h = await harness("record-repair-error", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () => verdictReply("REJECT"),
    integrationFix: () => "No edits.",
  })
  h.config.integrationReviewIterations = 1
  expect(await h.run()).toStartWith("failed: integration review")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  checkpoint.tasks["add-math-functions"].landingOid = undefined
  await saveCheckpoint(h.root, checkpoint)
  expect(await h.run()).toContain("saved completion for add-math-functions has no landing OID")
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("failed")
  expect(
    await Bun.file(join(h.root, ".makina/factory/0001-add-math-module/run.lock")).exists(),
  ).toBe(false)
})

test("parallel task workers serialize shared Git worktree registration", async () => {
  const h = await harness(
    "serialized-worktrees",
    "true",
    { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
    { independent: true },
  )
  h.config.concurrency = 2
  const gitModule = await import("../src/git.ts")
  const original = gitModule.gitOk
  let active = 0
  let peak = 0
  let registrations = 0
  // Forward every argument: commits stream their message through the options' stdin input.
  const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
    if (
      cwd !== h.root ||
      args[0] !== "worktree" ||
      args[1] !== "add" ||
      !args.some((arg) => arg.startsWith("makina/"))
    ) {
      return original(cwd, args, options)
    }
    registrations += 1
    active += 1
    peak = Math.max(peak, active)
    try {
      return await original(cwd, args, options)
    } finally {
      active -= 1
    }
  })
  try {
    expect(await h.run()).toStartWith("completed:")
    expect(registrations).toBe(2)
    expect(peak).toBe(1)
  } finally {
    stub.mockRestore()
  }
})

test("parallel conflicts are replayed and staged by the host without losing task records", async () => {
  const h = await harness(
    "conflict-replay",
    "true",
    {
      develop: async ({ prompt }) => {
        const reply = await devWork(prompt)
        await writeFile(
          join(checkoutOf(prompt), "bun.lock"),
          `# ${(prompt.includes("0101-") && "mathmod") || "mathops"}\n`,
        )
        return reply
      },
      review: ACCEPT,
      resolve: async ({ prompt }) => {
        await writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod and mathops\n")
        return "Resolved without git writes."
      },
      integration: ACCEPT,
    },
    { independent: true, configText: 'base_branch = "main"\nconcurrency = 2\n' },
  )
  h.config.gates.push(WHITESPACE_CHECK)
  expect(await h.run()).toStartWith("completed:")
  expect(h.api.prompts.some((prompt) => prompt.includes("Resolve the conflict markers"))).toBe(true)
  expect(
    h.api.created.some(
      (entry) =>
        String(entry.title).startsWith("Developer: 010") &&
        String(entry.title).includes("— conflict resolution · "),
    ),
  ).toBe(true)
  const plan = await loadPlan(join(h.root, "docs/plans/0001-add-math-module"))
  expect(plan.tasks.every((task) => task.status === "done" && task.mergedAs !== "")).toBe(true)
  expect((await sh(h.root, "git status --porcelain")).output.trim()).toBe("")
})

test(
  "a lost reviewer during conflict replay restarts only the replay review",
  async () => {
    let lost = false
    const h = await harness(
      "conflict-replay-lost-reviewer",
      "true",
      {
        develop: async ({ prompt }) => {
          const reply = await devWork(prompt)
          await writeFile(
            join(checkoutOf(prompt), "bun.lock"),
            `# ${(prompt.includes("0101-") && "mathmod") || "mathops"}\n`,
          )
          return reply
        },
        // A task's second review only happens after its landing conflict was resolved.
        review: ({ ordinal }) => {
          if (ordinal === 2 && !lost) {
            lost = true
            throw new Error("Session.NotFoundError: replay reviewer deleted")
          }
          return verdictReply("ACCEPT")
        },
        resolve: async ({ prompt }) => {
          await writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod and mathops\n")
          return "Resolved without git writes."
        },
        integration: ACCEPT,
      },
      { independent: true, configText: 'base_branch = "main"\nconcurrency = 2\n' },
    )
    h.config.gates.push(WHITESPACE_CHECK)
    expect(await h.run()).toStartWith("completed:")
    expect(lost).toBe(true)
    const tasks = Object.values((await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks ?? {})
    expect(tasks.map((task) => task.transientRetries).sort()).toEqual([0, 1])
    expect(tasks.every((task) => task.stage === "done")).toBe(true)
    expect(h.logs.some((line) => line.includes("Task checkout changed after review"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test.each(["report", "markers"])(
  "failed conflict %s retries carry diagnostics and transfer to the architect",
  async (failureKind) => {
    const h = await harness(
      `conflict-${failureKind}-history`,
      "true",
      {
        develop: async ({ prompt }) => {
          const reply = await devWork(prompt)
          await writeFile(
            join(checkoutOf(prompt), "bun.lock"),
            `# ${(prompt.includes("0101-") && "mathmod") || "mathops"}\n`,
          )
          return reply
        },
        review: ACCEPT,
        resolve: async ({ prompt, ordinal }) => {
          if (ordinal <= 2) {
            if (failureKind === "report") {
              return failedReport(
                "Cannot reconcile the headings",
                ["Inspected both headings"],
                ["Conflicting bun.lock headings remain"],
              )
            }
            return "Claimed to fix it but left the markers."
          }
          expect(prompt).toContain("Address this task yourself")
          expect(prompt).toContain(architectCatalogLine(prompt, h.plan, h.config))
          expect(prompt).toContain(
            (failureKind === "report" && "Cannot reconcile the headings") ||
              "Unresolved conflict markers remain in: bun.lock",
          )
          await writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod and mathops\n")
          return "Resolved both headings; proof passes."
        },
        integration: ACCEPT,
      },
      { independent: true, configText: 'base_branch = "main"\nconcurrency = 2\n' },
    )
    h.config.gates.push(WHITESPACE_CHECK)
    h.config.developerRetries = 1
    expect(await h.run()).toStartWith("completed:")
    expect(
      h.api.created.filter(
        (entry) =>
          String(entry.title).startsWith("Architect:") &&
          String(entry.title).includes("— conflict resolution · "),
      ),
    ).toHaveLength(1)
    expect(await Bun.file(join(h.root, "bun.lock")).text()).toBe("# mathmod and mathops\n")
    expect(h.api.interrupted).toHaveLength(h.api.created.length)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

const PLAN_SLUG = "0001-add-math-module"

/** Two independent tasks whose lockfile edits conflict when the second one lands. */
async function conflictingReadmeHarness(
  name: string,
  resolve: ScriptHandler,
  readme: (prompt: string) => Promise<void> = (prompt) =>
    writeFile(
      join(checkoutOf(prompt), "bun.lock"),
      `# ${(prompt.includes("0101-") && "mathmod") || "mathops"}\n`,
    ),
): Promise<Harness> {
  const h = await harness(
    name,
    "true",
    {
      develop: async ({ prompt }) => {
        const reply = await devWork(prompt)
        await readme(prompt)
        return reply
      },
      review: ACCEPT,
      resolve,
      integration: ACCEPT,
    },
    { independent: true, configText: 'base_branch = "main"\nconcurrency = 2\n' },
  )
  h.config.gates.push(WHITESPACE_CHECK)
  return h
}

test(
  "a setext heading underline in a resolved file is not mistaken for a conflict marker",
  async () => {
    let resolutions = 0
    const h = await conflictingReadmeHarness("conflict-setext", async ({ prompt }) => {
      resolutions += 1
      await writeFile(
        join(checkoutOf(prompt), "bun.lock"),
        "mathmod and mathops\n=======\n\nBoth modules.\n",
      )
      return "Resolved with a setext heading."
    })
    expect(await h.run()).toStartWith("completed:")
    expect(resolutions).toBe(1)
    expect(await Bun.file(join(h.root, "bun.lock")).text()).toContain("=======\n")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a modify/delete conflict resolved by deleting the file lands without a retry",
  async () => {
    let resolutions = 0
    const h = await conflictingReadmeHarness(
      "conflict-delete",
      async ({ prompt }) => {
        resolutions += 1
        await rm(join(checkoutOf(prompt), "bun.lock"), { force: true })
        return "Resolved by deleting bun.lock."
      },
      (prompt) => {
        if (prompt.includes("0101-")) {
          return writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod revised\n")
        }
        return rm(join(checkoutOf(prompt), "bun.lock"))
      },
    )
    expect(await h.run()).toStartWith("completed:")
    expect(resolutions).toBe(1)
    expect(await pathPresent(join(h.root, "bun.lock"))).toBe(false)
    const tasks = Object.values((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks ?? {})
    expect(tasks.every((task) => (task.developerFailureCount ?? 0) === 0)).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a lost conflict worker restarts the landing on the session budget without a developer retry",
  async () => {
    const h = await conflictingReadmeHarness(
      "conflict-lost-worker",
      async ({ prompt, ordinal }) => {
        if (ordinal === 1) {
          throw new Error("Session.NotFoundError: conflict worker deleted")
        }
        await writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod and mathops\n")
        return "Resolved without git writes."
      },
    )
    expect(await h.run()).toStartWith("completed:")
    const tasks = Object.values((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks ?? {})
    expect(tasks.map((task) => task.transientRetries).sort()).toEqual([0, 1])
    expect(tasks.every((task) => (task.developerFailureCount ?? 0) === 0)).toBe(true)
    expect(tasks.every((task) => task.stage === "done")).toBe(true)
    expect(h.logs.some((line) => line.includes("Task checkout changed after review"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a lost conflict worker after a reviewed conflict replay lands on the replay's accepted snapshot",
  async () => {
    let resolutions = 0
    const h = await harness("conflict-lost-after-replay", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      resolve: async ({ prompt }) => {
        resolutions += 1
        if (resolutions === 2) {
          throw new Error("Session.NotFoundError: conflict worker deleted")
        }
        await writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod resolved\n")
        return "Resolved without git writes."
      },
      integration: ACCEPT,
    })
    const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
    const gitModule = await import("../src/git.ts")
    const originalMerge = mergeModule.mergeBranch
    const originalGitOk = gitModule.gitOk
    let planMerges = 0
    // The first two landings of the first task conflict; each replay into the task checkout
    // reports a conflict without starting a real merge, so aborting it is a no-op.
    const merge = spyOn(mergeModule, "mergeBranch").mockImplementation((cwd, branch, message) => {
      if (cwd === integration && isTaskLandingMerge(message)) {
        planMerges += 1
        if (planMerges <= 2) {
          return Promise.resolve({
            code: 1,
            stdout: "",
            stderr: "CONFLICT (simulated)",
            conflicts: ["bun.lock"],
          })
        }
      }
      if (branch.startsWith("plan/") && planMerges <= 2) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr: "CONFLICT (simulated)",
          conflicts: ["bun.lock"],
        })
      }
      return originalMerge(cwd, branch, message)
    })
    const abort = spyOn(gitModule, "gitOk").mockImplementation((cwd, args, options) => {
      if (args[0] === "merge" && args[1] === "--abort" && planMerges <= 2) {
        return Promise.resolve("")
      }
      return originalGitOk(cwd, args, options)
    })
    try {
      expect(await h.run()).toStartWith("completed:")
    } finally {
      merge.mockRestore()
      abort.mockRestore()
    }
    // The third landing merges for real, so only the first two conflicts need a worker.
    expect(resolutions).toBe(2)
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(task?.stage).toBe("done")
    expect(task?.transientRetries).toBe(1)
    expect(task?.developerFailureCount ?? 0).toBe(0)
    expect(h.logs.some((line) => line.includes("Task checkout changed after review"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a plan blocker reported during conflict resolution goes straight to one architect",
  async () => {
    const h = await conflictingReadmeHarness(
      "conflict-plan-blocker",
      async ({ prompt, ordinal }) => {
        if (ordinal === 1) {
          return planBlockerReport(
            "Both headings are frozen by the contract",
            ["Inspected both sides"],
            ["The contract forbids both"],
          )
        }
        expect(prompt).toContain("Both headings are frozen by the contract")
        await writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod and mathops\n")
        return "Resolved both headings within the contract."
      },
    )
    expect(await h.run()).toStartWith("completed:")
    const resolvers = h.api.created.filter((entry) =>
      String(entry.title).includes("— conflict resolution · "),
    )
    expect(resolvers.map((entry) => String(entry.title).split(":")[0])).toEqual([
      "Developer",
      "Architect",
    ])
    const tasks = Object.values((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks ?? {})
    const escalated = tasks.filter((task) => task.architectTakenOver)
    expect(escalated).toHaveLength(1)
    expect(escalated[0]?.developerFailureCount ?? 0).toBe(0)
    expect(escalated[0]?.developerFailures?.[0]?.evidence).toContain("Plan contract blocker")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an exhausted conflict replay records the task failure exactly once",
  async () => {
    const h = await conflictingReadmeHarness("conflict-terminal-once", () =>
      failedReport("Cannot reconcile the headings", ["Inspected both"], ["Conflicts remain"]),
    )
    h.config.developerRetries = 0
    const report = await h.run()
    expect(report).toStartWith("failed: task(s)")
    const failures = h.api.activity.filter((entry) =>
      TASK_FAILED_MILESTONE.test(String(entry.text)),
    )
    expect(failures).toHaveLength(1)
    expect(String(failures[0]?.text)).toContain("Architect takeover failed at develop")
    expect(h.logs.filter((line) => TASK_FAILED_LOG.test(line))).toHaveLength(1)
    const tasks = Object.values((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks ?? {})
    expect(tasks.map((task) => task.stage).sort()).toEqual(["done", "failed"])
  },
  FACTORY_TEST_TIMEOUT_MS,
)
const INTEGRATION_WORKTREE_PATH = `.makina/factory/${PLAN_SLUG}/wt/plan`
/** Mirrors the factory's persisted per-task landing budget. */
const MAX_MERGE_ATTEMPTS = 9
/** Plan-side landings spent before the simulated interruption. */
const MERGES_BEFORE_INTERRUPTION = 3
const INTERRUPT_WAIT_MS = 10_000
/** Polls a host-observed interruption for about {@link INTERRUPT_WAIT_MS} without a busy loop. */
const INTERRUPT_WAIT = {
  attempts: Math.ceil(INTERRUPT_WAIT_MS / CANCELLATION_POLL_INTERVAL_MS),
  intervalMs: CANCELLATION_POLL_INTERVAL_MS,
}

type MergeBranch = typeof import("../src/gitMerge.ts")["mergeBranch"]

/** A task landing merges its verified commit, not the branch name, so it is recognized by its message. */
const isTaskLandingMerge = (message: string | undefined): boolean =>
  message?.startsWith("chore: land task ") === true

/**
 * Make every plan-side landing of a task branch report a conflict, so each
 * landing attempt spends merge budget; `onPlanMerge` observes each attempt and
 * `replay` answers the replay into the task checkout (clean by default).
 */
async function simulateLandingConflicts(
  root: string,
  hooks: {
    onPlanMerge?: (count: number) => Promise<void>
    replay?: (real: MergeBranch, ...args: Parameters<MergeBranch>) => ReturnType<MergeBranch>
  } = {},
): Promise<{ merges: () => number; restore: () => void }> {
  const gitModule = await import("../src/git.ts")
  const integration = join(root, INTEGRATION_WORKTREE_PATH)
  const originalMerge = mergeModule.mergeBranch
  const originalGitOk = gitModule.gitOk
  let merges = 0
  const merge = spyOn(mergeModule, "mergeBranch").mockImplementation(
    async (cwd, branch, message) => {
      if (cwd === integration && isTaskLandingMerge(message)) {
        merges += 1
        await hooks.onPlanMerge?.(merges)
        return { code: 1, stdout: "", stderr: "CONFLICT (simulated)", conflicts: ["bun.lock"] }
      }
      if (branch.startsWith("plan/")) {
        if (hooks.replay) {
          return hooks.replay(originalMerge, cwd, branch, message)
        }
        return { code: 0, stdout: "", stderr: "", conflicts: [] }
      }
      return originalMerge(cwd, branch, message)
    },
  )
  // The simulated conflict leaves no merge in progress, so its abort is a no-op.
  const abort = spyOn(gitModule, "gitOk").mockImplementation((cwd, args, options) => {
    if (cwd === integration && args[0] === "merge" && args[1] === "--abort") {
      return Promise.resolve("")
    }
    return originalGitOk(cwd, args, options)
  })
  return {
    merges: () => merges,
    restore: () => {
      merge.mockRestore()
      abort.mockRestore()
    },
  }
}

test("repeated landing conflicts exhaust the persisted merge budget and fail closed", async () => {
  const h = await harness("merge-budget", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const landing = await simulateLandingConflicts(h.root)
  try {
    expect(await h.run()).toContain("landing exhausted its merge budget")
  } finally {
    landing.restore()
  }
  expect(landing.merges()).toBe(MAX_MERGE_ATTEMPTS)
  const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
  expect(task?.stage).toBe("failed")
  expect(task?.mergeAttempts).toBe(MAX_MERGE_ATTEMPTS)
  expect(task?.failureReason).toBe("landing exhausted its merge budget")
  expect(h.logs.some((line) => line.includes("refilled"))).toBe(false)
})

test(
  "a resumed landing spends only the merge budget left before its interruption",
  async () => {
    const h = await harness("merge-budget-resume", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const landing = await simulateLandingConflicts(h.root, {
      onPlanMerge: async (count) => {
        if (count !== MERGES_BEFORE_INTERRUPTION) {
          return
        }
        const interrupted = h.api.interrupted.length
        await requestStop(h.root, PLAN_SLUG, "dashboard")
        await pollUntil(() => h.api.interrupted.length > interrupted, INTERRUPT_WAIT)
        throw new Error("simulated interruption during landing")
      },
    })
    try {
      expect(await h.run()).toStartWith("stopped safely:")
      const stopped = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
      expect(stopped?.stage).toBe("land")
      expect(stopped?.mergeAttempts).toBe(MERGES_BEFORE_INTERRUPTION)
      expect(await h.run()).toContain("landing exhausted its merge budget")
    } finally {
      landing.restore()
    }
    expect(landing.merges()).toBe(MAX_MERGE_ATTEMPTS)
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(task?.mergeAttempts).toBe(MAX_MERGE_ATTEMPTS)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a replay merge Git refuses without conflicts fails closed instead of spawning a resolver", async () => {
  const h = await harness("replay-refused", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  const landing = await simulateLandingConflicts(h.root, {
    // A plan-side file the task checkout holds untracked makes the real replay refuse to start.
    replay: async (real, cwd, branch, message) => {
      await writeFile(join(integration, "blocker.txt"), "plan\n")
      await sh(integration, "git add blocker.txt && git commit -qm 'chore: plan-side blocker'")
      await writeFile(join(cwd, "blocker.txt"), "task\n")
      return real(cwd, branch, message)
    },
  })
  let report: string
  try {
    report = await h.run()
  } finally {
    landing.restore()
  }
  expect(landing.merges()).toBe(1)
  expect(report).toContain("task replay failed")
  expect(report).toContain("untracked working tree files would be overwritten")
  expect(h.api.prompts.some((prompt) => prompt.includes("Resolve the conflict markers"))).toBe(
    false,
  )
  const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
  expect(task?.stage).toBe("failed")
  expect(task?.failureReason).toStartWith("task replay failed")
})

test("a landing merge a hook refuses to commit leaves no merge state in the plan checkout", async () => {
  const h = await harness("landing-hook-refused", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  // A repository-local hooks directory whose pre-merge-commit hook rejects every merge commit.
  const hooks = join(h.root, ".git", "makina-test-hooks")
  await mkdir(hooks, { recursive: true })
  await writeFile(
    join(hooks, "pre-merge-commit"),
    "#!/bin/sh\necho 'merge commits are refused' >&2\nexit 1\n",
    { mode: 0o755 },
  )
  await gitOk(h.root, ["config", "core.hooksPath", hooks])
  const report = await h.run()
  expect(report).toContain("task landing failed")
  expect(report).toContain("merge commits are refused")
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  expect((await sh(integration, "git rev-parse -q --verify MERGE_HEAD")).code).not.toBe(0)
  expect(await gitOk(integration, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
  expect(task?.stage).toBe("failed")
  expect(task?.failureReason).toStartWith("task landing failed")
})

/** A shell test that the commit being made stages `path`. */
const stagesPath = (path: string): string => `git diff --cached --name-only | grep -qx '${path}'`

/**
 * Shell conditions selecting the one host commit a rewriting test hook targets:
 * the base landing, a task's gated review snapshot, or the plan's completion
 * records (the only commit that stages the cross-plan roll-up).
 */
const HOOK_TARGETS = {
  base: (root: string) =>
    `[ "$(git rev-parse --show-toplevel)" = '${root}' ] && ${stagesPath("src/mathmod.ts")}`,
  task: () =>
    `case "$(git rev-parse --show-toplevel)" in */wt/plan) false ;; */wt/*) true ;; *) false ;; esac && ${stagesPath("src/mathmod.ts")}`,
  completion: () => stagesPath(PLAN_ROLLUP_RECORD),
}

test.each([
  { strategy: "squash" as const, checkout: "base" as const },
  { strategy: "merge" as const, checkout: "base" as const },
  { strategy: "squash" as const, checkout: "task" as const },
  { strategy: "squash" as const, checkout: "completion" as const },
])(
  "a rewriting hook on the $checkout commit cannot change the verified tree a $strategy landing seals",
  async ({ strategy, checkout }) => {
    const h = await harness(`rewriting-${checkout}-hook-${strategy}`, "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    h.config.landStrategy = strategy
    // A formatter-style hook that rewrites an implementation file and stages it into the one
    // host commit it targets, after the host proved that commit's tree.
    const hooks = join(h.root, ".git", "makina-test-hooks")
    await mkdir(hooks, { recursive: true })
    const rewrite = `#!/bin/sh\nif ${HOOK_TARGETS[checkout](h.root)}; then\n  echo hooked >> src/mathmod.ts\n  git add src/mathmod.ts\nfi\n`
    await Promise.all(
      ["pre-commit", "pre-merge-commit"].map((hook) =>
        writeFile(join(hooks, hook), rewrite, { mode: 0o755 }),
      ),
    )
    await gitOk(h.root, ["config", "core.hooksPath", hooks])
    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(await readFile(join(h.root, "src/mathmod.ts"), "utf8")).not.toContain("hooked")
    expect(await gitOk(h.root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await loadCheckpoint(h.root, PLAN_SLUG)).toMatchObject({ phase: "landed" })
  },
)

test.each([
  {
    strategy: "squash" as const,
    // Git refuses the squash commit after the squash is already staged.
    refuse: (args: string[]) =>
      args.includes("commit") && args.some((arg) => arg.startsWith("chore: land plan ")),
  },
  {
    strategy: "merge" as const,
    // Git stages the merge and records MERGE_HEAD, then refuses the merge commit.
    refuse: (args: string[]) => args.includes("merge") && args.includes("--no-ff"),
  },
])(
  "a refused $strategy base landing leaves the base checkout clean at its base",
  async ({ strategy, refuse }) => {
    const h = await harness(`refused-base-landing-${strategy}`, "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    h.config.landStrategy = strategy
    const gitModule = await import("../src/git.ts")
    const original = gitModule.gitOk
    let refused = 0
    const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
      if (cwd !== h.root || !refuse(args)) {
        return original(cwd, args, options)
      }
      refused += 1
      if (strategy === "merge") {
        const at = args.indexOf("--no-ff") + 1
        await original(cwd, [...args.slice(0, at), "--no-commit", ...args.slice(at)], options)
      }
      throw new Error("simulated base landing refusal")
    })
    let outcome: string
    try {
      // A landing refusal fails the run, whether it settles as a report or a rejection.
      outcome = await h.run().catch((error: unknown) => errorMessage(error))
    } finally {
      stub.mockRestore()
    }
    expect(refused).toBe(1)
    expect(outcome).toContain("simulated base landing refusal")
    const checkpoint = await loadCheckpoint(h.root, PLAN_SLUG)
    expect(checkpoint?.phase).not.toBe("landed")
    expect((await sh(h.root, "git rev-parse -q --verify MERGE_HEAD")).code).not.toBe(0)
    expect(await gitOk(h.root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await revParse(h.root, "HEAD")).toBe(checkpoint?.base ?? "")
  },
)

test("a landing commit whose tree differs from the verified head is never recorded as landed", async () => {
  const h = await harness("drifted-landing-tree", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const gitModule = await import("../src/git.ts")
  const original = gitModule.gitOk
  // Whatever rewrites it, a sealed landing commit that drifted from the verified tree fails closed.
  const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
    const output = await original(cwd, args, options)
    if (cwd === h.root && args.some((arg) => arg.startsWith("chore: land plan "))) {
      await writeFile(join(h.root, "drift.txt"), "unverified\n")
      await original(cwd, ["add", "--", "drift.txt"])
      await original(cwd, ["commit", "--amend", "--no-edit", "--quiet"])
    }
    return output
  })
  let outcome: string
  try {
    outcome = await h.run().catch((error: unknown) => errorMessage(error))
  } finally {
    stub.mockRestore()
  }
  expect(outcome).toContain("does not hold the verified tree")
  expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).not.toBe("landed")
})

test("a failed landed-checkout cleanup cannot split the landing record from the checkpoint", async () => {
  const h = await harness("landing-cleanup-failure", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const gitModule = await import("../src/git.ts")
  const original = gitModule.gitOk
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  const taskCheckouts = join(h.root, `.makina/factory/${PLAN_SLUG}/wt/`)
  let refused = 0
  const stub = spyOn(gitModule, "gitOk").mockImplementation((cwd, args, options) => {
    const [command, action, force, path] = args
    if (
      cwd === h.root &&
      `${command} ${action} ${force}` === "worktree remove --force" &&
      path?.startsWith(taskCheckouts) &&
      path !== integration &&
      refused === 0
    ) {
      refused += 1
      return Promise.reject(new Error("simulated worktree removal failure"))
    }
    return original(cwd, args, options)
  })
  let report: string
  try {
    report = await h.run()
  } finally {
    stub.mockRestore()
  }
  expect(refused).toBe(1)
  expect(report).toStartWith("completed:")
  expect(
    h.logs.some((line) =>
      line.includes("landed checkout removal failed: simulated worktree removal failure"),
    ),
  ).toBe(true)
  // The still-registered checkout keeps its branch, and that failure is named too.
  expect(h.logs.some((line) => line.includes("landed branch deletion failed:"))).toBe(true)
  const tasks = Object.values((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks ?? {})
  expect(tasks.every((task) => task.stage === "done" && task.landingOid !== undefined)).toBe(true)
  const plan = await loadPlan(join(h.root, PLAN_RECORD_PATH))
  expect(plan.tasks.every((task) => task.status === "done" && task.mergedAs !== "")).toBe(true)
})

test("plan landing persists the landed phase before its logged best-effort cleanup", async () => {
  const h = await harness("plan-landing-cleanup-failure", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const gitModule = await import("../src/git.ts")
  const original = gitModule.gitOk
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  const phases: Array<string | undefined> = []
  const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
    if (cwd === h.root && args.join(" ") === `worktree remove --force ${integration}`) {
      phases.push((await loadCheckpoint(h.root, PLAN_SLUG))?.phase)
      throw new Error("simulated integration checkout removal failure")
    }
    return original(cwd, args, options)
  })
  let report: string
  try {
    report = await h.run()
  } finally {
    stub.mockRestore()
  }
  expect(report).toStartWith("completed:")
  // The cleanup ran only after the landed phase was durable.
  expect(phases).toEqual(["landed"])
  expect(h.logs).toContainEqual(
    `Factory ${PLAN_SLUG}: integration checkout removal failed: simulated integration checkout removal failure`,
  )
  // The plan branch is still checked out in the kept checkout, so its deletion fails visibly too.
  expect(h.logs).toContainEqual(
    expect.stringContaining(`Factory ${PLAN_SLUG}: plan branch deletion failed:`),
  )
  expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("landed")
  expect(await gitOk(h.root, ["log", "-1", "--format=%s"])).toStartWith("chore: land plan")
})

test("a task verdict recovered by the verdict retry is still reported in the main chat", async () => {
  let malformed = false
  const h = await harness("verdict-retry-milestone", "true", {
    develop: DEVELOP,
    review: () => {
      if (malformed) {
        return verdictReply("ACCEPT")
      }
      malformed = true
      return "Looks fine to me."
    },
    integration: ACCEPT,
  })
  // Task-scoped milestones address the coordinator, whose inbox the role API keeps quiet.
  const sessionsModule = await import("../src/sessions.ts")
  const original = sessionsModule.roleMilestone
  const milestones: string[] = []
  const spy = spyOn(sessionsModule, "roleMilestone").mockImplementation(
    (api, parentId, text, metadata) => {
      milestones.push(text)
      return original(api, parentId, text, metadata)
    },
  )
  try {
    expect(await h.run()).toStartWith("completed:")
  } finally {
    spy.mockRestore()
  }
  expect(malformed).toBe(true)
  expect(milestones).toContain("Task add-math-functions: ACCEPT (0 findings).")
  expect(milestones).toContain("Task add-negate-function: ACCEPT (0 findings).")
})

test("an integration verdict recovered by the verdict retry is still reported in the main chat", async () => {
  let malformed = false
  const h = await harness("integration-verdict-retry-milestone", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () => {
      if (malformed) {
        return verdictReply("ACCEPT")
      }
      malformed = true
      return "The integration looks fine to me."
    },
  })
  const sessionsModule = await import("../src/sessions.ts")
  const original = sessionsModule.roleMilestone
  const milestones: string[] = []
  const spy = spyOn(sessionsModule, "roleMilestone").mockImplementation(
    (api, parentId, text, metadata) => {
      milestones.push(text)
      return original(api, parentId, text, metadata)
    },
  )
  try {
    expect(await h.run()).toStartWith("completed:")
  } finally {
    spy.mockRestore()
  }
  expect(malformed).toBe(true)
  expect(milestones).toContain("Integration round 1: ACCEPT (0 findings).")
})

test("failed developer sessions are stopped and retained while retry budgets reset", async () => {
  const state = { broken: true }
  const isBroken = (): boolean => state.broken
  const h = await harness(
    "developer-error",
    "true",
    {
      develop: ({ prompt }) => {
        if (isBroken()) {
          throw new Error("model unavailable")
        }
        if (prompt.includes("# Task 0101-add-math-functions")) {
          expect(prompt).toContain("model unavailable")
          expect(prompt).toContain("architect model unavailable")
        }
        return devWork(prompt)
      },
      takeover: () => {
        throw new Error("architect model unavailable")
      },
      review: ACCEPT,
      integration: ACCEPT,
    },
    { configText: MODELS_ALL },
  )
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  expect(await h.run()).toStartWith("failed:")
  expect(h.api.interrupted).toHaveLength(h.api.created.length)
  state.broken = false
  expect(await h.run()).toStartWith("completed:")
  expect(h.api.interrupted).toHaveLength(h.api.created.length)
  const taskCheckpoint = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks[
    "add-math-functions"
  ]
  expect(taskCheckpoint?.developerFailureCount).toBe(0)
  expect(taskCheckpoint?.developerFailures).toHaveLength(
    DEFAULT_DEVELOPER_ATTEMPTS + 1 + MAX_TAKEOVER_CORRECTIONS,
  )
  expect(taskCheckpoint?.architectTakenOver).toBe(false)
})

test("retrying a failed task whose branch packet is already in progress claims it without an empty commit", async () => {
  const state = { broken: true }
  const isBroken = (): boolean => state.broken
  const h = await harness(
    "retry-claimed-packet",
    "true",
    {
      develop: ({ prompt }) => {
        if (isBroken()) {
          throw new Error("model unavailable")
        }
        return devWork(prompt)
      },
      takeover: () => {
        throw new Error("architect model unavailable")
      },
      review: ACCEPT,
      integration: ACCEPT,
    },
    { configText: MODELS_ALL },
  )
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  expect(await h.run()).toStartWith("failed:")
  const failedTask = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks[
    "add-math-functions"
  ]
  expect(failedTask?.stage).toBe("failed")
  const worktree = failedTask?.worktree ?? ""
  // Simulate failTask's swallowed status write: the branch packet still says in_progress.
  const marked = await sh(
    worktree,
    `files=$(git grep -l '^status: failed' -- ${PLAN_RECORD_PATH}) && sed -i 's/^status: failed$/status: in_progress/' $files && git commit -qam 'test: lose the failure record'`,
  )
  expect(marked.code).toBe(0)
  state.broken = false
  expect(await h.run()).toStartWith("completed:")
})

test("safe stops preserve landed tasks and resume the remaining work", async () => {
  const control = { stop: true, root: "" }
  const shouldStop = (): boolean => control.stop
  const h = await harness("stop-resume", "true", {
    develop: async ({ prompt }) => {
      if (shouldStop()) {
        control.stop = false
        await requestStop(control.root, "0001-add-math-module", "dashboard")
      }
      return devWork(prompt)
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  control.root = h.root
  expect(await h.run()).toStartWith("stopped safely:")
  expect(await h.run()).toStartWith("completed:")
  expect(
    h.api.prompts.filter((prompt) => prompt.startsWith("You are the factory developer")),
  ).toHaveLength(2)
})

test("idle workers remain available when a dependency unlocks parallel tasks", async () => {
  const h = await harness(
    "fanout",
    "true",
    {
      develop: async ({ prompt }) => {
        await sleep(CANCELLATION_POLL_INTERVAL_MS)
        return devWork(prompt)
      },
      review: ACCEPT,
      integration: ACCEPT,
    },
    { fanout: true, configText: MODELS_ALL.replace("concurrency = 1", "concurrency = 2") },
  )
  expect(await h.run()).toStartWith("completed:")
  expect(h.api.maxConcurrentTaskActors).toBeGreaterThanOrEqual(2)
  expect((await sh(h.root, "bun run checks/verify-other.ts")).code).toBe(0)
})

test("integration fixer failures clean up the session and persist a failed phase", async () => {
  const h = await harness(
    "integration-fixer-error",
    "true",
    {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => verdictReply("REJECT"),
      integrationFix: () => {
        throw new Error("fixer unavailable")
      },
    },
    { configText: MODELS_ALL },
  )
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  await expect(h.run()).rejects.toThrow("fixer unavailable")
  expect(h.api.interrupted).toHaveLength(h.api.created.length)
  const state = await Bun.file(
    join(h.root, ".makina/factory/0001-add-math-module/state.json"),
  ).json()
  expect(state.phase).toBe("failed")
  expect(await pathPresent(join(h.root, ".makina/factory/0001-add-math-module/run.lock"))).toBe(
    false,
  )
})

test(
  "a plan without depended-on plans is unaffected",
  async () => {
    const h = await dependencyHarness("independent", undefined)
    const report = await h.run()
    expect(report).toStartWith("completed:")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

const tamper: ScriptHandler = async ({ prompt }) => {
  const reply = await devWork(prompt)
  const worktree = checkoutOf(prompt)
  let packet: string
  if (prompt.includes("# Task 0101-add-math-functions")) {
    packet = join(
      worktree,
      "docs",
      "plans",
      "0001-add-math-module",
      "tasks",
      "0101-add-math-functions.md",
    )
  } else {
    packet = join(
      worktree,
      "docs",
      "plans",
      "0001-add-math-module",
      "tasks",
      "0102-add-negate-function.md",
    )
  }
  await sh(worktree, `printf 'TAMPERED\\n' >> '${packet}'`)
  await sh(worktree, `sed -i 's/verify-mathmod.ts/true/' '${packet}'`)
  return reply
}

test(
  "a develop turn that rewrites the task packet cannot land the change",
  async () => {
    const h = await harness("tamper", "bun run checks/verify-mathmod.ts", {
      develop: tamper,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const report = await h.run()
    expect(report).toStartWith("completed:")

    // The landed packet keeps the approved Done when and carries no tamper line:
    // every agent-work commit was preceded by a restore of the plan record.
    const packet = join(
      h.root,
      "docs",
      "plans",
      "0001-add-math-module",
      "tasks",
      "0101-add-math-functions.md",
    )
    const landed = await Bun.file(packet).text()
    expect(landed).not.toContain("TAMPERED")
    expect(landed).toContain("bun run checks/verify-mathmod.ts")
    // The tamper never entered history on any branch.
    const history = await sh(h.root, "git log --all --oneline -S TAMPERED -- docs/plans")
    expect(history.output.trim()).toBe("")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a live run lock refuses before any preflight or execution witness runs", async () => {
  const h = await harness("live-lock-fast-path", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const feasibility = await import("../src/feasibilityAdmission.ts")
  const readiness = spyOn(feasibility, "implementationAdmission")
  const release = await acquireLock(h.root, "0001-add-math-module")
  try {
    const refused = await h.run().then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(refused).toBeInstanceOf(LockHeldError)
    expect((refused as Error).message).toContain("appears active")
    expect(readiness).not.toHaveBeenCalled()
    expect(h.api.prompts).toEqual([])
  } finally {
    readiness.mockRestore()
    await release()
  }
  expect(await h.run()).toStartWith("completed:")
})

test("a setup failure after acquiring the lock releases it for the next run", async () => {
  const h = await harness("admission-lock-release", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const stopPath = stopRequestPath(h.root, "0001-add-math-module")
  await mkdir(join(stopPath, "blocker"), { recursive: true })
  await expect(h.run()).rejects.toThrow()
  expect(await pathPresent(join(h.root, ".makina/factory/0001-add-math-module/run.lock"))).toBe(
    false,
  )
  expect(await loadCheckpoint(h.root, "0001-add-math-module")).toBeUndefined()
  await rm(stopPath, { recursive: true, force: true })
  expect(await h.run()).toStartWith("completed:")
})

test("a plan-record integrity failure at landing persists its cause in the checkpoint", async () => {
  const h = await harness("record-integrity-reason", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const worktree = join(h.root, ".makina/factory/0001-add-math-module/wt/plan")
  const record = h.logs.push.bind(h.logs)
  // The acceptance log is the last host step before the integrity check, so a
  // drift committed here bypasses every earlier repair boundary.
  h.logs.push = (...lines: string[]): number => {
    if (lines.some((line) => line.includes("integration review accepted; landing the plan"))) {
      writeFileSync(join(worktree, PLAN_RECORD_PATH, "ARCHITECTURE.md"), "late drift\n")
      for (const args of [
        ["add", "--", PLAN_RECORD_PATH],
        ["commit", "-qm", "chore: simulate late plan drift"],
      ]) {
        const result = Bun.spawnSync(["git", ...args], { cwd: worktree })
        if (result.exitCode !== 0) {
          throw new Error(`git ${args.join(" ")} failed`)
        }
      }
    }
    return record(...lines)
  }
  const report = await h.run()
  expect(report).toStartWith(`failed: the plan record ${PLAN_RECORD_PATH} changed during the run`)
  expect(report).toContain("ARCHITECTURE.md: changed beyond the factory's status fields")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("failed")
  expect(checkpoint?.failureReason).toBe(report.slice("failed: ".length))
})

test("a thrown integration failure names the last integration action", async () => {
  let fixes = 0
  const h = await harness(
    "integration-throw-last-action",
    "true",
    {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => verdictReply("REJECT", [{ title: "keep finding", severity: "major" }]),
      integrationFix: async ({ prompt }) => {
        fixes += 1
        if (fixes > 1) {
          throw new Error("fixer unavailable")
        }
        await writeFile(join(checkoutOf(prompt), "docs", "first-fix.md"), "fixed\n")
        return "Fix committed; the host must review again."
      },
    },
    { configText: MODELS_ALL },
  )
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  const rejection = await h.run().then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(rejection).toBeInstanceOf(Error)
  const { message } = rejection as Error
  expect(message).toContain("fixer unavailable")
  // The in-flight round-2 fix pass is the last action, not the settled round 1.
  expect(message).toContain(
    "; last action: round 2: review rejected 1 blocking finding(s) (0 minor recorded); fix pass running",
  )
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("failed")
  expect(checkpoint?.failureReason).toBe(message)
})

test("a real failure coinciding with a dashboard stop keeps the stop label and names the failure", async () => {
  let fixes = 0
  const h = await harness(
    "integration-throw-during-stop",
    "true",
    {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => verdictReply("REJECT", [{ title: "keep finding", severity: "major" }]),
      integrationFix: async ({ prompt }) => {
        fixes += 1
        if (fixes > 1) {
          await requestStop(h.root, "0001-add-math-module", "dashboard")
          throw new Error("fixer unavailable")
        }
        await writeFile(join(checkoutOf(prompt), "docs", "first-fix.md"), "fixed\n")
        return "Fix committed; the host must review again."
      },
    },
    { configText: MODELS_ALL },
  )
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  const report = await h.run()
  expect(report).toStartWith("stopped safely:")
  const reason =
    "stop requested from the dashboard; concurrent failure: session failed after 1 transient retries: fixer unavailable"
  expect(report).toContain(`reason: ${reason};`)
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("stopped")
  expect(checkpoint?.stopReason).toBe(reason)
})

test("a real integration review failure coinciding with a dashboard stop is named in the stop cause", async () => {
  const h = await harness(
    "integration-review-throw-during-stop",
    "true",
    {
      develop: DEVELOP,
      review: ACCEPT,
      integration: async () => {
        await requestStop(h.root, "0001-add-math-module", "dashboard")
        throw new Error("reviewer store unavailable")
      },
    },
    { configText: MODELS_ALL },
  )
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  const report = await h.run()
  expect(report).toStartWith("stopped safely after integration review (1 round(s) attempted)")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("stopped")
  expect(checkpoint?.stopReason).toStartWith(
    "stop requested from the dashboard; concurrent failure: ",
  )
  expect(checkpoint?.stopReason).toContain("reviewer store unavailable")
  expect(report).toContain(`reason: ${checkpoint?.stopReason};`)
})

/**
 * Request a dashboard stop when the landed first task's coordinator is
 * interrupted at the end of its drive, then fail that interruption, so the
 * coordinator lifecycle rejects its pool worker after the landing and the pool
 * raises that rejection in an AggregateError.
 */
function failLandedCoordinatorInterrupt(h: Harness, failure: () => Error): () => boolean {
  const interrupt = h.api.interrupt.bind(h.api)
  let failed = false
  h.api.interrupt = async (input: { [SESSION_ID_FIELD]: string }): Promise<unknown> => {
    const coordinator = h.api.created.findIndex((entry) =>
      String(entry.title).startsWith("Task orchestrator: 0101-add-math-functions"),
    )
    const landed =
      (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]?.stage ===
      "done"
    if (!failed && landed && input.sessionID === `child-${coordinator + 1}`) {
      failed = true
      await requestStop(h.root, "0001-add-math-module", "dashboard")
      throw failure()
    }
    return interrupt(input)
  }
  return () => failed
}

test("a landed task's coordinator interrupted by a dashboard stop reports only the stop cause", async () => {
  const h = await harness("landed-coordinator-stop", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const failed = failLandedCoordinatorInterrupt(
    h,
    () => new DOMException("coordinator interruption aborted by the stop", "AbortError"),
  )
  const report = await h.run()
  expect(failed()).toBe(true)
  expect(report).toStartWith("stopped safely: 1/2 task(s) landed")
  // Worker-pool rejections that are all stop fallout never read as a concurrent failure.
  expect(report).not.toContain("concurrent failure")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("stopped")
  expect(checkpoint?.stopReason).toBe("stop requested from the dashboard")
})

test("a real coordinator failure beside a dashboard stop is still named as a concurrent failure", async () => {
  const h = await harness("landed-coordinator-failure", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const failed = failLandedCoordinatorInterrupt(
    h,
    () => new Error("host session store unavailable"),
  )
  const report = await h.run()
  expect(failed()).toBe(true)
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("stopped")
  expect(checkpoint?.stopReason).toStartWith(
    "stop requested from the dashboard; concurrent failure: factory workers failed: cannot confirm interruption of a role session",
  )
  expect(checkpoint?.stopReason).toEndWith("host session store unavailable")
  expect(report).toContain(`reason: ${checkpoint?.stopReason};`)
})

test("a squash landing never commits force-staged local settings the plan did not change", async () => {
  const h = await harness("settings-squash", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      let choice14: "ACCEPT" | "REJECT"
      if (ordinal === 1) {
        choice14 = "REJECT"
      } else {
        choice14 = "ACCEPT"
      }
      return verdictReply(choice14)
    },
    integrationFix: () => "No edits.",
  })
  h.config.integrationReviewIterations = 1
  expect(await h.run()).toStartWith("failed: integration review")
  const settings =
    'base_branch = "main"\nconcurrency = 2\n[[gates]]\nname = "unit"\nscope = "task"\ncommand = "git diff --check"\n'
  await writeFile(join(h.root, ".makina", "factory.toml"), settings)
  await gitOk(h.root, ["add", "-f", "--", ".makina/factory.toml"])
  expect(await h.run()).toStartWith("completed:")
  const landed = await gitOk(h.root, ["show", "--name-only", "--format=%s", "HEAD"])
  expect(landed).toStartWith("chore: land plan 0001-add-math-module")
  expect(landed).toContain("src/mathmod.ts")
  expect(landed).not.toContain(".makina/factory.toml")
  expect(await gitOk(h.root, ["ls-files", "--", ".makina/factory.toml"])).toBe("")
  expect(await Bun.file(join(h.root, ".makina/factory.toml")).text()).toBe(settings)
})

/** `git rev-list --parents` fields for a merge commit: the commit and its two parents. */
const MERGE_COMMIT_PARENTS_LINE_FIELDS = 3

test("a merge landing records the plan branch history and accepted follow-ups in a merge commit", async () => {
  const h = await harness("merge-landing", "bun run checks/verify-mathmod.ts", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [
        { title: "typo in a comment", severity: "minor", file: "src/mathmod.ts:1" },
      ]),
  })
  h.config.landStrategy = "merge"
  const base = await gitOk(h.root, ["rev-parse", "HEAD"])
  const report = await h.run()
  expect(report).toStartWith("completed: plan 0001-add-math-module — 2/2 task(s) landed")
  expect(report).toContain("(merge)")
  const parents = (await gitOk(h.root, ["rev-list", "--parents", "-n", "1", "HEAD"]))
    .trim()
    .split(" ")
  // A true merge commit whose plan-branch parent is not already on the base line.
  expect(parents).toHaveLength(MERGE_COMMIT_PARENTS_LINE_FIELDS)
  const [, baseParent, planParent] = parents as [string, string, string]
  const isAncestor = async (ancestor: string, descendant: string): Promise<boolean> =>
    (await sh(h.root, `git merge-base --is-ancestor ${ancestor} ${descendant}`)).code === 0
  expect(await isAncestor(base.trim(), baseParent)).toBe(true)
  expect(await isAncestor(planParent, baseParent)).toBe(false)
  const message = await gitOk(h.root, ["log", "-1", "--format=%B"])
  expect(message).toStartWith("chore: merge plan 0001-add-math-module")
  expect(message).toContain(
    "Follow-ups (minor integration findings accepted at review):\n- [minor] typo in a comment (src/mathmod.ts:1)",
  )
  // The plan branch's individual task landings remain reachable through the merge.
  const history = await gitOk(h.root, ["log", "--format=%s", `${base.trim()}..HEAD`])
  expect(history.split("\n").filter(Boolean).length).toBeGreaterThan(1)
  expect((await sh(h.root, "bun run checks/verify-mathmod.ts")).code).toBe(0)
  expect((await sh(h.root, "bun run checks/verify-mathops.ts")).code).toBe(0)
  expect((await sh(h.root, "git status --porcelain")).output.trim()).toBe("")
  expect((await sh(h.root, "git branch --list 'plan/*' 'makina/*'")).output.trim()).toBe("")
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("landed")
  const board = await Bun.file(join(h.root, "docs/plans/STATUS.md")).text()
  expect(board).toContain("| 2/2 |")
})

/** The base checkout's last commit subject, which names a landing only when the plan landed. */
const lastBaseSubject = (root: string): Promise<string> =>
  gitOk(root, ["log", "-1", "--format=%s", "main"])

test("an integration fixer that switches the plan checkout to another branch fails closed and nothing lands", async () => {
  const h = await harness("fixer-switched-branch", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [
          { title: "missing note", severity: "major", file: "README.md" },
        ])
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      const checkout = checkoutOf(prompt)
      await sh(checkout, "git switch -q -c scratch")
      await writeFile(join(checkout, "docs", "scratch-note.md"), "Fixed on a scratch branch.\n")
      return "Fixed on my own branch."
    },
  })
  const failure = await h.run().then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(failure).toBeInstanceOf(Error)
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  expect((failure as Error).message).toContain(
    `refused: integration checkout ${integration} is on branch scratch, not its owned branch plan/${PLAN_SLUG}; refusing to commit integration fixes`,
  )
  const checkpoint = await loadCheckpoint(h.root, PLAN_SLUG)
  expect(checkpoint?.phase).toBe("failed")
  // Nothing was committed on either branch, nothing was reviewed again, and nothing landed.
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "chore: address integration round",
  )
  expect(h.api.prompts.filter((text) => text.startsWith("Integration review round"))).toHaveLength(
    1,
  )
  expect(await lastBaseSubject(h.root)).not.toStartWith("chore: land plan")
})

test("an integration fixer that rewinds the plan branch fails closed instead of dropping task landings", async () => {
  const h = await harness("fixer-rewound-branch", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return verdictReply("REJECT", [
          { title: "missing note", severity: "major", file: "README.md" },
        ])
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: async ({ prompt }) => {
      const checkout = checkoutOf(prompt)
      await sh(checkout, "git reset -q --hard HEAD~1")
      await writeFile(join(checkout, "docs", "rewound-note.md"), "Fixed after a rewind.\n")
      return "Fixed after rewinding."
    },
  })
  const failure = await h.run().then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toContain(`rewrote plan/${PLAN_SLUG}: HEAD `)
  expect((failure as Error).message).toContain("refusing to commit integration fixes")
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "chore: address integration round",
  )
  expect(await lastBaseSubject(h.root)).not.toStartWith("chore: land plan")
})

test("a plan branch that moves after integration acceptance is refused before completion records or landing", async () => {
  const h = await harness("moved-after-acceptance", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  const record = h.logs.push.bind(h.logs)
  let accepted = ""
  h.logs.push = (...lines: string[]): number => {
    if (lines.some((line) => line.includes("integration review accepted; landing the plan"))) {
      accepted = execFileSync("git", ["rev-parse", "HEAD"], { cwd: integration }).toString().trim()
      execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "chore: unreviewed commit"], {
        cwd: integration,
      })
    }
    return record(...lines)
  }
  const failure = await h.run().then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toContain(
    `not the accepted ${shortOid(accepted)}; refusing to record completion; the plan branch is preserved and nothing was landed`,
  )
  expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("failed")
  expect(await gitOk(integration, ["log", "--format=%s"])).not.toContain("chore: record completion")
  expect(await lastBaseSubject(h.root)).not.toStartWith("chore: land plan")
})

test("a failed activity update after the landed checkpoint never rewrites the landed run", async () => {
  const h = await harness("landed-activity-failure", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const progress = await import("../src/progress.ts")
  const original = progress.writeFactoryActivity
  const write = spyOn(progress, "writeFactoryActivity").mockImplementation(
    (root, slug, activity) => {
      if (activity.stage === "landing" && activity.completed === 1) {
        return Promise.reject(new Error("activity disk full"))
      }
      return original(root, slug, activity)
    },
  )
  try {
    expect(await h.run()).toStartWith(`completed: plan ${PLAN_SLUG}`)
  } finally {
    write.mockRestore()
  }
  expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("landed")
  expect(h.logs.some((line) => line.includes("landed activity update failed"))).toBe(true)
  expect(await lastBaseSubject(h.root)).toStartWith("chore: land plan")
})

test("failed pre-landing activity updates are logged and never fail an accepted run", async () => {
  const h = await harness("pre-landing-activity-failure", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const progress = await import("../src/progress.ts")
  const original = progress.writeFactoryActivity
  const rejected: string[] = []
  const write = spyOn(progress, "writeFactoryActivity").mockImplementation(
    (root, slug, activity) => {
      // Detached reporter snapshots share these stages; they swallow their own
      // failures silently, so only the awaited host snapshots are counted below.
      if (
        activity.completed === 0 &&
        (activity.stage === "gates" || activity.stage === "landing")
      ) {
        rejected.push(activity.stage)
        return Promise.reject(new Error("activity disk full"))
      }
      return original(root, slug, activity)
    },
  )
  try {
    expect(await h.run()).toStartWith(`completed: plan ${PLAN_SLUG}`)
  } finally {
    write.mockRestore()
  }
  expect(rejected).toEqual(expect.arrayContaining(["gates", "landing"]))
  expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("landed")
  const logged = h.logs.filter((line) =>
    line.includes(`Factory ${PLAN_SLUG}: activity update failed: activity disk full`),
  )
  expect(logged.length).toBeGreaterThanOrEqual(2)
  expect(await lastBaseSubject(h.root)).toStartWith("chore: land plan")
})

test("an amendment architect that loses every replacement session refunds the escalation for the restarted round", async () => {
  let amendments = 0
  const h = await harness("amendment-refunded", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    // The restarted round re-reviews the unchanged head through the final delta closure.
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return PROTECTED_CRITERION_REJECT()
      }
      return verdictReply("ACCEPT")
    },
    finalIntegration: PROTECTED_CRITERION_REJECT,
    amendment: async ({ prompt }) => {
      amendments += 1
      if (amendments <= AMENDMENT_SESSIONS_BEFORE_ROUND_RESTART) {
        throw new Error("Session.NotFoundError: amendment architect deleted")
      }
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmended criterion.\n`)
      await recordAmendmentAuthorization(prompt)
      return "Applied the recorded amendment."
    },
  })
  await seedOwnerAuthorization(h.root)
  expect(await h.run()).toStartWith("completed:")
  expect(amendments).toBe(AMENDMENT_SESSIONS_BEFORE_ROUND_RESTART + 1)
  expect(h.logs.some((line) => line.includes("the escalation is refunded"))).toBe(true)
  // The refunded escalation is spent exactly once, by the amendment that was actually judged.
  expect((await loadCheckpoint(h.root, PLAN_SLUG))?.integration).toMatchObject({
    amendmentAttempts: 1,
  })
  expect(
    await readFile(join(h.root, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"), "utf8"),
  ).toContain("Amended criterion.")
})

test("a task worker that switches its checkout to another branch fails closed before gates, review or landing", async () => {
  const h = await harness("task-switched-branch", "true", {
    develop: async ({ prompt }) => {
      if (prompt.includes("# Task 0101-add-math-functions")) {
        await sh(checkoutOf(prompt), "git switch -q -c other")
      }
      return devWork(prompt)
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  const report = await h.run()
  expect(report).toStartWith("failed:")
  expect(report).toContain(
    `is on branch other, not its owned branch makina/${PLAN_SLUG}/add-math-functions; refusing to run task gates`,
  )
  expect(
    h.api.created.some(
      (entry) =>
        String(entry.title).includes("0101-add-math-functions") &&
        String(entry.title).startsWith("Reviewer:"),
    ),
  ).toBe(false)
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "chore: land task add-math-functions",
  )
  expect(await lastBaseSubject(h.root)).not.toStartWith("chore: land plan")
})

test(
  "a developer edit outside the task's exact touches fails the gate, and the retry removes it",
  async () => {
    const h = await harness("scope-gate", "true", {
      develop: async ({ task, ordinal, prompt }) => {
        if (task !== "0101-add-math-functions") {
          return devWork(prompt)
        }
        if (ordinal === 1) {
          await writeFile(join(checkoutOf(prompt), "notes.md"), "stray\n")
          return devWork(prompt)
        }
        await rm(join(checkoutOf(prompt), "notes.md"), { force: true })
        return devWork(prompt)
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    expect(
      h.api.prompts.some((prompt) =>
        prompt.includes("Changes outside this task's touches are refused: notes.md"),
      ),
    ).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
