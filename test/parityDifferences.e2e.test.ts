/**
 * Phase 6 parity suite, documented differences: behavior the two hosts intentionally do not share.
 * Each difference is asserted on both sides, so a change to either host fails here rather than
 * silently drifting. Shared outcomes live in `test/parity.e2e.test.ts`.
 */

import { describe, expect, setSystemTime, test } from "bun:test"
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, relative } from "node:path"
import {
  cachedCheckoutRoot,
  invalidateCheckoutRootCache,
} from "@makina/claude/checkoutRootCache.ts"
import { runHostCommand } from "@makina/claude/commands.ts"
import { dashboardSummaryPages } from "@makina/claude/dashboardSummary.ts"
import { bindDirectWorkflows } from "@makina/claude/directBinding.ts"
import { selectTabPress } from "@makina/claude/modPane.ts"
import {
  openPlanDetail,
  paneLogState,
  paneTabKey,
  selectPaneTab,
} from "@makina/claude/modPaneLog.ts"
import { PANE_NOW_TAB } from "@makina/claude/paneDetailView.tsx"
import { encodePanePlanDocPage, panePlanDocRequest } from "@makina/claude/panePlanDocModel.ts"
import { planRow } from "@makina/claude/panePlans.ts"
import { queueOf } from "@makina/claude/paneQueue.ts"
import { nowBandEnvelope } from "@makina/claude/progressBand.ts"
import { BASH_TIMEOUT, ROLE_BASH_TIMEOUT_MS, RUN_IN_BACKGROUND } from "@makina/claude/roleHook.ts"
import { RETIRED_ROLE_MESSAGE } from "@makina/claude/settingsCommands.ts"
import { SETTINGS_ROLES } from "@makina/claude/settingsPane.ts"
import { workRows } from "@makina/claude/summaryWork.ts"
import {
  engineRequests,
  forgetPaneHolder,
  paneContext,
  paneModelOf,
  planFixture,
} from "@makina/claude/test/claudeDashboardPaneFixtures.ts"
import { POLL_ATTEMPTS, POLL_INTERVAL_MS } from "@makina/claude/test/claudeMcpHarness.ts"
import {
  ask,
  CONFINEMENT,
  FILE_PATH,
  fixture,
  NEW_STRING,
  OLD_STRING,
  removeRoleHookFixtures,
} from "@makina/claude/test/claudeRoleHarness.ts"
import {
  boundSession,
  checkout,
  createRole,
  unbindHarnessRuntime,
} from "@makina/claude/test/claudeSessionApiHarness.ts"
import {
  CORE_COMMAND_NAMES,
  DIRECT_COMMAND_NAMES,
  MAIN_CHAT,
  OPENCODE,
  PARITY_TEST_TIMEOUT_MS,
  PLAN_SLUG,
  PLANNING_INVOCATION,
  refusalOf,
  SECOND_HOST,
} from "@makina/claude/test/parityFixtures.ts"
import { startPlanAuthor } from "@makina/core/author.ts"
import { taskWorktreePath } from "@makina/core/checkpoint.ts"
import { acquireAdmissionLock, acquireLock } from "@makina/core/checkpointLock.ts"
import { stopRequestReason } from "@makina/core/checkpointStop.ts"
import {
  IMPLEMENT_COMMAND_NAME,
  MODEL_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  RETRY_TASK_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
} from "@makina/core/commandText.ts"
import { parseFactoryConfig, readFactoryConfigText } from "@makina/core/config.ts"
import { MODEL_ROLES, RETIRED_MODEL_ROLE } from "@makina/core/configModels.ts"
import { loadDashboardWork } from "@makina/core/dashboardWork.ts"
import { BASH_PROGRAM } from "@makina/core/execution.ts"
import {
  INVOKING_SESSION_ID_KEY,
  PARENT_ID_KEY,
  SESSION_ID_FIELD,
} from "@makina/core/externalKeys.ts"
import { loadFactoryProgress } from "@makina/core/factoryProgress.ts"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { gitOk } from "@makina/core/git.ts"
import { branchExists } from "@makina/core/gitRepository.ts"
import { MAX_SERVICE_PAGES } from "@makina/core/httpClient.ts"
import { ROLE_LABELS } from "@makina/core/modelPicker.ts"
import { noop } from "@makina/core/noop.ts"
import { RUN_ADMISSION_GRACE_MS } from "@makina/core/nowAction.ts"
import { nowView } from "@makina/core/nowView.ts"
import { workListingNote } from "@makina/core/nowViewText.ts"
import { Planning } from "@makina/core/planning.ts"
import { PLAN_SCOPE_DOCUMENT } from "@makina/core/planPaths.ts"
import { startMakina } from "@makina/core/plugin.ts"
import { confinedCommand } from "@makina/core/roleConfinement.ts"
import { notifier, REPORT_FRAME } from "@makina/core/sessionActivity.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { TMP_VARIABLE, withStateHome } from "@makina/core/test/env.ts"
import {
  initTestRepository,
  removeFixtures,
  scratchDirectories,
} from "@makina/core/test/execution.ts"
import { writeCheckpoint, writeProgressFixture } from "@makina/core/test/factoryProgressFixtures.ts"
import { scriptedSource } from "@makina/core/test/intakeFixture.ts"
import { failedPlan, inputs, MINUTE, NOW, SECOND } from "@makina/core/test/nowViewFixture.ts"
import { mathRepository } from "@makina/core/test/planFixture.ts"
import { bySandbox } from "@makina/core/test/sandboxMechanism.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import type { ToolCalling } from "@makina/core/types.ts"
import { startRunStatus } from "@makina/opencode/runStatus.ts"
import { neutralView } from "@makina/opencode/test/neutralSession.ts"
import { PlanningApi } from "@makina/opencode/test/planningApi.ts"
import { signal } from "@makina/opencode/test/planningApiState.ts"
import { makinaHost } from "@makina/opencode/test/pluginHooks.ts"
import {
  holdingAdapter,
  pluginSessionsFixture,
} from "@makina/opencode/test/pluginSessionsFixture.ts"
import { statusHost } from "@makina/opencode/test/runStatusFixture.ts"
import { actionHost } from "@makina/opencode/test/tuiSidebarFixture.ts"
import { createCachedRootResolver } from "@makina/opencode/tuiCommand.ts"
import { fileMarkdown } from "@makina/opencode/tuiDashboardModel.tsx"
import { startDashboardRun } from "@makina/opencode/tuiDashboardRun.tsx"
import { executionLabel } from "@makina/opencode/tuiDashboardTheme.tsx"
import { workHeaderNote, workMarkdown } from "@makina/opencode/tuiDashboardWork.ts"
import { pressNowAction } from "@makina/opencode/tuiNowActions.ts"
import { toldBy } from "./parityCommandFixture.ts"
import { parityLifecycle } from "./parityHosts.ts"
import { journaledSessionDifference } from "./parityJournal.ts"
import { bareImplementNotices } from "./parityStages.ts"

