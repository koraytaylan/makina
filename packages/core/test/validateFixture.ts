import { join } from "node:path"
import { scratchInto } from "./execution.ts"
import { type PacketFile, packetBody, writePlanDirectory } from "./planFixture.ts"

/** Directories the validation suites create; each test file drains them in its own `afterEach`. */
const validateScratchDirectories: string[] = []
const scratch = scratchInto(validateScratchDirectories, "makina-validate-")

const BODY = packetBody()

async function planFixture(
  tasks: readonly PacketFile[],
  layout?: { docs?: string[]; architecture?: string },
): Promise<string> {
  const planDir = join(await scratch(), "docs", "plans", "0001-x")
  await writePlanDirectory(planDir, tasks, layout)
  return planDir
}

export { BODY, planFixture, validateScratchDirectories }
