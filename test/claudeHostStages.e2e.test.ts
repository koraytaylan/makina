/**
 * The second host's stage drive end to end: the real engine host and session API over fake role
 * processes, so the commands, the core and the role lifecycle all run, and only the models are faked.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { runHostCommand } from "@makina/claude/commands.ts"
import { createClaudeHost } from "@makina/claude/host.ts"
import { boardKey, runBoardView, SCRIPTED_STAGE_HOLD_MS } from "@makina/claude/runBoard.ts"
import { dashboardTask, planFixture } from "@makina/claude/test/claudeDashboardPaneFixtures.ts"
import { engineConfig } from "@makina/claude/test/claudeLifecycleFixtures.ts"
import {
  assistant,
  bind,
  type Harness,
  harness,
  turn,
  unbindHarnessRuntime,
} from "@makina/claude/test/claudeSessionApiHarness.ts"
import {
  MAIN_CHAT,
  MAIN_EFFORT,
  MAIN_MODEL,
  PLAN_SLUG,
} from "@makina/claude/test/parityFixtures.ts"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { IMPLEMENT_COMMAND_NAME, REPAIR_COMMAND_NAME } from "@makina/core/commandText.ts"
import { noop } from "@makina/core/noop.ts"
import { startMakina } from "@makina/core/plugin.ts"
import { forEachSequentially, REPEAT, repeatSequentially } from "@makina/core/sequential.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import {
  E2E_TEST_TIMEOUT_MS,
  registerFactoryE2eHooks,
} from "@makina/opencode/test/factoryE2eFixtures.ts"
import { buildRepo } from "@makina/opencode/test/factoryE2eHarness.ts"
import {
  devWork,
  finalVerdictReply,
  verdictReply,
} from "@makina/opencode/test/factoryE2eScripts.ts"

registerFactoryE2eHooks()
setDefaultTimeout(E2E_TEST_TIMEOUT_MS)

const scratch = scratchDirectories("claude-host-stages-")
/** The fixture plan's first task. */
const FIRST_TASK = "add-math-functions"
/** Polls of the role answer loop, a bound well past the test timeout. */
const ANSWER_TICKS = 20_000
const ANSWER_TICK_MS = 10
const ROLE_START_BUDGET = { attempts: 1000, intervalMs: 10 }
/** The exit code of a role process killed with SIGKILL. */
const SIGKILL_EXIT_CODE = 137

afterEach(unbindHarnessRuntime)

/** The reply one fake role gives its prompt. */
async function roleReply(prompt: string): Promise<string> {
  if (prompt.startsWith("You are the factory developer")) {
    return completeReport(await devWork(prompt))
  }
  if (prompt.startsWith("You are the final integration reviewer")) {
    return finalVerdictReply(prompt)
  }
  return verdictReply("ACCEPT")
}

/** Answers every admitted role turn until `settled` holds, as the models of one run would. */
function answerRoles(h: Harness, settled: () => boolean): Promise<void> {
  const answered = new Set<string>()
  const answerProcess = (fake: Harness["processes"][number]) =>
    forEachSequentially(fake.sent, async ({ admissionId, text }) => {
      if (answered.has(admissionId)) {
        return
      }
      answered.add(admissionId)
      fake.emit(assistant(`reply-${admissionId}`, await roleReply(text)))
      fake.emit(turn(admissionId))
    })
  return repeatSequentially(async (tick) => {
    if (settled() || tick >= ANSWER_TICKS) {
      return
    }
    await forEachSequentially([...h.processes], answerProcess)
    await Bun.sleep(ANSWER_TICK_MS)
    return REPEAT
  })
}

/** The bound fake runtime and a loaded engine on `root`, whose main chat carries a model. */
async function loadedEngine(root: string) {
  const h = await harness(scratch)
  h.facts.value = { model: MAIN_MODEL, effort: MAIN_EFFORT }
  bind(h)
  const parts = createClaudeHost(engineConfig(root, MAIN_CHAT))
  const unload = await startMakina(parts.host, { log: noop })
  return { h, unload }
}

/** The title of every role the run started. */
function roleTitles(h: Harness): string[] {
  return h.processes.flatMap((fake) => fake.started.map((spec) => spec.title))
}

test("/makina-implement lands a plan on the second host through the developer and reviewer of each task", async () => {
  const root = await buildRepo("second-host-implement", "true")
  const { h, unload } = await loadedEngine(root)
  try {
    const start = await runHostCommand(
      { projectDir: root, sessionId: MAIN_CHAT },
      IMPLEMENT_COMMAND_NAME,
      "1",
    )
    expect(start.ok).toBe(true)
    const reports = () => h.published.filter((payload) => payload.kind === "summary")
    await answerRoles(h, () => reports().length > 0)
    expect(JSON.stringify(reports())).toContain("completed")
    expect((await loadCheckpoint(root, PLAN_SLUG))?.phase).toBe("landed")
    const titles = roleTitles(h)
    expect(titles.some((title) => title.startsWith("Developer: 0101"))).toBe(true)
    expect(titles.some((title) => title.startsWith("Reviewer: 0101"))).toBe(true)
    // The engine's own listener heard the run: the card of a landed task reads done.
    const live = planFixture({
      slug: PLAN_SLUG,
      execution: "running",
      tasks: [dashboardTask({ id: FIRST_TASK })],
    })
    const shown = Date.now() + SCRIPTED_STAGE_HOLD_MS
    const card = runBoardView([live], shown).get(boardKey(PLAN_SLUG, FIRST_TASK))
    expect(card).toMatchObject({ status: "done", stage: "done" })
  } finally {
    await unload()
  }
})

test("/makina-repair on the second host starts its architect directly, as its only role session", async () => {
  const root = await buildRepo("second-host-repair", "true")
  const { h, unload } = await loadedEngine(root)
  try {
    const start = await runHostCommand(
      { projectDir: root, sessionId: MAIN_CHAT },
      REPAIR_COMMAND_NAME,
      "1",
    )
    expect(start.ok).toBe(true)
    expect(await pollUntil(() => roleTitles(h).length > 0, ROLE_START_BUDGET)).toBe(true)
    const [title, ...others] = roleTitles(h)
    expect(title).toStartWith("Architect: Makina repair")
    expect(others).toEqual([])
  } finally {
    // The role ends with its engine, as a real one does, so the unload has no turn to wait out.
    for (const fake of h.processes) {
      fake.exit(SIGKILL_EXIT_CODE)
    }
    await unload()
  }
})
