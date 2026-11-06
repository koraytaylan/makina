/** One host's drives over the shared fixtures, for the parity suite's coordinator differences. */
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { IMPLEMENT_COMMAND_NAME } from "../src/commandText.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { noop } from "../src/noop.ts"
import { startMakina } from "../src/plugin.ts"
import { SessionLostError } from "../src/sessionLostError.ts"
import type { SessionApi } from "../src/sessions.ts"
import type { TaskProgress } from "../src/taskOrchestratorTypes.ts"
import { failedReport } from "./developerReport.ts"
import { withStateHome } from "./env.ts"
import { conflictingReadmeHarness } from "./factoryE2eConflictHelpers.ts"
import { MODELS_ALL } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP } from "./factoryE2eScripts.ts"
import { MAIN_CHAT } from "./parityFixtures.ts"
import { makinaHost } from "./pluginHooks.ts"
import { repairDriverOver, repairSessionHarness } from "./repairSessionHarness.ts"

/** `MODELS_ALL`'s orchestrator model, which only a coordinator runs on. */
const ORCHESTRATOR_MODEL = "test/orchestrator-model"

/** The title every task coordinator session carries. */
const COORDINATOR_TITLE = "Task orchestrator"

/** A run of the factory fixture that every role accepts. */
const ACCEPTING_SCRIPT = { develop: DEVELOP, review: ACCEPT, integration: ACCEPT }

/**
 * The outcome of a host's stage drive over the fixture: its coordinators, its admission's model line,
 * and the stages the host's listener heard. Each host listens with its own `onTaskStage`, and this
 * collects what a listener would hear.
 */
async function stageDrive(name: string, drivesStages: true | undefined) {
  const stages: string[] = []
  const h = await harness(name, "true", ACCEPTING_SCRIPT, {
    configText: MODELS_ALL,
    drivesStages,
    onTaskStage: (event) => stages.push(event.stage),
  })
  const outcome = await h.run()
  const coordinators = h.api.created.filter((entry) =>
    String(entry.title).startsWith(COORDINATOR_TITLE),
  )
  const models = h.api.activity
    .map((entry) => String(entry.description))
    .find((text) => text.startsWith("Models: "))
  return { outcome, coordinators, models, stages }
}

/**
 * A host's drive of two conflicting tasks whose first conflict worker fails: the run's outcome and
 * the prompt of the worker that retries, which carries that failure's history.
 */
async function conflictRetry(name: string, drivesStages: true | undefined) {
  const retries: string[] = []
  const h = await conflictingReadmeHarness(
    name,
    async ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        return failedReport("Cannot reconcile", ["Read both"], ["bun.lock conflicts"])
      }
      retries.push(prompt)
      await writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod and mathops\n")
      return "Resolved."
    },
    undefined,
    { drivesStages },
  )
  return { outcome: await h.run(), retry: retries[0] }
}

/** One repair pass, the only one its budget allows, whose architect session the host lost. */
async function lostRepairRole(root: string, drivesStages: true | undefined): Promise<TaskProgress> {
  const sessions = repairSessionHarness(root)
  sessions.setWorker(() => Promise.reject(new SessionLostError("role session deleted")))
  const config = { ...parseFactoryConfig(""), integrationReviewIterations: 1 }
  const repair = repairDriverOver(root, sessions, config, drivesStages)
  try {
    return await repair.advance("", new AbortController().signal)
  } finally {
    await repair.dispose()
  }
}

/** The notices a bare implement command leaves on OpenCode, which runs no direct workflow. */
async function bareImplementNotices(api: SessionApi, root: string): Promise<unknown[]> {
  const notices: unknown[] = []
  const noticing = {
    ...api,
    synthetic: (input: Parameters<NonNullable<typeof api.synthetic>>[0]) => {
      notices.push(input)
      return api.synthetic?.(input) ?? Promise.resolve()
    },
  }
  const { host, commands } = makinaHost(noticing, root)
  const unload = await withStateHome("parity-bare-implement-", () =>
    startMakina(host, { log: noop }),
  )
  try {
    await commands.get(IMPLEMENT_COMMAND_NAME)?.execute({
      [SESSION_ID_FIELD]: MAIN_CHAT,
      prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
      delivery: "steer",
    } as never)
  } finally {
    await unload()
  }
  return notices
}

export { bareImplementNotices, conflictRetry, lostRepairRole, ORCHESTRATOR_MODEL, stageDrive }
