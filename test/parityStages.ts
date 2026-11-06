/** One host's whole stage drive over the factory fixture, for the parity suite's coordinator differences. */
import { MODELS_ALL } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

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

export { ORCHESTRATOR_MODEL, stageDrive }