const { hostFor } = parityLifecycle()
const planningRoot = scratchDirectories("parity-planning-")
const stepLimitCheckout = scratchDirectories("parity-step-limit-")

/** Main-chat delivery: OpenCode carries the steer mode; the second host publishes a report with none. */
function deliveryDifference(): void {
  test(
    "main-chat delivery: OpenCode carries steer delivery; the second host publishes a report with none",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      await startPlanAuthor({ api: opencode.api, root: opencode.root, ...PLANNING_INVOCATION })
      expect(opencode.mainChat()[0]?.delivery).toBe("steer")

      const second = await hostFor(SECOND_HOST, true)
      await startPlanAuthor({ api: second.api, root: second.root, ...PLANNING_INVOCATION })
      const [record] = second.mainChat()
      expect(record?.kind).toBe("report")
      expect(record && "delivery" in record).toBe(false)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** Final reports: OpenCode relays the framed report through the model; the second host shows its body as a summary. */
function finalReportDifference(): void {
  test(
    "a final report: OpenCode prompts the framed report; the second host publishes its body as a summary, with no prompt",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      await notifier(opencode.api, MAIN_CHAT).report("Run landed.")
      expect(opencode.mainChat().map((record) => record.text)).toEqual([
        `${REPORT_FRAME}\n\nRun landed.`,
      ])

      const second = await hostFor(SECOND_HOST, true)
      await notifier(second.api, MAIN_CHAT).report("Run landed.")
      expect(second.mainChat()).toEqual([{ text: "Run landed.", kind: "summary" }])
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** Transcript and attachments: each host's own main-session read and prompt surface. */
function surfaceDifferences(): void {
  test(
    "the main session transcript: OpenCode reads it; the second host refuses because Claude Code does not expose it",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      expect(await opencode.readMainTranscript()).toHaveLength(1)

      const second = await hostFor(SECOND_HOST, true)
      expect(await refusalOf(second.readMainTranscript())).toContain(
        "the main session's transcript is not readable by Claude Code",
      )
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "prompt attachments: OpenCode forwards them; the second host refuses them",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      expect(await opencode.attachmentOutcome()).toBe("accepted")

      const second = await hostFor(SECOND_HOST, true)
      expect(await second.attachmentOutcome()).toContain(
        "Claude Code does not forward prompt attachments",
      )
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** The direct commands that start a workflow, so need the main chat to report to; a retry reports in its reply and asks for a session only when it resumes a run. */
const STARTING_COMMAND_NAMES = DIRECT_COMMAND_NAMES.filter(
  (name) => name !== RETRY_TASK_COMMAND_NAME,
)

/** Commands: OpenCode registers the core commands; the second host runs plan, implement and repair itself. */
function commandDifferences(): void {
  test(
    "a repair names its resolved targets in OpenCode's handoff and Claude Code's start line",
    async () => {
      const request = "1 -- inspect plan 99 for context"
      const opencode = await hostFor(OPENCODE, true)
      expect(await toldBy(opencode, REPAIR_COMMAND_NAME, request)).toContain(PLAN_SLUG)
      expect(opencode.mainChat()[0]?.text).toContain(`Repair targets: ${PLAN_SLUG}.`)
      const second = await hostFor(SECOND_HOST, true)
      expect(await toldBy(second, REPAIR_COMMAND_NAME, request)).toBe(
        `Repairing ${PLAN_SLUG}; its verified outcome arrives as a summary.`,
      )
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "the core commands: OpenCode registers plan, approve, implement, repair, retry-task and watch",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      const { host, commands } = makinaHost(opencode.api, opencode.root)
      const unload = await withStateHome("parity-commands-", () => startMakina(host, { log: noop }))
      try {
        expect(CORE_COMMAND_NAMES.filter((name) => commands.has(name))).toEqual(CORE_COMMAND_NAMES)
      } finally {
        await unload()
      }
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "plan, implement, repair and watch: the second host runs each itself, and without the main chat's session id refuses it",
    async () => {
      const second = await hostFor(SECOND_HOST, true)
      const results = await Promise.all(
        STARTING_COMMAND_NAMES.map((name) =>
          runHostCommand({ projectDir: second.root }, name, "1"),
        ),
      )
      for (const [index, result] of results.entries()) {
        expect(result).toEqual({
          ok: false,
          reason: "command-failed",
          message: `/${STARTING_COMMAND_NAMES[index]} needs the main chat's session id, which Claude Code did not report; nothing was started`,
        })
      }
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** The retired orchestrator role: neither host offers it, and the second host's model command says so. */
function retiredRoleDifference(): void {
  test(
    "the retired orchestrator role: OpenCode's pickers do not offer it; the second host's settings do not either, and its model command refuses it in one line and writes nothing",
    async () => {
      expect(MODEL_ROLES).not.toContain(RETIRED_MODEL_ROLE as never)
      expect(Object.keys(ROLE_LABELS)).not.toContain(RETIRED_MODEL_ROLE)

      const second = await hostFor(SECOND_HOST, true)
      const settings = await readFactoryConfigText(second.root)
      const refused = await runHostCommand(
        { projectDir: second.root },
        MODEL_COMMAND_NAME,
        `${RETIRED_MODEL_ROLE} sonnet#high`,
      )
      expect(refused.ok === false && refused.message).toContain(RETIRED_ROLE_MESSAGE)
      expect(SETTINGS_ROLES).not.toContain(RETIRED_MODEL_ROLE as never)
      expect(await readFactoryConfigText(second.root)).toBe(settings)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** A bare implement: OpenCode starts auto mode itself; the second host starts it through its direct workflow. */
function bareImplementDifference(): void {
  test(
    "a bare implement: OpenCode starts auto mode itself and answers a notice; the second host starts auto mode through its direct workflow and answers one line",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      // A missing base branch keeps the run from starting, so the mode starts without a model turn.
      await writeFile(join(opencode.root, ".makina/factory.toml"), 'base_branch = "no-such-base"\n')
      const notices = await bareImplementNotices(opencode.api, opencode.root)
      expect(JSON.stringify(notices)).toContain("reading the plans to choose the first")
      expect(JSON.stringify(notices)).toContain("Makina auto mode started")
      expect(opencode.mainChat()).toEqual([])

      const second = await hostFor(SECOND_HOST, true)
      const starts: unknown[] = []
      const unbind = bindDirectWorkflows({
        requestRestatement: () => Promise.reject(new Error("no planning in this test")),
        startRestatedPlanning: () => Promise.reject(new Error("no planning in this test")),
        startRepair: () => Promise.reject(new Error("no repair in this test")),
        watch: () => Promise.reject(new Error("no watch in this test")),
        startItemImplementation: () => Promise.resolve(undefined),
        startImplementation: (start) => {
          starts.push(start)
          return Promise.resolve({ content: "started", started: true as const })
        },
        startAutoImplementation: (start) => {
          starts.push(start)
          return Promise.resolve({ content: "auto mode started", started: true as const })
        },
        planningStatus: () => undefined,
      })
      try {
        const result = await runHostCommand(
          { projectDir: second.root, sessionId: MAIN_CHAT },
          IMPLEMENT_COMMAND_NAME,
          "",
        )
        expect(result).toEqual({ ok: true, text: "auto mode started" })
      } finally {
        unbind()
      }
      expect(starts).toEqual([{ sessionId: MAIN_CHAT, root: second.root }])
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** One repository planned by one host's planning surface, its planner disposed and its checkout removed. */
async function withPlanner(
  toolCalling: ToolCalling,
  run: (root: string, api: PlanningApi, planner: Planning) => Promise<void>,
): Promise<void> {
  const root = await planningRoot()
  await mathRepository(
    root,
    `base_branch = "main"\nconcurrency = 1\n[models]\narchitect = "test/architect#high"\nreviewer = "test/reviewer#medium"\n[caps]\nplan_critic_iterations = 1\n`,
  )
  const api = new PlanningApi(root)
  const planner = new Planning(neutralView(api), () => Promise.resolve(true), noop, { toolCalling })
  api.planner = planner
  api.controls.add("failReview")
  try {
    await run(root, api, planner)
  } finally {
    await planner.dispose()
    await removeFixtures([root])
  }
}

/** A failed batch: both hosts keep it; only the second host's direct planning reports what remains and tells a retry it covers no goal. */
function failedBatchDifference(): void {
  const objective = "Build math"
  const slug = "math-tools"
  const plans = [{ slug: "math-core", objective: "Provide addition", dependsOn: [] }]
  const noGoal = "have no reviewed head"
  test(
    "a batch that fails review: both hosts keep it; the OpenCode tool states its cause alone; second-host direct planning names what remains, and its retry is told the batch covers no goal",
    () =>
      withStateHome("parity-failed-batch-", async () => {
        await withPlanner("code-mode", async (root, api, planner) => {
          const session = crypto.randomUUID()
          await planner.execute(session, { action: "discover", objective }, signal())
          await expect(
            planner.execute(session, { action: "author", slug, plans }, signal()),
          ).rejects.toThrow("plan review budget exhausted")
          expect(await branchExists(root, `plans/${slug}`)).toBe(true)
          await planner.execute(crypto.randomUUID(), { action: "discover", objective }, signal())
          expect(api.prompts.some((text) => text.includes(noGoal))).toBe(false)
          expect(api.prompts.some((text) => text.includes("To discard it:"))).toBe(false)
        })
        await withPlanner("direct", async (root, api, planner) => {
          const direct = async (): Promise<void> => {
            api.discoveryReplies.push(JSON.stringify({ slug, plans, decisions: [] }))
            await planner.planDirectly({
              sessionId: crypto.randomUUID(),
              objective,
              ask: () => Promise.resolve(undefined),
              signal: signal(),
              onPhase: noop,
            })
          }
          await direct()
          expect(await branchExists(root, `plans/${slug}`)).toBe(true)
          expect(api.prompts.some((text) => text.includes("To discard it:"))).toBe(true)
          await direct()
          expect(api.prompts.some((text) => text.includes(noGoal))).toBe(true)
        })
      }),
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** A role's shell: OpenCode's keeps its session's environment; the second host's gets the role's recorded one. */
function shellEnvironmentDifference(): void {
  test("a role shell: OpenCode's inherits its environment; the second host's runs in the foreground with the role's recorded one", async () => {
    // What marks a replaced environment: bubblewrap's argument file, or Seatbelt's shell started with none.
    const replaced = bySandbox("--args", "/usr/bin/env -i")
    expect(confinedCommand("env", BASH_PROGRAM, CONFINEMENT)).not.toContain(replaced)
    try {
      const f = await fixture(implementingArchitectRules())
      const verdict = await ask(f, "Bash", { command: "env" })
      expect(String(verdict.input?.command)).toContain(replaced)
      expect(verdict.input).toMatchObject({
        [BASH_TIMEOUT]: ROLE_BASH_TIMEOUT_MS,
        [RUN_IN_BACKGROUND]: false,
      })
    } finally {
      await removeRoleHookFixtures()
    }
  })
}

/** A role's step limit: OpenCode counts each model step; the second host has no per-step hook and keeps only the wall-clock limit. */
function stepLimitDifference(): void {
  test("a developer's step limit: OpenCode fails the step past it; the second host accepts the spawn and runs the turn", async () => {
    const directory = await checkout(stepLimitCheckout)
    const opencode = await holdingAdapter()
    try {
      await opencode.adapter.api.environment?.({
        [SESSION_ID_FIELD]: "developer",
        variables: {},
        checkout: directory,
        stepLimit: 1,
      })
      opencode.step("developer")
      expect(() => opencode.step("developer")).toThrow(
        "role turn spent its 1 model steps without reporting",
      )
    } finally {
      await opencode.adapter.dispose()
    }

    const second = await boundSession(stepLimitCheckout)
    try {
      const sessionId = await createRole(second.api, second.directory)
      await second.api.environment?.({
        [SESSION_ID_FIELD]: sessionId,
        variables: { [TMP_VARIABLE]: join(second.directory, "tmp") },
        checkout: second.directory,
        stepLimit: 1,
      })
      await second.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
      expect(second.h.processes[0]?.sent).toEqual([{ admissionId: "msg_1", text: "go" }])
    } finally {
      unbindHarnessRuntime()
    }
  })
}

/** The name, in a role's checkout, of a link to the repository's main working tree. */
const LINK_OUT = "escape"

/** A role's patch: OpenCode reads its text for paths; the second host has no such tool and judges each file call. */
function rolePatchDifference(): void {
  test("a role's patch: OpenCode judges every path its text names; the second host has no patch tool and judges Write and Edit", async () => {
    const outside = (path: string, worktree: string): string =>
      `refused: ${path} is outside your checkout ${worktree};`
    const cleanups: Array<() => Promise<void>> = []
    try {
      const opencode = await pluginSessionsFixture(cleanups)
      const worktree = taskWorktreePath(opencode.root, "plan", "task")
      await gitOk(opencode.root, ["worktree", "add", "-q", "--detach", worktree])
      await symlink(opencode.root, join(worktree, LINK_OUT))
      const role = await opencode.spawn(worktree, [], true, implementingArchitectRules())
      const stray = join(worktree, LINK_OUT, "stray")
      const patchText = [
        "*** Begin Patch",
        `*** Add File: ${join(worktree, "first")}`,
        "+ok",
        `*** Add File: ${stray}`,
        "+stray",
        "*** End Patch",
      ].join("\n")
      await expect(opencode.hooks.tool(role, "patch", { patchText })).rejects.toThrow(
        outside(stray, worktree),
      )
      expect(await pathPresent(join(worktree, "first"))).toBe(false)
      expect(await pathPresent(join(opencode.root, "stray"))).toBe(false)
    } finally {
      await Promise.all(cleanups.map((close) => close()))
    }

    try {
      const second = await fixture(implementingArchitectRules())
      await symlink(second.root, join(second.checkout, LINK_OUT))
      const stray = join(second.checkout, LINK_OUT, "stray")
      expect((await ask(second, "patch", { patchText: "*** Begin Patch" })).reason).toBe(
        "refused: patch is not a tool of this role",
      )
      const write = await ask(second, "Write", { [FILE_PATH]: stray, content: "stray" })
      expect(String(write.reason)).toStartWith(outside(stray, second.confinement.checkout))
      const edit = { [FILE_PATH]: stray, [OLD_STRING]: "", [NEW_STRING]: "stray" }
      expect(String((await ask(second, "Edit", edit)).reason)).toStartWith(
        outside(stray, second.confinement.checkout),
      )
      expect(await pathPresent(join(second.root, "stray"))).toBe(false)
    } finally {
      await removeRoleHookFixtures()
    }
  })
}

/** A path under the home directory, spelled with the `~` shorthand. */
function homeShorthand(path: string): string {
  return join("~", relative(homedir(), path))
}

/** A `~` path of a role's file tool: OpenCode's tools expand it, so it is judged there; the second host cannot hold a tool to it. */
function homeShorthandDifference(): void {
  test("a role's file path that starts with ~: OpenCode judges it where its tools expand it; the second host refuses it by name", async () => {
    const cleanups: Array<() => Promise<void>> = []
    try {
      const opencode = await pluginSessionsFixture(cleanups)
      const worktree = taskWorktreePath(opencode.root, "plan", "task")
      await gitOk(opencode.root, ["worktree", "add", "-q", "--detach", worktree])
      const role = await opencode.spawn(worktree, [], true, implementingArchitectRules())
      const stray = join(opencode.root, "stray")
      await expect(opencode.hooks.write(role, homeShorthand(stray), "stray")).rejects.toThrow(
        `refused: ${stray} is outside your checkout ${worktree};`,
      )
      expect(await pathPresent(stray)).toBe(false)
    } finally {
      await Promise.all(cleanups.map((close) => close()))
    }

    try {
      const second = await fixture(implementingArchitectRules())
      const named = homeShorthand(join(second.checkout, "inside"))
      expect((await ask(second, "Write", { [FILE_PATH]: named, content: "inside" })).reason).toBe(
        `refused: Write path ${JSON.stringify(named)} starts with ~, so a tool could read it as another path than the one judged; name it by its exact path, starting with ./ or /`,
      )
    } finally {
      await removeRoleHookFixtures()
    }
  })
}

/** A role's turn: OpenCode prompts its native child session; the second host runs a background agent. */
function roleAgentDifference(): void {
  test(
    "a role's turn: OpenCode prompts its child session; the second host starts one background agent",
    async () => {
      expect(await (await hostFor(OPENCODE, true)).agentsOfRoleTurn()).toBe(0)
      expect(await (await hostFor(SECOND_HOST, true)).agentsOfRoleTurn()).toBe(1)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

describe("documented differences between the two hosts", () => {
  deliveryDifference()
  finalReportDifference()
  surfaceDifferences()
  commandDifferences()
  retiredRoleDifference()
  bareImplementDifference()
  failedBatchDifference()
  shellEnvironmentDifference()
  stepLimitDifference()
  rolePatchDifference()
  homeShorthandDifference()
  roleAgentDifference()
  journaledSessionDifference(hostFor)
})

test("a pending tracker refresh appears in the OpenCode header and work page and the Claude Code Queue", () => {
  const work = {
    service: "Jira",
    selection: "project = ABC",
    items: [],
    more: 0,
    refresh: "Refreshing Jira.",
  }
  const pending = inputs({ work })
  expect(workHeaderNote(work)).toBe(work.refresh)
  expect(workMarkdown(work)).toContain("Refreshing Jira")
  expect(workMarkdown(work)).not.toContain("No open items")
  expect(queueOf(pending).head.note).toBe(work.refresh)
  expect(nowView(pending, NOW).hint).toContain(work.refresh)
})

test("OpenCode's work page and Claude's Queue tab and text summary show a refused close", () => {
  const cause = "closing failed: transition denied"
  const item = { key: "ABC-1", title: "Fix", url: "", state: "approved", cause } as const
  const work = { service: "Jira", selection: "project = ABC", items: [item], more: 0 }
  expect(workMarkdown(work)).toContain(cause)
  expect(queueOf(inputs({ work })).items[0]?.cause).toBe(cause)
  expect(workRows(work).join("\n")).toContain(cause)
})

test("OpenCode and both Claude queue views keep approved work and report unknown availability", async () => {
  const root = await planningRoot()
  const approved = { key: "1", title: "Approved work", url: "https://example.org/1" }
  const source = scriptedSource([
    { ...approved, body: "" },
    { key: "2", title: "Unverified work", url: "https://example.org/2", body: "" },
  ])
  const intakeError = "Unreadable intake record"
  const work = await loadDashboardWork(root, {
    config: {
      ...parseFactoryConfig(""),
      source: { kind: "github", approve: "manual", labels: ["work"] },
    },
    tracker: Promise.resolve({
      target: { ...source.target, location: "GitHub" },
      connect: async () => source,
    }),
    intakeRecords: [
      {
        ...source.target,
        ...approved,
        digest: source.target.tracker,
        attempts: 1,
        state: "approved",
        plans: [PLAN_SLUG],
        branch: "plans/work",
      },
    ],
    intakeError,
  })
  const queue = queueOf(inputs({ work }))
  expect(queue.head.note).toContain(intakeError)
  expect(queue.items.map(({ key, state }) => [key, state])).toEqual([["1", "approved"]])
  for (const text of [workMarkdown(work), workRows(work).join("\n")]) {
    expect(text).toContain(intakeError)
    expect(text).toContain("approved")
    expect(text).not.toContain("Unverified work")
  }
})

test("a first admission shows in both prompt surfaces even while the OpenCode title stalls", () =>
  withStateHome("parity-first-admission-", async () => {
    const root = await planningRoot()
    await initTestRepository(root)
    const slug = "0002-starting"
    await writeProgressFixture(root, "0001-landed")
    await writeCheckpoint(root, "0001-landed", { phase: "landed" })
    await writeProgressFixture(root, slug)
    const releaseAdmission = await acquireAdmissionLock(root, slug)
    try {
      const releaseRun = await acquireLock(root, slug)
      const stalled = Promise.withResolvers<void>()
      const host = statusHost(stalled.promise)
      const held = Promise.withResolvers<void>()
      const stop = startRunStatus(host.api, {
        root,
        slug,
        [PARENT_ID_KEY]: MAIN_CHAT,
        onHeld: () => held.resolve(),
        onLost: noop,
        onFailure: held.reject,
        report: noop,
      })
      try {
        await within(held.promise, "OpenCode run session")
        expect(await loadFactoryProgress(root, "session-1")).toEqual({ slug, phase: "starting" })
        const claude = await nowBandEnvelope(root)
        expect(claude.band?.subject).toContain(slug)
        expect(claude.band?.text).toContain("proving readiness")
        expect(claude.opens).toContain(`${slug}|work`)
        expect(host.updates).toEqual([expect.stringContaining(slug)])
      } finally {
        stalled.resolve()
        await within(stop(), "OpenCode run closes")
        await releaseRun()
      }
    } finally {
      await releaseAdmission()
    }
  }))

test(
  "OpenCode panel stops directly during a turn, Claude Code records its named stop command",
  async () => {
    const open = await hostFor(OPENCODE, true)
    const sessionId = "sidebar"
    const panel = actionHost(open.root, { running: true, session: sessionId })
    const release = await acquireLock(open.root, PLAN_SLUG)
    try {
      await pressNowAction(
        panel.context,
        { kind: "stop", label: "stop", primary: true, plan: PLAN_SLUG },
        { sessionId, root: open.root },
      )
      expect(panel.sent).toEqual([])
      expect(await stopRequestReason(open.root, PLAN_SLUG)).toBe(
        "stop requested from the dashboard",
      )
    } finally {
      await release()
    }
    const claude = await hostFor(SECOND_HOST, true)
    const unlock = await acquireLock(claude.root, PLAN_SLUG)
    try {
      await runHostCommand({ projectDir: claude.root }, STOP_PLAN_COMMAND_TEXT.name, PLAN_SLUG)
      expect(await stopRequestReason(claude.root, PLAN_SLUG)).toBe(
        "stop requested from /makina-stop-plan",
      )
    } finally {
      await unlock()
    }
  },
  PARITY_TEST_TIMEOUT_MS,
)

test("OpenCode holds a queued resume past grace while its session runs, Claude offers a direct resume", async () => {
  const root = await planningRoot()
  const plan = failedPlan(PLAN_SLUG, { [INVOKING_SESSION_ID_KEY]: MAIN_CHAT })
  expect(planRow(plan).action).toBe("resume")
  const panel = actionHost(root, { running: true, session: MAIN_CHAT })
  Object.assign(panel.context.ui, { tabs: { enabled: () => false } })
  const props = {
    context: panel.context,
    root,
    [SESSION_ID_FIELD]: MAIN_CHAT,
    panelWidth: 0,
    focused: true,
    onClose: noop,
  }
  const reload = Object.assign(() => Promise.resolve(), { invalidate: noop })
  const press = () => startDashboardRun({ plan, props, reload })
  try {
    await press()
    setSystemTime(Date.now() + RUN_ADMISSION_GRACE_MS + 1)
    await press()
    expect(panel.sent).toEqual([expect.objectContaining({ delivery: "queue", text: PLAN_SLUG })])
    expect(panel.toasts.at(-1)?.message).toContain(MAIN_CHAT)
    panel.answers.running = false
    await press()
    expect(panel.sent).toHaveLength(2)
    expect(panel.sent.at(-1)?.delivery).toBe("steer")
  } finally {
    setSystemTime()
  }
})

test("OpenCode polling retries unresolved checkout roots on the next look; Claude Code can invalidate its directory cache", async () => {
  const root = await realpath(await planningRoot())
  const nested = join(root, "nested")
  await mkdir(nested)
  const open = createCachedRootResolver()
  expect(await open.resolve(nested)).toBe(nested)
  expect(await cachedCheckoutRoot(nested)).toBe(nested)
  await initTestRepository(root)
  expect(await open.resolve(nested)).toBe(root)
  invalidateCheckoutRootCache(nested)
  expect(await cachedCheckoutRoot(nested)).toBe(root)
  const config = join(root, ".git", "config")
  const original = await readFile(config)
  open.reset()
  await writeFile(config, "[broken config")
  await expect(open.resolve(nested)).rejects.toThrow("git rev-parse --show-toplevel")
  await writeFile(config, original)
  expect(await open.resolve(nested)).toBe(root)
  invalidateCheckoutRootCache(nested)
})

test("OpenCode draws a run clock from the plan, Claude carries its new value beside unchanged history", () => {
  const plan = planFixture({ execution: "running", elapsedMs: MINUTE - SECOND })
  const tick = { ...plan, elapsedMs: MINUTE + SECOND }
  const before = paneModelOf([plan]).plans
  const after = paneModelOf([tick]).plans
  expect(executionLabel(plan)).toContain("59s")
  expect(executionLabel(tick)).toContain("1m 1s")
  expect(before.live?.metrics[0]?.elapsed).toBe("59s")
  expect(after.live?.metrics[0]?.elapsed).toBe("1m 1s")
  expect(after.live?.base).toBe(before.live?.base)
  expect(after.digest).not.toBe(before.digest)
})

test("a failed read survives an empty checkout in the Now view and the Claude text summary", () => {
  const cause = "the approvals under way cannot be read"
  const view = nowView(inputs({ failures: [cause] }), NOW)
  expect(view.failures).toContain(cause)
  expect(dashboardSummaryPages([], undefined, view)[0]).toContain(cause)
})

test("OpenCode lists work together and Claude keeps the same work pages when a read fails elsewhere", () => {
  const items = Array.from({ length: 100 }, (_, index) => ({
    key: String(index + 1),
    title: "Improve the shared workflow for developers",
    url: "",
    state: "available" as const,
  }))
  const work = { service: "GitHub", selection: "selected", items, more: 0 }
  expect(workMarkdown(work).match(/^- /gmu)).toHaveLength(items.length)
  const failure = "Cannot read the approvals under way. Check the repository and retry."
  const changed = nowView(inputs({ work, failures: [failure] }), NOW)
  const pages = dashboardSummaryPages([], work, changed)
  expect(pages.length).toBeGreaterThan(1)
  expect(pages[0]).toContain("Cannot read the approvals")
  const ranges = (texts: string[]) => texts.map((text) => text.split("\n").at(-1))
  expect(ranges(pages)).toEqual(ranges(dashboardSummaryPages([], work)))
})

test("both dashboards report the first unchecked tracker page instead of an empty queue", () => {
  const nextPage = MAX_SERVICE_PAGES + 1
  const work = { service: "Jira", selection: "project = ABC", items: [], more: 0, nextPage }
  const state = inputs({ work })
  const note = workListingNote(work)
  expect(note).toContain(String(nextPage))
  expect(queueOf(state).head).toMatchObject({ note, nextPage })
  expect(nowView(state, NOW).hint).toContain(String(nextPage))
  for (const text of [
    workMarkdown(work),
    ...dashboardSummaryPages([], work, nowView(state, NOW)),
  ]) {
    expect(text).toContain(`Page ${nextPage}`)
    expect(text).not.toContain("No open")
  }
})

test("OpenCode draws the current document directly and Claude refreshes a hidden plan tab on return", async () => {
  const file = { path: PLAN_SCOPE_DOCUMENT, content: "Scope after revision" }
  expect(fileMarkdown(file)).toContain(file.content)
  forgetPaneHolder()
  try {
    const { ctx } = paneContext()
    const ref = { plan: PLAN_SLUG }
    openPlanDetail(ref)
    const key = paneTabKey(ref)
    const { docs } = paneLogState()
    docs.set(key, { digest: sha256Hex("old"), lines: [{ kind: "text", text: "Old scope" }] })
    selectPaneTab(PANE_NOW_TAB)
    const lines = [{ kind: "text", text: file.content } as const]
    const digest = sha256Hex(JSON.stringify(lines))
    const args = panePlanDocRequest({ ...ref, start: 0 })
    const requests = engineRequests(ctx, {
      [args]: {
        ok: true,
        text: encodePanePlanDocPage({ digest, total: lines.length, start: 0, lines }),
      },
    })
    selectTabPress(ctx, key)
    expect(
      await pollUntil(
        () => {
          const held = docs.get(key)
          return typeof held === "object" && held.digest === digest
        },
        { attempts: POLL_ATTEMPTS, intervalMs: POLL_INTERVAL_MS },
      ),
    ).toBe(true)
    expect(docs.get(key)).toEqual({ digest, lines })
    expect(requests).toEqual([args])
  } finally {
    forgetPaneHolder()
  }
})
