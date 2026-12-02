import { describe } from "bun:test"
import {
  registerCountingTests,
  registerIdentityMemoTests,
  registerSessionProgressTest,
  registerTolerantTaskTest,
  registerUnreadablePacketTests,
} from "./factoryProgressTasks.ts"

describe("factory task progress", () => {
  registerCountingTests()
  registerSessionProgressTest()
  registerTolerantTaskTest()
  registerUnreadablePacketTests()
  registerIdentityMemoTests()
})
