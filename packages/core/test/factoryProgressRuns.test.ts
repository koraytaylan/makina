import { describe } from "bun:test"
import {
  registerActivityProgressTest,
  registerInactiveProgressTests,
  registerLiveRunSelectionTests,
  registerLockProgressTests,
  registerMetricsProgressTests,
  registerNewestCheckpointTest,
} from "./factoryProgressRuns.ts"

describe("factory task progress", () => {
  registerInactiveProgressTests()
  registerMetricsProgressTests()
  registerLockProgressTests()
  registerActivityProgressTest()
  registerLiveRunSelectionTests()
  registerNewestCheckpointTest()
})
