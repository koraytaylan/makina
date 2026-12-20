/**
 * Phase 6 parity suite, shared outcomes: the plan lifecycle scenarios of `test/factory.e2e.test.ts`
 * and `packages/opencode/test/author.e2e.test.ts` that both host adapters must produce identically. Every scenario runs
 * once per host through the same core entry point, with that host's session API. No model calls and no
 * live server; each test is bounded by its timeout. Behavior that differs by host is asserted in
 * `test/parityDifferences.e2e.test.ts`, never skipped here.
 */
import { describe, expect, test } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { confirmedArguments } from "@makina/claude/commandConfirm.ts"
import type { ModHookContext } from "@makina/claude/modTypes.js"
import { API_FAILURE_TEXT } from "@makina/claude/test/fixtures/claudeStubRecords.ts"
import {
  DRAFT_NAME,
  FACTORY_INVOCATION,
  FAILING_PREFLIGHT,
  MAIN_CHAT,
  OBJECTIVE,
  OPENCODE,
  PARITY_TEST_TIMEOUT_MS,
  PLAN_RECORD,
  PLAN_SLUG,
  PLANNING_INVOCATION,
  PROVIDER_FAILURE_CASES,
  refusalOf,
  SECOND_HOST,
  stageDraft,
  TAKEN_NAME,
} from "@makina/claude/test/parityFixtures.ts"
import {
  APPROVAL_STOP_REASON,
  liveApprovals,
  requestApprovalStop,
} from "@makina/core/approvalControl.ts"
import { LEGACY_APPROVAL_PREFIX } from "@makina/core/approvalWording.ts"
import { approvePlan, startPlanAuthor } from "@makina/core/author.ts"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { APPROVE_COMMAND_NAME } from "@makina/core/commandText.ts"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { draftsDir, listDrafts } from "@makina/core/drafts.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { runFactory } from "@makina/core/factory.ts"
import { isRecoverableRoleSession } from "@makina/core/factoryRoleSessions.ts"
import { gateSlot, holdGateSlotLimit } from "@makina/core/gateSlots.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { readWatchRecord, startWatchControl } from "@makina/core/modeControl.ts"
import { noop } from "@makina/core/noop.ts"
import { loadPlan } from "@makina/core/plan.ts"
import { existingPlans } from "@makina/core/planNumbers.ts"
import { planningCoordinator } from "@makina/core/planningPrompts.ts"
import { approvalCommandDefinition } from "@makina/core/pluginApprovalCommand.ts"
import { implementingLine } from "@makina/core/pluginImplementStart.ts"
import { PluginLifetime } from "@makina/core/pluginLifetime.ts"
import { selectedSessionModel } from "@makina/core/roleModels.ts"
import { freshBudget, repairUntilResumed } from "@makina/core/selfRepair.ts"
import { PROVIDER_TRANSPORT_ERROR_TYPE } from "@makina/core/sessionFailure.ts"
import { SessionQuotaError } from "@makina/core/sessionQuotaError.ts"
import { HOST_REQUEST_TIMEOUT_MESSAGE, HOST_REQUEST_TIMEOUT_MS } from "@makina/core/sessions.ts"
import { SessionTransportError } from "@makina/core/sessionTransportError.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { sh } from "@makina/core/test/execution.ts"
import { REPOSITORY, TOKEN, TOKEN_VARIABLE } from "@makina/core/test/factoryDeliveryFixture.ts"
import { withFakeGithub } from "@makina/core/test/fakeGithub.ts"
import { MATH_ARCHITECTURE } from "@makina/core/test/planFixture.ts"
import { supervisionOf } from "@makina/core/test/pluginSelfRepairFixture.ts"
import { pollUntil, STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import { writeSettings } from "@makina/core/test/watchToolFixture.ts"
import { TransientError } from "@makina/core/transientError.ts"
import { waitForTurn } from "@makina/core/turnObserveWait.ts"
import { bindVerification, clearVerification } from "@makina/core/verification.ts"
import { verificationActivity } from "@makina/core/verificationRegistry.ts"
import { verifyToolDefinition } from "@makina/core/verifyTool.ts"
import { registerFactoryE2eHooks } from "@makina/opencode/test/factoryE2eFixtures.ts"
import { runApprove } from "@makina/opencode/tuiApprove.ts"
import { commandScenarios, confirmedItem, retryScenarios } from "./parityCommands.ts"
import { parityLifecycle } from "./parityHosts.ts"
import { journalScenarios } from "./parityJournal.ts"
import { nowPaceScenarios } from "./parityNowPace.ts"
import { stageScenarios } from "./parityStages.ts"

const { hostFor, approvalRoot } = parityLifecycle()
registerFactoryE2eHooks()

/** The plan the factory scenarios run, loaded from the host's repository. */
async function loadedPlan(root: string) {
  const plan = await loadPlan(join(root, PLAN_RECORD))
  plan.relPath = PLAN_RECORD
  return plan
}

/** Approval publishes a valid draft and refuses an invalid one; it takes no session. */
function publishScenarios(): void {
  test(
    "approval publishes a staged draft under docs/plans and commits only it",
    async () => {
      const root = await approvalRoot()
      await stageDraft(root, DRAFT_NAME)
      const report = await approvePlan({ root, arg: "0004", log: noop })
      expect(report).toContain(
        "approved: plan 0004-add-math-functions published at docs/plans/0004-add-math-functions",
      )
      expect(report).toContain("implementation was not started")
      expect(await listDrafts(root)).toEqual([])
      expect((await sh(root, "git status --porcelain")).output.trim()).toBe("")
      const files = await sh(root, "git show --stat --format='' HEAD")
      expect(files.output).toContain("docs/plans/0004-add-math-functions/PLAN.md")
      expect(files.output).not.toContain("checks/math.ts")
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "approval refuses an invalid draft fail-closed and keeps it staged",
    async () => {
      const root = await approvalRoot()
      await stageDraft(root, DRAFT_NAME)
      await rm(join(draftsDir(root), DRAFT_NAME, "STATUS.md"))
      const before = await revParse(root, "HEAD")
      const message = await refusalOf(approvePlan({ root, arg: "0004", log: noop }))
      expect(message).toStartWith(
        "refused: draft 0004-add-math-functions does not satisfy the authoring contract",
      )
      expect(message).toContain("missing STATUS.md")
      expect(await revParse(root, "HEAD")).toBe(before)
      expect(await listDrafts(root)).toEqual([DRAFT_NAME])
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** Approval selects a number: a taken number is renumbered, and an empty staging area is refused. */
function selectScenarios(): void {
  test(
    "approval renumbers a draft whose number was taken since drafting",
    async () => {
      const root = await approvalRoot()
      await mkdir(join(root, "docs", "plans", TAKEN_NAME), { recursive: true })
      await writeFile(join(root, "docs", "plans", TAKEN_NAME, "PLAN.md"), "# taken\n")
      await commitAll(root, "chore: land 0004-taken")
      await stageDraft(root, DRAFT_NAME)
      const report = await approvePlan({ root, arg: "0004", log: noop })
      expect(report).toContain(
        "approved: plan 0005-add-math-functions published at docs/plans/0005-add-math-functions",
      )
      expect(report).toContain("renumbered from draft 0004-add-math-functions")
      const status = await readFile(
        join(root, "docs", "plans", "0005-add-math-functions", "STATUS.md"),
        "utf8",
      )
      expect(status).toContain("0005-add-math-functions")
      expect(status).not.toContain("0004-add-math-functions")
      expect(await existingPlans(root)).toEqual([TAKEN_NAME, "0005-add-math-functions"])
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "approval with nothing staged refuses and changes nothing",
    async () => {
      const root = await approvalRoot()
      const before = await revParse(root, "HEAD")
      const message = await refusalOf(approvePlan({ root, arg: "", log: noop }))
      expect(message).toStartWith("nothing to approve")
      expect(await revParse(root, "HEAD")).toBe(before)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** Observe the approval handoff without spending a role if admission reaches model lookup. */
async function approvalHandoff(hostName: string, onOutcome: (root: string) => Promise<void>) {
  const { root, api, calls } = await hostFor(hostName, true)
  await stageDraft(root, DRAFT_NAME)
  const notices: string[] = []
  const logs: string[] = []
  const lifetime = new PluginLifetime()
  const command = approvalCommandDefinition({
    ...supervisionOf(lifetime, () => Promise.reject(new Error("unexpected repair"))),
    modelExists: () => Promise.resolve(false),
    api: {
      ...api,
      synthetic: async (input) => {
        const text = String(input.description)
        notices.push(text)
        if (text.startsWith(`approved: plan ${DRAFT_NAME}`)) {
          await onOutcome(root)
        }
        await api.synthetic?.(input)
      },
    },
    log: (line) => logs.push(line),
    onTaskStage: undefined,
    toolCalling: "code-mode",
  })
  try {
    await command.execute({
      [SESSION_ID_FIELD]: MAIN_CHAT,
      prompt: { text: `/${APPROVE_COMMAND_NAME} ${LEGACY_APPROVAL_PREFIX}0004 --start` },
      delivery: "steer",
    })
    await within(lifetime.settled(), "approval handoff", STEP_WAIT_MS)
  } finally {
    lifetime.end()
  }
  return { root, calls, notices, logs }
}

function approvalHandoffScenarios(hostName: string): void {
  test(
    "a rejected approval outcome is logged and the authorized --start still attempts admission once",
    async () => {
      const { notices, logs } = await approvalHandoff(hostName, () =>
        Promise.reject(new Error("conversation unavailable")),
      )
      expect(logs).toContain("plan approval report delivery failed: conversation unavailable")
      expect(notices.filter((text) => text === implementingLine(DRAFT_NAME))).toHaveLength(1)
      expect(notices.at(-1)).toContain("is unavailable")
      expect(notices.join("\n")).not.toContain("implementation was not started")
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "a stop while the approval outcome is being delivered keeps the commit and cancels --start",
    async () => {
      const { notices, calls, root } = await approvalHandoff(hostName, async (checkout) => {
        const [approval] = await liveApprovals(checkout)
        if (approval) {
          await requestApprovalStop(checkout, approval.token)
        }
      })
      expect(await existingPlans(root)).toContain(DRAFT_NAME)
      expect(await liveApprovals(root)).toEqual([])
      expect(await loadCheckpoint(root, DRAFT_NAME)).toBeUndefined()
      expect(calls.creates).toBe(0)
      expect(notices).not.toContain(implementingLine(DRAFT_NAME))
      expect(notices.at(-1)).toContain(APPROVAL_STOP_REASON)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** The main-chat planning handoff and its admission failure, through the host's own session API. */
function handoffScenarios(hostName: string): void {
  test(
    "the planning handoff reaches the main chat without a child session, branch or commit",
    async () => {
      const host = await hostFor(hostName, true)
      const head = await revParse(host.root, "HEAD")
      await startPlanAuthor({
        api: host.api,
        root: host.root,
        ...PLANNING_INVOCATION,
      })
      expect(host.calls.creates).toBe(0)
      expect(host.calls.notices).toBe(0)
      const delivered = host.mainChat().map((record) => record.text)
      expect(delivered.join("\n")).toContain(planningCoordinator(OBJECTIVE, "code-mode"))
      expect(delivered.join("\n")).not.toContain("git commit")
      expect(await revParse(host.root, "HEAD")).toBe(head)
      expect(await gitOk(host.root, ["branch", "--list", "plan/*", "task/*"])).toBe("")
      expect(await existingPlans(host.root)).toEqual([PLAN_SLUG])
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "a refused main-chat admission surfaces its failure with no notice and no commit",
    async () => {
      const host = await hostFor(hostName, true, new Error("admission failed"))
      const head = await revParse(host.root, "HEAD")
      const message = await refusalOf(
        startPlanAuthor({
          api: host.api,
          root: host.root,
          ...PLANNING_INVOCATION,
        }),
      )
      expect(message).toBe("admission failed")
      expect(host.calls.creates).toBe(0)
      expect(host.calls.notices).toBe(0)
      expect(await revParse(host.root, "HEAD")).toBe(head)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

function itemScenario(hostName: string): void {
  test(
    "a confirmed Now item cannot switch trackers or become a numbered plan before admission",
    async () => {
      const host = await hostFor(hostName, true)
      const { root } = host
      const options = { repository: REPOSITORY, token: TOKEN }
      await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () =>
        withFakeGithub(options, (first) =>
          withFakeGithub(options, async (second) => {
            const item = await confirmedItem(host, first, second)
            expect(item.other).toBe(item.key)
            expect(item.question).toContain(REPOSITORY)
            expect(item.question).toContain(first.url)
            const watch = await startWatchControl(root, new AbortController().signal)
            try {
              expect(await item.run()).toContain("a watch already runs")
            } finally {
              await watch.dispose()
            }
            expect(await item.run()).toContain("tracker changed")
            expect(await item.run(item.malformed)).toContain("tracker cannot be verified")
            expect(second.requests).toEqual([])
            await writeSettings(root, 'base_branch = "main"')
            expect(await item.run()).toContain("no tracker")
            await writeSettings(root, "invalid = [")
            expect(await item.run()).toContain("settings cannot be read")
            expect(await readWatchRecord(root)).toBeUndefined()
            expect(await loadCheckpoint(root, PLAN_SLUG)).toBeUndefined()
            expect(host.calls.creates).toBe(0)
          }),
        ),
      )
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** The factory's pre-dispatch refusals: nothing is created, branched, checkpointed or mutated. */
function refusalScenarios(hostName: string): void {
  test.each([
    { strict: false, reason: "no approved lightweight proof" },
    { strict: true, reason: "unattended implementation requires a combined-tree gate" },
  ])(
    "missing proof refuses before any session, branch or checkpoint %j",
    async ({ strict, reason }) => {
      const { root, api, calls } = await hostFor(hostName, strict)
      const plan = await loadedPlan(root)
      plan.checks = []
      const config = parseFactoryConfig('base_branch="main"')
      config.requireUnattendedIntegrationGate = strict
      const head = await revParse(root, "HEAD")
      const deps = { api, root, plan, config, ...FACTORY_INVOCATION, log: noop }
      const result = await runFactory({ ...deps, unattended: strict })
      expect(result).toContain(reason)
      expect(calls.creates).toBe(0)
      expect(await revParse(root, "HEAD")).toBe(head)
      expect(await loadCheckpoint(root, PLAN_SLUG)).toBeUndefined()
      expect(await gitOk(root, ["branch", "--list", "plan/*", "task/*"])).toBe("")
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "failed baseline feasibility refuses before dispatch or repository mutation",
    async () => {
      const host = await hostFor(hostName, true)
      const head = await revParse(host.root, "HEAD")
      const plan = await loadedPlan(host.root)
      plan.preflightChecks = FAILING_PREFLIGHT
      // The fixture's feasibility row, re-keyed to this plan's task and to the failing preflight check.
      plan.architecture = MATH_ARCHITECTURE.replace(
        "| addition |",
        "| add-math-functions |",
      ).replace("| baseline |", "| budget |")
      const result = await runFactory({
        api: host.api,
        root: host.root,
        plan,
        config: parseFactoryConfig('base_branch="main"\n'),
        ...FACTORY_INVOCATION,
        log: noop,
      })
      expect(result).toContain("refused: Plan feasibility failed")
      expect(host.calls.creates).toBe(0)
      expect(await revParse(host.root, "HEAD")).toBe(head)
      expect(await loadCheckpoint(host.root, PLAN_SLUG)).toBeUndefined()
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

function verificationWaitScenario(hostName: string): void {
  test("a role waiting for a gate slot outlives repeated stall windows", async () => {
    const { root, api } = await hostFor(hostName, true)
    const { id } = await api.create({
      title: "Developer",
      parentId: MAIN_CHAT,
      directory: root,
      model: await selectedSessionModel(api, MAIN_CHAT),
      rules: [],
    })
    using _limit = holdGateSlotLimit(1)
    const release = await gateSlot()
    const { signal } = new AbortController()
    bindVerification(id, root, [{ name: "proof", command: "true" }])
    const proof = verifyToolDefinition().execute(
      { name: "proof" },
      { [SESSION_ID_FIELD]: id, signal },
    )
    try {
      expect(
        await pollUntil(() => verificationActivity(id).phase === "queued", {
          attempts: 500,
          intervalMs: 10,
        }),
      ).toBe(true)
      const slices = 4
      let waits = 0
      const wait = async () => {
        waits += 1
        if (waits < slices) {
          throw new TransientError(HOST_REQUEST_TIMEOUT_MESSAGE)
        }
        release()
        return (await proof).content
      }
      const turn = waitForTurn({ ...api, wait }, id, HOST_REQUEST_TIMEOUT_MS, {
        stallTimeoutMs: 0,
      })
      expect(await within(turn, "the queued proof")).toContain('"passed":true')
      expect(waits).toBe(slices)
      expect(verificationActivity(id).phase).toBeUndefined()
    } finally {
      release()
      clearVerification(id)
      await within(proof, "verification cleanup")
    }
  })
}

function providerScenarios(hostName: string): void {
  test(
    "a turn that lost its provider connection fails as a transport failure a fresh session recovers",
    async () => {
      const host = await hostFor(hostName, false)
      const failure = await host.providerFailure()
      expect(failure).toBeInstanceOf(SessionTransportError)
      expect(failure.message).toBe(`${PROVIDER_TRANSPORT_ERROR_TYPE}: ${API_FAILURE_TEXT}`)
      expect(isRecoverableRoleSession(failure)).toBe(true)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
  test.each(PROVIDER_FAILURE_CASES)(
    "HTTP %i reaches the same session recovery and automatic repair decisions",
    async (status, expected, spent) => {
      const host = await hostFor(hostName, false)
      const failure = await host.providerFailure(status)
      expect(failure.constructor).toBe(expected)
      expect(failure.message).toBe(`session.failed (HTTP ${status}): ${API_FAILURE_TEXT}`)
      expect(isRecoverableRoleSession(failure)).toBe(expected === SessionQuotaError)
      const budget = freshBudget()
      const stop = new AbortController()
      await repairUntilResumed({
        planPath: PLAN_RECORD,
        cause: "a gate failed",
        budget,
        signal: stop.signal,
        repair: () => Promise.reject(failure),
        resume: () => Promise.reject(new Error("unexpected admission")),
        notice: () => Promise.resolve(),
        log: noop,
        delay: (wait) => {
          if (wait > 0) {
            stop.abort()
          }
          return Promise.resolve()
        },
      })
      expect(budget.judged).toBe(spent)
      expect(budget.rejected).toBe(spent > 0)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

describe("host-independent legacy plan approval scenarios", () => {
  publishScenarios()
  selectScenarios()
})

for (const hostName of [OPENCODE, SECOND_HOST]) {
  describe(`shared lifecycle outcomes on the ${hostName} host`, () => {
    approvalHandoffScenarios(hostName)
    handoffScenarios(hostName)
    itemScenario(hostName)
    refusalScenarios(hostName)
    verificationWaitScenario(hostName)
    providerScenarios(hostName)
    journalScenarios(hostName, hostFor)
    stageScenarios(hostName)
    retryScenarios(hostName, hostFor)
    commandScenarios(hostName, hostFor)
  })
}

nowPaceScenarios()

test("both hosts confirm automatic implementation for a bare approval with --start", async () => {
  const dialogs: string[][] = []
  const claude = {
    ui: {
      ask: (title: string, { options }: { options: string[] }) => {
        dialogs.push([title, ...options])
        return Promise.resolve("Cancel")
      },
    },
  } as unknown as ModHookContext
  expect(await confirmedArguments(claude, APPROVE_COMMAND_NAME, "--start", true)).toBeUndefined()
  const openCode = {
    ui: {
      router: { current: () => ({ type: "session", [SESSION_ID_FIELD]: "session" }) },
      dialog: {
        confirm: ({
          title,
          label,
        }: {
          title: string
          label: { confirm: string; cancel: string }
        }) => {
          dialogs.push([title, label.confirm, label.cancel])
          return Promise.resolve(false)
        },
      },
      toast: { show: noop },
    },
  } as unknown as Parameters<typeof runApprove>[0]
  await runApprove(openCode, "--start")
  expect(dialogs).toHaveLength(2)
  expect(dialogs[0]).toEqual(dialogs[1])
  expect(dialogs[0]?.[0]).toContain("exactly one plan")
  expect(dialogs[0]?.[1]).toBe("Approve and start ✓")
})
