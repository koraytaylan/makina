import { describe } from "bun:test"
import {
  registerActivityProgressTest,
  registerInactiveProgressTests,
  registerLockProgressTests,
  registerMetricsProgressTests,
  registerNewestCheckpointTest,
} from "./factoryProgressRuns.ts"

describe("factory task progress", () => {
  registerInactiveProgressTests()
  registerMetricsProgressTests()
  registerLockProgressTests()
  registerActivityProgressTest()
  registerNewestCheckpointTest()
})
