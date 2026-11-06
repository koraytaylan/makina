/**
 * The second host's stage drive end to end: the real engine host and session API over fake role
 * processes, so the commands, the core and the role lifecycle all run, and only the models are faked.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { runHostCommand } from "../src/claude/commands.ts"
import { createClaudeHost } from "../src/claude/host.ts"
import { boardKey, runBoardView, SCRIPTED_STAGE_HOLD_MS } from "../src/claude/runBoard.ts"
import { IMPLEMENT_COMMAND_NAME, REPAIR_COMMAND_NAME } from "../src/commandText.ts"
import { noop } from "../src/noop.ts"
import { startMakina } from "../src/plugin.ts"
import { forEachSequentially, REPEAT, repeatSequentially } from "../src/sequential.ts"
import { dashboardTask, planFixture } from "./claudeDashboardPaneFixtures.ts"
import { engineConfig } from "./claudeLifecycleFixtures.ts"
import {
  assistant,
  bind,
  type Harness,
  harness,
  turn,
  unbindHarnessRuntime,
} from "./claudeSessionApiHarness.ts"
import { completeReport } from "./developerReport.ts"
import { scratchDirectories } from "./execution.ts"
import { E2E_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { buildRepo } from "./factoryE2eHarness.ts"
import { devWork, finalVerdictReply, verdictReply } from "./factoryE2eScripts.ts"
import { MAIN_CHAT, MAIN_EFFORT, MAIN_MODEL, PLAN_SLUG } from "./parityFixtures.ts"
import { pollUntil } from "./timing.ts"

registerFactoryE2eHooks()
setDefaultTimeout(E2E_TEST_TIMEOUT_MS)

const scratch = scratchDirectories("claude-host-stages-")
/** The fixture plan's first task. */
const FIRST_TASK = "add-math-functions"
/** The title every coordinator session would carry, for either a task or a repair. */
const COORDINATOR_TITLE = /orchestrator/iu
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

test("/makina-implement lands a plan on the second host with no coordinator and no task tool", async () => {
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
    expect(titles.filter((title) => COORDINATOR_TITLE.test(title))).toEqual([])
    expect(h.offered.flat()).not.toContain("task")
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

test("/makina-repair on the second host starts its architect directly, with no repair coordinator", async () => {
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
